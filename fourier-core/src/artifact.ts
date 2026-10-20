export { createArtifactHost } from "./host.ts";
export type { ArtifactHost } from "./host.ts";
export type {
  BrowserBundleSnapshot,
  CompiledArtifactComposition,
  CompiledArtifactDesignPreview,
  CompiledArtifactFont,
  CompiledVisualArtifact,
  CompileVisualArtifactOptions,
  DynamicSubjectProvider,
  DynamicSubjectSample,
} from "./artifact-compiler.ts";
export {
  PROJECT_EXECUTION_REVISION,
} from "./project-materializer.ts";
export type {
  AuthorElementWireV1,
  MaterializeProjectModuleOptions,
  MaterializedProjectModule,
  ProjectDefinitionSnapshotV1,
} from "./project-materializer.ts";
export type {
  RenderVisualArtifactVideoOptions,
  RenderVisualArtifactVideoResult,
} from "./artifact-video-renderer.ts";
export type {
  ArtifactHostOptions,
  ArtifactSubject,
  ModifierFill,
  RenderContext,
  ResolveAuthorImport,
} from "./integration-types.ts";
export {
  assertArtifactComponent,
  assertSynchronousArtifactResult,
  bindSdkArtifactProps,
  createMotionContext,
  createRenderContext,
  readSdkArtifact,
  resolveMotionPreviewExports,
} from "./artifact-protocol.ts";
export type {
  ArtifactKind,
  ArtifactPropDeclaration,
  MotionPreviewExports,
  SdkArtifactMetadata,
  SdkDomShaderArtifactMetadata,
  SdkArtifactSchema,
  SdkSchemaField,
  SupportedSdkAbiVersion,
} from "./artifact-protocol.ts";
export {
  FOURIER_ASSET_ORIGIN,
  FOURIER_IMAGE_ASSET_ROUTE,
  imageAssetExtensions,
  imageAssetUrlPlugin,
} from "./image-assets.ts";
export type { BundledImageAsset } from "./image-assets.ts";
export { hashSeed, seededRandom } from "./deterministic.ts";
export {
  DOM_RENDER_PROFILE,
  FAST_RENDER_PROFILE,
  fastRenderProfile,
  LEGACY_RENDER_PROFILE,
  PLAYWRIGHT_VERSION,
  CHROMIUM_REVISION,
  CHROMIUM_VERSION,
} from "./render-profile.ts";
export type { RenderProfile } from "./render-profile.ts";
export { resolveFastRender, resolveFastRenderSpeed, resolveFastRenderParallel, FAST_RENDER_PLAYBACK_RATE } from "./fast-render.ts";
