import { expect, test } from "bun:test";
import { copyFile, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnRenderProcess } from "@fourier-video/core/timeline";
import { renderProject } from "../src/renderer.ts";
import { createRequestHandler } from "../src/server.ts";
import type { RenderDiagnostic } from "../src/types.ts";

const integration =
  Bun.env.RUN_DOM_TESTS === "1" && Bun.env.RUN_FFMPEG_TESTS === "1"
    ? test
    : test.skip;

async function command(args: string[]): Promise<Uint8Array> {
  const process = await spawnRenderProcess(args, {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exit, bytes, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).arrayBuffer(),
    new Response(process.stderr).text(),
  ]);
  if (exit !== 0) throw new Error(stderr);
  return new Uint8Array(bytes);
}

integration(
  "environment clock, output FPS, audio duration and deterministic cache isolation",
  async () => {
    const directory = await realpath(
      await mkdtemp(join(tmpdir(), "fourier-fast-export-")),
    );
    const previous = {
      mode: process.env.FAST_RENDER,
      speed: process.env.FAST_RENDER_SPEED,
      parallel: process.env["FAST_RENDER-PARA"],
    };
    try {
      await copyFile(
        join(import.meta.dir, "components/DomTimelinePanel.tsx"),
        join(directory, "Panel.tsx"),
      );
      await command([
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:sample_rate=48000",
        "-t",
        "2",
        "-c:a",
        "pcm_s16le",
        join(directory, "tone.wav"),
      ]);
      await Bun.write(
        join(directory, "main.tsx"),
        `
      import { Audio, Canvas, defineProject, Project, ReactLayer, Timeline } from "@fourier-video/sdk/project";
      export default defineProject(<Project id="fast-av" version="1.0" audioSampleRate={48000}>
        <Canvas width={64} height={64} fps={30} background="#102040" colorSpace="sRGB" />
        <Timeline>
          <ReactLayer id="panel" at="0f" duration="45f" component="Panel.tsx" x={32} y={32} width={64} height={64} layer={0} />
          <Audio id="tone" with="panel" duration="45f" src="tone.wav" sourceIn="0f" volume={1} rate={1} muted={false} />
        </Timeline>
      </Project>);`,
      );
      process.env.FAST_RENDER = "1";
      process.env.FAST_RENDER_SPEED = "8";
      process.env["FAST_RENDER-PARA"] = "3";
      const events: RenderDiagnostic[] = [];
      const result = await renderProject(join(directory, "main.tsx"), {
        output: join(directory, "fast.mp4"),
        preset: "ultrafast",
        onDiagnostic(event) {
          events.push(event);
        },
      });
      expect(await Bun.file(result.manifestPath).json()).toMatchObject({
        renderMode: "fast",
        fastRenderSpeed: 8,
        fastRenderParallel: 3,
        profiles: [
          { commitMode: "fast-screencast", playbackRate: 8, parallelism: 3 },
        ],
      });
      expect(
        events.find((event) => event.scope === "composition/summary")?.details,
      ).toMatchObject({
        mode: "streaming",
        persistentMedia: false,
        renderedFrames: 45,
      });
      events.length = 0;
      await renderProject(join(directory, "main.tsx"), {
        output: join(directory, "fast-warm.mp4"),
        preset: "ultrafast",
        onDiagnostic(event) {
          events.push(event);
        },
      });
      expect(
        events.some(
          (event) => event.scope === "visual/react/panel/fast-render",
        ),
      ).toBe(false);
      expect(
        events.find((event) => event.scope === "composition/summary")?.details,
      ).toMatchObject({
        mode: "output",
        reusedFrames: 45,
        renderedFrames: 0,
        audioReused: true,
        persistentMedia: false,
      });
      events.length = 0;
      await renderProject(join(directory, "main.tsx"), {
        output: join(directory, "fast-two.mp4"),
        fastRenderParallel: 2,
        preset: "ultrafast",
        onDiagnostic(event) {
          events.push(event);
        },
      });
      expect(
        events.find((event) => event.scope === "composition/summary")?.details,
      ).toMatchObject({ mode: "streaming", renderedFrames: 45 });
      const probe = JSON.parse(
        new TextDecoder().decode(
          await command([
            "ffprobe",
            "-v",
            "error",
            "-show_entries",
            "stream=codec_type,nb_frames,avg_frame_rate,duration",
            "-of",
            "json",
            result.output,
          ]),
        ),
      );
      const video = probe.streams.find(
        (stream: any) => stream.codec_type === "video",
      );
      const audio = probe.streams.find(
        (stream: any) => stream.codec_type === "audio",
      );
      expect(video.nb_frames).toBe("45");
      expect(video.avg_frame_rate).toBe("30/1");
      expect(Number(video.duration)).toBeCloseTo(45 / 30, 4);
      expect(
        Math.abs(Number(audio.duration) - Number(video.duration)),
      ).toBeLessThan(0.05);
      const pcm = await command([
        "ffmpeg",
        "-v",
        "error",
        "-i",
        result.output,
        "-vn",
        "-f",
        "s16le",
        "pipe:1",
      ]);
      expect(pcm.some((byte) => byte !== 0)).toBe(true);
      const normal = await renderProject(join(directory, "main.tsx"), {
        output: join(directory, "normal.mp4"),
        fastRender: false,
        preset: "ultrafast",
        crf: 0,
      });
      const manifest = await Bun.file(normal.manifestPath).json();
      expect(manifest.renderMode).toBe("deterministic");
      expect(manifest.profiles[0].commitMode).not.toBe("fast-screencast");

      const preview = await renderProject(join(directory, "main.tsx"), {
        output: join(directory, "preview.mp4"),
        renderMethod: "preview",
        preset: "ultrafast",
        crf: 0,
      });
      expect(preview.reuse).toBe("rendered");
      const previewManifest = await Bun.file(preview.manifestPath).json();
      expect(previewManifest).toMatchObject({
        renderMode: "preview",
        previewFps: 10,
        profiles: [{ commitMode: "preview-canvas" }],
      });
      expect(previewManifest.snapshots[0].snapshotId).not.toBe(
        manifest.snapshots[0].snapshotId,
      );
      const decoded = (path: string) =>
        command([
          "ffmpeg",
          "-v",
          "error",
          "-i",
          path,
          "-an",
          "-pix_fmt",
          "rgb24",
          "-f",
          "rawvideo",
          "pipe:1",
        ]);
      const [reference, actual] = await Promise.all([
        decoded(normal.output),
        decoded(preview.output),
      ]);
      expect(actual.length).toBe(45 * 64 * 64 * 3);
      expect(actual.length).toBe(reference.length);
      const frameBytes = 64 * 64 * 3;
      const frameAt = (pixels: Uint8Array, frame: number) =>
        pixels.subarray(frame * frameBytes, (frame + 1) * frameBytes);
      for (let frame = 0; frame < 45; frame += 3) {
        const sample = frameAt(actual, frame);
        expect(frameAt(actual, frame + 1)).toEqual(sample);
        expect(frameAt(actual, frame + 2)).toEqual(sample);
        const expected = frameAt(reference, frame);
        const error = sample.reduce(
          (sum, pixel, i) => sum + Math.abs(pixel - expected[i]!),
          0,
        );
        expect(error / frameBytes).toBeLessThan(3);
      }
      expect(
        await command([
          "ffmpeg",
          "-v",
          "error",
          "-i",
          preview.output,
          "-vn",
          "-f",
          "s16le",
          "pipe:1",
        ]),
      ).toEqual(pcm);
      const warmPreview = await renderProject(join(directory, "main.tsx"), {
        output: join(directory, "preview-warm.mp4"),
        renderMethod: "preview",
        preset: "ultrafast",
        crf: 0,
      });
      expect(warmPreview.reuse).toBe("output");
      const fiveFps = await renderProject(join(directory, "main.tsx"), {
        output: join(directory, "five.mp4"),
        renderMethod: "preview",
        previewFps: 5,
        preset: "ultrafast",
        crf: 0,
      });
      expect(fiveFps.reuse).toBe("rendered");
      const sparse = await decoded(fiveFps.output);
      expect(sparse.length).toBe(actual.length);
      expect(frameAt(sparse, 5)).toEqual(frameAt(actual, 0));
      expect(frameAt(sparse, 44)).toEqual(frameAt(actual, 42));
    } finally {
      if (previous.mode === undefined) delete process.env.FAST_RENDER;
      else process.env.FAST_RENDER = previous.mode;
      if (previous.speed === undefined) delete process.env.FAST_RENDER_SPEED;
      else process.env.FAST_RENDER_SPEED = previous.speed;
      if (previous.parallel === undefined)
        delete process.env["FAST_RENDER-PARA"];
      else process.env["FAST_RENDER-PARA"] = previous.parallel;
      await rm(directory, { recursive: true, force: true });
    }
  },
  30_000,
);

integration(
  "HTTP 渲染子进程继承 FAST_RENDER-PARA，显式参数可恢复单路调度",
  async () => {
    const directory = await realpath(
      await mkdtemp(join(tmpdir(), "fourier-parallel-http-")),
    );
    const previous = process.env["FAST_RENDER-PARA"];
    const handle = createRequestHandler({
      projectRoots: [directory],
      outputRoots: [directory],
    });
    let running: string | undefined;
    try {
      await Bun.write(
        join(directory, "image.svg"),
        '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="red"/></svg>',
      );
      await Bun.write(
        join(directory, "main.tsx"),
        `
      import { Canvas, defineProject, Image, Project, Timeline } from "@fourier-video/sdk/project";
      export default defineProject(<Project id="parallel-http" version="1.0" audioSampleRate={48000}>
        <Canvas width={64} height={64} fps={10} background="#000000" colorSpace="sRGB" />
        <Timeline><Image id="image" at="0f" duration="60f" src="image.svg" fit="stretch" x={32} y={32} width={64} height={64} layer={0} /></Timeline>
      </Project>);`,
      );
      process.env["FAST_RENDER-PARA"] = "3";
      for (const parallelism of [undefined, 1]) {
        const output = join(directory, `http-${parallelism ?? "env"}.mp4`);
        const response = await handle(
          new Request("http://local/v1/render", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              project: join(directory, "main.tsx"),
              output,
              ...(parallelism === undefined
                ? { fastRender: false }
                : { renderMethod: "preview", previewFps: 3 }),
              preset: "ultrafast",
              ffmpegThreads: 1,
              ...(parallelism === undefined
                ? {}
                : { fastRenderParallel: parallelism }),
            }),
          }),
        );
        expect(response.status).toBe(202);
        let job = await response.json();
        running = job.id;
        const deadline = Date.now() + 15_000;
        while (
          ["queued", "running"].includes(job.status) &&
          Date.now() < deadline
        ) {
          await Bun.sleep(20);
          job = await (
            await handle(new Request(`http://local/v1/jobs/${running}`))
          ).json();
        }
        expect(job).toMatchObject({ status: "completed" });
        running = undefined;
        expect(await Bun.file(`${output}.manifest.json`).json()).toMatchObject({
          fastRenderParallel: parallelism ?? 3,
          renderMode: parallelism === undefined ? "deterministic" : "preview",
          ...(parallelism === undefined ? {} : { previewFps: 3 }),
        });
      }
    } finally {
      if (running !== undefined)
        await handle(
          new Request(`http://local/v1/jobs/${running}`, { method: "DELETE" }),
        );
      if (previous === undefined) delete process.env["FAST_RENDER-PARA"];
      else process.env["FAST_RENDER-PARA"] = previous;
      await rm(directory, { recursive: true, force: true });
    }
  },
  45_000,
);
