import { spawnRenderProcess } from "@fourier-video/core/timeline";
import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderProject } from "../src/renderer.ts";
import type { RenderDiagnostic } from "../src/types.ts";

const integration = Bun.env.RUN_DOM_TESTS === "1" && Bun.env.RUN_FFMPEG_TESTS === "1" ? test : test.skip;

integration("多个 Scene、React、Motion、Shader 共享并发资源，采样与编码重叠且缓存完整复用", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "fourier-parallel-pipeline-")));
  const canvas = '<Canvas width={64} height={64} fps={30} background="#102040" colorSpace="sRGB" />';
  try {
    await mkdir(join(root, "motions")); await mkdir(join(root, "shaders"));
    await copyFile(join(import.meta.dir, "components/DomTimelinePanel.tsx"), join(root, "Panel.tsx"));
    await copyFile(join(import.meta.dir, "components/DomMotion.tsx"), join(root, "motions/Motion.tsx"));
    await Bun.write(join(root, "shaders/Tint.tsx"), `
      import { defineFourierShader, defineShader } from "@fourier-video/sdk";
      export default defineShader({ name:"Tint", schema:{}, shader:defineFourierShader({ name:"Tint",
        fragmentShader:"in vec2 vUv; out vec4 fragColor; void main(){ vec4 s=texture(uFourierSource,vUv); fragColor=vec4(s.bgr,s.a); }" }),
        designPreview:()=>({ props:{}, subject:"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E",
          composition:{width:64,height:64,durationSeconds:1} }) });`);
    for (const id of ["a", "b"]) {
      const directory = join(root, "scenes", id); await mkdir(directory, { recursive: true });
      await copyFile(join(root, "Panel.tsx"), join(directory, "Panel.tsx"));
      await Bun.write(join(directory, "main.tsx"), `
        import { Canvas, defineProject, Project, ReactLayer, Timeline } from "@fourier-video/sdk/project";
        export default defineProject(<Project id="scene-${id}" version="1.0" audioSampleRate={48000}>${canvas}
          <Timeline><ReactLayer id="nested-${id}" at="0f" duration="30f" component="Panel.tsx"
            x={32} y={32} width={64} height={64} layer={0} /></Timeline></Project>);`);
    }
    const entry = join(root, "main.tsx");
    await Bun.write(entry, `
      import { Canvas, defineProject, Motion, Project, ReactLayer, Scene, Shader, Timeline } from "@fourier-video/sdk/project";
      export default defineProject(<Project id="pipeline" version="1.0" audioSampleRate={48000}>${canvas}<Timeline>
        <ReactLayer id="plain" at="0f" duration="30f" component="Panel.tsx" x={32} y={32} width={64} height={64} layer={0} />
        <ReactLayer id="effect" at="30f" duration="30f" component="Panel.tsx" x={32} y={32} width={64} height={64} layer={0}>
          <Motion id="motion" at="0f" duration="30f" fill="both" component="Motion.tsx" />
          <Shader id="tint" at="0f" duration="30f" fill="both" component="Tint.tsx" layer={10} />
        </ReactLayer>
        <Scene id="a" at="60f" src="scenes/a" /><Scene id="b" at="90f" src="scenes/b" />
      </Timeline></Project>);`);
    const run = async (name: string, fastRender: boolean) => {
      const events: RenderDiagnostic[] = [];
      const result = await renderProject(entry, { output: join(root, `${name}.mp4`), fastRender,
        fastRenderParallel: 4, preset: "ultrafast", signal: AbortSignal.timeout(25_000),
        onDiagnostic: (event) => { events.push(event); } });
      expect(result.totalFrames).toBe(120);
      const concurrency = events.find((event) => event.scope === "render/parallel")?.details;
      expect(concurrency).toMatchObject({ workers: 4, activeEncoders: 0 });
      expect(Number(concurrency?.peakEncoders)).toBeLessThanOrEqual(4);
      expect(Number(concurrency?.peakEncoders)).toBeGreaterThanOrEqual(name.endsWith("warm") ? 1 : 2);
      return { result, events };
    };
    for (const fast of [true, false]) {
      const cold = await run(fast ? "fast" : "exact", fast);
      const streamStart = cold.events.findIndex((event) => event.scope.endsWith("/stream") && event.status === "start");
      const sampleEnd = cold.events.findIndex((event) => /^visual\/react\/[^/]+$/.test(event.scope) && event.status === "complete");
      expect(streamStart).toBeGreaterThan(-1);
      expect(streamStart).toBeLessThan(sampleEnd);
      expect(cold.events.some((event) => event.scope === "visual-cache/effect/stream" && event.status === "complete")).toBe(true);
      const warm = await run(fast ? "fast-warm" : "exact-warm", fast);
      expect(warm.events.some((event) => event.scope.endsWith("/stream"))).toBe(false);
      expect(warm.events.filter((event) => event.scope === "composition/summary").map((event) => event.details))
        .toEqual([expect.objectContaining({ mode: "continuous", reusedFrames: 0, renderedFrames: 120, audioReused: false, persistentMedia: false })]);
      const probe = await spawnRenderProcess(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
        "stream=nb_frames,duration", "-of", "json", cold.result.output], { stdout: "pipe", stderr: "pipe" });
      const [code, json] = await Promise.all([probe.exited, new Response(probe.stdout).json(), new Response(probe.stderr).text()]);
      expect(code).toBe(0);
      expect(json.streams[0]).toMatchObject({ nb_frames: "120", duration: "4.000000" });
    }
  } finally { await rm(root, { recursive: true, force: true }); }
}, 90_000);
