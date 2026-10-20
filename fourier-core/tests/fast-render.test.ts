import { describe, expect, test } from "bun:test";
import { captureParallelFrames, resolveFastRender, resolveFastRenderSpeed, resolveFastRenderParallel, type FastCaptureRequest } from "../src/fast-render.ts";
import { chromiumLaunchOptions } from "../src/browser-platform.ts";
import { DOM_RENDER_PROFILE, FAST_RENDER_PROFILE, fastRenderProfile } from "../src/render-profile.ts";

describe("FAST_RENDER configuration", () => {
  test("并发数默认 1，显式参数优先，并拒绝非正整数和溢出", () => {
    expect(resolveFastRenderParallel(undefined, "")).toBe(1);
    expect(resolveFastRenderParallel(undefined, " 4 ")).toBe(4);
    expect(resolveFastRenderParallel(1, "8")).toBe(1);
    for (const value of ["0", "-1", "1.5", "Infinity", "NaN", "bad", "9007199254740992"]) {
      expect(() => resolveFastRenderParallel(undefined, value)).toThrow();
    }
    expect(() => resolveFastRenderParallel("4" as never, "")).toThrow();
    expect(fastRenderProfile(4, 1).hash).toBe(FAST_RENDER_PROFILE.hash);
    expect(fastRenderProfile(4, 2).hash).not.toBe(fastRenderProfile(4, 4).hash);
  });
  test("页面少于分片时仍使用固定绝对帧边界，短序列不产生空分片", async () => {
    const capture = async (pages: number, frames: number, shards: number) => {
      const ranges: number[][] = [];
      const output: number[] = [];
      const instances = Array.from({ length: pages }, () => ({
        async captureFrames(request: FastCaptureRequest) {
          ranges.push([request.startFrame!, request.frameCount]);
          for (let i = 0; i < request.frameCount; i++) await request.onFrame(request.startFrame! + i, new Uint8Array());
          return { capturedFrames: request.frameCount, repeatedFrames: 0 };
        },
      }));
      const result = await captureParallelFrames(instances, shards, { startFrame: 7, frameCount: frames,
        onFrame: async (frame) => { output.push(frame); } });
      expect(result).toEqual({ capturedFrames: frames, repeatedFrames: 0 });
      expect(output.sort((a, b) => a - b)).toEqual(Array.from({ length: frames }, (_, i) => i + 7));
      return ranges;
    };
    expect(await capture(2, 11, 4)).toEqual([[7, 3], [10, 3], [13, 3], [16, 2]]);
    expect(await capture(1, 11, 4)).toEqual([[7, 3], [10, 3], [13, 3], [16, 2]]);
    expect(await capture(4, 2, 8)).toEqual([[7, 1], [8, 1]]);
  });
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
