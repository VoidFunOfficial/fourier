import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, realpath, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CacheIndexStore } from "../src/cache-index-store.ts";
import { compactRenderCache } from "../src/cache-maintenance.ts";
import { deduplicateCacheFile } from "../src/cache-storage.ts";
import { ContentIndex, contentKey, fileStamp, hashFile, writeIndex } from "../src/content-index.ts";
import { VisualCache } from "../src/visual-cache.ts";
import { parseCli, runCli } from "../src/cli.ts";

const directories: string[] = [];
afterEach(async () => { for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true }); });
async function directory() {
  const path = await realpath(await mkdtemp(join(tmpdir(), "fourier-cache-storage-")));
  directories.push(path);
  return path;
}

describe("紧凑缓存索引", () => {
  test("数百个文件摘要合并为一个索引，跨实例仍命中且没有暂存文件记录", async () => {
    const root = await directory();
    const index = new ContentIndex(root, true);
    for (let i = 0; i < 256; i++) {
      const path = join(root, "assets", `${i}.bin`);
      await Bun.write(path, `asset-${i}`);
      await index.file(path);
    }
    const store = new CacheIndexStore(join(root, ".render-cache"));
    expect(await readdir(dirname(store.path))).toEqual(["index.sqlite"]);
    expect(store.entries("files")).toHaveLength(256);
    expect((await stat(store.path)).size).toBeLessThan(256 * 1024);
    const warm = new ContentIndex(root, true);
    await warm.file(join(root, "assets", "1.bin"));
    expect(warm.stats).toEqual({ hashedFiles: 0, reusedDigests: 1 });
    for (const part of [".staging/render", "scenes/.abc.staging", "visuals/.corrupt/old"]) {
      const temporary = join(root, ".render-cache", part, "frame.png");
      await Bun.write(temporary, "pixels");
      await index.file(temporary);
    }
    expect(store.entries("files")).toHaveLength(256);
  });

  test("旧 JSON 命中后才迁移，损坏数据库会从素材重建摘要", async () => {
    const root = await directory();
    const path = join(root, "asset.bin"); await Bun.write(path, "pixels");
    const digest = await hashFile(path);
    const key = contentKey(path);
    const legacy = join(root, ".render-cache/index/v1/files", key.slice(0, 2), `${key}.json`);
    await writeIndex(legacy, { schema: "fourier-content-index-v1", path, stamp: await fileStamp(path), sha256: digest.sha256 });
    const index = new ContentIndex(root, true);
    expect(await index.file(path)).toBe(digest.sha256);
    expect(index.stats.reusedDigests).toBe(1);
    expect(await Bun.file(legacy).exists()).toBe(false);
    const store = new CacheIndexStore(join(root, ".render-cache"));
    await Bun.write(store.path, "damaged database");
    const rebuilt = new ContentIndex(root, true);
    expect(await rebuilt.file(path)).toBe(digest.sha256);
    expect(rebuilt.stats.hashedFiles).toBe(1);
  });

  test("大型依赖索引透明压缩，并发进程写入不同记录不会丢失", async () => {
    const root = await directory(); const store = new CacheIndexStore(root);
    const value = { nodes: Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`node-${i}`, { video: "a".repeat(64), audio: "b".repeat(64) }])) };
    expect(store.write("projects", "large", value)).toBe(true);
    expect(store.read("projects", "large")).toEqual(value);
    expect((await stat(store.path)).size).toBeLessThan(JSON.stringify(value).length / 5);
    const module = new URL("../src/cache-index-store.ts", import.meta.url).pathname;
    const script = `import { CacheIndexStore } from ${JSON.stringify(module)};
      const store = new CacheIndexStore(process.argv[1]);
      for (let i = 0; i < 40; i++) if (!store.write('concurrent', process.argv[2] + i, i)) process.exit(2);`;
    const children = ["a", "b", "c"].map((id) => Bun.spawn([process.execPath, "-e", script, root, id], { stdout: "ignore", stderr: "pipe" }));
    for (const child of children) {
      const error = await new Response(child.stderr).text();
      expect(error).toBe("");
      expect(await child.exited).toBe(0);
    }
    expect(store.entries("concurrent")).toHaveLength(120);
    expect(await readdir(dirname(store.path))).toEqual(["index.sqlite"]);
  });
});

describe("无损缓存去重", () => {
  test("不同内容键共享相同媒体的 inode，损坏代表文件不会污染新条目", async () => {
    const root = await directory();
    const bytes = new Uint8Array(64 * 1024).fill(71);
    const paths = ["first", "second", "third"].map((name) => join(root, `${name}.mov`));
    for (const path of paths.slice(0, 2)) {
      await Bun.write(path, bytes);
      await deduplicateCacheFile(root, path, await hashFile(path));
    }
    expect((await stat(paths[0]!)).ino).toBe((await stat(paths[1]!)).ino);
    await Bun.write(paths[0]!, new Uint8Array(bytes.length).fill(72));
    await Bun.write(paths[2]!, bytes);
    await deduplicateCacheFile(root, paths[2]!, await hashFile(paths[2]!));
    expect(new Uint8Array(await Bun.file(paths[2]!).arrayBuffer())).toEqual(bytes);
    expect((await stat(paths[2]!)).ino).not.toBe((await stat(paths[0]!)).ino);
  });

  test("视觉缓存保留独立身份并共享完全相同的 PNG", async () => {
    const root = await directory(); const cache = new VisualCache(root);
    const paths: string[] = [];
    for (const key of ["one", "two"]) {
      const staging = await cache.createStaging(key); const path = join(staging, "static.png");
      await Bun.write(path, "same pixels");
      paths.push((await cache.commit({ key, staging, frameCount: 1,
        visual: { nodeId: key, path, type: "static", width: 1, height: 1 } })).path);
    }
    expect((await stat(paths[0]!)).ino).toBe((await stat(paths[1]!)).ino);
    expect((await cache.load("two"))?.nodeId).toBe("two");
  });

  test("目录外代表文件和符号链接不会用于去重", async () => {
    const root = await directory(); const outside = await directory();
    const path = join(root, "media.mov"); const source = join(outside, "source.mov");
    await Bun.write(path, "same"); await Bun.write(source, "same");
    const digest = await hashFile(path); const store = new CacheIndexStore(root);
    store.write("media", `${digest.sha256}:${digest.size}`, `../${outside.split("/").at(-1)}/source.mov`);
    expect(await deduplicateCacheFile(root, path, digest)).toBe(0);
    expect((await stat(path)).ino).not.toBe((await stat(source)).ino);
    const symbolic = join(root, "link.mov"); await symlink(source, symbolic);
    store.write("media", `${digest.sha256}:${digest.size}`, "link.mov");
    expect(await deduplicateCacheFile(root, path, digest)).toBe(0);
    expect(await Bun.file(source).text()).toBe("same");
  });
});

test("整理旧缓存可预览、去重和迁移，保留素材、暂存和损坏媒体", async () => {
  const root = await directory(); const cacheRoot = join(root, ".render-cache");
  const bytes = new Uint8Array(64 * 1024).fill(42);
  const paths: string[] = [];
  for (const key of ["one", "two", "bad"]) {
    const path = join(cacheRoot, "scenes", key, "raw.mov");
    await Bun.write(path, bytes); paths.push(path);
    const digest = await hashFile(path);
    await Bun.write(join(dirname(path), "manifest.json"), JSON.stringify({ schema: "fourier-scene-unit-v3", file: { path: "raw.mov", ...digest } }, null, 2));
  }
  await Bun.write(paths[2]!, "damaged");
  const asset = join(root, "asset.bin"); await Bun.write(asset, bytes);
  const assetKey = contentKey(asset);
  const legacy = join(cacheRoot, "index/v1/files", assetKey.slice(0, 2), `${assetKey}.json`);
  await writeIndex(legacy, { schema: "fourier-content-index-v1", path: asset, stamp: await fileStamp(asset), ...(await hashFile(asset)) });
  const staging = join(cacheRoot, "visuals/v2/.staging/pending/visual.mov"); await Bun.write(staging, "working");
  const preview = await compactRenderCache(root, { dryRun: true });
  expect(preview).toMatchObject({ deduplicatedFiles: 1, migratedIndexes: 1, skippedFiles: 1 });
  expect(preview.after).toEqual(preview.before);
  expect((await stat(paths[0]!)).ino).not.toBe((await stat(paths[1]!)).ino);
  expect(await Bun.file(new CacheIndexStore(cacheRoot).path).exists()).toBe(false);
  const result = await compactRenderCache(root);
  expect(result).toMatchObject({ deduplicatedFiles: 1, migratedIndexes: 1, skippedFiles: 1 });
  expect(result.after.allocatedBytes).toBeLessThan(result.before.allocatedBytes);
  expect((await stat(paths[0]!)).ino).toBe((await stat(paths[1]!)).ino);
  expect((await stat(asset)).ino).not.toBe((await stat(paths[0]!)).ino);
  expect(await Bun.file(staging).text()).toBe("working");
  expect(await Bun.file(paths[2]!).text()).toBe("damaged");
  expect(await Bun.file(legacy).exists()).toBe(false);
  expect(await compactRenderCache(root)).toMatchObject({ deduplicatedFiles: 0, migratedIndexes: 0 });
});

test("cache compact CLI 提供 dry-run 和 JSONL，拒绝无关路径", async () => {
  const root = await directory();
  expect(parseCli(["cache", "compact", root, "--dry-run", "--ai"]))
    .toEqual({ kind: "cache", project: root, dryRun: true, ai: true });
  expect(() => parseCli(["cache", "compact", root, "extra"])).toThrow();
  const output: string[] = [];
  expect(await runCli(["cache", "compact", root, "--dry-run", "--ai"], {
    stdout(value) { output.push(value); }, stderr() {},
  })).toBe(0);
  expect(output.flatMap((line) => line.trim().split("\n")).map((line) => JSON.parse(line).type)).toEqual(["start", "result"]);
  const outside = await directory(); await symlink(outside, join(root, ".render-cache"));
  await expect(compactRenderCache(root)).rejects.toMatchObject({ code: "CACHE_PATH_INVALID" });
});

test("移除已停用的合成分片和音轨，只清理完整旧条目，保留录音和未知文件", async () => {
  const root = await directory(); const cacheRoot = join(root, ".render-cache");
  const paths: string[] = [];
  for (const name of ["video", "audio", "unknown", "symbolic"]) {
    const key = contentKey(name);
    const path = join(cacheRoot, "composition/v1", key, "media.mov");
    await Bun.write(path, `cached-${name}`);
    await Bun.write(join(dirname(path), "manifest.json"), JSON.stringify({
      schema: "fourier-media-cache-v1", key, path: "media.mov", ...(await hashFile(path)),
    }));
    paths.push(path);
  }
  await Bun.write(join(dirname(paths[2]!), "user.txt"), "keep");
  const recording = join(cacheRoot, "recordings/voice.m4a"); await Bun.write(recording, "source voice");
  await rm(paths[3]!); await symlink(recording, paths[3]!);
  const staging = join(cacheRoot, "composition/v1/.staging/active/media.mov"); await Bun.write(staging, "in flight");
  const store = new CacheIndexStore(cacheRoot);
  store.write("projects", "old", { schema: "fourier-composition-v1", chunks: [] });
  store.write("projects", "other", { schema: "future", chunks: [] });
  store.write("media", "old", `composition/v1/${contentKey("video")}/media.mov`);
  const preview = await compactRenderCache(root, { dryRun: true });
  expect(preview).toMatchObject({ removedCompositionEntries: 2, removedCompositionBytes: 24 });
  expect(preview.after).toEqual(preview.before);
  expect(await Bun.file(paths[0]!).exists()).toBe(true);
  const result = await compactRenderCache(root);
  expect(result.removedCompositionEntries).toBe(2);
  expect(result.after.allocatedBytes).toBeLessThan(result.before.allocatedBytes);
  expect(await Bun.file(paths[0]!).exists()).toBe(false);
  expect(await Bun.file(paths[1]!).exists()).toBe(false);
  expect(await Bun.file(paths[2]!).text()).toBe("cached-unknown");
  expect(await Bun.file(paths[3]!).text()).toBe("source voice");
  expect(await Bun.file(recording).text()).toBe("source voice");
  expect(await Bun.file(staging).text()).toBe("in flight");
  expect(store.read("projects", "old")).toBeUndefined();
  expect(store.read("projects", "other")).toEqual({ schema: "future", chunks: [] });
  expect(store.read("media", "old")).toBeUndefined();
  expect((await compactRenderCache(root)).removedCompositionEntries).toBe(0);
});
