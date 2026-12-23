import { existsSync } from "node:fs";
import { extname } from "node:path";
import {
  effectiveFreeMemoryBytes,
  spawnRenderProcess,
} from "@fourier-video/core/timeline";
import { contentKey, hashFile } from "./content-index.ts";
import { fail, RenderEngineError } from "./errors.ts";
import {
  buildFfmpegPlan,
  executeFfmpegCommand,
  executeFfmpegPlan,
  type FfmpegOutputProfile,
  type FfmpegSelection,
} from "./ffmpeg.ts";
import { resolveFfmpegEncoding } from "./ffmpeg-encoding.ts";
import {
  DEFAULT_FRAME_BUFFER_BYTES,
  FrameBufferBudget,
  frameWorkingBytes,
} from "./frame-buffer.ts";
import { MediaPipes } from "./media-pipes.ts";
import {
  assertPreviousOutput,
  changedVideoRanges,
  copyPreviousOutput,
  expandToKeyframes,
  inspectReusableVideo,
  OutputReuseStore,
  type OutputSnapshot,
  outputEncodingKey,
  verifiedOutput,
} from "./output-reuse.ts";
import { renderPacketReuse } from "./packet-reuse.ts";
import {
  planParallelChunks,
  renderParallelChunks,
} from "./parallel-chunk-render.ts";
import {
  buildRenderCacheIndex,
  indexVideoIntervals,
} from "./render-cache-index.ts";
import { emitDiagnostic } from "./render-diagnostics.ts";
import { prepareRenderModuleUnits } from "./render-module-renderer.ts";
import { liveArtifactScopes, StreamingVisuals } from "./streaming-visuals.ts";
import type {
  RenderModuleUnit,
  RenderOptions,
  ResolvedProject,
} from "./types.ts";
import { VisualContentDigester } from "./visual-cache.ts";
import type {
  PreparedTimelineArtifact,
  PreparedVisual,
} from "./visual-renderer.ts";
import {
  canUseWebCodecsDirect,
  renderWithWebCodecsDirect,
} from "./webcodecs-direct-render.ts";

const ffmpegIdentityCache = new Map<string, Promise<string>>();

export async function ffmpegIdentity(
  path: string,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) fail("RENDER_CANCELLED", "渲染已取消");
  const existing = ffmpegIdentityCache.get(path);
  if (existing !== undefined) return existing;
  const pending = (async () => {
    const child = await spawnRenderProcess([path, "-version"], {
      stdout: "pipe",
      stderr: "pipe",
      ...(signal === undefined ? {} : { signal }),
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (signal?.aborted) fail("RENDER_CANCELLED", "渲染已取消");
    if (code !== 0)
      fail("FFMPEG_START_FAILED", "无法获取 FFmpeg 缓存身份", { stderr });
    return contentKey(stdout);
  })();
  ffmpegIdentityCache.set(path, pending);
  try {
    return await pending;
  } catch (error) {
    if (ffmpegIdentityCache.get(path) === pending) {
      ffmpegIdentityCache.delete(path);
    }
    throw error;
  }
}

export async function executeCompositionRender(
  project: ResolvedProject,
  prepared: Map<string, PreparedVisual>,
  output: string,
  temporaryDirectory: string,
  options: RenderOptions,
  units: ReadonlyMap<string, RenderModuleUnit> = new Map(),
  profile: FfmpegOutputProfile = "final",
): Promise<{
  output: string;
  videoKey: string;
  audioKey: string;
  artifacts: readonly PreparedTimelineArtifact[];
  reuse: "rendered" | "output" | "video" | "partial";
  renderedFrames: number;
  reusedFrames: number;
}> {
  if (options.signal?.aborted) fail("RENDER_CANCELLED", "渲染已取消");
  if (![".mp4", ".mov", ".mkv"].includes(extname(output).toLowerCase()))
    fail("UNSUPPORTED_OUTPUT", "输出格式必须是 .mp4、.mov 或 .mkv");
  if (existsSync(output) && !options.overwrite)
    fail("OUTPUT_EXISTS", `输出文件已存在: ${output}`, { output });
  const digester = new VisualContentDigester(
    project.rootProjectDir,
    project.sourcePath !== undefined,
  );
  if (
    !units.size ||
    [...units.values()].every((unit) => unit.project !== undefined)
  ) {
    units = await prepareRenderModuleUnits(project, {
      ...options,
      temporaryDirectory,
      digester,
    });
  }
  // Lazy descriptors have no bytes to hash; their source semantics are indexed
  // before a browser page or pixel buffer is allocated.
  const indexedPrepared = new Map(
    [...prepared].filter(([, visual]) => visual.type !== "stream"),
  );
  const index = await buildRenderCacheIndex(
    project,
    digester,
    units,
    indexedPrepared,
    profile === "module",
  );
  await digester.assertUnchanged();
  const encodingKey = outputEncodingKey(
    project,
    { ...options, output },
    await ffmpegIdentity(options.ffmpegPath ?? "ffmpeg", options.signal),
  );
  const intervals = indexVideoIntervals(project, index, encodingKey);
  const store = new OutputReuseStore(project);
  const candidate = profile === "final" ? store.read() : undefined;
  const previous =
    candidate?.encodingKey === encodingKey &&
    candidate.totalFrames === project.totalFrames &&
    candidate.fpsSource === project.canvas.fpsSource
      ? candidate
      : undefined;
  const stamp = previous
    ? await verifiedOutput(previous, options.signal)
    : undefined;
  const validPrevious = stamp !== undefined ? previous : undefined;
  const minFrameBudgetBytes = frameWorkingBytes(
    project.canvas.width,
    project.canvas.height,
  );
  const rawDefaultBudgetBytes = Math.max(
    DEFAULT_FRAME_BUFFER_BYTES,
    Math.min(1024 * 1024 * 1024, minFrameBudgetBytes * 2),
  );
  const availableBytes = effectiveFreeMemoryBytes();
  const defaultBudgetBytes =
    availableBytes > 0
      ? Math.max(
          minFrameBudgetBytes,
          Math.min(rawDefaultBudgetBytes, Math.floor(availableBytes * 0.25)),
        )
      : rawDefaultBudgetBytes;
  const budget = new FrameBufferBudget(
    options.frameBufferBytes ?? defaultBudgetBytes,
  );
  const tolerateInputChange =
    options.allowInputChange === true ||
    options.fastRender === true ||
    process.env.FOURIER_ALLOW_INPUT_CHANGE === "1";
  let inputsChangedDuringRender = false;
  let reuse: "rendered" | "output" | "video" | "partial" = "rendered";
  let renderedFrames = project.totalFrames;
  let artifacts: readonly PreparedTimelineArtifact[] = [];
  if (validPrevious && validPrevious.videoKey === index.videoKey) {
    artifacts = validPrevious.artifacts;
    renderedFrames = 0;
    if (validPrevious.audioKey === index.audioKey) {
      await copyPreviousOutput(validPrevious, stamp!, output, options, () =>
        digester.assertUnchanged(),
      );
      reuse = "output";
    } else {
      const plan = buildFfmpegPlan(
        project,
        new Map(),
        output,
        options,
        units,
        profile,
        { streams: "audio" },
      );
      const at = plan.args.indexOf("-filter_complex_script");
      plan.args.splice(at, 0, "-i", validPrevious.output);
      plan.args.splice(
        plan.args.length - 1,
        0,
        "-map",
        `${plan.inputCount}:v:0`,
        "-c:v",
        "copy",
      );
      await executeFfmpegCommand(
        project,
        plan,
        output,
        temporaryDirectory,
        options,
        profile,
        async () => {
          await digester.assertUnchanged();
          await assertPreviousOutput(validPrevious, stamp!);
        },
      );
      reuse = "video";
    }
  } else {
    const deterministic =
      options.renderMethod === undefined
        ? !options.fastRender
        : options.renderMethod === "deterministic";
    const probe =
      validPrevious?.closedGop &&
      deterministic &&
      [".mp4", ".mov"].includes(extname(output).toLowerCase())
        ? await inspectReusableVideo(validPrevious.output, project, options)
        : undefined;
    const dirty =
      probe && validPrevious
        ? expandToKeyframes(
            changedVideoRanges(
              validPrevious.intervals,
              intervals,
              project.totalFrames,
            ),
            probe.keyframes,
            project.totalFrames,
          )
        : [];
    const dirtyFrames = dirty.reduce(
      (total, range) => total + range.endFrame - range.startFrame,
      0,
    );
    const canReuseParts =
      probe !== undefined &&
      validPrevious !== undefined &&
      dirtyFrames > 0 &&
      dirtyFrames < project.totalFrames;
    const render = async (partial: boolean): Promise<void> => {
      const pipes = new MediaPipes(budget);
      const visuals = new StreamingVisuals({
        ...options,
        temporaryDirectory,
        frameBudget: budget,
      });
      try {
        await pipes.start();
        if (partial) {
          for (const range of dirty) await visuals.warm(project, range);
        } else {
          await visuals.warm(project, {
            startFrame: 0,
            endFrame: project.totalFrames,
          });
        }
        const rootVisuals = prepared.size
          ? prepared
          : visuals.describe(project);
        const prefetchFrames = Math.min(4, Math.max(2, visuals.concurrency));
        const selection: FfmpegSelection = {
          pipes,
          prefetchFrames,
          visualsFor: (current) =>
            current === project ? rootVisuals : visuals.describe(current),
          beforeCommit: async () => {
            pipes.throwIfFailed();
            try {
              await digester.assertUnchanged();
            } catch (error) {
              if (
                tolerateInputChange &&
                error instanceof RenderEngineError &&
                error.code === "RENDER_INPUT_CHANGED"
              ) {
                inputsChangedDuringRender = true;
                if (options.onDiagnostic) {
                  emitDiagnostic(options, {
                    phase: "encoding",
                    scope: "composition/input-changed",
                    status: "info",
                    message:
                      "渲染期间检测到素材变更：已保留本次成片并跳过复用索引写入",
                    details: { code: error.code, ...error.details },
                  });
                } else {
                  console.warn(
                    "渲染期间检测到素材变更：已保留本次成片并跳过复用索引写入",
                  );
                }
                return;
              }
              throw error;
            }
          },
        };
        emitDiagnostic(options, {
          phase: "encoding",
          scope: partial ? "composition/partial" : "composition/streaming",
          status: "info",
          message: partial
            ? "重绘受影响的闭合 GOP，其余区间复制原视频编码数据"
            : "按需采样并流式合成，不保存中间媒体",
          details: {
            totalFrames: project.totalFrames,
            ...(partial ? { ranges: dirty } : {}),
            frameBufferBytes: budget.limit,
            persistentMedia: false,
          },
        });
        if (partial && validPrevious && probe && stamp) {
          await renderPacketReuse({
            project,
            prepared: rootVisuals,
            units,
            output,
            temporaryDirectory,
            options,
            selection,
            previous: validPrevious,
            previousStamp: stamp,
            probe,
            dirty,
            audioUnchanged: validPrevious.audioKey === index.audioKey,
          });
        } else {
          const chunks = !prepared.size
            ? planParallelChunks(project, options, output, profile)
            : [];
          if (chunks.length >= 2) {
            await renderParallelChunks({
              project,
              prepared: rootVisuals,
              units,
              output,
              temporaryDirectory,
              options,
              selection,
              chunks,
              budget,
            });
          } else {
            await executeFfmpegPlan(
              project,
              rootVisuals,
              output,
              temporaryDirectory,
              options,
              units,
              profile,
              selection,
            );
          }
        }
        const current = [
          ...visuals.artifacts,
          ...[...prepared.values()].flatMap(
            (visual) => visual.timelineArtifacts ?? [],
          ),
        ];
        const updated = new Set(current.map((artifact) => artifact.reuseScope));
        const live = liveArtifactScopes(project);
        artifacts =
          partial && validPrevious
            ? [
                ...validPrevious.artifacts.filter(
                  (artifact) =>
                    artifact.reuseScope !== undefined &&
                    live.has(artifact.reuseScope) &&
                    !updated.has(artifact.reuseScope),
                ),
                ...current,
              ]
            : current;
      } catch (error) {
        pipes.throwIfFailed();
        throw error;
      } finally {
        await pipes.close();
        await visuals.close();
      }
    };
    try {
      if (canReuseParts) {
        try {
          await render(true);
          reuse = "partial";
          renderedFrames = dirtyFrames;
        } catch (error) {
          if (
            options.signal?.aborted ||
            !(error instanceof RenderEngineError) ||
            ![
              "REUSE_INCOMPATIBLE",
              "REUSE_FRAGMENT_FAILED",
              "FFMPEG_FAILED",
            ].includes(error.code)
          )
            throw error;
          emitDiagnostic(options, {
            phase: "encoding",
            scope: "composition/fallback",
            status: "info",
            message: "局部复制未通过兼容性校验，从原素材完整重绘",
            details: {
              reason: error.message,
              code: error.code,
              ...error.details,
            },
          });
          await render(false);
        }
      } else {
        const webcodecsLayers = !prepared.size
          ? canUseWebCodecsDirect(project, options, output, units, profile)
          : undefined;
        if (webcodecsLayers !== undefined) {
          try {
            const directResult = await renderWithWebCodecsDirect({
              project,
              layers: webcodecsLayers,
              units,
              output,
              temporaryDirectory,
              options,
              budget,
              beforeCommit: async () => {
                try {
                  await digester.assertUnchanged();
                } catch (error) {
                  if (
                    tolerateInputChange &&
                    error instanceof RenderEngineError &&
                    error.code === "RENDER_INPUT_CHANGED"
                  ) {
                    inputsChangedDuringRender = true;
                    return;
                  }
                  throw error;
                }
              },
            });
            artifacts = directResult.artifacts;
          } catch (error) {
            const fatalCodes = new Set([
              "RENDER_CANCELLED",
              "OUTPUT_EXISTS",
              "OUTPUT_COMMIT_FAILED",
              "INVALID_RENDER_OPTION",
              "UNKNOWN_ARTIFACT_PROP",
              "LEGACY_COMPONENT_UNSUPPORTED",
              "ARTIFACT_EXPORT_INVALID",
              "ARTIFACT_COMPILE_FAILED",
              "RENDER_INPUT_CHANGED",
              "ARTIFACT_RUNTIME_MISMATCH",
              "TEXT_MOTION_UNSUPPORTED",
              "STATIC_REACT_TIMELINE_VIOLATION",
            ]);
            if (
              options.signal?.aborted ||
              (error instanceof RenderEngineError && fatalCodes.has(error.code))
            ) {
              throw error;
            }
            emitDiagnostic(options, {
              phase: "encoding",
              scope: "composition/webcodecs-fallback",
              status: "info",
              message: "WebCodecs 直出路径不可用，回退至流式 FFmpeg 合成",
              details: {
                reason: error instanceof Error ? error.message : String(error),
                ...(error instanceof RenderEngineError
                  ? { code: error.code }
                  : {}),
              },
            });
            await render(false);
          }
        } else {
          await render(false);
        }
      }
    } finally {
      await Promise.allSettled(
        [...prepared.values()].map((visual) => visual.close?.()),
      );
    }
  }

  if (profile === "final" && !inputsChangedDuringRender) {
    const digest = await hashFile(output);
    const snapshot: OutputSnapshot = {
      schema: "fourier-output-reuse-v1",
      output,
      ...digest,
      videoKey: index.videoKey,
      audioKey: index.audioKey,
      encodingKey,
      totalFrames: project.totalFrames,
      fpsSource: project.canvas.fpsSource,
      intervals,
      dependencies: index.dependencies,
      nodes: index.nodes,
      artifacts,
      closedGop:
        reuse === "output" || reuse === "video"
          ? validPrevious!.closedGop
          : resolveFfmpegEncoding(
              options,
              project.canvas.width,
              project.canvas.height,
            ).encoder === "libx264",
    };
    if (!store.save(snapshot))
      emitDiagnostic(options, {
        phase: "encoding",
        scope: "composition/index",
        status: "info",
        message: "成片已保存；索引不可用或超出容量，本次未记录复用信息",
      });
  }
  const reusedFrames = project.totalFrames - renderedFrames;
  emitDiagnostic(options, {
    phase: "encoding",
    scope: "composition/summary",
    status: "complete",
    message: "成片导出完成",
    details: {
      mode: reuse === "rendered" ? "streaming" : reuse,
      totalFrames: project.totalFrames,
      renderedFrames,
      reusedFrames,
      audioReused:
        reuse === "output" ||
        (reuse === "partial" && validPrevious?.audioKey === index.audioKey),
      persistentMedia: false,
      frameBufferBytes: budget.limit,
      peakFrameBufferBytes: budget.peak,
    },
  });
  return {
    output,
    videoKey: index.videoKey,
    audioKey: index.audioKey,
    artifacts,
    reuse,
    renderedFrames,
    reusedFrames,
  };
}
