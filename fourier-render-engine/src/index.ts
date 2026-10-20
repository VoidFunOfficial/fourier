export { RenderEngineError, toErrorResponse } from "./errors.ts";
export { compileProjectDeclaration, loadProject, resolveProjectDefinition } from "./project-compiler.ts";
export type {
  CompileProjectOptions,
  LoadProjectOptions,
} from "./project-compiler.ts";
export { summarizeProject } from "./project-summary.ts";
export type { ProjectSummary } from "./project-summary.ts";
export { renderProject, validateProject } from "./renderer.ts";
export { resolveFastRenderParallel } from "./render-profile.ts";
export { checkArtifact } from "./artifact-check.ts";
export { checkBrowserRuntime } from "./browser-check.ts";
export { renderManifestPath, writeRenderManifest } from "./render-manifest.ts";
export type { ArtifactCheckResult } from "./artifact-check.ts";
export type { BrowserCheckResult } from "./browser-check.ts";
export type { RenderManifest } from "./render-manifest.ts";
export { createRequestHandler, startServer } from "./server.ts";
export type { ServerOptions } from "./server.ts";
export { parseTimeToFrames } from "./time.ts";
export {
  rationalTime,
  rationalTimeKey,
  rationalTimeToSeconds,
  SampleClock,
} from "./time.ts";
export type {
  RationalTime,
  RationalTimeInput,
  TimelinePhaseSample,
} from "./time.ts";
export {
  compileVisualArtifact,
} from "./artifact-compiler.ts";
export { renderVisualArtifactVideo } from "./artifact-video-renderer.ts";
export type {
  BrowserBundleSnapshot,
  CompiledArtifactComposition,
  CompiledVisualArtifact,
  CompileVisualArtifactOptions,
  DynamicSubjectProvider,
  DynamicSubjectSample,
} from "./artifact-compiler.ts";
export type {
  RenderVisualArtifactVideoOptions,
  RenderVisualArtifactVideoResult,
} from "./artifact-video-renderer.ts";
export {
  DomTimelineAdapter,
  defaultDomPageCount,
  effectiveDomPageCount,
  VisualTimelineRuntime,
} from "./visual-timeline-runtime.ts";
export type {
  TimelineInstance,
  TimelineSampleRequest,
  TimelineSampleResult,
} from "./visual-timeline-runtime.ts";
export type {
  MotionContext,
  MotionNode,
  ShaderNode,
  RenderContext,
  RenderOptions,
  VideoEncoder,
  RenderProgress,
  RenderModuleNode,
  RenderModuleNodeBase,
  RenderModuleUnit,
  RenderVideoSegment,
  RenderResult,
  ResolvedProject,
  SceneBlend,
  SceneNode,
  SceneOverflow,
  SceneRenderUnit,
  TemplateNode,
  TemplateParameterDefinition,
  TemplateParameterSource,
  TemplateRenderUnit,
  SubtitleTtsArtifact,
  TransformChannels,
  TransformNode,
  TtsOptions,
  VisualModifier,
} from "./types.ts";

export { exportRecordingPackage, readRecordingPackage } from "./recording-package.ts";
export { parseRecordingPackage, parseRecordingPackageText } from "./subtitle-record-protocol.ts";
export type { SubtitleRecordPackage, RecordingSegment, RecordingAudio } from "./subtitle-record-protocol.ts";

export { encodeRecordingPackage, decodeRecordingPackage } from "./recording-archive.ts";
export { compactRenderCache } from "./cache-maintenance.ts";
export type { CacheUsage, CompactCacheResult } from "./cache-maintenance.ts";
