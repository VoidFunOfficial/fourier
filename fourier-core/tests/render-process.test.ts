import { expect, test } from "bun:test";
import { spawnRenderProcess } from "../src/render-process.ts";

test("媒体进程并行排空 stdout/stderr，等待所有管道关闭", async () => {
  const process = await spawnRenderProcess([Bun.which("bun")!, "-e",
    'process.stdout.write("x".repeat(256 * 1024)); process.stderr.write("diagnostic");'],
  { stdout: "pipe", stderr: "pipe" });
  const [code, output, error] = await Promise.all([process.exited, new Response(process.stdout).text(), new Response(process.stderr).text()]);
  expect(code).toBe(0);
  expect(output).toHaveLength(256 * 1024);
  expect(error).toBe("diagnostic");
});

test("媒体进程启动失败保留原因，取消不会留下进程或迟到的信号监听", async () => {
  await expect(spawnRenderProcess(["/missing/fourier-render-encoder"], { stdout: "ignore", stderr: "pipe" }))
    .rejects.toMatchObject({ code: "ENOENT" });
  const controller = new AbortController();
  const process = await spawnRenderProcess([Bun.which("bun")!, "-e", 'setInterval(() => {}, 1000)'],
    { stdout: "ignore", stderr: "pipe", signal: controller.signal });
  controller.abort();
  const [code] = await Promise.all([process.exited, new Response(process.stderr).text()]);
  expect(code).not.toBe(0);
  process.kill(); // Already closed: never signal a reused PID.
  await expect(spawnRenderProcess(["unused"], { stdout: "ignore", stderr: "pipe", signal: controller.signal }))
    .rejects.toMatchObject({ code: "RENDER_CANCELLED" });
});

test("连续并发媒体进程包含空管道时也能完整结束", async () => {
  for (let batch = 0; batch < 3; batch++) {
    await Promise.all(Array.from({ length: 16 }, async (_, index) => {
      const output = index % 2 === 0 ? "" : String(index);
      const error = index % 3 === 0 ? "" : "ok";
      const process = await spawnRenderProcess([Bun.which("bun")!, "-e",
        `process.stdout.write(${JSON.stringify(output)}); process.stderr.write(${JSON.stringify(error)});`],
      { stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(5_000) });
      expect(await Promise.all([process.exited, new Response(process.stdout).text(), new Response(process.stderr).text()]))
        .toEqual([0, output, error]);
    }));
  }
});
