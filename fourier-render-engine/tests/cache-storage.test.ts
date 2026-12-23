import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  mkdtemp,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CacheIndexStore, INDEX_MAX_AGE_MS } from "../src/cache-index-store.ts";
import { compactRenderCache } from "../src/cache-maintenance.ts";
import { parseCli, runCli } from "../src/cli.ts";
import {
  ContentIndex,
  contentKey,
  fileStamp,
  hashFile,
  writeIndex,
} from "../src/content-index.ts";

const directories: string[] = [];
afterEach(async () => {
  for (const path of directories.splice(0))
    await rm(path, { recursive: true, force: true });
});
async function directory() {
  const path = await realpath(
    await mkdtemp(join(tmpdir(), "fourier-cache-storage-")),
  );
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
    for (const part of [
      ".staging/render",
      "scenes/.abc.staging",
      "visuals/.corrupt/old",
    ]) {
      const temporary = join(root, ".render-cache", part, "frame.png");
      await Bun.write(temporary, "pixels");
      await index.file(temporary);
    }
    expect(store.entries("files")).toHaveLength(256);
  });

  test("旧 JSON 命中后才迁移，损坏数据库会从素材重建摘要", async () => {
    const root = await directory();
    const path = join(root, "asset.bin");
    await Bun.write(path, "pixels");
    const digest = await hashFile(path);
    const key = contentKey(path);
    const legacy = join(
      root,
      ".render-cache/index/v1/files",
      key.slice(0, 2),
      `${key}.json`,
    );
    await writeIndex(legacy, {
      schema: "fourier-content-index-v1",
      path,
      stamp: await fileStamp(path),
      sha256: digest.sha256,
    });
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
    const root = await directory();
    const store = new CacheIndexStore(root);
    const value = {
      nodes: Object.fromEntries(
        Array.from({ length: 5000 }, (_, i) => [
          `node-${i}`,
          { video: "a".repeat(64), audio: "b".repeat(64) },
        ]),
      ),
    };
    expect(store.write("projects", "large", value)).toBe(true);
    expect(store.read("projects", "large")).toEqual(value);
    expect((await stat(store.path)).size).toBeLessThan(
      JSON.stringify(value).length / 5,
    );
    const module = new URL("../src/cache-index-store.ts", import.meta.url)
      .pathname;
    const script = `import { CacheIndexStore } from ${JSON.stringify(module)};
      const store = new CacheIndexStore(process.argv[1]);
      for (let i = 0; i < 40; i++) if (!store.write('concurrent', process.argv[2] + i, i)) process.exit(2);`;
    const children = ["a", "b", "c"].map((id) =>
      Bun.spawn([process.execPath, "-e", script, root, id], {
        stdout: "ignore",
        stderr: "pipe",
      }),
    );
    for (const child of children) {
      const error = await new Response(child.stderr).text();
      expect(error).toBe("");
      expect(await child.exited).toBe(0);
    }
    expect(store.entries("concurrent")).toHaveLength(120);
    expect(await readdir(dirname(store.path))).toEqual(["index.sqlite"]);
  });
});

test("索引有硬容量上限、最近使用淘汰和过期清理，不再记录媒体去重", async () => {
  const root = await directory();
  let now = Date.now();
  const store = new CacheIndexStore(root, {
    maximumBytes: 64 * 1024,
    now: () => now,
  });
  for (let i = 0; i < 40; i++) {
    now++;
    expect(
      store.write("files", String(i), randomBytes(4096).toString("hex")),
    ).toBe(true);
    expect((await stat(store.path)).size).toBeLessThanOrEqual(64 * 1024);
  }
  expect(store.read("files", "0")).toBeUndefined();
  expect(store.read("files", "39")).toBeDefined();
  expect(store.write("media", "old", "visual.mov")).toBe(false);
  expect(store.entries("media")).toEqual([]);
  now += INDEX_MAX_AGE_MS + 1;
  expect(store.read("files", "39")).toBeUndefined();
  expect(store.write("files", "new", "metadata")).toBe(true);
  expect(store.entries("files")).toEqual([{ key: "new", value: "metadata" }]);
  expect(
    store.write("files", "too-large", randomBytes(70 * 1024).toString("hex")),
  ).toBe(false);
  expect((await stat(store.path)).size).toBeLessThanOrEqual(64 * 1024);
});

async function legacy(
  root: string,
  kind: "scene" | "visual" | "composition",
  name: string,
) {
  const key = contentKey(name);
  const directory = join(
    root,
    ".render-cache",
    kind === "scene"
      ? `scenes/${key}`
      : kind === "visual"
        ? `visuals/v2/${key}`
        : `composition/v1/${key}`,
  );
  const path = join(
    directory,
    kind === "scene"
      ? "raw.mov"
      : kind === "visual"
        ? "static.png"
        : "media.mov",
  );
  await Bun.write(path, new Uint8Array(64 * 1024).fill(42));
  const file = { path: path.split("/").at(-1)!, ...(await hashFile(path)) };
  const manifest =
    kind === "scene"
      ? { schema: "fourier-scene-unit-v5", contentKey: key, file }
      : kind === "visual"
        ? { schema: "fourier-visual-cache-v2", key, files: [file] }
        : { schema: "fourier-media-cache-v1", key, ...file };
  await Bun.write(join(directory, "manifest.json"), JSON.stringify(manifest));
  return path;
}

test("历史清理仅删除已验证的可重建媒体，录音、TTS、成片和未知内容保持原样", async () => {
  const root = await directory();
  const cacheRoot = join(root, ".render-cache");
  const paths = await Promise.all([
    legacy(root, "scene", "scene"),
    legacy(root, "visual", "visual"),
    legacy(root, "composition", "composition"),
  ]);
  const unknown = await legacy(root, "scene", "unknown");
  await Bun.write(
    join(dirname(unknown), "voice.m4a"),
    "a recording placed next to a cache",
  );
  const corrupt = await legacy(root, "visual", "corrupt");
  await Bun.write(corrupt, "damaged");
  const symbolic = await legacy(root, "scene", "symbolic");
  const recording = join(cacheRoot, "recordings/voice.m4a");
  await Bun.write(recording, "original voice");
  const tts = join(cacheRoot, "tts/voice.wav");
  await Bun.write(tts, "source speech");
  await rm(symbolic);
  await symlink(recording, symbolic);
  const staging = join(cacheRoot, "visuals/v2/.staging/active/frame.png");
  await Bun.write(staging, "in progress");
  const output = await legacy(root, "scene", "delivered-output");
  const store = new CacheIndexStore(cacheRoot);
  store.write("outputs", "last", { output });
  // A database from the previous engine may still contain media records.
  const database = new Database(store.path);
  database
    .query("INSERT INTO records VALUES (?, ?, ?, ?)")
    .run(
      "media",
      "old",
      Buffer.from([0, ...Buffer.from('"legacy"')]),
      Date.now(),
    );
  database.close();
  const beforeRecording = await Bun.file(recording).arrayBuffer();
  const preview = await compactRenderCache(root, { dryRun: true });
  expect(preview.removedMediaEntries).toBe(3);
  expect(preview.after).toEqual(preview.before);
  for (const path of paths) expect(await Bun.file(path).exists()).toBe(true);
  const cleaned = await compactRenderCache(root);
  expect(cleaned.removedMediaEntries).toBe(3);
  expect(cleaned.removedCompositionEntries).toBe(1);
  expect(cleaned.removedMediaBytes).toBe(3 * 64 * 1024);
  expect(cleaned.after.allocatedBytes).toBeLessThan(
    cleaned.before.allocatedBytes,
  );
  for (const path of paths) expect(await Bun.file(path).exists()).toBe(false);
  expect(await Bun.file(recording).arrayBuffer()).toEqual(beforeRecording);
  for (const path of [unknown, corrupt, symbolic, tts, staging, output])
    expect(await Bun.file(path).exists()).toBe(true);
  const updated = new Database(store.path);
  expect(
    updated
      .query("SELECT count(*) AS count FROM records WHERE namespace = 'media'")
      .get(),
  ).toEqual({ count: 0 });
  updated.close();
  expect((await compactRenderCache(root)).removedMediaEntries).toBe(0);
});

test("cache compact CLI 提供 dry-run 和 JSONL，并拒绝符号链接缓存目录", async () => {
  const root = await directory();
  expect(parseCli(["cache", "compact", root, "--dry-run", "--ai"])).toEqual({
    kind: "cache",
    project: root,
    dryRun: true,
    ai: true,
  });
  expect(() => parseCli(["cache", "compact", root, "extra"])).toThrow();
  const output: string[] = [];
  expect(
    await runCli(["cache", "compact", root, "--dry-run", "--ai"], {
      stdout(value) {
        output.push(value);
      },
      stderr() {},
    }),
  ).toBe(0);
  expect(
    output
      .flatMap((line) => line.trim().split("\n"))
      .map((line) => JSON.parse(line).type),
  ).toEqual(["start", "result"]);
  const outside = await directory();
  await symlink(outside, join(root, ".render-cache"));
  await expect(compactRenderCache(root)).rejects.toMatchObject({
    code: "CACHE_PATH_INVALID",
  });
});
