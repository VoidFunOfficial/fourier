import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import {
  type CompiledVisualArtifact,
  type CompileVisualArtifactOptions,
  compileVisualArtifact,
} from "./artifact-compiler.ts";
import { fail } from "./errors.ts";
import {
  captureParallelFrames,
  resolveFastRenderParallel,
  resolveFastRenderSpeed,
} from "./fast-render.ts";
import { type FrameWriter, withFrameStream } from "./frame-stream.ts";
import type { ArtifactHostOptions } from "./integration-types.ts";
import {
  frameSampling,
  type RenderMethod,
  resolvePreviewFps,
  resolveRenderMethod,
} from "./render-method.ts";
import { runFrameShards } from "./render-pool.ts";
import { spawnRenderProcess } from "./render-process.ts";
import { sampledSnapshotId } from "./render-profile.ts";
import { SampleClock } from "./time.ts";
import {
  effectiveDomPageCount,
  VisualTimelineRuntime,
} from "./visual-timeline-runtime.ts";

export interface RenderVisualArtifactVideoOptions {
  readonly renderMethod?: RenderMethod;
  /** Maximum distinct animation samples per second in preview exports. Defaults to 10. */
  readonly previewFps?: number;
  readonly fastRender?: boolean;
  readonly fastRenderSpeed?: number;
  /** Maximum export workers. Defaults to FAST_RENDER-PARA, then 1. */
  readonly fastRenderParallel?: number;
  readonly output: string;
  readonly overwrite?: boolean;
  readonly ffmpegPath?: string;
  readonly crf?: number;
  readonly preset?: string;
  /** Maximum number of DOM Timeline pages used to sample dynamic artifact frames. */
  readonly domPages?: number;
  /** Opaque artifact pixels are unchanged; transparent pixels are composited over this color. */
  readonly background?: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: (
    progress: Readonly<{
      phase: "rendering" | "encoding";
      frame: number;
      totalFrames: number;
    }>,
  ) => void;
}

export interface RenderVisualArtifactVideoResult {
  readonly output: string;
  readonly snapshotId: string;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly totalFrames: number;
  readonly durationSeconds: number;
  readonly byteLength: number;
  readonly sha256: string;
}

function cancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) fail("RENDER_CANCELLED", "Artifact 视频渲染已取消");
}

function validateOptions(options: RenderVisualArtifactVideoOptions): void {
  if (extname(options.output).toLowerCase() !== ".mp4") {
    fail("UNSUPPORTED_OUTPUT", "Artifact 视频输出格式必须是 .mp4");
  }
  if (
    options.crf !== undefined &&
    (!Number.isInteger(options.crf) || options.crf < 0 || options.crf > 51)
  ) {
    fail("INVALID_RENDER_OPTION", "crf 必须是 0—51 的整数");
  }
  if (options.preset !== undefined && options.preset.trim().length === 0) {
    fail("INVALID_RENDER_OPTION", "preset 必须是非空字符串");
  }
  if (
    options.domPages !== undefined &&
    (!Number.isInteger(options.domPages) || options.domPages <= 0)
  ) {
    fail("INVALID_RENDER_OPTION", "domPages 必须是正整数");
  }
  const background = options.background ?? "#101010";
  if (!/^#[0-9a-fA-F]{6}$/.test(background)) {
    fail("INVALID_RENDER_OPTION", "background 必须是 #RRGGBB 颜色");
  }
  cancelled(options.signal);
}

/**
 * Samples an SDK artifact on its DOM timeline and encodes a browser-compatible H.264 MP4.
 */
export async function renderVisualArtifactVideo(
  input: CompiledVisualArtifact | CompileVisualArtifactOptions,
  options: RenderVisualArtifactVideoOptions,
  integration: ArtifactHostOptions,
): Promise<RenderVisualArtifactVideoResult> {
  const renderMethod = resolveRenderMethod(
    options.renderMethod,
    options.fastRender,
  );
  const previewFps = resolvePreviewFps(renderMethod, options.previewFps);
  const fastRender = renderMethod === "fast";
  const fastRenderSpeed = resolveFastRenderSpeed(
    options.fastRenderSpeed,
    fastRender ? process.env.FAST_RENDER_SPEED : "",
  );
  const fastRenderParallel = resolveFastRenderParallel(
    options.fastRenderParallel,
  );
  validateOptions(options);
  const artifact =
    "sdkAbiVersion" in input
      ? input
      : await compileVisualArtifact(input, integration);
  const sampling = frameSampling(artifact.composition.fpsSource, previewFps);
  const clock = new SampleClock(artifact.composition.fpsSource);
  const output = resolve(options.output);
  if (!options.overwrite && existsSync(output)) {
    fail("OUTPUT_EXISTS", `输出文件已存在: ${output}`);
  }

  await mkdir(dirname(output), { recursive: true });
  const temporaryDirectory = await mkdtemp(
    join(tmpdir(), "fourier-artifact-video-"),
  );
  const frameDirectory = join(temporaryDirectory, "frames");
  const temporaryOutput = join(
    dirname(output),
    `.${basename(output, ".mp4")}.${randomUUID()}.mp4`,
  );
  await mkdir(frameDirectory, { recursive: true });

  const dynamicSamples = Math.ceil(
    artifact.composition.durationInFrames / sampling.stride,
  );
  const maximumDomPages = Math.min(
    dynamicSamples,
    effectiveDomPageCount(
      fastRender || fastRenderParallel > 1
        ? Math.min(fastRenderParallel, options.domPages ?? fastRenderParallel)
        : (options.domPages ?? 1),
      process.platform,
      fastRenderParallel > 1,
    ),
  );
  const runtime = new VisualTimelineRuntime({
    renderMethod,
    fastRenderSpeed,
    fastRenderParallel,
    maximumDomPages,
    resolveAuthorImport: integration.resolveAuthorImport,
  });
  const instances: Array<Awaited<ReturnType<VisualTimelineRuntime["open"]>>> =
    [];
  let isStatic = false;
  let sourceFrameCount = dynamicSamples;
  let encodedFrameCount = artifact.composition.durationInFrames;
  let sourceMediaPath: string | undefined;
  try {
    try {
      const first = await runtime.open(artifact);
      instances.push(first);
      if (first.isStatic) {
        isStatic = true;
        sourceFrameCount = 1;
        encodedFrameCount = artifact.composition.fps;
      } else {
        const additional = await Promise.allSettled(
          Array.from({ length: maximumDomPages - 1 }, () =>
            runtime.open(artifact),
          ),
        );
        for (const result of additional)
          if (result.status === "fulfilled") instances.push(result.value);
        const failed = additional.find(
          (result) => result.status === "rejected",
        );
        if (failed?.status === "rejected") throw failed.reason;
      }
      const renderFrames = async (writeFrame: FrameWriter) => {
        if (!first.isStatic && first.captureFrames !== undefined) {
          let renderedFrames = 0;
          await captureParallelFrames(instances, fastRenderParallel, {
            frameCount: sourceFrameCount,
            ...(options.signal === undefined ? {} : { signal: options.signal }),
            onFrame: async (frame, png) => {
              await writeFrame(frame, png);
              options.onProgress?.({
                phase: "rendering",
                frame: ++renderedFrames,
                totalFrames: sourceFrameCount,
              });
            },
          });
        } else {
          let renderedFrames = 0;
          await runFrameShards(
            sourceFrameCount,
            fastRenderParallel,
            instances.length,
            async (frame, worker, signal) => {
              const instance = instances[worker];
              if (instance === undefined)
                fail("INTERNAL_ERROR", "DOM page worker 不存在");
              const sample = await instance.sample({
                time: clock.frameStart(frame * sampling.stride),
                signal,
              });
              await writeFrame(frame, sample.png);
              renderedFrames += 1;
              options.onProgress?.({
                phase: "rendering",
                frame: renderedFrames,
                totalFrames: sourceFrameCount,
              });
            },
            options.signal,
          );
        }
      };
      if (!first.isStatic && fastRenderParallel > 1) {
        const streamed = await withFrameStream(
          {
            directory: frameDirectory,
            output: join(temporaryDirectory, "sampled.mov"),
            frameCount: sourceFrameCount,
            parallelism: fastRenderParallel,
            fpsSource: sampling.fpsSource,
            ...(options.ffmpegPath === undefined
              ? {}
              : { ffmpegPath: options.ffmpegPath }),
            ...(options.signal === undefined ? {} : { signal: options.signal }),
          },
          renderFrames,
        );
        sourceMediaPath = streamed.mediaPath;
      } else {
        await renderFrames(async (frame, png) => {
          await Bun.write(
            join(frameDirectory, `frame-${String(frame).padStart(8, "0")}.png`),
            png,
          );
        });
      }
    } finally {
      await Promise.allSettled(instances.map((instance) => instance.close()));
      await runtime.close().catch(() => undefined);
    }

    cancelled(options.signal);
    const width = artifact.composition.width + (artifact.composition.width % 2);
    const height =
      artifact.composition.height + (artifact.composition.height % 2);
    const background = (options.background ?? "#101010").replace("#", "0x");
    const inputArguments = isStatic
      ? [
          "-loop",
          "1",
          "-framerate",
          artifact.composition.fpsSource,
          "-i",
          join(frameDirectory, "frame-00000000.png"),
          "-t",
          "1",
        ]
      : sourceMediaPath !== undefined
        ? ["-i", sourceMediaPath, "-frames:v", String(encodedFrameCount)]
        : [
            "-framerate",
            sampling.fpsSource,
            "-start_number",
            "0",
            "-i",
            join(frameDirectory, "frame-%08d.png"),
            "-frames:v",
            String(encodedFrameCount),
          ];
    const filter = [
      `color=c=${background}:s=${width}x${height}:r=${artifact.composition.fpsSource}[bg]`,
      `[0:v]${!isStatic && sampling.stride > 1 ? `fps=${artifact.composition.fpsSource},` : ""}format=rgba[fg]`,
      "[bg][fg]overlay=0:0:shortest=1:format=auto,format=yuv420p[v]",
    ].join(";");
    options.onProgress?.({
      phase: "encoding",
      frame: 0,
      totalFrames: encodedFrameCount,
    });
    let process: Awaited<ReturnType<typeof spawnRenderProcess>>;
    try {
      process = await spawnRenderProcess(
        [
          options.ffmpegPath ?? "ffmpeg",
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          ...inputArguments,
          "-filter_complex",
          filter,
          "-map",
          "[v]",
          "-an",
          "-c:v",
          "libx264",
          "-preset",
          options.preset ??
            (renderMethod === "deterministic" ? "medium" : "ultrafast"),
          "-crf",
          String(options.crf ?? 24),
          "-movflags",
          "+faststart",
          temporaryOutput,
        ],
        {
          stdout: "ignore",
          stderr: "pipe",
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
      );
    } catch (error) {
      fail(
        "ARTIFACT_VIDEO_ENCODE_FAILED",
        "无法启动 FFmpeg 编码 Artifact MP4",
        {
          ffmpegPath: options.ffmpegPath ?? "ffmpeg",
          cause: error instanceof Error ? error.message : String(error),
        },
      );
    }
    if (!(process.stderr instanceof ReadableStream)) {
      fail("INTERNAL_ERROR", "FFmpeg 错误输出管道不可读");
    }
    const [exitCode, stderr] = await Promise.all([
      process.exited,
      new Response(process.stderr).text(),
    ]);
    if (exitCode !== 0) {
      if (options.signal?.aborted)
        fail("RENDER_CANCELLED", "Artifact 视频渲染已取消");
      fail("ARTIFACT_VIDEO_ENCODE_FAILED", "FFmpeg 编码 Artifact MP4 失败", {
        exitCode,
        stderr: stderr.trim().slice(-12_000),
      });
    }
    if (!existsSync(temporaryOutput)) {
      fail(
        "ARTIFACT_VIDEO_ENCODE_FAILED",
        "FFmpeg 成功退出但没有生成 Artifact MP4",
      );
    }
    if (options.overwrite) await rm(output, { force: true });
    await rename(temporaryOutput, output);
    options.onProgress?.({
      phase: "encoding",
      frame: encodedFrameCount,
      totalFrames: encodedFrameCount,
    });
    const information = await stat(output);
    const hash = createHash("sha256");
    await new Promise<void>((resolveHash, rejectHash) => {
      const stream = createReadStream(output);
      stream.on("data", (chunk) => hash.update(chunk));
      stream.on("end", resolveHash);
      stream.on("error", rejectHash);
    });
    return Object.freeze({
      output,
      snapshotId: sampledSnapshotId(artifact.snapshotId, renderMethod),
      width: artifact.composition.width,
      height: artifact.composition.height,
      fps: artifact.composition.fps,
      totalFrames: encodedFrameCount,
      durationSeconds:
        clock.toMilliseconds(clock.frameStart(encodedFrameCount)) / 1000,
      byteLength: information.size,
      sha256: hash.digest("hex"),
    });
  } finally {
    await Promise.all([
      rm(temporaryDirectory, { recursive: true, force: true }),
      rm(temporaryOutput, { force: true }),
    ]);
  }
}
