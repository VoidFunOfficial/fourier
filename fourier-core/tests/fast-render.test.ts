import { describe, expect, test } from "bun:test";
import { resolveFastRender, resolveFastRenderSpeed } from "../src/fast-render.ts";
import { chromiumLaunchOptions } from "../src/browser-platform.ts";
import { DOM_RENDER_PROFILE, FAST_RENDER_PROFILE, fastRenderProfile } from "../src/render-profile.ts";

describe("FAST_RENDER configuration", () => {
  test("clock speed is configurable and each speed has a separate cache identity", () => {
    expect(resolveFastRenderSpeed(undefined, "")).toBe(4);
    expect(resolveFastRenderSpeed(undefined, "8")).toBe(8);
    expect(resolveFastRenderSpeed(2.5, "16")).toBe(2.5);
    for (const value of ["0", "-1", "Infinity", "NaN", "fast"]) {
      expect(() => resolveFastRenderSpeed(undefined, value)).toThrow();
    }
    expect(fastRenderProfile(4).hash).not.toBe(fastRenderProfile(8).hash);
  });
  test("defaults off and explicitly parses the environment switch", () => {
    for (const value of ["", "0", "false", "OFF", "no"]) expect(resolveFastRender(undefined, value)).toBe(false);
    for (const value of ["1", "true", "ON", " yes "]) expect(resolveFastRender(undefined, value)).toBe(true);
    expect(() => resolveFastRender(undefined, "typo")).toThrow();
    expect(() => resolveFastRender("false" as never)).toThrow();
  });
  test("explicit API and CLI choices override the environment", () => {
    expect(resolveFastRender(false, "1")).toBe(false);
    expect(resolveFastRender(true, "0")).toBe(true);
  });
  test("fast Chromium leaves the compositor and real-time clock running on every platform", () => {
    for (const platform of ["darwin", "linux", "win32"] as const) {
      const options = chromiumLaunchOptions(platform, "single-renderer", true);
      expect(options.headless).toBe(true);
      expect(options.args).not.toContain("--enable-begin-frame-control");
      expect(options.args).not.toContain("--deterministic-mode");
      expect(options.args).not.toContain("--run-all-compositor-stages-before-draw");
    }
    expect(FAST_RENDER_PROFILE.hash).not.toBe(DOM_RENDER_PROFILE.hash);
  });
});
