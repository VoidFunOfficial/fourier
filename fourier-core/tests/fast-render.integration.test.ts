import { describe, expect, test } from "bun:test";
import { artifactHost, componentFixture } from "./test-host.ts";
import { SampleClock } from "../src/time.ts";
import { Resvg } from "@resvg/resvg-js";
import { captureParallelFrames } from "../src/fast-render.ts";

const describeDom = Bun.env.RUN_DOM_TESTS === "1" && Bun.env.RUN_FFMPEG_TESTS === "1" ? describe : describe.skip;
const clock = new SampleClock(60);
async function pixels(png: Uint8Array): Promise<Uint8Array> {
  const process = Bun.spawn(["ffmpeg", "-v", "error", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"],
    { stdin: new Blob([new Uint8Array(png)]), stdout: "pipe", stderr: "pipe" });
  const [exit, bytes, stderr] = await Promise.all([process.exited, new Response(process.stdout).arrayBuffer(), new Response(process.stderr).text()]);
  if (exit !== 0) throw new Error(stderr);
  return new Uint8Array(bytes);
}
const compile = () => artifactHost.compileVisualArtifact({
  entryPath: componentFixture("DomTimelinePanel.tsx"),
  composition: { width: 64, height: 64, fps: 60, durationInFrames: 120 },
});

describeDom("FAST_RENDER continuous capture", () => {
  test("并行捕获覆盖全部帧，分片首尾保持绝对时间和透明度", async () => {
    const artifact = await compile();
    const runtime = artifactHost.createTimelineRuntime({ fastRender: true, fastRenderParallel: 3 });
    const instances = [];
    try {
      for (let i = 0; i < Math.min(3, runtime.maximumDomPages); i++) instances.push(await runtime.open(artifact));
      const frames = new Map<number, Uint8Array>();
      const stats = await captureParallelFrames(instances, 3, { frameCount: 120,
        onFrame: async (frame, png) => {
          expect(frames.has(frame)).toBe(false);
          frames.set(frame, png);
        } });
      expect(frames.size).toBe(120);
      expect(stats.capturedFrames + stats.repeatedFrames).toBe(120);
      for (const frame of [0, 39, 40, 79, 80, 119]) {
        const exact = await instances[0]!.sample({ time: clock.frameStart(frame) });
        const actual = await pixels(frames.get(frame)!);
        expect(actual).toEqual(await pixels(exact.png));
        expect(actual[3]).toBe(0);
      }
    } finally {
      await Promise.allSettled(instances.map((instance) => instance.close()));
      await runtime.close();
    }
  }, 30_000);
  test("keeps ordered CFR frames, changing pixels, transparent corners and exact endpoints", async () => {
    const artifact = await compile();
    const runtime = artifactHost.createTimelineRuntime({ fastRender: true, maximumDomPages: 1 });
    try {
      const instance = await runtime.open(artifact);
      expect(instance.captureFrames).toBeDefined();
      const frames: Uint8Array[] = [];
      const statistics = await instance.captureFrames!({ frameCount: 120, onFrame: async (frame, png) => {
        expect(frame).toBe(frames.length);
        frames.push(png);
      } });
      expect(frames).toHaveLength(120);
      expect(statistics.capturedFrames).toBeGreaterThan(3);
      expect(statistics.capturedFrames + statistics.repeatedFrames).toBe(120);
      const [first, middle, last] = await Promise.all([frames[0]!, frames[60]!, frames[119]!].map(pixels));
      expect(first).not.toEqual(middle);
      expect(middle).not.toEqual(last);
      expect(last![3]).toBe(0); // Rounded rectangle corner remains transparent.
      const exact = await instance.sample({ time: clock.frameStart(119) });
      expect(last).toEqual(await pixels(exact.png));
      await instance.close();
    } finally { await runtime.close(); }
  }, 30_000);

  test("cancellation stops capture and a new instance can render afterwards", async () => {
    const artifact = await compile();
    const runtime = artifactHost.createTimelineRuntime({ fastRender: true, maximumDomPages: 1 });
    try {
      const instance = await runtime.open(artifact);
      const controller = new AbortController();
      await expect(instance.captureFrames!({ frameCount: 120, signal: controller.signal, onFrame: async (frame) => {
        if (frame >= 3) controller.abort();
      } })).rejects.toMatchObject({ code: "RENDER_CANCELLED" });
      await instance.close();
      const next = await runtime.open(artifact);
      expect((await next.sample({ time: clock.frameStart(30) })).png.byteLength).toBeGreaterThan(0);
      await next.close();
    } finally { await runtime.close(); }
  }, 30_000);

  test("dynamic subjects use the fast snapshot path and preserve frame-specific input", async () => {
    const artifact = await artifactHost.compileVisualArtifact({
      entryPath: componentFixture("DomMotion.tsx"),
      composition: { width: 64, height: 64, fps: 60, durationInFrames: 120 },
      motion: { startFrame: 0, durationInFrames: 120, fill: "both" },
    });
    const runtime = artifactHost.createTimelineRuntime({ fastRender: true });
    try {
      const instance = await runtime.open(artifact, {
        dynamicSubjectProvider: async (time) => {
          const color = clock.frameAt(time) < 60 ? "red" : "blue";
          const png = new Resvg(`<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="${color}"/></svg>`).render().asPng();
          return { png, digest: color, dataUrl: `data:image/png;base64,${Buffer.from(png).toString("base64")}` };
        },
      });
      expect(instance.captureFrames).toBeUndefined();
      const before = await pixels((await instance.sample({ time: clock.frameStart(30) })).png);
      const after = await pixels((await instance.sample({ time: clock.frameStart(90) })).png);
      const sum = (data: Uint8Array, channel: number) => data.reduce((total, value, index) => total + (index % 4 === channel ? value : 0), 0);
      expect(sum(before, 0)).toBeGreaterThan(sum(before, 2));
      expect(sum(after, 2)).toBeGreaterThan(sum(after, 0));
      await instance.close();
    } finally { await runtime.close(); }
  }, 30_000);
});
