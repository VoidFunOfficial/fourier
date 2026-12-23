import { spawnRenderProcess } from "@fourier-video/core/timeline";
import { fail } from "./errors.ts";
import type { RenderOptions, VideoEncoder } from "./types.ts";

export interface FfmpegEncoding {
  encoder: Exclude<VideoEncoder, "auto">;
  pixelFormat: "yuv420p" | "yuv444p" | "nv12";
  args: string[];
}

export function resolveVideoEncoder(
  requested?: VideoEncoder,
  environment = process.env.FOURIER_VIDEO_ENCODER,
): VideoEncoder {
  const value = requested ?? (environment?.trim() || "auto");
  if (value === "auto" || value === "libx264" || value === "h264_videotoolbox")
    return value;
  fail(
    "INVALID_RENDER_OPTION",
    "videoEncoder / FOURIER_VIDEO_ENCODER 必须是 auto、libx264 或 h264_videotoolbox",
  );
}

export function resolveFfmpegThreads(
  requested?: number,
  environment = process.env.FOURIER_FFMPEG_THREADS,
  appleSilicon = process.platform === "darwin" && process.arch === "arm64",
): number | undefined {
  const value =
    requested ??
    (environment?.trim() ? Number(environment) : appleSilicon ? 8 : undefined);
  if (
    value !== undefined &&
    (!Number.isInteger(value) || value < 0 || value > 256)
  ) {
    fail(
      "INVALID_RENDER_OPTION",
      "ffmpegThreads / FOURIER_FFMPEG_THREADS 必须是 0—256 的整数",
    );
  }
  return value;
}

export function resolveFfmpegEncoding(
  options: RenderOptions,
  width: number,
  height: number,
  appleSilicon = process.platform === "darwin" && process.arch === "arm64",
): FfmpegEncoding {
  const requested = resolveVideoEncoder(options.videoEncoder);
  const even = width % 2 === 0 && height % 2 === 0;
  // Explicit x264 controls retain their original meaning, including lossless CRF 0.
  const softwareControls =
    options.crf !== undefined || options.preset !== undefined;
  const encoder =
    requested === "auto"
      ? appleSilicon && even && !softwareControls
        ? "h264_videotoolbox"
        : "libx264"
      : requested;
  if (
    options.videoQuality !== undefined &&
    (!Number.isFinite(options.videoQuality) ||
      options.videoQuality < 1 ||
      options.videoQuality > 100)
  ) {
    fail("INVALID_RENDER_OPTION", "videoQuality 必须在 1—100 之间");
  }
  if (encoder === "h264_videotoolbox") {
    if (!even)
      fail(
        "INVALID_RENDER_OPTION",
        "VideoToolbox 要求偶数宽高；请使用 libx264 保留奇数尺寸",
      );
    if (softwareControls)
      fail(
        "INVALID_RENDER_OPTION",
        "VideoToolbox 使用 videoQuality；crf 和 preset 仅用于 libx264",
      );
    return {
      encoder,
      pixelFormat: "nv12",
      args: [
        "-c:v",
        encoder,
        "-q:v",
        String(options.videoQuality ?? 75),
        "-allow_sw",
        "0",
        "-prio_speed",
        "1",
      ],
    };
  }
  if (options.videoQuality !== undefined) {
    fail(
      "INVALID_RENDER_OPTION",
      "videoQuality 仅用于 h264_videotoolbox；libx264 请使用 crf",
    );
  }
  return {
    encoder,
    pixelFormat: even ? "yuv420p" : "yuv444p",
    args: [
      "-c:v",
      encoder,
      "-preset",
      options.preset ??
        (options.fastRender || options.renderMethod === "preview"
          ? "ultrafast"
          : "veryfast"),
      "-crf",
      String(options.crf ?? 18),
    ],
  };
}

// A registered encoder is not proof that macOS will grant a hardware session.
// Cache successful probes only: a busy service or sandbox can be transient.
const hardwareProbes = new Map<
  string,
  Promise<{ available: boolean; reason?: string }>
>();

export async function probeVideoToolbox(
  ffmpegPath: string,
): Promise<{ available: boolean; reason?: string }> {
  const existing = hardwareProbes.get(ffmpegPath);
  if (existing !== undefined) return existing;
  const pending = (async () => {
    try {
      const child = await spawnRenderProcess(
        [
          ffmpegPath,
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "color=black:s=64x64:r=1",
          "-frames:v",
          "1",
          "-c:v",
          "h264_videotoolbox",
          "-q:v",
          "75",
          "-allow_sw",
          "0",
          "-prio_speed",
          "1",
          "-f",
          "null",
          "-",
        ],
        { stdout: "ignore", stderr: "pipe", signal: AbortSignal.timeout(5000) },
      );
      const [exit, stderr] = await Promise.all([
        child.exited,
        new Response(child.stderr).text(),
      ]);
      return exit === 0
        ? { available: true }
        : { available: false, reason: stderr.trim().slice(-2000) };
    } catch (error) {
      return {
        available: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  })();
  hardwareProbes.set(ffmpegPath, pending);
  const result = await pending;
  if (!result.available) hardwareProbes.delete(ffmpegPath);
  return result;
}

export function invalidateVideoToolboxProbe(ffmpegPath: string): void {
  hardwareProbes.delete(ffmpegPath);
}
