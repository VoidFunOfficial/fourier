import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnRenderProcess } from "../src/render-process.ts";
import { artifactHost, componentFixture } from "./test-host.ts";

const { renderVisualArtifactVideo } = artifactHost;

const directories: string[] = [];
const run = Bun.env.RUN_DOM_TESTS === "1" && Bun.env.RUN_FFMPEG_TESTS === "1";
const describeIntegration = run ? describe : describe.skip;

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describeIntegration("Core artifact MP4", () => {
  test.each([
    { fastRender: false },
    { fastRender: true },
    { renderMethod: "preview" },
  ] as const)(
    "%o 编码相同帧数和时长的 H.264 MP4",
    async (mode) => {
      const directory = await mkdtemp(
        join(tmpdir(), "fourier-artifact-video-test-"),
      );
      directories.push(directory);
      const output = join(directory, "preview.mp4");

      let samples = 0;
      const result = await renderVisualArtifactVideo(
        {
          entryPath: componentFixture("DomTimelinePanel.tsx"),
        },
        {
          output,
          crf: 30,
          preset: "ultrafast",
          domPages: 3,
          ...mode,
          fastRenderSpeed: 8,
          fastRenderParallel: 3,
          onProgress(event) {
            if (event.phase === "rendering") samples++;
          },
        },
      );
      expect(samples).toBe("renderMethod" in mode ? 10 : 60);

      expect(result).toMatchObject({
        output,
        width: 64,
        height: 64,
        fps: 60,
        totalFrames: 60,
        durationSeconds: 1,
      });
      expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);
      const bytes = await readFile(output);
      expect(bytes.byteLength).toBe(result.byteLength);
      expect(bytes.subarray(4, 8).toString()).toBe("ftyp");

      const probe = await spawnRenderProcess(
        [
          "ffprobe",
          "-v",
          "error",
          "-select_streams",
          "v:0",
          "-show_entries",
          "stream=codec_name,pix_fmt,width,height,nb_frames",
          "-of",
          "json",
          output,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [exitCode, probeText, probeError] = await Promise.all([
        probe.exited,
        new Response(probe.stdout).text(),
        new Response(probe.stderr).text(),
      ]);
      expect(probeError).toBe("");
      expect(exitCode).toBe(0);
      const stream = JSON.parse(probeText).streams[0];
      expect(stream).toEqual({
        codec_name: "h264",
        width: 64,
        height: 64,
        pix_fmt: "yuv420p",
        nb_frames: "60",
      });
    },
    30_000,
  );

  test("短于一个采样周期的 preview 仍输出原项目的两帧", async () => {
    const directory = await mkdtemp(
      join(tmpdir(), "fourier-artifact-short-preview-"),
    );
    directories.push(directory);
    const output = join(directory, "short.mp4");
    const result = await renderVisualArtifactVideo(
      {
        entryPath: componentFixture("DomTimelinePanel.tsx"),
        composition: {
          width: 64,
          height: 64,
          fps: 30,
          fpsSource: "30000/1001",
          durationInFrames: 2,
        },
      },
      { output, renderMethod: "preview", previewFps: 5 },
    );
    expect(result.totalFrames).toBe(2);
    expect(result.durationSeconds).toBeCloseTo((2 * 1001) / 30000, 8);
    const probe = await spawnRenderProcess(
      [
        "ffprobe",
        "-v",
        "error",
        "-show_entries",
        "stream=nb_frames,avg_frame_rate",
        "-of",
        "json",
        output,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [code, data] = await Promise.all([
      probe.exited,
      new Response(probe.stdout).json(),
    ]);
    expect(code).toBe(0);
    expect(data.streams[0]).toMatchObject({
      nb_frames: "2",
      avg_frame_rate: "30000/1001",
    });
  }, 30_000);
});
