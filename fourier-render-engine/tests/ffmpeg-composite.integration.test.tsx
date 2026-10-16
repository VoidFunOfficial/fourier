import { afterEach, expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Canvas, defineProject, Image, Project, serializeProjectDefinition, Timeline, Transform } from "@fourier-video/sdk/project";
import { Resvg } from "@resvg/resvg-js";
import { compileProjectDeclaration } from "../src/project-compiler.ts";
import { executeFfmpegPlan } from "../src/ffmpeg.ts";
import type { RenderOptions, SceneNode } from "../src/types.ts";

const integration = Bun.env.RUN_FFMPEG_TESTS === "1" ? test : test.skip;
const hardware = Bun.env.RUN_VIDEOTOOLBOX_TESTS === "1" ? integration : test.skip;
const appleIntegration = process.platform === "darwin" && process.arch === "arm64" ? integration : test.skip;
const directories: string[] = [];
afterEach(async () => { for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true }); });

async function command(args: string[]): Promise<Uint8Array> {
  const child = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).arrayBuffer(), new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(stderr);
  return new Uint8Array(stdout);
}

async function fixture(animated = false) {
  const directory = await mkdtemp(join(tmpdir(), "fourier-composite-"));
  directories.push(directory);
  await Bun.write(join(directory, "red.png"), new Resvg('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect x="16" y="16" width="32" height="32" fill="red"/></svg>').render().asPng());
  const project = compileProjectDeclaration(serializeProjectDefinition(defineProject(
    <Project id="composite" version="1.0" audioSampleRate={48000}>
      <Canvas width={64} height={64} fps={30} background="#000000" colorSpace="sRGB" />
      <Timeline><Image id="red" at="0f" duration="12f" src="red.png" fit="stretch" opacity={animated ? 1 : 0.5} x={32} y={32} width={64} height={64} layer={0}>
        {animated ? <Transform id="fade" at="0f" duration="12f" fill="none" easing="linear" keyframes={[
          { offset: 0, translateX: 0, translateY: 0, scaleX: 1, scaleY: 1, rotation: 0, opacity: 0 },
          { offset: 1, translateX: 0, translateY: 0, scaleX: 1, scaleY: 1, rotation: 0, opacity: 1 },
        ]} /> : null}
      </Image></Timeline>
    </Project>
  )), { projectDir: directory, validateAssets: false });
  return { directory, project };
}

async function pixels(path: string) {
  return command(["ffmpeg", "-v", "error", "-i", path, "-an", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"]);
}
function redAt(bytes: Uint8Array, frame: number, x = 32, y = 32): number {
  return bytes[(frame * 64 * 64 + y * 64 + x) * 3]!;
}

integration("constant alpha lookup and animated opacity preserve transparency and all frame states", async () => {
  for (const animated of [false, true]) {
    const { project, directory } = await fixture(animated);
    const output = join(directory, "result.mp4");
    await executeFfmpegPlan(project, new Map(), output, directory, { output, videoEncoder: "libx264", crf: 0, preset: "ultrafast" });
    const data = await pixels(output);
    expect(data.length).toBe(12 * 64 * 64 * 3);
    for (let frame = 0; frame < 12; frame++) {
      expect(redAt(data, frame, 2, 2)).toBeLessThan(4);
      const expected = animated ? 255 * frame / 11 : 127;
      expect(Math.abs(redAt(data, frame) - expected)).toBeLessThan(8);
    }
  }
}, 30_000);

integration("transparent module overlays start and stop at exact frames, with blend modes preserved", async () => {
  const { project: child, directory } = await fixture();
  const modulePath = join(directory, "module.mov");
  await executeFfmpegPlan(child, new Map(), modulePath, directory, { output: modulePath }, new Map(), "module");
  const parent = { ...child, nodes: [], totalFrames: 18 };
  const node: SceneNode = {
    id: "scene", kind: "scene", enabled: true, preview: false, declarationOrder: 0,
    startFrame: 3, endFrame: 15, durationFrames: 12, offsetFrames: 0,
    src: ".", sourcePath: "scene.tsx", moduleDir: directory, sceneDir: directory,
    rawDurationFrames: 12, inFrame: 0, outFrame: 12, layer: 0, opacity: 0.8,
    blend: "normal", audio: true, volume: 1, overflow: "clip", project: child,
  };
  parent.sceneNodes = [node];
  const units = new Map([[node.id, { nodeId: node.id, moduleKind: "scene" as const, path: modulePath, contentKey: "fixture", unitKey: "fixture" }]]);
  for (const blend of ["normal", "screen", "multiply"] as const) {
    node.blend = blend;
    const output = join(directory, `${blend}.mp4`);
    await executeFfmpegPlan(parent, new Map(), output, directory, { output, videoEncoder: "libx264", crf: 0, preset: "ultrafast" }, units);
    const data = await pixels(output);
    expect(data.length).toBe(18 * 64 * 64 * 3);
    for (let frame = 0; frame < 18; frame++) {
      expect(redAt(data, frame, 2, 2)).toBeLessThan(5);
      expect(Math.abs(redAt(data, frame) - (frame >= 3 && frame < 15 && blend !== "multiply" ? 102 : 0))).toBeLessThan(12);
    }
    const nested = join(directory, `transparent-${blend}.mov`);
    await executeFfmpegPlan(parent, new Map(), nested, directory, { output: nested }, units, "module");
    const rgba = await command(["ffmpeg", "-v", "error", "-i", nested, "-an", "-pix_fmt", "rgba", "-f", "rawvideo", "pipe:1"]);
    for (let frame = 0; frame < 18; frame++) {
      const center = (frame * 64 * 64 + 32 * 64 + 32) * 4;
      const visible = frame >= 3 && frame < 15;
      expect(Math.abs(rgba[center + 3]! - (visible ? 102 : 0))).toBeLessThan(4);
      if (visible) expect(rgba[center]!).toBeGreaterThan(245);
    }
  }
}, 30_000);

integration("automatic software fallback preserves odd canvas dimensions", async () => {
  const { project, directory } = await fixture();
  project.canvas = { ...project.canvas, width: 65, height: 67 };
  const output = join(directory, "odd.mp4");
  await executeFfmpegPlan(project, new Map(), output, directory, { output, videoEncoder: "auto" });
  const probe = JSON.parse(new TextDecoder().decode(await command(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,nb_frames,pix_fmt", "-of", "json", output])));
  expect(probe.streams[0]).toMatchObject({ width: 65, height: 67, nb_frames: "12", pix_fmt: "yuv444p" });
}, 10_000);

appleIntegration("auto retries unavailable hardware once; explicit hardware and unrelated failures stay visible", async () => {
  for (const failure of ["probe", "session", "filter"]) {
    const { project, directory } = await fixture();
    const wrapper = join(directory, "ffmpeg-wrapper");
    const log = join(directory, "calls.txt");
    await Bun.write(wrapper, `#!${process.execPath}\nimport { appendFileSync } from 'node:fs';
const args=process.argv.slice(2); const hw=args.includes('h264_videotoolbox'); const probe=args.includes('null');
appendFileSync(${JSON.stringify(log)}, (hw ? probe ? 'probe' : 'hardware' : 'software')+'\\n');
if(hw){if(probe && ${JSON.stringify(failure)} !== 'probe') process.exit(0);
console.error(${JSON.stringify(failure === "filter" ? "[Parsed_scale] invalid filter" : "[h264_videotoolbox @ test] Cannot create compression session: -12908")});process.exit(1);}
const child=Bun.spawn([${JSON.stringify(Bun.which("ffmpeg"))},...args],{stdout:'inherit',stderr:'inherit'});process.exit(await child.exited);`);
    await chmod(wrapper, 0o755);
    const output = join(directory, "auto.mp4");
    const options: RenderOptions = { output, ffmpegPath: wrapper, videoEncoder: "auto" };
    if (failure === "filter") {
      await expect(executeFfmpegPlan(project, new Map(), output, directory, options)).rejects.toMatchObject({ code: "FFMPEG_FAILED" });
      expect(await Bun.file(log).text()).toBe("probe\nhardware\n");
    } else {
      await executeFfmpegPlan(project, new Map(), output, directory, options);
      expect((await pixels(output)).length).toBe(12 * 64 * 64 * 3);
      expect(await Bun.file(log).text()).toBe(failure === "probe" ? "probe\nsoftware\n" : "probe\nhardware\nsoftware\n");
    }
    const forced = join(directory, "forced.mp4");
    await expect(executeFfmpegPlan(project, new Map(), forced, directory, { ...options, output: forced, videoEncoder: "h264_videotoolbox" })).rejects.toMatchObject({ code: "FFMPEG_FAILED" });
    expect(await Bun.file(forced).exists()).toBe(false);
  }
}, 30_000);

hardware("real VideoToolbox output keeps frame count, dimensions, duration and nonempty audio", async () => {
  const { project, directory } = await fixture();
  await command(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "0.4", join(directory, "tone.wav")]);
  project.nodes.push({ kind: "audio", id: "tone", enabled: true, preview: false, declarationOrder: 1, startFrame: 0, endFrame: 12, durationFrames: 12, offsetFrames: 0, src: "tone.wav", sourcePath: join(directory, "tone.wav"), inFrame: 0, rate: 1, volume: 1, muted: false });
  const output = join(directory, "hardware.mp4");
  await executeFfmpegPlan(project, new Map(), output, directory, { output, videoEncoder: "h264_videotoolbox", videoQuality: 80 });
  const probe = JSON.parse(new TextDecoder().decode(await command(["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,width,height,duration,nb_frames,avg_frame_rate", "-of", "json", output])));
  expect(probe.streams[0]).toMatchObject({ width: 64, height: 64, nb_frames: "12", avg_frame_rate: "30/1" });
  expect(Number(probe.streams[0].duration)).toBeCloseTo(0.4, 4);
  expect(Math.abs(Number(probe.streams[1].duration) - 0.4)).toBeLessThan(0.05);
  const data = await pixels(output);
  expect(Math.abs(redAt(data, 6) - 127)).toBeLessThan(10);
  const pcm = await command(["ffmpeg", "-v", "error", "-i", output, "-vn", "-f", "s16le", "pipe:1"]);
  expect(pcm.some((byte) => byte !== 0)).toBe(true);
}, 30_000);
