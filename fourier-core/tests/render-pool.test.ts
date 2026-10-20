import { expect, test } from "bun:test";
import { RenderCapacity, runFrameShards, runRenderPool } from "../src/render-pool.ts";

test("并行节点原子申请可用页面，释放单个页面即可唤醒后续任务", async () => {
  const capacity = new RenderCapacity(4);
  const first = await capacity.acquire(3);
  const second = await capacity.acquire(4);
  expect(first.count).toBe(3);
  expect(second.count).toBe(1);
  let acquired = false;
  const waiting = capacity.acquire(4).then((lease) => { acquired = true; return lease; });
  await Promise.resolve();
  expect(acquired).toBe(false);
  first.release(1);
  const third = await waiting;
  expect(third.count).toBe(1);
  first.release(); second.release(); third.release(); third.release();
  expect((await capacity.acquire(8)).count).toBe(4);
});

test("页面额度等待可取消，关闭会唤醒等待者而不占用页面", async () => {
  const capacity = new RenderCapacity(1);
  const held = await capacity.acquire(1);
  const controller = new AbortController();
  const waiting = capacity.acquire(1, controller.signal);
  controller.abort();
  await expect(waiting).rejects.toMatchObject({ code: "RENDER_CANCELLED" });
  const closing = capacity.acquire(1);
  capacity.close();
  await expect(closing).rejects.toMatchObject({ code: "TIMELINE_INSTANCE_CLOSED" });
  held.release();
});

test("渲染池限制并发，每个任务只运行一次", async () => {
  let active = 0;
  let maximum = 0;
  const completed: number[] = [];
  await runRenderPool(17, 3, async (index) => {
    maximum = Math.max(maximum, ++active);
    await Promise.resolve();
    completed.push(index);
    active--;
  });
  expect(maximum).toBe(3);
  expect(completed.sort((a, b) => a - b)).toEqual(Array.from({ length: 17 }, (_, i) => i));
});

test("确定性采样同时推进独立编码分片，页面不足时仍覆盖全部帧", async () => {
  const frames: number[][] = [[], [], []];
  await runFrameShards(11, 3, 3, async (frame, worker) => {
    frames[worker]?.push(frame);
    await Promise.resolve();
  });
  expect(frames).toEqual([[0, 1, 2, 3], [4, 5, 6, 7], [8, 9, 10]]);
  const covered: number[] = [];
  await runFrameShards(11, 3, 1, async (frame) => { covered.push(frame); });
  expect(covered).toEqual(Array.from({ length: 11 }, (_, frame) => frame));
});

test("任务失败后取消同伴、停止取新任务并等待清理，保留原始错误", async () => {
  const original = new Error("encoder failed");
  const started: number[] = [];
  let cleaned = false;
  const failure = runRenderPool(8, 2, async (index, _worker, signal) => {
    started.push(index);
    if (index === 0) { await Promise.resolve(); throw original; }
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    await Promise.resolve();
    cleaned = true;
    throw new Error("peer cancelled");
  });
  await expect(failure).rejects.toBe(original);
  expect(started).toEqual([0, 1]);
  expect(cleaned).toBe(true);
});

test("取消信号传播到所有活动任务，已取消时不启动任务", async () => {
  const controller = new AbortController();
  let finished = 0;
  await expect(runRenderPool(8, 2, async (index, _worker, signal) => {
    if (index === 0) await Promise.resolve().then(() => controller.abort());
    else await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    expect(signal.aborted).toBe(true);
    finished++;
  }, controller.signal)).rejects.toMatchObject({ code: "RENDER_CANCELLED" });
  expect(finished).toBe(2);
  await expect(runRenderPool(1, 1, async () => { throw new Error("must not run"); }, controller.signal))
    .rejects.toMatchObject({ code: "RENDER_CANCELLED" });
});
