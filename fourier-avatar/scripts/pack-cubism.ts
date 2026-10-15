import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { cubismModelReferences } from "../../fourier-sdk/src/avatar.ts";

/** Packs local model3 references into an artifact module, with no runtime network access. */
const [input, destination] = Bun.argv.slice(2);
if (!input || !destination) throw new Error("用法: bun fourier-avatar/scripts/pack-cubism.ts voidavatar.model3.json output-directory");
const entry = await realpath(resolve(input)); const root = dirname(entry); const out = resolve(destination);
const settings = JSON.parse(await readFile(entry, "utf8")); const refs = cubismModelReferences(settings);
const local = async (name: string) => {
  if (isAbsolute(name) || /^[a-z]+:/i.test(name)) throw new Error(`资源必须是相对路径: ${name}`);
  const path = await realpath(resolve(root, name)); const rel = relative(root, path);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(`资源越过模型目录: ${name}`);
  if ((await stat(path)).size > 32 * 1024 * 1024) throw new Error(`资源过大: ${name}`);
  return path;
};
const mocPath = await local(refs.moc); const texturePaths = await Promise.all(refs.textures.map(local));
const moc = await readFile(mocPath);
if (moc.subarray(0, 4).toString() !== "MOC3") throw new Error("MOC3 magic 无效");
// Never overwrite an existing generated module or mix two model exports.
try { await stat(out); throw new Error(`输出目录已存在，请指定新目录: ${out}`); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
await mkdir(out, { recursive: true });
const assets = [];
for (const [i, source] of texturePaths.entries()) {
  const file = `texture-${i}.png`; await copyFile(source, resolve(out, file));
  assets.push({ file, sha256: createHash("sha256").update(await readFile(source)).digest("hex") });
}
await writeFile(resolve(out, "moc.json"), JSON.stringify({ base64: moc.toString("base64") }));
await writeFile(resolve(out, "model.ts"), refs.textures.map((_, i) => `import texture${i} from "./texture-${i}.png";`).join("\n") + `
import moc from "./moc.json";
import { createCubismAvatar, decodeAvatarMoc, type CubismCore } from "@fourier-video/sdk/avatar";
export function createVoidavatarCubism(core: CubismCore) {
  return createCubismAvatar({ core, moc: decodeAvatarMoc(moc.base64), textures: [${refs.textures.map((_, i) => `texture${i}`).join(", ")}], parameterMap: { MouthOpen: null, MouthForm: null } });
}
`);
await writeFile(resolve(out, "provenance.json"), JSON.stringify({ model: input, mocSha256: createHash("sha256").update(moc).digest("hex"), assets, core: "Caller supplies licensed Cubism Core for Web; not bundled", animation: "Fourier semantic timeline; model3 motion/physics references are not implicitly played" }, null, 2) + "\n");
console.log(`已打包 ${out}；通过 createVoidavatarCubism(core) 接入官方 Core。`);
