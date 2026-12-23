import { existsSync } from "node:fs";
import { copyFile, mkdir, rm } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { spawnRenderProcess } from "@fourier-video/core/timeline";
import { CacheIndexStore } from "./cache-index-store.ts";
import { contentKey, fileStamp, hashFile } from "./content-index.ts";
import { fail } from "./errors.ts";
import {
  commitOutput,
  createTemporaryOutput,
  type FrameRange,
  REUSE_ENCODING_REVISION,
} from "./ffmpeg.ts";
import {
  resolveFfmpegEncoding,
  resolveFfmpegThreads,
} from "./ffmpeg-encoding.ts";
import type {
  IndexedVideoInterval,
  RenderCacheIndex,
} from "./render-cache-index.ts";
import { projectDomProfile, resolvePreviewFps } from "./render-profile.ts";
import { SampleClock } from "./time.ts";
import type { RenderOptions, ResolvedProject } from "./types.ts";
import type { PreparedTimelineArtifact } from "./visual-renderer.ts";

export interface OutputSnapshot {
  schema: "fourier-output-reuse-v1";
  output: string;
  sha256: string;
  size: number;
  videoKey: string;
  audioKey: string;
  encodingKey: string;
  totalFrames: number;
  fpsSource: string;
  intervals: IndexedVideoInterval[];
  dependencies: RenderCacheIndex["dependencies"];
  nodes: RenderCacheIndex["nodes"];
  artifacts: readonly PreparedTimelineArtifact[];
  /** Only our verified closed-GOP encoder can supply reusable packet ranges. */
  closedGop: boolean;
}

export function outputEncodingKey(
  project: ResolvedProject,
  options: RenderOptions,
  toolIdentity: string,
): string {
  return contentKey({
    revision: REUSE_ENCODING_REVISION,
    toolIdentity,
    encoding: resolveFfmpegEncoding(
      options,
      project.canvas.width,
      project.canvas.height,
    ),
    threads: resolveFfmpegThreads(options.ffmpegThreads) ?? "auto",
    canvas: {
      width: project.canvas.width,
      height: project.canvas.height,
      fps: project.canvas.fpsSource,
      colorSpace: project.canvas.colorSpace,
    },
    container: extname(options.output).toLowerCase(),
    runtime: projectDomProfile(options).hash,
    ...(options.renderMethod === "preview"
      ? { previewFps: resolvePreviewFps("preview", options.previewFps) }
      : {}),
  });
}

function validSnapshot(value: unknown): value is OutputSnapshot {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Partial<OutputSnapshot>;
  return (
    record.schema === "fourier-output-reuse-v1" &&
    typeof record.output === "string" &&
    typeof record.sha256 === "string" &&
    /^[a-f0-9]{64}$/.test(record.sha256) &&
    Number.isSafeInteger(record.size) &&
    (record.size ?? 0) > 0 &&
    [record.videoKey, record.audioKey, record.encodingKey].every(
      (key) => typeof key === "string" && /^[a-f0-9]{64}$/.test(key),
    ) &&
    Number.isSafeInteger(record.totalFrames) &&
    (record.totalFrames ?? 0) > 0 &&
    typeof record.fpsSource === "string" &&
    typeof record.closedGop === "boolean" &&
    Array.isArray(record.artifacts) &&
    record.artifacts.every(
      (artifact) =>
        typeof artifact === "object" &&
        artifact !== null &&
        typeof artifact.snapshotId === "string" &&
        typeof artifact.nodeId === "string" &&
        typeof artifact.profile?.hash === "string",
    ) &&
    Array.isArray(record.intervals) &&
    record.intervals.every(
      (part) =>
        part &&
        Number.isSafeInteger(part.startFrame) &&
        Number.isSafeInteger(part.endFrame) &&
        part.startFrame >= 0 &&
        part.endFrame > part.startFrame &&
        part.endFrame <= record.totalFrames! &&
        typeof part.key === "string",
    )
  );
}

export class OutputReuseStore {
  readonly #store: CacheIndexStore;
  readonly #key: string;
  readonly #persistent: boolean;
  constructor(project: ResolvedProject) {
    this.#store = new CacheIndexStore(
      join(project.rootProjectDir, ".render-cache"),
    );
    this.#key = contentKey(
      resolve(project.sourcePath ?? join(project.projectDir, "main.tsx")),
    );
    this.#persistent = project.sourcePath !== undefined;
  }
  read(): OutputSnapshot | undefined {
    const value = this.#persistent
      ? this.#store.read("outputs", this.#key)
      : undefined;
    return validSnapshot(value) ? value : undefined;
  }
  save(snapshot: OutputSnapshot): boolean {
    return (
      this.#persistent && this.#store.write("outputs", this.#key, snapshot)
    );
  }
}

export async function verifiedOutput(
  snapshot: OutputSnapshot,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (signal?.aborted) fail("RENDER_CANCELLED", "成片校验已取消");
  try {
    const stamp = await fileStamp(snapshot.output);
    const digest = await hashFile(snapshot.output);
    if (signal?.aborted) fail("RENDER_CANCELLED", "成片校验已取消");
    if (
      digest.size !== snapshot.size ||
      digest.sha256 !== snapshot.sha256 ||
      (await fileStamp(snapshot.output)) !== stamp
    )
      return undefined;
    return stamp;
  } catch (error) {
    if (signal?.aborted) throw error;
    return undefined;
  }
}

export async function assertPreviousOutput(
  snapshot: OutputSnapshot,
  stamp: string,
): Promise<void> {
  if ((await fileStamp(snapshot.output).catch(() => "missing")) !== stamp)
    fail("REUSE_SOURCE_CHANGED", "复用期间上次成片发生变化");
}

export async function copyPreviousOutput(
  snapshot: OutputSnapshot,
  stamp: string,
  output: string,
  options: RenderOptions,
  beforeCommit: () => Promise<void>,
): Promise<void> {
  if (existsSync(output) && !options.overwrite)
    fail("OUTPUT_EXISTS", `输出文件已存在: ${output}`, { output });
  if (output === snapshot.output) {
    await beforeCommit();
    await assertPreviousOutput(snapshot, stamp);
    return;
  }
  await mkdir(dirname(output), { recursive: true });
  const temporary = createTemporaryOutput(output);
  try {
    await copyFile(snapshot.output, temporary);
    await beforeCommit();
    await assertPreviousOutput(snapshot, stamp);
    if (options.signal?.aborted) fail("RENDER_CANCELLED", "成片复用已取消");
    if (existsSync(output) && !options.overwrite)
      fail("OUTPUT_EXISTS", `输出文件已存在: ${output}`, { output });
    await commitOutput(temporary, output, options.overwrite);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Any unmatched interval invalidates its complete old/new extent. This is
 * deliberately conservative for changed boundaries, arbitrary component code
 * and effects; no unobserved frame is assumed to be unchanged. */
export function changedVideoRanges(
  previous: readonly IndexedVideoInterval[],
  current: readonly IndexedVideoInterval[],
  totalFrames: number,
): FrameRange[] {
  const same = new Set(
    previous.map((part) => `${part.startFrame}:${part.endFrame}:${part.key}`),
  );
  const dirty = current
    .filter(
      (part) => !same.has(`${part.startFrame}:${part.endFrame}:${part.key}`),
    )
    .map((part) => ({
      startFrame: Math.max(0, part.startFrame - 1),
      endFrame: Math.min(totalFrames, part.endFrame + 1),
    }));
  return mergeRanges(dirty);
}

export function mergeRanges(ranges: readonly FrameRange[]): FrameRange[] {
  const result: FrameRange[] = [];
  for (const range of [...ranges].sort((a, b) => a.startFrame - b.startFrame)) {
    const last = result.at(-1);
    if (last && range.startFrame <= last.endFrame)
      last.endFrame = Math.max(last.endFrame, range.endFrame);
    else result.push({ ...range });
  }
  return result;
}

export function expandToKeyframes(
  dirty: readonly FrameRange[],
  keyframes: readonly number[],
  totalFrames: number,
): FrameRange[] {
  if (keyframes[0] !== 0) return [{ startFrame: 0, endFrame: totalFrames }];
  return mergeRanges(
    dirty.map((range) => {
      let startFrame = 0;
      let endFrame = totalFrames;
      for (const frame of keyframes) {
        if (frame <= range.startFrame) startFrame = frame;
        if (frame >= range.endFrame) {
          endFrame = frame;
          break;
        }
      }
      return { startFrame, endFrame };
    }),
  );
}

export type VideoSignature = Record<string, string | number>;
export interface ReusableVideo {
  signature: VideoSignature;
  keyframes: number[];
  frames: number;
  timeBase: string;
}

async function probeStreams(
  path: string,
  options: RenderOptions,
): Promise<Record<string, unknown> | undefined> {
  const process = await spawnRenderProcess(
    [
      options.ffprobePath ?? "ffprobe",
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_streams",
      "-show_data_hash",
      "sha256",
      "-of",
      "json",
      path,
    ],
    {
      stdout: "pipe",
      stderr: "pipe",
      ...(options.signal ? { signal: options.signal } : {}),
    },
  );
  const [code, output] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ]);
  if (code !== 0) return undefined;
  const data: unknown = JSON.parse(output);
  if (
    !data ||
    typeof data !== "object" ||
    !("streams" in data) ||
    !Array.isArray(data.streams) ||
    data.streams.length !== 1
  )
    return undefined;
  return data.streams[0] as Record<string, unknown>;
}

/** Checks every packet on a bounded text stream: one CFR frame per packet,
 * zero-based matching PTS/DTS, positive equal durations, and actual keyframes.
 * B frames and incompatible time bases disable partial reuse. */
export async function inspectReusableVideo(
  path: string,
  project: ResolvedProject,
  options: RenderOptions,
): Promise<ReusableVideo | undefined> {
  const stream = await probeStreams(path, options);
  if (
    !stream ||
    stream.codec_name !== "h264" ||
    stream.has_b_frames !== 0 ||
    stream.width !== project.canvas.width ||
    stream.height !== project.canvas.height ||
    typeof stream.time_base !== "string" ||
    typeof stream.extradata_hash !== "string"
  )
    return undefined;
  const time = /^(\d+)\/(\d+)$/.exec(stream.time_base);
  if (!time || time[1] === "0" || time[2] === "0") return undefined;
  const clock = new SampleClock(project.canvas.fpsSource);
  const numerator = clock.fps.denominator * BigInt(time[2]!);
  const denominator = clock.fps.numerator * BigInt(time[1]!);
  if (numerator % denominator !== 0n) return undefined;
  const step = numerator / denominator;
  const child = await spawnRenderProcess(
    [
      options.ffprobePath ?? "ffprobe",
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_packets",
      "-show_entries",
      "packet=pts,dts,duration,flags",
      "-of",
      "compact=p=0:nk=0",
      path,
    ],
    {
      stdout: "pipe",
      stderr: "pipe",
      ...(options.signal ? { signal: options.signal } : {}),
    },
  );
  const errorText = new Response(child.stderr).text();
  let frames = 0;
  let valid = true;
  const keyframes: number[] = [];
  const reader = child.stdout!.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  const consume = (line: string) => {
    if (!line.startsWith("pts=")) return;
    const values = Object.fromEntries(
      line.split("|").map((field) => field.split("=", 2)),
    );
    const expected = String(BigInt(frames) * step);
    if (
      values.pts !== expected ||
      values.dts !== expected ||
      values.duration !== String(step)
    )
      valid = false;
    if (values.flags?.includes("K")) keyframes.push(frames);
    frames++;
    if (frames > project.totalFrames) valid = false;
  };
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      pending += decoder.decode(next.value, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) consume(line);
    }
    if (pending) consume(pending);
    const code = await child.exited;
    await errorText;
    if (options.signal?.aborted) fail("RENDER_CANCELLED", "编码数据校验已取消");
    if (
      code !== 0 ||
      !valid ||
      frames !== project.totalFrames ||
      keyframes[0] !== 0
    )
      return undefined;
    const signature: VideoSignature = {};
    for (const name of [
      "codec_name",
      "codec_tag_string",
      "profile",
      "level",
      "width",
      "height",
      "pix_fmt",
      "sample_aspect_ratio",
      "has_b_frames",
      "r_frame_rate",
      "time_base",
      "extradata_hash",
      "color_range",
      "color_space",
      "color_transfer",
      "color_primaries",
      "chroma_location",
    ]) {
      const value = stream[name];
      if (typeof value === "string" || typeof value === "number")
        signature[name] = value;
    }
    return { signature, keyframes, frames, timeBase: stream.time_base };
  } finally {
    await reader.cancel().catch(() => {});
    child.kill();
    await child.exited;
    await errorText;
  }
}

async function* packetHashes(
  path: string,
  options: RenderOptions,
): AsyncGenerator<string> {
  const child = await spawnRenderProcess(
    [
      options.ffprobePath ?? "ffprobe",
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_packets",
      "-show_data_hash",
      "sha256",
      "-show_entries",
      "packet=data_hash",
      "-of",
      "compact=p=0:nk=0",
      path,
    ],
    {
      stdout: "pipe",
      stderr: "pipe",
      ...(options.signal ? { signal: options.signal } : {}),
    },
  );
  const stderr = new Response(child.stderr).text();
  const reader = child.stdout!.getReader();
  let pending = "";
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      pending += decoder.decode(next.value, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        const digest = /(?:^|\|)data_hash=(SHA256:[a-f0-9]{64})(?:$|\|)/i.exec(
          line,
        )?.[1];
        if (digest) yield digest;
      }
    }
    if ((await child.exited) !== 0)
      fail("REUSE_INCOMPATIBLE", "无法校验复制区间的视频包", {
        stderr: (await stderr).slice(-2000),
      });
  } finally {
    child.kill();
    await reader.cancel().catch(() => {});
    await child.exited;
    await stderr;
  }
}

/** Timestamp repair alone cannot prove a seek selected the right GOP. Check
 * unchanged packets against their exact original positions without retaining
 * a packet index or decoding any copied frame. */
export async function verifyCopiedPackets(
  previous: string,
  output: string,
  copied: readonly FrameRange[],
  totalFrames: number,
  options: RenderOptions,
): Promise<boolean> {
  const old = packetHashes(previous, options);
  const current = packetHashes(output, options);
  let frame = 0;
  let interval = 0;
  try {
    for (;;) {
      const [left, right] = await Promise.all([old.next(), current.next()]);
      if (left.done || right.done)
        return (
          left.done === true && right.done === true && frame === totalFrames
        );
      while (copied[interval] && frame >= copied[interval]!.endFrame)
        interval++;
      const range = copied[interval];
      if (range && frame >= range.startFrame && left.value !== right.value)
        return false;
      frame++;
    }
  } finally {
    await Promise.allSettled([
      old.return(undefined),
      current.return(undefined),
    ]);
  }
}
