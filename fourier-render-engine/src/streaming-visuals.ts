import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { extname, join } from "node:path";
import type { CompiledVisualArtifact } from "./artifact-compiler.ts";
import { compileVisualArtifact } from "./artifact-compiler.ts";
import {
  bindSdkArtifactProps,
  isSupportedSdkAbiVersion,
  SDK_ARTIFACT,
} from "./artifact-protocol.ts";
import { contentKey } from "./content-index.ts";
import { hashSeed } from "./deterministic.ts";
import { fail, RenderEngineError } from "./errors.ts";
import { FrameBufferBudget, frameWorkingBytes } from "./frame-buffer.ts";
import { runFrameCommand } from "./frame-command.ts";
import { sampleModifier } from "./modifiers.ts";
import { SampleClock } from "./time.ts";
import type {
  AudioNode,
  ImageNode,
  MotionNode,
  RenderNode,
  RenderOptions,
  ResolvedProject,
  ShaderNode,
  TextNode,
  VideoNode,
} from "./types.ts";
import {
  decodePngToRgba,
  encodeRgbaPng,
  runSingleVideoFrame,
  SequentialVideoDecoder,
} from "./video-frame-stream.ts";
import {
  type ComponentDescriptor,
  loadProjectFontSources,
  type PreparedTimelineArtifact,
  type PreparedVisual,
  prepareTextLayout,
  rasterizeReact,
  renderImagePng,
  roundedRectMaskPng,
  timelineArtifactRecord,
  videoSurfaceMaskPng,
} from "./visual-renderer.ts";
import {
  effectiveDomPageCount,
  type TimelineInstance,
  type TimelineSampleResult,
  type TimelineVideoSurface,
  VisualTimelineRuntime,
} from "./visual-timeline-runtime.ts";

type Visual = Exclude<RenderNode, AudioNode>;
type Artifact = {
  compiled: CompiledVisualArtifact;
  instances: Set<ResidentInstance>;
};
interface SubjectPayload {
  png?: Uint8Array;
  rgba?: Uint8Array;
  width?: number;
  height?: number;
}
interface ResidentInstance {
  readonly artifact: Artifact;
  readonly instance: TimelineInstance;
  readonly subjectHolder: { subject?: SubjectPayload };
  busy: boolean;
  lastUsed: number;
  samples: number;
}

export function artifactScope(
  project: ResolvedProject,
  node: Visual,
  component: ComponentDescriptor,
): string {
  return contentKey({
    project: project.sourcePath ?? project.projectDir,
    id: project.metadata.id,
    canvas: project.canvas,
    host: {
      id: node.id,
      kind: node.kind,
      width: node.width,
      height: node.height,
      durationFrames: node.durationFrames,
      ...(node.kind === "text" || node.kind === "subtitle"
        ? { text: node.content }
        : {}),
    },
    component,
  });
}

function nodeArtifactScopes(project: ResolvedProject, node: Visual): string[] {
  return [
    ...(node.kind === "react" ? [node] : []),
    ...node.modifiers.filter(
      (modifier): modifier is MotionNode | ShaderNode =>
        modifier.enabled &&
        (modifier.kind === "motion" || modifier.kind === "shader"),
    ),
  ].map((component) => artifactScope(project, node, component));
}

/** Removed nodes and identically named nodes in different modules must not
 * inherit one another's audit records when only some GOPs are sampled. */
export function liveArtifactScopes(project: ResolvedProject): Set<string> {
  const scopes = new Set<string>();
  const visit = (current: ResolvedProject) => {
    for (const node of current.nodes)
      if (node.enabled && node.kind !== "audio") {
        for (const scope of nodeArtifactScopes(current, node))
          scopes.add(scope);
      }
    for (const node of [...current.sceneNodes, ...current.templateNodes])
      if (node.enabled) visit(node.project);
  };
  visit(project);
  return scopes;
}

function modifierPhaseToken(
  modifier: MotionNode | ShaderNode,
  frame: number,
): string {
  if (frame < modifier.localStartFrame) {
    return modifier.fill === "backwards" || modifier.fill === "both"
      ? "0"
      : "off";
  }
  if (frame >= modifier.localStartFrame + modifier.durationFrames) {
    return modifier.fill === "forwards" || modifier.fill === "both"
      ? String(modifier.durationFrames)
      : "off";
  }
  return String(frame - modifier.localStartFrame);
}

const HEAVY_BUNDLE_BYTES = 2 * 1024 * 1024;
const MAX_STATIC_RASTER_ENTRIES = 32;
const MAX_STATIC_RASTER_BYTES = 32 * 1024 * 1024;
const MAX_COMPILED_ARTIFACTS = 16;
const MAX_COMPILED_ARTIFACT_BYTES = 64 * 1024 * 1024;
const MAX_RESIDENT_INSTANCE_SAMPLES = 300;
const MAX_ACTIVE_VIDEO_DECODERS = 4;

type CompiledArtifactEntry = {
  promise: Promise<Artifact>;
  artifact?: Artifact;
  bytes: number;
};

function estimateArtifactBytes(compiled: CompiledVisualArtifact): number {
  let bytes =
    compiled.bundleSnapshot.javascript.length +
    compiled.bundleSnapshot.css.length;
  for (const asset of compiled.bundleSnapshot.imageAssets ?? []) {
    bytes += asset.base64.length;
  }
  for (const font of compiled.fonts) {
    bytes += font.dataUrl?.length ?? 0;
  }
  return bytes;
}

export interface StreamingVisualOptions
  extends Pick<
    RenderOptions,
    | "ffmpegPath"
    | "renderMethod"
    | "fastRender"
    | "fastRenderSpeed"
    | "fastRenderParallel"
    | "domPages"
    | "gpu"
    | "signal"
    | "onDiagnostic"
  > {
  temporaryDirectory: string;
  timelineRuntime?: VisualTimelineRuntime;
  frameBudget?: FrameBufferBudget;
}

/** Recipes and compiled code may persist for the render, pixels do not. All
 * node stages release their page before acquiring the next stage, so a subject
 * never waits for a second page while holding the only available page. */
export class StreamingVisuals {
  readonly artifacts: PreparedTimelineArtifact[] = [];
  readonly #options: StreamingVisualOptions;
  readonly #runtime: VisualTimelineRuntime;
  readonly #ownsRuntime: boolean;
  readonly #projects = new WeakMap<
    ResolvedProject,
    Map<string, PreparedVisual>
  >();
  readonly #compiled = new Map<string, CompiledArtifactEntry>();
  #compiledBytes = 0;
  readonly #recordedScopes = new Set<string>();
  readonly #fontCache = new Map<
    string,
    ReturnType<typeof loadProjectFontSources>
  >();
  readonly #staticRasterCache = new Map<
    TextNode | ImageNode,
    { readonly promise: Promise<Uint8Array>; bytes: number }
  >();
  #staticRasterBytes = 0;
  readonly #videoDecoders = new Map<VideoNode, SequentialVideoDecoder[]>();
  readonly #activeDecoders = new Set<SequentialVideoDecoder>();
  readonly #resident = new Set<ResidentInstance>();
  readonly #waiters: Array<() => void> = [];
  readonly #inflight = new Map<string, Promise<Uint8Array>>();
  readonly #activeSamples = new Set<Promise<unknown>>();
  #opening = 0;
  #clock = 0;
  #closed = false;
  readonly #budget: FrameBufferBudget;
  readonly #cache = new Map<string, { png: Uint8Array; release: () => void }>();
  readonly #nodeIds = new WeakMap<Visual, number>();
  readonly #staticNodes = new WeakSet<Visual>();
  readonly #removeEvictor: () => void;
  #cacheBytes = 0;
  #nextNode = 0;

  constructor(options: StreamingVisualOptions) {
    this.#options = options;
    this.#budget = options.frameBudget ?? new FrameBufferBudget();
    this.#removeEvictor = this.#budget.onPressure((bytes) => {
      while (this.#cache.size && this.#budget.used + bytes > this.#budget.limit)
        this.#evict();
      this.#evictStaticRaster(0);
    });
    this.#ownsRuntime = options.timelineRuntime === undefined;
    const explicitParallel = (options.fastRenderParallel ?? 1) > 1;
    this.#runtime =
      options.timelineRuntime ??
      new VisualTimelineRuntime({
        maximumDomPages: effectiveDomPageCount(
          options.domPages ??
            (explicitParallel ? options.fastRenderParallel : undefined),
          process.platform,
          explicitParallel,
        ),
        renderMethod:
          options.renderMethod ??
          (options.fastRender ? "fast" : "deterministic"),
        ...(options.fastRenderSpeed === undefined
          ? {}
          : { fastRenderSpeed: options.fastRenderSpeed }),
        ...(options.fastRenderParallel === undefined
          ? {}
          : { fastRenderParallel: options.fastRenderParallel }),
        ...(options.gpu === undefined ? {} : { gpu: options.gpu }),
      });
  }

  get concurrency(): number {
    return this.#runtime.maximumDomPages;
  }

  /** Pre-compile active React/Motion/Shader artifacts concurrently before FFmpeg starts pulling frames. */
  async warm(
    project: ResolvedProject,
    range?: { startFrame: number; endFrame: number },
  ): Promise<void> {
    if (this.#closed || this.#options.signal?.aborted) return;
    const tasks: Array<() => Promise<unknown>> = [];
    const seen = new Set<object>();
    const visit = (
      current: ResolvedProject,
      localRange?: { startFrame: number; endFrame: number },
    ) => {
      for (const node of current.nodes) {
        if (!node.enabled || node.kind === "audio") continue;
        if (
          localRange &&
          (node.endFrame <= localRange.startFrame ||
            node.startFrame >= localRange.endFrame)
        )
          continue;
        if (node.kind === "react" && !seen.has(node)) {
          seen.add(node);
          tasks.push(async () => {
            const artifact = await this.#artifact(
              current,
              node,
              node,
              "react",
              node.width,
              node.height,
            );
            if (artifact.compiled.static) this.#staticNodes.add(node);
          });
        }
        for (const modifier of node.modifiers) {
          if (
            !modifier.enabled ||
            (modifier.kind !== "motion" && modifier.kind !== "shader")
          )
            continue;
          if (seen.has(modifier)) continue;
          seen.add(modifier);
          tasks.push(() =>
            this.#artifact(
              current,
              node,
              modifier,
              modifier.kind,
              node.width,
              node.height,
            ),
          );
        }
      }
      for (const moduleNode of [
        ...current.sceneNodes,
        ...current.templateNodes,
      ]) {
        if (!moduleNode.enabled) continue;
        if (
          localRange &&
          (moduleNode.endFrame <= localRange.startFrame ||
            moduleNode.startFrame >= localRange.endFrame)
        )
          continue;
        visit(moduleNode.project);
      }
    };
    visit(project, range);
    if (tasks.length === 0) return;
    // Warm tail-to-head so the earliest scenes remain hot in the bounded
    // compiled cache when FFmpeg begins pulling frame 0.
    tasks.reverse();
    const concurrency = Math.min(4, tasks.length);
    let cursor = 0;
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (cursor < tasks.length) {
          if (this.#closed || this.#options.signal?.aborted) return;
          const next = tasks[cursor++];
          if (next) await next();
        }
      }),
    );
  }

  describe(project: ResolvedProject): Map<string, PreparedVisual> {
    const existing = this.#projects.get(project);
    if (existing) return existing;
    const result = new Map<string, PreparedVisual>();
    this.#projects.set(project, result);
    for (const node of project.nodes) {
      if (
        !node.enabled ||
        node.kind === "audio" ||
        (((node.kind === "image" &&
          extname(node.sourcePath).toLowerCase() !== ".svg") ||
          node.kind === "video") &&
          !node.modifiers.some(
            (modifier) =>
              modifier.enabled &&
              (modifier.kind === "motion" || modifier.kind === "shader"),
          ))
      )
        continue;
      const artifacts = this.artifacts;
      const scopes = new Set(nodeArtifactScopes(project, node));
      const hasDynamicModifiers = node.modifiers.some(
        (modifier) => modifier.enabled && modifier.kind !== "transform",
      );
      const staticallyGuaranteed =
        (!hasDynamicModifiers &&
          (node.kind === "text" ||
            node.kind === "subtitle" ||
            node.kind === "image")) ||
        this.#staticNodes.has(node);
      const allowRaw =
        this.#options.renderMethod !== "preview" &&
        process.env.FOURIER_DISABLE_RAW_BRIDGE !== "1";
      result.set(node.id, {
        nodeId: node.id,
        type: "stream",
        path: "",
        width: node.width,
        height: node.height,
        ...(staticallyGuaranteed ? { static: true } : {}),
        sample: (frame, signal) => {
          const pending = this.#sampleCached(
            project,
            node,
            frame,
            signal,
            "png",
          );
          this.#activeSamples.add(pending);
          void pending
            .finally(() => this.#activeSamples.delete(pending))
            .catch(() => {});
          return pending;
        },
        ...(allowRaw
          ? {
              sampleRaw: (frame, signal) => {
                const pending = this.#sampleCached(
                  project,
                  node,
                  frame,
                  signal,
                  "rgba",
                );
                this.#activeSamples.add(pending);
                void pending
                  .finally(() => this.#activeSamples.delete(pending))
                  .catch(() => {});
                return pending;
              },
            }
          : {}),
        get timelineArtifacts() {
          return artifacts.filter(
            (artifact) =>
              artifact.reuseScope !== undefined &&
              scopes.has(artifact.reuseScope),
          );
        },
        close: () => this.close(),
      });
    }
    return result;
  }

  #frameCacheKey(node: Visual, frame: number): string {
    let id = this.#nodeIds.get(node);
    if (id === undefined) {
      id = this.#nextNode++;
      this.#nodeIds.set(node, id);
    }
    const modifiers = node.modifiers.filter(
      (modifier): modifier is MotionNode | ShaderNode =>
        modifier.enabled &&
        (modifier.kind === "motion" || modifier.kind === "shader"),
    );
    if (
      modifiers.length === 0 &&
      ((node.kind !== "video" && node.kind !== "react") ||
        this.#staticNodes.has(node))
    ) {
      return `${id}:0`;
    }
    const baseStatic =
      node.kind === "text" ||
      node.kind === "subtitle" ||
      node.kind === "image" ||
      this.#staticNodes.has(node);
    if (baseStatic && modifiers.length > 0) {
      const motion = modifiers.find((modifier) => modifier.kind === "motion");
      const shaders = modifiers
        .filter(
          (modifier): modifier is ShaderNode => modifier.kind === "shader",
        )
        .sort(
          (a, b) =>
            a.layer - b.layer || a.declarationOrder - b.declarationOrder,
        );
      const parts = [
        ...(motion ? [`M${modifierPhaseToken(motion, frame)}`] : []),
        ...shaders.map(
          (shader, index) => `S${index}:${modifierPhaseToken(shader, frame)}`,
        ),
      ];
      return `${id}:m:${parts.join(",")}`;
    }
    return `${id}:${frame}`;
  }

  async #sampleCached(
    project: ResolvedProject,
    node: Visual,
    frame: number,
    signal: AbortSignal,
    format: "png" | "rgba" = "png",
  ): Promise<Uint8Array> {
    if (this.#closed || signal.aborted || this.#options.signal?.aborted)
      fail("RENDER_CANCELLED", "画面采样已取消");
    if (
      !Number.isSafeInteger(frame) ||
      frame < 0 ||
      frame >= node.durationFrames
    )
      fail("INVALID_SAMPLE_TIME", "画面采样帧超出节点范围");
    const key = `${format}:${this.#frameCacheKey(node, frame)}`;
    const cached = this.#cache.get(key);
    if (cached) {
      this.#cache.delete(key);
      this.#cache.set(key, cached);
      return cached.png;
    }
    const existing = this.#inflight.get(key);
    if (existing) return existing;

    const pending = (async () => {
      const bytes = await this.#sample(project, node, frame, signal, format);
      const finalKey = `${format}:${this.#frameCacheKey(node, frame)}`;
      const cap = Math.min(64 * 1024 * 1024, this.#budget.limit / 4);
      if (
        !this.#closed &&
        !signal.aborted &&
        !this.#options.signal?.aborted &&
        bytes.byteLength <= cap
      ) {
        const previous = this.#cache.get(finalKey);
        if (previous !== undefined) {
          this.#cacheBytes -= previous.png.byteLength;
          previous.release();
          this.#cache.delete(finalKey);
        }
        while (
          this.#cache.size &&
          (this.#cacheBytes + bytes.byteLength > cap || this.#cache.size >= 256)
        )
          this.#evict();
        const release = this.#budget.tryAcquire(bytes.byteLength);
        if (release) {
          this.#cache.set(finalKey, { png: bytes, release });
          this.#cacheBytes += bytes.byteLength;
        }
      }
      return bytes;
    })();
    this.#inflight.set(key, pending);
    try {
      return await pending;
    } finally {
      if (this.#inflight.get(key) === pending) this.#inflight.delete(key);
    }
  }

  #fontsFor(resourceRoots: readonly string[]) {
    const key = resourceRoots.join("\0");
    let pending = this.#fontCache.get(key);
    if (!pending) {
      pending = loadProjectFontSources(resourceRoots);
      this.#fontCache.set(key, pending);
    }
    return pending;
  }

  async #artifact(
    project: ResolvedProject,
    node: Visual,
    component: ComponentDescriptor,
    kind: "react" | "motion" | "shader",
    width: number,
    height: number,
  ): Promise<Artifact> {
    if (component.exportName !== "default")
      fail("ARTIFACT_EXPORT_INVALID", "SDK Artifact 必须使用 default export");
    const params =
      kind === "react" ? node : (component as MotionNode | ShaderNode);
    if (!("props" in params)) fail("INTERNAL_ERROR", "视觉组件缺少 props");
    const modifier =
      kind === "react" ? undefined : (component as MotionNode | ShaderNode);
    const timing = modifier
      ? {
          startFrame: modifier.localStartFrame,
          durationInFrames: modifier.durationFrames,
          fill: modifier.fill,
        }
      : undefined;
    const seed = hashSeed(`${project.metadata.id}:${component.id}`);
    const textSubject =
      kind === "motion" && (node.kind === "text" || node.kind === "subtitle")
        ? node.content
        : undefined;
    const cacheKey = contentKey({
      entryPath: component.componentPath,
      kind,
      width,
      height,
      fpsSource: project.canvas.fpsSource,
      durationInFrames: node.durationFrames,
      props: params.props,
      propTypes: params.propTypes ?? null,
      timing: timing ?? null,
      textSubject: textSubject ?? null,
      seed,
      resourceRoots: project.resourceRoots,
    });
    const scope = artifactScope(project, node, component);
    let entry = this.#compiled.get(cacheKey);
    if (entry !== undefined) {
      this.#compiled.delete(cacheKey);
      this.#compiled.set(cacheKey, entry);
    } else {
      const created: CompiledArtifactEntry = {
        promise: undefined as unknown as Promise<Artifact>,
        bytes: 0,
      };
      const pending = (async () => {
        const compiled = await compileVisualArtifact({
          entryPath: component.componentPath,
          sourceRoot: project.rootProjectDir,
          resourceRoots: project.resourceRoots,
          mode: "production",
          props: params.props,
          composition: {
            width,
            height,
            fps: project.canvas.fps,
            fpsSource: project.canvas.fpsSource,
            durationInFrames: node.durationFrames,
          },
          ...(kind === "shader"
            ? {}
            : { fonts: await this.#fontsFor(project.resourceRoots) }),
          seed,
          ...(kind === "motion" && timing ? { motion: timing } : {}),
          ...(kind === "shader" && timing ? { modifier: timing } : {}),
          ...(textSubject !== undefined ? { textSubject } : {}),
        });
        if (!isSupportedSdkAbiVersion(compiled.sdkAbiVersion)) {
          fail(
            "LEGACY_COMPONENT_UNSUPPORTED",
            `组件 ${component.id} 必须使用 SDK Artifact`,
          );
        }
        if (compiled.kind !== kind) {
          fail(
            "ARTIFACT_KIND_MISMATCH",
            `期望 ${kind} Artifact，收到 ${compiled.kind}`,
          );
        }
        if (
          kind === "motion" &&
          (node.kind === "text" || node.kind === "subtitle") &&
          compiled.supportsTextMotion !== true
        ) {
          fail(
            "TEXT_MOTION_UNSUPPORTED",
            `Motion ${component.id} 不支持 Text 宿主`,
          );
        }
        if (
          compiled.renderer === "dom-timeline-ffmpeg-video" &&
          node.kind !== "video"
        ) {
          fail(
            "FFMPEG_VIDEO_MOTION_HOST_REQUIRED",
            "FFmpeg Video Motion 只能挂载到 Video",
          );
        }
        if (params.propTypes !== undefined) {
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
          bindSdkArtifactProps(proxy, params.props, {
            fps: project.canvas.fps,
            declarations: params.propTypes,
          });
        }
        const artifactObj: Artifact = { compiled, instances: new Set() };
        if (this.#compiled.get(cacheKey) === created) {
          const bytes = estimateArtifactBytes(compiled);
          created.artifact = artifactObj;
          created.bytes = bytes;
          this.#compiledBytes += bytes;
          this.#evictCompiled();
        }
        return artifactObj;
      })().catch((error) => {
        if (this.#compiled.get(cacheKey) === created) {
          this.#compiledBytes -= created.bytes;
          this.#compiled.delete(cacheKey);
        }
        throw error;
      });
      created.promise = pending;
      this.#compiled.set(cacheKey, created);
      entry = created;
    }
    const artifact = await entry.promise;
    if (!this.#recordedScopes.has(scope)) {
      this.#recordedScopes.add(scope);
      this.artifacts.push(
        Object.freeze({
          ...timelineArtifactRecord(
            component.id,
            artifact.compiled,
            this.#runtime,
          ),
          reuseScope: scope,
        }),
      );
    }
    return artifact;
  }

  #wakeWaiters(): void {
    while (this.#waiters.length > 0) this.#waiters.shift()?.();
  }

  async #acquireInstance(
    artifact: Artifact,
    dynamic: boolean,
    signal: AbortSignal,
  ): Promise<ResidentInstance> {
    const heavy =
      artifact.compiled.bundleSnapshot.javascript.length > HEAVY_BUNDLE_BYTES;
    const perArtifactCap = artifact.compiled.static
      ? 1
      : heavy && this.#options.domPages === undefined
        ? Math.min(3, this.#runtime.maximumDomPages)
        : this.#runtime.maximumDomPages;
    const maxConcurrentOpens = heavy ? 1 : 2;
    for (;;) {
      if (this.#closed || signal.aborted || this.#options.signal?.aborted) {
        fail("RENDER_CANCELLED", "画面采样已取消");
      }
      for (const entry of artifact.instances) {
        if (!entry.busy) {
          entry.busy = true;
          entry.lastUsed = ++this.#clock;
          return entry;
        }
      }
      const canExpand = artifact.instances.size < perArtifactCap;
      if (canExpand && this.#opening < maxConcurrentOpens) {
        if (
          this.#resident.size + this.#opening <
          this.#runtime.maximumDomPages
        ) {
          return await this.#openResident(artifact, dynamic, signal);
        }
        let duplicateVictim: ResidentInstance | undefined;
        let soleVictim: ResidentInstance | undefined;
        for (const entry of this.#resident) {
          if (entry.busy) continue;
          if (entry.artifact.instances.size > 1) {
            if (
              duplicateVictim === undefined ||
              entry.lastUsed < duplicateVictim.lastUsed
            ) {
              duplicateVictim = entry;
            }
          } else if (
            soleVictim === undefined ||
            entry.lastUsed < soleVictim.lastUsed
          ) {
            soleVictim = entry;
          }
        }
        const victim = duplicateVictim ?? soleVictim;
        if (victim !== undefined) {
          this.#resident.delete(victim);
          victim.artifact.instances.delete(victim);
          return await this.#openResident(artifact, dynamic, signal, victim);
        }
      }
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          const index = this.#waiters.indexOf(wake);
          if (index !== -1) this.#waiters.splice(index, 1);
          signal.removeEventListener("abort", onAbort);
          this.#options.signal?.removeEventListener("abort", onAbort);
        };
        const wake = () => {
          cleanup();
          resolve();
        };
        const onAbort = () => {
          cleanup();
          reject(new RenderEngineError("RENDER_CANCELLED", "画面采样已取消"));
        };
        this.#waiters.push(wake);
        signal.addEventListener("abort", onAbort, { once: true });
        this.#options.signal?.addEventListener("abort", onAbort, {
          once: true,
        });
        if (this.#closed || signal.aborted || this.#options.signal?.aborted)
          onAbort();
      });
    }
  }

  async #openResident(
    artifact: Artifact,
    dynamic: boolean,
    signal: AbortSignal,
    evicted?: ResidentInstance,
  ): Promise<ResidentInstance> {
    const subjectHolder: { subject?: SubjectPayload } = {};
    this.#opening++;
    try {
      if (evicted !== undefined) {
        await evicted.instance.close().catch(() => {});
      }
      const [instance] = await this.#runtime.openMany(
        artifact.compiled,
        1,
        {
          frameCacheBytes: 0,
          ...(dynamic
            ? {
                dynamicSubjectProvider: async () => {
                  const payload = subjectHolder.subject;
                  if (!payload) {
                    fail("MOTION_SUBJECT_MISSING", "内存 subject 已释放");
                  }
                  if (
                    payload.rgba !== undefined &&
                    payload.width !== undefined &&
                    payload.height !== undefined
                  ) {
                    return {
                      rgba: payload.rgba,
                      width: payload.width,
                      height: payload.height,
                      png: payload.png ?? new Uint8Array(0),
                      digest: "",
                      dataUrl: "",
                    };
                  }
                  const png = payload.png;
                  if (!png)
                    fail("MOTION_SUBJECT_MISSING", "内存 subject 已释放");
                  return {
                    png,
                    digest: createHash("sha256").update(png).digest("hex"),
                    dataUrl: `data:image/png;base64,${Buffer.from(png).toString("base64")}`,
                  };
                },
              }
            : {}),
        },
        signal,
      );
      if (!instance) fail("INTERNAL_ERROR", "无法打开视觉采样页面");
      if (this.#closed) {
        await instance.close().catch(() => {});
        fail("RENDER_CANCELLED", "画面采样已取消");
      }
      const entry: ResidentInstance = {
        artifact,
        instance,
        subjectHolder,
        busy: true,
        lastUsed: ++this.#clock,
        samples: 0,
      };
      artifact.instances.add(entry);
      this.#resident.add(entry);
      return entry;
    } finally {
      this.#opening--;
      this.#wakeWaiters();
    }
  }

  #evictCompiled(): void {
    if (
      this.#compiled.size <= MAX_COMPILED_ARTIFACTS &&
      this.#compiledBytes <= MAX_COMPILED_ARTIFACT_BYTES
    ) {
      return;
    }
    for (const [key, entry] of this.#compiled) {
      if (
        this.#compiled.size <= MAX_COMPILED_ARTIFACTS &&
        this.#compiledBytes <= MAX_COMPILED_ARTIFACT_BYTES
      ) {
        break;
      }
      if (entry.artifact === undefined || entry.artifact.instances.size > 0) {
        continue;
      }
      this.#compiledBytes -= entry.bytes;
      this.#compiled.delete(key);
    }
  }

  #releaseInstance(entry: ResidentInstance, broken = false): void {
    delete entry.subjectHolder.subject;
    const retire =
      broken ||
      this.#closed ||
      (!entry.artifact.compiled.static &&
        entry.samples >= MAX_RESIDENT_INSTANCE_SAMPLES);
    if (retire) {
      this.#resident.delete(entry);
      entry.artifact.instances.delete(entry);
      this.#evictCompiled();
      this.#wakeWaiters();
      void entry.instance.close().catch(() => {});
      return;
    }
    entry.busy = false;
    entry.lastUsed = ++this.#clock;
    this.#wakeWaiters();
  }

  async #sampleArtifact(
    artifact: Artifact,
    project: ResolvedProject,
    frame: number,
    signal: AbortSignal,
    format: "png" | "rgba",
    subject?: SubjectPayload,
  ): Promise<{
    bytes: Uint8Array;
    format: "png" | "rgba";
    videoSurfaces: readonly TimelineVideoSurface[];
  }> {
    const entry = await this.#acquireInstance(
      artifact,
      subject !== undefined,
      signal,
    );
    let broken = false;
    if (subject) {
      if (
        subject.rgba !== undefined &&
        subject.png === undefined &&
        entry.instance.sampleRaw === undefined &&
        subject.width !== undefined &&
        subject.height !== undefined
      ) {
        subject = {
          png: encodeRgbaPng(subject.rgba, subject.width, subject.height),
        };
      }
      entry.subjectHolder.subject = subject;
    }
    try {
      entry.samples += 1;
      const time = new SampleClock(project.canvas.fpsSource).frameStart(frame);
      if (format === "rgba" && entry.instance.sampleRaw !== undefined) {
        const res = await entry.instance.sampleRaw({ time, signal });
        return {
          bytes: res.rgba,
          format: "rgba",
          videoSurfaces: res.videoSurfaces,
        };
      }
      const res = await entry.instance.sample({ time, signal });
      return {
        bytes: res.png,
        format: "png",
        videoSurfaces: res.videoSurfaces,
      };
    } catch (error) {
      broken = !(
        error instanceof RenderEngineError && error.code === "RENDER_CANCELLED"
      );
      throw error;
    } finally {
      this.#releaseInstance(entry, broken);
    }
  }

  #evictStaticRaster(incomingBytes: number): void {
    while (
      this.#staticRasterCache.size > 0 &&
      (this.#staticRasterCache.size >= MAX_STATIC_RASTER_ENTRIES ||
        this.#staticRasterBytes + incomingBytes > MAX_STATIC_RASTER_BYTES)
    ) {
      let evicted = false;
      for (const [key, entry] of this.#staticRasterCache) {
        if (entry.bytes > 0) {
          this.#staticRasterBytes -= entry.bytes;
          this.#staticRasterCache.delete(key);
          evicted = true;
          break;
        }
      }
      if (!evicted) break;
    }
  }

  #cachedStaticRaster(
    node: TextNode | ImageNode,
    producer: () => Promise<Uint8Array>,
  ): Promise<Uint8Array> {
    const existing = this.#staticRasterCache.get(node);
    if (existing !== undefined) {
      this.#staticRasterCache.delete(node);
      this.#staticRasterCache.set(node, existing);
      return existing.promise;
    }
    const entry: { promise: Promise<Uint8Array>; bytes: number } = {
      promise: undefined as unknown as Promise<Uint8Array>,
      bytes: 0,
    };
    const pending = producer().then(
      (bytes) => {
        if (this.#staticRasterCache.get(node) === entry) {
          if (bytes.byteLength > MAX_STATIC_RASTER_BYTES) {
            this.#staticRasterCache.delete(node);
          } else {
            this.#evictStaticRaster(bytes.byteLength);
            entry.bytes = bytes.byteLength;
            this.#staticRasterBytes += bytes.byteLength;
          }
        }
        return bytes;
      },
      (error) => {
        if (this.#staticRasterCache.get(node) === entry) {
          this.#staticRasterCache.delete(node);
        }
        throw error;
      },
    );
    entry.promise = pending;
    this.#staticRasterCache.set(node, entry);
    return pending;
  }

  async #baseTextPng(
    project: ResolvedProject,
    node: TextNode,
  ): Promise<Uint8Array> {
    return this.#cachedStaticRaster(node, async () => {
      const layout = await prepareTextLayout(node, project.canvas.width);
      return rasterizeReact(
        layout.element,
        layout.width,
        layout.height,
        layout.fonts,
      );
    });
  }

  async #baseImagePng(node: ImageNode): Promise<Uint8Array> {
    return this.#cachedStaticRaster(node, () => renderImagePng(node));
  }

  async #sample(
    project: ResolvedProject,
    node: Visual,
    frame: number,
    signal: AbortSignal,
    outputFormat: "png" | "rgba",
  ): Promise<Uint8Array> {
    const ffmpegPath = this.#options.ffmpegPath ?? "ffmpeg";
    const motion = node.modifiers.find(
      (modifier): modifier is MotionNode =>
        modifier.enabled && modifier.kind === "motion",
    );
    const hasShaders = node.modifiers.some(
      (modifier) => modifier.enabled && modifier.kind === "shader",
    );
    let currentBytes: Uint8Array;
    let currentFormat: "png" | "rgba" = "png";
    let motionArtifact: Artifact | undefined;
    if (motion)
      motionArtifact = await this.#artifact(
        project,
        node,
        motion,
        "motion",
        node.width,
        node.height,
      );
    if (
      node.kind === "video" &&
      motionArtifact?.compiled.renderer === "dom-timeline-ffmpeg-video" &&
      sampleModifier(motion!, frame)
    ) {
      const sample = await this.#sampleArtifact(
        motionArtifact,
        project,
        frame,
        signal,
        "png",
      );
      if (
        sample.videoSurfaces.length !== 1 ||
        sample.videoSurfaces[0]?.videoId !== "subject"
      ) {
        fail(
          sample.videoSurfaces.length
            ? "VIDEO_SURFACE_MULTIPLE"
            : "VIDEO_SURFACE_REQUIRED",
          "Video Motion 必须输出唯一的 subject surface",
        );
      }
      currentBytes = await this.#video(project, node, frame, signal, false, {
        png: sample.bytes,
        surface: sample.videoSurfaces[0],
      });
      currentFormat = "png";
    } else {
      const wantRawIntermediate =
        outputFormat === "rgba" ||
        hasShaders ||
        (motionArtifact !== undefined &&
          motionArtifact.compiled.renderer !== "dom-timeline-ffmpeg-video");
      if (node.kind === "text" || node.kind === "subtitle") {
        currentBytes = await this.#baseTextPng(project, node);
        currentFormat = "png";
      } else if (node.kind === "image") {
        currentBytes = await this.#baseImagePng(node);
        currentFormat = "png";
      } else if (node.kind === "video") {
        currentBytes = await this.#video(
          project,
          node,
          frame,
          signal,
          wantRawIntermediate,
        );
        currentFormat = wantRawIntermediate ? "rgba" : "png";
      } else if (node.kind === "react") {
        const artifact = await this.#artifact(
          project,
          node,
          node,
          "react",
          node.width,
          node.height,
        );
        if (artifact.compiled.static) this.#staticNodes.add(node);
        const sampled = await this.#sampleArtifact(
          artifact,
          project,
          frame,
          signal,
          wantRawIntermediate ? "rgba" : "png",
        );
        currentBytes = sampled.bytes;
        currentFormat = sampled.format;
      } else fail("INTERNAL_ERROR", "未知视觉节点");
      if (
        motionArtifact &&
        motionArtifact.compiled.renderer !== "dom-timeline-ffmpeg-video"
      ) {
        const subject: SubjectPayload =
          currentFormat === "rgba"
            ? { rgba: currentBytes, width: node.width, height: node.height }
            : { png: currentBytes };
        const sampled = await this.#sampleArtifact(
          motionArtifact,
          project,
          frame,
          signal,
          outputFormat === "rgba" || hasShaders ? "rgba" : "png",
          subject,
        );
        currentBytes = sampled.bytes;
        currentFormat = sampled.format;
      }
    }
    for (const shader of node.modifiers
      .filter(
        (modifier): modifier is ShaderNode =>
          modifier.enabled && modifier.kind === "shader",
      )
      .sort(
        (a, b) => a.layer - b.layer || a.declarationOrder - b.declarationOrder,
      )) {
      const artifact = await this.#artifact(
        project,
        node,
        shader,
        "shader",
        node.width,
        node.height,
      );
      const subject: SubjectPayload =
        currentFormat === "rgba"
          ? { rgba: currentBytes, width: node.width, height: node.height }
          : { png: currentBytes };
      const sampled = await this.#sampleArtifact(
        artifact,
        project,
        frame,
        signal,
        outputFormat,
        subject,
      );
      currentBytes = sampled.bytes;
      currentFormat = sampled.format;
    }
    if (outputFormat === "rgba" && currentFormat === "png") {
      return decodePngToRgba(
        ffmpegPath,
        currentBytes,
        node.width,
        node.height,
        signal,
      );
    }
    if (outputFormat === "png" && currentFormat === "rgba") {
      return encodeRgbaPng(
        currentBytes,
        Math.round(node.width),
        Math.round(node.height),
      );
    }
    return currentBytes;
  }

  #pruneDecoders(): void {
    for (const decoder of this.#activeDecoders) {
      if (decoder.closed) this.#activeDecoders.delete(decoder);
    }
    for (const [node, list] of this.#videoDecoders) {
      const open = list.filter((decoder) => !decoder.closed);
      if (open.length === 0) this.#videoDecoders.delete(node);
      else if (open.length !== list.length) this.#videoDecoders.set(node, open);
    }
  }

  #decoderFor(
    project: ResolvedProject,
    node: VideoNode,
    frame: number,
  ): SequentialVideoDecoder {
    this.#pruneDecoders();
    const list = this.#videoDecoders.get(node) ?? [];
    const matched = list.find(
      (decoder) =>
        frame >= decoder.nextFrame && frame - decoder.nextFrame <= 30,
    );
    if (matched !== undefined) {
      this.#activeDecoders.delete(matched);
      this.#activeDecoders.add(matched);
      return matched;
    }
    while (this.#activeDecoders.size >= MAX_ACTIVE_VIDEO_DECODERS) {
      const oldest = this.#activeDecoders.values().next().value;
      if (oldest === undefined) break;
      this.#activeDecoders.delete(oldest);
      for (const [owner, ownerList] of this.#videoDecoders) {
        const next = ownerList.filter((item) => item !== oldest);
        if (next.length === 0) this.#videoDecoders.delete(owner);
        else if (next.length !== ownerList.length)
          this.#videoDecoders.set(owner, next);
      }
      void oldest.close().catch(() => {});
    }
    while (list.length >= 2) {
      const oldestNodeDecoder = list.shift();
      if (oldestNodeDecoder !== undefined) {
        this.#activeDecoders.delete(oldestNodeDecoder);
        void oldestNodeDecoder.close().catch(() => {});
      }
    }
    const decoder = new SequentialVideoDecoder(
      project,
      node,
      this.#options.ffmpegPath ?? "ffmpeg",
      frame,
    );
    list.push(decoder);
    this.#videoDecoders.set(node, list);
    this.#activeDecoders.add(decoder);
    return decoder;
  }

  async #video(
    project: ResolvedProject,
    node: VideoNode,
    frame: number,
    signal: AbortSignal,
    preferRaw = false,
    panel?: { png: Uint8Array; surface: TimelineVideoSurface },
  ): Promise<Uint8Array> {
    const ffmpegPath = this.#options.ffmpegPath ?? "ffmpeg";
    const decoder = this.#decoderFor(project, node, frame);
    const rgba = await decoder.readRgba(frame, signal);
    if (rgba !== undefined) {
      if (!panel) {
        return preferRaw
          ? rgba
          : encodeRgbaPng(
              rgba,
              Math.round(node.width),
              Math.round(node.height),
            );
      }
      const surface = panel.surface;
      const perspective = surface.corners
        .map((point, i) => `x${i}=${point.x}:y${i}=${point.y}`)
        .join(":");
      const w = Math.round(node.width),
        h = Math.round(node.height);
      const radius =
        surface.cornerRadiusRatio * Math.min(node.width, node.height);
      const inputs: Uint8Array[] = [
        rgba,
        panel.png,
        videoSurfaceMaskPng(surface, node.width, node.height),
      ];
      const roundPrep =
        radius > 0
          ? [
              `[0:v]split=2[r_c][r_a]`,
              `[r_c]format=rgb24[r_rgb]`,
              `[r_a]alphaextract[r_alpha]`,
              `[3:v]format=gray[r_mask]`,
              `[r_alpha][r_mask]blend=all_mode=multiply[r_clipped]`,
              `[r_rgb][r_clipped]alphamerge,perspective=${perspective}:interpolation=cubic:sense=destination:eval=init,split=2[color_src][alpha_src]`,
            ]
          : [
              `[0:v]perspective=${perspective}:interpolation=cubic:sense=destination:eval=init,split=2[color_src][alpha_src]`,
            ];
      if (radius > 0) inputs.push(roundedRectMaskPng(w, h, radius));
      const args = [
        ffmpegPath,
        "-v",
        "error",
        "-filter_complex_threads",
        "1",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgba",
        "-video_size",
        `${w}x${h}`,
        "-i",
        "pipe:3",
        "-f",
        "image2pipe",
        "-i",
        "pipe:4",
        "-f",
        "image2pipe",
        "-i",
        "pipe:5",
        ...(radius > 0 ? ["-f", "image2pipe", "-i", "pipe:6"] : []),
        "-filter_complex",
        [
          ...roundPrep,
          "[color_src]format=rgb24[color]",
          "[alpha_src]alphaextract[alpha]",
          "[2:v]format=gray[mask]",
          "[alpha][mask]blend=all_mode=multiply[clipped]",
          "[color][clipped]alphamerge[video]",
          "[1:v]format=rgba[panel]",
          "[panel][video]overlay=x=0:y=0:shortest=1[out]",
        ].join(";"),
        "-map",
        "[out]",
        "-frames:v",
        "1",
        "-c:v",
        "png",
        "-f",
        "image2pipe",
        "pipe:1",
      ];
      return runFrameCommand(
        args,
        inputs,
        frameWorkingBytes(node.width, node.height),
        signal,
      );
    }

    if (panel) {
      const surface = panel.surface;
      const perspective = surface.corners
        .map((point, i) => `x${i}=${point.x}:y${i}=${point.y}`)
        .join(":");
      const radius =
        surface.cornerRadiusRatio * Math.min(node.width, node.height);
      const extraInputs = [
        panel.png,
        videoSurfaceMaskPng(surface, node.width, node.height),
        ...(radius > 0
          ? [roundedRectMaskPng(node.width, node.height, radius)]
          : []),
      ];
      return runSingleVideoFrame(
        ffmpegPath,
        project,
        node,
        frame,
        signal,
        extraInputs,
        (sourceFilter) => ({
          filterComplex: [
            ...(radius > 0
              ? [
                  `[0:v]${sourceFilter},split=2[r_c][r_a]`,
                  `[r_c]format=rgb24[r_rgb]`,
                  `[r_a]alphaextract[r_alpha]`,
                  `[3:v]format=gray[r_mask]`,
                  `[r_alpha][r_mask]blend=all_mode=multiply[r_clipped]`,
                  `[r_rgb][r_clipped]alphamerge,perspective=${perspective}:interpolation=cubic:sense=destination:eval=init,split=2[color_src][alpha_src]`,
                ]
              : [
                  `[0:v]${sourceFilter},perspective=${perspective}:interpolation=cubic:sense=destination:eval=init,split=2[color_src][alpha_src]`,
                ]),
            "[color_src]format=rgb24[color]",
            "[alpha_src]alphaextract[alpha]",
            "[2:v]format=gray[mask]",
            "[alpha][mask]blend=all_mode=multiply[clipped]",
            "[color][clipped]alphamerge[video]",
            "[1:v]format=rgba[panel]",
            "[panel][video]overlay=x=0:y=0:shortest=1[out]",
          ].join(";"),
          map: "[out]",
        }),
      );
    }
    return runSingleVideoFrame(ffmpegPath, project, node, frame, signal);
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#wakeWaiters();
    await Promise.allSettled([...this.#activeSamples]);
    await Promise.allSettled(
      [...this.#resident].map((entry) => entry.instance.close()),
    );
    this.#resident.clear();
    await Promise.allSettled(
      [...this.#activeDecoders].map((decoder) => decoder.close()),
    );
    this.#activeDecoders.clear();
    this.#videoDecoders.clear();
    this.#compiled.clear();
    this.#compiledBytes = 0;
    this.#fontCache.clear();
    this.#recordedScopes.clear();
    this.#inflight.clear();
    this.#staticRasterCache.clear();
    this.#staticRasterBytes = 0;
    while (this.#cache.size) this.#evict();
    this.#removeEvictor();
    if (this.#ownsRuntime) await this.#runtime.close();
  }

  #evict(): void {
    const first = this.#cache.keys().next().value;
    if (first === undefined) return;
    const cached = this.#cache.get(first)!;
    this.#cacheBytes -= cached.png.byteLength;
    cached.release();
    this.#cache.delete(first);
  }
}
