import { expect, test } from "bun:test";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemeBridge, publicMemeImageURL } from "../src/server/memes.ts";
test("public meme URLs reject arbitrary, local, insecure and credential URLs", () => {
  for (const url of [
    "http://i.imgflip.com/a.png",
    "https://127.0.0.1/a",
    "https://example.org/a",
    "https://user:pass@i.imgflip.com/a",
    "https://i.imgflip.com:8000/a",
  ])
    expect(() => publicMemeImageURL(url)).toThrow();
  expect(publicMemeImageURL("https://i.imgflip.com/a.png").hostname).toBe(
    "i.imgflip.com",
  );
});
test("real Python demo search previews and imports source-tracked local media", async () => {
  const root = await mkdtemp(join(tmpdir(), "cut-memes-"));
  const bridge = new MemeBridge({
    mode: "demo",
    dataDirectory: join(root, "db"),
  });
  try {
    const status = await bridge.status();
    expect(status).toBeDefined();
    const found = await bridge.search({
      query: "成功",
      sources: ["wechat"],
      limit: 12,
    });
    expect(found.results.length).toBeGreaterThan(0);
    const result = found.results[0]!;
    const image = await bridge.image(result.key);
    expect(image.bytes.length).toBeGreaterThan(20);
    const imported = await bridge.import(result.key, root);
    expect(imported.path.startsWith("assets/memes/")).toBe(true);
    expect((await readFile(join(root, imported.path))).length).toBeGreaterThan(
      20,
    );
    const meta = JSON.parse(
      await readFile(join(root, imported.path, "..", "source.json"), "utf8"),
    );
    expect(meta.id).toBe(result.id);
    expect(meta.key).toBeUndefined();
    await expect(bridge.image("unsearched-key")).rejects.toThrow("过期");
  } finally {
    await bridge.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
