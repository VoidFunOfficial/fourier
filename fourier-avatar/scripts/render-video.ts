import { assertVideoOutputAvailable, defaultVideoOutput, demoHelp, parseDemoArgs, productionOptions } from "./demos.ts";

export async function main(args: readonly string[] = Bun.argv.slice(2)): Promise<void> {
  const options = parseDemoArgs("render-video", args);
  if (options.help) { console.log(demoHelp("render-video")); return; }
  const output = options.output ?? defaultVideoOutput(options.demo);
  assertVideoOutputAvailable(output, options.overwrite);
  const { sdkArtifactHost } = await import("../../fourier-sdk/src/artifact-host.ts");
  const result = await sdkArtifactHost.renderVisualArtifactVideo(productionOptions(options.demo), {
    output, overwrite: options.overwrite, background: "#f5f2ed", domPages: 1, crf: 18,
    onProgress(progress) {
      if (progress.frame === 1 || progress.frame % 60 === 0) console.error(`${progress.phase} ${progress.frame}/${progress.totalFrames}`);
    },
  });
  console.log(JSON.stringify(result));
}
if (import.meta.main) await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1;
});
