import { expect, test } from "bun:test";
import { copyFile, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderProject } from "../src/renderer.ts";

const integration = Bun.env.RUN_DOM_TESTS === "1" && Bun.env.RUN_FFMPEG_TESTS === "1" ? test : test.skip;

async function command(args: string[]): Promise<Uint8Array> {
  const process = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const [exit, bytes, stderr] = await Promise.all([process.exited,
    new Response(process.stdout).arrayBuffer(), new Response(process.stderr).text()]);
  if (exit !== 0) throw new Error(stderr);
  return new Uint8Array(bytes);
}

integration("environment clock, output FPS, audio duration and deterministic cache isolation", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "fourier-fast-export-")));
  const previous = { mode: process.env.FAST_RENDER, speed: process.env.FAST_RENDER_SPEED };
  try {
    await copyFile(join(import.meta.dir, "components/DomTimelinePanel.tsx"), join(directory, "Panel.tsx"));
    await command(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
      "-t", "2", "-c:a", "pcm_s16le", join(directory, "tone.wav")]);
    await Bun.write(join(directory, "main.tsx"), `
      import { Audio, Canvas, defineProject, Project, ReactLayer, Timeline } from "@fourier-video/sdk/project";
      export default defineProject(<Project id="fast-av" version="1.0" audioSampleRate={48000}>
        <Canvas width={64} height={64} fps={30} background="#102040" colorSpace="sRGB" />
        <Timeline>
          <ReactLayer id="panel" at="0f" duration="45f" component="Panel.tsx" x={32} y={32} width={64} height={64} layer={0} />
          <Audio id="tone" with="panel" duration="45f" src="tone.wav" sourceIn="0f" volume={1} rate={1} muted={false} />
        </Timeline>
      </Project>);`);
    process.env.FAST_RENDER = "1";
    process.env.FAST_RENDER_SPEED = "8";
    const result = await renderProject(join(directory, "main.tsx"), {
      output: join(directory, "fast.mp4"), preset: "ultrafast",
    });
    expect(await Bun.file(result.manifestPath).json()).toMatchObject({
      renderMode: "fast", fastRenderSpeed: 8, profiles: [{ commitMode: "fast-screencast", playbackRate: 8 }],
    });
    const probe = JSON.parse(new TextDecoder().decode(await command(["ffprobe", "-v", "error", "-show_entries",
      "stream=codec_type,nb_frames,avg_frame_rate,duration", "-of", "json", result.output])));
    const video = probe.streams.find((stream: any) => stream.codec_type === "video");
    const audio = probe.streams.find((stream: any) => stream.codec_type === "audio");
    expect(video.nb_frames).toBe("45");
    expect(video.avg_frame_rate).toBe("30/1");
    expect(Number(video.duration)).toBeCloseTo(45 / 30, 4);
    expect(Math.abs(Number(audio.duration) - Number(video.duration))).toBeLessThan(0.05);
    const pcm = await command(["ffmpeg", "-v", "error", "-i", result.output, "-vn", "-f", "s16le", "pipe:1"]);
    expect(pcm.some((byte) => byte !== 0)).toBe(true);
    const normal = await renderProject(join(directory, "main.tsx"), {
      output: join(directory, "normal.mp4"), fastRender: false, preset: "ultrafast",
    });
    const manifest = await Bun.file(normal.manifestPath).json();
    expect(manifest.renderMode).toBe("deterministic");
    expect(manifest.profiles[0].commitMode).not.toBe("fast-screencast");
  } finally {
    if (previous.mode === undefined) delete process.env.FAST_RENDER; else process.env.FAST_RENDER = previous.mode;
    if (previous.speed === undefined) delete process.env.FAST_RENDER_SPEED; else process.env.FAST_RENDER_SPEED = previous.speed;
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);
