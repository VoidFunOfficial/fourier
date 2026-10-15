import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { CUBISM_CORE_FILENAME, CUBISM_CORE_SHA256 } from "../../fourier-core/src/cubism-assets.ts";

const license = "https://www.live2d.com/en/sdk/download/web/";
if (!Bun.argv.includes("--accept-license")) {
  throw new Error(`请阅读并同意 Live2D 软件许可后，以 --accept-license 运行。${license}`);
}
const root = resolve(import.meta.dir, "../../.fourier/cubism");
const file = resolve(root, CUBISM_CORE_FILENAME);
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
let existing: Buffer | undefined;
try { existing = await readFile(file); } catch { /* First installation. */ }
if (existing && sha(existing) === CUBISM_CORE_SHA256) {
  console.log(`Cubism Core 已就绪：${file}`);
} else {
  const url = "https://cubism.live2d.com/sdk-web/core/06/live2dcubismcore.min.js";
  const response = await fetch(url);
  if (!response.ok) throw new Error(`官方下载失败：HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (sha(bytes) !== CUBISM_CORE_SHA256) throw new Error("官方 Core 内容与固定版本校验不一致；请先审查新版运行库");
  await mkdir(root, { recursive: true });
  await writeFile(resolve(root, ".gitignore"), "*\n");
  await writeFile(`${file}.tmp`, bytes); await rename(`${file}.tmp`, file);
  await writeFile(resolve(root, "provenance.json"), JSON.stringify({ url, sha256: sha(bytes), license, family: "Cubism 5.3" }, null, 2) + "\n");
  console.log(`Cubism Core 已安装：${file}`);
}
