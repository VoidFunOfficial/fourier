import { copyFile, mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  type RenderMethod,
  resolveFastRenderSpeed,
  resolvePreviewFps,
} from "../src/render-profile.ts";

const { values } = parseArgs({
  options: {
    output: { type: "string" },
    frames: { type: "string", default: "180" },
    width: { type: "string", default: "1920" },
    height: { type: "string", default: "1080" },
    fps: { type: "string", default: "30" },
    iterations: { type: "string", default: "1" },
    "render-method": { type: "string", default: "fast" },
    "preview-fps": { type: "string" },
  },
});
const number = (name: "frames" | "width" | "height" | "fps" | "iterations") => {
  const value = Number(values[name]);
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new Error(`${name} must be a positive integer`);
  return value;
};
const frames = number("frames"),
  width = number("width"),
  height = number("height"),
  fps = number("fps");
const iterations = number("iterations");
const candidate = values["render-method"];
if (candidate !== "fast" && candidate !== "preview")
  throw new Error("--render-method must be fast or preview");
const fastRenderSpeed =
  candidate === "fast" ? resolveFastRenderSpeed() : undefined;
const previewFps = resolvePreviewFps(
  candidate,
  values["preview-fps"] === undefined
    ? undefined
    : Number(values["preview-fps"]),
);
let outputDirectory =
  values.output === undefined
    ? await mkdtemp(join(tmpdir(), "fourier-fast-benchmark-"))
    : resolve(values.output);
await mkdir(outputDirectory, { recursive: true });
outputDirectory = await realpath(outputDirectory);
const measurements: Array<{
  iteration: number;
  renderMethod: RenderMethod;
  fastRender: boolean;
  elapsedMs: number;
  output: string;
  stream: Record<string, unknown>;
  diagnostics: unknown[];
}> = [];
for (let iteration = 0; iteration < iterations; iteration++) {
  // Alternate order; separate source roots give both modes cold visual/module caches.
  const methods: RenderMethod[] = ["deterministic", candidate];
  for (const renderMethod of iteration % 2 ? methods.reverse() : methods) {
    const directory = join(outputDirectory, `${iteration + 1}-${renderMethod}`);
    await mkdir(directory, { recursive: true });
    await copyFile(
      new URL("./fixtures/components/FastRenderPanel.tsx", import.meta.url),
      join(directory, "Panel.tsx"),
    );
    await Bun.write(
      join(directory, "main.tsx"),
      `
import { Canvas, defineProject, Project, ReactLayer, Timeline } from "@fourier-video/sdk/project";
export default defineProject(<Project id="fast-benchmark" version="1.0" audioSampleRate={48000}>
  <Canvas width={${width}} height={${height}} fps={${fps}} background="#111827" colorSpace="sRGB" />
  <Timeline><ReactLayer id="panel" at="0f" duration="${frames}f" component="Panel.tsx"
    x={${width / 2}} y={${height / 2}} width={${width}} height={${height}} layer={0} /></Timeline>
</Project>);`,
    );
    const output = join(directory, "render.mp4");
    const start = performance.now();
    // Each measurement starts a fresh CLI/browser process, matching a real
    // invocation and isolating Playwright/macOS driver lifetime between runs.
    const child = Bun.spawn(
      [
        process.execPath,
        new URL("../src/cli.ts", import.meta.url).pathname,
        "render",
        join(directory, "main.tsx"),
        "-o",
        output,
        "--ai",
        "--verbose",
        "--render-method",
        renderMethod,
        ...(renderMethod === "preview"
          ? ["--preview-fps", String(previewFps)]
          : []),
        ...(fastRenderSpeed === undefined
          ? []
          : ["--fast-render-speed", String(fastRenderSpeed)]),
        "--preset",
        "ultrafast",
        "--crf",
        "24",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [code, stdout, childError] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const elapsedMs = performance.now() - start;
    await Bun.write(join(directory, "render.jsonl"), stdout);
    if (code !== 0)
      throw new Error(`Render failed: ${childError}\n${stdout.slice(-4000)}`);
    const events = stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const diagnostics = events
      .filter(
        (event) =>
          event.type === "diagnostic" && event.scope?.endsWith("/fast-render"),
      )
      .map((event) => event.details);
    const probeProcess = Bun.spawn(
      [
        "ffprobe",
        "-v",
        "error",
        "-show_entries",
        "stream=codec_type,width,height,avg_frame_rate,nb_frames,duration",
        "-of",
        "json",
        output,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [exit, probe, stderr] = await Promise.all([
      probeProcess.exited,
      new Response(probeProcess.stdout).text(),
      new Response(probeProcess.stderr).text(),
    ]);
    if (exit !== 0) throw new Error(stderr);
    const stream = JSON.parse(probe).streams[0];
    if (
      Number(stream.nb_frames) !== frames ||
      stream.width !== width ||
      stream.height !== height ||
      Math.abs(Number(stream.duration) - frames / fps) > 0.001
    )
      throw new Error(`Unexpected output: ${probe}`);
    const measurement = {
      iteration: iteration + 1,
      renderMethod,
      fastRender: renderMethod === "fast",
      elapsedMs,
      output,
      stream,
      diagnostics,
    };
    measurements.push(measurement);
    console.log(JSON.stringify(measurement));
  }
}
const average = (method: RenderMethod) =>
  measurements
    .filter((entry) => entry.renderMethod === method)
    .reduce((sum, entry) => sum + entry.elapsedMs, 0) / iterations;
const speedup = average("deterministic") / average(candidate);
const report = {
  platform: `${process.platform}-${process.arch}`,
  frames,
  width,
  height,
  fps,
  iterations,
  fastRenderSpeed,
  previewFps,
  preset: "ultrafast",
  cache: "cold, isolated source roots",
  measurements,
  speedup,
  meetsTarget: speedup >= 2,
};
await Bun.write(
  join(outputDirectory, "report.json"),
  JSON.stringify(report, null, 2) + "\n",
);
console.log(
  JSON.stringify({ outputDirectory, speedup, meetsTarget: report.meetsTarget }),
);
