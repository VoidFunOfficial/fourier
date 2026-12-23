import { contentKey } from "./content-index.ts";
import { fail } from "./errors.ts";
import {
  buildRenderCacheIndex,
  deriveVideoSegments,
  indexVideoIntervals,
} from "./render-cache-index.ts";
import { emitDiagnostic } from "./render-diagnostics.ts";
import {
  DOM_RENDER_PROFILE,
  projectDomProfile,
  type RenderMethod,
  resolvePreviewFps,
} from "./render-profile.ts";
import type {
  RenderModuleNode,
  RenderModuleUnit,
  RenderOptions,
  ResolvedProject,
  SceneNode,
  SceneRenderUnit,
} from "./types.ts";
import { VisualContentDigester } from "./visual-cache.ts";
import type { VisualTimelineRuntime } from "./visual-timeline-runtime.ts";

export interface PrepareRenderModuleOptions {
  temporaryDirectory: string;
  renderMethod?: RenderMethod;
  previewFps?: number;
  fastRender?: boolean;
  fastRenderSpeed?: number;
  fastRenderParallel?: number;
  ffmpegPath?: string;
  ffmpegThreads?: number;
  frameConcurrency?: number;
  domPages?: number;
  timelineRuntime?: VisualTimelineRuntime;
  signal?: AbortSignal;
  onProgress?: RenderOptions["onProgress"];
  onDiagnostic?: RenderOptions["onDiagnostic"];
  digester?: VisualContentDigester;
}
export type PrepareSceneOptions = PrepareRenderModuleOptions;

const MODULE_REVISION = "fourier-logical-module-v1";

async function moduleKeys(
  node: RenderModuleNode,
  children: ReadonlyMap<string, RenderModuleUnit>,
  digester: VisualContentDigester,
  options: PrepareRenderModuleOptions,
) {
  const index = await buildRenderCacheIndex(
    node.project,
    digester,
    children,
    new Map(),
    true,
  );
  const profile = projectDomProfile(options);
  const runtime =
    profile === DOM_RENDER_PROFILE ? "deterministic" : profile.hash;
  const previewFps = resolvePreviewFps(
    options.renderMethod,
    options.previewFps,
  );
  const execution = {
    revision: MODULE_REVISION,
    runtime,
    ...(previewFps === undefined ? {} : { previewFps }),
  };
  const videoKey = contentKey({ ...execution, video: index.videoKey });
  const audioKey = contentKey({
    revision: MODULE_REVISION,
    audio: index.audioKey,
  });
  return {
    index,
    videoKey,
    audioKey,
    contentKey: contentKey({ videoKey, audioKey }),
    segments: indexVideoIntervals(node.project, index, execution),
  };
}

export async function renderModuleContentKey(
  node: RenderModuleNode,
  childUnits: ReadonlyMap<string, RenderModuleUnit> = new Map(),
  _onDiagnostic?: RenderOptions["onDiagnostic"],
  fastRender = false,
  fastRenderSpeed?: number,
  fastRenderParallel = 1,
): Promise<string> {
  const digester = new VisualContentDigester(
    node.project.rootProjectDir,
    node.project.sourcePath !== undefined,
  );
  const options = {
    temporaryDirectory: "",
    digester,
    fastRender,
    fastRenderParallel,
    ...(fastRenderSpeed === undefined ? {} : { fastRenderSpeed }),
  };
  const children = childUnits.size
    ? childUnits
    : await prepareRenderModuleUnits(node.project, options);
  return (await moduleKeys(node, children, digester, options)).contentKey;
}

export function sceneContentKey(scene: SceneNode): Promise<string> {
  return renderModuleContentKey(scene);
}
export function templateContentKey(
  node: Extract<RenderModuleNode, { kind: "template" }>,
  children: ReadonlyMap<string, RenderModuleUnit> = new Map(),
): Promise<string> {
  return renderModuleContentKey(node, children);
}

/** Scene/Template units are composition recipes. No raw, derived, looped or
 * held video is materialized; FFmpeg consumes the underlying sources. */
export async function prepareRenderModuleUnits(
  project: ResolvedProject,
  options: PrepareRenderModuleOptions,
): Promise<Map<string, RenderModuleUnit>> {
  const digester =
    options.digester ??
    new VisualContentDigester(
      project.rootProjectDir,
      project.sourcePath !== undefined,
    );
  const units = new Map<string, RenderModuleUnit>();
  for (const node of [...project.sceneNodes, ...project.templateNodes].filter(
    (node) => node.enabled,
  )) {
    if (options.signal?.aborted) fail("RENDER_CANCELLED", "模块索引已取消");
    const children = await prepareRenderModuleUnits(node.project, {
      ...options,
      digester,
    });
    const keys = await moduleKeys(node, children, digester, options);
    const operation = {
      inFrame: node.inFrame,
      outFrame: node.outFrame,
      durationFrames: node.durationFrames,
      overflow: node.overflow,
    };
    const videoSegments = deriveVideoSegments(node, keys.segments);
    units.set(node.id, {
      nodeId: node.id,
      moduleKind: node.kind,
      project: node.project,
      children,
      contentKey: keys.contentKey,
      unitKey: contentKey({ source: keys.contentKey, operation }),
      videoKey: contentKey({ source: keys.videoKey, operation }),
      audioKey: contentKey({ source: keys.audioKey, operation }),
      videoSegments,
      dependencies: keys.index.dependencies,
    });
    emitDiagnostic(options, {
      phase: "preparing",
      scope: `module/${node.kind}/${node.id}`,
      status: "info",
      message: "已建立模块组合与裁剪操作索引",
      details: { persistentMedia: false, ...operation },
    });
  }
  await digester.assertUnchanged();
  return units;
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
        { ...unit, moduleKind: "scene" as const, sceneNodeId: id },
      ]),
  );
}
