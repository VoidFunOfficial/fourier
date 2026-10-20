import { expect, test } from "bun:test";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { exportRecordingPackage } from "../src/recording-package.ts";
import { decodeRecordingPackage } from "../src/recording-archive.ts";
import { loadProject } from "../src/project-compiler.ts";
import { renderProject } from "../src/renderer.ts";

const integration = process.env.RUN_RECORD_APP_TESTS === "1" ? test : test.skip;
integration("手机布局导入、逐段录音、恢复、导出并真实渲染带声音视频", async () => {
  const directory = await mkdtemp(join(tmpdir(), "fourier-record-app-"));
  const assets = resolve(import.meta.dir, "../../fourier-record/android/app/src/main/assets");
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = new URL(request.url).pathname;
    if (!["/", "/index.html", "/app.js", "/app.css"].includes(path)) return new Response("Not found", { status: 404 });
    return new Response(Bun.file(join(assets, path === "/" ? "index.html" : path.slice(1))));
  } });
  const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });
  try {
    const entry = join(directory, "main.tsx");
    await copyFile(resolve(import.meta.dir, "../../fourier-sdk/placeholder/fonts/TestFont.ttf"), join(directory, "font.ttf"));
    await writeFile(entry, `import { Canvas, defineProject, Project, Timeline, Subtitle } from "@fourier-video/sdk/project";
      export default defineProject(<Project id="record-app-test" version="1.0" audioSampleRate={48000}>
      <Canvas width={320} height={180} fps={10} background="#182034" colorSpace="sRGB" /><Timeline>
      <Subtitle id="line" at="0f" record content="Record one sentence." font="font.ttf" fontSize={16} lineHeight={1.2} x={160} y={90} width={300} height={60} layer={1} color="#fff" align="center" />
      </Timeline></Project>);`);
    const input = join(directory, "script.subtitle-record.zip");
    await exportRecordingPackage(entry, input);
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, permissions: ["microphone"], acceptDownloads: true });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(String(server.url));
    await page.getByLabel("导入录音包").setInputFiles(input);
    await page.getByText("Record one sentence.", { exact: true }).first().waitFor();
    await page.getByRole("button", { name: "开始录音", exact: true }).click();
    await page.locator("time").filter({ hasText: "00:01" }).waitFor();
    await page.getByRole("button", { name: /停止录音/ }).click();
    await page.getByText("本段录音已保存", { exact: true }).waitFor();
    expect(await page.locator("audio").getAttribute("src")).toStartWith("data:audio/webm");
    await page.reload();
    await page.getByRole("button", { name: "重录本段", exact: true }).waitFor();
    await page.getByRole("button", { name: "试听", exact: true }).click();
    expect(await page.locator("audio").evaluate(element => (element as HTMLAudioElement).paused)).toBe(false);
    await page.getByRole("button", { name: "停止试听", exact: true }).click();
    if (process.env.RECORD_APP_SCREENSHOT) await page.screenshot({ path: process.env.RECORD_APP_SCREENSHOT, fullPage: true });
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "导出完整录音包" }).click();
    const exported = join(directory, "done.subtitle-record.zip");
    const downloaded = await download;
    expect(downloaded.suggestedFilename()).toEndWith(".subtitle-record.zip");
    await downloaded.saveAs(exported);
    const pack = decodeRecordingPackage(await readFile(exported));
    expect(pack.segments[0]?.audio?.base64.length).toBeGreaterThan(100);
    expect(errors).toEqual([]);
    page.on("dialog", dialog => dialog.accept());
    await page.getByLabel("导入录音包").setInputFiles(exported);
    await page.getByText("已导入并保存到本机", { exact: true }).waitFor();
    await page.getByRole("button", { name: "重录本段", exact: true }).waitFor();
    const project = await loadProject(exported);
    expect(project.nodes[0]?.durationFrames).toBeGreaterThan(5);
    const output = join(directory, "narrated.mp4");
    await renderProject(exported, { output, videoEncoder: "libx264", preset: "ultrafast", ffmpegThreads: 1 });
    const probe = Bun.spawn(["ffprobe", "-v", "error", "-show_streams", "-of", "json", output], { stdout: "pipe" });
    const streams = (await new Response(probe.stdout).json()).streams;
    expect(await probe.exited).toBe(0);
    expect(streams.some((stream: { codec_type: string }) => stream.codec_type === "audio")).toBe(true);
    // An audio stream alone can be silence; decode it and verify nonzero samples.
    const decode = Bun.spawn(["ffmpeg", "-v", "error", "-i", output, "-map", "0:a:0", "-f", "s16le", "pipe:1"], { stdout: "pipe", stderr: "pipe" });
    const pcm = new Uint8Array(await new Response(decode.stdout).arrayBuffer());
    expect(await decode.exited).toBe(0);
    expect(pcm.some(byte => byte !== 0)).toBe(true);
    await context.close();
  } finally { await browser.close(); server.stop(true); await rm(directory, { force: true, recursive: true }); }
}, 60000);
