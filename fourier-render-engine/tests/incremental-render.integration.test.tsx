import { afterEach, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnRenderProcess } from "@fourier-video/core/timeline";
import {
  Canvas,
  defineProject,
  Image,
  Project,
  serializeProjectDefinition,
  Timeline,
  Transform,
  Video,
} from "@fourier-video/sdk/project";
import { Resvg } from "@resvg/resvg-js";
import { executeCompositionRender } from "../src/composition-renderer.ts";
import { executeFfmpegPlan } from "../src/ffmpeg.ts";
import { compileProjectDeclaration } from "../src/project-compiler.ts";
import { prepareRenderModuleUnits } from "../src/render-module-renderer.ts";
import { renderProject } from "../src/renderer.ts";
import type {
  RenderDiagnostic,
  ResolvedProject,
  SceneNode,
} from "../src/types.ts";

const integration = Bun.env.RUN_FFMPEG_TESTS === "1" ? test : test.skip;
const projectIntegration =
  Bun.env.RUN_FFMPEG_TESTS === "1" && Bun.env.RUN_DOM_TESTS === "1"
    ? test
    : test.skip;
const directories: string[] = [];
afterEach(async () => {
  for (const path of directories.splice(0))
    await rm(path, { recursive: true, force: true });
});
async function directory() {
  const path = await mkdtemp(join(tmpdir(), "fourier-render-cache-"));
  directories.push(path);
  return path;
}
async function command(args: string[]) {
  const child = await spawnRenderProcess(args, {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, output, error] = await Promise.all([
    child.exited,
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) throw new Error(error);
  return new Uint8Array(output);
}
const pixels = (path: string, format = "rgb24") =>
  command([
    "ffmpeg",
    "-v",
    "error",
    "-i",
    path,
    "-an",
    "-pix_fmt",
    format,
    "-f",
    "rawvideo",
    "pipe:1",
  ]);
async function image(root: string, id: string, color: string) {
  await Bun.write(
    join(root, `${id}.png`),
    new Resvg(
      `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect x="8" y="8" width="48" height="48" fill="${color}"/></svg>`,
    )
      .render()
      .asPng(),
  );
}
async function render(
  project: ResolvedProject,
  root: string,
  name: string,
  units = new Map(),
  profile: "final" | "module" = "final",
  fastRenderParallel = 1,
) {
  const diagnostics: RenderDiagnostic[] = [];
  const progressFrames: number[] = [];
  const output = join(root, `${name}.mov`);
  const result = await executeCompositionRender(
    project,
    new Map(),
    output,
    root,
    {
      output,
      fastRenderParallel,
      ffmpegThreads: 1,
      crf: 0,
      preset: "ultrafast",
      videoEncoder: "libx264",
      onDiagnostic(event) {
        diagnostics.push(event);
      },
      onProgress(event) {
        if (event.frame !== undefined) progressFrames.push(event.frame);
      },
    },
    units,
    profile,
  );
  return {
    ...result,
    diagnostics,
    progressFrames,
    summary: diagnostics.find((d) => d.scope === "composition/summary")!
      .details,
  };
}

integration(
  "完整模块在所有 overflow 策略下只保留组合关系",
  async () => {
    const root = await directory();
    await image(root, "a", "red");
    const child = compileProjectDeclaration(
      serializeProjectDefinition(
        defineProject(
          <Project id="child" version="1.0" audioSampleRate={48000}>
            <Canvas
              width={64}
              height={64}
              fps={10}
              background="#000"
              colorSpace="sRGB"
            />
            <Timeline>
              <Image
                id="a"
                at="0f"
                duration="10f"
                src="a.png"
                fit="stretch"
                width={64}
                height={64}
                x={32}
                y={32}
                layer={0}
              />
            </Timeline>
          </Project>,
        ),
      ),
      { projectDir: root, validateAssets: false },
    );
    const scene: SceneNode = {
      id: "scene",
      kind: "scene",
      enabled: true,
      preview: false,
      declarationOrder: 0,
      startFrame: 0,
      endFrame: 10,
      durationFrames: 10,
      offsetFrames: 0,
      src: ".",
      sourcePath: join(root, "main.tsx"),
      moduleDir: root,
      sceneDir: root,
      rawDurationFrames: 10,
      inFrame: 0,
      outFrame: 10,
      layer: 0,
      opacity: 1,
      blend: "normal",
      audio: true,
      volume: 1,
      overflow: "error",
      project: child,
    };
    const parent = { ...child, nodes: [], sceneNodes: [scene] };
    let original: string | undefined;
    for (const overflow of ["error", "clip", "loop", "hold"] as const) {
      scene.overflow = overflow;
      const events: RenderDiagnostic[] = [];
      const units = await prepareRenderModuleUnits(parent, {
        temporaryDirectory: root,
        onDiagnostic(event) {
          events.push(event);
        },
      });
      const unit = units.get("scene")!;
      expect(unit.path).toBeUndefined();
      expect(unit.project).toBe(child);
      original ??= unit.contentKey;
      expect(unit.contentKey).toBe(original);
      expect(
        events.some((event) => event.scope.endsWith("/derived-ffmpeg")),
      ).toBe(false);
    }
    const actual = await render(parent, root, "logical");
    expect((await pixels(actual.output, "rgba")).length).toBe(10 * 64 * 64 * 4);
  },
  30_000,
);

integration(
  "连续编码不创建分片缓存，冷暖输出和局部修改保持逐帧一致",
  async () => {
    const root = await directory();
    const project = compileProjectDeclaration(
      serializeProjectDefinition(
        defineProject(
          <Project id="incremental" version="1.0" audioSampleRate={48000}>
            <Canvas
              width={64}
              height={64}
              fps={10}
              background="#000000"
              colorSpace="sRGB"
            />
            <Timeline>
              {["a", "b", "c"].map((id, i) => (
                <Image
                  id={id}
                  at={`${i * 20}f`}
                  duration="20f"
                  src={`${id}.png`}
                  fit="stretch"
                  width={64}
                  height={64}
                  x={32}
                  y={32}
                  layer={0}
                />
              ))}
            </Timeline>
          </Project>,
        ),
      ),
      { projectDir: root, validateAssets: false },
    );
    project.sourcePath = join(root, "main.tsx");
    await image(root, "a", "red");
    await image(root, "b", "green");
    await image(root, "c", "blue");
    const cold = await render(project, root, "cold");
    expect(cold.summary).toMatchObject({
      reusedFrames: 0,
      renderedFrames: 60,
      audioReused: false,
    });
    expect(
      cold.diagnostics.filter((d) => d.scope === "composition/batch"),
    ).toHaveLength(0);
    expect(
      cold.progressFrames.every(
        (frame, i, all) => i === 0 || frame >= all[i - 1]!,
      ),
    ).toBe(true);
    const warm = await render(project, root, "warm");
    expect(warm.summary).toMatchObject({
      mode: "output",
      reusedFrames: 60,
      renderedFrames: 0,
      audioReused: true,
      persistentMedia: false,
    });
    expect(
      warm.diagnostics.filter((d) => d.scope === "composition/batch"),
    ).toHaveLength(0);
    expect(
      warm.progressFrames.every(
        (frame, i, all) => i === 0 || frame >= all[i - 1]!,
      ),
    ).toBe(true);
    const original = await pixels(cold.output);
    expect(original.length).toBe(60 * 64 * 64 * 3);
    expect(await pixels(warm.output)).toEqual(original);
    await image(root, "b", "yellow");
    const edited = await render(project, root, "edited");
    expect(edited.summary).toMatchObject({
      mode: "partial",
      reusedFrames: 20,
      renderedFrames: 40,
      audioReused: true,
    });
    expect(
      edited.diagnostics.filter((d) => d.scope === "composition/batch"),
    ).toHaveLength(0);
    expect(existsSync(join(root, ".render-cache/composition"))).toBe(false);
    const actual = await pixels(edited.output);
    expect(actual.slice(0, 20 * 64 * 64 * 3)).toEqual(
      original.slice(0, 20 * 64 * 64 * 3),
    );
    expect(actual.slice(40 * 64 * 64 * 3)).toEqual(
      original.slice(40 * 64 * 64 * 3),
    );
    expect(actual.slice(20 * 64 * 64 * 3, 40 * 64 * 64 * 3)).not.toEqual(
      original.slice(20 * 64 * 64 * 3, 40 * 64 * 64 * 3),
    );
    const direct = join(root, "direct.mov");
    await executeFfmpegPlan(project, new Map(), direct, root, {
      output: direct,
      ffmpegThreads: 1,
      crf: 0,
      preset: "ultrafast",
      videoEncoder: "libx264",
    });
    expect(actual).toEqual(await pixels(direct));
    // Input changes detected after encoding must not replace the deliverable.
    const previousOutput = await Bun.file(edited.output).arrayBuffer();
    await expect(
      executeCompositionRender(project, new Map(), edited.output, root, {
        output: edited.output,
        overwrite: true,
        ffmpegThreads: 1,
        crf: 0,
        preset: "veryfast",
        onDiagnostic(event) {
          if (event.scope === "ffmpeg/final" && event.status === "complete") {
            writeFileSync(
              join(root, "b.png"),
              new Resvg(
                '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="white"/></svg>',
              )
                .render()
                .asPng(),
            );
          }
        },
      }),
    ).rejects.toMatchObject({ code: "RENDER_INPUT_CHANGED" });
    expect(await Bun.file(edited.output).arrayBuffer()).toEqual(previousOutput);
    // Cancellation keeps the previous output and removes the temporary encode.
    const controller = new AbortController();
    await expect(
      executeCompositionRender(project, new Map(), edited.output, root, {
        output: edited.output,
        overwrite: true,
        ffmpegThreads: 1,
        crf: 0,
        preset: "ultrafast",
        videoEncoder: "libx264",
        signal: controller.signal,
        onDiagnostic(event) {
          if (event.scope === "ffmpeg/final" && event.status === "start")
            controller.abort();
        },
      }),
    ).rejects.toMatchObject({ code: "RENDER_CANCELLED" });
    expect(await Bun.file(edited.output).arrayBuffer()).toEqual(previousOutput);
  },
  60_000,
);

integration(
  "提高准备并发数仍只连续编码一次，取消保留已有输出",
  async () => {
    const root = await directory();
    const project = compileProjectDeclaration(
      serializeProjectDefinition(
        defineProject(
          <Project id="parallel" version="1.0" audioSampleRate={48000}>
            <Canvas
              width={64}
              height={64}
              fps={10}
              background="#000000"
              colorSpace="sRGB"
            />
            <Timeline>
              {["a", "b", "c"].map((id, i) => (
                <Image
                  id={id}
                  at={`${i * 20}f`}
                  duration="20f"
                  src={`${id}.png`}
                  fit="stretch"
                  width={64}
                  height={64}
                  x={32}
                  y={32}
                  layer={0}
                />
              ))}
            </Timeline>
          </Project>,
        ),
      ),
      { projectDir: root, validateAssets: false },
    );
    project.sourcePath = join(root, "main.tsx");
    for (const [id, color] of [
      ["a", "red"],
      ["b", "green"],
      ["c", "blue"],
    ])
      await image(root, id!, color!);
    const cold = await render(
      project,
      root,
      "parallel-cold",
      new Map(),
      "final",
      3,
    );
    expect(cold.summary).toMatchObject({ reusedFrames: 0, renderedFrames: 60 });
    let active = 0;
    let maximum = 0;
    for (const event of cold.diagnostics.filter(
      (event) => event.scope === "ffmpeg/final",
    )) {
      if (event.status === "start") maximum = Math.max(maximum, ++active);
      if (event.status === "complete") active--;
    }
    expect(maximum).toBe(1);
    expect(active).toBe(0);
    expect(
      cold.progressFrames.every(
        (frame, i, all) => i === 0 || frame >= all[i - 1]!,
      ),
    ).toBe(true);
    const warm = await render(
      project,
      root,
      "parallel-warm",
      new Map(),
      "final",
      2,
    );
    expect(warm.summary).toMatchObject({
      mode: "output",
      reusedFrames: 60,
      renderedFrames: 0,
      audioReused: true,
      persistentMedia: false,
    });
    expect(warm.videoKey).toBe(cold.videoKey);
    expect(
      warm.diagnostics.some((event) => event.scope === "composition/batch"),
    ).toBe(false);
    expect(await pixels(warm.output)).toEqual(await pixels(cold.output));
    await image(root, "b", "yellow");
    const edited = await render(
      project,
      root,
      "parallel-edited",
      new Map(),
      "final",
      4,
    );
    expect(edited.summary).toMatchObject({
      mode: "partial",
      reusedFrames: 20,
      renderedFrames: 40,
      audioReused: true,
    });
    const direct = join(root, "parallel-direct.mov");
    await executeFfmpegPlan(project, new Map(), direct, root, {
      output: direct,
      ffmpegThreads: 1,
      crf: 0,
      preset: "ultrafast",
    });
    expect(await pixels(edited.output)).toEqual(await pixels(direct));
    const before = await Bun.file(edited.output).arrayBuffer();
    for (const id of ["a", "b", "c"]) await image(root, id, "white");
    const controller = new AbortController();
    let launched = 0;
    await expect(
      executeCompositionRender(project, new Map(), edited.output, root, {
        output: edited.output,
        overwrite: true,
        fastRenderParallel: 3,
        ffmpegThreads: 1,
        crf: 0,
        preset: "ultrafast",
        signal: controller.signal,
        onDiagnostic(event) {
          if (
            event.scope === "ffmpeg/final" &&
            event.status === "start" &&
            ++launched === 1
          )
            controller.abort();
        },
      }),
    ).rejects.toMatchObject({ code: "RENDER_CANCELLED" });
    expect(await Bun.file(edited.output).arrayBuffer()).toEqual(before);
    expect(existsSync(join(root, ".render-cache/composition"))).toBe(false);
    const recovered = await render(
      project,
      root,
      "parallel-recovered",
      new Map(),
      "final",
      3,
    );
    expect((await pixels(recovered.output)).length).toBe(60 * 64 * 64 * 3);
  },
  60_000,
);

integration(
  "连续编码保留局部动画时间、非整数 FPS、变速和循环取帧",
  async () => {
    const root = await directory();
    await command([
      "ffmpeg",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=64x64:r=30000/1001",
      "-frames:v",
      "30",
      "-c:v",
      "libx264",
      "-crf",
      "0",
      join(root, "video.mp4"),
    ]);
    await image(root, "a", "red");
    const project = compileProjectDeclaration(
      serializeProjectDefinition(
        defineProject(
          <Project id="timing" version="1.0" audioSampleRate={48000}>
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
                at="5f"
                duration="95f"
                src="video.mp4"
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
              >
                <Transform
                  id="fade-video"
                  at="50f"
                  duration="20f"
                  fill="none"
                  easing="linear"
                  keyframes={[
                    {
                      offset: 0,
                      translateX: 0,
                      translateY: 0,
                      scaleX: 1,
                      scaleY: 1,
                      rotation: 0,
                      opacity: 1,
                    },
                    {
                      offset: 1,
                      translateX: 0,
                      translateY: 0,
                      scaleX: 1,
                      scaleY: 1,
                      rotation: 0,
                      opacity: 0.5,
                    },
                  ]}
                />
              </Video>
              <Image
                id="a"
                at="23f"
                duration="70f"
                src="a.png"
                fit="stretch"
                x={24}
                y={30}
                width={24}
                height={24}
                layer={1}
              >
                <Transform
                  id="move"
                  at="5f"
                  duration="60f"
                  fill="both"
                  easing="linear"
                  keyframes={[
                    {
                      offset: 0,
                      translateX: -15,
                      translateY: 0,
                      scaleX: 0.6,
                      scaleY: 1,
                      rotation: 0,
                      opacity: 0.2,
                    },
                    {
                      offset: 1,
                      translateX: 20,
                      translateY: 0,
                      scaleX: 1.2,
                      scaleY: 1,
                      rotation: 0,
                      opacity: 0.9,
                    },
                  ]}
                />
              </Image>
            </Timeline>
          </Project>,
        ),
      ),
      { projectDir: root, validateAssets: false },
    );
    const direct = join(root, "direct.mov");
    await executeFfmpegPlan(
      project,
      new Map(),
      direct,
      root,
      { output: direct, ffmpegThreads: 1 },
      new Map(),
      "module",
    );
    const incremental = await render(
      project,
      root,
      "incremental",
      new Map(),
      "module",
      3,
    );
    const expected = await pixels(direct, "rgba");
    const actual = await pixels(incremental.output, "rgba");
    expect(actual.length).toBe(100 * 64 * 64 * 4);
    const mismatches = Array.from({ length: 100 }, (_, frame) => {
      let count = 0;
      let maximum = 0;
      const channels = [0, 0, 0, 0];
      for (
        let offset = frame * 64 * 64 * 4;
        offset < (frame + 1) * 64 * 64 * 4;
        offset++
      )
        if (actual[offset] !== expected[offset]) {
          count++;
          maximum = Math.max(
            maximum,
            Math.abs(actual[offset]! - expected[offset]!),
          );
          channels[offset % 4] = channels[offset % 4]! + 1;
        }
      return { frame, count, maximum, channels };
    }).filter((entry) => entry.count > 0);
    expect(mismatches).toEqual([]);
    const pcm = await command([
      "ffmpeg",
      "-v",
      "error",
      "-i",
      incremental.output,
      "-vn",
      "-f",
      "s16le",
      "pipe:1",
    ]);
    expect(pcm.length / 4).toBe(160160);
    // Final H.264 output also retains exact rational-FPS timestamps.
    const finalDirect = join(root, "direct-final.mov");
    await executeFfmpegPlan(project, new Map(), finalDirect, root, {
      output: finalDirect,
      ffmpegThreads: 1,
      crf: 0,
      preset: "ultrafast",
      videoEncoder: "libx264",
    });
    const finalIncremental = await render(
      project,
      root,
      "incremental-final",
      new Map(),
      "final",
      3,
    );
    const finalPixels = await pixels(finalIncremental.output);
    expect(finalPixels.length).toBe(100 * 64 * 64 * 3);
    expect(finalPixels).toEqual(await pixels(finalDirect));
  },
  60_000,
);

integration(
  "音频修改保留视频内容身份，透明嵌套模块输出保持一致",
  async () => {
    const root = await directory();
    await image(root, "a", "red");
    const child = compileProjectDeclaration(
      serializeProjectDefinition(
        defineProject(
          <Project id="child" version="1.0" audioSampleRate={48000}>
            <Canvas
              width={64}
              height={64}
              fps={10}
              background="#000000"
              colorSpace="sRGB"
            />
            <Timeline>
              <Image
                id="a"
                at="0f"
                duration="38f"
                src="a.png"
                fit="stretch"
                width={64}
                height={64}
                x={32}
                y={32}
                layer={0}
                opacity={0.5}
              />
            </Timeline>
          </Project>,
        ),
      ),
      { projectDir: root, validateAssets: false },
    );
    const modulePath = join(root, "module.mov");
    await executeFfmpegPlan(
      child,
      new Map(),
      modulePath,
      root,
      { output: modulePath, ffmpegThreads: 1 },
      new Map(),
      "module",
    );
    const parent = {
      ...child,
      nodes: [],
      totalFrames: 50,
      sourcePath: join(root, "main.tsx"),
    };
    const scene: SceneNode = {
      id: "scene",
      kind: "scene",
      enabled: true,
      preview: false,
      declarationOrder: 0,
      startFrame: 3,
      endFrame: 41,
      durationFrames: 38,
      offsetFrames: 0,
      src: ".",
      sourcePath: "scene.tsx",
      moduleDir: root,
      sceneDir: root,
      rawDurationFrames: 38,
      inFrame: 0,
      outFrame: 38,
      layer: 0,
      opacity: 0.8,
      blend: "screen",
      audio: true,
      volume: 1,
      overflow: "clip",
      project: child,
    };
    parent.sceneNodes = [scene];
    const units = new Map([
      [
        "scene",
        {
          nodeId: "scene",
          moduleKind: "scene" as const,
          path: modulePath,
          contentKey: "fixture",
          unitKey: "fixture",
        },
      ],
    ]);
    const cold = await render(parent, root, "cold", units, "module", 3);
    const direct = join(root, "direct.mov");
    await executeFfmpegPlan(
      parent,
      new Map(),
      direct,
      root,
      { output: direct, ffmpegThreads: 1 },
      units,
      "module",
    );
    expect(await pixels(cold.output, "rgba")).toEqual(
      await pixels(direct, "rgba"),
    );
    scene.volume = 0.5;
    const changed = await render(parent, root, "changed", units, "module", 3);
    expect(changed.summary).toMatchObject({
      reusedFrames: 0,
      renderedFrames: 50,
      audioReused: false,
    });
    expect(changed.videoKey).toBe(cold.videoKey);
    expect(changed.audioKey).not.toBe(cold.audioKey);
  },
  60_000,
);

projectIntegration(
  "真实 Scene 工程复用上次成片，修改后只重绘相关区间",
  async () => {
    const root = await realpath(await directory());
    const scene = join(root, "scenes/clip");
    await mkdir(scene, { recursive: true });
    await image(scene, "a", "red");
    await image(scene, "b", "green");
    await image(scene, "c", "blue");
    const childSource = `import { Canvas, defineProject, Image, Project, Timeline } from "@fourier-video/sdk/project";
    export default defineProject(<Project id="child" version="1.0" audioSampleRate={48000}>
      <Canvas width={64} height={64} fps={10} background="#000000" colorSpace="sRGB" />
      <Timeline>${["a", "b", "c"].map((id, i) => `<Image id="${id}" at="${i * 20}f" duration="20f" src="${id}.png" fit="stretch" x={32} y={32} width={64} height={64} layer={0} />`).join("")}</Timeline>
    </Project>);`;
    await Bun.write(join(scene, "main.tsx"), childSource);
    const entry = join(root, "main.tsx");
    await Bun.write(
      entry,
      `import { Canvas, defineProject, Project, Scene, Timeline } from "@fourier-video/sdk/project";
    export default defineProject(<Project id="root" version="1.0" audioSampleRate={48000}>
      <Canvas width={64} height={64} fps={10} background="#000000" colorSpace="sRGB" />
      <Timeline><Scene id="scene" at="0f" src="scenes/clip" /></Timeline>
    </Project>);`,
    );
    const run = async (name: string) => {
      const events: RenderDiagnostic[] = [];
      const result = await renderProject(entry, {
        output: join(root, `${name}.mp4`),
        crf: 0,
        preset: "ultrafast",
        videoEncoder: "libx264",
        fastRenderParallel: 3,
        onDiagnostic(event) {
          events.push(event);
        },
      });
      return {
        result,
        events,
        summaries: events
          .filter((e) => e.scope === "composition/summary")
          .map((e) => e.details),
      };
    };
    const first = await run("first");
    expect(first.summaries).toHaveLength(1);
    await Bun.write(
      join(scene, "main.tsx"),
      `${childSource}\n// Editorial comment only\n`,
    );
    const unchanged = await run("comments");
    expect(unchanged.result.reuse).toBe("output");
    expect(unchanged.summaries).toEqual([
      expect.objectContaining({
        reusedFrames: 60,
        renderedFrames: 0,
        mode: "output",
      }),
    ]);
    await image(scene, "b", "yellow");
    const edited = await run("edited");
    expect(edited.summaries).toEqual([
      expect.objectContaining({
        reusedFrames: 20,
        renderedFrames: 40,
        mode: "partial",
      }),
    ]);
    expect(existsSync(join(root, ".render-cache/composition"))).toBe(false);
    const before = await pixels(first.result.output);
    const after = await pixels(edited.result.output);
    expect(after.slice(0, 20 * 64 * 64 * 3)).toEqual(
      before.slice(0, 20 * 64 * 64 * 3),
    );
    expect(after.slice(40 * 64 * 64 * 3)).toEqual(
      before.slice(40 * 64 * 64 * 3),
    );
  },
  60_000,
);
