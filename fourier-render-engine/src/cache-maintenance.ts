import { randomUUID } from "node:crypto";
import { lstat, readdir, realpath, rename, rm, rmdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { CacheIndexStore } from "./cache-index-store.ts";
import { cacheRelativePath, deduplicateCacheFile } from "./cache-storage.ts";
import { fileStamp, hashFile, isFileRecord, persistentIndexPath, writeIndex } from "./content-index.ts";
import { fail } from "./errors.ts";

export interface CacheUsage {
  files: number;
  logicalBytes: number;
  allocatedBytes: number;
}

export interface CompactCacheResult {
  cacheRoot: string;
  dryRun: boolean;
  before: CacheUsage;
  after: CacheUsage;
  duplicateBytes: number;
  deduplicatedFiles: number;
  migratedIndexes: number;
  skippedFiles: number;
  removedCompositionEntries: number;
  removedCompositionBytes: number;
}

async function walk(root: string): Promise<string[]> {
  const files: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name.endsWith(".tmp") || entry.name.includes(".staging")) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) files.push(path);
    }
  };
  await visit(root);
  return files;
}

async function usage(files: readonly string[]): Promise<CacheUsage> {
  const result = { files: 0, logicalBytes: 0, allocatedBytes: 0 };
  const inodes = new Set<string>();
  for (const path of files) {
    const info = await lstat(path).catch(() => undefined);
    if (info === undefined || !info.isFile()) continue;
    result.files++;
    result.logicalBytes += info.size;
    const inode = `${info.dev}:${info.ino}`;
    if (!inodes.has(inode)) result.allocatedBytes += info.blocks * 512;
    inodes.add(inode);
  }
  return result;
}

function mediaFiles(value: unknown): Array<{ path: string; size: number; sha256: string }> | undefined {
  if (typeof value !== "object" || value === null || !("schema" in value) || typeof value.schema !== "string") return undefined;
  let files: unknown;
  if (/^fourier-visual-cache-v[12]$/.test(value.schema) && "files" in value) files = value.files;
  else if (/^fourier-(scene|template)-unit-v\d+$/.test(value.schema) && "file" in value) files = [value.file];
  else return undefined;
  if (!Array.isArray(files)) return undefined;
  const valid = (file: unknown): file is { path: string; size: number; sha256: string } => {
    if (typeof file !== "object" || file === null) return false;
    const record = file as Record<string, unknown>;
    return typeof record.path === "string" && typeof record.size === "number" && Number.isSafeInteger(record.size) &&
      record.size >= 0 && typeof record.sha256 === "string" && /^[a-f0-9]{64}$/.test(record.sha256);
  };
  return files.every(valid) ? files : undefined;
}

/** Compact only rebuildable render caches. Source assets, recordings, TTS and
 * delivered outputs are never deduplicated, pruned, or transcoded here.
 */
export async function compactRenderCache(
  projectPath: string,
  options: { dryRun?: boolean; signal?: AbortSignal } = {},
): Promise<CompactCacheResult> {
  const input = resolve(projectPath);
  const info = await lstat(input).catch(() => undefined);
  if (info === undefined || (!info.isDirectory() && !(info.isFile() && basename(input) === "main.tsx"))) {
    fail("CACHE_PATH_INVALID", "缓存整理需要工程目录或 main.tsx 路径", { path: input });
  }
  const projectRoot = await realpath(info.isDirectory() ? input : dirname(input));
  const cacheRoot = join(projectRoot, ".render-cache");
  const dryRun = options.dryRun ?? false;
  const empty = { files: 0, logicalBytes: 0, allocatedBytes: 0 };
  const result: CompactCacheResult = { cacheRoot, dryRun, before: { ...empty }, after: { ...empty },
    duplicateBytes: 0, deduplicatedFiles: 0, migratedIndexes: 0, skippedFiles: 0,
    removedCompositionEntries: 0, removedCompositionBytes: 0 };
  const cacheInfo = await lstat(cacheRoot).catch(() => undefined);
  if (cacheInfo === undefined) return result;
  if (!cacheInfo.isDirectory()) fail("CACHE_PATH_INVALID", "缓存目录不能是符号链接或普通文件", { path: cacheRoot });
  const files = await walk(cacheRoot);
  result.before = await usage(files);
  const store = new CacheIndexStore(cacheRoot);
  const seen = new Map<string, Set<string>>();
  const check = () => { if (options.signal?.aborted) fail("RENDER_CANCELLED", "缓存整理已取消"); };
  for (const manifestPath of files.filter((path) => basename(path) === "manifest.json")) {
    check();
    const kind = cacheRelativePath(cacheRoot, manifestPath).split(/[\\/]/)[0];
    if (!["visuals", "scenes", "templates", "composition"].includes(kind ?? "")) continue;
    try {
      const stamp = await fileStamp(manifestPath);
      const original = await Bun.file(manifestPath).text();
      const manifest: unknown = JSON.parse(original);
      // The retired composition encoder kept a second copy of every module's
      // video plus full PCM audio. Only delete its exact, committed v1 shape;
      // leave unknown files, symlinks and in-flight staging directories alone.
      if (kind === "composition") {
        const directory = dirname(manifestPath);
        const key = basename(directory);
        const media = join(directory, "media.mov");
        if (dirname(directory) !== join(cacheRoot, "composition", "v1") ||
            !/^[a-f0-9]{64}$/.test(key) || typeof manifest !== "object" || manifest === null ||
            !("schema" in manifest) || manifest.schema !== "fourier-media-cache-v1" ||
            !("key" in manifest) || manifest.key !== key ||
            !("path" in manifest) || manifest.path !== "media.mov" ||
            !("size" in manifest) || typeof manifest.size !== "number" ||
            (await readdir(directory)).sort().join(",") !== "manifest.json,media.mov" ||
            await realpath(directory) !== directory) { result.skippedFiles++; continue; }
        const info = await lstat(media);
        if (!info.isFile() || info.size !== manifest.size || await fileStamp(manifestPath) !== stamp) {
          result.skippedFiles++; continue;
        }
        if (!dryRun) {
          const retired = join(dirname(directory), `${key}-${randomUUID()}.retired`);
          await rename(directory, retired);
          await rm(retired, { recursive: true, force: true });
        }
        result.removedCompositionEntries++;
        result.removedCompositionBytes += info.size;
        continue;
      }
      const records = mediaFiles(manifest);
      if (records === undefined) continue;
      for (const record of records) {
        check();
        try {
          const path = join(dirname(manifestPath), record.path);
          if (cacheRelativePath(dirname(manifestPath), path) !== record.path || await realpath(path) !== path) throw new Error("媒体路径越界");
          const before = await fileStamp(path);
          const digest = await hashFile(path);
          if (digest.sha256 !== record.sha256 || digest.size !== record.size || await fileStamp(path) !== before) throw new Error("媒体摘要不匹配");
          if (dryRun) {
            const current = await lstat(path);
            const key = `${digest.sha256}:${digest.size}:${current.dev}`;
            const inodes = seen.get(key) ?? new Set<string>();
            const inode = String(current.ino);
            if (inodes.size > 0 && !inodes.has(inode)) {
              result.deduplicatedFiles++;
              result.duplicateBytes += current.blocks * 512;
            }
            inodes.add(inode);
            seen.set(key, inodes);
          } else {
            const bytes = await deduplicateCacheFile(cacheRoot, path, digest);
            if (bytes > 0) { result.deduplicatedFiles++; result.duplicateBytes += bytes; }
          }
        } catch { result.skippedFiles++; }
      }
      const compact = `${JSON.stringify(manifest)}\n`;
      if (!dryRun && compact.length < original.length && await fileStamp(manifestPath) === stamp) {
        await writeIndex(manifestPath, manifest);
      }
    } catch { result.skippedFiles++; }
  }
  const legacyFiles = join(cacheRoot, "index", "v1", "files");
  const legacyProjects = join(cacheRoot, "index", "v1", "projects");
  for (const path of files.filter((path) => /^[a-f0-9]{64}\.json$/.test(basename(path)))) {
    check();
    const isDigest = dirname(dirname(path)) === legacyFiles;
    const isProject = dirname(path) === legacyProjects;
    if (!isDigest && !isProject) continue;
    try {
      const stamp = await fileStamp(path);
      const value: unknown = await Bun.file(path).json();
      const valid = isDigest ? isFileRecord(value) && persistentIndexPath(projectRoot, value.path) &&
        await fileStamp(value.path).catch(() => "") === value.stamp :
        typeof value === "object" && value !== null && "schema" in value && value.schema === "fourier-composition-v1";
      const key = isDigest && isFileRecord(value) ? value.path : basename(path, ".json");
      if (dryRun || !valid || store.write(isDigest ? "files" : "projects", key, value)) {
        if (!dryRun && await fileStamp(path) === stamp) await rm(path);
        result.migratedIndexes++;
      }
    } catch { result.skippedFiles++; }
  }
  if (!dryRun) {
    const stale: string[] = [];
    for (const { key, value } of store.entries("files")) {
      check();
      if (!isFileRecord(value) || !persistentIndexPath(projectRoot, key) ||
          await fileStamp(key).catch(() => "") !== value.stamp) stale.push(key);
    }
    store.remove("files", stale);
    store.remove("media", store.entries("media").filter(({ value }) =>
      typeof value === "string" && /^composition[\\/]v1[\\/]/.test(value)).map(({ key }) => key));
    store.remove("projects", store.entries("projects").filter(({ value }) =>
      typeof value === "object" && value !== null && "schema" in value &&
      value.schema === "fourier-composition-v1" && "chunks" in value).map(({ key }) => key));
    store.vacuum();
    // Remove only empty legacy index folders; never recursively delete entries.
    const pruneEmpty = async (directory: string): Promise<void> => {
      for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
        if (entry.isDirectory()) await pruneEmpty(join(directory, entry.name));
      }
      await rmdir(directory).catch(() => {});
    };
    await pruneEmpty(join(cacheRoot, "index", "v1"));
  }
  check();
  result.after = dryRun ? { ...result.before } : await usage(await walk(cacheRoot));
  return result;
}
