import { expect, test } from "bun:test";
import { runRenderPool } from "@fourier-video/core/timeline";
import { withEncoder, withRenderConcurrency } from "../src/render-concurrency.ts";
import type { RenderDiagnostic } from "../src/types.ts";

test("嵌套模块共享全局编码额度，空闲额度立即分配给下一任务", async () => {
  let active = 0, peak = 0, completed = 0;
  const diagnostics: RenderDiagnostic[] = [];
  await withRenderConcurrency(3, () => withRenderConcurrency(20, () => runRenderPool(20, 20,
    () => withEncoder(undefined, async () => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--; completed++;
    }))), { onDiagnostic: (event) => diagnostics.push(event) });
  expect(peak).toBe(3);
  expect(completed).toBe(20);
  expect(diagnostics.at(-1)?.details).toEqual({ workers: 3, peakEncoders: 3, activeEncoders: 0 });
});

test("编码失败取消排队任务，退出后额度全部归还", async () => {
  const original = new Error("encoder failed");
  let started = 0;
  const diagnostics: RenderDiagnostic[] = [];
  await expect(withRenderConcurrency(2, () => runRenderPool(12, 12, (index, _worker, signal) =>
    withEncoder(signal, async () => {
      started++;
      if (index === 0) { await Promise.resolve(); throw original; }
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    })), { onDiagnostic: (event) => diagnostics.push(event) })).rejects.toBe(original);
  expect(started).toBeLessThan(12);
  expect(diagnostics.at(-1)?.details?.activeEncoders).toBe(0);
});
