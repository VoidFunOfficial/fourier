import { describe, expect, test } from "bun:test";
import type { CDPSession } from "playwright";
import {
  browserInitTimeout,
  captureHeadlessCommittedViewport,
  chromiumLaunchOptions,
  initializeHeadlessFrameControl,
  synchronizeHeadlessFrameControl,
} from "../src/browser-platform.ts";

function cdpMock(
  handler: (
    method: string,
    params: Record<string, unknown> | undefined,
  ) => unknown,
  calls: Array<{ method: string; params?: Record<string, unknown> }>,
): CDPSession {
  return {
    async send(method: string, params?: Record<string, unknown>) {
      calls.push({ method, ...(params === undefined ? {} : { params }) });
      return handler(method, params);
    },
  } as unknown as CDPSession;
}

describe("Chromium compositor capture", () => {
  test("显式并行导出移除 Linux 单进程限制，快速模式解除固定刷新率限制", () => {
    for (const fast of [false, true]) {
      const options = chromiumLaunchOptions(
        "linux",
        "single-process",
        fast,
        true,
      );
      expect(options.args).not.toContain("--single-process");
      expect(options.args).not.toContain("--renderer-process-limit=1");
      expect(options.args).not.toContain("--disable-threaded-animation");
      expect(options.args).toContain("--disable-dev-shm-usage");
    }
    expect(
      chromiumLaunchOptions("darwin", "single-process", true, true).args,
    ).toContain("--disable-frame-rate-limit");
  });
  test("macOS 默认启用 Metal GPU、CanvasDrawElement 与无帧率上限", () => {
    const previous = process.env.FOURIER_DISABLE_GPU;
    try {
      delete process.env.FOURIER_DISABLE_GPU;
      const options = chromiumLaunchOptions("darwin");
      expect(options.headless).toBe(true);
      expect(options.args).toContain("--use-angle=metal");
      expect(options.args).toContain(
        "--enable-blink-features=CanvasDrawElement",
      );
      expect(options.args).toContain("--disable-frame-rate-limit");
      expect(options.args).not.toContain("--disable-gpu");
    } finally {
      if (previous === undefined) delete process.env.FOURIER_DISABLE_GPU;
      else process.env.FOURIER_DISABLE_GPU = previous;
    }
  });

  test("本地桌面默认启用真实 Metal GPU 光栅化并允许 FOURIER_DISABLE_GPU=1 回退", () => {
    const previous = process.env.FOURIER_DISABLE_GPU;
    const previousTimeout = Bun.env.FOURIER_DOM_TIMEOUT_MS;
    try {
      delete process.env.FOURIER_DISABLE_GPU;
      delete Bun.env.FOURIER_DOM_TIMEOUT_MS;
      const macFast = chromiumLaunchOptions(
        "darwin",
        "single-process",
        "fast",
        false,
      );
      expect(macFast.args).not.toContain("--disable-gpu");
      expect(macFast.args).toContain("--use-gl=angle");
      expect(macFast.args).toContain("--use-angle=metal");
      expect(macFast.args).toContain("--ignore-gpu-blocklist");
      expect(macFast.args).toContain("--enable-webgl");
      expect(macFast.args).toContain("--disable-frame-rate-limit");
      const macDeterministicGpu = chromiumLaunchOptions(
        "darwin",
        "single-process",
        "deterministic",
        false,
        true,
      );
      expect(macDeterministicGpu.args).toContain("--use-angle=metal");
      expect(macDeterministicGpu.args).not.toContain("--disable-gpu");
      expect(
        chromiumLaunchOptions("linux", "single-process", "fast", false).args,
      ).toContain("--disable-gpu");
      expect(browserInitTimeout("darwin")).toBe(60_000);
      expect(browserInitTimeout("linux")).toBe(90_000);
      Bun.env.FOURIER_DOM_TIMEOUT_MS = "120000";
      expect(browserInitTimeout("darwin")).toBe(120_000);
      process.env.FOURIER_DISABLE_GPU = "1";
      expect(
        chromiumLaunchOptions("darwin", "single-process", "fast", false).args,
      ).toContain("--disable-gpu");
    } finally {
      if (previous === undefined) delete process.env.FOURIER_DISABLE_GPU;
      else process.env.FOURIER_DISABLE_GPU = previous;
      if (previousTimeout === undefined) delete Bun.env.FOURIER_DOM_TIMEOUT_MS;
      else Bun.env.FOURIER_DOM_TIMEOUT_MS = previousTimeout;
    }
  });

  test("Linux 默认启用多进程渲染，仅 FOURIER_LINUX_SINGLE_PROCESS=1 时回退单进程容器模式", () => {
    const previous = process.env.FOURIER_LINUX_SINGLE_PROCESS;
    try {
      delete process.env.FOURIER_LINUX_SINGLE_PROCESS;
      const defaultLinux = chromiumLaunchOptions("linux");
      expect(defaultLinux.headless).toBe(true);
      expect(defaultLinux.chromiumSandbox).toBe(false);
      expect(defaultLinux.args).not.toContain("--single-process");
      expect(defaultLinux.args).not.toContain("--renderer-process-limit=1");
      expect(defaultLinux.args).toContain("--disable-dev-shm-usage");
      expect(defaultLinux.args).toContain("--disable-frame-rate-limit");

      process.env.FOURIER_LINUX_SINGLE_PROCESS = "1";
      const options = chromiumLaunchOptions("linux");
      expect(options.args).toContain("--single-process");
      expect(options.args).toContain("--renderer-process-limit=1");
      expect(options.args).toContain("--no-zygote");
      expect(options.args).toContain("--disable-dev-shm-usage");
      expect(options.args).toContain("--disable-threaded-animation");
      expect(options.args).toContain("--disable-threaded-scrolling");

      const compat = chromiumLaunchOptions("linux", "single-renderer");
      expect(compat.headless).toBe(true);
      expect(compat.args).not.toContain("--single-process");
      expect(compat.args).not.toContain("--no-zygote");
      expect(compat.args).toContain("--renderer-process-limit=1");
      expect(compat.args).toContain("--disable-threaded-animation");
      expect(compat.args).toContain("--disable-threaded-scrolling");
    } finally {
      if (previous === undefined)
        delete process.env.FOURIER_LINUX_SINGLE_PROCESS;
      else process.env.FOURIER_LINUX_SINGLE_PROCESS = previous;
    }
  });

  test("初始化 Page/虚拟时间并发送无截图的首个 BeginFrame", async () => {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> =
      [];
    const control = await initializeHeadlessFrameControl(
      cdpMock(
        (method) =>
          method === "Emulation.setVirtualTimePolicy"
            ? { virtualTimeTicksBase: 100 }
            : {},
        calls,
      ),
    );

    expect(control.nextFrameTimeTicks).toBeCloseTo(100 + 1000 / 60);
    expect(calls.map(({ method }) => method)).toEqual([
      "Page.enable",
      "Emulation.setVirtualTimePolicy",
      "HeadlessExperimental.beginFrame",
    ]);
    expect(calls[2]?.params).toMatchObject({
      frameTimeTicks: 100,
      noDisplayUpdates: false,
    });
  });

  test("截图 BeginFrame 使用严格递增的 frameTimeTicks", async () => {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> =
      [];
    const control = { nextFrameTimeTicks: 100 };
    const result = await captureHeadlessCommittedViewport(
      cdpMock(() => ({ screenshotData: "inline-png", hasDamage: true }), calls),
      control,
    );

    expect(result).toEqual({ data: "inline-png", hasDamage: true });
    expect(calls[0]?.params?.frameTimeTicks).toBe(100);
    expect(control.nextFrameTimeTicks).toBeCloseTo(100 + 1000 / 60);
  });

  test("虚拟时间重新对齐不能回退或复用已发送的 BeginFrame 时间", () => {
    const control = { nextFrameTimeTicks: 100 + 1000 / 60 };

    synchronizeHeadlessFrameControl(control, 100);
    expect(control.nextFrameTimeTicks).toBeCloseTo(100 + 1000 / 60);

    synchronizeHeadlessFrameControl(control, 200);
    expect(control.nextFrameTimeTicks).toBe(200);
  });

  test("截图缺失时仍只用 BeginFrame 刷新并重试", async () => {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> =
      [];
    let frame = 0;
    const result = await captureHeadlessCommittedViewport(
      cdpMock(
        () =>
          ++frame === 3
            ? { screenshotData: "retry-png", hasDamage: true }
            : { hasDamage: false },
        calls,
      ),
      { nextFrameTimeTicks: 100 },
    );

    expect(result).toEqual({ data: "retry-png", hasDamage: true });
    expect(calls.map(({ method }) => method)).toEqual([
      "HeadlessExperimental.beginFrame",
      "HeadlessExperimental.beginFrame",
      "HeadlessExperimental.beginFrame",
    ]);
    expect(calls.map(({ params }) => params?.frameTimeTicks)).toEqual([
      100,
      100 + 1000 / 60,
      100 + 2000 / 60,
    ]);
  });

  test("连续缺失 screenshotData 时进行有界重试", async () => {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> =
      [];
    await expect(
      captureHeadlessCommittedViewport(
        cdpMock(() => ({ hasDamage: false }), calls),
        { nextFrameTimeTicks: 100 },
      ),
    ).rejects.toMatchObject({
      code: "DOM_COMPOSITOR_SCREENSHOT_MISSING",
    });

    expect(calls).toHaveLength(5);
    expect(
      calls.filter(({ params }) => params?.screenshot !== undefined),
    ).toHaveLength(3);
  });
});
