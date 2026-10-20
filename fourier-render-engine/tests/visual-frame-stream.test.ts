import { spawnRenderProcess } from "@fourier-video/core/timeline";
import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Resvg } from "@resvg/resvg-js";
import { withVisualFrameStream } from "../src/visual-frame-stream.ts";

const integration = Bun.env.RUN_FFMPEG_TESTS === "1" ? test : test.skip;
const png = (frame: number) => new Resvg(`<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="4" height="8" fill="rgb(${frame * 20},0,0)"/></svg>`).render().asPng();

integration("流式无损编码接受跨分片乱序帧，保持像素、Alpha、帧序与有理帧率", async () => {
  const root = await mkdtemp(join(tmpdir(), "fourier-frame-stream-"));
  try {
    const result = await withVisualFrameStream({ directory: join(root, "frames"), frameCount: 11, parallelism: 3,
      fpsSource: "30000/1001", enabled: true, nodeId: "panel" }, async (write) => {
      await Promise.all([2, 6, 10, 0, 4, 8, 1, 5, 9, 3, 7].map((frame) => write(frame, png(frame))));
      return "sampled";
    });
    expect(result.value).toBe("sampled");
    expect(result.mediaPath).toBeDefined();
    const decoder = await spawnRenderProcess(["ffmpeg", "-v", "error", "-i", result.mediaPath!, "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"],
      { stdout: "pipe", stderr: "pipe" });
    const [code, bytes, stderr] = await Promise.all([decoder.exited, new Response(decoder.stdout).arrayBuffer(), new Response(decoder.stderr).text()]);
    expect(stderr).toBe(""); expect(code).toBe(0);
    const pixels = new Uint8Array(bytes);
    expect(pixels.length).toBe(11 * 8 * 8 * 4);
    for (let frame = 0; frame < 11; frame++) {
      expect(pixels[frame * 256]).toBe(frame * 20);
      expect(pixels[frame * 256 + 3]).toBe(255);
      expect(pixels[frame * 256 + 7 * 4 + 3]).toBe(0);
    }
    const probe = await spawnRenderProcess(["ffprobe", "-v", "error", "-show_entries", "stream=nb_frames,avg_frame_rate,duration", "-of", "json", result.mediaPath!],
      { stdout: "pipe", stderr: "pipe" });
    const [probeCode, json] = await Promise.all([probe.exited, new Response(probe.stdout).json(), new Response(probe.stderr).text()]);
    expect(probeCode).toBe(0);
    expect(json.streams[0]).toMatchObject({ nb_frames: "11", avg_frame_rate: "30000/1001" });
    expect(Number(json.streams[0].duration)).toBeCloseTo(11 * 1001 / 30000, 5);
    expect(await readdir(join(root, "frames"))).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 15_000);

integration("采样失败或取消会终止编码器并清理流式中间文件", async () => {
  const root = await mkdtemp(join(tmpdir(), "fourier-frame-stream-cancel-"));
  const controller = new AbortController();
  try {
    await expect(withVisualFrameStream({ directory: join(root, "frames"), frameCount: 60, parallelism: 3,
      fpsSource: "30", enabled: true, nodeId: "panel", signal: controller.signal }, async (write) => {
      await Promise.all([0, 20, 40].map((frame) => write(frame, png(0))));
      controller.abort();
      await write(1, png(1));
    })).rejects.toMatchObject({ code: "RENDER_CANCELLED" });
    expect(await readdir(join(root, "frames"))).toEqual([]);
    const failure = new Error("sample failed");
    await expect(withVisualFrameStream({ directory: join(root, "frames"), frameCount: 60, parallelism: 2,
      fpsSource: "30", enabled: true, nodeId: "panel" }, async (write) => {
      await write(0, png(0));
      throw failure;
    })).rejects.toBe(failure);
    expect(await readdir(join(root, "frames"))).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 15_000);
