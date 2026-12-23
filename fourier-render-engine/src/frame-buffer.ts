import { fail } from "./errors.ts";

export const DEFAULT_FRAME_BUFFER_BYTES = 256 * 1024 * 1024;

/** Admission happens before sampling. A lease includes PNGs and the working
 * input/output frames of the sampler, and lasts until the pipe drains. */
export class FrameBufferBudget {
  readonly limit: number;
  used = 0;
  peak = 0;
  #waiters: Array<() => void> = [];
  readonly #evictors = new Set<(bytes: number) => void>();

  constructor(limit = DEFAULT_FRAME_BUFFER_BYTES) {
    if (limit === 0 || limit === Number.POSITIVE_INFINITY) {
      this.limit = Number.POSITIVE_INFINITY;
      return;
    }
    if (!Number.isSafeInteger(limit) || limit < 64 * 1024) {
      fail(
        "INVALID_RENDER_OPTION",
        "frameBufferBytes 必须是 0（不限）或至少 64 KiB 的整数",
      );
    }
    this.limit = limit;
  }

  async acquire(bytes: number, signal?: AbortSignal): Promise<() => void> {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > this.limit) {
      fail("FRAME_BUFFER_LIMIT", "单帧及其处理缓冲超过帧缓冲上限", {
        bytes,
        limit: this.limit,
      });
    }
    for (;;) {
      if (this.used + bytes > this.limit)
        for (const evict of this.#evictors) evict(bytes);
      if (this.used + bytes <= this.limit) break;
      if (signal?.aborted) fail("RENDER_CANCELLED", "等待帧缓冲时已取消");
      await new Promise<void>((resolve) => {
        const wake = () => {
          this.#waiters = this.#waiters.filter((waiter) => waiter !== wake);
          signal?.removeEventListener("abort", wake);
          resolve();
        };
        this.#waiters.push(wake);
        signal?.addEventListener("abort", wake, { once: true });
        if (signal?.aborted) wake();
      });
    }
    if (signal?.aborted) fail("RENDER_CANCELLED", "帧采样已取消");
    return this.#lease(bytes);
  }

  tryAcquire(bytes: number): (() => void) | undefined {
    if (
      bytes < 0 ||
      !Number.isSafeInteger(bytes) ||
      this.used + bytes > this.limit
    )
      return undefined;
    return this.#lease(bytes);
  }

  onPressure(evict: (bytes: number) => void): () => void {
    this.#evictors.add(evict);
    return () => {
      this.#evictors.delete(evict);
    };
  }

  #lease(bytes: number): () => void {
    this.used += bytes;
    this.peak = Math.max(this.peak, this.used);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.used -= bytes;
      for (const wake of [...this.#waiters]) wake();
    };
  }
}

/** PNG upper bound plus source, result and raster workspaces. Browser heaps
 * and FFmpeg decoder/encoder internals are not application frame buffers. */
export function frameWorkingBytes(width: number, height: number): number {
  return Math.ceil(width) * Math.ceil(height) * 16 + 64 * 1024;
}
