import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Canvas, defineProject, Image, Project, serializeProjectDefinition, Subtitle, Timeline } from "@fourier-video/sdk/project";
import { compileProjectDeclaration, resolveProjectDefinition } from "../src/project-compiler.ts";
import { buildFfmpegPlan } from "../src/ffmpeg.ts";
import { missingRecordingWarnings, prepareSubtitleRecording } from "../src/subtitle-recording.ts";
import type { SubtitleProps } from "@fourier-video/sdk/project";
import type { SubtitleTtsArtifact } from "../src/types.ts";

const audio: SubtitleTtsArtifact = { sourcePath: "/tmp/record.wav", samples: 48001, sampleRate: 48000, durationSeconds: 48001 / 48000 };
const subtitle = (props: Partial<SubtitleProps> = {}) => <Subtitle id="line" content="录音字幕" font="font.otf" fontSize={12} lineHeight={1.2}
  x={32} y={24} width={64} height={24} layer={1} color="#fff" align="center" {...props} />;
const image = <Image id="tail" after="line" duration="4f" src="image.png" fit="contain" x={32} y={24} width={64} height={48} layer={0} />;
function declaration(props: Partial<SubtitleProps> = {}) {
  return serializeProjectDefinition(defineProject(<Project id="record-test" version="1.0" audioSampleRate={48000}>
    <Canvas width={64} height={48} fps={30} background="#000" colorSpace="sRGB" />
    <Timeline>{subtitle({ at: "15f", ...props })}{image}</Timeline>
  </Project>));
}
const compile = (props: Partial<SubtitleProps>) => compileProjectDeclaration(declaration(props), {
  projectDir: "/tmp", validateAssets: false, recordingArtifacts: new Map([["line", audio]]),
});

describe("Subtitle record", () => {
  test("默认关闭，不改变普通字幕或产生缺失配音警告", () => {
    const project = compile({ duration: "7f" });
    expect(project.nodes[0]).toMatchObject({ record: false, durationFrames: 7 });
    expect(missingRecordingWarnings(project)).toEqual([]);
  });
  test("缺失录音使用原时长或三秒占位并警告，仍可生成静音 FFmpeg 计划", () => {
    const project = compile({ record: true, duration: "7f" });
    expect(project.nodes[0]).toMatchObject({ record: true, durationFrames: 7 });
    expect(missingRecordingWarnings(project)).toHaveLength(1);
    const plan = buildFfmpegPlan(project, new Map([["line", { nodeId: "line", type: "static" as const, path: "/tmp/caption.png", width: 64, height: 24 }]]), "/tmp/output.mp4", { output: "/tmp/output.mp4" });
    expect(plan.args).not.toContain(audio.sourcePath);
    expect(plan.args.join(" ")).toContain("anullsrc");
    expect(compile({ record: true }).nodes[0]?.durationFrames).toBe(90);
    expect(missingRecordingWarnings(compile({ record: true, enabled: false }))).toEqual([]);
  });
  test("实际音频覆盖占位时长，向上取整、对齐起点和 after，加入混音", () => {
    const project = compile({ record: true, recordSrc: "voice.webm", duration: "7f" });
    expect(project.nodes[0]).toMatchObject({ startFrame: 15, endFrame: 46, durationFrames: 31, voice: { samples: 48001 } });
    expect(project.nodes[1]?.startFrame).toBe(46);
    expect(missingRecordingWarnings(project)).toEqual([]);
    const plan = buildFfmpegPlan(project, new Map([["line", { nodeId: "line", type: "static" as const, path: "/tmp/caption.png", width: 64, height: 24 }]]), "/tmp/output.mp4", { output: "/tmp/output.mp4" });
    expect(plan.args).toContain(audio.sourcePath);
    expect(plan.filterGraph).toContain("adelay=delays=24000S:all=1");
  });
  test("顺序组随录音时长对齐", () => {
    const value = declaration({ record: true });
    const root = value.root;
    const line = root.children[1]!.children[0]!;
    const { at, ...props } = line.props;
    const tail = root.children[1]!.children[1]!;
    const { after, ...tailProps } = tail.props;
    const group = { revision: 1 as const, tag: "group", props: { id: "lines", mode: "sequence", at: "10f" }, children: [
      { ...line, props: { ...props, recordSrc: "voice.wav" } }, { ...tail, props: tailProps },
    ] };
    const definition = { ...value, root: { ...root, children: [root.children[0]!, { ...root.children[1]!, children: [group] }] } };
    const project = compileProjectDeclaration(definition, { projectDir: "/tmp", validateAssets: false, recordingArtifacts: new Map([["line", audio]]) });
    expect(project.nodes[0]?.startFrame).toBe(10);
    expect(project.nodes[1]?.startFrame).toBe(41);
  });
  test("record 与 TTS 冲突，未准备的录音不能伪装为已配音", () => {
    expect(() => compile({ record: true, tts: {} })).toThrow("record 与 tts");
    expect(() => compileProjectDeclaration(declaration({ record: true, recordSrc: "voice.wav" }), { projectDir: "/tmp", validateAssets: false })).toThrow("录音尚未准备");
  });
});

let directory: string;
beforeAll(async () => { directory = await mkdtemp(join(tmpdir(), "subtitle-record-")); });
afterAll(async () => { await rm(directory, { recursive: true, force: true }); });
test("解码真实浏览器 WebM 容器并保存精确 PCM 时长；拒绝无音轨文件", async () => {
  const source = join(directory, "voice.webm");
  const child = Bun.spawn(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1.01", "-c:a", "libopus", source], { stdout: "ignore", stderr: "pipe" });
  expect(await child.exited).toBe(0);
  const prepared = await prepareSubtitleRecording(source, directory);
  expect(prepared.samples).toBe(48480);
  expect(await prepareSubtitleRecording(source, directory)).toEqual(prepared);
  const project = await resolveProjectDefinition(declaration({ record: true, recordSrc: "voice.webm", duration: "3s" }), join(directory, "main.tsx"), { validateAssets: false });
  expect(project.nodes[0]).toMatchObject({ durationFrames: 31, voice: { samples: 48480 } });
  expect(project.nodes[1]?.startFrame).toBe(46);
  await writeFile(join(directory, "invalid.wav"), "not audio");
  await expect(prepareSubtitleRecording(join(directory, "invalid.wav"), directory)).rejects.toThrow("没有可解码的音频");
});
