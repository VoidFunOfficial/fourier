import { relative } from "node:path";
import { contentKey } from "./content-index.ts";
import { type FrameRange, videoUsesNativeYuv } from "./ffmpeg.ts";
import { evaluateVisualPlacement } from "./modifiers.ts";
import { DOM_RENDER_PROFILE, LEGACY_RENDER_PROFILE } from "./render-profile.ts";
import type {
  AudioNode,
  Canvas,
  RenderModuleNode,
  RenderModuleUnit,
  RenderNode,
  RenderVideoSegment,
  ResolvedProject,
  TransformNode,
} from "./types.ts";
import type { VisualContentDigester } from "./visual-cache.ts";
import type { PreparedVisual } from "./visual-renderer.ts";
import {
  collectComponentDependencies,
  loadProjectFontSources,
  shaderCacheKey,
  visualNodeCacheKey,
} from "./visual-renderer.ts";

/** Bump when composition or dependency semantics change. */
export const COMPOSITION_CACHE_REVISION = "fourier-streaming-composition-v2";

type VisualSource = Exclude<RenderNode, AudioNode> | RenderModuleNode;
export interface IndexedVisual {
  node: VisualSource;
  sourceKey: string;
  static: boolean;
  segments?: readonly RenderVideoSegment[];
}
export interface RenderCacheIndex {
  canvas: Canvas;
  visuals: IndexedVisual[];
  audio: Array<{ id: string; key: string }>;
  dependencies: Record<string, string[]>;
  nodes: Record<string, { video?: string; audio?: string }>;
  videoKey: string;
  audioKey: string;
}
export interface IndexedVideoInterval extends FrameRange {
  key: string;
  nodeIds: string[];
}

function isModule(node: VisualSource): node is RenderModuleNode {
  return node.kind === "scene" || node.kind === "template";
}

/** Only placement values actually sampled in this window affect its identity. */
function visualWindowIdentity(
  entry: IndexedVisual,
  range: FrameRange,
): unknown {
  const { node } = entry;
  const start = Math.max(range.startFrame, node.startFrame);
  const end = Math.min(range.endFrame, node.endFrame);
  const localStart = start - node.startFrame;
  return {
    source:
      entry.segments === undefined
        ? entry.sourceKey
        : entry.segments
            .filter(
              (segment) =>
                segment.startFrame < localStart + end - start &&
                segment.endFrame > localStart,
            )
            .map((segment) => ({
              key: segment.key,
              offset: Math.max(0, localStart - segment.startFrame),
              at: Math.max(0, segment.startFrame - localStart),
              frames:
                Math.min(segment.endFrame, localStart + end - start) -
                Math.max(segment.startFrame, localStart),
            })),
    start: start - range.startFrame,
    frames: end - start,
    ...(entry.static || entry.segments !== undefined ? {} : { localStart }),
    ...(isModule(node)
      ? { opacity: node.opacity, blend: node.blend }
      : {
          placements: Array.from(
            {
              length: node.modifiers.some(
                (modifier) => modifier.kind === "transform" && modifier.enabled,
              )
                ? end - start
                : 1,
            },
            (_, offset) => evaluateVisualPlacement(node, localStart + offset),
          ),
          ...(node.modifiers.some(
            (modifier) => modifier.kind === "transform" && modifier.enabled,
          )
            ? {
                lookahead: evaluateVisualPlacement(
                  node,
                  Math.min(end, node.endFrame - 1) - node.startFrame,
                ),
              }
            : {}),
        }),
  };
}

function orderedVisuals(entries: readonly IndexedVisual[]): IndexedVisual[] {
  return [...entries].sort(
    (a, b) =>
      a.node.layer - b.node.layer ||
      a.node.declarationOrder - b.node.declarationOrder,
  );
}

function nodeVideoIdentity(entry: IndexedVisual): string {
  const { node } = entry;
  return contentKey({
    source: entry.sourceKey,
    start: node.startFrame,
    duration: node.durationFrames,
    layer: node.layer,
    opacity: node.opacity,
    ...(isModule(node)
      ? { blend: node.blend }
      : {
          x: node.x,
          y: node.y,
          rotation: node.rotation,
          transforms: node.modifiers
            .filter(
              (modifier): modifier is TransformNode =>
                modifier.enabled && modifier.kind === "transform",
            )
            .map((modifier) => ({
              localStartFrame: modifier.localStartFrame,
              durationFrames: modifier.durationFrames,
              fill: modifier.fill,
              easing: modifier.easing,
              keyframes: modifier.keyframes,
            })),
        }),
  });
}

export async function buildRenderCacheIndex(
  project: ResolvedProject,
  digester: VisualContentDigester,
  units: ReadonlyMap<string, RenderModuleUnit> = new Map(),
  prepared: ReadonlyMap<string, PreparedVisual> = new Map(),
  transparent = false,
): Promise<RenderCacheIndex> {
  const canvas = transparent
    ? { ...project.canvas, background: "#00000000" }
    : project.canvas;
  const visuals: IndexedVisual[] = [];
  const audio: RenderCacheIndex["audio"] = [];
  const dependencies: Record<string, string[]> = Object.create(null);
  const nodes: RenderCacheIndex["nodes"] = Object.create(null);
  const trackFiles = (id: string, files: readonly string[]) => {
    for (const path of files) {
      const key = relative(project.rootProjectDir, path);
      const list = (dependencies[key] ??= []);
      if (!list.includes(id)) list.push(id);
    }
  };
  const componentFiles = new Map<string, Promise<string[]>>();
  let fonts: ReturnType<typeof loadProjectFontSources> | undefined;
  for (const node of project.nodes.filter((node) => node.enabled)) {
    const record: { video?: string; audio?: string } = {};
    nodes[node.id] = record;
    if (node.kind !== "audio") {
      const modifiers = node.modifiers.filter((modifier) => modifier.enabled);
      const components = [
        ...(node.kind === "react" ? [node] : []),
        ...modifiers.filter(
          (modifier) =>
            modifier.kind === "motion" || modifier.kind === "shader",
        ),
      ];
      for (const component of components) {
        let files = componentFiles.get(component.componentPath);
        if (files === undefined) {
          files = digester.dependencies(
            JSON.stringify([component.componentPath, project.resourceRoots]),
            () =>
              collectComponentDependencies(component, project.resourceRoots),
          );
          componentFiles.set(component.componentPath, files);
        }
        trackFiles(node.id, await files);
      }
      if (components.some((component) => component.kind !== "shader")) {
        fonts ??= loadProjectFontSources(project.resourceRoots);
        trackFiles(
          node.id,
          (await fonts).map((font) => font.source),
        );
      }
      if (node.kind === "text" || node.kind === "subtitle")
        trackFiles(node.id, [node.fontPath]);
      if (node.kind === "video" || node.kind === "image")
        trackFiles(node.id, [node.sourcePath]);
      const generated = prepared.get(node.id);
      let sourceKey = generated?.cacheKey;
      if (sourceKey === undefined) {
        sourceKey =
          node.kind === "video" && components.length === 0
            ? await digester.digest(
                {
                  kind: node.kind,
                  width: node.width,
                  height: node.height,
                  fit: node.fit,
                  inFrame: node.inFrame,
                  rate: node.rate,
                  loop: node.loop,
                  nativeYuv: videoUsesNativeYuv(node),
                },
                [node.sourcePath],
              )
            : await visualNodeCacheKey({
                project,
                node,
                digester,
                phase: "base",
              });
        if (modifiers.some((modifier) => modifier.kind === "motion")) {
          sourceKey = await visualNodeCacheKey({
            project,
            node,
            digester,
            phase: "motion",
            subjectKey: sourceKey,
          });
        }
        for (const shader of modifiers
          .filter((modifier) => modifier.kind === "shader")
          .sort(
            (a, b) =>
              a.layer - b.layer || a.declarationOrder - b.declarationOrder,
          )) {
          sourceKey = await shaderCacheKey({
            project,
            node,
            shader,
            digester,
            subjectKey: sourceKey,
          });
        }
      }
      if (generated !== undefined && generated.cacheKey === undefined) {
        // Internal/preview callers can supply pixels that have no semantic key.
        // Include those bytes instead of trusting their temporary filename.
        sourceKey = await digester.digest(
          {
            sourceKey,
            type: generated.type,
            width: generated.width,
            height: generated.height,
          },
          generated.type === "sequence"
            ? Array.from({ length: node.durationFrames }, (_, frame) =>
                generated.path.replace("%08d", String(frame).padStart(8, "0")),
              )
            : [generated.path],
        );
      }
      const entry: IndexedVisual = {
        node,
        sourceKey,
        static:
          generated?.type === "static" ||
          (components.length === 0 &&
            node.kind !== "video" &&
            node.kind !== "react"),
      };
      visuals.push(entry);
      record.video = nodeVideoIdentity(entry);
    }
    const voice =
      node.kind === "text" || node.kind === "subtitle" ? node.voice : undefined;
    if (
      node.kind === "audio" ||
      (node.kind === "video" && node.audio) ||
      voice !== undefined
    ) {
      const volume =
        voice?.volume ??
        (node.kind === "audio" || node.kind === "video" ? node.volume : 0);
      if (volume === 0 || (node.kind === "audio" && node.muted)) continue;
      const sourcePath =
        voice?.sourcePath ??
        (node.kind === "audio" || node.kind === "video" ? node.sourcePath : "");
      trackFiles(node.id, [sourcePath]);
      const key = await digester.digest(
        {
          startFrame: node.startFrame,
          durationFrames: node.durationFrames,
          volume,
          ...(voice === undefined &&
          (node.kind === "audio" || node.kind === "video")
            ? {
                inFrame: node.inFrame,
                rate: node.rate,
                loop: node.kind === "video" && node.loop,
              }
            : { durationSeconds: voice?.durationSeconds }),
        },
        [sourcePath],
      );
      audio.push({ id: node.id, key });
      record.audio = key;
    }
  }
  for (const node of [...project.sceneNodes, ...project.templateNodes].filter(
    (node) => node.enabled,
  )) {
    const unit = units.get(node.id);
    if (unit === undefined) throw new Error(`模块 ${node.id} 缺少缓存身份`);
    for (const [path, ids] of Object.entries(unit.dependencies ?? {})) {
      const list = (dependencies[path] ??= []);
      for (const id of ids)
        if (!list.includes(`${node.id}/${id}`)) list.push(`${node.id}/${id}`);
    }
    const entry: IndexedVisual = {
      node,
      sourceKey: unit.videoKey ?? unit.unitKey,
      static: false,
      ...(unit.videoSegments === undefined
        ? {}
        : { segments: unit.videoSegments }),
    };
    visuals.push(entry);
    const record: { video?: string; audio?: string } = {
      video: nodeVideoIdentity(entry),
    };
    nodes[node.id] = record;
    if (node.audio && node.volume !== 0) {
      record.audio = contentKey({
        source: unit.audioKey ?? unit.unitKey,
        start: node.startFrame,
        duration: node.durationFrames,
        volume: node.volume,
      });
      audio.push({ id: node.id, key: record.audio });
    }
  }
  const videoKey = contentKey({
    revision: COMPOSITION_CACHE_REVISION,
    canvas,
    frames: project.totalFrames,
    profiles: [DOM_RENDER_PROFILE.hash, LEGACY_RENDER_PROFILE.hash],
    visuals: orderedVisuals(visuals).map(
      (entry) => nodes[entry.node.id]?.video,
    ),
  });
  const audioKey = contentKey({
    revision: COMPOSITION_CACHE_REVISION,
    fps: project.canvas.fpsSource,
    sampleRate: project.metadata.audioSampleRate,
    frames: project.totalFrames,
    audio: audio.map((entry) => entry.key),
  });
  return { canvas, visuals, audio, dependencies, nodes, videoKey, audioKey };
}

/** Dependency metadata only: boundaries follow nodes, effects and child units.
 * These intervals never create files or launch encoders.
 */
export function indexVideoIntervals(
  project: ResolvedProject,
  index: RenderCacheIndex,
  encoding: unknown,
): IndexedVideoInterval[] {
  const boundaries = new Set([0, project.totalFrames]);
  const add = (frame: number) => {
    if (frame > 0 && frame < project.totalFrames) boundaries.add(frame);
  };
  for (const { node, segments } of index.visuals) {
    add(node.startFrame);
    add(node.endFrame);
    for (const part of segments ?? []) {
      add(node.startFrame + part.startFrame);
      add(node.startFrame + part.endFrame);
    }
    if (!isModule(node))
      for (const modifier of node.modifiers.filter(
        (modifier) => modifier.enabled,
      )) {
        add(node.startFrame + modifier.localStartFrame);
        add(
          node.startFrame + modifier.localStartFrame + modifier.durationFrames,
        );
      }
  }
  const cuts = [...boundaries].sort((a, b) => a - b);
  const starts = index.visuals
    .filter(
      ({ node }) =>
        node.startFrame < project.totalFrames &&
        node.endFrame > 0 &&
        node.endFrame > node.startFrame,
    )
    .sort((a, b) => a.node.startFrame - b.node.startFrame);
  const ends = [...starts].sort((a, b) => a.node.endFrame - b.node.endFrame);
  let started = 0;
  let ended = 0;
  const active = new Set<IndexedVisual>();
  const chunks: IndexedVideoInterval[] = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    const startFrame = cuts[i]!;
    const endFrame = cuts[i + 1]!;
    while (
      started < starts.length &&
      starts[started]!.node.startFrame < endFrame
    )
      active.add(starts[started++]!);
    while (ended < ends.length && ends[ended]!.node.endFrame <= startFrame)
      active.delete(ends[ended++]!);
    const entries = orderedVisuals([...active]);
    const range = { startFrame, endFrame };
    const key = contentKey({
      revision: COMPOSITION_CACHE_REVISION,
      canvas: index.canvas,
      encoding,
      frames: endFrame - startFrame,
      visuals: entries.map((entry) => visualWindowIdentity(entry, range)),
    });
    chunks.push({
      ...range,
      key,
      nodeIds: entries.map((entry) => entry.node.id),
    });
  }
  return chunks;
}

/** Translate raw dependency intervals through clip/loop/hold without widening them. */
export function deriveVideoSegments(
  node: RenderModuleNode,
  raw: readonly RenderVideoSegment[],
): RenderVideoSegment[] {
  const result: RenderVideoSegment[] = [];
  const span = node.outFrame - node.inFrame;
  for (let cursor = 0; cursor < node.durationFrames; ) {
    const count = Math.min(span, node.durationFrames - cursor);
    if (cursor > 0 && node.overflow !== "loop") {
      if (node.overflow === "hold") {
        const last = raw.find(
          (part) =>
            part.startFrame <= node.outFrame - 1 &&
            part.endFrame > node.outFrame - 1,
        );
        if (last !== undefined)
          result.push({
            startFrame: cursor,
            endFrame: node.durationFrames,
            key: contentKey({
              source: last.key,
              hold: node.outFrame - 1 - last.startFrame,
            }),
          });
      }
      break;
    }
    for (const segment of raw) {
      const start = Math.max(node.inFrame, segment.startFrame);
      const end = Math.min(node.inFrame + count, segment.endFrame);
      if (start >= end) continue;
      result.push({
        startFrame: cursor + start - node.inFrame,
        endFrame: cursor + end - node.inFrame,
        key: contentKey({
          source: segment.key,
          offset: start - segment.startFrame,
        }),
      });
    }
    if (count <= 0) break;
    cursor += count;
  }
  return result;
}
