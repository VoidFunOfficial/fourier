import { createHash, randomUUID } from "node:crypto";
import { createReadStream, realpathSync } from "node:fs";
import { mkdir, realpath, rename, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { CacheIndexStore } from "./cache-index-store.ts";
import { fail } from "./errors.ts";

/** Canonical serialization also preserves absent values and array ordering. */
export function stableValue(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") {
    if (typeof value === "bigint") return `${value}n`;
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(stableValue).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, entry]) => `${JSON.stringify(key)}:${stableValue(entry)}`)
    .join(",")}}`;
}

export function contentKey(value: unknown): string {
  return createHash("sha256").update(stableValue(value)).digest("hex");
}

export async function hashFile(
  path: string,
): Promise<{ size: number; sha256: string }> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    const bytes = chunk as Buffer;
    size += bytes.byteLength;
    hash.update(bytes);
  }
  return { size, sha256: hash.digest("hex") };
}

export async function fileStamp(path: string): Promise<string> {
  const value = await stat(path, { bigint: true });
  if (!value.isFile()) throw new Error(`内容索引只接受文件: ${path}`);
  // ctime detects same-size writes even when an editor restores mtime; inode
  // and birthtime detect atomic replacements. Never use size/mtime alone.
  return [
    value.dev,
    value.ino,
    value.size,
    value.mtimeNs,
    value.ctimeNs,
    value.birthtimeNs,
    value.mode,
  ].join(":");
}

export interface FileRecord {
  schema: "fourier-content-index-v1";
  path: string;
  stamp: string;
  sha256: string;
}

export function isFileRecord(value: unknown): value is FileRecord {
  if (value === null || typeof value !== "object") return false;
  const record = value as Partial<FileRecord>;
  return (
    record.schema === "fourier-content-index-v1" &&
    typeof record.path === "string" &&
    typeof record.stamp === "string" &&
    typeof record.sha256 === "string" &&
    /^[a-f0-9]{64}$/.test(record.sha256)
  );
}

/** Temporary render paths must not accumulate persistent digest records. */
export function persistentIndexPath(root: string, path: string): boolean {
  let canonicalRoot = resolve(root);
  try {
    canonicalRoot = realpathSync(root);
  } catch {
    /* Missing fixtures have no persistent inputs. */
  }
  const local = relative(canonicalRoot, resolve(path));
  return (
    local !== "" &&
    !/^\.render-cache[\\/](visuals|scenes|templates|composition)[\\/]/.test(
      local,
    ) &&
    !isAbsolute(local) &&
    !local
      .split(/[\\/]/)
      .some(
        (part) =>
          part === ".." ||
          part === ".staging" ||
          part === ".corrupt" ||
          part.endsWith(".staging") ||
          part.endsWith(".tmp"),
      )
  );
}

/** Per-render memoization plus a disposable, atomically written disk index. */
export class ContentIndex {
  readonly #root: string;
  readonly #persistent: boolean;
  readonly #store: CacheIndexStore;
  readonly #pending = new Map<
    string,
    { stamp: string; value: Promise<string> }
  >();
  readonly #observed = new Map<string, string>();
  readonly #observedPaths = new Map<string, string>();
  readonly stats = { hashedFiles: 0, reusedDigests: 0 };

  constructor(projectRoot: string, persistent = false) {
    this.#root = resolve(projectRoot);
    this.#persistent = persistent;
    this.#store = new CacheIndexStore(join(this.#root, ".render-cache"));
  }

  async file(path: string): Promise<string> {
    const source = resolve(path);
    const canonical = await realpath(source);
    if (!this.#observedPaths.has(source))
      this.#observedPaths.set(source, canonical);
    const stamp = await fileStamp(canonical);
    const pending = this.#pending.get(canonical);
    if (pending?.stamp === stamp) return pending.value;
    const value = this.#read(canonical, stamp);
    this.#pending.set(canonical, { stamp, value });
    try {
      const digest = await value;
      if (!this.#observed.has(canonical)) this.#observed.set(canonical, stamp);
      return digest;
    } catch (error) {
      if (this.#pending.get(canonical)?.value === value)
        this.#pending.delete(canonical);
      throw error;
    }
  }

  async #read(path: string, stamp: string): Promise<string> {
    const key = contentKey(path);
    const indexPath = join(
      this.#root,
      ".render-cache",
      "index",
      "v1",
      "files",
      key.slice(0, 2),
      `${key}.json`,
    );
    const persistent =
      this.#persistent && persistentIndexPath(this.#root, path);
    if (persistent) {
      try {
        let record = this.#store.read("files", path);
        if (
          !isFileRecord(record) ||
          record.path !== path ||
          record.stamp !== stamp
        ) {
          record = await Bun.file(indexPath).json();
          if (
            isFileRecord(record) &&
            record.path === path &&
            record.stamp === stamp &&
            this.#store.write("files", path, record)
          )
            await rm(indexPath, { force: true });
        }
        if (
          isFileRecord(record) &&
          record.path === path &&
          record.stamp === stamp
        ) {
          this.stats.reusedDigests++;
          return record.sha256;
        }
      } catch {
        /* Missing/damaged indexes are rebuilt from source bytes. */
      }
    }
    const digest = await hashFile(path);
    if ((await fileStamp(path)) !== stamp) {
      fail("RENDER_INPUT_CHANGED", "文件在读取时发生变化，请重新渲染", {
        path,
      });
    }
    this.stats.hashedFiles++;
    if (persistent) {
      const record: FileRecord = {
        schema: "fourier-content-index-v1",
        path,
        stamp,
        sha256: digest.sha256,
      };
      // An unavailable optimization index must not invalidate valid source/media.
      if (this.#store.write("files", path, record))
        await rm(indexPath, { force: true }).catch(() => {});
    }
    return digest.sha256;
  }

  async digest(input: unknown, files: readonly string[] = []): Promise<string> {
    const dependencies: Array<[string, string]> = [];
    for (const path of [
      ...new Set(files.map((file) => resolve(file))),
    ].sort()) {
      dependencies.push([relative(this.#root, path), await this.file(path)]);
    }
    return contentKey({ input, dependencies });
  }

  /** Prevent publishing an entry under a key for inputs changed mid-render. */
  async assertUnchanged(): Promise<void> {
    for (const [path, canonical] of this.#observedPaths) {
      if ((await realpath(path).catch(() => "missing")) !== canonical) {
        fail("RENDER_INPUT_CHANGED", "渲染期间素材路径发生变化，请重新渲染", {
          path,
        });
      }
    }
    for (const [path, stamp] of this.#observed) {
      if ((await fileStamp(path).catch(() => "missing")) !== stamp) {
        fail("RENDER_INPUT_CHANGED", "渲染期间素材发生变化，请重新渲染", {
          path,
        });
      }
    }
  }
}

export async function writeIndex(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await Bun.write(temporary, `${JSON.stringify(value)}\n`);
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}
