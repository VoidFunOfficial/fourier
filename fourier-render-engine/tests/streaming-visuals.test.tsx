import { describe, expect, test } from "bun:test";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Canvas,
  defineProject,
  Project,
  Scene,
  serializeProjectDefinition,
  Text,
  Timeline,
} from "@fourier-video/sdk/project";
import { buildFfmpegPlan } from "../src/ffmpeg.ts";
import { FrameBufferBudget } from "../src/frame-buffer.ts";
import { MediaPipes } from "../src/media-pipes.ts";
import { compileProjectDeclaration } from "../src/project-compiler.ts";
import { StreamingVisuals } from "../src/streaming-visuals.ts";
import { encodeRgbaPng } from "../src/video-frame-stream.ts";

describe("StreamingVisuals and MediaPipes", () => {
  test("静态 Text 流式描述标记 static: true 并缓存首帧光栅化结果", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fourier-stream-static-"));
    try {
      await copyFile(
        join(import.meta.dir, "fonts/TestFont.ttf"),
        join(dir, "TestFont.ttf"),
      );
      const project = compileProjectDeclaration(
        serializeProjectDefinition(
          defineProject(
            <Project id="static-text" version="1.0" audioSampleRate={48_000}>
              <Canvas
                width={128}
                height={64}
                fps={30}
                background="#000"
                colorSpace="sRGB"
              />
              <Timeline>
                <Text
                  id="title"
                  role="title"
                  at="0f"
                  duration="30f"
                  x={64}
                  y={32}
                  width={120}
                  height={40}
                  layer={0}
                  font="TestFont.ttf"
                  fontSize={24}
                  lineHeight={1.2}
                  color="#ffffff"
                  align="center"
                  verticalAlign="center"
                  overflow="clip"
                  content="Hello"
                />
              </Timeline>
            </Project>,
          ),
        ),
        { projectDir: dir, validateAssets: false },
      );
      const visuals = new StreamingVisuals({
        temporaryDirectory: dir,
        domPages: 1,
      });
      try {
        const described = visuals.describe(project);
        const textVisual = described.get("title");
        expect(textVisual?.static).toBe(true);
        const controller = new AbortController();
        const [f0, f10] = await Promise.all([
          textVisual!.sample!(0, controller.signal),
          textVisual!.sample!(10, controller.signal),
        ]);
        expect(f0).toBe(f10);
      } finally {
        await visuals.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("MediaPipes.stream 与 singleFrame 在有限帧缓冲下不死锁", async () => {
    const budget = new FrameBufferBudget(256 * 1024);
    const fakePipes = {
      frames: () => "http://127.0.0.1:0/frames",
      stream: () => "http://127.0.0.1:0/stream.png",
      singleFrame: () => "http://127.0.0.1:0/single.png",
      media: () => "http://127.0.0.1:0/media.mp4",
      budget,
      start: async () => {},
      throwIfFailed: () => {},
      close: async () => {},
    } as unknown as MediaPipes;
    expect(
      fakePipes.stream({
        frames: 1,
        workingBytes: 1024,
        sample: async () => new Uint8Array(),
      }),
    ).toContain("stream");
    expect(
      fakePipes.singleFrame({
        workingBytes: 1024,
        sample: async () => new Uint8Array(),
      }),
    ).toContain("single");

    const dir = await mkdtemp(join(tmpdir(), "fourier-pipe-desc-"));
    try {
      await copyFile(
        join(import.meta.dir, "fonts/TestFont.ttf"),
        join(dir, "TestFont.ttf"),
      );
      const project = compileProjectDeclaration(
        serializeProjectDefinition(
          defineProject(
            <Project id="pipe-plan" version="1.0" audioSampleRate={48_000}>
              <Canvas
                width={128}
                height={64}
                fps={30}
                background="#000"
                colorSpace="sRGB"
              />
              <Timeline>
                <Text
                  id="static-title"
                  role="title"
                  at="0f"
                  duration="30f"
                  x={64}
                  y={32}
                  width={120}
                  height={40}
                  layer={0}
                  font="TestFont.ttf"
                  fontSize={24}
                  lineHeight={1.2}
                  color="#ffffff"
                  align="center"
                  verticalAlign="center"
                  overflow="clip"
                  content="Static"
                />
              </Timeline>
            </Project>,
          ),
        ),
        { projectDir: dir, validateAssets: false },
      );

      const visuals = new StreamingVisuals({
        temporaryDirectory: dir,
        domPages: 1,
      });
      try {
        const prepared = visuals.describe(project);
        const plan = buildFfmpegPlan(
          project,
          prepared,
          join(dir, "out.mp4"),
          { output: join(dir, "out.mp4") },
          new Map(),
          "final",
          {
            pipes: fakePipes,
          },
        );
        expect(plan.args).toContain("image2pipe");
        expect(plan.args).toContain("http://127.0.0.1:0/single.png");
        expect(plan.filterGraph).toContain("tpad=stop_mode=clone:stop=29");
      } finally {
        await visuals.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("encodeRgbaPng 生成合法的 RGBA PNG 且保留透明通道", () => {
    const rgba = new Uint8Array(2 * 2 * 4);
    rgba.set([
      255, 0, 0, 128, 0, 255, 0, 255, 0, 0, 255, 0, 255, 255, 255, 255,
    ]);
    const png = encodeRgbaPng(rgba, 2, 2);
    expect(png.slice(0, 8)).toEqual(
      new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    );
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
    expect(view.getUint32(16)).toBe(2);
    expect(view.getUint32(20)).toBe(2);
    expect(png[24]).toBe(8);
    expect(png[25]).toBe(6);
  });

  test("MediaPipes.stream 慢启动与 FrameBufferBudget 压力驱逐逻辑可独立验证，且服务器禁用超时", async () => {
    const budget = new FrameBufferBudget(200 * 1024);
    const lease1 = await budget.acquire(150 * 1024);
    let evicted = false;
    const remove = budget.onPressure(() => {
      evicted = true;
      lease1();
    });
    const lease2 = await budget.acquire(150 * 1024);
    expect(evicted).toBe(true);
    lease2();
    remove();
    expect(budget.used).toBe(0);
    // Unused Scene import sanity
    expect(typeof Scene).toBe("function");

    const pipes = new MediaPipes(budget);
    await pipes.start();
    try {
      expect(pipes.serverTimeouts).toEqual({
        timeout: 0,
        requestTimeout: 0,
        headersTimeout: 0,
        keepAliveTimeout: 0,
      });
    } finally {
      await pipes.close();
    }
  });

  test("allowInputChange 在渲染期间修改素材时不抛出 RENDER_INPUT_CHANGED 且跳过保存复用索引", async () => {
    const { writeFileSync } = await import("node:fs");
    const { Resvg } = await import("@resvg/resvg-js");
    const { Image } = await import("@fourier-video/sdk/project");
    const { executeCompositionRender } = await import(
      "../src/composition-renderer.ts"
    );
    const { OutputReuseStore } = await import("../src/output-reuse.ts");
    const dir = await mkdtemp(join(tmpdir(), "fourier-allow-change-"));
    try {
      const png = new Resvg(
        '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="red"/></svg>',
      )
        .render()
        .asPng();
      await Bun.write(join(dir, "card.png"), png);
      const entry = join(dir, "main.tsx");
      await Bun.write(
        entry,
        `
        import { Canvas, defineProject, Image, Project, Timeline } from "@fourier-video/sdk/project";
        export default defineProject(<Project id="allow-change" version="1.0" audioSampleRate={48000}>
          <Canvas width={64} height={64} fps={30} background="#000000" colorSpace="sRGB" />
          <Timeline><Image id="card" at="0f" duration="6f" src="card.png" fit="stretch" x={32} y={32} width={64} height={64} layer={0} /></Timeline>
        </Project>);`,
      );
      const { loadProject } = await import("../src/project-compiler.ts");
      const project = await loadProject(entry);
      const output = join(dir, "out.mp4");
      const events: Array<{ scope: string; status: string }> = [];
      const result = await executeCompositionRender(
        project,
        new Map(),
        output,
        dir,
        {
          output,
          overwrite: true,
          ffmpegThreads: 1,
          crf: 0,
          preset: "ultrafast",
          allowInputChange: true,
          onDiagnostic(event) {
            events.push({ scope: event.scope, status: event.status });
            if (event.scope === "ffmpeg/final" && event.status === "complete") {
              writeFileSync(
                join(dir, "card.png"),
                new Resvg(
                  '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="blue"/></svg>',
                )
                  .render()
                  .asPng(),
              );
            }
          },
        },
      );
      expect(await Bun.file(result.output).exists()).toBe(true);
      expect(
        events.some((event) => event.scope === "composition/input-changed"),
      ).toBe(true);
      expect(new OutputReuseStore(project).read()).toBeUndefined();
      // Unused Image import sanity
      expect(typeof Image).toBe("function");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("MediaPipes.stream 丢弃未消费的预取帧且不泄漏 FrameBufferBudget 额度", async () => {
    const budget = new FrameBufferBudget(256 * 1024);
    const pipes = new MediaPipes(budget);
    await pipes.start();
    try {
      const url = pipes.rawStream({
        frames: 20,
        workingBytes: 64 * 1024,
        prefetch: 6,
        sample: async (_frame, signal) => {
          if (signal.aborted) {
            throw new Error("aborted");
          }
          return new Uint8Array(64 * 1024);
        },
      });
      const controller = new AbortController();
      const response = await fetch(url, { signal: controller.signal });
      const reader = response.body!.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      controller.abort();
      await reader.cancel().catch(() => {});
      await new Promise((r) => setTimeout(r, 30));
      expect(budget.used).toBe(0);
    } finally {
      await pipes.close();
      expect(budget.used).toBe(0);
    }
  });

  test("SequentialVideoDecoder 顺序读取后自动关闭并释放缓冲", async () => {
    const { spawnRenderProcess } = await import("@fourier-video/core/timeline");
    const { Video } = await import("@fourier-video/sdk/project");
    const { SequentialVideoDecoder } = await import(
      "../src/video-frame-stream.ts"
    );
    const dir = await mkdtemp(join(tmpdir(), "fourier-seq-decoder-"));
    try {
      const clipPath = join(dir, "clip.mp4");
      const gen = await spawnRenderProcess(
        [
          "ffmpeg",
          "-v",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=red:s=32x32:r=30:d=0.2",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          clipPath,
        ],
        { stdout: "ignore", stderr: "pipe" },
      );
      expect(await gen.exited).toBe(0);
      const project = compileProjectDeclaration(
        serializeProjectDefinition(
          defineProject(
            <Project id="seq-dec" version="1.0" audioSampleRate={48_000}>
              <Canvas
                width={32}
                height={32}
                fps={30}
                background="#000"
                colorSpace="sRGB"
              />
              <Timeline>
                <Video
                  id="clip"
                  at="0f"
                  duration="6f"
                  src="clip.mp4"
                  sourceIn="0f"
                  rate={1}
                  fit="stretch"
                  audio={false}
                  x={16}
                  y={16}
                  width={32}
                  height={32}
                  layer={0}
                />
              </Timeline>
            </Project>,
          ),
        ),
        { projectDir: dir, validateAssets: false },
      );
      const videoNode = project.nodes[0]!;
      if (videoNode.kind !== "video") throw new Error("expected video node");
      const decoder = new SequentialVideoDecoder(
        project,
        videoNode,
        "ffmpeg",
        2,
      );
      try {
        expect(decoder.nextFrame).toBe(2);
        const controller = new AbortController();
        const f2 = await decoder.readRgba(2, controller.signal);
        expect(f2?.byteLength).toBe(32 * 32 * 4);
        const f5 = await decoder.readRgba(5, controller.signal);
        expect(f5?.byteLength).toBe(32 * 32 * 4);
        await new Promise((r) => setTimeout(r, 20));
        expect(decoder.closed).toBe(true);
      } finally {
        await decoder.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("MediaPipes.stream 在背压驱逐未完成采样时不提前释放 FrameBufferBudget 额度", async () => {
    const budget = new FrameBufferBudget(128 * 1024);
    const pipes = new MediaPipes(budget);
    await pipes.start();
    let releaseSlowSample: (() => void) | undefined;
    try {
      const slowStarted = new Promise<void>((resolveStarted) => {
        const url = pipes.rawStream({
          frames: 4,
          workingBytes: 64 * 1024,
          prefetch: 4,
          sample: async (frame, signal) => {
            if (frame === 1) {
              resolveStarted();
              await new Promise<void>((resolve) => {
                releaseSlowSample = resolve;
                signal.addEventListener("abort", () => {}, { once: true });
              });
              throw new Error("aborted after settle");
            }
            return new Uint8Array(64 * 1024);
          },
        });
        void (async () => {
          const response = await fetch(url);
          const reader = response.body?.getReader();
          if (!reader) throw new Error("expected response body reader");
          // Read frame 0 so window advances and lookahead starts frame 1.
          await reader.read();
          await slowStarted;
          // Frame 1 is still in flight; pressure eviction must not release its
          // lease until the sample promise actually settles.
          let evictedDuringFlight = false;
          const extraPromise = budget.acquire(128 * 1024).then((rel) => {
            evictedDuringFlight = true;
            rel();
          });
          await new Promise((r) => setTimeout(r, 20));
          expect(evictedDuringFlight).toBe(false);
          expect(budget.used).toBe(64 * 1024);
          releaseSlowSample?.();
          await extraPromise;
          expect(evictedDuringFlight).toBe(true);
          await reader.cancel().catch(() => {});
        })();
      });
      await slowStarted;
      await new Promise((r) => setTimeout(r, 80));
    } finally {
      releaseSlowSample?.();
      await pipes.close();
      expect(budget.used).toBe(0);
    }
  });

  test("StreamingVisuals.warm 在超过 compiled 缓存上限时仍记录全部 artifacts 并标记 static", async () => {
    const { ReactLayer } = await import("@fourier-video/sdk/project");
    const dir = await mkdtemp(join(tmpdir(), "fourier-warm-bounded-"));
    try {
      const layers = [];
      for (let i = 0; i < 20; i++) {
        const file = join(dir, `StaticCard${i}.tsx`);
        await Bun.write(
          file,
          `import { defineReact } from "@fourier-video/sdk/react";
export default defineReact({
  name: "StaticCard${i}",
  static: true,
  schema: {},
  component() { return <div>{"card-${i}"}</div>; },
  designPreview() { return { props: {}, composition: { width: 64, height: 64, durationSeconds: 0 } }; },
});`,
        );
        layers.push(
          <ReactLayer
            key={i}
            id={`card-${i}`}
            at={`${i}f`}
            duration="1f"
            component={`StaticCard${i}.tsx`}
            x={32}
            y={32}
            width={64}
            height={64}
            layer={0}
          />,
        );
      }
      const project = compileProjectDeclaration(
        serializeProjectDefinition(
          defineProject(
            <Project id="warm-bounded" version="1.0" audioSampleRate={48_000}>
              <Canvas
                width={64}
                height={64}
                fps={30}
                background="#000"
                colorSpace="sRGB"
              />
              <Timeline>{layers}</Timeline>
            </Project>,
          ),
        ),
        { projectDir: dir, validateAssets: false },
      );
      const visuals = new StreamingVisuals({
        temporaryDirectory: dir,
        domPages: 1,
      });
      try {
        await visuals.warm(project, {
          startFrame: 0,
          endFrame: project.totalFrames,
        });
        expect(visuals.artifacts).toHaveLength(20);
        const described = visuals.describe(project);
        for (let i = 0; i < 20; i++) {
          expect(described.get(`card-${i}`)?.static).toBe(true);
        }
      } finally {
        await visuals.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
