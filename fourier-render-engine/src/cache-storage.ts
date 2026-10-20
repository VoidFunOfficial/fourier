import { randomUUID } from "node:crypto";
import { link, lstat, realpath, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { CacheIndexStore } from "./cache-index-store.ts";
import { fileStamp, hashFile } from "./content-index.ts";

export function cacheRelativePath(root: string, path: string): string {
  const local = relative(resolve(root), resolve(path));
  if (local === "" || local === ".." || local.startsWith(`..${sep}`) || isAbsolute(local)) {
    throw new Error(`缓存文件越界: ${path}`);
  }
  return local;
}

/** Share identical immutable bytes, without adding blob copies or symlinks.
 * Index and hard-link support are optional; failure leaves the original intact.
 */
export async function deduplicateCacheFile(
  cacheRoot: string,
  path: string,
  digest: { size: number; sha256: string },
): Promise<number> {
  let temporary: string | undefined;
  try {
    if (!/^[a-f0-9]{64}$/.test(digest.sha256) || digest.size < 1) return 0;
    const root = await realpath(cacheRoot);
    const canonical = await realpath(path);
    const local = cacheRelativePath(root, canonical);
    const original = await lstat(path);
    if (!original.isFile() || original.size !== digest.size) return 0;
    const store = new CacheIndexStore(root);
    const key = `${digest.sha256}:${digest.size}`;
    const record = store.read("media", key);
    const remember = () => store.write("media", key, local);
    if (typeof record !== "string") { remember(); return 0; }
    const source = join(root, record);
    if (cacheRelativePath(root, source) !== record || await realpath(source).catch(() => "") !== source) {
      remember(); return 0;
    }
    const existing = await lstat(source).catch(() => undefined);
    if (existing === undefined || !existing.isFile() || existing.size !== digest.size) {
      remember(); return 0;
    }
    if (existing.dev !== original.dev) return 0;
    if (existing.ino === original.ino) return 0;
    const before = await fileStamp(path);
    const actual = await hashFile(path);
    if (actual.sha256 !== digest.sha256 || actual.size !== digest.size || await fileStamp(path) !== before) return 0;
    temporary = join(dirname(path), `.dedupe-${randomUUID()}.tmp`);
    await link(source, temporary);
    // Verify the linked inode, not just a possibly stale registry entry. Nothing
    // is replaced if a representative was corrupted or changed concurrently.
    const linkedStamp = await fileStamp(temporary);
    const linked = await hashFile(temporary);
    if (linked.sha256 !== digest.sha256 || linked.size !== digest.size ||
        await fileStamp(temporary) !== linkedStamp) {
      remember(); return 0;
    }
    if (await fileStamp(path) !== before) return 0;
    await rename(temporary, path);
    return original.nlink === 1 ? original.blocks * 512 : 0;
  } catch { return 0; }
  finally { if (temporary !== undefined) await rm(temporary, { force: true }).catch(() => {}); }
}
