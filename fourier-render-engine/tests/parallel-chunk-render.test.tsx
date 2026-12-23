import { describe, expect, test } from "bun:test";
import {
  Canvas,
  defineProject,
  Image,
  Project,
  serializeProjectDefinition,
  Timeline,
} from "@fourier-video/sdk/project";
import {
  chunkFfmpegThreads,
  chunkTimescaleStep,
  maxParallelChunkWorkers,
  planParallelChunks,
} from "../src/parallel-chunk-render.ts";
import { compileProjectDeclaration } from "../src/project-compiler.ts";
import type { SceneNode } from "../src/types.ts";

function makeProject(
  width: number,
  height: number,
  totalFrames: number,
  fps = 30,
) {
  const project = compileProjectDeclaration(
    serializeProjectDefinition(
      defineProject(
        <Project id="chunk-test" version="1.0" audioSampleRate={48_000}>
          <Canvas
            width={width}
            height={height}
            fps={fps}
            background="#000"
            colorSpace="sRGB"
          />
          <Timeline>
            <Image
              id="bg"
              at="0f"
              duration={`${totalFrames}f`}
              src="bg.png"
              fit="stretch"
              x={width / 2}
              y={height / 2}
              width={width}
              height={height}
              layer={0}
            />
          </Timeline>
        </Project>,
      ),
    ),
    { projectDir: "/tmp/fourier-chunk-test", validateAssets: false },
  );
  return project;
}

describe("Parallel GOP-aligned chunk planner", () => {
  test("跳过小分辨率或短工程，以及非 mp4/mov、module 和环境变量禁用的输出", () => {
    const small = makeProject(64, 64, 300);
    expect(
      planParallelChunks(
        small,
        { output: "out.mp4", fastRenderParallel: 4 },
        "out.mp4",
        "final",
      ),
    ).toEqual([]);

    const short = makeProject(1920, 1080, 45);
    expect(
      planParallelChunks(
        short,
        { output: "out.mp4", fastRenderParallel: 4 },
        "out.mp4",
        "final",
      ),
    ).toEqual([]);

    const hd = makeProject(1920, 1080, 360);
    expect(
      planParallelChunks(hd, { output: "out.mp4" }, "out.mp4", "final", "")
        .length,
    ).toBeGreaterThanOrEqual(2);
    expect(
      planParallelChunks(hd, { output: "out.mp4" }, "out.mp4", "final", "1"),
    ).toEqual([]);
    expect(
      planParallelChunks(
        hd,
        { output: "out.mkv", fastRenderParallel: 4 },
        "out.mkv",
        "final",
      ),
    ).toEqual([]);
    expect(
      planParallelChunks(
        hd,
        { output: "out.mp4", fastRenderParallel: 4 },
        "out.mp4",
        "module",
      ),
    ).toEqual([]);
  });

  test("显式开启并行分片或 FOURIER_PARALLEL_CHUNKS 时按 GOP 整数倍切分长工程并无缝覆盖 [0, totalFrames)", () => {
    const project = makeProject(1920, 1080, 360, 30);
    const chunks = planParallelChunks(
      project,
      { output: "out.mp4", fastRenderParallel: 4 },
      "out.mp4",
      "final",
      "",
    );
    expect(chunks.length).toBe(4);
    expect(chunks[0]!.startFrame).toBe(0);
    expect(chunks.at(-1)!.endFrame).toBe(360);
    for (let i = 0; i < chunks.length; i++) {
      expect(chunks[i]!.startFrame % 30).toBe(0);
      if (i > 0) expect(chunks[i]!.startFrame).toBe(chunks[i - 1]!.endFrame);
      expect(chunks[i]!.endFrame).toBeGreaterThan(chunks[i]!.startFrame);
    }
    const envChunks = planParallelChunks(
      project,
      { output: "out.mp4" },
      "out.mp4",
      "final",
      "2",
    );
    expect(envChunks.length).toBe(2);
  });

  test("优先对齐附近的 Scene 边界并按分片数平分 FFmpeg 线程", () => {
    const project = makeProject(1920, 1080, 300, 30);
    project.sceneNodes = [
      { id: "s1", enabled: true, startFrame: 0, endFrame: 120 } as SceneNode,
      { id: "s2", enabled: true, startFrame: 120, endFrame: 300 } as SceneNode,
    ];
    const chunks = planParallelChunks(
      project,
      { output: "out.mp4", fastRenderParallel: 2 },
      "out.mp4",
      "final",
      "",
    );
    expect(chunks).toEqual([
      { startFrame: 0, endFrame: 120 },
      { startFrame: 120, endFrame: 300 },
    ]);
    expect(chunkFfmpegThreads(undefined, 4, true)).toBe(2);
    expect(chunkFfmpegThreads(0, 4, true)).toBe(0);
  });

  test("整数与分数帧率（24000/1001）均可精确整除 timescale 与 frame step", () => {
    const ntsc = chunkTimescaleStep("24000/1001");
    expect(ntsc.timescale).toBe(24_000_000n);
    expect(ntsc.step).toBe(1_001_000n);
    const fps30 = chunkTimescaleStep("30");
    expect(fps30.timescale).toBe(90_000n);
    expect(fps30.step).toBe(3_000n);
  });

  test("并行分片并发 worker 数受 4 路硬上限和可用内存预算约束", () => {
    const hd = makeProject(1920, 1080, 480, 30);
    const eightChunks = planParallelChunks(
      hd,
      { output: "out.mp4", fastRenderParallel: 8 },
      "out.mp4",
      "final",
      "",
    );
    expect(eightChunks.length).toBe(8);
    const gib = 1024 * 1024 * 1024;
    expect(
      maxParallelChunkWorkers(hd, eightChunks, 8, 64 * gib),
    ).toBeLessThanOrEqual(4);
    expect(maxParallelChunkWorkers(hd, eightChunks, 8, 1 * gib)).toBe(1);

    const uhd = makeProject(3840, 2160, 480, 30);
    const uhdChunks = planParallelChunks(
      uhd,
      { output: "out.mp4", fastRenderParallel: 8 },
      "out.mp4",
      "final",
      "",
    );
    expect(maxParallelChunkWorkers(uhd, uhdChunks, 8, 4 * gib)).toBe(1);
    expect(
      maxParallelChunkWorkers(uhd, uhdChunks, 8, 8 * gib),
    ).toBeLessThanOrEqual(2);
  });
});
