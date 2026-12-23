import { lstat, readdir, realpath, rm, rmdir } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { CacheIndexStore } from "./cache-index-store.ts";
import {
  fileStamp,
  hashFile,
  isFileRecord,
  persistentIndexPath,
} from "./content-index.ts";
import { fail } from "./errors.ts";

export interface CacheUsage {
  files: number;
  logicalBytes: number;
  allocatedBytes: number;
}
export interface CompactCacheResult {
  cacheRoot: string;
  dryRun: boolean;
  /** Managed render media and indexes only; recordings/TTS/outputs excluded. */
  before: CacheUsage;
  after: CacheUsage;
  removedMediaEntries: number;
  removedMediaBytes: number;
  preservedFiles: number;
  migratedIndexes: number;
  skippedFiles: number;
  removedCompositionEntries: number;
  removedCompositionBytes: number;
  /** Retained for CLI/API compatibility; deduplication is retired. */
  duplicateBytes: number;
  deduplicatedFiles: number;
}

async function walk(root: string, includeHidden = false): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true }).catch(
    () => [],
  )) {
    const path = join(root, entry.name);
    if (
      !includeHidden &&
      (entry.name.startsWith(".") ||
        entry.name.endsWith(".tmp") ||
        entry.name.includes(".staging"))
    )
      continue;
    if (entry.isDirectory()) files.push(...(await walk(path, includeHidden)));
    else files.push(path); // Symlinks are counted but never followed or removed.
  }
  return files;
}

async function usage(files: readonly string[]): Promise<CacheUsage> {
  const result = { files: 0, logicalBytes: 0, allocatedBytes: 0 };
  const inodes = new Set<string>();
  for (const path of files) {
    const info = await lstat(path).catch(() => undefined);
    if (!info?.isFile()) continue;
    result.files++;
    result.logicalBytes += info.size;
    const inode = `${info.dev}:${info.ino}`;
    if (!inodes.has(inode)) result.allocatedBytes += info.blocks * 512;
    inodes.add(inode);
  }
  return result;
}

type MediaFile = { path: string; size: number; sha256: string };
function record(value: unknown): value is MediaFile {
  if (!value || typeof value !== "object") return false;
  const file = value as Partial<MediaFile>;
  return (
    typeof file.path === "string" &&
    Number.isSafeInteger(file.size) &&
    (file.size ?? -1) >= 0 &&
    typeof file.sha256 === "string" &&
    /^[a-f0-9]{64}$/.test(file.sha256)
  );
}

function legacyMedia(
  value: unknown,
  localManifest: string,
): MediaFile[] | undefined {
  if (
    !value ||
    typeof value !== "object" ||
    !("schema" in value) ||
    typeof value.schema !== "string"
  )
    return undefined;
  const key = "[a-f0-9]{64}";
  if (
    /^fourier-visual-cache-v[12]$/.test(value.schema) &&
    new RegExp(`^visuals/v[12]/(?:fast-${key}/)?${key}/manifest\\.json$`).test(
      localManifest,
    ) &&
    "files" in value &&
    Array.isArray(value.files)
  ) {
    const files: unknown[] = value.files;
    if (
      files.length &&
      files.every(record) &&
      files.every((file) =>
        /^(?:static\.png|visual\.mov|mask\.mov|(?:frames\/)?\d{8}\.png|(?:frames\/)?video-mask\/\d{8}\.png)$/.test(
          file.path,
        ),
      )
    )
      return files;
  }
  if (
    /^fourier-(scene|template)-unit-v[1-5]$/.test(value.schema) &&
    new RegExp(
      `^(scenes|templates)/${key}/(?:units/${key}/)?manifest\\.json$`,
    ).test(localManifest) &&
    "file" in value &&
    record(value.file) &&
    /^(raw|unit)\.mov$/.test(value.file.path)
  )
    return [value.file];
  if (
    value.schema === "fourier-media-cache-v1" &&
    new RegExp(`^composition/v1/${key}/manifest\\.json$`).test(localManifest) &&
    "key" in value &&
    value.key === basename(dirname(localManifest)) &&
    record(value) &&
    value.path === "media.mov"
  )
    return [value];
  return undefined;
}

/** Delete only manifest-owned, hash-verified, reconstructible legacy media.
 * Never recursively remove .render-cache or a directory containing user files. */
export async function compactRenderCache(
  projectPath: string,
  options: { dryRun?: boolean; signal?: AbortSignal } = {},
): Promise<CompactCacheResult> {
  const input = resolve(projectPath);
  const info = await lstat(input).catch(() => undefined);
  if (
    !info ||
    (!info.isDirectory() && !(info.isFile() && basename(input) === "main.tsx"))
  )
    fail("CACHE_PATH_INVALID", "缓存整理需要工程目录或 main.tsx 路径", {
      path: input,
    });
  const projectRoot = await realpath(
    info.isDirectory() ? input : dirname(input),
  );
  const cacheRoot = join(projectRoot, ".render-cache");
  const empty = { files: 0, logicalBytes: 0, allocatedBytes: 0 };
  const result: CompactCacheResult = {
    cacheRoot,
    dryRun: options.dryRun ?? false,
    before: { ...empty },
    after: { ...empty },
    removedMediaEntries: 0,
    removedMediaBytes: 0,
    preservedFiles: 0,
    migratedIndexes: 0,
    skippedFiles: 0,
    removedCompositionEntries: 0,
    removedCompositionBytes: 0,
    duplicateBytes: 0,
    deduplicatedFiles: 0,
  };
  const cacheInfo = await lstat(cacheRoot).catch(() => undefined);
  if (!cacheInfo) return result;
  if (!cacheInfo.isDirectory())
    fail("CACHE_PATH_INVALID", "缓存目录不能是符号链接或普通文件", {
      path: cacheRoot,
    });
  const check = () => {
    if (options.signal?.aborted) fail("RENDER_CANCELLED", "缓存整理已取消");
  };
  const store = new CacheIndexStore(cacheRoot);
  const outputs = new Set(
    store
      .entries("outputs")
      .flatMap(({ value }) =>
        typeof value === "object" &&
        value !== null &&
        "output" in value &&
        typeof value.output === "string"
          ? [resolve(value.output), `${resolve(value.output)}.manifest.json`]
          : [],
      ),
  );
  const managed = (path: string) =>
    /^(visuals|scenes|templates|composition|index)\//.test(
      relative(cacheRoot, path),
    ) && !outputs.has(path);
  const all = await walk(cacheRoot, true);
  result.before = await usage(all.filter(managed));
  result.preservedFiles = all.filter((path) => !managed(path)).length;
  const files = await walk(cacheRoot);
  // Derived units are independently owned. Remove them before their raw parent.
  const manifests = files
    .filter((path) => basename(path) === "manifest.json" && managed(path))
    .sort((a, b) => b.length - a.length);
  const removed = new Set<string>();
  for (const manifestPath of manifests) {
    check();
    try {
      const stamp = await fileStamp(manifestPath);
      if ((await lstat(manifestPath)).size > 8 * 1024 * 1024) {
        result.skippedFiles++;
        continue;
      }
      const value: unknown = await Bun.file(manifestPath).json();
      const local = relative(cacheRoot, manifestPath);
      const records = legacyMedia(value, local);
      if (!records) {
        result.skippedFiles++;
        continue;
      }
      const directory = dirname(manifestPath);
      if ((await realpath(directory)) !== directory) {
        result.skippedFiles++;
        continue;
      }
      const allowed = new Set(
        records.map((file) => join(directory, file.path)),
      );
      allowed.add(manifestPath);
      const actual = await walk(directory, true);
      const rawUnits =
        /^(scenes|templates)\/[a-f0-9]{64}\/manifest\.json$/.test(local)
          ? join(directory, "units") + "/"
          : undefined;
      if (
        actual.some(
          (path) =>
            !allowed.has(path) &&
            !(rawUnits && path.startsWith(rawUnits)) &&
            !removed.has(path),
        )
      ) {
        result.skippedFiles++;
        continue;
      }
      const verified: Array<{ path: string; stamp: string }> = [];
      for (const file of records) {
        check();
        const path = resolve(directory, file.path);
        const localPath = relative(directory, path);
        if (
          isAbsolute(localPath) ||
          localPath.startsWith("..") ||
          !managed(path) ||
          (await realpath(path)) !== path ||
          !(await lstat(path)).isFile()
        )
          throw new Error("缓存路径不安全");
        const before = await fileStamp(path);
        const digest = await hashFile(path);
        if (
          digest.size !== file.size ||
          digest.sha256 !== file.sha256 ||
          (await fileStamp(path)) !== before
        )
          throw new Error("旧媒体与清单不匹配");
        verified.push({ path, stamp: before });
      }
      if ((await fileStamp(manifestPath)) !== stamp)
        throw new Error("旧清单已变化");
      if (!result.dryRun) {
        for (const file of verified) {
          check();
          if ((await fileStamp(file.path)) !== file.stamp)
            throw new Error("旧媒体已变化");
          await rm(file.path);
        }
        await rm(manifestPath);
      }
      for (const path of allowed) removed.add(path);
      const bytes = records.reduce((sum, file) => sum + file.size, 0);
      result.removedMediaEntries++;
      result.removedMediaBytes += bytes;
      if (local.startsWith("composition/")) {
        result.removedCompositionEntries++;
        result.removedCompositionBytes += bytes;
      }
    } catch {
      check();
      result.skippedFiles++;
    }
  }
  for (const path of files.filter((path) =>
    /^index\/v1\/(files\/[a-f0-9]{2}|projects)\/[a-f0-9]{64}\.json$/.test(
      relative(cacheRoot, path),
    ),
  )) {
    check();
    try {
      const value: unknown = await Bun.file(path).json();
      const isFile = isFileRecord(value);
      const isProject =
        typeof value === "object" &&
        value !== null &&
        "schema" in value &&
        value.schema === "fourier-composition-v1";
      if (!isFile && !isProject) {
        result.skippedFiles++;
        continue;
      }
      const valid =
        isFile &&
        persistentIndexPath(projectRoot, value.path) &&
        (await fileStamp(value.path).catch(() => "")) === value.stamp;
      if (!result.dryRun) {
        if (valid) store.write("files", value.path, value);
        await rm(path);
      }
      result.migratedIndexes++;
    } catch {
      check();
      result.skippedFiles++;
    }
  }
  if (!result.dryRun) {
    const stale = store
      .entries("files")
      .filter(
        ({ key, value }) =>
          !isFileRecord(value) ||
          !persistentIndexPath(projectRoot, key) ||
          removed.has(key),
      )
      .map(({ key }) => key);
    store.remove("files", stale);
    store.remove(
      "projects",
      store
        .entries("projects")
        .filter(
          ({ value }) =>
            typeof value === "object" &&
            value !== null &&
            "schema" in value &&
            value.schema === "fourier-composition-v1",
        )
        .map(({ key }) => key),
    );
    store.vacuum();
    const prune = async (directory: string): Promise<void> => {
      for (const entry of await readdir(directory, {
        withFileTypes: true,
      }).catch(() => [])) {
        if (entry.isDirectory() && !entry.name.startsWith("."))
          await prune(join(directory, entry.name));
      }
      await rmdir(directory).catch(() => {});
    };
    for (const kind of [
      "visuals",
      "scenes",
      "templates",
      "composition",
      "index/v1",
    ])
      await prune(join(cacheRoot, kind));
  }
  check();
  result.after = result.dryRun
    ? { ...result.before }
    : await usage((await walk(cacheRoot, true)).filter(managed));
  return result;
}
