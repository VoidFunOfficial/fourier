import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { extname, join } from "node:path";
import {
  effectiveFreeMemoryBytes,
  effectiveTotalMemoryBytes,
  spawnRenderProcess,
} from "@fourier-video/core/timeline";
import { fail, RenderEngineError } from "./errors.ts";
import {
  buildFfmpegPlan,
  executeFfmpegCommand,
  executeFfmpegPlan,
  type FfmpegOutputProfile,
  type FfmpegPlan,
  type FfmpegSelection,
  type FrameRange,
} from "./ffmpeg.ts";
import {
  invalidateVideoToolboxProbe,
  probeVideoToolbox,
  resolveFfmpegEncoding,
  resolveFfmpegThreads,
  resolveVideoEncoder,
} from "./ffmpeg-encoding.ts";
import type { FrameBufferBudget } from "./frame-buffer.ts";
import { MediaPipes } from "./media-pipes.ts";
import { withEncoder } from "./render-concurrency.ts";
import { emitDiagnostic } from "./render-diagnostics.ts";
import { SampleClock } from "./time.ts";
import type {
  RenderModuleUnit,
  RenderOptions,
  ResolvedProject,
} from "./types.ts";
import type { PreparedVisual } from "./visual-renderer.ts";

const MIN_PARALLEL_CHUNK_FRAMES = 60;
const MIN_FRAMES_PER_CHUNK = 30;
const MIN_PARALLEL_PIXELS = 640 * 360;
const CHUNK_TIMESCALE = 90_000;

export function planParallelChunks(
  project: ResolvedProject,
  options: RenderOptions,
  output: string,
  profile: FfmpegOutputProfile,
  environment = process.env.FOURIER_PARALLEL_CHUNKS,
): FrameRange[] {
  if (profile !== "final") return [];
  if (![".mp4", ".mov"].includes(extname(output).toLowerCase())) return [];
  if (project.totalFrames < MIN_PARALLEL_CHUNK_FRAMES) return [];
  if (project.canvas.width * project.canvas.height < MIN_PARALLEL_PIXELS)
    return [];

  const envRaw = environment?.trim() ?? "";
  if (envRaw === "1") return [];
  const envChunks = Number(envRaw);
  const defaultChunks = Math.min(
    4,
    Math.max(2, Math.floor(availableParallelism() / 4)),
  );
  const requestedChunks =
    options.fastRenderParallel !== undefined && options.fastRenderParallel > 1
      ? options.fastRenderParallel
      : Number.isSafeInteger(envChunks) && envChunks > 1
        ? envChunks
        : defaultChunks;
  const maxChunks = Math.min(8, requestedChunks);
  const chunkCount = Math.min(
    maxChunks,
    Math.floor(project.totalFrames / MIN_FRAMES_PER_CHUNK),
  );
  if (chunkCount < 2) return [];

  const gop = Math.max(1, Math.round(project.canvas.fps));
  const sceneBounds = new Set<number>();
  for (const scene of project.sceneNodes) {
    if (!scene.enabled) continue;
    if (
      scene.startFrame > 0 &&
      scene.startFrame < project.totalFrames &&
      scene.startFrame % gop === 0
    ) {
      sceneBounds.add(scene.startFrame);
    }
    if (
      scene.endFrame > 0 &&
      scene.endFrame < project.totalFrames &&
      scene.endFrame % gop === 0
    ) {
      sceneBounds.add(scene.endFrame);
    }
  }

  const cuts: number[] = [0];
  for (let i = 1; i < chunkCount; i++) {
    const ideal = Math.round((project.totalFrames * i) / chunkCount);
    let candidate = Math.round(ideal / gop) * gop;
    let bestScene: number | undefined;
    let bestDistance = gop + 1;
    for (const bound of sceneBounds) {
      const distance = Math.abs(bound - ideal);
      if (distance <= gop && distance < bestDistance) {
        bestDistance = distance;
        bestScene = bound;
      }
    }
    if (bestScene !== undefined) candidate = bestScene;
    const minAllowed = cuts[cuts.length - 1]! + gop;
    const maxAllowed = project.totalFrames - (chunkCount - i) * gop;
    candidate = Math.max(minAllowed, Math.min(maxAllowed, candidate));
    if (candidate > cuts[cuts.length - 1]! && candidate < project.totalFrames) {
      cuts.push(candidate);
    }
  }
  cuts.push(project.totalFrames);

  if (cuts.length - 1 < 2) return [];
  return Array.from({ length: cuts.length - 1 }, (_, i) => ({
    startFrame: cuts[i]!,
    endFrame: cuts[i + 1]!,
  }));
}

export function chunkFfmpegThreads(
  requested: number | undefined,
  chunkCount: number,
  appleSilicon = process.platform === "darwin" && process.arch === "arm64",
): number | undefined {
  const total = resolveFfmpegThreads(
    requested,
    process.env.FOURIER_FFMPEG_THREADS,
    appleSilicon,
  );
  if (total === 0) return 0;
  const effective = total ?? 8;
  return Math.max(2, Math.floor(effective / Math.max(1, chunkCount)));
}

export function chunkTimescaleStep(fpsSource: string): {
  timescale: bigint;
  step: bigint;
} {
  const fps = new SampleClock(fpsSource).fps;
  const base = BigInt(CHUNK_TIMESCALE);
  const timescale = base % fps.numerator === 0n ? base : fps.numerator * 1000n;
  const step = (timescale * fps.denominator) / fps.numerator;
  return { timescale, step };
}

export function maxParallelChunkWorkers(
  project: ResolvedProject,
  chunks: readonly FrameRange[],
  requestedParallel?: number,
  memoryBytes?: number,
): number {
  if (chunks.length <= 1) return 1;
  let maxInputs = 1;
  for (const chunk of chunks) {
    let overlapping = 0;
    for (const node of project.nodes) {
      if (
        node.enabled &&
        node.kind !== "audio" &&
        node.startFrame < chunk.endFrame &&
        node.endFrame > chunk.startFrame
      ) {
        overlapping++;
      }
    }
    for (const mod of [...project.sceneNodes, ...project.templateNodes]) {
      if (
        mod.enabled &&
        mod.startFrame < chunk.endFrame &&
        mod.endFrame > chunk.startFrame
      ) {
        overlapping++;
      }
    }
    if (overlapping > maxInputs) maxInputs = overlapping;
  }
  const frameBytes = Math.max(
    1,
    project.canvas.width * project.canvas.height * 4,
  );
  const perWorkerBytes = Math.max(
    512 * 1024 * 1024,
    frameBytes * (64 + Math.min(maxInputs, 16) * 32),
  );
  const totalBytes = effectiveTotalMemoryBytes();
  const freeBytes = effectiveFreeMemoryBytes();
  const memBudget =
    memoryBytes ?? Math.min(totalBytes * 0.45, freeBytes * 0.75);
  const memWorkers = Math.max(
    1,
    Math.min(4, Math.floor(memBudget / perWorkerBytes)),
  );
  const requestedCap =
    requestedParallel !== undefined && requestedParallel > 1
      ? requestedParallel
      : 4;
  return Math.max(1, Math.min(chunks.length, 4, memWorkers, requestedCap));
}

function seconds(frame: number, fps: string): string {
  const time = new SampleClock(fps).frameStart(frame);
  return (Number(time.numerator) / Number(time.denominator)).toFixed(12);
}

async function runChunkEncode(
  args: string[],
  ffmpegPath: string,
  signal: AbortSignal,
): Promise<void> {
  const child = await spawnRenderProcess([ffmpegPath, ...args], {
    stdout: "ignore",
    stderr: "pipe",
    signal,
  });
  if (!(child.stderr instanceof ReadableStream)) {
    fail("INTERNAL_ERROR", "FFmpeg 分片错误输出管道不可读");
  }
  const stderrPromise = new Response(child.stderr).text();
  try {
    const [code, stderr] = await Promise.all([child.exited, stderrPromise]);
    if (signal.aborted) fail("RENDER_CANCELLED", "并行分片编码已取消");
    if (code !== 0) {
      fail("FFMPEG_FAILED", "FFmpeg 分片编码失败", {
        exitCode: code,
        stderr: stderr.trim().slice(-12_000),
      });
    }
  } catch (error) {
    child.kill();
    await Promise.allSettled([child.exited, stderrPromise]);
    throw error;
  }
}

export async function renderParallelChunks(input: {
  project: ResolvedProject;
  prepared: Map<string, PreparedVisual>;
  units: ReadonlyMap<string, RenderModuleUnit>;
  output: string;
  temporaryDirectory: string;
  options: RenderOptions;
  selection: FfmpegSelection;
  chunks: readonly FrameRange[];
  budget?: FrameBufferBudget;
}): Promise<string> {
  const {
    project,
    prepared,
    units,
    output,
    temporaryDirectory,
    options,
    selection,
    chunks,
  } = input;
  const pipes = selection.pipes;
  if (!pipes) fail("INTERNAL_ERROR", "并行分片编码缺少流式管道");

  const ffmpegPath = options.ffmpegPath ?? "ffmpeg";
  const requested = resolveVideoEncoder(options.videoEncoder);
  const maxWorkers = maxParallelChunkWorkers(
    project,
    chunks,
    options.fastRenderParallel,
  );
  const perChunkThreads = chunkFfmpegThreads(options.ffmpegThreads, maxWorkers);
  let effectiveOptions: RenderOptions = {
    ...options,
    ...(perChunkThreads === undefined
      ? {}
      : { ffmpegThreads: perChunkThreads }),
  };
  let encoding = resolveFfmpegEncoding(
    effectiveOptions,
    project.canvas.width,
    project.canvas.height,
  );
  if (encoding.encoder === "h264_videotoolbox" && requested === "auto") {
    const probe = await probeVideoToolbox(ffmpegPath);
    if (options.signal?.aborted) fail("RENDER_CANCELLED", "渲染已取消");
    if (!probe.available) {
      emitDiagnostic(options, {
        phase: "encoding",
        scope: "ffmpeg/encoder",
        status: "info",
        message: "VideoToolbox 当前不可用，使用 libx264",
        details: { reason: probe.reason },
      });
      const software: RenderOptions = {
        ...effectiveOptions,
        videoEncoder: "libx264",
      };
      delete software.videoQuality;
      effectiveOptions = software;
      encoding = resolveFfmpegEncoding(
        effectiveOptions,
        project.canvas.width,
        project.canvas.height,
      );
    }
  }

  emitDiagnostic(options, {
    phase: "encoding",
    scope: "composition/parallel-chunks",
    status: "info",
    message: `启用 ${chunks.length} 路 GOP 对齐并行分片编码`,
    details: {
      chunks,
      encoder: encoding.encoder,
      perChunkThreads: effectiveOptions.ffmpegThreads ?? "auto",
    },
  });

  const { timescale, step } = chunkTimescaleStep(project.canvas.fpsSource);
  const sharedBudget = input.budget ?? pipes.budget;
  const chunkPrefetch = Math.max(1, Math.min(2, Math.floor(4 / maxWorkers)));
  const createdChunkPaths: string[] = [];
  let listPath: string | undefined;

  const encodeAll = async (
    encoderOptions: RenderOptions,
    encoderName: string,
  ): Promise<string[]> => {
    const controller = new AbortController();
    const combinedSignal = options.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal;
    let completedFrames = 0;
    const results: string[] = new Array(chunks.length);
    let cursor = 0;
    try {
      await Promise.all(
        Array.from({ length: maxWorkers }, async () => {
          while (cursor < chunks.length) {
            if (combinedSignal.aborted) {
              fail("RENDER_CANCELLED", "并行分片编码已取消");
            }
            const index = cursor++;
            const chunk = chunks[index];
            if (!chunk) return;
            const startedAt = performance.now();
            emitDiagnostic(options, {
              phase: "encoding",
              scope: `composition/parallel-chunks/${index}`,
              status: "start",
              message: `开始编码分片 ${index + 1}/${chunks.length} (${chunk.startFrame}-${chunk.endFrame})`,
              details: { index, chunk },
            });
            const chunkPipes = new MediaPipes(sharedBudget);
            await chunkPipes.start();
            const chunkPath = join(
              temporaryDirectory,
              `chunk-${index}-${randomUUID()}.mp4`,
            );
            createdChunkPaths.push(chunkPath);
            const filterPath = join(
              temporaryDirectory,
              `chunk-filter-${index}-${randomUUID()}.txt`,
            );
            try {
              const plan = buildFfmpegPlan(
                project,
                prepared,
                output,
                encoderOptions,
                units,
                "final",
                {
                  ...selection,
                  pipes: chunkPipes,
                  prefetchFrames: chunkPrefetch,
                  streams: "video",
                  videoRange: chunk,
                },
              );
              await Bun.write(filterPath, plan.filterGraph);
              const args = plan.args.map((arg) =>
                arg === "__FILTER_SCRIPT__" ? filterPath : arg,
              );
              args.splice(args.indexOf("-movflags"));
              args.push(
                ...(encoderName === "h264_videotoolbox" ? ["-bf", "0"] : []),
                "-video_track_timescale",
                String(timescale),
                chunkPath,
              );
              await withEncoder(combinedSignal, () =>
                runChunkEncode(args, ffmpegPath, combinedSignal),
              );
              chunkPipes.throwIfFailed();
              results[index] = chunkPath;
              completedFrames += chunk.endFrame - chunk.startFrame;
              const elapsedMs = Math.round(performance.now() - startedAt);
              emitDiagnostic(options, {
                phase: "encoding",
                scope: `composition/parallel-chunks/${index}`,
                status: "complete",
                message: `分片 ${index + 1}/${chunks.length} 编码完成`,
                elapsedMs,
                details: { index, chunk },
              });
              options.onProgress?.({
                phase: "encoding",
                progress: Math.min(0.95, completedFrames / project.totalFrames),
                frame: completedFrames,
                totalFrames: project.totalFrames,
                message: `并行分片已编码 ${completedFrames}/${project.totalFrames} 帧`,
              });
            } finally {
              await chunkPipes.close();
              if (!options.keepTemporaryFiles) {
                await rm(filterPath, { force: true }).catch(() => {});
              }
            }
          }
        }),
      );
      return results;
    } catch (error) {
      controller.abort();
      throw error;
    }
  };

  try {
    let chunkPaths: string[];
    try {
      chunkPaths = await encodeAll(
        {
          ...effectiveOptions,
          videoEncoder: encoding.encoder,
        },
        encoding.encoder,
      );
    } catch (error) {
      const stderr =
        error instanceof RenderEngineError
          ? String(error.details?.stderr ?? "")
          : "";
      if (
        requested === "auto" &&
        encoding.encoder === "h264_videotoolbox" &&
        !options.signal?.aborted &&
        error instanceof RenderEngineError &&
        error.code === "FFMPEG_FAILED" &&
        /\[h264_videotoolbox\b[^\n]*(?:session|not supported|failed|error|Error)/i.test(
          stderr,
        )
      ) {
        invalidateVideoToolboxProbe(ffmpegPath);
        emitDiagnostic(options, {
          phase: "encoding",
          scope: "ffmpeg/encoder",
          status: "info",
          message: "VideoToolbox 并行分片失败，回退至单路渲染",
          details: { reason: stderr.slice(-2000) },
        });
        const software: RenderOptions = { ...options, videoEncoder: "libx264" };
        delete software.videoQuality;
        return await executeFfmpegPlan(
          project,
          prepared,
          output,
          temporaryDirectory,
          software,
          units,
          "final",
          selection,
        );
      }
      throw error;
    }

    const list: string[] = ["ffconcat version 1.0"];
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!;
      const chunkPath = chunkPaths[i]!;
      list.push(
        `file '${chunkPath.replace(/'/g, "'\\''")}'`,
        `duration ${seconds(chunk.endFrame - chunk.startFrame, project.canvas.fpsSource)}`,
      );
    }
    listPath = join(
      temporaryDirectory,
      `parallel-chunks-${randomUUID()}.ffconcat`,
    );
    await Bun.write(listPath, `${list.join("\n")}\n`);
    const concatInput = [
      "-protocol_whitelist",
      "file",
      "-f",
      "concat",
      "-safe",
      "0",
      "-auto_convert",
      "0",
      "-i",
      listPath,
    ];

    const bsfArgs = [
      "-video_track_timescale",
      String(timescale),
      "-bsf:v",
      `setts=pts=N*${step}:dts=N*${step}:duration=${step}:time_base=1/${timescale}`,
    ];

    const plan: FfmpegPlan = buildFfmpegPlan(
      project,
      new Map(),
      output,
      options,
      units,
      "final",
      { streams: "audio" },
    );
    plan.args.splice(
      plan.args.indexOf("-filter_complex_script"),
      0,
      ...concatInput,
    );
    plan.args.splice(
      plan.args.length - 1,
      0,
      "-map",
      `${plan.inputCount}:v:0`,
      "-c:v",
      "copy",
      ...bsfArgs,
    );

    return await executeFfmpegCommand(
      project,
      plan,
      output,
      temporaryDirectory,
      options,
      "final",
      async () => {
        pipes.throwIfFailed();
        await selection.beforeCommit?.();
      },
    );
  } finally {
    await Promise.allSettled([
      ...createdChunkPaths.map((path) => rm(path, { force: true })),
      ...(listPath ? [rm(listPath, { force: true })] : []),
    ]);
  }
}
