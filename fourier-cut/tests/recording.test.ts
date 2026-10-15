import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm, copyFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CutSession } from "../src/server/session.ts";
import { startCutServer } from "../src/server/server.ts";
import { ffmpeg } from "../src/server/media.ts";
let directory: string;
let entry: string;
const source = `import { Canvas, Project, Timeline, Subtitle, defineProject } from "@fourier-video/sdk/project";
export default defineProject(<Project id="recording" version="1.0" audioSampleRate={48000}>
<Canvas width={64} height={48} fps={30} background="#000000" colorSpace="sRGB" />
<Timeline><Subtitle id="line" at="0f" record={true} duration="3f" content="录音" font="font.otf" fontSize={12} lineHeight={1.2} color="#ffffff" align="center" x={32} y={24} width={60} height={20} layer={0}/>
<Subtitle id="tail" after="line" duration="3f" content="后续" font="font.otf" fontSize={12} lineHeight={1.2} color="#ffffff" align="center" x={32} y={24} width={60} height={20} layer={0}/></Timeline></Project>);`;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "cut-recording-"));
  entry = join(directory, "main.tsx");
  await writeFile(entry, source);
  await copyFile(join(import.meta.dir, "../src/builtin/fonts/NotoSansSC-Regular.otf"), join(directory, "font.otf"));
  await ffmpeg(["-f", "lavfi", "-i", "sine=frequency=440:duration=0.21:sample_rate=48000", join(directory, "voice.wav")]);
});
afterAll(async () => { await rm(directory, { recursive: true, force: true }); });

test("配音导入后时间线联动，支持撤销、重做、保存与重新打开", async () => {
  const session = await CutSession.open(entry);
  const preview = await session.preview({ type: "properties", path: ["timeline", "line"], values: { recordSrc: "voice.wav" } }, session.revision);
  expect(preview.impacts.find(item => item.id === "tail")?.after?.start).toBe(7);
  session.commit(preview.token, preview.revision);
  expect(session.view.items[0]?.durationFrames).toBe(7);
  expect(session.view.items[1]?.startFrame).toBe(7);
  await expect(session.preview({ type: "resize", path: ["timeline", "line"], durationFrames: 4, mode: "preserve" }, session.revision)).rejects.toThrow("配音字幕时长由音频推导");
  await expect(session.preview({ type: "split", path: ["timeline", "line"], frame: 4, mode: "preserve" }, session.revision)).rejects.toThrow("时间由组件或内容驱动");
  session.undo(session.revision);
  expect(session.view.items[0]?.durationFrames).toBe(3);
  session.redo(session.revision);
  await session.save(session.revision);
  const reopened = await CutSession.open(entry);
  expect(reopened.view.items[0]?.props.recordSrc).toBe("voice.wav");
  expect(reopened.view.items[1]?.startFrame).toBe(7);
  const removed = await reopened.preview({ type: "properties", path: ["timeline", "line"], values: { recordSrc: "" } }, reopened.revision);
  reopened.commit(removed.token, removed.revision);
  expect(reopened.view.items[0]?.durationFrames).toBe(3);
}, 30000);

test("缺失配音返回警告且实际导出静音视频", async () => {
  const silentDir = join(directory, "silent");
  await mkdir(silentDir);
  await copyFile(join(directory, "font.otf"), join(silentDir, "font.otf"));
  const silentEntry = join(silentDir, "main.tsx");
  await writeFile(silentEntry, source);
  const app = await startCutServer({ root: directory, project: silentEntry, port: 0 });
  try {
    const base = `http://127.0.0.1:${app.server.port}/api/`;
    const headers = { Authorization: `Bearer ${app.token}`, "Content-Type": "application/json" };
    const response = await fetch(base + "render", { method: "POST", headers, body: JSON.stringify({ revision: 1 }) });
    expect(response.status).toBe(200);
    const result = await response.json() as { id: string; warnings: string[] };
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("静音");
    let status = "running";
    for (let tries = 0; tries < 200 && status === "running"; tries++) {
      await Bun.sleep(100);
      const job = await (await fetch(base + `job?id=${result.id}`, { headers })).json() as { status: string; message: string };
      status = job.status;
      if (status === "error") throw new Error(job.message);
    }
    expect(status).toBe("complete");
    const video = await fetch(base + `video?id=${result.id}`, { headers });
    const output = join(directory, "silent.mp4");
    await Bun.write(output, await video.arrayBuffer());
    const pcm = new Int16Array(await ffmpeg(["-i", output, "-vn", "-f", "s16le", "-ac", "1", "pipe:1"]));
    expect(pcm.length).toBeGreaterThan(0);
    expect(pcm.every(sample => sample === 0)).toBe(true);
  } finally { await app.close(); }
}, 60000);
