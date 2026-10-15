import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startCutServer } from "../src/server/server.ts";
import { ffmpeg } from "../src/server/media.ts";
import type { EditCommand, ProjectView } from "../src/model/types.ts";
let app: Awaited<ReturnType<typeof startCutServer>>, dir: string, base: string;
const request = (path: string, body?: unknown) =>
  fetch(base + path, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${app.token}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
const json = async (path: string, body?: unknown) => {
  const r = await request(path, body);
  const data = await r.json();
  if (!r.ok) throw new Error(data.error);
  return data;
};
const state = () => json("state") as Promise<ProjectView>;
const edit = async (command: EditCommand) => {
  const s = await state(),
    preview = await json("preview-edit", { revision: s.revision, command });
  return json("commit", { revision: s.revision, token: preview.token });
};
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cut-features-"));
  await ffmpeg([
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=green:s=64x48",
    "-frames:v",
    "1",
    join(dir, "image.png"),
  ]);
  await ffmpeg([
    "-y",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=400:duration=3",
    join(dir, "audio.wav"),
  ]);
  await writeFile(
    join(dir, "main.tsx"),
    `import {Canvas,defineProject,Project,Timeline,Image,Audio} from '@fourier-video/sdk/project';export default defineProject(<Project id="features" version="1.0" audioSampleRate={48000}><Canvas width={64} height={48} fps={10} background="#000000" colorSpace="sRGB"/><Timeline><Image id="image" at="0f" duration="10f" src="image.png" fit="contain" x={32} y={24} width={64} height={48} layer={0}/><Audio id="voice" at="0f" duration="10f" src="audio.wav" sourceIn="10f" volume={1} rate={2}/></Timeline></Project>);`,
  );
  app = await startCutServer({
    root: dir,
    project: join(dir, "main.tsx"),
    port: 0,
    memes: { mode: "demo", dataDirectory: join(dir, "meme-data") },
  });
  base = `http://127.0.0.1:${app.server.port}/api/`;
}, 60000);
afterAll(async () => {
  await app?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});
test("GUI meme routes authenticate, search, import provenance and keep source untouched", async () => {
  expect((await fetch(base + "memes/status")).status).toBe(401);
  const result = await json("memes/search", {
    query: "成功",
    sources: ["wechat"],
  });
  expect(result.results.length).toBeGreaterThan(0);
  const imported = await json("memes/import", {
    revision: (await state()).revision,
    key: result.results[0].key,
  });
  expect((await readFile(join(dir, imported.path))).length).toBeGreaterThan(
    100,
  );
  expect((await state()).dirty).toBe(false);
});
test("caption audio preparation respects source in-point, rate and 16 kHz mono", async () => {
  const r = await request("transcription-audio", {
    revision: (await state()).revision,
    id: "voice",
  });
  expect(r.status).toBe(200);
  const data = new Float32Array(await r.arrayBuffer());
  expect(data.length).toBeGreaterThan(15000);
  expect(data.length).toBeLessThanOrEqual(16200);
  expect(data.some((v) => Math.abs(v) > 0.01)).toBe(true);
});
test("native shader and built-in Chinese font render, save and reload", async () => {
  const source = await json("builtin", {
    revision: (await state()).revision,
    kind: "adjustments",
  });
  await edit({
    type: "modifier",
    path: ["timeline", "image"],
    mode: "at",
    localFrame: 0,
    node: {
      revision: 1,
      tag: "shader",
      props: {
        id: "gray",
        component: source.component,
        duration: "10f",
        fill: "none",
        layer: 0,
        props: { saturation: 0 },
      },
      children: [],
    },
  });
  const imageResponse = await request(
    `frame?revision=${(await state()).revision}&frame=3`,
  );
  expect(imageResponse.status).toBe(200);
  const image = join(dir, "frame.png");
  await writeFile(image, new Uint8Array(await imageResponse.arrayBuffer()));
  const rgb = new Uint8Array(
    await ffmpeg([
      "-i",
      image,
      "-frames:v",
      "1",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "pipe:1",
    ]),
  );
  const p = (24 * 64 + 32) * 3;
  expect(rgb[p]).toBeCloseTo(rgb[p + 1]!, 0);
  expect(rgb[p + 1]).toBeCloseTo(rgb[p + 2]!, 0);
  const font = await json("builtin", {
    revision: (await state()).revision,
    kind: "font",
  });
  await edit({
    type: "add",
    parent: ["timeline"],
    startFrame: 0,
    mode: "at",
    node: {
      revision: 1,
      tag: "subtitle",
      props: {
        id: "caption",
        duration: "10f",
        content: "你好",
        font: font.path,
        fontSize: 14,
        lineHeight: 1.2,
        color: "#ffffff",
        align: "center",
        x: 32,
        y: 24,
        width: 60,
        height: 30,
        layer: 1,
      },
      children: [],
    },
  });
  const response = await request(
    `frame?revision=${(await state()).revision}&frame=3`,
  );
  expect(response.status).toBe(200);
  expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(200);
  const saved = await json("save", { revision: (await state()).revision });
  expect(saved.dirty).toBe(false);
  const reopened = await json("open", { path: join(dir, "main.tsx") });
  expect(reopened.items.some((i: any) => i.id === "gray")).toBe(true);
  expect(reopened.items.some((i: any) => i.id === "caption")).toBe(true);
}, 60000);
test("multi-selection edits resolve anchors and undo as one action", async () => {
  const original = await state();
  await edit({
    type: "batch",
    sequential: true,
    commands: [
      {
        type: "move",
        path: ["timeline", "image"],
        startFrame: 2,
        mode: "preserve",
      },
      {
        type: "move",
        path: ["timeline", "voice"],
        startFrame: 2,
        mode: "preserve",
      },
    ],
  });
  const moved = await state();
  expect(moved.items.find((i) => i.id === "image")!.startFrame).toBe(2);
  expect(moved.items.find((i) => i.id === "voice")!.startFrame).toBe(2);
  await json("undo", { revision: moved.revision });
  expect((await state()).items.map((i) => [i.id, i.startFrame])).toEqual(
    original.items.map((i) => [i.id, i.startFrame]),
  );
});
test("WebM export with audio disabled is a distinct job and contains VP9 only", async () => {
  const s = await state();
  const { id } = await json("render", {
    revision: s.revision,
    options: { format: "webm", quality: "low", audio: false },
  });
  let job;
  for (let i = 0; i < 300; i++) {
    job = await json(`job?id=${id}`);
    if (job.status !== "running") break;
    await new Promise((r) => setTimeout(r, 100));
  }
  expect(job.status).toBe("complete");
  const output = join(dir, "export.webm");
  await writeFile(
    output,
    new Uint8Array(await (await request(`video?id=${id}`)).arrayBuffer()),
  );
  const probe = Bun.spawn(
    ["ffprobe", "-v", "error", "-show_streams", "-of", "json", output],
    { stdout: "pipe", stderr: "pipe" },
  );
  const data = await new Response(probe.stdout).json();
  expect(await probe.exited).toBe(0);
  expect(data.streams.map((s: any) => s.codec_name)).toEqual(["vp9"]);
}, 60000);
