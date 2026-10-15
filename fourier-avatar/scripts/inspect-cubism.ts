import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { cubismAssetFiles, cubismCoreModuleSource, CUBISM_CORE_SHA256 } from "../../fourier-core/src/cubism-assets.ts";
import type { CubismCore } from "../../fourier-sdk/src/avatar.ts";

const [input, output] = Bun.argv.slice(2);
if (!input) throw new Error("用法: bun fourier-avatar/scripts/inspect-cubism.ts model.moc3 [report.json]");
const files = await cubismAssetFiles(resolve(input));
// Executes only the hash-verified official runtime. The model is binary data.
const module = await cubismCoreModuleSource();
const core: CubismCore = await runInNewContext(module.replace("export function createCore", "function createCore") + "\ncreateCore();", { console: { log() {}, warn() {}, error() {} }, atob });
const bytes = await readFile(files.moc);
const moc = core.Moc.fromArrayBuffer(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), true);
if (!moc) throw new Error("官方 Core 拒绝此 MOC3");
const model = core.Model.fromMoc(moc);
if (!model) { moc._release(); throw new Error("Cubism 模型创建失败"); }
try {
  const defaults = new Float32Array(model.parameters.defaultValues);
  const sample = () => {
    model.drawables.resetDynamicFlags(); model.update();
    const d = model.drawables;
    return d.ids.map((id, i) => ({ id, opacity: d.opacities[i]!, vertices: Array.from(d.vertexPositions[i]!) }));
  };
  model.parameters.values.set(defaults); const baseline = sample();
  const parameters = model.parameters.ids.map((id, i) => {
    const min = model.parameters.minimumValues[i]!; const max = model.parameters.maximumValues[i]!;
    const affected = new Set<string>();
    for (const fraction of [0, .25, .5, .75, 1]) {
      model.parameters.values.set(defaults); model.parameters.values[i] = min + (max - min) * fraction;
      sample().forEach((d, j) => {
        const base = baseline[j]!;
        if (Math.abs(d.opacity - base.opacity) > 1e-6 || d.vertices.some((n, k) => Math.abs(n - base.vertices[k]!) > 1e-6)) affected.add(d.id);
      });
    }
    return { id, min, max, default: defaults[i], affectedDrawables: [...affected] };
  });
  const c = model.canvasinfo;
  const drawables = baseline.map(d => {
    const xs = d.vertices.filter((_, i) => i % 2 === 0), ys = d.vertices.filter((_, i) => i % 2 === 1);
    return { id: d.id, opacity: d.opacity, bounds: [Math.min(...xs) * c.PixelsPerUnit + c.CanvasOriginX, c.CanvasHeight - (Math.max(...ys) * c.PixelsPerUnit + c.CanvasOriginY), Math.max(...xs) * c.PixelsPerUnit + c.CanvasOriginX, c.CanvasHeight - (Math.min(...ys) * c.PixelsPerUnit + c.CanvasOriginY)] };
  });
  const report = { mocSha256: createHash("sha256").update(bytes).digest("hex"), coreSha256: CUBISM_CORE_SHA256, canvas: [c.CanvasWidth, c.CanvasHeight], textureCount: files.textures.length,
    probe: "Each parameter sampled at 0%, 25%, 50%, 75%, 100% of its range, with other parameters at defaults. Checks vertices and opacity; not an exhaustive motion/combination proof.",
    responsiveParameterCount: parameters.filter(p => p.affectedDrawables.length).length, parameters, drawables };
  const json = JSON.stringify(report, null, 2) + "\n";
  if (output) await writeFile(resolve(output), json);
  console.log(output ? `${output}: ${drawables.length} meshes, ${parameters.length} parameters, ${report.responsiveParameterCount} responsive` : json);
} finally { model.release(); moc._release(); }
