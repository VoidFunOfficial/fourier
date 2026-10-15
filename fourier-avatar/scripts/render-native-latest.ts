import { resolve } from "node:path";
import { sdkArtifactHost } from "../../fourier-sdk/src/artifact-host.ts";

const sourceRoot = resolve(import.meta.dir, "../../fourier-sdk");
const output = Bun.argv[2];
if (!output?.endsWith(".mp4")) throw new Error("Provide an output .mp4 path.");
const result = await sdkArtifactHost.renderVisualArtifactVideo({
  entryPath: resolve(sourceRoot, "example/VoidAvatarNativeLatest.tsx"), sourceRoot, resourceRoots: [sourceRoot],
  mode: "production", props: {}, composition: { width: 1920, height: 1080, fps: 60, durationInFrames: 1800 },
}, { output: resolve(output), overwrite: false, background: "#f5f2ed", domPages: 1, crf: 18,
  onProgress(progress) {
    if (progress.frame === 1 || progress.frame % 120 === 0) console.error(`${progress.phase} ${progress.frame}/${progress.totalFrames}`);
  },
});
console.log(JSON.stringify(result));
