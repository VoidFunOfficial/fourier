import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnRenderProcess } from "@fourier-video/core/timeline";
import { serializeProjectDefinition } from "@fourier-video/sdk";
import {
  Audio,
  Canvas,
  defineProject,
  Image,
  Project,
  Timeline,
  Transform,
  Video,
} from "@fourier-video/sdk/project";
import { Resvg } from "@resvg/resvg-js";
import { executeCompositionRender } from "../src/composition-renderer.ts";
import { inspectReusableVideo } from "../src/output-reuse.ts";
import { compileProjectDeclaration } from "../src/project-compiler.ts";
import type {
  RenderDiagnostic,
  RenderOptions,
  ResolvedProject,
  SceneNode,
} from "../src/types.ts";

const integration = process.env.RUN_FFMPEG_TESTS === "1" ? test : test.skip;
const directories: string[] = [];
afterEach(async () => {
  for (const path of directories.splice(0))
    await rm(path, { recursive: true, force: true });
});
async function root() {
  const path = await mkdtemp(join(tmpdir(), "fourier-output-reuse-"));
  directories.push(path);
  return path;
}
async function command(args: string[]) {
  const child = await spawnRenderProcess(args, {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, data, error] = await Promise.all([
    child.exited,
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).text(),
  ]);
  if (code) throw new Error(error);
  return new Uint8Array(data);
}
const packets = async (path: string) =>
  new TextDecoder().decode(
    await command([
      "ffprobe",
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_packets",
      "-show_data_hash",
      "sha256",
      "-show_entries",
      "packet=data_hash",
      "-of",
      "csv=p=0",
      path,
    ]),
  );
const pixels = (path: string) =>
  command([
    "ffmpeg",
    "-v",
    "error",
    "-i",
    path,
    "-an",
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgba",
    "pipe:1",
  ]);
async function image(path: string, name: string, color: string) {
  await Bun.write(
    join(path, `${name}.png`),
    new Resvg(
      `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect x="8" y="8" width="48" height="48" fill="${color}"/></svg>`,
    )
      .render()
      .asPng(),
  );
}
function project(path: string, audio = false) {
  const result = compileProjectDeclaration(
    serializeProjectDefinition(
      defineProject(
        <Project id="reuse" version="1.0" audioSampleRate={48000}>
          <Canvas
            width={64}
            height={64}
            fps={10}
            background="#000000"
            colorSpace="sRGB"
          />
          <Timeline>
            {["a", "b", "c"].map((name, i) => (
              <Image
                id={name}
                at={`${i * 30}f`}
                duration="30f"
                src={`${name}.png`}
                width={64}
                height={64}
                x={32}
                y={32}
                fit="stretch"
                layer={0}
              />
            ))}
            {audio ? (
              <Audio
                id="sound"
                src="tone.wav"
                at="0f"
                duration="90f"
                sourceIn="0f"
                rate={1}
                volume={1}
                muted={false}
              />
            ) : null}
          </Timeline>
        </Project>,
      ),
    ),
    { projectDir: path, validateAssets: false },
  );
  result.sourcePath = join(path, "main.tsx");
  return result;
}
async function run(
  project: ResolvedProject,
  path: string,
  name: string,
  options: Partial<RenderOptions> = {},
) {
  const events: RenderDiagnostic[] = [];
  const output = join(path, `${name}.mp4`);
  const result = await executeCompositionRender(
    project,
    new Map(),
    output,
    path,
    {
      output,
      crf: 0,
      preset: "ultrafast",
      videoEncoder: "libx264",
      ffmpegThreads: 1,
      ...options,
      onDiagnostic(event) {
        events.push(event);
      },
    },
  );
  return { ...result, events };
}

integration(
  "整片复用和音频复用保持视频包不变，缺失或损坏成片从源重绘",
  async () => {
    const path = await root();
    for (const [name, color] of [
      ["a", "red"],
      ["b", "green"],
      ["c", "blue"],
    ])
      await image(path, name!, color!);
    await command([
      "ffmpeg",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=220:sample_rate=48000:duration=9",
      join(path, "tone.wav"),
    ]);
    const source = project(path, true);
    const cold = await run(source, path, "cold");
    expect(cold.reuse).toBe("rendered");
    const warm = await run(source, path, "warm");
    expect(warm.reuse).toBe("output");
    expect(warm.renderedFrames).toBe(0);
    expect(await Bun.file(warm.output).arrayBuffer()).toEqual(
      await Bun.file(cold.output).arrayBuffer(),
    );
    const sound = source.nodes.find((node) => node.kind === "audio")!;
    if (sound.kind === "audio") sound.volume = 0.3;
    const audio = await run(source, path, "audio");
    expect(audio.reuse).toBe("video");
    expect(await packets(audio.output)).toBe(await packets(cold.output));
    const probe = await inspectReusableVideo(audio.output, source, {
      output: audio.output,
    });
    expect(probe?.keyframes).toEqual([0, 10, 20, 30, 40, 50, 60, 70, 80]);
    await rm(audio.output);
    const missing = await run(source, path, "missing");
    expect(missing.reuse).toBe("rendered");
    await Bun.write(missing.output, "broken");
    expect((await run(source, path, "corrupt")).reuse).toBe("rendered");
    expect((await readdir(join(path, ".render-cache"))).sort()).toEqual([
      "index",
    ]);
  },
  60_000,
);

integration(
  "Scene 裁剪、循环和停帧通过组合关系输出，不创建模块媒体",
  async () => {
    const path = await root();
    for (const [name, color] of [
      ["a", "red"],
      ["b", "green"],
      ["c", "blue"],
    ])
      await image(path, name!, color!);
    await command([
      "ffmpeg",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=220:sample_rate=48000:duration=9",
      join(path, "tone.wav"),
    ]);
    const child = project(path, true);
    const node: SceneNode = {
      id: "scene",
      kind: "scene",
      enabled: true,
      preview: false,
      declarationOrder: 0,
      startFrame: 0,
      endFrame: 70,
      durationFrames: 70,
      offsetFrames: 0,
      src: ".",
      sourcePath: join(path, "main.tsx"),
      moduleDir: path,
      sceneDir: path,
      rawDurationFrames: 90,
      inFrame: 20,
      outFrame: 50,
      layer: 0,
      opacity: 0.8,
      blend: "normal",
      audio: true,
      volume: 1,
      overflow: "loop",
      project: child,
    };
    const parent: ResolvedProject = {
      ...child,
      nodes: [],
      totalFrames: 70,
      sceneNodes: [node],
    };
    const loop = await run(parent, path, "loop");
    const data = await pixels(loop.output);
    const size = 64 * 64 * 4;
    expect(data.length).toBe(70 * size);
    expect(data.slice(0, 30 * size)).toEqual(data.slice(30 * size, 60 * size));
    node.overflow = "hold";
    const hold = await run(parent, path, "hold");
    const held = await pixels(hold.output);
    expect(held.length).toBe(70 * size);
    expect(held.slice(29 * size, 30 * size)).toEqual(
      held.slice(69 * size, 70 * size),
    );
    const sound = child.nodes.find((entry) => entry.kind === "audio")!;
    if (sound.kind === "audio") sound.volume = 0.25;
    const audio = await run(parent, path, "held-audio");
    expect(audio.reuse).toBe("video");
    expect(await packets(audio.output)).toBe(await packets(hold.output));
    expect((await readdir(join(path, ".render-cache"))).sort()).toEqual([
      "index",
    ]);
  },
  60_000,
);

integration(
  "分数帧率局部复用保持变速循环视频及移动 Transform 的绝对帧时间",
  async () => {
    const path = await root();
    for (const [name, color] of [
      ["a", "red"],
      ["b", "green"],
      ["c", "blue"],
    ])
      await image(path, name!, color!);
    await command([
      "ffmpeg",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=64x64:r=30000/1001",
      "-frames:v",
      "45",
      "-c:v",
      "libx264",
      "-crf",
      "0",
      join(path, "source.mp4"),
    ]);
    const source = compileProjectDeclaration(
      serializeProjectDefinition(
        defineProject(
          <Project id="fractional" version="1.0" audioSampleRate={48000}>
            <Canvas
              width={64}
              height={64}
              fps={29.97}
              background="#000000"
              colorSpace="sRGB"
            />
            <Timeline>
              <Video
                id="video"
                at="0f"
                duration="300f"
                src="source.mp4"
                sourceIn="3f"
                rate={1.5}
                loop
                audio={false}
                fit="stretch"
                x={32}
                y={32}
                width={64}
                height={64}
                layer={0}
              />
              {["a", "b", "c"].map((id, i) => (
                <Image
                  id={id}
                  at={`${i * 100}f`}
                  duration="100f"
                  src={`${id}.png`}
                  fit="stretch"
                  x={32}
                  y={32}
                  width={24}
                  height={24}
                  layer={1}
                >
                  <Transform
                    id={`${id}-move`}
                    at="0f"
                    duration="100f"
                    fill="both"
                    easing="linear"
                    keyframes={[
                      {
                        offset: 0,
                        translateX: -10,
                        translateY: 0,
                        scaleX: 1,
                        scaleY: 1,
                        rotation: 0,
                        opacity: 0.3,
                      },
                      {
                        offset: 1,
                        translateX: 10,
                        translateY: 0,
                        scaleX: 1,
                        scaleY: 1,
                        rotation: 0,
                        opacity: 0.8,
                      },
                    ]}
                  />
                </Image>
              ))}
            </Timeline>
          </Project>,
        ),
      ),
      { projectDir: path, validateAssets: false },
    );
    source.sourcePath = join(path, "main.tsx");
    const cold = await run(source, path, "cold");
    await image(path, "b", "yellow");
    const edited = await run(source, path, "edited");
    expect(edited.reuse).toBe("partial");
    expect(edited.reusedFrames).toBeGreaterThan(0);
    delete source.sourcePath;
    const full = await run(source, path, "full");
    expect(await pixels(edited.output)).toEqual(await pixels(full.output));
    const before = (await packets(cold.output)).trim().split("\n");
    const after = (await packets(edited.output)).trim().split("\n");
    expect(after.slice(0, 60)).toEqual(before.slice(0, 60));
    expect(after.slice(240)).toEqual(before.slice(240));
    source.sourcePath = join(path, "main.tsx");
    const changedPreset = await run(source, path, "preset", {
      preset: "veryfast",
    });
    expect(changedPreset.reuse).toBe("rendered");
  },
  60_000,
);

integration(
  "帧超限或采样失败不覆盖已有成片，且不遗留中间媒体",
  async () => {
    const path = await root();
    for (const name of ["a", "b", "c"])
      await Bun.write(
        join(path, `${name}.svg`),
        '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="red"/></svg>',
      );
    const source = project(path);
    for (const node of source.nodes)
      if (node.kind === "image") node.sourcePath = join(path, `${node.id}.svg`);
    const original = await run(source, path, "result");
    const bytes = await Bun.file(original.output).arrayBuffer();
    source.canvas.background = "#001122";
    await expect(
      run(source, path, "result", {
        overwrite: true,
        frameBufferBytes: 64 * 1024,
      }),
    ).rejects.toMatchObject({ code: "FRAME_BUFFER_LIMIT" });
    expect(await Bun.file(original.output).arrayBuffer()).toEqual(bytes);
    await Bun.write(join(path, "b.svg"), "invalid-svg");
    await expect(
      run(source, path, "result", { overwrite: true }),
    ).rejects.toThrow();
    expect(await Bun.file(original.output).arrayBuffer()).toEqual(bytes);
    const files = await readdir(path, { recursive: true });
    expect(files.filter((file) => /\.(png|mov|mp4)$/.test(file))).toEqual([
      "result.mp4",
    ]);
  },
  60_000,
);

integration(
  "SVG 帧按需通过内存管道送入 FFmpeg",
  async () => {
    const path = await root();
    await mkdir(join(path, "scratch"));
    for (const name of ["a", "b", "c"])
      await Bun.write(
        join(path, `${name}.svg`),
        '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="red"/></svg>',
      );
    const source = project(path);
    for (const node of source.nodes)
      if (node.kind === "image") node.sourcePath = join(path, `${node.id}.svg`);
    const result = await run(source, path, "svg");
    expect((await pixels(result.output)).length).toBe(90 * 64 * 64 * 4);
    expect(
      result.events.find((event) => event.scope === "composition/summary")
        ?.details?.peakFrameBufferBytes,
    ).toBeGreaterThan(0);
    expect((await readdir(join(path, ".render-cache"))).sort()).toEqual([
      "index",
    ]);
  },
  60_000,
);

integration(
  "局部修改扩展到关键帧，未修改区间逐包保留原编码数据",
  async () => {
    const path = await root();
    for (const [name, color] of [
      ["a", "red"],
      ["b", "green"],
      ["c", "blue"],
    ])
      await image(path, name!, color!);
    const source = project(path);
    const cold = await run(source, path, "cold");
    await image(path, "b", "yellow");
    const edited = await run(source, path, "edited");
    if (edited.reuse !== "partial")
      console.error(
        edited.events.filter((event) => event.scope === "composition/fallback"),
      );
    expect(edited.reuse).toBe("partial");
    expect(edited.renderedFrames).toBe(50);
    expect(edited.reusedFrames).toBe(40);
    const before = (await packets(cold.output)).trim().split("\n");
    const after = (await packets(edited.output)).trim().split("\n");
    expect(after.length).toBe(before.length);
    expect(after.slice(0, 20)).toEqual(before.slice(0, 20));
    expect(after.slice(70)).toEqual(before.slice(70));
    delete source.sourcePath;
    const full = await run(source, path, "full");
    expect(await pixels(edited.output)).toEqual(await pixels(full.output));
    expect((await readdir(join(path, ".render-cache"))).sort()).toEqual([
      "index",
    ]);
  },
  60_000,
);
