import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { exportRecordingPackage, readRecordingPackage } from "../src/recording-package.ts";
import { parseRecordingPackage, type SubtitleRecordPackage } from "../src/subtitle-record-protocol.ts";
import { encodeRecordingPackage } from "../src/recording-archive.ts";
import { loadProject } from "../src/project-compiler.ts";
import { parseCli } from "../src/cli.ts";
let directory: string;
let pack: SubtitleRecordPackage;
const imports = 'import { Canvas, defineProject, Project, Timeline, Subtitle, Scene } from "@fourier-video/sdk/project";';
const canvas = '<Canvas width={64} height={48} fps={30} background="#000" colorSpace="sRGB" />';
function subtitle(id: string, text: string, extra = 'record={true} at="0f"') {
  return `<Subtitle id="${id}" content="${text}" ${extra} font="font.otf" fontSize={12} lineHeight={1.2} x={32} y={24} width={64} height={24} layer={1} color="#fff" align="center" />`;
}
function root(recording = "") {
  return `${imports} export default defineProject(<Project id="pack-test" version="1.0" audioSampleRate={48000} ${recording}>${canvas}<Timeline>
    <Scene id="second" src="scene" at="0f" />
    <Scene id="first" src="scene" after="second" />
    ${subtitle("disabled", "不应导出", 'record={true} at="0f" enabled={false}')}
  </Timeline></Project>);`;
}
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "fourier-record-pack-"));
  await mkdir(join(directory, "scene"));
  await writeFile(join(directory, "main.tsx"), root());
  await writeFile(join(directory, "scene/main.tsx"), `${imports} export default defineProject(<Project id="scene-test" version="1.0" audioSampleRate={48000}>${canvas}<Timeline>${subtitle("line", "第一句")}${subtitle("tts", "第二句", 'tts={{}} after="line"')}</Timeline></Project>);`);
  pack = await exportRecordingPackage(join(directory, "main.tsx"), join(directory, "script.subtitle-record.zip"));
});
afterAll(async () => { await rm(directory, { force: true, recursive: true }); });

test("递归导出 record 与 TTS；同一 Scene 的多个实例拥有独立 key，不调用 TTS", () => {
  expect(pack.project).toEqual({ id: "pack-test", entry: "main.tsx" });
  expect(pack.segments).toHaveLength(4);
  expect(new Set(pack.segments.map(s => s.key)).size).toBe(4);
  expect(pack.segments[0]?.key).toBe('["second","line"]');
  expect(pack.segments.find(s => s.key === '["second","line"]')?.text).toBe("第一句");
});

test("音频包按实例覆盖时长，主入口属性与直接包入口一致", async () => {
  const audioFile = join(directory, "test.wav");
  const proc = Bun.spawn(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=0.4", audioFile], { stderr: "pipe" });
  expect(await proc.exited).toBe(0);
  const audio = { mimeType: "audio/wav", base64: (await readFile(audioFile)).toString("base64") };
  // Same source module, different instance audio: must not reuse the first resolved Scene.
  const shortFile = join(directory, "short.wav");
  const short = Bun.spawn(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000:duration=0.2", shortFile], { stderr: "pipe" });
  expect(await short.exited).toBe(0);
  const shortAudio = { mimeType: "audio/wav", base64: (await readFile(shortFile)).toString("base64") };
  const complete = { ...pack, segments: pack.segments.map(segment => ({ ...segment, audio: segment.key === '["first","line"]' ? shortAudio : audio })) };
  const path = join(directory, "done.subtitle-record.zip");
  await writeFile(path, encodeRecordingPackage(complete));
  expect(await readRecordingPackage(path)).toEqual(complete);
  const legacy = join(directory, "legacy.subtitle-record.json");
  await writeFile(legacy, JSON.stringify(complete));
  expect((await loadProject(legacy, { validateAssets: false })).totalFrames).toBe(42);
  const direct = await loadProject(path, { validateAssets: false });
  expect(direct.totalFrames).toBe(42);
  expect(direct.sceneNodes.map(scene => scene.durationFrames)).toEqual([24, 18]);
  expect(direct.sceneNodes[1]?.project.nodes[0]).toMatchObject({ voice: { samples: 9600 }, durationFrames: 6 });
  expect(direct.sceneNodes[0]?.project.nodes[0]).toMatchObject({ voice: { samples: 19200 }, durationFrames: 12 });
  await writeFile(join(directory, "main.tsx"), root('recordingPackage="done.subtitle-record.zip"'));
  expect((await loadProject(join(directory, "main.tsx"), { validateAssets: false })).totalFrames).toBe(direct.totalFrames);
  await writeFile(join(directory, "bad.subtitle-record.zip"), JSON.stringify({ ...complete, segments: complete.segments.map((segment, index) => index ? segment : { ...segment, text: "改过文案" }) }));
  await expect(loadProject(join(directory, "main.tsx"), { validateAssets: false, recordingPackage: join(directory, "bad.subtitle-record.zip") })).rejects.toThrow("字幕已变化");
  await expect(loadProject(join(directory, "script.subtitle-record.zip"), { validateAssets: false })).rejects.toThrow("尚未录完");
  await writeFile(join(directory, "bad.subtitle-record.zip"), JSON.stringify({ ...complete, project: { ...complete.project, id: "other" } }));
  await expect(loadProject(join(directory, "bad.subtitle-record.zip"), { validateAssets: false })).rejects.toThrow("不属于当前工程");
  await writeFile(join(directory, "bad.subtitle-record.zip"), JSON.stringify({ ...complete, segments: complete.segments.slice(1) }));
  await expect(loadProject(join(directory, "bad.subtitle-record.zip"), { validateAssets: false })).rejects.toThrow("缺少字幕");
}, 30000);

test("协议拒绝重复、未知版本、损坏 base64 和路径伪造 key", () => {
  expect(() => parseRecordingPackage({ ...pack, version: 2 })).toThrow();
  expect(() => parseRecordingPackage({ ...pack, segments: [pack.segments[0], pack.segments[0]] })).toThrow();
  expect(() => parseRecordingPackage({ ...pack, segments: [{ ...pack.segments[0], audio: { mimeType: "audio/webm", base64: "###" } }] })).toThrow();
  expect(() => parseRecordingPackage({ ...pack, segments: [{ ...pack.segments[0], key: "../../escape" }] })).toThrow();
});

test("CLI 接受导出、主工程覆盖和包直接渲染参数", () => {
  expect(parseCli(["record-export", "main.tsx", "-o", "lines.subtitle-record.zip"])).toMatchObject({ kind: "record-export" });
  expect(parseCli(["render", "main.tsx", "--recording-package", "done.subtitle-record.zip", "-o", "out.mp4"])).toMatchObject({ options: { recordingPackage: resolve("done.subtitle-record.zip") } });
  expect(parseCli(["render", "done.subtitle-record.zip", "-o", "out.mp4"])).toMatchObject({ kind: "render" });
});

test("嵌套 Template 展开参数文本，禁用 Group 不导出或请求 TTS，保留已有配音", async () => {
  const rootDir = join(directory, "nested");
  await mkdir(join(rootDir, "template"), { recursive: true });
  await writeFile(join(rootDir, "main.tsx"), `${imports} import { Template } from "@fourier-video/sdk/project";
    export default defineProject(<Project id="nested" version="1.0" audioSampleRate={48000}>${canvas}<Timeline>
    <Template id="a" src="template" at="0f" props={{ text: "参数 A" }} />
    <Template id="b" src="template" after="a" props={{ text: "参数 B" }} />
    </Timeline></Project>);`);
  await writeFile(join(rootDir, "template/main.tsx"), `${imports} import { defineTemplate, field, Group } from "@fourier-video/sdk";
    export default defineTemplate({ schema: { text: field.string() }, render: ({ text }) =>
    <Project id="template" version="1.0" audioSampleRate={48000}>${canvas}<Timeline>
    <Subtitle id="line" content={text} record recordSrc="voice.wav" at="0f" font="font.otf" fontSize={12} lineHeight={1.2} x={32} y={24} width={64} height={24} layer={1} color="#fff" align="center" />
    <Group id="disabled" at="0f" mode="sequence" enabled={false}>${subtitle("disabled-line", "不导出", 'tts={{}}')}</Group>
    </Timeline></Project> });`);
  // Export embeds containers without invoking the decoder. Invalid audio is rejected at render time.
  await writeFile(join(rootDir, "template/voice.wav"), "fixture-container");
  const result = await exportRecordingPackage(join(rootDir, "main.tsx"), join(rootDir, "nested.subtitle-record.zip"));
  expect(result.segments.map(item => [item.key, item.text])).toEqual([
    ['["a","line"]', "参数 A"], ['["b","line"]', "参数 B"],
  ]);
  expect(Buffer.from(result.segments[0]!.audio!.base64, "base64").toString()).toBe("fixture-container");
  await expect(exportRecordingPackage(join(rootDir, "main.tsx"), join(rootDir, "nested.subtitle-record.zip"))).rejects.toThrow("EEXIST");
}, 30000);
