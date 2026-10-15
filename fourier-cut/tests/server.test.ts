import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdtemp,
  rm,
  writeFile,
  readFile,
  mkdir,
  symlink,
  realpath,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startCutServer } from "../src/server/server.ts";
import type { ProjectView, EditPreview } from "../src/model/types.ts";
import { fixtureSource } from "./fixtures.ts";
let app: Awaited<ReturnType<typeof startCutServer>>;
let directory: string;
let base: string;
let entry: string;
const request = (
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) =>
  fetch(base + path, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${app.token}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
const state = async () =>
  (await (await request("state")).json()) as ProjectView;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "fourier-cut-http-"));
  entry = join(directory, "main.tsx");
  await writeFile(entry, fixtureSource);
  const process = Bun.spawn(
    [
      "ffmpeg",
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=red:s=64x48",
      "-frames:v",
      "1",
      join(directory, "image.png"),
    ],
    { stderr: "pipe", stdout: "ignore" },
  );
  if ((await process.exited) !== 0)
    throw new Error(await new Response(process.stderr).text());
  app = await startCutServer({ root: directory, project: entry, port: 0 });
  base = `http://127.0.0.1:${app.server.port}/api/`;
}, 60_000);
afterAll(async () => {
  await app?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

describe("Fourier Cut local bridge", () => {
  test("serves a bundled editor, authenticates every API and rejects cross-origin writes", async () => {
    expect((await fetch(`http://127.0.0.1:${app.server.port}/`)).status).toBe(
      200,
    );
    expect((await fetch(base + "state")).status).toBe(401);
    expect(
      (
        await request(
          "undo",
          { revision: 1 },
          { Origin: "https://other.invalid" },
        )
      ).status,
    ).toBe(403);
    expect((await state()).name).toBe("computed");
  });
  test("path traversal and symlink escapes cannot read files outside the selected root", async () => {
    await symlink("/etc/hosts", join(directory, "escape.png"));
    expect((await request("asset?path=escape.png")).status).toBe(400);
    expect((await request("asset?path=../../etc/hosts")).status).toBe(400);
    expect((await request("open", { path: "/etc/hosts" })).status).toBe(400);
    expect((await state()).path).toBe(await realpath(entry));
  });
  test("API cannot bypass the mandatory choice, preview and versioned commit", async () => {
    const before = await state();
    expect(
      (
        await request("preview-edit", {
          revision: before.revision,
          command: {
            type: "move",
            path: ["timeline", "group", "b"],
            startFrame: 80,
          },
        })
      ).status,
    ).toBe(400);
    expect(
      (await request("commit", { revision: before.revision, token: "made-up" }))
        .status,
    ).toBe(400);
    const previewResponse = await request("preview-edit", {
      revision: before.revision,
      command: {
        type: "move",
        path: ["timeline", "group", "b"],
        startFrame: 75,
        mode: "group-offset",
      },
    });
    expect(previewResponse.status).toBe(200);
    const preview = (await previewResponse.json()) as EditPreview;
    expect((await state()).revision).toBe(before.revision);
    expect(
      (
        await request("commit", {
          revision: before.revision,
          token: preview.token,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await request("commit", {
          revision: before.revision,
          token: preview.token,
        })
      ).status,
    ).toBe(400);
    const after = await state();
    expect(after.items.find((item) => item.id === "b")!.startFrame).toBe(75);
    expect((await request("open", { path: entry })).status).toBe(400);
    expect(await readFile(entry, "utf8")).toBe(fixtureSource);
  });
  test("clean frame previews use the native Fourier renderer even when preview props are absent", async () => {
    const view = await state();
    const response = await request(`frame?frame=40&revision=${view.revision}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("image/png");
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect([...bytes.slice(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(new DataView(bytes.buffer).getUint32(16)).toBe(64);
    const png = join(directory, "frame.png");
    await writeFile(png, bytes);
    const decode = Bun.spawn(
      [
        "ffmpeg",
        "-v",
        "error",
        "-i",
        png,
        "-frames:v",
        "1",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "pipe:1",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const pixels = new Uint8Array(
      await new Response(decode.stdout).arrayBuffer(),
    );
    expect(await decode.exited).toBe(0);
    const middle = (24 * 64 + 32) * 3;
    expect(pixels[middle]!).toBeGreaterThan(240);
    expect(pixels[middle + 1]!).toBeLessThan(10);
    expect(
      (await request(`frame?frame=40&revision=${view.revision - 1}`)).status,
    ).toBe(400);
  }, 60_000);
  test("render exports the unsaved edited declaration with the resolved duration and supports Range playback", async () => {
    const view = await state();
    const response = await request("render", { revision: view.revision });
    expect(response.status).toBe(200);
    const { id } = (await response.json()) as { id: string };
    let status = "running";
    let message = "";
    for (let index = 0; index < 300 && status === "running"; index++) {
      const job = (await (await request(`job?id=${id}`)).json()) as {
        status: string;
        message: string;
      };
      status = job.status;
      message = job.message;
      if (status === "running")
        await new Promise((done) => setTimeout(done, 100));
    }
    if (status !== "complete") throw new Error(message);
    const video = await request(`video?id=${id}`);
    expect(video.status).toBe(200);
    const target = join(directory, "result.mp4");
    await writeFile(target, new Uint8Array(await video.arrayBuffer()));
    const probe = Bun.spawn(
      [
        "ffprobe",
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=nb_frames",
        "-of",
        "json",
        target,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const info = (await new Response(probe.stdout).json()) as {
      streams: { nb_frames: string }[];
    };
    expect(await probe.exited).toBe(0);
    expect(Number(info.streams[0]!.nb_frames)).toBe(view.totalFrames);
    const range = await request(`video?id=${id}`, undefined, {
      Range: "bytes=0-99",
    });
    expect(range.status).toBe(206);
    expect((await range.arrayBuffer()).byteLength).toBe(100);
    expect(await readFile(entry, "utf8")).toBe(fixtureSource);
  }, 60_000);
  test("SVG assets and Transform fill render real pixels in editor frames and exported video", async () => {
    const folder = join(directory, "svg");
    await mkdir(folder);
    await writeFile(
      join(folder, "card.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="48"><rect width="64" height="48" fill="#00ff00"/></svg>',
    );
    const source = `import {Canvas,Project,Timeline,Image,Transform,defineProject} from "@fourier-video/sdk/project";
export default defineProject(<Project id="svg" version="1.0" audioSampleRate={48000}><Canvas width={64} height={48} fps={30} background="#000000" colorSpace="sRGB"/><Timeline><Image id="card" at="0f" duration="30f" src="card.svg" fit="contain" x={32} y={24} width={64} height={48} layer={0}><Transform id="fade" at="0f" duration="10f" fill="forwards" easing="linear" keyframes={[{offset:0,translateX:0,translateY:0,scaleX:1,scaleY:1,rotation:0,opacity:0},{offset:1,translateX:0,translateY:0,scaleX:1,scaleY:1,rotation:0,opacity:1}]}/></Image></Timeline></Project>);`;
    await writeFile(join(folder, "main.tsx"), source);
    const opened = await request("open", { path: folder, discard: true });
    expect(opened.status).toBe(200);
    const view = (await opened.json()) as ProjectView;
    for (const frame of [0, 15]) {
      const response = await request(
        `frame?frame=${frame}&revision=${view.revision}`,
      );
      expect(response.status).toBe(200);
      const file = join(folder, `${frame}.png`);
      await writeFile(file, new Uint8Array(await response.arrayBuffer()));
      const decode = Bun.spawn(
        [
          "ffmpeg",
          "-v",
          "error",
          "-i",
          file,
          "-frames:v",
          "1",
          "-f",
          "rawvideo",
          "-pix_fmt",
          "rgb24",
          "pipe:1",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const pixels = new Uint8Array(
        await new Response(decode.stdout).arrayBuffer(),
      );
      expect(await decode.exited).toBe(0);
      const green = pixels[(24 * 64 + 32) * 3 + 1]!;
      if (frame === 0) expect(green).toBeLessThan(10);
      else expect(green).toBeGreaterThan(240);
    }
    const { id } = (await (
      await request("render", { revision: view.revision })
    ).json()) as { id: string };
    let status = "running";
    for (let index = 0; index < 300 && status === "running"; index++) {
      const job = (await (await request(`job?id=${id}`)).json()) as {
        status: string;
        message: string;
      };
      status = job.status;
      if (status === "error") throw new Error(job.message);
      if (status === "running")
        await new Promise((done) => setTimeout(done, 100));
    }
    expect(status).toBe("complete");
    const video = join(folder, "svg.mp4");
    await writeFile(
      video,
      new Uint8Array(await (await request(`video?id=${id}`)).arrayBuffer()),
    );
    const decode = Bun.spawn(
      [
        "ffmpeg",
        "-v",
        "error",
        "-ss",
        "0.5",
        "-i",
        video,
        "-frames:v",
        "1",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "pipe:1",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const pixels = new Uint8Array(
      await new Response(decode.stdout).arrayBuffer(),
    );
    expect(await decode.exited).toBe(0);
    expect(pixels[(24 * 64 + 32) * 3 + 1]!).toBeGreaterThan(230);
  }, 60_000);
});
