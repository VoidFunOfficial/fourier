import { expect, test } from "bun:test";
import {
  DEFAULT_FRAME_BUFFER_BYTES,
  FrameBufferBudget,
} from "../src/frame-buffer.ts";

test("缓冲额度在采样前背压，释放后唤醒，峰值不超过上限", async () => {
  const budget = new FrameBufferBudget(256 * 1024);
  const first = await budget.acquire(192 * 1024);
  let sampled = false;
  const pending = budget.acquire(128 * 1024).then((release) => {
    sampled = true;
    return release;
  });
  await Promise.resolve();
  expect(sampled).toBe(false);
  first();
  const second = await pending;
  expect(sampled).toBe(true);
  expect(budget.peak).toBe(192 * 1024);
  second();
  second();
  expect(budget.used).toBe(0);
});

test("缓存可驱逐，排队取消不泄漏额度，单帧超限在采样前失败", async () => {
  const budget = new FrameBufferBudget(128 * 1024);
  const cached = budget.tryAcquire(64 * 1024)!;
  const remove = budget.onPressure(cached);
  const release = await budget.acquire(128 * 1024);
  expect(budget.used).toBe(128 * 1024);
  remove();
  const controller = new AbortController();
  const pending = budget.acquire(64 * 1024, controller.signal);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ code: "RENDER_CANCELLED" });
  expect(budget.used).toBe(128 * 1024);
  release();
  await expect(budget.acquire(128 * 1024 + 1)).rejects.toMatchObject({
    code: "FRAME_BUFFER_LIMIT",
  });
  expect(budget.used).toBe(0);
});

test("默认上限为 256 MiB，0 或 Infinity 参数不限制帧缓冲占用", async () => {
  const defaultBudget = new FrameBufferBudget();
  expect(defaultBudget.limit).toBe(DEFAULT_FRAME_BUFFER_BYTES);
  expect(defaultBudget.limit).toBe(256 * 1024 * 1024);
  for (const budget of [
    new FrameBufferBudget(0),
    new FrameBufferBudget(Number.POSITIVE_INFINITY),
  ]) {
    expect(budget.limit).toBe(Number.POSITIVE_INFINITY);
    const first = await budget.acquire(1024 * 1024 * 1024);
    const second = budget.tryAcquire(1024 * 1024 * 1024);
    expect(second).toBeDefined();
    expect(budget.used).toBe(2 * 1024 * 1024 * 1024);
    second?.();
    first();
    expect(budget.used).toBe(0);
  }
});
