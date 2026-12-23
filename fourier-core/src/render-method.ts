import { fail } from "./errors.ts";
import { resolveFastRender } from "./fast-render.ts";
import { SampleClock } from "./time.ts";

export type RenderMethod = "deterministic" | "fast" | "preview";

export function resolvePreviewFps(
  method: RenderMethod | undefined,
  requested?: number,
): number | undefined {
  if (method !== "preview") {
    if (requested !== undefined)
      fail("INVALID_RENDER_OPTION", "previewFps 需要 renderMethod=preview");
    return undefined;
  }
  const fps = requested === undefined ? 10 : requested;
  if (!Number.isSafeInteger(fps) || fps < 1)
    fail("INVALID_RENDER_OPTION", "previewFps 必须是正整数");
  return fps;
}

/** Sample on the source frame grid so a partial export holds the same frames as a full export. */
export function frameSampling(fpsSource: string, maxFps: number | undefined) {
  if (maxFps === undefined) return { stride: 1, fpsSource };
  const clock = new SampleClock(fpsSource);
  const { numerator, denominator } = clock.fps;
  const limit = denominator * BigInt(maxFps);
  const stride = Number((numerator + limit - 1n) / limit);
  const period = clock.frameStart(stride);
  return { stride, fpsSource: `${period.denominator}/${period.numerator}` };
}

/** Export entry points inherit FAST_RENDER only when no method was selected. */
export function resolveRenderMethod(
  method: unknown,
  fastRender?: boolean,
  environment = process.env.FAST_RENDER,
): RenderMethod {
  if (method === undefined)
    return resolveFastRender(fastRender, environment)
      ? "fast"
      : "deterministic";
  if (method !== "deterministic" && method !== "fast" && method !== "preview") {
    fail(
      "INVALID_RENDER_OPTION",
      "renderMethod 必须是 deterministic、fast 或 preview",
    );
  }
  if (
    fastRender !== undefined &&
    method !== (resolveFastRender(fastRender, "") ? "fast" : "deterministic")
  ) {
    fail(
      "INVALID_RENDER_OPTION",
      "renderMethod 与 fastRender 指定了不同的渲染方式",
    );
  }
  return method;
}
