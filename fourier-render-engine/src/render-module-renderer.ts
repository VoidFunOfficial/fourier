import { spawnRenderProcess } from "@fourier-video/core/timeline";
import { withRenderConcurrency, withEncoder } from "./render-concurrency.ts";
import { runRenderPool } from "@fourier-video/core/timeline";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { fail } from "./errors.ts";
import { resolveFfmpegThreads } from "./ffmpeg-encoding.ts";
import { executeCompositionRender, ffmpegIdentity } from "./composition-renderer.ts";
import { ContentIndex, contentKey as hashContent } from "./content-index.ts";
import { deduplicateCacheFile } from "./cache-storage.ts";
import { buildRenderCacheIndex, deriveVideoSegments, indexVideoIntervals } from "./render-cache-index.ts";
import { VisualContentDigester } from "./visual-cache.ts";
import { emitDiagnostic, traceOperation } from "./render-diagnostics.ts";
import { framesToSamples } from "./time.ts";
import type {
  RenderOptions,
  RenderModuleNode,
  RenderModuleUnit,
  RenderVideoSegment,
  ResolvedProject,
  SceneNode,
  SceneRenderUnit,
} from "./types.ts";
import {
  prepareGeneratedVisuals,
} from "./visual-renderer.ts";
import type { VisualTimelineRuntime } from "./visual-timeline-runtime.ts";
import { fastRenderProfile, resolveFastRenderSpeed, resolveFastRenderParallel } from "./render-profile.ts";

export interface PrepareRenderModuleOptions {
  fastRender?: boolean;
  fastRenderSpeed?: number;
  fastRenderParallel?: number;
  temporaryDirectory: string;
  ffmpegPath?: string;
  ffmpegThreads?: number;
  frameConcurrency?: number;
  domPages?: number;
  timelineRuntime?: VisualTimelineRuntime;
  signal?: AbortSignal;
  onProgress?: RenderOptions["onProgress"];
  onDiagnostic?: RenderOptions["onDiagnostic"];
}

export type PrepareSceneOptions = PrepareRenderModuleOptions;

interface ModuleOptions extends PrepareRenderModuleOptions { integrityIndex?: ContentIndex }

const CACHE_SCHEMA_VERSION = "v5";
const RENDERER_VERSION = "2.0.0";

function decimal(value: number): string {
  if (!Number.isFinite(value)) {
    fail("INVALID_NUMBER", "Render Module FFmpeg 数值不是有限数");
  }
  return Number(value.toFixed(12)).toString();
}

function cacheSchema(node: RenderModuleNode): string {
  return `fourier-${node.kind}-unit-${CACHE_SCHEMA_VERSION}`;
}

function cacheKindDirectory(node: RenderModuleNode): "scenes" | "templates" {
  return node.kind === "scene" ? "scenes" : "templates";
}

interface ModuleContentKeys { contentKey: string; videoKey: string; audioKey: string; videoSegments: readonly RenderVideoSegment[] }

async function moduleContentKeys(
  node: RenderModuleNode,
  childUnits: ReadonlyMap<string, RenderModuleUnit>,
  onDiagnostic?: RenderOptions["onDiagnostic"],
  fastRender = false,
  fastRenderSpeed?: number,
  digester = new VisualContentDigester(node.project.rootProjectDir, node.project.sourcePath !== undefined),
  toolIdentity = "ffmpeg",
  ffmpegThreads?: number,
  fastRenderParallel = 1,
): Promise<ModuleContentKeys> {
  const index = await buildRenderCacheIndex(node.project, digester, childUnits, new Map(), true);
  const shared = { schema: cacheSchema(node), renderer: RENDERER_VERSION, toolIdentity,
    filterThreads: resolveFfmpegThreads(ffmpegThreads, process.env.FOURIER_FFMPEG_THREADS, false) ?? "auto",
    runtime: fastRender ? fastRenderProfile(fastRenderSpeed, fastRenderParallel).hash : "deterministic" };
  const videoKey = hashContent({ ...shared, video: index.videoKey });
  const audioKey = hashContent({ ...shared, audio: index.audioKey });
  // The compiler has already resolved imports, bindings, groups and timings.
  // Raw source bytes (including comments and unrelated declarations) are not pixels.
  const contentKey = hashContent({ videoKey, audioKey,
    ...(node.kind === "template" ? { bindings: node.bindings } : {}),
  });
  emitDiagnostic({ ...(onDiagnostic === undefined ? {} : { onDiagnostic }) }, {
    phase: "preparing", scope: `module/${node.kind}/${node.id}/hash`, status: "info",
    message: "已按编译后的节点语义和实际资源建立模块内容索引",
    details: { dependencies: Object.keys(index.dependencies).length, childUnits: childUnits.size, ...digester.stats },
  });
  return { contentKey, videoKey, audioKey, videoSegments: indexVideoIntervals(node.project, index, shared) };
}

export async function renderModuleContentKey(
  node: RenderModuleNode,
  childUnits: ReadonlyMap<string, RenderModuleUnit> = new Map(),
  onDiagnostic?: RenderOptions["onDiagnostic"],
  fastRender = false,
  fastRenderSpeed?: number,
  fastRenderParallel = 1,
): Promise<string> {
  return (await moduleContentKeys(node, childUnits, onDiagnostic, fastRender, fastRenderSpeed, undefined, undefined, undefined, fastRenderParallel)).contentKey;
}

export function sceneContentKey(scene: SceneNode): Promise<string> {
  return renderModuleContentKey(scene);
}

export function templateContentKey(
  template: Extract<RenderModuleNode, { kind: "template" }>,
  childUnits: ReadonlyMap<string, RenderModuleUnit> = new Map(),
): Promise<string> {
  return renderModuleContentKey(template, childUnits);
}

function unitKeyFor(node: RenderModuleNode, contentKey: string): string {
  return createHash("sha256")
    .update(cacheSchema(node))
    .update(contentKey)
    .update(JSON.stringify({
      inFrame: node.inFrame,
      outFrame: node.outFrame,
      durationFrames: node.durationFrames,
      overflow: node.overflow,
    }))
    .digest("hex");
}

async function fileSha256(path: string): Promise<{ size: number; sha256: string }> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    const bytes = chunk as Buffer;
    size += bytes.byteLength;
    hash.update(bytes);
  }
  return { size, sha256: hash.digest("hex") };
}

async function quarantineModuleCache(
  directory: string,
  reason: string,
  node: RenderModuleNode,
  options: ModuleOptions,
): Promise<void> {
  if (!existsSync(directory)) return;
  const quarantine = `${directory}.corrupt-${crypto.randomUUID()}`;
  try {
    await rename(directory, quarantine);
    await rm(quarantine, { recursive: true, force: true }).catch(() => {});
  } catch {
    // Another renderer may already have replaced or quarantined the entry.
  }
  emitDiagnostic(options, {
    phase: "preparing",
    scope: `module/${node.kind}/${node.id}/cache`,
    status: "info",
    message: "模块缓存条目损坏，已隔离并重新生成",
    details: { directory, reason },
  });
}

async function readModuleCache(input: {
  directory: string;
  filename: string;
  node: RenderModuleNode;
  contentKey: string;
  unitKey?: string;
  options: ModuleOptions;
}): Promise<string | undefined> {
  if (!existsSync(input.directory)) return undefined;
  try {
    const manifest = await Bun.file(join(input.directory, "manifest.json")).json() as Record<string, unknown>;
    if (
      manifest.schema !== cacheSchema(input.node) ||
      manifest.rendererVersion !== RENDERER_VERSION ||
      manifest.contentKey !== input.contentKey ||
      (input.unitKey === undefined
        ? manifest.unitKey !== undefined
        : manifest.unitKey !== input.unitKey)
    ) throw new Error("manifest schema 或内容键无效");
    const file = manifest.file as Record<string, unknown> | undefined;
    if (
      file?.path !== input.filename ||
      typeof file.sha256 !== "string" ||
      !Number.isSafeInteger(file.size) ||
      (file.size as number) < 0
    ) throw new Error("manifest 媒体文件记录无效");
    const path = join(input.directory, input.filename);
    const actual = input.options.integrityIndex === undefined ? await fileSha256(path) : {
      size: (await stat(path)).size, sha256: await input.options.integrityIndex.file(path),
    };
    if (actual.sha256 !== file.sha256 || actual.size !== file.size) {
      throw new Error("媒体文件哈希校验失败");
    }
    return path;
  } catch (error) {
    await quarantineModuleCache(
      input.directory,
      error instanceof Error ? error.message : String(error),
      input.node,
      input.options,
    );
    return undefined;
  }
}

async function writeModuleCacheManifest(input: {
  directory: string;
  filename: string;
  node: RenderModuleNode;
  contentKey: string;
  unitKey?: string;
}): Promise<{ size: number; sha256: string }> {
  const path = join(input.directory, input.filename);
  const digest = await fileSha256(path);
  await Bun.write(join(input.directory, "manifest.json"), `${JSON.stringify({
    schema: cacheSchema(input.node),
    rendererVersion: RENDERER_VERSION,
    contentKey: input.contentKey,
    ...(input.unitKey === undefined ? {} : { unitKey: input.unitKey }),
    source: input.node.sourcePath,
    totalFrames: input.unitKey === undefined
      ? input.node.rawDurationFrames
      : input.node.durationFrames,
    moduleKind: input.node.kind,
    ...(input.node.kind === "template" ? { bindings: input.node.bindings } : {}),
    file: { path: input.filename, ...digest },
    createdAt: new Date().toISOString(),
  })}\n`);
  return digest;
}

async function renderRawModule(
  node: RenderModuleNode,
  contentKey: string,
  options: ModuleOptions,
  childUnits: ReadonlyMap<string, RenderModuleUnit>,
  digester: VisualContentDigester,
): Promise<string> {
  const cacheDirectory = join(
    node.project.rootProjectDir,
    ".render-cache",
    cacheKindDirectory(node),
    contentKey,
  );
  const cachedOutput = await readModuleCache({
    directory: cacheDirectory,
    filename: "raw.mov",
    node,
    contentKey,
    options,
  });
  if (cachedOutput !== undefined) {
    await digester.assertUnchanged();
    emitDiagnostic(options, {
      phase: "preparing",
      scope: `module/${node.kind}/${node.id}/raw`,
      status: "cache-hit",
      message: "复用模块原始视频缓存",
      details: { output: cachedOutput, contentKey },
    });
    return cachedOutput;
  }
  const output = join(cacheDirectory, "raw.mov");
  emitDiagnostic(options, {
    phase: "preparing",
    scope: `module/${node.kind}/${node.id}/raw`,
    status: "info",
    message: "模块原始视频缓存未命中，将生成视觉帧并编码",
    details: { output, contentKey },
  });
  const cacheRoot = join(
    node.project.rootProjectDir,
    ".render-cache",
    cacheKindDirectory(node),
  );
  await mkdir(cacheRoot, { recursive: true });
  const staging = join(cacheRoot, `.${contentKey}-${crypto.randomUUID()}.staging`);
  await mkdir(staging, { recursive: true });
  const workingDirectory = join(
    options.temporaryDirectory,
    `${node.kind}-${contentKey}-${crypto.randomUUID()}`,
  );
  await mkdir(workingDirectory, { recursive: true });
  const candidate = join(staging, "raw.mov");
  try {
    const prepared = await prepareGeneratedVisuals(node.project, {
      fastRender: options.fastRender ?? false,
      ...(options.fastRenderParallel === undefined ? {} : { fastRenderParallel: options.fastRenderParallel }),
      ...(options.fastRenderSpeed === undefined ? {} : { fastRenderSpeed: options.fastRenderSpeed }),
      temporaryDirectory: workingDirectory,
      ...(options.ffmpegPath === undefined ? {} : { ffmpegPath: options.ffmpegPath }),
      ...(options.frameConcurrency === undefined
        ? {}
        : { frameConcurrency: options.frameConcurrency }),
      ...(options.domPages === undefined ? {} : { domPages: options.domPages }),
      ...(options.timelineRuntime === undefined
        ? {}
        : { timelineRuntime: options.timelineRuntime }),
      ...(options.onDiagnostic === undefined
        ? {}
        : { onDiagnostic: options.onDiagnostic }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    await executeCompositionRender(
      node.project,
      prepared,
      candidate,
      workingDirectory,
      {
        output: candidate,
        ...(options.ffmpegThreads === undefined ? {} : { ffmpegThreads: options.ffmpegThreads }),
        fastRender: options.fastRender ?? false,
        ...(options.fastRenderParallel === undefined ? {} : { fastRenderParallel: options.fastRenderParallel }),
        ...(options.fastRenderSpeed === undefined ? {} : { fastRenderSpeed: options.fastRenderSpeed }),
        overwrite: true,
        ...(options.ffmpegPath === undefined ? {} : { ffmpegPath: options.ffmpegPath }),
        ...(options.onDiagnostic === undefined
          ? {}
          : { onDiagnostic: options.onDiagnostic }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
      childUnits,
      "module",
    );
    await digester.assertUnchanged();
    const digest = await writeModuleCacheManifest({
      directory: staging,
      filename: "raw.mov",
      node,
      contentKey,
    });
    try {
      await rename(staging, cacheDirectory);
    } catch (error) {
      const winner = await readModuleCache({
        directory: cacheDirectory,
        filename: "raw.mov",
        node,
        contentKey,
        options,
      });
      if (winner !== undefined) return winner;
      if (existsSync(cacheDirectory)) throw error;
      await rename(staging, cacheDirectory);
    }
    await deduplicateCacheFile(join(node.project.rootProjectDir, ".render-cache"), output, digest);
    return output;
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    await rm(workingDirectory, { recursive: true, force: true }).catch(() => {});
  }
}

function derivedFilters(node: RenderModuleNode): { video: string; audio: string } {
  const span = node.outFrame - node.inFrame;
  const target = node.durationFrames;
  const sourceStart = decimal(node.inFrame / node.project.canvas.fps);
  const sourceEnd = decimal(node.outFrame / node.project.canvas.fps);
  const targetSeconds = decimal(target / node.project.canvas.fps);
  const video = [
    `trim=start_frame=${node.inFrame}:end_frame=${node.outFrame}`,
    "setpts=PTS-STARTPTS",
  ];
  const audio = [
    `atrim=start=${sourceStart}:end=${sourceEnd}`,
    "asetpts=PTS-STARTPTS",
  ];
  if (node.overflow === "loop") {
    video.push(`loop=loop=-1:size=${span}:start=0`);
    const samples = framesToSamples(
      span,
      node.project.metadata.audioSampleRate,
      node.project.canvas.fpsSource,
    );
    audio.push(`aloop=loop=-1:size=${samples}`);
  } else if (node.overflow === "hold" && target > span) {
    const padding = decimal((target - span) / node.project.canvas.fps);
    video.push(`tpad=stop_mode=clone:stop_duration=${padding}`);
    audio.push(`apad=whole_dur=${targetSeconds}`);
  }
  video.push(`trim=end_frame=${target}`, "setpts=PTS-STARTPTS", "format=argb");
  audio.push(`atrim=end=${targetSeconds}`, "asetpts=PTS-STARTPTS");
  return { video: video.join(","), audio: audio.join(",") };
}

async function deriveRenderModuleUnit(
  node: RenderModuleNode,
  rawPath: string,
  contentKey: string,
  unitKey: string,
  options: ModuleOptions,
): Promise<string> {
  if (
    node.inFrame === 0 &&
    node.outFrame === node.rawDurationFrames &&
    node.durationFrames === node.rawDurationFrames
  ) return rawPath;
  const cacheDirectory = join(
    node.project.rootProjectDir,
    ".render-cache",
    cacheKindDirectory(node),
    contentKey,
    "units",
  );
  const unitDirectory = join(cacheDirectory, unitKey);
  const cachedOutput = await readModuleCache({
    directory: unitDirectory,
    filename: "unit.mov",
    node,
    contentKey,
    unitKey,
    options,
  });
  if (cachedOutput !== undefined) {
    emitDiagnostic(options, {
      phase: "preparing",
      scope: `module/${node.kind}/${node.id}/derived`,
      status: "cache-hit",
      message: "复用模块截取/overflow 缓存",
      details: { output: cachedOutput, unitKey },
    });
    return cachedOutput;
  }
  await mkdir(cacheDirectory, { recursive: true });
  const staging = join(cacheDirectory, `.${unitKey}-${crypto.randomUUID()}.staging`);
  await mkdir(staging, { recursive: true });
  const candidate = join(staging, "unit.mov");
  try {
  const filters = derivedFilters(node);
  const [exitCode, stderr] = await withEncoder(options.signal, async () => {
  const process = await spawnRenderProcess([
    options.ffmpegPath ?? "ffmpeg",
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-i",
    rawPath,
    "-filter_complex",
    `[0:v]${filters.video}[vout];[0:a]${filters.audio}[aout]`,
    "-map",
    "[vout]",
    "-map",
    "[aout]",
    "-frames:v",
    String(node.durationFrames),
    "-c:v",
    "qtrle",
    "-pix_fmt",
    "argb",
    "-c:a",
    "pcm_s16le",
    "-ar",
    String(node.project.metadata.audioSampleRate),
    candidate,
  ], {
    stdout: "ignore",
    stderr: "pipe",
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  emitDiagnostic(options, {
    phase: "preparing",
    scope: `module/${node.kind}/${node.id}/derived-ffmpeg`,
    status: "info",
    message: "已启动模块截取/overflow FFmpeg",
    details: { pid: process.pid, frames: node.durationFrames, candidate },
  });
  return traceOperation(
    options,
    {
      phase: "preparing",
      scope: `module/${node.kind}/${node.id}/derived-ffmpeg`,
      message: "等待模块截取/overflow FFmpeg",
      details: { pid: process.pid },
    },
    () => Promise.all([
      process.exited,
      new Response(process.stderr).text(),
    ]),
  );
  });
  if (exitCode !== 0) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    fail("RENDER_MODULE_UNIT_FAILED", `${node.kind} "${node.id}" 截取或 overflow 处理失败`, {
      node: node.id,
      exitCode,
      stderr: stderr.trim().slice(-12_000),
    });
  }
  const digest = await writeModuleCacheManifest({
    directory: staging,
    filename: "unit.mov",
    node,
    contentKey,
    unitKey,
  });
  try {
    await rename(staging, unitDirectory);
  } catch (error) {
    const winner = await readModuleCache({
      directory: unitDirectory,
      filename: "unit.mov",
      node,
      contentKey,
      unitKey,
      options,
    });
    if (winner !== undefined) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      return winner;
    }
    if (existsSync(unitDirectory)) throw error;
    await rename(staging, unitDirectory);
  }
  const output = join(unitDirectory, "unit.mov");
  await deduplicateCacheFile(join(node.project.rootProjectDir, ".render-cache"), output, digest);
  return output;
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

interface PrepareState {
  rawPromises: Map<string, Promise<string>>;
  unitPromises: Map<string, Promise<RenderModuleUnit>>;
  projectPromises: WeakMap<ResolvedProject, Promise<Map<string, RenderModuleUnit>>>;
  digesters: Map<string, VisualContentDigester>;
  toolIdentity: string;
}

async function prepareProjectRenderModuleUnits(
  project: ResolvedProject,
  options: ModuleOptions,
  state: PrepareState,
): Promise<Map<string, RenderModuleUnit>> {
  const cached = state.projectPromises.get(project);
  if (cached !== undefined) return cached;
  const promise = (async (): Promise<Map<string, RenderModuleUnit>> => {
    const result = new Map<string, RenderModuleUnit>();
    const nodes: RenderModuleNode[] = [
      ...project.sceneNodes,
      ...project.templateNodes,
    ].filter((node) => node.enabled).sort((left, right) => left.declarationOrder - right.declarationOrder);
    const parentOptions = options;
    await runRenderPool(nodes.length, options.fastRenderParallel ?? 1, async (index, _worker, signal) => {
      const node = nodes[index]!;
      const options = { ...parentOptions, signal };
      if (options.signal?.aborted) fail("RENDER_CANCELLED", "渲染已取消");
      const unit = await traceOperation(
        options,
        {
          phase: "preparing",
          scope: `module/${node.kind}/${node.id}`,
          message: `准备 ${node.kind === "scene" ? "Scene" : "Template"} ${node.id}`,
          details: {
            sourcePath: node.sourcePath,
            frames: node.durationFrames,
            rawFrames: node.rawDurationFrames,
            position: result.size + 1,
            total: nodes.length,
          },
        },
        async (): Promise<RenderModuleUnit> => {
          const childUnits = await prepareProjectRenderModuleUnits(
            node.project,
            options,
            state,
          );
          let digester = state.digesters.get(node.project.rootProjectDir);
          if (digester === undefined) {
            digester = new VisualContentDigester(node.project.rootProjectDir, node.project.sourcePath !== undefined);
            state.digesters.set(node.project.rootProjectDir, digester);
          }
          const keys = await traceOperation(
            options,
            {
              phase: "preparing",
              scope: `module/${node.kind}/${node.id}/hash`,
              message: "计算模块内容哈希",
            },
            () => moduleContentKeys(node, childUnits, options.onDiagnostic, options.fastRender, options.fastRenderSpeed, digester, state.toolIdentity, options.ffmpegThreads, options.fastRenderParallel),
          );
          const { contentKey } = keys;
          const unitKey = unitKeyFor(node, contentKey);
          const unitIdentity = `${node.kind}\0${unitKey}`;
          let unitPromise = state.unitPromises.get(unitIdentity);
          if (unitPromise === undefined) {
            unitPromise = (async (): Promise<RenderModuleUnit> => {
              const rawIdentity = `${node.kind}\0${contentKey}`;
              let rawPromise = state.rawPromises.get(rawIdentity);
              if (rawPromise === undefined) {
                rawPromise = renderRawModule(node, contentKey, options, childUnits, digester);
                state.rawPromises.set(rawIdentity, rawPromise);
              } else {
                emitDiagnostic(options, {
                  phase: "preparing",
                  scope: `module/${node.kind}/${node.id}/raw`,
                  status: "cache-hit",
                  message: "本次渲染中复用相同模块原始视频任务",
                  details: { contentKey },
                });
              }
              const rawPath = await rawPromise;
              const path = await deriveRenderModuleUnit(
                node,
                rawPath,
                contentKey,
                unitKey,
                options,
              );
              return {
                nodeId: node.id,
                moduleKind: node.kind,
                path,
                contentKey,
                unitKey,
                videoKey: unitKeyFor(node, keys.videoKey),
                audioKey: unitKeyFor(node, keys.audioKey),
                videoSegments: deriveVideoSegments(node, keys.videoSegments),
              };
            })();
            state.unitPromises.set(unitIdentity, unitPromise);
          } else {
            emitDiagnostic(options, {
              phase: "preparing",
              scope: `module/${node.kind}/${node.id}`,
              status: "cache-hit",
              message: "本次渲染中复用相同模块单元任务",
              details: { unitKey },
            });
          }
          return unitPromise;
        },
      );
      result.set(node.id, { ...unit, nodeId: node.id });
      options.onProgress?.({
        phase: "preparing",
        progress: result.size / Math.max(1, nodes.length),
        totalFrames: project.totalFrames,
        message: `已准备 ${node.kind === "scene" ? "Scene" : "Template"} ${node.id}`,
      });
    }, options.signal);
    return result;
  })();
  state.projectPromises.set(project, promise);
  return promise;
}

export async function prepareRenderModuleUnits(
  project: ResolvedProject,
  options: PrepareRenderModuleOptions,
): Promise<Map<string, RenderModuleUnit>> {
  const fastRender = options.fastRender ?? options.timelineRuntime?.fastRender ?? false;
  const fastRenderSpeed = resolveFastRenderSpeed(
    options.fastRenderSpeed ?? options.timelineRuntime?.fastRenderSpeed,
    fastRender ? process.env.FAST_RENDER_SPEED : "",
  );
  const fastRenderParallel = resolveFastRenderParallel(options.fastRenderParallel ?? options.timelineRuntime?.fastRenderParallel);
  options = { ...options, fastRender, fastRenderSpeed, fastRenderParallel };
  return withRenderConcurrency(fastRenderParallel, async () => prepareProjectRenderModuleUnits(project, {
    ...options, integrityIndex: new ContentIndex(project.rootProjectDir, project.sourcePath !== undefined),
  }, {
    rawPromises: new Map(),
    unitPromises: new Map(),
    projectPromises: new WeakMap(),
    digesters: new Map(),
    toolIdentity: project.sceneNodes.length + project.templateNodes.length === 0 ? "ffmpeg"
      : await ffmpegIdentity(options.ffmpegPath ?? "ffmpeg", options.signal),
  }), options);
}

export async function prepareSceneUnits(
  project: ResolvedProject,
  options: PrepareSceneOptions,
): Promise<Map<string, SceneRenderUnit>> {
  const units = await prepareRenderModuleUnits(project, options);
  return new Map(
    [...units]
      .filter(([, unit]) => unit.moduleKind === "scene")
      .map(([id, unit]) => [
        id,
        {
          ...unit,
          moduleKind: "scene",
          sceneNodeId: id,
        } satisfies SceneRenderUnit,
      ]),
  );
}
