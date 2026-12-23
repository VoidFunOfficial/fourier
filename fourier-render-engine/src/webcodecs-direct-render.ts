import { rm } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { extname } from "node:path";
import {
  effectiveTotalMemoryBytes,
  encodeSceneWithWebCodecs,
  launchWebCodecsBrowserPool,
  type WebCodecsLayerPlacement,
  type WebCodecsLayerSpec,
  type WebCodecsSceneChunk,
} from "@fourier-video/core/timeline";
import { compileVisualArtifact } from "./artifact-compiler.ts";
import {
  bindSdkArtifactProps,
  isSupportedSdkAbiVersion,
  SDK_ARTIFACT,
} from "./artifact-protocol.ts";
import { hashSeed } from "./deterministic.ts";
import { fail } from "./errors.ts";
import {
  buildFfmpegPlan,
  executeFfmpegCommand,
  type FfmpegOutputProfile,
} from "./ffmpeg.ts";
import type { FrameBufferBudget } from "./frame-buffer.ts";
import { MediaPipes } from "./media-pipes.ts";
import { evaluateVisualPlacement } from "./modifiers.ts";
import { emitDiagnostic } from "./render-diagnostics.ts";
import { artifactScope } from "./streaming-visuals.ts";
import type {
  AudioNode,
  ImageNode,
  ReactNode,
  RenderModuleUnit,
  RenderOptions,
  ResolvedProject,
  TextNode,
} from "./types.ts";
import {
  loadProjectFontSources,
  type PreparedTimelineArtifact,
  prepareTextLayout,
  rasterizeReact,
  renderImagePng,
  timelineArtifactRecord,
} from "./visual-renderer.ts";

type Visual = Exclude<ResolvedProject["nodes"][number], AudioNode>;

interface FlattenedLayer {
  readonly project: ResolvedProject;
  readonly node: ReactNode | TextNode | ImageNode;
  readonly globalStartFrame: number;
  readonly globalEndFrame: number;
  readonly localFrameOffset: number;
  readonly opacityMultiplier: number;
  readonly orderKey: readonly number[];
}

function collectFlattenedLayers(
  project: ResolvedProject,
  globalOffset: number,
  windowStart: number,
  windowEnd: number,
  moduleInFrame: number,
  opacityMultiplier: number,
  prefixOrder: readonly number[],
  units: ReadonlyMap<string, RenderModuleUnit>,
  out: FlattenedLayer[],
): boolean {
  for (const node of project.nodes) {
    if (!node.enabled || node.kind === "audio") continue;
    const nodeStart = globalOffset + (node.startFrame - moduleInFrame);
    const nodeEnd = globalOffset + (node.endFrame - moduleInFrame);
    const clippedStart = Math.max(windowStart, nodeStart);
    const clippedEnd = Math.min(windowEnd, nodeEnd);
    if (clippedEnd <= clippedStart) continue;

    if (node.kind === "video") return false;
    if (
      node.modifiers.some(
        (m) => m.enabled && (m.kind === "motion" || m.kind === "shader"),
      )
    ) {
      return false;
    }
    if (
      node.kind !== "react" &&
      node.kind !== "text" &&
      node.kind !== "subtitle" &&
      node.kind !== "image"
    ) {
      return false;
    }
    out.push({
      project,
      node: node as ReactNode | TextNode | ImageNode,
      globalStartFrame: clippedStart,
      globalEndFrame: clippedEnd,
      localFrameOffset: clippedStart - nodeStart,
      opacityMultiplier,
      orderKey: [...prefixOrder, node.layer, node.declarationOrder],
    });
  }

  for (const mod of [...project.sceneNodes, ...project.templateNodes]) {
    if (!mod.enabled) continue;
    if (mod.blend !== "normal" || mod.overflow === "loop") return false;
    const span = mod.outFrame - mod.inFrame;
    if (span <= 0 || mod.durationFrames > span) return false;
    const unit = units.get(mod.id);
    if (!unit?.project) return false;

    const modStart = globalOffset + (mod.startFrame - moduleInFrame);
    const modEnd = globalOffset + (mod.endFrame - moduleInFrame);
    const clippedStart = Math.max(windowStart, modStart);
    const clippedEnd = Math.min(windowEnd, modEnd);
    if (clippedEnd <= clippedStart) continue;

    const ok = collectFlattenedLayers(
      unit.project,
      modStart,
      clippedStart,
      clippedEnd,
      mod.inFrame,
      opacityMultiplier * mod.opacity,
      [...prefixOrder, mod.layer, mod.declarationOrder],
      unit.children ?? new Map(),
      out,
    );
    if (!ok) return false;
  }
  return true;
}

export function canUseWebCodecsDirect(
  project: ResolvedProject,
  options: RenderOptions,
  output: string,
  units: ReadonlyMap<string, RenderModuleUnit>,
  profile: FfmpegOutputProfile,
): FlattenedLayer[] | undefined {
  if (profile !== "final") return undefined;
  if (![".mp4", ".mov"].includes(extname(output).toLowerCase()))
    return undefined;
  if (project.canvas.width % 2 !== 0 || project.canvas.height % 2 !== 0) {
    return undefined;
  }
  if (options.renderMethod === "preview") return undefined;
  if (process.env.FOURIER_DISABLE_WEBCODECS === "1") return undefined;
  if (options.videoEncoder === "libx264") return undefined;
  if (options.crf !== undefined || options.preset !== undefined) {
    return undefined;
  }

  const layers: FlattenedLayer[] = [];
  const ok = collectFlattenedLayers(
    project,
    0,
    0,
    project.totalFrames,
    0,
    1,
    [],
    units,
    layers,
  );
  if (!ok) return undefined;
  if (!layers.some((layer) => layer.node.kind === "react")) return undefined;

  layers.sort((a, b) => {
    const len = Math.min(a.orderKey.length, b.orderKey.length);
    for (let i = 0; i < len; i++) {
      if (a.orderKey[i] !== b.orderKey[i]) {
        return a.orderKey[i]! - b.orderKey[i]!;
      }
    }
    return a.orderKey.length - b.orderKey.length;
  });
  return layers;
}

function planWebCodecsChunks(
  totalFrames: number,
  fps: number,
  width: number,
  height: number,
  requestedParallel?: number,
  totalMemoryBytes = effectiveTotalMemoryBytes(),
): WebCodecsSceneChunk[] {
  if (totalFrames < 90) {
    return [{ startFrame: 0, endFrame: totalFrames }];
  }
  if (process.env.FOURIER_PARALLEL_CHUNKS === "1") {
    return [{ startFrame: 0, endFrame: totalFrames }];
  }
  const gop = Math.max(1, Math.round(fps));
  const heavyCanvas =
    width * height >= 3840 * 2160 || totalMemoryBytes < 16 * 1024 * 1024 * 1024;
  const autoChunks = Math.min(
    heavyCanvas ? 2 : 3,
    Math.max(2, Math.floor(totalFrames / 30)),
    Math.max(2, Math.floor(availableParallelism() / 4)),
  );
  const targetChunks =
    requestedParallel !== undefined && requestedParallel > 1
      ? Math.min(heavyCanvas ? 2 : 4, requestedParallel)
      : autoChunks;
  const maxByGop = Math.floor(totalFrames / Math.max(30, gop));
  const chunkCount = Math.min(targetChunks, maxByGop);
  if (chunkCount < 2) return [{ startFrame: 0, endFrame: totalFrames }];

  const cuts: number[] = [0];
  for (let i = 1; i < chunkCount; i++) {
    const ideal = Math.round((totalFrames * i) / chunkCount);
    let cut = Math.round(ideal / gop) * gop;
    const minAllowed = cuts[cuts.length - 1]! + gop;
    const maxAllowed = totalFrames - (chunkCount - i) * gop;
    cut = Math.max(minAllowed, Math.min(maxAllowed, cut));
    if (cut > cuts[cuts.length - 1]! && cut < totalFrames) cuts.push(cut);
  }
  cuts.push(totalFrames);
  if (cuts.length - 1 < 2) return [{ startFrame: 0, endFrame: totalFrames }];
  return Array.from({ length: cuts.length - 1 }, (_, i) => ({
    startFrame: cuts[i]!,
    endFrame: cuts[i + 1]!,
  }));
}

function validateDeclaredProps(
  compiled: Awaited<ReturnType<typeof compileVisualArtifact>>,
  node: ReactNode,
  fps: number,
): void {
  if (!isSupportedSdkAbiVersion(compiled.sdkAbiVersion)) {
    fail(
      "LEGACY_COMPONENT_UNSUPPORTED",
      `组件 ${node.id} 必须使用 SDK Artifact`,
    );
  }
  if (node.propTypes !== undefined) {
    const proxy = (() => null) as unknown as Record<PropertyKey, unknown>;
    Object.defineProperty(proxy, SDK_ARTIFACT, {
      value: Object.freeze({
        package: "@fourier-video/sdk" as const,
        sdkAbiVersion: compiled.sdkAbiVersion,
        renderer: compiled.renderer,
        kind: compiled.kind,
        name: compiled.name,
        schema: compiled.schema,
        static: compiled.static,
        supportsTextMotion: compiled.supportsTextMotion,
        component: () => null,
        designPreview: () => compiled.designPreview,
      }),
    });
    bindSdkArtifactProps(proxy, node.props, {
      fps,
      declarations: node.propTypes,
    });
  }
}

export async function renderWithWebCodecsDirect(input: {
  project: ResolvedProject;
  layers: readonly FlattenedLayer[];
  units: ReadonlyMap<string, RenderModuleUnit>;
  output: string;
  temporaryDirectory: string;
  options: RenderOptions;
  budget: FrameBufferBudget;
  beforeCommit: () => Promise<void>;
}): Promise<{ artifacts: readonly PreparedTimelineArtifact[] }> {
  const {
    project,
    layers,
    units,
    output,
    temporaryDirectory,
    options,
    budget,
    beforeCommit,
  } = input;
  const chunks = planWebCodecsChunks(
    project.totalFrames,
    project.canvas.fps,
    project.canvas.width,
    project.canvas.height,
    options.fastRenderParallel,
  );

  emitDiagnostic(options, {
    phase: "encoding",
    scope: "composition/webcodecs",
    status: "info",
    message: `启用单页 GPU 合成 + WebCodecs 硬件直出编码 (${chunks.length} 路并发)`,
    details: {
      chunks,
      layers: layers.length,
      totalFrames: project.totalFrames,
    },
  });

  const browserPool = launchWebCodecsBrowserPool(
    chunks.length >= 3 ? 2 : 1,
    options.signal,
  );
  // Prevent unhandled rejection if compilation fails before encodeSceneWithWebCodecs awaits browserPool.
  void browserPool.catch(() => undefined);

  const fontCache = new Map<
    string,
    ReturnType<typeof loadProjectFontSources>
  >();
  const fontsFor = (resourceRoots: readonly string[]) => {
    const key = resourceRoots.join("\0");
    let pending = fontCache.get(key);
    if (!pending) {
      pending = loadProjectFontSources(resourceRoots);
      fontCache.set(key, pending);
    }
    return pending;
  };

  const compiledSpecs: WebCodecsLayerSpec[] = new Array(layers.length);
  const artifacts: PreparedTimelineArtifact[] = [];

  try {
    const compileConcurrency = Math.min(4, Math.max(1, layers.length));
    let layerCursor = 0;
    await Promise.all(
      Array.from({ length: compileConcurrency }, async () => {
        while (layerCursor < layers.length) {
          if (options.signal?.aborted) {
            fail("RENDER_CANCELLED", "渲染已取消");
          }
          const index = layerCursor++;
          const layer = layers[index]!;
          const node = layer.node;
          const length = layer.globalEndFrame - layer.globalStartFrame;
          const placements: WebCodecsLayerPlacement[] = Array.from(
            { length },
            (_, i) => {
              const p = evaluateVisualPlacement(
                node as Visual,
                layer.localFrameOffset + i,
              );
              return {
                x: p.x,
                y: p.y,
                scaleX: p.scaleX,
                scaleY: p.scaleY,
                rotation: p.rotation,
                opacity: p.opacity * layer.opacityMultiplier,
              };
            },
          );

          if (node.kind === "react") {
            if (node.exportName !== "default") {
              fail(
                "ARTIFACT_EXPORT_INVALID",
                "SDK Artifact 必须使用 default export",
              );
            }
            const compiled = await compileVisualArtifact({
              entryPath: node.componentPath,
              sourceRoot: layer.project.rootProjectDir,
              resourceRoots: layer.project.resourceRoots,
              mode: "production",
              props: node.props,
              composition: {
                width: node.width,
                height: node.height,
                fps: layer.project.canvas.fps,
                fpsSource: layer.project.canvas.fpsSource,
                durationInFrames: node.durationFrames,
              },
              fonts: await fontsFor(layer.project.resourceRoots),
              seed: hashSeed(`${layer.project.metadata.id}:${node.id}`),
            });
            validateDeclaredProps(compiled, node, layer.project.canvas.fps);
            artifacts.push(
              Object.freeze({
                ...timelineArtifactRecord(node.id, compiled),
                reuseScope: artifactScope(layer.project, node, node),
              }),
            );
            compiledSpecs[index] = {
              kind: "react",
              id: node.id,
              startFrame: layer.globalStartFrame,
              endFrame: layer.globalEndFrame,
              originFrame: layer.globalStartFrame - layer.localFrameOffset,
              width: node.width,
              height: node.height,
              compiled,
              placements,
            };
          } else if (node.kind === "text" || node.kind === "subtitle") {
            const layout = await prepareTextLayout(
              node,
              layer.project.canvas.width,
            );
            const png = await rasterizeReact(
              layout.element,
              layout.width,
              layout.height,
              layout.fonts,
            );
            compiledSpecs[index] = {
              kind: "image",
              id: node.id,
              startFrame: layer.globalStartFrame,
              endFrame: layer.globalEndFrame,
              originFrame: layer.globalStartFrame - layer.localFrameOffset,
              width: node.width,
              height: node.height,
              png,
              placements,
            };
          } else if (node.kind === "image") {
            const png = await renderImagePng(node);
            compiledSpecs[index] = {
              kind: "image",
              id: node.id,
              startFrame: layer.globalStartFrame,
              endFrame: layer.globalEndFrame,
              originFrame: layer.globalStartFrame - layer.localFrameOffset,
              width: node.width,
              height: node.height,
              png,
              placements,
            };
          }
        }
      }),
    );
  } catch (error) {
    await browserPool
      .then((browsers) => Promise.allSettled(browsers.map((b) => b.close())))
      .catch(() => undefined);
    throw error;
  }

  const result = await encodeSceneWithWebCodecs({
    width: project.canvas.width,
    height: project.canvas.height,
    fps: project.canvas.fps,
    fpsSource: project.canvas.fpsSource,
    background: project.canvas.background,
    totalFrames: project.totalFrames,
    chunks,
    layers: compiledSpecs,
    browserPool,
    chunkOutputDirectory: temporaryDirectory,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    onProgress: (frame, totalFrames) => {
      options.onProgress?.({
        phase: "encoding",
        progress: Math.min(0.92, (frame / Math.max(1, totalFrames)) * 0.92),
        frame,
        totalFrames,
        message: `WebCodecs GPU 已编码 ${frame}/${totalFrames} 帧`,
      });
    },
  });
  compiledSpecs.length = 0;
  fontCache.clear();

  const h264Files = result.h264Files ?? [];
  const pipes = new MediaPipes(budget);
  await pipes.start();
  try {
    const h264Url = pipes.media(async (streamSignal) => {
      if (h264Files.length > 0) {
        let fileIdx = 0;
        let currentReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            while (fileIdx < h264Files.length) {
              if (streamSignal.aborted) {
                await currentReader?.cancel().catch(() => undefined);
                currentReader = undefined;
                controller.close();
                return;
              }
              if (!currentReader) {
                currentReader = Bun.file(h264Files[fileIdx]!)
                  .stream()
                  .getReader();
              }
              const next = await currentReader.read();
              if (!next.done) {
                if (next.value.byteLength > 0) {
                  controller.enqueue(next.value);
                  return;
                }
                continue;
              }
              currentReader.releaseLock();
              currentReader = undefined;
              fileIdx++;
            }
            controller.close();
          },
          async cancel() {
            await currentReader?.cancel().catch(() => undefined);
            currentReader = undefined;
          },
        });
      }
      let chunkIdx = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          while (chunkIdx < result.h264Chunks.length) {
            const bytes = result.h264Chunks[chunkIdx++]!;
            if (bytes.byteLength > 0) {
              controller.enqueue(bytes);
              return;
            }
          }
          controller.close();
        },
      });
    });

    const plan = buildFfmpegPlan(
      project,
      new Map(),
      output,
      options,
      units,
      "final",
      { streams: "audio" },
    );
    const at = plan.args.indexOf("-filter_complex_script");
    plan.args.splice(
      at,
      0,
      "-f",
      "h264",
      "-r",
      project.canvas.fpsSource,
      "-i",
      h264Url,
    );
    plan.args.splice(
      plan.args.length - 1,
      0,
      "-map",
      `${plan.inputCount}:v:0`,
      "-frames:v",
      String(project.totalFrames),
      "-c:v",
      "copy",
      "-color_primaries",
      "bt709",
      "-color_trc",
      "iec61966-2-1",
      "-colorspace",
      "bt709",
    );

    await executeFfmpegCommand(
      project,
      plan,
      output,
      temporaryDirectory,
      options,
      "final",
      async () => {
        pipes.throwIfFailed();
        await beforeCommit();
      },
    );
    return { artifacts };
  } finally {
    await pipes.close();
    await Promise.allSettled(
      h264Files.map((file) => rm(file, { force: true })),
    );
  }
}
