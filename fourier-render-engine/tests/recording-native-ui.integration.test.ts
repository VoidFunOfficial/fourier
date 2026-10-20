import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { decodeRecordingPackage } from "../src/recording-archive.ts";
import { prepareSubtitleRecording } from "../src/subtitle-recording.ts";
import type { NativeBridge, NativeTake, TakeIdentity } from "../../fourier-record/src/native.ts";

const integration = process.env.RUN_RECORD_APP_TESTS === "1" ? test : test.skip;
integration("原生桥接：拒权重试、AAC 分块回填、原生试听、后台恢复和确认导出", async () => {
  const directory = await mkdtemp(join(tmpdir(), "record-native-ui-"));
  const assets = resolve(import.meta.dir, "../../fourier-record/android/app/src/main/assets");
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const name = new URL(request.url).pathname;
    return new Response(Bun.file(join(assets, name === "/" ? "index.html" : name.slice(1))));
  } });
  const browser = await chromium.launch();
  try {
    const path = join(directory, "take.m4a");
    const ffmpeg = Bun.spawn(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=5", "-c:a", "aac", "-b:a", "128k", path], { stderr: "pipe" });
    expect(await ffmpeg.exited).toBe(0);
    const audioBytes = await readFile(path);
    expect(audioBytes.length).toBeGreaterThan(49152); // Exercise multiple bridge chunks.
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, colorScheme: "light" });
    await page.addInitScript(({ base64, bytes }) => {
      const emit = (detail: object) => window.dispatchEvent(new CustomEvent("fourier:native", { detail }));
      const record = (key: string, value: string) => localStorage.setItem(key, value);
      let identity: TakeIdentity;
      let playback = "", exported = "";
      Object.defineProperty(navigator.mediaDevices, "getUserMedia", { value: () => { record("webMicCalled", "yes"); throw new Error("Android must not call web microphone"); } });
      const bridge: NativeBridge = {
        version: () => 3,
        startRecording(value) {
          if (!localStorage.getItem("permissionAttempted")) { record("permissionAttempted", "yes"); emit({ type: "permission-denied", message: "麦克风权限未开启，请允许录音后重试" }); return; }
          identity = JSON.parse(value) as TakeIdentity;
          emit({ type: "recording" }); emit({ type: "meter", level: 0.5, elapsedMs: 5000 });
        },
        stopRecording() {
          const take: NativeTake = { token: "12345678-1234-1234-1234-123456789abc", identity, mimeType: "audio/mp4", bytes, durationMs: 5000 };
          record("pending", JSON.stringify([take])); emit({ type: "complete", take });
        },
        pendingRecordings: () => localStorage.getItem("pending") ?? "[]",
        readRecordingChunk: (_token, offset, length) => btoa(atob(base64).slice(offset, offset + length)),
        acknowledgeRecording() { record("pending", "[]"); record("acknowledged", "yes"); },
        openSettings() { record("settingsOpened", "yes"); },
        beginPlayback() { playback = ""; }, appendPlayback(chunk) { playback += chunk; },
        finishPlayback() { record("playback", playback); emit({ type: "playing" }); },
        stopPlayback() { emit({ type: "playback-ended" }); },
        beginExport(name) { exported = ""; record("exportName", name); }, appendExport(chunk) { exported += chunk; },
        finishExport() { record("export", exported); },
      };
      window.RecorderAndroid = bridge;
    }, { base64: audioBytes.toString("base64"), bytes: audioBytes.length });
    const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
    await page.goto(String(server.url));
    expect(await page.locator(".toolbar").evaluate(element => element.getBoundingClientRect().top)).toBeGreaterThanOrEqual(20);
    const fixture = { format: "fourier-subtitle-record", version: 1, project: { id: "AI 编程 · 第一课", entry: "main.tsx" }, segments: [
      { key: '["line"]', module: "main.tsx", nodeId: "line", text: "你有没有想过，为什么一句话，就能让电脑帮你完成一件事？" },
      { key: '["next"]', module: "main.tsx", nodeId: "next", text: "接下来，我们从第一行代码开始。" },
    ] };
    await page.getByLabel("导入录音包", { exact: true }).setInputFiles({ name: "script.subtitle-record.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(fixture)) });
    await page.getByRole("button", { name: "开始录音", exact: true }).click();
    await page.getByRole("button", { name: "打开麦克风权限设置" }).click();
    expect(await page.evaluate(() => localStorage.getItem("settingsOpened"))).toBe("yes");
    await page.getByRole("button", { name: "开始录音", exact: true }).click();
    await page.getByRole("button", { name: "停止录音", exact: true }).click();
    await page.getByText("本段录音已保存", { exact: true }).waitFor();
    expect(await page.evaluate(() => localStorage.getItem("acknowledged"))).toBe("yes");
    expect(await page.evaluate(() => localStorage.getItem("webMicCalled"))).toBeNull();
    await page.getByRole("button", { name: "试听", exact: true }).click();
    await page.getByRole("button", { name: "停止试听", exact: true }).waitFor();
    expect(await page.evaluate(() => localStorage.getItem("playback"))).toBe(audioBytes.toString("base64"));
    await page.getByRole("button", { name: "停止试听", exact: true }).click();
    await page.getByRole("button", { name: "导出当前进度" }).click();
    await page.getByText("选择保存位置", { exact: true }).waitFor();
    expect(await page.getByRole("button", { name: "导出当前进度" }).isDisabled()).toBe(true);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("fourier:native", { detail: { type: "export-complete", message: "录音包已保存" } })));
    await page.getByText("录音包已保存", { exact: true }).waitFor();
    const exported = decodeRecordingPackage(Buffer.from(await page.evaluate(() => localStorage.getItem("export")!), "base64"));
    expect(await page.evaluate(() => localStorage.getItem("exportName"))).toEndWith(".subtitle-record.zip");
    expect(exported.segments[0]?.audio?.base64).toBe(audioBytes.toString("base64"));
    const prepared = await prepareSubtitleRecording(path, directory);
    expect(prepared.durationSeconds).toBeGreaterThan(4.9);
    // Simulate Android finishing while WebView is suspended: journal survives reload.
    await page.evaluate(({ bytes }) => localStorage.setItem("pending", JSON.stringify([{ token: "12345678-1234-1234-1234-123456789abc", identity: { projectId: "AI 编程 · 第一课", key: '["next"]', module: "main.tsx", text: "接下来，我们从第一行代码开始。" }, mimeType: "audio/mp4", bytes, durationMs: 5000 }])), { bytes: audioBytes.length });
    await page.reload();
    await page.getByText("已恢复并保存上一段录音", { exact: true }).waitFor();
    await page.getByRole("button", { name: "导出完整录音包" }).waitFor();
    expect(await page.evaluate(() => localStorage.getItem("pending"))).toBe("[]");
    expect(errors).toEqual([]);
    const qa = resolve(import.meta.dir, "../../output/fourier-record-v3"); await mkdir(qa, { recursive: true });
    for (const mode of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: mode, reducedMotion: "reduce" });
      await page.screenshot({ path: join(qa, `mobile-${mode}.png`), fullPage: true });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      const minimum = await page.locator("button:visible").evaluateAll(buttons => Math.min(...buttons.map(button => button.getBoundingClientRect().height)));
      expect(minimum).toBeGreaterThanOrEqual(48);
    }
    await page.setViewportSize({ width: 320, height: 700 });
    await page.evaluate(() => { document.documentElement.style.fontSize = "34px"; });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: join(qa, "large-text.png"), fullPage: true });
    await page.evaluate(() => { document.documentElement.style.fontSize = "17px"; });
    await page.setViewportSize({ width: 1100, height: 800 });
    await page.emulateMedia({ colorScheme: "light" });
    await page.screenshot({ path: join(qa, "desktop.png"), fullPage: true });
  } finally { await browser.close(); server.stop(true); await rm(directory, { recursive: true, force: true }); }
}, 60000);
