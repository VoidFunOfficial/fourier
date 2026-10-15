import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { RenderVisualArtifactVideoResult } from "../../fourier-core/src/artifact-video-renderer.ts";
import { assertVideoOutputAvailable, defaultVideoOutput, demoFps, demoHelp, demoPrefix, demos, parseDemoArgs, productionOptions, renderWorkerArgs, verificationRoot } from "./demos.ts";

function videoResult(value: unknown): RenderVisualArtifactVideoResult {
  if (value === null || typeof value !== "object") throw new Error("视频子进程未返回有效结果。");
  const result = value as Record<string, unknown>;
  for (const key of ["output", "snapshotId", "sha256"]) if (typeof result[key] !== "string") throw new Error(`视频结果缺少 ${key}。`);
  for (const key of ["width", "height", "fps", "totalFrames", "durationSeconds", "byteLength"]) if (typeof result[key] !== "number" || !Number.isFinite(result[key]) || result[key] <= 0) throw new Error(`视频结果的 ${key} 无效。`);
  return result as unknown as RenderVisualArtifactVideoResult;
}

export async function main(args: readonly string[] = Bun.argv.slice(2)): Promise<void> {
  const options = parseDemoArgs("verify", args);
  if (options.help) { console.log(demoHelp("verify")); return; }
  if (options.video) assertVideoOutputAvailable(options.output ?? defaultVideoOutput(options.demo), options.overwrite);
  const { sdkArtifactHost } = await import("../../fourier-sdk/src/artifact-host.ts");
  const { CUBISM_CORE_SHA256 } = await import("../../fourier-core/src/cubism-assets.ts");
  const compiled = await sdkArtifactHost.compileVisualArtifact(productionOptions(options.demo));
  const frames = demos[options.demo].frames;
  const prefix = demoPrefix(options.demo);
  const samples: { frame: number; file: string; sha256: string }[] = [];
  await mkdir(verificationRoot, { recursive: true });
  const runtime = sdkArtifactHost.createTimelineRuntime();
  try {
    const instance = await runtime.open(compiled);
    try {
      for (const frame of frames) {
        const sample = await instance.sample({ time: { numerator: frame, denominator: demoFps } });
        const file = `${prefix}-frame-${frame}.png`;
        await writeFile(resolve(verificationRoot, file), sample.png);
        samples.push({ frame, file, sha256: sample.sha256 });
      }
      for (const expected of samples.toReversed()) {
        const sample = await instance.sample({ time: { numerator: expected.frame, denominator: demoFps } });
        if (sample.sha256 !== expected.sha256) throw new Error(`${options.demo} 在第 ${expected.frame} 帧反序采样结果不一致。`);
      }
    } finally { await instance.close(); }
  } finally { await runtime.close(); }
  // Reuse the production renderer in a fresh process after all screenshot resources close.
  let video: RenderVisualArtifactVideoResult | undefined;
  if (options.video) {
    const worker = Bun.spawn([...renderWorkerArgs(options)], { stdout: "pipe", stderr: "inherit", stdin: "ignore" });
    const [exitCode, result] = await Promise.all([worker.exited, new Response(worker.stdout).text()]);
    if (exitCode !== 0) throw new Error(`视频导出失败，退出码 ${exitCode}。`);
    video = videoResult(JSON.parse(result));
  }
  const verification = {
    demo: options.demo, mode: "production", snapshotId: compiled.snapshotId, composition: compiled.composition,
    backend: "cubism-native-head-with-fourier-secondary-rig", coreSha256: CUBISM_CORE_SHA256,
    nativeCubismBindings: ["ParamAngleX", "ParamAngleY", "Param_Angle_Rotation2"],
    secondaryMotion: "Fourier body, painted eyes and brows, hair, shoulder-pinned sleeves, hand props and cat motion",
    deterministic: true, determinismOrder: "forward then reverse", frames: samples,
    video: video ?? "not requested",
  };
  await writeFile(resolve(verificationRoot, `${prefix}-verification.json`), JSON.stringify(verification, null, 2) + "\n");
  console.log(JSON.stringify(verification, null, 2));
}
if (import.meta.main) await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1;
});
