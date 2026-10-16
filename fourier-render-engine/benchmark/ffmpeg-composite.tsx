import { mkdir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Resvg } from "@resvg/resvg-js";
import { Canvas, defineProject, Image, Project, serializeProjectDefinition, Timeline, Video } from "@fourier-video/sdk/project";
import { compileProjectDeclaration } from "../src/project-compiler.ts";
import { buildFfmpegPlan } from "../src/ffmpeg.ts";

const { values } = parseArgs({ args: process.argv.slice(2), options: {
  directory: { type: "string", default: "output/ffmpeg-composite-benchmark" },
  iterations: { type: "string", default: "3" },
  scale: { type: "string", default: "1" },
  frames: { type: "string", default: "360" },
  "no-hardware": { type: "boolean", default: false },
} });
const directory = resolve(values.directory!);
const iterations = Number(values.iterations);
const scale = Number(values.scale);
const frames = Number(values.frames);
if (![iterations, scale, frames].every(Number.isInteger) || iterations < 1 || iterations > 10 ||
  ![1, 2].includes(scale) || frames < 60 || frames > 3600) throw new Error("iterations: 1–10; scale: 1 or 2; frames: 60–3600");
const width = 1920 * scale;
const height = 1080 * scale;
const includeHardware = !values["no-hardware"] && process.platform === "darwin" && process.arch === "arm64";
await mkdir(directory, { recursive: true });
async function run(args: string[]) {
  const started = performance.now();
  const child = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(stderr);
  return { elapsedMs: performance.now() - started, stdout, stderr };
}
const source = join(directory, `source-${width}x${height}-${frames}.mp4`);
if (!await Bun.file(source).exists()) {
  await run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", `testsrc2=s=${width}x${height}:r=30`, "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", String(frames / 30), "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18", "-c:a", "aac", source]);
}
const cards = ["#5daaff", "#ff617d", "#6ae5aa", "#a78bfa"];
for (const [index, fill] of cards.entries()) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="720" height="460"><defs><linearGradient id="g"><stop stop-color="${fill}"/><stop offset="1" stop-color="#172033"/></linearGradient></defs><rect x="8" y="8" width="704" height="444" rx="32" fill="url(#g)" fill-opacity="0.86"/><circle cx="360" cy="230" r="128" fill="#fff" fill-opacity="0.3"/><path d="M60 350 L220 110 L430 300 L640 90" stroke="white" stroke-width="9" fill="none"/></svg>`;
  await Bun.write(join(directory, `card-${index}.png`), new Resvg(svg, { fitTo: { mode: "width", value: 720 * scale } }).render().asPng());
}
const project = compileProjectDeclaration(serializeProjectDefinition(defineProject(
  <Project id="ffmpeg-m5pro" version="1.0" audioSampleRate={48000}>
    <Canvas width={width} height={height} fps={30} background="#142034" colorSpace="sRGB" />
    <Timeline>
      <Video id="background" at="0f" duration={`${frames}f`} src={basename(source)} sourceIn="0f" rate={1} fit="stretch" audio x={width / 2} y={height / 2} width={width} height={height} layer={0} />
      {cards.map((_, i) => <Image key={i} id={`card-${i}`} at={`${i * 10}f`} duration={`${frames - i * 10}f`} src={`card-${i}.png`} fit="stretch" opacity={0.72 + i * 0.06} x={(460 + i % 2 * 980) * scale} y={(280 + Math.floor(i / 2) * 520) * scale} width={720 * scale} height={460 * scale} layer={i + 1} />)}
    </Timeline>
  </Project>
)), { projectDir: directory, validateAssets: false });
await Bun.write(join(directory, "project.json"), JSON.stringify(project));
const variants = ["legacy", "optimized-software", ...(includeHardware ? ["optimized-hardware"] : [])];
const measurements: Array<{ variant: string; iteration: number; elapsedMs: number; output: string; probe: any }> = [];
const plans: Record<string, { args: string[]; graph: string }> = {};
for (let iteration = 1; iteration <= iterations; iteration++) {
  const order = iteration % 2 ? variants : [...variants].reverse();
  for (const variant of order) {
    const output = join(directory, `${iteration}-${variant}.mp4`);
    const plan = buildFfmpegPlan(project, new Map(), output, {
      output, videoEncoder: variant === "optimized-hardware" ? "h264_videotoolbox" : "libx264",
      ...(variant === "legacy" ? { ffmpegThreads: 0 } : {}),
    });
    // Reconstruct the original graph for this fixed fixture, without keeping a
    // second compositor in production. Both software runs use medium / CRF 18.
    const graph = variant === "legacy" ? plan.filterGraph
      .replace(/lut=a='val\*\(([0-9.]+)\)'/g, "geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*($1)'")
      .replaceAll("format=yuva420p", "format=rgba")
      .replace("format=yuv420p[vout]", "format=yuv444p[vout]") : plan.filterGraph;
    const filter = join(directory, `${variant}.filter.txt`);
    await Bun.write(filter, graph);
    const args = plan.args.map((arg) => arg === "__FILTER_SCRIPT__" ? filter : arg);
    args[args.length - 1] = output;
    plans[variant] = { args, graph };
    const result = await run(["ffmpeg", ...args]);
    const probe = JSON.parse((await run(["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,width,height,avg_frame_rate,nb_frames,duration,pix_fmt:format=size", "-of", "json", output])).stdout);
    const video = probe.streams.find((stream: any) => stream.codec_type === "video");
    const audio = probe.streams.find((stream: any) => stream.codec_type === "audio");
    if (Number(video?.nb_frames) !== frames || video.width !== width || video.height !== height ||
      video.avg_frame_rate !== "30/1" || Math.abs(Number(video.duration) - frames / 30) > 0.001 ||
      !audio || Math.abs(Number(audio.duration) - frames / 30) > 0.05) throw new Error(`Output validation failed: ${output}`);
    measurements.push({ variant, iteration, elapsedMs: result.elapsedMs, output, probe });
    console.log(JSON.stringify({ variant, iteration, elapsedMs: result.elapsedMs }));
  }
}
const averages = Object.fromEntries(variants.map((variant) => [variant,
  measurements.filter((row) => row.variant === variant).reduce((sum, row) => sum + row.elapsedMs, 0) / iterations]));
const report = {
  platform: `${process.platform}-${process.arch}`, width, height, fps: 30, frames, iterations,
  softwareEncoding: { encoder: "libx264", preset: "medium", crf: 18 },
  hardwareEncoding: includeHardware ? { encoder: "h264_videotoolbox", quality: 75 } : null,
  timing: "Fresh FFmpeg process per sample, including startup/flush; excludes fixture generation and browser rendering. Alternating order, no dropped or repeated output frames.",
  averagesMs: averages,
  speedup: Object.fromEntries(variants.slice(1).map((variant) => [variant, averages.legacy! / averages[variant]!])),
  measurements, plans,
};
await Bun.write(join(directory, "report.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ averagesMs: report.averagesMs, speedup: report.speedup, report: join(directory, "report.json") }));
