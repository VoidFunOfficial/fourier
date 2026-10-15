import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { mkdir, realpath, writeFile, rm } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";

export interface MemeResult {
  key: string;
  id: string;
  source: string;
  title: string;
  image_url: string;
  thumbnail_url: string;
  source_url: string | null;
  origin_kind: string;
  license: string;
  usage_rights: string;
  matched_terms: string[];
  width?: number;
  height?: number;
  [key: string]: unknown;
}
export interface MemeSearchResponse {
  results: MemeResult[];
  next_cursor: string | null;
  sources: Record<string, { status: string; detail: string }>;
  partial: boolean;
  mode?: string;
}
export interface MemeOptions {
  url?: string;
  key?: string;
  mode?: "live" | "offline" | "demo";
  dataDirectory?: string;
  python?: string;
}
const CDN = new Set([
  "i.imgflip.com",
  "pbs.twimg.com",
  "i.redd.it",
  "preview.redd.it",
  "external-preview.redd.it",
  "cdn.discordapp.com",
  "media.discordapp.net",
]);
const MAX_IMAGE = 10 * 1024 * 1024;

export function publicMemeImageURL(value: string): URL {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    (url.port && url.port !== "443") ||
    !CDN.has(url.hostname)
  ) {
    throw new Error("该图片来源不在已接入的素材 CDN 中");
  }
  return url;
}
function rasterType(bytes: Uint8Array): {
  extension: string;
  mime: string;
  animated: boolean;
} {
  const text = new TextDecoder("latin1").decode(bytes.subarray(0, 32));
  if (bytes[0] === 137 && text.slice(1, 4) === "PNG") {
    let offset = 8;
    let animated = false;
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    while (offset + 12 <= bytes.byteLength) {
      const length = data.getUint32(offset);
      if (length > bytes.byteLength - offset - 12) break;
      if (
        new TextDecoder().decode(bytes.subarray(offset + 4, offset + 8)) ===
        "acTL"
      )
        animated = true;
      offset += length + 12;
    }
    return { extension: ".png", mime: "image/png", animated };
  }
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255)
    return { extension: ".jpg", mime: "image/jpeg", animated: false };
  if (text.startsWith("GIF87a") || text.startsWith("GIF89a"))
    return { extension: ".gif", mime: "image/gif", animated: true };
  if (text.startsWith("RIFF") && text.slice(8, 12) === "WEBP")
    return {
      extension: ".webp",
      mime: "image/webp",
      animated: text.slice(12, 16) === "VP8X" && !!(bytes[20]! & 2),
    };
  throw new Error("搜索结果不是受支持的 PNG/JPEG/GIF/WebP 图片");
}
async function limitedBytes(response: Response): Promise<Uint8Array> {
  if (!response.ok) throw new Error(`素材下载失败（${response.status}）`);
  if (Number(response.headers.get("content-length") ?? 0) > MAX_IMAGE)
    throw new Error("梗图超过 10 MiB");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("素材响应为空");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_IMAGE) throw new Error("梗图超过 10 MiB");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const output = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

/** Owns the Python service lifecycle and imports only results from this search session. */
export class MemeBridge {
  private process?: ReturnType<typeof Bun.spawn>;
  private endpoint: Promise<string> | undefined;
  private readonly bearer: string;
  private readonly results = new Map<
    string,
    { item: MemeResult; expires: number }
  >();
  private closed = false;
  constructor(private readonly options: MemeOptions = {}) {
    this.bearer =
      options.key ??
      (options.url ? (process.env.MEME_API_KEY ?? "") : crypto.randomUUID());
  }
  private start(): Promise<string> {
    if (this.closed) throw new Error("梗图服务已关闭");
    return (this.endpoint ??= (async () => {
      if (this.options.url) {
        const url = new URL(this.options.url);
        if (
          url.protocol !== "http:" ||
          !["127.0.0.1", "localhost"].includes(url.hostname) ||
          url.username ||
          url.password ||
          url.pathname !== "/"
        )
          throw new Error("MEME_SEARCH_URL 必须是本机 meme_search 服务地址");
        return url.origin;
      }
      const directory = resolve(
        import.meta.dir,
        "../../../meme-search-service",
      );
      const mode = this.options.mode ?? "live";
      const args = [
        this.options.python ?? process.env.FOURIER_PYTHON ?? "python3",
        "-u",
        "-m",
        "meme_search",
      ];
      args.push(
        "--data-dir",
        this.options.dataDirectory ??
          process.env.MEME_DATA_DIR ??
          join(directory, "data"),
      );
      args.push("serve", "--port", "0");
      if (mode !== "live") args.push(`--${mode}`);
      const child = Bun.spawn(args, {
        cwd: directory,
        env: {
          ...process.env,
          ...(process.platform === "darwin" &&
          !process.env.SSL_CERT_FILE &&
          existsSync("/etc/ssl/cert.pem")
            ? { SSL_CERT_FILE: "/etc/ssl/cert.pem" }
            : {}),
          MEME_API_KEY: this.bearer,
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      this.process = child;
      // Drain stderr; never forward provider credentials or user queries to the UI.
      void new Response(child.stderr).text();
      const reader = child.stdout.getReader();
      const startup = (async () => {
        let output = "";
        while (output.length < 4096) {
          const { done, value } = await reader.read();
          if (done) break;
          output += new TextDecoder().decode(value);
          const match = output.match(/http:\/\/127\.0\.0\.1:(\d+)/);
          if (match) {
            void (async () => {
              while (!(await reader.read()).done) {}
            })().catch(() => {});
            return `http://127.0.0.1:${match[1]}`;
          }
        }
        throw new Error(
          "meme_search 启动失败，请确认 Python 3.11+ 和服务目录可用",
        );
      })();
      let timer: ReturnType<typeof setTimeout>;
      try {
        return await Promise.race([
          startup,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("meme_search 启动超时")),
              10_000,
            );
          }),
        ]);
      } catch (error) {
        child.kill();
        this.endpoint = undefined;
        throw error;
      } finally {
        clearTimeout(timer!);
      }
    })());
  }
  private async request(path: string, body?: unknown): Promise<Response> {
    const origin = await this.start();
    return fetch(origin + path, {
      method: body ? "POST" : "GET",
      signal: AbortSignal.timeout(45_000),
      redirect: "error",
      headers: {
        Authorization: `Bearer ${this.bearer}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  }
  async status() {
    const [healthResponse, sourcesResponse] = await Promise.all([
      this.request("/health"),
      this.request("/v1/sources"),
    ]);
    if (!healthResponse.ok || !sourcesResponse.ok)
      throw new Error(
        "无法连接梗图服务，请检查 MEME_SEARCH_URL / MEME_API_KEY",
      );
    return {
      ...(await healthResponse.json()),
      ...(await sourcesResponse.json()),
    };
  }
  async search(input: Record<string, unknown>): Promise<MemeSearchResponse> {
    const response = await this.request("/v1/search", {
      query: input.query,
      sources: input.sources,
      limit: input.limit ?? 24,
      safe: true,
      ...(input.cursor ? { cursor: input.cursor } : {}),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error?.message ?? "梗图搜索失败");
    for (const [key, value] of this.results)
      if (value.expires < Date.now()) this.results.delete(key);
    data.results = (data.results ?? []).map(
      (result: Record<string, unknown>) => {
        const item = { ...result, key: crypto.randomUUID() } as MemeResult;
        this.results.set(item.key, { item, expires: Date.now() + 30 * 60_000 });
        return item;
      },
    );
    while (this.results.size > 1000)
      this.results.delete(this.results.keys().next().value!);
    return data as MemeSearchResponse;
  }
  private item(key: string): MemeResult {
    const record = this.results.get(key);
    if (!record || record.expires < Date.now())
      throw new Error("梗图结果已过期，请重新搜索");
    return record.item;
  }
  async image(
    key: string,
    thumbnail = true,
  ): Promise<{ bytes: Uint8Array; mime: string }> {
    const item = this.item(key);
    let address = thumbnail
      ? item.thumbnail_url || item.image_url
      : item.image_url;
    let response: Response;
    if (/^\/assets\/[a-zA-Z0-9._-]+$/.test(address))
      response = await this.request(address);
    else {
      let remaining = 3;
      for (;;) {
        const url = publicMemeImageURL(address);
        response = await fetch(url, {
          redirect: "manual",
          signal: AbortSignal.timeout(15_000),
          headers: { Accept: "image/*" },
        });
        if (![301, 302, 303, 307, 308].includes(response.status)) break;
        const location = response.headers.get("location");
        await response.body?.cancel();
        if (!location || !remaining--) throw new Error("素材跳转次数过多");
        address = new URL(location, url).href;
      }
    }
    const bytes = await limitedBytes(response);
    return { bytes, mime: rasterType(bytes).mime };
  }
  async import(key: string, projectDirectory: string) {
    const item = this.item(key);
    const { bytes } = await this.image(key, false);
    const kind = rasterType(bytes);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const root = await realpath(projectDirectory);
    const destination = join(root, "assets", "memes");
    await mkdir(destination, { recursive: true });
    const rel = relative(root, await realpath(destination));
    if (rel === ".." || rel.startsWith(`..${sep}`))
      throw new Error("素材目录超出工程范围");
    const folder = join(
      destination,
      `${sha256.slice(0, 16)}-${crypto.randomUUID().slice(0, 8)}`,
    );
    await mkdir(folder);
    try {
      const original = join(folder, `original${kind.extension}`);
      await writeFile(original, bytes);
      let path = original;
      if (kind.animated) {
        path = join(folder, "animation.webm");
        const convert = Bun.spawn(
          [
            "ffmpeg",
            "-v",
            "error",
            "-y",
            "-i",
            original,
            "-an",
            "-c:v",
            "libvpx-vp9",
            "-pix_fmt",
            "yuva420p",
            "-auto-alt-ref",
            "0",
            path,
          ],
          { stdout: "ignore", stderr: "pipe" },
        );
        const error = await new Response(convert.stderr).text();
        if ((await convert.exited) !== 0)
          throw new Error(`动画素材转换失败：${error.slice(-400)}`);
      }
      await writeFile(
        join(folder, "source.json"),
        JSON.stringify(
          {
            ...item,
            key: undefined,
            downloaded_sha256: sha256,
            imported_at: new Date().toISOString(),
            original_file: `original${kind.extension}`,
          },
          null,
          2,
        ) + "\n",
      );
      return {
        path: relative(root, path).split(sep).join("/"),
        extension: kind.animated ? ".webm" : kind.extension,
        name: item.title,
        origin: item.source,
        animated: kind.animated,
        sha256,
      };
    } catch (error) {
      await rm(folder, { recursive: true, force: true });
      throw error;
    }
  }
  async close(): Promise<void> {
    this.closed = true;
    this.process?.kill();
    if (this.process) await this.process.exited;
    this.results.clear();
  }
}
