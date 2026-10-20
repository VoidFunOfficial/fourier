import { withFrameStream, type FrameWriter } from "@fourier-video/core/timeline";
import { dirname, join } from "node:path";
import { acquireEncoder } from "./render-concurrency.ts";
import { emitDiagnostic } from "./render-diagnostics.ts";
import type { RenderOptions } from "./types.ts";

export type VisualFrameWriter = FrameWriter;

interface FrameStreamOptions {
  directory: string;
  frameCount: number;
  parallelism: number;
  fpsSource: string;
  enabled: boolean;
  nodeId: string;
  ffmpegPath?: string;
  signal?: AbortSignal;
  onDiagnostic?: RenderOptions["onDiagnostic"];
}

export async function withVisualFrameStream<T>(
  options: FrameStreamOptions,
  render: (write: VisualFrameWriter) => Promise<T>,
): Promise<{ value: T; mediaPath?: string }> {
  if (!options.enabled) return { value: await render(async (frame, png) => {
    await Bun.write(join(options.directory, `${String(frame).padStart(8, "0")}.png`), png);
  }) };
  return withFrameStream({
    directory: options.directory,
    output: join(dirname(options.directory), "visual.mov"),
    frameCount: options.frameCount,
    parallelism: options.parallelism,
    fpsSource: options.fpsSource,
    ...(options.ffmpegPath === undefined ? {} : { ffmpegPath: options.ffmpegPath }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    acquireEncoder,
    onEncoder: (details) => emitDiagnostic(options, {
      phase: "preparing", scope: `visual-cache/${options.nodeId}/stream`, status: "start",
      message: "采样与无损编码并行运行", details,
    }),
    onComplete: (details) => emitDiagnostic(options, {
      phase: "preparing", scope: `visual-cache/${options.nodeId}/stream`, status: "complete",
      message: "流式视觉缓存已完成", details,
    }),
  }, render);
}
