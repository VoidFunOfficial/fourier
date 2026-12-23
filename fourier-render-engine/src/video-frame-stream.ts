import { type ChildProcessByStdio, spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { zlibSync } from "fflate";
import { fail } from "./errors.ts";
import { frameWorkingBytes } from "./frame-buffer.ts";
import { runFrameCommand } from "./frame-command.ts";
import type { ResolvedProject, VideoNode } from "./types.ts";
import { videoFitFilters } from "./visual-renderer.ts";

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(type: Uint8Array, data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < type.length; i++)
    c = CRC_TABLE[(c ^ type[i]!) & 0xff]! ^ (c >>> 8);
  for (let i = 0; i < data.length; i++)
    c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.byteLength);
  const view = new DataView(out.buffer);
  const tag = new TextEncoder().encode(type);
  view.setUint32(0, data.byteLength);
  out.set(tag, 4);
  out.set(data, 8);
  view.setUint32(8 + data.byteLength, crc32(tag, data));
  return out;
}

const IEND_CHUNK = pngChunk("IEND", new Uint8Array(0));

/** Encode tightly-packed RGBA pixels into a fast lossless PNG without spawning FFmpeg. */
export function encodeRgbaPng(
  rgba: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const src = y * stride;
    const dst = y * (stride + 1);
    raw[dst] = 0; // filter None
    raw.set(rgba.subarray(src, src + stride), dst + 1);
  }
  const compressed = zlibSync(raw, { level: 1 });
  const ihdrData = new Uint8Array(13);
  const ihdrView = new DataView(ihdrData.buffer);
  ihdrView.setUint32(0, width);
  ihdrView.setUint32(4, height);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 6; // RGBA
  const ihdr = pngChunk("IHDR", ihdrData);
  const idat = pngChunk("IDAT", compressed);
  const png = new Uint8Array(
    PNG_SIGNATURE.byteLength +
      ihdr.byteLength +
      idat.byteLength +
      IEND_CHUNK.byteLength,
  );
  let offset = 0;
  png.set(PNG_SIGNATURE, offset);
  offset += PNG_SIGNATURE.byteLength;
  png.set(ihdr, offset);
  offset += ihdr.byteLength;
  png.set(idat, offset);
  offset += idat.byteLength;
  png.set(IEND_CHUNK, offset);
  return png;
}

const MAX_SEQUENTIAL_SKIP_FRAMES = 30;

/** Persistent single-process raw RGBA decoder for sequential video frames. */
export class SequentialVideoDecoder {
  readonly #ffmpegPath: string;
  readonly #project: ResolvedProject;
  readonly #node: VideoNode;
  readonly #frameBytes: number;
  readonly #startFrame: number;
  readonly #highWaterBytes: number;
  #child: ChildProcessByStdio<null, Readable, Readable> | undefined;
  #exited: Promise<number | null> | undefined;
  #stderr = "";
  #chunks: Uint8Array[] = [];
  #headOffset = 0;
  #queuedBytes = 0;
  #nextFrame: number;
  #ended = false;
  #closed = false;
  #serial: Promise<unknown> = Promise.resolve();
  #pendingWake: (() => void) | undefined;

  constructor(
    project: ResolvedProject,
    node: VideoNode,
    ffmpegPath = "ffmpeg",
    startFrame = 0,
  ) {
    this.#project = project;
    this.#node = node;
    this.#ffmpegPath = ffmpegPath;
    this.#frameBytes = Math.round(node.width) * Math.round(node.height) * 4;
    this.#startFrame = Math.max(0, startFrame);
    this.#nextFrame = this.#startFrame;
    this.#highWaterBytes = Math.max(1, this.#frameBytes * 2);
  }

  get nextFrame(): number {
    return this.#nextFrame;
  }

  get closed(): boolean {
    return this.#closed;
  }

  async readRgba(
    frame: number,
    signal: AbortSignal,
  ): Promise<Uint8Array | undefined> {
    const run = async (): Promise<Uint8Array | undefined> => {
      if (this.#closed || signal.aborted)
        fail("RENDER_CANCELLED", "视频解码已取消");
      if (
        frame < this.#nextFrame ||
        frame - this.#nextFrame > MAX_SEQUENTIAL_SKIP_FRAMES ||
        frame >= this.#node.durationFrames
      ) {
        return undefined;
      }
      this.#ensureStarted();
      while (this.#nextFrame < frame) {
        const skipped = await this.#readOneFrame(signal);
        if (!skipped) return undefined;
        this.#nextFrame++;
      }
      const rgba = await this.#readOneFrame(signal);
      if (!rgba) return undefined;
      this.#nextFrame++;
      if (this.#nextFrame >= this.#node.durationFrames) {
        void this.close();
      }
      return rgba;
    };
    const next = this.#serial.then(run, run);
    this.#serial = next.catch(() => {});
    return next;
  }

  #ensureStarted(): void {
    if (this.#child || this.#ended) return;
    const node = this.#node;
    const project = this.#project;
    const fit = videoFitFilters(node).join(",");
    const remainingFrames = Math.max(1, node.durationFrames - this.#startFrame);
    const fastSeek =
      this.#startFrame > 0 && !node.loop && Math.abs(node.rate - 1) < 1e-9;
    const source = fastSeek
      ? `fps=${project.canvas.fpsSource},format=rgba,${fit}`
      : `trim=start=${node.inFrame / project.canvas.fps},setpts=(PTS-STARTPTS)/${node.rate},` +
        `fps=${project.canvas.fpsSource},` +
        (this.#startFrame > 0
          ? `trim=start_frame=${this.#startFrame},setpts=PTS-STARTPTS,`
          : "") +
        `format=rgba,${fit}`;
    const args = [
      "-v",
      "error",
      "-filter_complex_threads",
      "1",
      ...(node.loop ? ["-stream_loop", "-1"] : []),
      ...(fastSeek
        ? [
            "-ss",
            String((node.inFrame + this.#startFrame) / project.canvas.fps),
          ]
        : []),
      "-i",
      node.sourcePath,
      "-vf",
      source,
      "-frames:v",
      String(remainingFrames),
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgba",
      "pipe:1",
    ];
    const child = spawn(this.#ffmpegPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.#child = child;
    this.#exited = new Promise<number | null>((resolve) =>
      child.once("close", resolve),
    );
    child.stderr.on("data", (chunk: Buffer) => {
      this.#stderr = (this.#stderr + chunk.toString()).slice(-12_000);
    });
    child.stdout.on("data", (chunk: Buffer) => {
      if (this.#closed) return;
      if (chunk.byteLength > 0) {
        this.#chunks.push(chunk);
        this.#queuedBytes += chunk.byteLength;
        if (this.#queuedBytes >= this.#highWaterBytes) {
          child.stdout.pause();
        }
      }
      this.#pendingWake?.();
    });
    child.stdout.once("end", () => {
      this.#ended = true;
      this.#pendingWake?.();
    });
    child.once("error", () => {
      this.#ended = true;
      this.#pendingWake?.();
    });
  }

  async #readOneFrame(signal: AbortSignal): Promise<Uint8Array | undefined> {
    while (this.#queuedBytes < this.#frameBytes) {
      if (this.#closed || signal.aborted)
        fail("RENDER_CANCELLED", "视频解码已取消");
      if (this.#ended) {
        const code = this.#exited ? await this.#exited : 1;
        if (code !== 0) {
          fail("VISUAL_RENDER_FAILED", "持久视频解码失败", {
            exitCode: code,
            stderr: this.#stderr,
          });
        }
        return undefined;
      }
      if (this.#child?.stdout.isPaused()) {
        this.#child.stdout.resume();
      }
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          this.#pendingWake = undefined;
          reject(new Error("RENDER_CANCELLED"));
        };
        this.#pendingWake = () => {
          signal.removeEventListener("abort", onAbort);
          this.#pendingWake = undefined;
          resolve();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      }).catch((error) => {
        if (error instanceof Error && error.message === "RENDER_CANCELLED") {
          fail("RENDER_CANCELLED", "视频解码已取消");
        }
        throw error;
      });
    }
    const frame = new Uint8Array(this.#frameBytes);
    let written = 0;
    while (written < this.#frameBytes && this.#chunks.length > 0) {
      const head = this.#chunks[0]!;
      const available = head.byteLength - this.#headOffset;
      const take = Math.min(this.#frameBytes - written, available);
      frame.set(
        head.subarray(this.#headOffset, this.#headOffset + take),
        written,
      );
      written += take;
      this.#headOffset += take;
      if (this.#headOffset >= head.byteLength) {
        this.#chunks.shift();
        this.#headOffset = 0;
      }
    }
    this.#queuedBytes -= written;
    if (
      !this.#ended &&
      !this.#closed &&
      this.#queuedBytes < this.#highWaterBytes &&
      this.#child?.stdout.isPaused()
    ) {
      this.#child.stdout.resume();
    }
    return frame;
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#pendingWake?.();
    const child = this.#child;
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        /* exited */
      }
    }
    if (this.#exited) await this.#exited.catch(() => undefined);
    this.#chunks = [];
    this.#headOffset = 0;
    this.#queuedBytes = 0;
  }
}

/** Single-frame fallback with input-side fast seek when non-looping & rate === 1. */
export async function runSingleVideoFrame(
  ffmpegPath: string,
  project: ResolvedProject,
  node: VideoNode,
  frame: number,
  signal: AbortSignal,
  extraInputs: Uint8Array[] = [],
  buildFilterComplex?: (sourceFilter: string) => {
    filterComplex: string;
    map: string;
  },
): Promise<Uint8Array> {
  const fit = videoFitFilters(node).join(",");
  const fastSeek = !node.loop && Math.abs(node.rate - 1) < 1e-9;
  const seekSeconds = (node.inFrame + frame) / project.canvas.fps;
  const source = fastSeek
    ? `fps=${project.canvas.fpsSource},trim=end_frame=1,setpts=PTS-STARTPTS,format=rgba,${fit}`
    : `trim=start=${node.inFrame / project.canvas.fps},setpts=(PTS-STARTPTS)/${node.rate},` +
      `fps=${project.canvas.fpsSource},trim=start_frame=${frame}:end_frame=${frame + 1},setpts=PTS-STARTPTS,format=rgba,${fit}`;
  const args = [
    ffmpegPath,
    "-v",
    "error",
    "-filter_complex_threads",
    "1",
    ...(node.loop ? ["-stream_loop", "-1"] : []),
    ...(fastSeek ? ["-ss", String(seekSeconds)] : []),
    "-i",
    node.sourcePath,
  ];
  if (buildFilterComplex) {
    for (let i = 0; i < extraInputs.length; i++) {
      args.push("-f", "image2pipe", "-i", `pipe:${i + 3}`);
    }
    const { filterComplex, map } = buildFilterComplex(source);
    args.push("-filter_complex", filterComplex, "-map", map);
  } else {
    args.push("-vf", source);
  }
  args.push("-frames:v", "1", "-c:v", "png", "-f", "image2pipe", "pipe:1");
  return runFrameCommand(
    args,
    extraInputs,
    frameWorkingBytes(node.width, node.height),
    signal,
  );
}

/** Decode a PNG buffer to tightly packed RGBA pixels when raw fallback is needed. */
export async function decodePngToRgba(
  ffmpegPath: string,
  png: Uint8Array,
  width: number,
  height: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const w = Math.round(width);
  const h = Math.round(height);
  return runFrameCommand(
    [
      ffmpegPath,
      "-v",
      "error",
      "-f",
      "image2pipe",
      "-c:v",
      "png",
      "-i",
      "pipe:3",
      "-vf",
      `scale=${w}:${h},format=rgba`,
      "-frames:v",
      "1",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgba",
      "pipe:1",
    ],
    [png],
    w * h * 4 + 64 * 1024,
    signal,
  );
}
