import { createHash } from "node:crypto";
import {
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import ts from "typescript";
import type { AuthorPatch } from "../author/patches.ts";

const MARKER = "// Fourier Cut integration v1";
const APPLY = "__fourierCutApplyV1";
const EDITS = "__fourierCutEditsV1";
export const hash = (text: string): string =>
  createHash("sha256").update(text).digest("hex");

function parsed(source: string) {
  return ts.createSourceFile(
    "main.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
}

/** A stable disk revision, independent of Core's per-execution bundle fingerprint. */
export async function sourceRevision(
  sourcePath: string,
  additionalEntries: readonly string[] = [],
): Promise<string> {
  const root = await realpath(dirname(sourcePath));
  const files = new Map<string, string>();
  async function visit(path: string): Promise<void> {
    const canonical = await realpath(path);
    const local = relative(root, canonical);
    if (local === ".." || local.startsWith(`..${sep}`))
      throw new Error("工程依赖超出模块目录");
    if (files.has(canonical)) return;
    const source = await readFile(canonical, "utf8");
    files.set(canonical, hash(source));
    if (canonical.endsWith(".json")) return;
    for (const statement of parsed(source).statements) {
      if (
        !(
          ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)
        )
      )
        continue;
      const specifier = statement.moduleSpecifier;
      if (
        specifier &&
        ts.isStringLiteral(specifier) &&
        specifier.text.startsWith(".")
      )
        await visit(Bun.resolveSync(specifier.text, dirname(canonical)));
    }
  }
  await visit(sourcePath);
  for (const entry of additionalEntries) await visit(entry);
  return hash(
    JSON.stringify([...files].sort(([a], [b]) => a.localeCompare(b))),
  );
}

export async function readSavedPatches(
  sourcePath: string,
): Promise<AuthorPatch[]> {
  const source = await readFile(sourcePath, "utf8");
  if (!source.includes(MARKER)) return [];
  const declaration = parsed(source).statements.find(
    (node): node is ts.ImportDeclaration =>
      ts.isImportDeclaration(node) && node.importClause?.name?.text === EDITS,
  );
  if (!declaration || !ts.isStringLiteral(declaration.moduleSpecifier))
    throw new Error("Fourier Cut 编辑记录 import 已变化");
  const relative = declaration.moduleSpecifier.text;
  if (!/^\.\/\.fourier-cut\/edits-[a-f0-9]{64}\.json$/.test(relative))
    throw new Error("Fourier Cut 编辑记录路径无效");
  const value: unknown = JSON.parse(
    await readFile(join(dirname(sourcePath), relative), "utf8"),
  );
  if (!Array.isArray(value)) throw new Error("Fourier Cut 编辑记录无效");
  return value as AuthorPatch[];
}

export function integrateSource(source: string, editsPath: string): string {
  const file = parsed(source);
  if (source.includes(MARKER)) {
    const declaration = file.statements.find(
      (node): node is ts.ImportDeclaration =>
        ts.isImportDeclaration(node) && node.importClause?.name?.text === EDITS,
    );
    if (!declaration)
      throw new Error("Fourier Cut 编辑记录 import 已被修改，请重新打开工程");
    return (
      source.slice(0, declaration.moduleSpecifier.getStart(file)) +
      JSON.stringify(editsPath) +
      source.slice(declaration.moduleSpecifier.end)
    );
  }
  if (source.includes(APPLY) || source.includes(EDITS))
    throw new Error("工程含有 Fourier Cut 保留标识符");
  const assignment = file.statements.find(
    (node): node is ts.ExportAssignment =>
      ts.isExportAssignment(node) && !node.isExportEquals,
  );
  if (!assignment)
    throw new Error(
      "保存需要 export default 表达式；请将 re-export 改为本地 import 后 export default",
    );
  const expression = assignment.expression;
  const body =
    source.slice(0, expression.getStart(file)) +
    `${APPLY}((` +
    source.slice(expression.getStart(file), expression.end) +
    `), ${EDITS})` +
    source.slice(expression.end);
  const imports = `${MARKER}\nimport { applyFourierCutEdits as ${APPLY} } from "./.fourier-cut/runtime-v1.js";\nimport ${EDITS} from ${JSON.stringify(editsPath)};\n`;
  const shebangEnd = body.startsWith("#!") ? body.indexOf("\n") + 1 : 0;
  return body.slice(0, shebangEnd) + imports + body.slice(shebangEnd);
}

let runtime: Promise<string> | undefined;
function runtimeSource(): Promise<string> {
  runtime ??= (async () => {
    const result = await Bun.build({
      entrypoints: [join(import.meta.dir, "../author/runtime.ts")],
      target: "browser",
      external: ["@fourier-video/sdk/project", "@fourier-video/sdk/react"],
      minify: false,
    });
    if (!result.success) throw new Error(result.logs.join("\n"));
    return result.outputs[0]!.text();
  })();
  return runtime;
}

/** Versioned side files first, atomic main.tsx pointer last; old source stays recoverable. */
export async function saveProjectEdits(
  sourcePath: string,
  expectedSource: string,
  patches: readonly AuthorPatch[],
  checkDependencies?: () => Promise<void>,
): Promise<string> {
  const folder = join(dirname(sourcePath), ".fourier-cut");
  await mkdir(join(folder, "backups"), { recursive: true });
  const lockPath = join(folder, "save.lock");
  const lock = await Bun.file(lockPath).exists();
  if (lock)
    throw new Error("该工程正由另一个编辑窗口保存（.fourier-cut/save.lock）");
  await writeFile(lockPath, String(process.pid), { flag: "wx" });
  const temporary = `${sourcePath}.cut-${crypto.randomUUID()}.tmp`;
  try {
    const current = await readFile(sourcePath, "utf8");
    if (current !== expectedSource)
      throw new Error("源码已被外部修改，请重新打开工程后再保存");
    const json = `${JSON.stringify(patches, null, 2)}\n`;
    const editsName = `edits-${hash(json)}.json`;
    const next = integrateSource(current, `./.fourier-cut/${editsName}`);
    await writeFile(join(folder, editsName), json);
    const runtimePath = join(folder, "runtime-v1.js");
    const generated = await runtimeSource();
    if (
      (await Bun.file(runtimePath).exists()) &&
      (await Bun.file(runtimePath).text()) !== generated
    )
      throw new Error("工程内的 Fourier Cut runtime 已被修改，保存已停止");
    await writeFile(runtimePath, generated);
    await writeFile(
      join(folder, "backups", `main-${hash(current)}.tsx`),
      current,
    );
    await writeFile(temporary, next);
    await checkDependencies?.();
    if ((await readFile(sourcePath, "utf8")) !== current)
      throw new Error("保存期间源码发生变化，已停止写入");
    await rename(temporary, sourcePath);
    return next;
  } finally {
    await rm(temporary, { force: true });
    await rm(lockPath, { force: true });
  }
}
