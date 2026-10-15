import { buildUI } from "../src/ui/build.ts";
import { mkdir, copyFile } from "node:fs/promises";
import { join } from "node:path";
const root = join(import.meta.dir, "..");
await mkdir(join(root, "dist"), { recursive: true });
const result = await buildUI(join(root, "dist"), true);
if (!result.success) throw new Error(result.logs.join("\n"));
await Bun.write(
  join(root, "dist/index.html"),
  Bun.file(join(root, "src/ui/index.html")),
);
for (const name of [
  "ort-wasm-simd-threaded.jsep.mjs",
  "ort-wasm-simd-threaded.jsep.wasm",
]) {
  await copyFile(
    join(root, "vendor/transformers", name),
    join(root, "dist", name),
  );
}
console.log(
  `Fourier Cut UI: ${result.outputs.map((output) => `${output.path} (${output.size} bytes)`).join(", ")}`,
);
