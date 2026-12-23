import { createHash } from "node:crypto";
import { arch, platform } from "node:os";
import { BROWSER_COMMIT_MODE } from "./browser-platform.ts";
import { FAST_RENDER_PLAYBACK_RATE } from "./fast-render.ts";
import type { RenderMethod } from "./render-method.ts";

export interface RenderProfile {
  readonly adapter: "legacy-satori" | "dom-timeline";
  readonly platform: string;
  readonly hash: string;
  readonly playwright?: typeof PLAYWRIGHT_VERSION;
  readonly chromiumRevision?: typeof CHROMIUM_REVISION;
  readonly chromiumVersion?: typeof CHROMIUM_VERSION;
  readonly commitMode?:
    | typeof BROWSER_COMMIT_MODE
    | "fast-screencast"
    | "preview-canvas";
  readonly playbackRate?: number;
  readonly parallelism?: number;
  readonly runtimeRevision?: string;
}

export const PLAYWRIGHT_VERSION = "1.62.0" as const;
export const CHROMIUM_REVISION = "1234" as const;
export const CHROMIUM_VERSION = "151.0.7922.34" as const;

function profile(values: Omit<RenderProfile, "hash">): RenderProfile {
  return Object.freeze({
    ...values,
    hash: createHash("sha256").update(JSON.stringify(values)).digest("hex"),
  });
}

const hostPlatform = `${platform()}-${arch()}`;

export const LEGACY_RENDER_PROFILE = profile({
  adapter: "legacy-satori",
  platform: hostPlatform,
});

export const DOM_RENDER_PROFILE = profile({
  adapter: "dom-timeline",
  platform: hostPlatform,
  playwright: PLAYWRIGHT_VERSION,
  chromiumRevision: CHROMIUM_REVISION,
  chromiumVersion: CHROMIUM_VERSION,
  commitMode: BROWSER_COMMIT_MODE,
  // Bump whenever launch/commit semantics can change rendered pixels so stale
  // frame caches from the previous runtime are never reused.
  runtimeRevision: "8-gpu-fast",
});

export const DOM_GPU_RENDER_PROFILE = profile({
  adapter: "dom-timeline",
  platform: hostPlatform,
  playwright: PLAYWRIGHT_VERSION,
  chromiumRevision: CHROMIUM_REVISION,
  chromiumVersion: CHROMIUM_VERSION,
  commitMode: BROWSER_COMMIT_MODE,
  runtimeRevision: "8-gpu-fast",
});

export const fastRenderProfile = (
  playbackRate = FAST_RENDER_PLAYBACK_RATE,
  parallelism = 1,
): RenderProfile =>
  profile({
    adapter: "dom-timeline",
    platform: hostPlatform,
    playwright: PLAYWRIGHT_VERSION,
    chromiumRevision: CHROMIUM_REVISION,
    chromiumVersion: CHROMIUM_VERSION,
    commitMode: "fast-screencast",
    playbackRate,
    ...(parallelism > 1 ? { parallelism } : {}),
    runtimeRevision: parallelism > 1 ? "fast-parallel-4" : "fast-4",
  });

export const FAST_RENDER_PROFILE = fastRenderProfile();

export const PREVIEW_RENDER_PROFILE = profile({
  adapter: "dom-timeline",
  platform: hostPlatform,
  playwright: PLAYWRIGHT_VERSION,
  chromiumRevision: CHROMIUM_REVISION,
  chromiumVersion: CHROMIUM_VERSION,
  commitMode: "preview-canvas",
  runtimeRevision: "2",
});

/** Canvas readback has its own pixel identity even for an already compiled bundle. */
export function sampledSnapshotId(
  compiledId: string,
  method: RenderMethod = "deterministic",
): string {
  if (method !== "preview") return compiledId;
  return createHash("sha256")
    .update(PREVIEW_RENDER_PROFILE.hash)
    .update(compiledId)
    .digest("hex");
}
