import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { assertVideoOutputAvailable, defaultVideoOutput, demoNames, demos, parseDemoArgs, productionOptions, renderWorkerArgs, type DemoCommand } from "./demos.ts";

const commands: readonly DemoCommand[] = ["preview", "verify", "render-video"];

test("三条命令共享默认示例与七个命名入口", () => {
  for (const command of commands) {
    expect(parseDemoArgs(command, [])).toEqual({ demo: "idle", help: false, video: false, overwrite: false });
    for (const demo of demoNames) {
      expect(parseDemoArgs(command, [`--demo=${demo}`]).demo).toBe(demo);
      expect(parseDemoArgs(command, ["--demo", demo]).demo).toBe(demo);
    }
  }
});

test("未知、重复、缺值及历史标志明确失败", () => {
  for (const command of commands) {
    for (const args of [["--demo=unknown"], ["--demo"], ["--demo="], ["--demo", "--help"], ["--demo=idle", "--demo=props"], ["--help", "--help"], ["--help=false"], ["--bouncy"], ["--blink"], ["--cat"], ["--actions"], ["--cat-closeup"], ["props"]]) {
      expect(() => parseDemoArgs(command, args)).toThrow();
    }
  }
  expect(() => parseDemoArgs("preview", ["--video"])).toThrow("仅适用于");
  expect(() => parseDemoArgs("preview", ["--output=x.mp4"])).toThrow("不适用于");
  expect(() => parseDemoArgs("preview", ["--overwrite"])).toThrow("不适用于");
  expect(() => parseDemoArgs("render-video", ["--video"])).toThrow("仅适用于");
  expect(() => parseDemoArgs("verify", ["--overwrite"])).toThrow("必须配合");
  expect(() => parseDemoArgs("verify", ["--output=x.mp4"])).toThrow("必须配合");
  expect(() => parseDemoArgs("render-video", ["--output=x.png"])).toThrow(".mp4");
  expect(() => parseDemoArgs("verify", ["--video=false"])).toThrow("不能附带值");
});

test("production 画布和帧数一致，采样包含最后一帧以及每种道具", () => {
  const expected = { idle: [960, 540, 720], actions: [1920, 1080, 1680], props: [1920, 1080, 1800], showcase: [1920, 1080, 5040], expressions: [1920, 1320, 720], hair: [1920, 800, 240], cat: [960, 540, 720] };
  for (const demo of demoNames) {
    const input = productionOptions(demo), frames = demos[demo].frames;
    expect(input.mode).toBe("production");
    expect([input.composition.width, input.composition.height, input.composition.durationInFrames]).toEqual(expected[demo]);
    expect(input.composition.fps).toBe(60);
    expect(frames[0]).toBe(0);
    expect(frames.at(-1)).toBe(input.composition.durationInFrames - 1);
    expect(frames.every((frame, index) => Number.isInteger(frame) && frame >= 0 && frame < input.composition.durationInFrames && (index === 0 || frame > frames[index - 1]!))).toBe(true);
  }
  expect(demos.showcase.frames.some(frame => frame > 30 * 60)).toBe(true);
  for (let prop = 0; prop < 10; prop++) expect(demos.props.frames.some(frame => frame > prop * 180 + 15 && frame < (prop + 1) * 180 - 15)).toBe(true);
});

test("视频子进程只传递统一合同，默认不授权覆盖", () => {
  const options = parseDemoArgs("verify", ["--demo=showcase", "--video", "--output", "demo output.mp4"]);
  const args = renderWorkerArgs(options);
  expect(args[0]).toBe(process.execPath);
  expect(args[1]).toBe(resolve(import.meta.dir, "render-video.ts"));
  expect(args).toContain("--demo=showcase");
  expect(args).toContain(`--output=${resolve("demo output.mp4")}`);
  expect(args).not.toContain("--overwrite");
  expect(renderWorkerArgs(parseDemoArgs("verify", ["--video", "--overwrite"]))).toContain("--overwrite");
  expect(() => renderWorkerArgs(parseDemoArgs("verify", []))).toThrow("只有 --video");
  expect(defaultVideoOutput("props")).toEndWith("verification/voidavatar-props.mp4");
});

test("已有视频在执行渲染之前受保护，显式覆盖才允许", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "voidavatar-cli-"));
  const output = resolve(directory, "existing.mp4");
  try {
    assertVideoOutputAvailable(output, false);
    await writeFile(output, "retain me");
    expect(() => assertVideoOutputAvailable(output, false)).toThrow("视频已存在");
    expect(() => assertVideoOutputAvailable(output, true)).not.toThrow();
    expect(await readFile(output, "utf8")).toBe("retain me");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

async function cli(command: DemoCommand, args: readonly string[]) {
  const worker = Bun.spawn([process.execPath, resolve(import.meta.dir, `${command}.ts`), ...args], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const timeout = setTimeout(() => worker.kill(), 4000);
  try {
    const [exitCode, stdout, stderr] = await Promise.all([worker.exited, new Response(worker.stdout).text(), new Response(worker.stderr).text()]);
    return { exitCode, stdout, stderr };
  } finally { clearTimeout(timeout); worker.kill(); }
}

test("实际 --help 子进程只输出中文帮助，不加载渲染器或长期监听", async () => {
  for (const command of commands) {
    const result = await cli(command, ["--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("用法：");
    expect(result.stdout).toContain("showcase");
    expect(result.stderr).toBe("");
    expect(result.stdout).not.toContain("http://");
  }
}, 15000);

test("实际错误参数在启动 SDK 之前以非零退出", async () => {
  for (const command of commands) {
    const result = await cli(command, ["--bouncy"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("未知参数 --bouncy");
    expect(result.stdout).toBe("");
  }
}, 15000);

test("render 和 verify --video 的真实入口在加载 SDK 前拒绝覆盖文件", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "voidavatar-cli-output-"));
  const output = resolve(directory, "keep.mp4");
  try {
    await writeFile(output, "existing video sentinel");
    for (const command of ["render-video", "verify"] as const) {
      const result = await cli(command, [`--output=${output}`, ...(command === "verify" ? ["--video"] : [])]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("视频已存在");
      expect(result.stdout).toBe("");
      expect(await readFile(output, "utf8")).toBe("existing video sentinel");
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
}, 10000);
