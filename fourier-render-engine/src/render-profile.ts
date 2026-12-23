import {
  DOM_GPU_RENDER_PROFILE,
  DOM_RENDER_PROFILE,
  fastRenderProfile,
  PREVIEW_RENDER_PROFILE,
  type RenderProfile,
} from "@fourier-video/core/artifact";
import type { RenderOptions } from "./types.ts";

export type { RenderMethod, RenderProfile } from "@fourier-video/core/artifact";
export {
  CHROMIUM_REVISION,
  CHROMIUM_VERSION,
  DOM_GPU_RENDER_PROFILE,
  DOM_RENDER_PROFILE,
  FAST_RENDER_PROFILE,
  fastRenderProfile,
  LEGACY_RENDER_PROFILE,
  PLAYWRIGHT_VERSION,
  resolveFastRender,
  resolveFastRenderParallel,
  resolveFastRenderSpeed,
  resolvePreviewFps,
  resolveRenderMethod,
  sampledSnapshotId,
} from "@fourier-video/core/artifact";

export function projectDomProfile(
  options: Pick<
    RenderOptions,
    | "renderMethod"
    | "fastRender"
    | "fastRenderSpeed"
    | "fastRenderParallel"
    | "gpu"
  >,
): RenderProfile {
  const method =
    options.renderMethod ?? (options.fastRender ? "fast" : "deterministic");
  if (method === "preview") return PREVIEW_RENDER_PROFILE;
  if (method === "fast")
    return fastRenderProfile(
      options.fastRenderSpeed,
      options.fastRenderParallel,
    );
  const useGpu =
    (options.gpu === true || process.env.FOURIER_GPU === "1") &&
    process.env.FOURIER_DISABLE_GPU !== "1";
  return useGpu ? DOM_GPU_RENDER_PROFILE : DOM_RENDER_PROFILE;
}
