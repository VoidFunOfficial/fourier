import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, realpath } from "node:fs/promises";
import { arch, cpus, platform, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    output: { type: "string" },
    workers: { type: "string", default: "1,4" },
    frames: { type: "string", default: "120" },
    nodes: { type: "string", default: "4" },
    width: { type: "string", default: "1280" },
    height: { type: "string", default: "720" },
    iterations: { type: "string", default: "1" },
    mode: { type: "string", default: "fast" },
  },
});
const integer = (value: string | undefined): number => {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1)
    throw new Error(`Expected a positive integer, received ${value}`);
  return number;
};
const workers = values.workers!.split(",").map(integer);
const frames = integer(values.frames),
  nodes = integer(values.nodes),
  iterations = integer(values.iterations);
const width = integer(values.width),
  height = integer(values.height);
if (!["fast", "deterministic"].includes(values.mode!))
  throw new Error("mode must be fast or deterministic");
const outputDirectory = resolve(
  values.output ??
    (await mkdtemp(join(tmpdir(), "fourier-parallel-benchmark-"))),
);
await mkdir(outputDirectory, { recursive: true });
const root = await realpath(outputDirectory);
const measurements = [];
for (let iteration = 0; iteration < iterations; iteration++) {
  for (const parallelism of iteration % 2 ? [...workers].reverse() : workers) {
    const directory = join(root, `${iteration + 1}-${parallelism}`);
    if (await Bun.file(join(directory, "main.tsx")).exists())
      throw new Error("Choose a fresh output directory for cold measurements");
    await mkdir(directory, { recursive: true });
    await copyFile(
      new URL("./fixtures/components/FastRenderPanel.tsx", import.meta.url),
      join(directory, "Panel.tsx"),
    );
    await Bun.write(
      join(directory, "main.tsx"),
      `
import { Canvas, defineProject, Project, ReactLayer, Timeline } from "@fourier-video/sdk/project";
export default defineProject(<Project id="parallel-benchmark" version="1.0" audioSampleRate={48000}>
  <Canvas width={${width}} height={${height}} fps={30} background="#111827" colorSpace="sRGB" />
  <Timeline>${Array.from(
    { length: nodes },
    (
      _,
      i,
    ) => `<ReactLayer id="panel${i}" at="${i * frames}f" duration="${frames}f"
    component="Panel.tsx" x={${width / 2}} y={${height / 2}} width={${width}} height={${height}} layer={0} />`,
  ).join("\n")}</Timeline>
</Project>);`,
    );
    for (const cache of ["cold", "warm"] as const) {
      const output = join(directory, `${cache}.mp4`);
      const start = performance.now();
      const stdoutPath = join(directory, `${cache}.jsonl`);
      const stderrPath = join(directory, `${cache}.stderr`);
      const stdoutFile = openSync(stdoutPath, "w"),
        stderrFile = openSync(stderrPath, "w");
      const child = spawn(
        process.execPath,
        [
          new URL("../src/cli.ts", import.meta.url).pathname,
          "render",
          join(directory, "main.tsx"),
          "-o",
          output,
          "--ai",
          "--verbose",
          values.mode === "fast" ? "--fast-render" : "--no-fast-render",
          "--fast-render-speed",
          "4",
          "--fast-render-para",
          String(parallelism),
          "--preset",
          "ultrafast",
          "--crf",
          "24",
        ],
        { stdio: ["ignore", stdoutFile, stderrFile] },
      );
      closeSync(stdoutFile);
      closeSync(stderrFile);
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      const [stdout, stderr] = await Promise.all([
        Bun.file(stdoutPath).text(),
        Bun.file(stderrPath).text(),
      ]);
      const elapsedMs = performance.now() - start;
      if (code !== 0) throw new Error(`${stderr}\n${stdout.slice(-4000)}`);
      const events = stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const probe = Bun.spawn(
        [
          "ffprobe",
          "-v",
          "error",
          "-select_streams",
          "v:0",
          "-show_entries",
          "stream=nb_frames,width,height,avg_frame_rate,duration",
          "-of",
          "json",
          output,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [probeCode, json, probeError] = await Promise.all([
        probe.exited,
        new Response(probe.stdout).text(),
        new Response(probe.stderr).text(),
      ]);
      if (probeCode !== 0) throw new Error(probeError);
      const stream = JSON.parse(json).streams[0];
      if (
        Number(stream.nb_frames) !== frames * nodes ||
        stream.width !== width ||
        stream.height !== height ||
        stream.avg_frame_rate !== "30/1" ||
        Math.abs(Number(stream.duration) - (frames * nodes) / 30) > 0.001
      )
        throw new Error(`Invalid output: ${json}`);
      const summary = events.find(
        (event) => event.scope === "composition/summary",
      )?.details;
      if (
        summary?.mode !== (cache === "warm" ? "output" : "streaming") ||
        summary?.persistentMedia !== false
      ) {
        throw new Error(
          "Expected streamed cold export and verified whole-output warm reuse",
        );
      }
      if (cache === "warm" && summary?.renderedFrames !== 0) {
        throw new Error("Warm export resampled frames");
      }
      const capture = events
        .filter((event) => event.scope?.endsWith("/fast-render"))
        .map((event) => event.details);
      const parallel = events.find(
        (event) => event.scope === "render/parallel",
      )?.details;
      const entry = {
        iteration: iteration + 1,
        workers: parallelism,
        cache,
        elapsedMs,
        stream,
        summary,
        capture,
        parallel,
      };
      measurements.push(entry);
      console.log(JSON.stringify(entry));
    }
  }
}
await Bun.write(
  join(root, "report.json"),
  JSON.stringify(
    {
      mode: values.mode,
      frames,
      nodes,
      width,
      height,
      environment: {
        platform: platform(),
        arch: arch(),
        cpu: cpus()[0]?.model,
        logicalCpus: cpus().length,
        bun: Bun.version,
        secureExecution: process.env.FOURIER_SECURE_EXECUTION ?? "default",
        fastRenderSpeed: 4,
      },
      cache: "isolated source roots per cold measurement",
      measurements,
    },
    null,
    2,
  ) + "\n",
);
console.log(JSON.stringify({ outputDirectory: root }));
