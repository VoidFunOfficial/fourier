import { spawn } from "node:child_process";
import type { Writable } from "node:stream";
import { fail } from "./errors.ts";

/** Small per-frame media operations. Inputs use anonymous pipes; the bounded
 * caller owns their admission lease. No seekable temporary image is needed. */
export async function runFrameCommand(
  args: readonly string[],
  inputs: readonly Uint8Array[],
  maximumBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (signal?.aborted) fail("RENDER_CANCELLED", "帧处理已取消");
  const child = spawn(args[0]!, args.slice(1), {
    stdio: ["ignore", "pipe", "pipe", ...inputs.map(() => "pipe" as const)],
    windowsHide: true,
  });
  const chunks: Buffer[] = [];
  let size = 0;
  let stderr = "";
  let error: unknown;
  const kill = () => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
  };
  const exited = new Promise<number>((resolve) =>
    child.once("close", (code) => resolve(code ?? 128)),
  );
  child.once("error", (cause) => {
    error = cause;
  });
  child.stdout!.on("data", (chunk: Buffer) => {
    size += chunk.byteLength;
    if (size > maximumBytes) {
      error = new Error("帧处理结果超过缓冲上限");
      kill();
    } else chunks.push(chunk);
  });
  child.stderr!.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-12_000);
  });
  for (let i = 0; i < inputs.length; i++) {
    const pipe = child.stdio[i + 3] as Writable;
    pipe.on("error", (cause: NodeJS.ErrnoException) => {
      if (cause.code !== "EPIPE") {
        error = cause;
        kill();
      }
    });
    pipe.end(inputs[i]);
  }
  signal?.addEventListener("abort", kill, { once: true });
  if (signal?.aborted) kill();
  try {
    const code = await exited;
    if (signal?.aborted) fail("RENDER_CANCELLED", "帧处理已取消");
    if (error || code !== 0 || !size)
      fail("VISUAL_RENDER_FAILED", "内存帧处理失败", {
        stderr,
        reason: String(error ?? code),
      });
    return Buffer.concat(chunks, size);
  } finally {
    signal?.removeEventListener("abort", kill);
    kill();
    await exited;
  }
}
