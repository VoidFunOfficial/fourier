import { mkdir, mkdtemp, readdir, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { renderProject } from "@fourier-video/render-engine";
import { renderProjectPreview } from "../../../fourier-render-engine/src/preview.ts";
import { missingRecordingWarnings } from "../../../fourier-render-engine/src/subtitle-recording.ts";
import { copyClips } from "../model/commands.ts";
import type { EditCommand } from "../model/types.ts";
import { ffmpeg, installBuiltin } from "./media.ts";
import { MemeBridge, type MemeOptions } from "./memes.ts";
import { CutSession } from "./session.ts";

export interface CutServerOptions {
  root: string;
  project?: string;
  port?: number;
  hostname?: string;
  validateAssets?: boolean;
  memes?: MemeOptions;
}
const SKIP = new Set([
  "node_modules",
  ".git",
  ".render-cache",
  ".fourier-cut",
  "dist",
  "output",
  "index-tts",
  ".pnpm-store",
  "fourier-world",
]);
const MEDIA = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".svg",
  ".gif",
  ".mp4",
  ".mov",
  ".webm",
  ".wav",
  ".mp3",
  ".m4a",
  ".ogg",
  ".flac",
  ".aac",
  ".opus",
  ".weba",
  ".ttf",
  ".otf",
  ".woff",
  ".woff2",
  ".tsx",
]);
const within = (root: string, path: string): boolean => {
  const r = relative(root, path);
  return (
    r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r))
  );
};
const json = (value: unknown, status = 200): Response =>
  Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("请求必须是对象");
  return value as Record<string, unknown>;
};

async function scan(
  root: string,
  predicate: (path: string) => boolean,
  depth = 6,
): Promise<string[]> {
  const found: string[] = [];
  let visited = 0;
  async function visit(directory: string, remaining: number): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (++visited > 25_000 || found.length >= 1000) return;
      if (
        entry.name.startsWith(".") ||
        SKIP.has(entry.name) ||
        entry.isSymbolicLink()
      )
        continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory() && remaining > 0)
        await visit(path, remaining - 1);
      else if (entry.isFile() && predicate(path)) found.push(path);
    }
  }
  await visit(root, depth);
  return found;
}

export async function startCutServer(options: CutServerOptions) {
  const root = await realpath(resolve(options.root));
  const temporary = await mkdtemp(join(tmpdir(), "fourier-cut-"));
  const token = crypto.randomUUID();
  const memes = new MemeBridge(
    options.memes ?? {
      ...(process.env.MEME_SEARCH_URL
        ? { url: process.env.MEME_SEARCH_URL }
        : {}),
      ...(process.env.FOURIER_MEME_MODE === "demo" ||
      process.env.FOURIER_MEME_MODE === "offline"
        ? { mode: process.env.FOURIER_MEME_MODE }
        : {}),
    },
  );
  let session: CutSession | undefined;
  let epoch = 0;
  let mutationTail: Promise<unknown> = Promise.resolve();
  let frameTail: Promise<unknown> = Promise.resolve();
  const frames = new Map<string, Promise<ArrayBuffer>>();
  const jobs = new Map<
    string,
    {
      id: string;
      revision: number;
      epoch: number;
      profile: string;
      format: string;
      status: string;
      progress: number;
      message: string;
      output: string;
      controller: AbortController;
    }
  >();
  const pruneJobs = () => {
    const finished = [...jobs.values()].filter(
      (job) => job.status !== "running",
    );
    for (const stale of finished.slice(0, Math.max(0, finished.length - 16))) {
      jobs.delete(stale.id);
      void rm(stale.output, { force: true }).catch(() => {});
    }
  };
  const tasks = new Set<Promise<unknown>>();
  const current = (): CutSession => {
    if (!session) throw new Error("请先打开 Fourier 工程");
    return session;
  };
  const serialized = <T>(action: () => Promise<T> | T): Promise<T> => {
    const task = mutationTail.then(action);
    mutationTail = task.catch(() => {});
    return task;
  };
  const allowed = async (path: string, base = root): Promise<string> => {
    const canonical = await realpath(resolve(base, path));
    if (!within(base, canonical))
      throw new Error("路径必须位于当前工程根目录内");
    return canonical;
  };
  async function openProject(
    path: string,
    bindings: Readonly<Record<string, unknown>> = {},
  ): Promise<void> {
    const canonical = await allowed(path);
    const entry = (await stat(canonical)).isDirectory()
      ? await allowed(join(canonical, "main.tsx"))
      : canonical;
    if (basename(entry) !== "main.tsx")
      throw new Error("请选择 Fourier 工程文件夹或 main.tsx");
    const opened = await CutSession.open(
      entry,
      options.validateAssets ?? true,
      bindings,
    );
    for (const job of jobs.values())
      if (job.status === "running") job.controller.abort();
    pruneJobs();
    session = opened;
    epoch++;
    frames.clear();
  }
  // Isolate Bun's browser bundler from server/test module resolution caches.
  const builder = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "../ui/compile.ts"),
      join(temporary, "ui"),
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [compiled, diagnostics, buildCode] = await Promise.all([
    new Response(builder.stdout).text(),
    new Response(builder.stderr).text(),
    builder.exited,
  ]);
  if (buildCode !== 0) throw new Error(diagnostics || "编辑器构建失败");
  const assets = new Map<string, ReturnType<typeof Bun.file>>(
    (JSON.parse(compiled) as string[]).map((path) => [
      `/${basename(path)}`,
      Bun.file(path),
    ]),
  );
  const html = await Bun.file(join(import.meta.dir, "../ui/index.html")).text();
  if (options.project) await openProject(options.project);
  const server = Bun.serve({
    hostname: options.hostname ?? "127.0.0.1",
    port: options.port ?? 4317,
    idleTimeout: 120,
    maxRequestBodySize: 512 * 1024 * 1024,
    async fetch(request) {
      const url = new URL(request.url);
      const headers = {
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Cross-Origin-Resource-Policy": "same-origin",
      };
      if (url.pathname === "/")
        return new Response(html, {
          headers: {
            ...headers,
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
          },
        });
      if (
        [
          "/ort-wasm-simd-threaded.jsep.mjs",
          "/ort-wasm-simd-threaded.jsep.wasm",
        ].includes(url.pathname)
      )
        return new Response(
          Bun.file(
            join(
              import.meta.dir,
              "../../vendor/transformers",
              url.pathname.slice(1),
            ),
          ),
          { headers },
        );
      const asset = assets.get(url.pathname);
      if (asset) return new Response(asset, { headers });
      if (!url.pathname.startsWith("/api/"))
        return new Response("Not found", { status: 404 });
      const origin = request.headers.get("Origin");
      if (origin && origin !== url.origin)
        return json({ error: "跨来源请求被拒绝" }, 403);
      if (
        request.headers.get("Authorization") !== `Bearer ${token}` &&
        url.searchParams.get("token") !== token
      )
        return json(
          { error: "请使用终端输出的完整 Fourier Cut 链接打开编辑器" },
          401,
        );
      try {
        const route = `${request.method} ${url.pathname}`;
        if (route === "POST /api/builtin")
          return await serialized(async () => {
            const body = object(await request.json());
            const state = current();
            state.assertRevision(Number(body.revision));
            if (!["font", "adjustments"].includes(String(body.kind)))
              throw new Error("未知内置素材");
            return json(
              await installBuiltin(
                dirname(state.path),
                body.kind as "font" | "adjustments",
              ),
            );
          });
        if (route === "POST /api/transcription-audio") {
          const body = object(await request.json());
          const state = current();
          state.assertRevision(Number(body.revision));
          const node = state.state.project.nodes.find(
            (node) => node.id === body.id,
          );
          if (
            !node ||
            !["audio", "video"].includes(node.kind) ||
            !("sourcePath" in node) ||
            !("inFrame" in node)
          )
            throw new Error("请选择音频或视频片段");
          const rate = "rate" in node ? Number(node.rate) : 1,
            duration = node.durationFrames / state.view.canvas.fps;
          if (duration > 1800) throw new Error("请先将片段剪切到 30 分钟以内");
          let tempo = rate;
          const filters: string[] = [];
          while (tempo > 2) {
            filters.push("atempo=2");
            tempo /= 2;
          }
          while (tempo < 0.5) {
            filters.push("atempo=0.5");
            tempo /= 0.5;
          }
          filters.push(`atempo=${tempo}`);
          const audio = await ffmpeg(
            [
              "-ss",
              String(node.inFrame / state.view.canvas.fps),
              "-t",
              String(duration * rate),
              "-i",
              node.sourcePath,
              "-vn",
              "-af",
              filters.join(","),
              "-ar",
              "16000",
              "-ac",
              "1",
              "-f",
              "f32le",
              "pipe:1",
            ],
            request.signal,
          );
          return new Response(audio, {
            headers: { ...headers, "Content-Type": "application/octet-stream" },
          });
        }
        if (route === "POST /api/copy") {
          const body = object(await request.json());
          const active = current();
          active.assertRevision(Number(body.revision));
          if (!Array.isArray(body.paths) || body.paths.length > 200)
            throw new Error("无效的选择");
          return json({
            sourcePath: active.path,
            clips: copyClips(
              active.state.definition,
              active.view.items,
              body.paths,
            ),
          });
        }
        if (route === "GET /api/memes/status")
          return json(await memes.status());
        if (route === "POST /api/memes/search")
          return json(await memes.search(object(await request.json())));
        if (route === "GET /api/memes/image") {
          const result = await memes.image(
            url.searchParams.get("key") ?? "",
            url.searchParams.get("full") !== "1",
          );
          return new Response(new Blob([new Uint8Array(result.bytes)]), {
            headers: {
              ...headers,
              "Content-Type": result.mime,
              "Cache-Control": "private, max-age=300",
            },
          });
        }
        if (route === "POST /api/memes/import")
          return await serialized(async () => {
            const body = object(await request.json());
            current().assertRevision(Number(body.revision));
            return json(
              await memes.import(String(body.key), dirname(current().path)),
            );
          });
        if (route === "GET /api/state") return json(session?.view ?? null);
        if (route === "GET /api/projects")
          return json({
            root,
            projects: await scan(root, (path) => basename(path) === "main.tsx"),
          });
        if (route === "POST /api/open")
          return await serialized(async () => {
            const body = object(await request.json());
            if (session?.view.dirty && body.discard !== true)
              throw new Error("当前工程有未保存修改，请先保存或明确放弃");
            if (typeof body.path !== "string") throw new Error("工程路径无效");
            await openProject(
              body.path,
              body.bindings === undefined ? {} : object(body.bindings),
            );
            return json(current().view);
          });
        if (route === "POST /api/preview-edit")
          return await serialized(async () => {
            const body = object(await request.json());
            return json(
              await current().preview(
                object(body.command) as unknown as EditCommand,
                Number(body.revision),
              ),
            );
          });
        if (
          [
            "POST /api/commit",
            "POST /api/undo",
            "POST /api/redo",
            "POST /api/save",
          ].includes(route)
        )
          return await serialized(async () => {
            const body = object(await request.json());
            const state = current();
            const revision = Number(body.revision);
            const view = route.endsWith("/commit")
              ? state.commit(String(body.token), revision)
              : route.endsWith("/undo")
                ? state.undo(revision)
                : route.endsWith("/redo")
                  ? state.redo(revision)
                  : await state.save(revision);
            frames.clear();
            return json(view);
          });
        if (route === "GET /api/assets") {
          const projectRoot = dirname(current().path);
          const files = await scan(
            projectRoot,
            (path) =>
              MEDIA.has(extname(path).toLowerCase()) &&
              basename(path) !== "main.tsx",
          );
          return json(
            await Promise.all(
              files.map(async (path) => ({
                path: relative(projectRoot, path),
                name: basename(path),
                extension: extname(path).toLowerCase(),
                bytes: (await stat(path)).size,
              })),
            ),
          );
        }
        if (route === "GET /api/asset") {
          const path = await allowed(
            url.searchParams.get("path") ?? "",
            dirname(current().path),
          );
          if (
            !MEDIA.has(extname(path).toLowerCase()) ||
            extname(path).toLowerCase() === ".tsx"
          )
            throw new Error("不支持的素材类型");
          return new Response(Bun.file(path), {
            headers: {
              ...headers,
              "Content-Security-Policy":
                "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:",
            },
          });
        }
        if (route === "GET /api/frame") {
          const state = current();
          state.assertRevision(Number(url.searchParams.get("revision")));
          const frame = Number(url.searchParams.get("frame"));
          if (
            !Number.isSafeInteger(frame) ||
            frame < 0 ||
            frame >= state.state.project.totalFrames
          )
            throw new Error("采样帧超出工程范围");
          const key = `${epoch}-${state.revision}-${frame}`;
          if (!frames.has(key)) {
            const project = state.state.project;
            const revision = state.revision;
            const path = join(temporary, `frame-${key}.png`);
            const task = frameTail.then(async () => {
              if (
                request.signal.aborted ||
                session !== state ||
                state.revision !== revision
              )
                throw new Error("过期预览已取消");
              try {
                await renderProjectPreview(
                  state.path,
                  {
                    output: path,
                    anchor: `${frame}f`,
                    rangeStart: `${frame}f`,
                    rangeEnd: `${frame + 1}f`,
                    allVisuals: true,
                    annotations: false,
                    validateMedia: false,
                    overwrite: true,
                    signal: request.signal,
                  },
                  project,
                );
                return await Bun.file(path).arrayBuffer();
              } finally {
                await rm(path, { force: true });
              }
            });
            frameTail = task.catch(() => {});
            frames.set(key, task);
            tasks.add(task);
            void task
              .finally(() => tasks.delete(task))
              .catch(() => frames.delete(key));
            if (frames.size > 16) frames.delete(frames.keys().next().value!);
          }
          return new Response(await frames.get(key)!, {
            headers: {
              ...headers,
              "Cache-Control": "no-store",
              "Content-Type": "image/png",
            },
          });
        }
        if (route === "POST /api/render")
          return await serialized(async () => {
            const body = object(await request.json());
            const state = current();
            state.assertRevision(Number(body.revision));
            const warnings = missingRecordingWarnings(state.state.project);
            const settings = body.options ? object(body.options) : undefined;
            const format = String(settings?.format ?? "mp4"),
              quality = String(settings?.quality ?? "high"),
              audio = settings?.audio !== false;
            if (
              !["mp4", "webm"].includes(format) ||
              !["low", "medium", "high", "very_high"].includes(quality)
            )
              throw new Error("导出选项无效");
            const crf = settings
              ? ({ low: 28, medium: 23, high: 18, very_high: 14 }[quality] ??
                18)
              : 20;
            const profile = JSON.stringify({
              format,
              quality,
              audio,
              preview: !settings,
            });
            const existing = [...jobs.values()].find(
              (job) =>
                job.epoch === epoch &&
                job.revision === state.revision &&
                job.profile === profile &&
                ["running", "complete"].includes(job.status),
            );
            if (existing) return json({ id: existing.id, warnings });
            if ([...jobs.values()].some((job) => job.status === "running"))
              throw new Error("已有渲染任务，请等待或取消");
            const id = crypto.randomUUID();
            const nativeMp4 =
              format === "webm" || !audio
                ? join(temporary, `${id}-native.mp4`)
                : undefined;
            const job = {
              id,
              epoch,
              profile,
              format,
              revision: state.revision,
              status: "running",
              progress: 0,
              message: "正在准备 Fourier 播放预览",
              output: join(temporary, `${id}.${format}`),
              controller: new AbortController(),
            };
            jobs.set(id, job);
            const task = renderProject(
              state.path,
              {
                output: nativeMp4 ?? job.output,
                overwrite: true,
                preset: settings ? "medium" : "ultrafast",
                crf,
                signal: job.controller.signal,
                onProgress: (progress) => {
                  job.progress =
                    progress.progress * (format === "webm" || !audio ? 0.9 : 1);
                  job.message = progress.message ?? progress.phase;
                },
              },
              state.state.project,
            )
              .then(async () => {
                if (nativeMp4 !== undefined) {
                  job.message = "正在编码导出文件";
                  await ffmpeg(
                    [
                      "-y",
                      "-i",
                      nativeMp4,
                      ...(format === "webm"
                        ? [
                            "-c:v",
                            "libvpx-vp9",
                            "-crf",
                            String(crf + 10),
                            "-b:v",
                            "0",
                            "-c:a",
                            "libopus",
                          ]
                        : ["-c", "copy"]),
                      ...(!audio ? ["-an"] : []),
                      job.output,
                    ],
                    job.controller.signal,
                  );
                }
                job.status = "complete";
                job.progress = 1;
                job.message = "渲染完成";
              })
              .catch((error: unknown) => {
                job.status = job.controller.signal.aborted
                  ? "cancelled"
                  : "error";
                job.message =
                  error instanceof Error ? error.message : String(error);
              })
              .finally(() => {
                if (nativeMp4 !== undefined) {
                  void rm(nativeMp4, { force: true }).catch(() => {});
                }
                pruneJobs();
              });
            tasks.add(task);
            void task.finally(() => tasks.delete(task));
            return json({ id, warnings });
          });
        if (route === "GET /api/job") {
          const job = jobs.get(url.searchParams.get("id") ?? "");
          if (!job) throw new Error("渲染任务不存在");
          return json({
            id: job.id,
            revision: job.revision,
            status: job.status,
            format: job.format,
            progress: job.progress,
            message: job.message,
          });
        }
        if (route === "POST /api/cancel-render") {
          const body = object(await request.json());
          jobs.get(String(body.id))?.controller.abort();
          return json({ ok: true });
        }
        if (route === "GET /api/video") {
          const job = jobs.get(url.searchParams.get("id") ?? "");
          if (!job || job.status !== "complete")
            throw new Error("渲染尚未完成");
          return new Response(Bun.file(job.output), {
            headers: {
              ...headers,
              ...(url.searchParams.has("download")
                ? {
                    "Content-Disposition": `attachment; filename="fourier-cut.${job.format}"`,
                  }
                : {}),
            },
          });
        }
        if (route === "POST /api/import-assets")
          return await serialized(async () => {
            const state = current();
            const form = await request.formData();
            state.assertRevision(Number(form.get("revision")));
            const folder = join(
              dirname(state.path),
              "assets",
              "cut-imports",
              crypto.randomUUID(),
            );
            const files = form.getAll("files");
            if (!files.length || files.length > 100)
              throw new Error("请选择 1—100 个素材");
            for (const file of files) {
              if (
                !(file instanceof File) ||
                !MEDIA.has(extname(file.name).toLowerCase()) ||
                extname(file.name).toLowerCase() === ".tsx"
              )
                throw new Error("只支持媒体与字体素材");
            }
            await mkdir(folder, { recursive: true });
            const paths: string[] = [];
            try {
              for (const file of files as File[]) {
                const path = join(
                  folder,
                  `${paths.length}-${basename(file.name)}`,
                );
                await Bun.write(path, file);
                paths.push(relative(dirname(state.path), path));
              }
              return json({ paths });
            } catch (error) {
              await rm(folder, { recursive: true, force: true });
              throw error;
            }
          });
        return json({ error: "API 不存在" }, 404);
      } catch (error) {
        return json(
          { error: error instanceof Error ? error.message : String(error) },
          400,
        );
      }
    },
  });
  const hostname =
    options.hostname === "0.0.0.0"
      ? "127.0.0.1"
      : (options.hostname ?? "127.0.0.1");
  return {
    server,
    token,
    url: `http://${hostname}:${server.port}/#token=${token}`,
    get session() {
      return session;
    },
    async close() {
      await memes.close();
      server.stop(true);
      for (const job of jobs.values()) job.controller.abort();
      await Promise.allSettled([...tasks]);
      await rm(temporary, { recursive: true, force: true });
    },
  };
}
