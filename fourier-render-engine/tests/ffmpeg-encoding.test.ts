import { describe, expect, test } from "bun:test";
import {
  resolveFfmpegEncoding,
  resolveFfmpegThreads,
  resolveVideoEncoder,
} from "../src/ffmpeg-encoding.ts";

describe("FFmpeg encoder policy", () => {
  test("Apple Silicon auto selects hardware; other hosts and odd sizes retain software", () => {
    const options = { output: "out.mp4", videoEncoder: "auto" as const };
    expect(resolveFfmpegEncoding(options, 1920, 1080, true).encoder).toBe(
      "h264_videotoolbox",
    );
    expect(resolveFfmpegEncoding(options, 1920, 1080, false).encoder).toBe(
      "libx264",
    );
    expect(resolveFfmpegEncoding(options, 1919, 1080, true).pixelFormat).toBe(
      "yuv444p",
    );
    expect(() =>
      resolveFfmpegEncoding(
        { ...options, videoEncoder: "h264_videotoolbox" },
        1919,
        1080,
        true,
      ),
    ).toThrow("偶数");
  });

  test("explicit CRF, including lossless zero, and presets preserve x264 semantics", () => {
    for (const controls of [{ crf: 0 }, { crf: 24 }, { preset: "slow" }]) {
      const options = {
        output: "out.mp4",
        videoEncoder: "auto" as const,
        ...controls,
      };
      expect(resolveFfmpegEncoding(options, 1920, 1080, true).encoder).toBe(
        "libx264",
      );
      expect(() =>
        resolveFfmpegEncoding(
          { ...options, videoEncoder: "h264_videotoolbox" },
          1920,
          1080,
          true,
        ),
      ).toThrow("crf");
    }
  });

  test("hardware quality is an independent scale and is never silently used as CRF", () => {
    const options = {
      output: "out.mp4",
      videoEncoder: "h264_videotoolbox" as const,
      videoQuality: 82,
    };
    expect(resolveFfmpegEncoding(options, 1920, 1080, true).args).toContain(
      "82",
    );
    expect(() =>
      resolveFfmpegEncoding(
        { ...options, videoEncoder: "libx264" },
        1920,
        1080,
        true,
      ),
    ).toThrow("videoQuality");
    for (const videoQuality of [NaN, Infinity, 0, 101]) {
      expect(() =>
        resolveFfmpegEncoding({ ...options, videoQuality }, 1920, 1080, true),
      ).toThrow();
    }
  });

  test("explicit settings override the environment, and invalid configuration is rejected", () => {
    expect(resolveVideoEncoder(undefined, "")).toBe("auto");
    expect(resolveVideoEncoder("libx264", "h264_videotoolbox")).toBe("libx264");
    expect(resolveVideoEncoder(undefined, "h264_videotoolbox")).toBe(
      "h264_videotoolbox",
    );
    expect(() => resolveVideoEncoder(undefined, "invalid")).toThrow();
    expect(resolveFfmpegThreads(0, "8", true)).toBe(0);
    expect(resolveFfmpegThreads(undefined, "", true)).toBe(8);
    expect(resolveFfmpegThreads(undefined, "", false)).toBeUndefined();
    for (const value of ["-1", "0.5", "Infinity", "NaN", "257"]) {
      expect(() => resolveFfmpegThreads(undefined, value, true)).toThrow();
    }
  });
});
