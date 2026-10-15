import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join, relative, sep, basename, extname } from "node:path";
export async function installBuiltin(
  directory: string,
  kind: "font" | "adjustments",
) {
  const source = join(
    import.meta.dir,
    "../builtin",
    kind === "font"
      ? "fonts/NotoSansSC-Regular.otf"
      : "shaders/Adjustments.tsx",
  );
  const content = await readFile(source),
    hash = createHash("sha256").update(content).digest("hex").slice(0, 12);
  const parent = join(directory, kind === "font" ? "assets/fonts" : "shaders");
  await mkdir(parent, { recursive: true });
  const root = await realpath(directory),
    canonical = await realpath(parent),
    rel = relative(root, canonical);
  if (rel === ".." || rel.startsWith(`..${sep}`))
    throw new Error("素材目录超出工程范围");
  const name = `${basename(source, extname(source))}-${hash}${extname(source)}`,
    destination = join(canonical, name);
  try {
    await writeFile(destination, content, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (!Buffer.from(await readFile(destination)).equals(content))
      throw new Error("内置素材与已有文件冲突");
  }
  if (kind === "font") {
    const license = await readFile(
      join(import.meta.dir, "../builtin/fonts/OFL.txt"),
    );
    await writeFile(join(canonical, "NotoSansSC-OFL.txt"), license);
  }
  return {
    path: relative(root, destination).split(sep).join("/"),
    component: name,
  };
}
export async function ffmpeg(args: string[], signal?: AbortSignal) {
  const child = Bun.spawn(["ffmpeg", "-v", "error", "-nostdin", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const abort = () => child.kill();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  try {
    const [output, error, code] = await Promise.all([
      new Response(child.stdout).arrayBuffer(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (signal?.aborted) throw new Error("操作已取消");
    if (code !== 0) throw new Error(error.slice(-800) || "FFmpeg 操作失败");
    return output;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}
