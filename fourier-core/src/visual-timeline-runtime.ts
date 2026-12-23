import { createHash, randomUUID } from "node:crypto";
import { availableParallelism } from "node:os";
import {
  type Browser,
  type BrowserContext,
  type CDPSession,
  chromium,
  type Page,
} from "playwright";
import {
  type CompiledVisualArtifact,
  type CompileVisualArtifactOptions,
  compileVisualArtifact,
  type DynamicSubjectProvider,
} from "./artifact-compiler.ts";
import { isSupportedSdkAbiVersion } from "./artifact-protocol.ts";
import {
  BROWSER_COMMIT_MODE,
  browserInitTimeout,
  browserOperationTimeout,
  captureCommittedViewport,
  chromiumLaunchOptions,
  configureTransparentViewport,
  type HeadlessFrameControl,
  initializeHeadlessFrameControl,
  type LinuxHeadlessProcessMode,
  synchronizeHeadlessFrameControl,
} from "./browser-platform.ts";
import { CoreError, fail } from "./errors.ts";
import {
  captureFastSequence,
  captureFastViewport,
  type FastCaptureRequest,
  type FastCaptureResult,
  resolveFastRenderParallel,
  resolveFastRenderSpeed,
} from "./fast-render.ts";
import {
  FOURIER_ASSET_ORIGIN,
  FOURIER_IMAGE_ASSET_ROUTE,
} from "./image-assets.ts";
import type { ResolveAuthorImport } from "./integration-types.ts";
import { launchPreviewBrowser } from "./preview-browser.ts";
import {
  installPreviewCanvasCapture,
  previewCanvasDocument,
} from "./preview-canvas.ts";
import {
  installRawCanvasCapture,
  rawCanvasDocument,
} from "./raw-canvas-capture.ts";
import { RawFrameBridge } from "./raw-frame-bridge.ts";
import { encodeRgbaPngFast } from "./raw-png.ts";
import { type RenderMethod, resolveRenderMethod } from "./render-method.ts";
import { RenderCapacity } from "./render-pool.ts";
import { sampledSnapshotId } from "./render-profile.ts";
import { effectiveTotalMemoryBytes } from "./system-memory.ts";
import {
  type RationalTime,
  type RationalTimeInput,
  rationalTime,
  rationalTimeKey,
  SampleClock,
} from "./time.ts";

export interface TimelineSampleRequest {
  time: RationalTimeInput;
  signal?: AbortSignal;
}

export interface TimelineSampleResult {
  readonly png: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly time: RationalTime;
  readonly snapshotId: string;
  readonly sha256: string;
  readonly videoSurfaces: readonly TimelineVideoSurface[];
}

export interface RawTimelineSampleResult {
  readonly rgba: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly time: RationalTime;
  readonly snapshotId: string;
  readonly videoSurfaces: readonly TimelineVideoSurface[];
}

export interface TimelineVideoSurface {
  readonly videoId: string;
  readonly corners: readonly [
    Readonly<{ x: number; y: number }>,
    Readonly<{ x: number; y: number }>,
    Readonly<{ x: number; y: number }>,
    Readonly<{ x: number; y: number }>,
  ];
  readonly cornerRadiusRatio: number;
}

interface TimelineStateSnapshot {
  readonly animations?: readonly unknown[];
  readonly videoSurfaces: readonly TimelineVideoSurface[];
}

export interface TimelineInstance {
  readonly snapshotId: string;
  /** True when every sample time produces the same pixels for this instance. */
  readonly isStatic: boolean;
  sample(request: TimelineSampleRequest): Promise<TimelineSampleResult>;
  sampleRaw?: (
    request: TimelineSampleRequest,
  ) => Promise<RawTimelineSampleResult>;
  /** Available for FAST_RENDER artifacts without external frame subjects or video projections. */
  captureFrames?: (request: FastCaptureRequest) => Promise<FastCaptureResult>;
  close(): Promise<void>;
}

interface TimelineAdapter {
  open(
    artifact: CompiledVisualArtifact,
    options?: TimelineOpenOptions,
  ): Promise<TimelineInstance>;
  close(): Promise<void>;
}

function cancelled(signal?: AbortSignal): void {
  if (signal?.aborted) fail("RENDER_CANCELLED", "timeline sample 已取消");
}

function withTimeout<T>(
  operation: string,
  promise: Promise<T>,
  milliseconds = browserOperationTimeout(),
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () =>
        reject(
          new CoreError(
            "DOM_RUNTIME_TIMEOUT",
            `${operation} 超过 ${milliseconds}ms`,
            { operation, timeoutMs: milliseconds },
          ),
        ),
      milliseconds,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

class AtomicFrameCache {
  readonly #completed = new Map<string, TimelineSampleResult>();
  readonly #pending = new Map<string, Promise<TimelineSampleResult>>();
  #bytes = 0;
  constructor(readonly maximumBytes = 32 * 1024 * 1024) {
    if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0)
      fail("INVALID_RENDER_OPTION", "frameCacheBytes 必须是非负整数");
  }

  async get(
    key: string,
    producer: () => Promise<TimelineSampleResult>,
  ): Promise<TimelineSampleResult> {
    const completed = this.#completed.get(key);
    if (completed !== undefined) {
      this.#completed.delete(key);
      this.#completed.set(key, completed);
      return completed;
    }
    const pending = this.#pending.get(key);
    if (pending !== undefined) return pending;
    const next = producer().then(
      (result) => {
        if (result.png.byteLength <= this.maximumBytes) {
          while (this.#bytes + result.png.byteLength > this.maximumBytes) {
            const oldest = this.#completed.keys().next().value;
            if (oldest === undefined) break;
            this.#bytes -= this.#completed.get(oldest)!.png.byteLength;
            this.#completed.delete(oldest);
          }
          this.#completed.set(key, result);
          this.#bytes += result.png.byteLength;
        }
        this.#pending.delete(key);
        return result;
      },
      (error) => {
        this.#pending.delete(key);
        throw error;
      },
    );
    this.#pending.set(key, next);
    return next;
  }

  clear(): void {
    this.#completed.clear();
    this.#pending.clear();
    this.#bytes = 0;
  }
}

const MAX_PAGE_USES = 8;
const MAX_PAGE_SAMPLES = 300;
const MAX_CONTEXT_USES = 12;
const MAX_HOST_OPENS = 24;
const MAX_HOST_SAMPLES = 1_200;

interface PooledPage {
  page: Page;
  cdp: CDPSession;
  context: BrowserContext;
  width: number;
  height: number;
  uses: number;
  samples: number;
  headlessFrameControl?: HeadlessFrameControl;
  crashed: boolean;
  destroyed: boolean;
}

function recoverableBrowserFailure(error: unknown): boolean {
  if (error instanceof CoreError && error.code === "DOM_RUNTIME_TIMEOUT")
    return true;
  const message = error instanceof Error ? error.message : String(error);
  return /(?:Target|page|context|browser|session|connection).*(?:closed|crash|disconnect)|Protocol error/i.test(
    message,
  );
}

function recycleLinuxBrowser(error: unknown): boolean {
  return process.platform === "linux" && recoverableBrowserFailure(error);
}

async function terminateTimedOutExecution(
  resource: PooledPage,
  error: unknown,
): Promise<void> {
  if (!(error instanceof CoreError) || error.code !== "DOM_RUNTIME_TIMEOUT")
    return;
  await withTimeout(
    "Chromium timed out JavaScript termination",
    resource.cdp.send("Runtime.terminateExecution"),
    2_000,
  ).catch(() => undefined);
}

class SharedBrowserHost {
  constructor(
    readonly method: RenderMethod,
    readonly parallelRender: boolean,
    readonly gpu?: boolean,
  ) {}
  #browserPromise: Promise<Browser> | undefined;
  #closing: Promise<void> | undefined;
  #keepAliveContext: BrowserContext | undefined;
  #keepAlivePage: Page | undefined;
  #keepAlivePromise: Promise<void> | undefined;
  #keepAliveClaimed = false;
  #browserLaunchMode: LinuxHeadlessProcessMode | undefined;
  #preferredLinuxLaunchMode: LinuxHeadlessProcessMode = "single-process";
  #clients = 0;
  activePages = 0;
  totalOpens = 0;
  totalSamples = 0;

  retain(): void {
    this.#clients += 1;
  }

  async #ensureKeepAlive(browser: Browser): Promise<void> {
    if (
      this.#keepAlivePage !== undefined &&
      !this.#keepAlivePage.isClosed() &&
      this.#keepAliveContext !== undefined &&
      !this.#keepAliveContext.isClosed()
    )
      return;
    if (this.#keepAlivePromise !== undefined) return this.#keepAlivePromise;

    const creating = (async () => {
      const staleContext = this.#keepAliveContext;
      this.#keepAliveContext = undefined;
      this.#keepAlivePage = undefined;
      await withTimeout(
        "Chromium stale keepAlive context close",
        staleContext?.close() ?? Promise.resolve(),
        5_000,
      ).catch(() => undefined);

      const context = await withTimeout(
        "Chromium keepAlive context initialization",
        browser.newContext({
          viewport: { width: 320, height: 180 },
          deviceScaleFactor: 1,
          locale: "en-US",
          timezoneId: "UTC",
          colorScheme: "light",
          reducedMotion: "no-preference",
          serviceWorkers: "block",
        }),
      );
      try {
        const page = await withTimeout(
          "Chromium keepAlive page initialization",
          context.newPage(),
        );
        await withTimeout(
          "Chromium keepAlive document initialization",
          page.goto(
            "data:text/html,%3Ctitle%3EFourier%20DOM%20Runtime%3C%2Ftitle%3E%3Cbody%3EFourier%20DOM%20Runtime%3C%2Fbody%3E",
            { waitUntil: "load" },
          ),
        );
        this.#keepAliveContext = context;
        this.#keepAlivePage = page;
        page.once("close", () => {
          if (this.#keepAlivePage !== page) return;
          this.#keepAlivePage = undefined;
          if (
            !this.#keepAliveClaimed &&
            this.#clients > 0 &&
            this.#browserPromise !== undefined &&
            browser.isConnected()
          ) {
            void this.#ensureKeepAlive(browser).catch(() => undefined);
          }
        });
      } catch (error) {
        await withTimeout(
          "Chromium failed keepAlive context close",
          context.close(),
          5_000,
        ).catch(() => undefined);
        throw error;
      }
    })();
    this.#keepAlivePromise = creating;
    try {
      await creating;
    } finally {
      if (this.#keepAlivePromise === creating)
        this.#keepAlivePromise = undefined;
    }
  }

  claimHeadlessKeepAlive():
    | {
        readonly context: BrowserContext;
        readonly page: Page;
      }
    | undefined {
    if (
      this.method !== "deterministic" ||
      BROWSER_COMMIT_MODE !== "headless-begin-frame" ||
      this.#keepAliveClaimed ||
      this.#keepAliveContext === undefined ||
      this.#keepAlivePage === undefined ||
      this.#keepAliveContext.isClosed() ||
      this.#keepAlivePage.isClosed()
    )
      return undefined;
    this.#keepAliveClaimed = true;
    return {
      context: this.#keepAliveContext,
      page: this.#keepAlivePage,
    };
  }

  #forgetKeepAlive(): void {
    this.#keepAliveContext = undefined;
    this.#keepAlivePage = undefined;
    this.#keepAlivePromise = undefined;
    this.#keepAliveClaimed = false;
  }

  async browser(): Promise<Browser> {
    await this.#closing;
    while (true) {
      let current = this.#browserPromise;
      if (current === undefined) {
        // Playwright owns the browser process and must be allowed to run its
        // timeout cleanup. Racing launch with our generic timeout can orphan a
        // browser process after the wrapper rejects.
        const options = {
          ...chromiumLaunchOptions(
            process.platform,
            this.#preferredLinuxLaunchMode,
            this.method,
            this.parallelRender,
            this.gpu,
          ),
          timeout: browserInitTimeout(),
        };
        current =
          this.method === "preview" &&
          process.platform === "darwin" &&
          process.versions.bun
            ? launchPreviewBrowser(options)
            : chromium.launch(options);
        this.#browserPromise = current;
        this.#browserLaunchMode = this.#preferredLinuxLaunchMode;
      }
      const launchMode =
        this.#browserLaunchMode ?? this.#preferredLinuxLaunchMode;
      let browser: Browser | undefined;
      try {
        browser = await current;
        if (browser.isConnected()) {
          await this.#ensureKeepAlive(browser);
          return browser;
        }
        if (this.#browserPromise === current) {
          this.#browserPromise = undefined;
          this.#browserLaunchMode = undefined;
        }
        throw new Error(
          "Chromium browser disconnected immediately after launch",
        );
      } catch (error) {
        if (this.#browserPromise === current) {
          this.#browserPromise = undefined;
          this.#browserLaunchMode = undefined;
        }
        if (
          process.platform === "linux" &&
          !this.parallelRender &&
          launchMode === "single-process" &&
          recoverableBrowserFailure(error)
        ) {
          // Some chrome-headless-shell/container combinations launch with
          // --single-process but terminate as soon as the first target is
          // created. Keep the one-target/one-renderer invariant, but retry the
          // browser without --single-process and --no-zygote.
          this.#preferredLinuxLaunchMode = "single-renderer";
          this.#forgetKeepAlive();
          await withTimeout(
            "Chromium incompatible single-process browser close",
            browser?.close({
              reason: "Retrying Fourier DOM runtime in single-renderer mode",
            }) ?? Promise.resolve(),
            5_000,
          ).catch(() => undefined);
          continue;
        }
        const message = error instanceof Error ? error.message : String(error);
        throw new CoreError(
          message.includes("Executable doesn't exist")
            ? "CHROMIUM_NOT_INSTALLED"
            : "CHROMIUM_LAUNCH_FAILED",
          `无法启动 Playwright Chromium: ${message}`,
          {
            executablePath: chromium.executablePath(),
            linuxProcessMode: launchMode,
            installCommand:
              process.platform === "linux"
                ? "bunx playwright install --with-deps chromium"
                : "bunx playwright install chromium",
          },
        );
      }
    }
  }

  async release(): Promise<void> {
    this.#clients = Math.max(0, this.#clients - 1);
    if (this.#clients !== 0) return;

    const pending = this.#browserPromise;
    this.#browserPromise = undefined;
    this.#browserLaunchMode = undefined;
    this.totalOpens = 0;
    this.totalSamples = 0;
    if (pending === undefined) return;
    this.#forgetKeepAlive();

    const closing = (async () => {
      const browser = await pending.catch(() => undefined);
      await withTimeout(
        "Chromium shared browser close",
        browser?.close() ?? Promise.resolve(),
        5_000,
      ).catch(() => undefined);
    })();
    this.#closing = closing;
    await closing;
    if (this.#closing === closing) this.#closing = undefined;
  }

  async recycle(): Promise<void> {
    await this.#closing;
    const pending = this.#browserPromise;
    this.#browserPromise = undefined;
    this.#browserLaunchMode = undefined;
    this.totalOpens = 0;
    this.totalSamples = 0;
    if (pending === undefined) return;
    this.#forgetKeepAlive();

    const closing = (async () => {
      const browser = await pending.catch(() => undefined);
      await withTimeout(
        "Chromium unhealthy browser close",
        browser?.close({ reason: "Fourier DOM runtime recovery" }) ??
          Promise.resolve(),
        5_000,
      ).catch(() => undefined);
    })();
    this.#closing = closing;
    await closing;
    if (this.#closing === closing) this.#closing = undefined;
  }
}

const browserHosts = new Map<string, SharedBrowserHost>();

class BrowserPagePool {
  readonly hosts: SharedBrowserHost[];
  readonly #maximumPages: number;
  readonly #contextPromises = new Map<
    SharedBrowserHost,
    Promise<BrowserContext>
  >();
  readonly #contexts = new Set<BrowserContext>();
  readonly #retiredContexts = new Set<BrowserContext>();
  readonly #contextResourceCounts = new Map<BrowserContext, number>();
  readonly #contextUseCounts = new Map<BrowserContext, number>();
  readonly #contextToHost = new WeakMap<BrowserContext, SharedBrowserHost>();
  readonly #pageToHost = new WeakMap<PooledPage, SharedBrowserHost>();
  readonly #idlePages: PooledPage[] = [];
  #initialKeepAlivePage: Page | undefined;
  #activePages = 0;
  #nextShard = 0;
  #waiters: Array<{ resolve: () => void; reject: (error: unknown) => void }> =
    [];
  #closed = false;

  constructor(
    maximumPages: number | undefined,
    readonly method: RenderMethod,
    readonly parallelRender: boolean,
    gpu?: boolean,
  ) {
    this.#maximumPages = effectiveDomPageCount(
      maximumPages,
      process.platform,
      parallelRender,
    );
    const localDesktop =
      process.platform === "darwin" || process.platform === "win32";
    const resolvedGpu =
      gpu ?? (localDesktop && process.env.FOURIER_DISABLE_GPU !== "1");
    const singleBrowserOnly =
      process.platform === "linux" &&
      !parallelRender &&
      process.env.FOURIER_LINUX_SINGLE_PROCESS === "1";
    const browserCount = singleBrowserOnly
      ? 1
      : Math.min(2, Math.max(1, Math.ceil(this.#maximumPages / 4)));
    this.hosts = Array.from({ length: browserCount }, (_, shard) => {
      const key = `${method}:${parallelRender}:${resolvedGpu}:shard-${shard}`;
      const existing = browserHosts.get(key);
      const host =
        existing ?? new SharedBrowserHost(method, parallelRender, resolvedGpu);
      if (existing === undefined) browserHosts.set(key, host);
      host.retain();
      return host;
    });
  }

  get host(): SharedBrowserHost {
    return this.hosts[0]!;
  }

  #pickHost(): SharedBrowserHost {
    const host = this.hosts[this.#nextShard % this.hosts.length]!;
    this.#nextShard++;
    return host;
  }

  async #contextInstance(host: SharedBrowserHost): Promise<BrowserContext> {
    const current = this.parallelRender
      ? undefined
      : this.#contextPromises.get(host);
    if (current !== undefined) {
      const context = await current;
      if (!context.isClosed()) return context;
      if (this.#contextPromises.get(host) === current) {
        this.#contextPromises.delete(host);
      }
      this.#contexts.delete(context);
      this.#contextResourceCounts.delete(context);
    }

    const pending = (async () => {
      const browser = await host.browser();
      const keepAlive = this.parallelRender
        ? undefined
        : host.claimHeadlessKeepAlive();
      const context =
        keepAlive?.context ??
        (await withTimeout(
          "Chromium context initialization",
          browser.newContext({
            viewport: { width: 1, height: 1 },
            deviceScaleFactor: 1,
            locale: "en-US",
            timezoneId: "UTC",
            colorScheme: "light",
            reducedMotion: "no-preference",
            serviceWorkers: "block",
          }),
        ));
      this.#initialKeepAlivePage = keepAlive?.page;
      try {
        await withTimeout(
          "Chromium network policy",
          context.route("**/*", (route) => route.abort("blockedbyclient")),
        );
        this.#contexts.add(context);
        this.#contextResourceCounts.set(context, 0);
        this.#contextUseCounts.set(context, 0);
        this.#contextToHost.set(context, host);
        return context;
      } catch (error) {
        await withTimeout(
          "Chromium failed context close",
          context.close(),
          5_000,
        ).catch(() => undefined);
        throw error;
      }
    })();
    if (!this.parallelRender) this.#contextPromises.set(host, pending);
    try {
      return await pending;
    } catch (error) {
      if (this.#contextPromises.get(host) === pending) {
        this.#contextPromises.delete(host);
      }
      throw error;
    }
  }

  async #createResource(width: number, height: number): Promise<PooledPage> {
    let page: Page | undefined;
    let context: BrowserContext | undefined;
    let resource: PooledPage | undefined;
    const host = this.#pickHost();
    try {
      context = await this.#contextInstance(host);
      page = this.#initialKeepAlivePage;
      this.#initialKeepAlivePage = undefined;
      page ??= await withTimeout(
        "Chromium page initialization",
        context.newPage(),
      );
      await withTimeout(
        "Chromium page viewport",
        page.setViewportSize({ width, height }),
      );
      const cdp = await withTimeout(
        "Chromium CDP initialization",
        context.newCDPSession(page),
      );
      resource = {
        page,
        cdp,
        context,
        width,
        height,
        uses: 0,
        samples: 0,
        crashed: false,
        destroyed: false,
      };
      this.#pageToHost.set(resource, host);
      const createdResource = resource;
      page.once("crash", () => {
        createdResource.crashed = true;
      });
      this.#contextResourceCounts.set(
        context,
        (this.#contextResourceCounts.get(context) ?? 0) + 1,
      );
      await withTimeout(
        "Chromium transparent background",
        configureTransparentViewport(cdp),
      );
      if (this.method !== "deterministic") {
        await cdp.send("Page.enable");
      } else if (BROWSER_COMMIT_MODE === "headless-begin-frame") {
        resource.headlessFrameControl = await withTimeout(
          "Linux BeginFrame control initialization",
          initializeHeadlessFrameControl(cdp),
        );
      }
      return resource;
    } catch (error) {
      if (context !== undefined && recoverableBrowserFailure(error)) {
        await this.#retireContext(context);
      }
      if (resource !== undefined) {
        await this.#destroyResource(resource);
      } else if (page !== undefined) {
        await withTimeout(
          "Chromium failed page close",
          page.close(),
          5_000,
        ).catch(() => undefined);
      }
      throw error;
    }
  }

  hostFor(resource: PooledPage): SharedBrowserHost {
    return this.#pageToHost.get(resource) ?? this.host;
  }

  recordSample(resource: PooledPage, count = 1): void {
    resource.samples += count;
    this.hostFor(resource).totalSamples += count;
  }

  async #takeIdleResource(): Promise<PooledPage | undefined> {
    while (this.#idlePages.length > 0) {
      const resource = this.#idlePages.pop()!;
      if (
        resource.destroyed ||
        resource.crashed ||
        resource.page.isClosed() ||
        resource.context.isClosed() ||
        this.#retiredContexts.has(resource.context)
      ) {
        await this.#destroyResource(resource);
        continue;
      }
      return resource;
    }
    return undefined;
  }

  async acquire(width: number, height: number): Promise<PooledPage> {
    if (this.#closed) fail("TIMELINE_INSTANCE_CLOSED", "DOM page pool 已关闭");
    while (this.#activePages >= this.#maximumPages) {
      await new Promise<void>((resolve, reject) =>
        this.#waiters.push({ resolve, reject }),
      );
      if (this.#closed)
        fail("TIMELINE_INSTANCE_CLOSED", "DOM page pool 已关闭");
    }
    this.#activePages += 1;
    let resource: PooledPage | undefined;
    try {
      resource =
        (await this.#takeIdleResource()) ??
        (await this.#createResource(width, height));
      if (resource.width !== width || resource.height !== height) {
        await withTimeout(
          "Chromium page viewport",
          resource.page.setViewportSize({ width, height }),
        );
        resource.width = width;
        resource.height = height;
      }
      resource.uses += 1;
      this.#contextUseCounts.set(
        resource.context,
        (this.#contextUseCounts.get(resource.context) ?? 0) + 1,
      );
      const host = this.hostFor(resource);
      host.activePages += 1;
      host.totalOpens += 1;
      return resource;
    } catch (error) {
      if (resource !== undefined) {
        if (recoverableBrowserFailure(error))
          await this.#retireContext(resource.context);
        await this.#destroyResource(resource);
      }
      this.#releaseSlot();
      throw error;
    }
  }

  async release(resource: PooledPage, discardContext = false): Promise<void> {
    const host = this.hostFor(resource);
    host.activePages = Math.max(0, host.activePages - 1);
    try {
      const maxIdlePages = Math.min(4, this.#maximumPages);
      const contextUses = this.#contextUseCounts.get(resource.context) ?? 0;
      const retireContext =
        discardContext ||
        this.parallelRender ||
        contextUses >= MAX_CONTEXT_USES;
      const retirePage =
        retireContext ||
        resource.uses >= MAX_PAGE_USES ||
        resource.samples >= MAX_PAGE_SAMPLES ||
        (resource.headlessFrameControl !== undefined && resource.uses >= 4);
      const reusable =
        !retirePage &&
        !this.#closed &&
        !resource.destroyed &&
        !resource.crashed &&
        !resource.page.isClosed() &&
        !resource.context.isClosed() &&
        !this.#retiredContexts.has(resource.context) &&
        this.#idlePages.length < maxIdlePages;
      if (reusable) {
        this.#idlePages.push(resource);
      } else {
        if (retireContext) {
          await this.#retireContext(resource.context);
        }
        await this.#destroyResource(resource);
      }
      if (
        !this.#closed &&
        host.activePages === 0 &&
        (host.totalSamples >= MAX_HOST_SAMPLES ||
          host.totalOpens >= MAX_HOST_OPENS)
      ) {
        await this.#recycleHost(host);
      }
    } finally {
      this.#releaseSlot();
    }
  }

  async #recycleHost(host: SharedBrowserHost): Promise<void> {
    const hostContexts = [...this.#contexts].filter(
      (context) => this.#contextToHost.get(context) === host,
    );
    for (const context of hostContexts) {
      if ((this.#contextResourceCounts.get(context) ?? 0) > 0) {
        const idleForContext = this.#idlePages.filter(
          (page) => page.context === context,
        );
        if (
          idleForContext.length <
          (this.#contextResourceCounts.get(context) ?? 0)
        ) {
          return;
        }
      }
    }
    for (const context of hostContexts) {
      await this.#retireContext(context);
    }
    await host.recycle();
  }

  async #retireContext(context: BrowserContext): Promise<void> {
    if (this.#retiredContexts.has(context)) return;
    this.#retiredContexts.add(context);
    for (const [host, pending] of this.#contextPromises) {
      const current = await pending.catch(() => undefined);
      if (current === context) this.#contextPromises.delete(host);
    }
    const idle = this.#idlePages.filter(
      (resource) => resource.context === context,
    );
    for (const resource of idle) {
      const index = this.#idlePages.indexOf(resource);
      if (index !== -1) this.#idlePages.splice(index, 1);
      await this.#destroyResource(resource);
    }
    await this.#closeRetiredContextIfUnused(context);
  }

  async #destroyResource(resource: PooledPage): Promise<void> {
    if (resource.destroyed) return;
    resource.destroyed = true;
    await withTimeout(
      "Chromium CDP detach",
      resource.cdp.detach(),
      2_000,
    ).catch(() => undefined);
    await withTimeout(
      "Chromium page close",
      resource.page.close(),
      5_000,
    ).catch(() => undefined);
    const remaining = Math.max(
      0,
      (this.#contextResourceCounts.get(resource.context) ?? 1) - 1,
    );
    this.#contextResourceCounts.set(resource.context, remaining);
    if (this.parallelRender && remaining === 0) {
      this.#retiredContexts.add(resource.context);
    }
    await this.#closeRetiredContextIfUnused(resource.context);
  }

  async #closeRetiredContextIfUnused(context: BrowserContext): Promise<void> {
    if (
      !this.#retiredContexts.has(context) ||
      (this.#contextResourceCounts.get(context) ?? 0) !== 0
    )
      return;
    this.#contexts.delete(context);
    this.#retiredContexts.delete(context);
    this.#contextResourceCounts.delete(context);
    this.#contextUseCounts.delete(context);
    await withTimeout(
      "Chromium retired context close",
      context.close(),
      5_000,
    ).catch(() => undefined);
  }

  #releaseSlot(): void {
    this.#activePages = Math.max(0, this.#activePages - 1);
    this.#waiters.shift()?.resolve();
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const closedError = new CoreError(
      "TIMELINE_INSTANCE_CLOSED",
      "DOM page pool 已关闭",
    );
    for (const waiter of this.#waiters.splice(0)) waiter.reject(closedError);
    const pendingContexts = [...this.#contextPromises.values()];
    this.#contextPromises.clear();
    const contexts = await Promise.all(
      pendingContexts.map((pending) => pending.catch(() => undefined)),
    );
    for (const context of contexts) {
      if (context !== undefined) this.#contexts.add(context);
    }
    for (const resource of this.#idlePages.splice(0)) {
      await this.#destroyResource(resource);
    }
    await Promise.allSettled(
      [...this.#contexts].map((candidate) =>
        withTimeout("Chromium page context close", candidate.close(), 5_000),
      ),
    );
    this.#contexts.clear();
    this.#retiredContexts.clear();
    this.#contextResourceCounts.clear();
    this.#contextUseCounts.clear();
    await Promise.allSettled(this.hosts.map((host) => host.release()));
  }
}

export function defaultDomPageCount(
  platform: NodeJS.Platform = process.platform,
  parallelism = availableParallelism(),
  totalMemoryBytes = effectiveTotalMemoryBytes(),
): number {
  if (
    platform === "linux" &&
    process.env.FOURIER_LINUX_SINGLE_PROCESS === "1"
  ) {
    return 1;
  }
  const configured = Number(Bun.env.FOURIER_DOM_PAGES ?? "");
  if (Number.isSafeInteger(configured) && configured > 0) return configured;
  const cpuCap = Math.max(2, Math.min(8, Math.floor(parallelism / 2)));
  const memCap = Math.max(
    2,
    Math.min(8, Math.floor(totalMemoryBytes / (4 * 1024 * 1024 * 1024))),
  );
  return Math.max(2, Math.min(cpuCap, memCap));
}

export function effectiveDomPageCount(
  requested?: number,
  platform: NodeJS.Platform = process.platform,
  parallelRender = false,
): number {
  if (
    platform === "linux" &&
    !parallelRender &&
    process.env.FOURIER_LINUX_SINGLE_PROCESS === "1"
  ) {
    return 1;
  }
  return requested ?? defaultDomPageCount(platform);
}

interface BrowserCallResult<T> {
  ok: boolean;
  value?: T;
  error?: { code?: string; message: string; details?: Record<string, unknown> };
}

async function browserCall<T>(
  page: Page,
  method:
    | "initialize"
    | "setTime"
    | "setTimeFast"
    | "setSubject"
    | "snapshot"
    | "capturePreviewFrame"
    | "dispose",
  argument?: unknown,
  timeoutMs?: number,
): Promise<T> {
  const result = await withTimeout(
    `DOM ${method}`,
    page.evaluate(
      async (input) => {
        try {
          const runtime = (globalThis as any).__fourierDomTimeline;
          if (
            runtime === undefined ||
            typeof runtime[input.method] !== "function"
          ) {
            throw Object.assign(
              new Error(`DOM runtime method 不存在: ${input.method}`),
              {
                code: "DOM_RUNTIME_BOOTSTRAP_MISSING",
              },
            );
          }
          const value = await runtime[input.method](input.argument);
          return { ok: true, value };
        } catch (error) {
          const source = error as {
            code?: string;
            message?: string;
            details?: Record<string, unknown>;
          };
          return {
            ok: false,
            error: {
              code: source?.code,
              message: source?.message ?? String(error),
              details: source?.details,
            },
          };
        }
      },
      { method, argument },
    ) as Promise<BrowserCallResult<T>>,
    timeoutMs,
  );
  if (!result.ok) {
    throw new CoreError(
      result.error?.code ?? "DOM_RUNTIME_FAILED",
      result.error?.message ?? `DOM ${method} failed`,
      result.error?.details,
    );
  }
  return result.value as T;
}

const transparentSubject =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='1' height='1'/%3E";
const FOURIER_DOM_DOCUMENT_URL = `${FOURIER_ASSET_ORIGIN}/__fourier_dom_runtime__/index.html`;
const FOURIER_DOM_BOOTSTRAP_URL = `${FOURIER_ASSET_ORIGIN}/__fourier_dom_runtime__/bootstrap.js`;
const HEAVY_INLINE_SCRIPT_BYTES = 256 * 1024;
const blankDomDocument =
  '<!doctype html><html><head></head><body><div id="fourier-root"></div></body></html>';

export class DomTimelineAdapter implements TimelineAdapter {
  readonly #pool: BrowserPagePool;
  readonly renderMethod: RenderMethod;
  readonly fastRender: boolean;
  #bridge: RawFrameBridge | undefined;

  constructor(
    maximumPages?: number,
    method: RenderMethod | boolean = false,
    readonly fastRenderSpeed = 4,
    parallelRender = false,
    gpu?: boolean,
  ) {
    this.renderMethod =
      typeof method === "boolean"
        ? resolveRenderMethod(undefined, method)
        : resolveRenderMethod(method);
    this.fastRender = this.renderMethod === "fast";
    this.#pool = new BrowserPagePool(
      maximumPages,
      this.renderMethod,
      parallelRender,
      gpu,
    );
  }

  #ensureBridge(): RawFrameBridge | undefined {
    if (
      this.renderMethod === "preview" ||
      process.env.FOURIER_DISABLE_RAW_BRIDGE === "1"
    ) {
      return undefined;
    }
    if (!this.#bridge) {
      this.#bridge = new RawFrameBridge();
      this.#bridge.start();
    }
    return this.#bridge;
  }

  async open(
    artifact: CompiledVisualArtifact,
    options: TimelineOpenOptions = {},
  ): Promise<TimelineInstance> {
    if (
      !isSupportedSdkAbiVersion(artifact.sdkAbiVersion) ||
      !["dom-timeline", "dom-timeline-ffmpeg-video"].includes(
        artifact.renderer,
      ) ||
      artifact.bundleSnapshot === undefined
    ) {
      fail(
        "ARTIFACT_RUNTIME_MISMATCH",
        "DomTimelineAdapter 只接受已编译的受支持 SDK ABI artifact",
      );
    }
    const bundleSnapshot = artifact.bundleSnapshot;
    const snapshotId = sampledSnapshotId(
      artifact.snapshotId,
      this.renderMethod,
    );
    const bridge = this.#ensureBridge();
    let state: "initializing" | "ready" | "sampling" | "failed" | "closed" =
      "initializing";
    let staticArtifact = false;
    let hasMedia = false;
    let headlessFrameControl: HeadlessFrameControl | undefined;
    let rawPageId: string | undefined;
    let serial = Promise.resolve();
    const cache = new AtomicFrameCache(options.frameCacheBytes);

    const initializeResource = async (resource: PooledPage) => {
      if (resource.headlessFrameControl !== undefined) {
        await withTimeout(
          "Chromium document virtual time resume",
          resource.cdp.send("Emulation.setVirtualTimePolicy", {
            policy: "advance",
          }),
        );
      }
      await resource.page.unroute(FOURIER_DOM_DOCUMENT_URL);
      await resource.page.route(FOURIER_DOM_DOCUMENT_URL, async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "text/html; charset=utf-8",
          body:
            this.renderMethod === "preview"
              ? previewCanvasDocument(
                  artifact.composition.width,
                  artifact.composition.height,
                )
              : bridge !== undefined
                ? rawCanvasDocument(
                    artifact.composition.width,
                    artifact.composition.height,
                  )
                : blankDomDocument,
        });
      });
      await withTimeout(
        "Chromium document initialization",
        resource.page.goto(FOURIER_DOM_DOCUMENT_URL, { waitUntil: "load" }),
      );
      await withTimeout(
        "Chromium transparent background",
        configureTransparentViewport(resource.cdp),
      );
      await resource.page.unroute(FOURIER_IMAGE_ASSET_ROUTE);
      await resource.page.route(FOURIER_IMAGE_ASSET_ROUTE, async (route) => {
        const asset = bundleSnapshot.imageAssets?.find(
          (candidate) => candidate.url === route.request().url(),
        );
        if (asset === undefined) {
          await route.abort("failed");
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: asset.mimeType,
          body: Buffer.from(asset.base64, "base64"),
        });
      });
      await withTimeout(
        "DOM stylesheet initialization",
        resource.page.addStyleTag({
          content: `
        html,body,#fourier-root{width:${artifact.composition.width}px;height:${artifact.composition.height}px;margin:0;padding:0;background:transparent;overflow:hidden}
        ${this.fastRender ? "" : "#fourier-root,#fourier-root *{caret-color:transparent!important}"}
        *{box-sizing:border-box}
        ${bundleSnapshot.css}
      `,
        }),
      );
      for (const font of artifact.fonts) {
        if (font.dataUrl !== undefined) {
          await withTimeout(
            `DOM font stylesheet ${font.family}`,
            resource.page.addStyleTag({
              content: `@font-face{font-family:${JSON.stringify(font.family)};src:url(${JSON.stringify(font.dataUrl)})}`,
            }),
          );
        }
      }
      const initTimeout = browserInitTimeout();
      await resource.page.unroute(FOURIER_DOM_BOOTSTRAP_URL);
      if (bundleSnapshot.javascript.length > HEAVY_INLINE_SCRIPT_BYTES) {
        await resource.page.route(FOURIER_DOM_BOOTSTRAP_URL, async (route) => {
          await route.fulfill({
            status: 200,
            contentType: "application/javascript; charset=utf-8",
            body: bundleSnapshot.javascript,
          });
        });
        await withTimeout(
          "DOM bootstrap script initialization",
          resource.page.addScriptTag({ url: FOURIER_DOM_BOOTSTRAP_URL }),
          initTimeout,
        );
      } else {
        await withTimeout(
          "DOM bootstrap script initialization",
          resource.page.addScriptTag({ content: bundleSnapshot.javascript }),
          initTimeout,
        );
      }
      if (
        this.renderMethod === "preview" &&
        !(await withTimeout(
          "DOM preview canvas initialization",
          resource.page.evaluate(installPreviewCanvasCapture),
        ))
      ) {
        fail(
          "PREVIEW_CANVAS_UNAVAILABLE",
          "preview 导出需要支持 CanvasDrawElement 的固定版本 Chromium",
        );
      }
      const modifier = artifact.modifier ?? artifact.motion;
      const durationMilliseconds =
        ((modifier !== undefined
          ? modifier.durationInFrames
          : artifact.composition.durationInFrames) /
          artifact.composition.fps) *
        1000;
      const descriptor = await browserCall<{
        static: boolean;
        animationCount: number;
        mediaCount: number;
      }>(
        resource.page,
        "initialize",
        {
          width: artifact.composition.width,
          height: artifact.composition.height,
          fps: artifact.composition.fps,
          durationInFrames:
            modifier !== undefined
              ? modifier.durationInFrames
              : artifact.composition.durationInFrames,
          seed: artifact.seed,
          durationMilliseconds,
          props: artifact.props,
          useDesignPreview: artifact.useDesignPreview,
          ...(artifact.textSubject === undefined
            ? {}
            : { textSubject: artifact.textSubject }),
          ...(options.dynamicSubjectProvider === undefined
            ? {}
            : { subjectDataUrl: transparentSubject }),
          ...(artifact.renderer === "dom-timeline-ffmpeg-video"
            ? { videoId: "subject" }
            : {}),
        },
        initTimeout,
      );
      const paused =
        resource.headlessFrameControl === undefined
          ? {}
          : ((await withTimeout(
              "Chromium document virtual time pause",
              resource.cdp.send("Emulation.setVirtualTimePolicy", {
                policy: "pause",
              }),
            )) as { virtualTimeTicksBase?: number });
      if (
        resource.headlessFrameControl !== undefined &&
        Number.isFinite(paused.virtualTimeTicksBase)
      ) {
        synchronizeHeadlessFrameControl(
          resource.headlessFrameControl,
          paused.virtualTimeTicksBase as number,
        );
      }
      let nextRawPageId: string | undefined;
      if (bridge !== undefined) {
        const candidatePageId = randomUUID();
        const installed = await withTimeout(
          "DOM raw canvas capture initialization",
          resource.page.evaluate(
            installRawCanvasCapture,
            bridge.urlForPage(candidatePageId),
          ),
        ).catch(() => false);
        if (installed) {
          await bridge.waitReady(candidatePageId);
          nextRawPageId = candidatePageId;
        } else {
          bridge.unregisterPage(candidatePageId);
          await resource.page
            .evaluate(() => {
              const r = document.getElementById("fourier-root");
              if (r?.parentElement?.tagName === "CANVAS") {
                r.parentElement.replaceWith(r);
              }
            })
            .catch(() => undefined);
        }
      }
      return {
        descriptor,
        frameControl: resource.headlessFrameControl,
        rawPageId: nextRawPageId,
      };
    };

    let resource: PooledPage | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let candidate: PooledPage | undefined;
      let candidateRawId: string | undefined;
      try {
        candidate = await this.#pool.acquire(
          artifact.composition.width,
          artifact.composition.height,
        );
        const initialized = await initializeResource(candidate);
        candidateRawId = initialized.rawPageId;
        resource = candidate;
        staticArtifact = initialized.descriptor.static;
        hasMedia = initialized.descriptor.mediaCount > 0;
        headlessFrameControl = initialized.frameControl;
        rawPageId = initialized.rawPageId;
        break;
      } catch (error) {
        if (candidateRawId !== undefined)
          bridge?.unregisterPage(candidateRawId);
        const recoverable = recoverableBrowserFailure(error);
        if (candidate !== undefined) {
          await terminateTimedOutExecution(candidate, error);
          await this.#pool.release(candidate, recoverable);
        }
        if (candidate !== undefined && recycleLinuxBrowser(error)) {
          await this.#pool.hostFor(candidate).recycle();
        }
        if (!recoverable || attempt === 1) throw error;
      }
    }
    if (resource === undefined)
      fail("DOM_RUNTIME_FAILED", "DOM page 初始化失败");
    state = "ready";

    const permanentlyFail = async (error: unknown): Promise<never> => {
      state = "failed";
      cache.clear();
      if (rawPageId !== undefined) bridge?.unregisterPage(rawPageId);
      await terminateTimedOutExecution(resource, error);
      await this.#pool.release(resource, recoverableBrowserFailure(error));
      if (recycleLinuxBrowser(error))
        await this.#pool.hostFor(resource).recycle();
      throw error;
    };

    const runExclusive = <T>(operation: () => Promise<T>): Promise<T> => {
      const next = serial.then(operation, operation);
      serial = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    };

    const captureFrame = async (milliseconds: number, signal?: AbortSignal) => {
      if (this.renderMethod === "preview") {
        return browserCall<{
          data: string;
          videoSurfaces: readonly TimelineVideoSurface[];
        }>(resource.page, "capturePreviewFrame", milliseconds);
      }
      const needsVirtualTimePause =
        hasMedia && headlessFrameControl !== undefined;
      if (needsVirtualTimePause) {
        await withTimeout(
          "Chromium media seek virtual time resume",
          resource.cdp.send("Emulation.setVirtualTimePolicy", {
            policy: "advance",
          }),
        );
      }
      let stateSnap: TimelineStateSnapshot;
      try {
        stateSnap = await browserCall<TimelineStateSnapshot>(
          resource.page,
          this.fastRender ? "setTimeFast" : "setTime",
          milliseconds,
        );
      } finally {
        if (needsVirtualTimePause) {
          const paused = (await withTimeout(
            "Chromium media seek virtual time pause",
            resource.cdp.send("Emulation.setVirtualTimePolicy", {
              policy: "pause",
            }),
          )) as { virtualTimeTicksBase?: number };
          if (
            headlessFrameControl !== undefined &&
            Number.isFinite(paused.virtualTimeTicksBase)
          ) {
            synchronizeHeadlessFrameControl(
              headlessFrameControl,
              paused.virtualTimeTicksBase as number,
            );
          }
        }
      }
      cancelled(signal);
      const capture = await withTimeout(
        `DOM compositor ${BROWSER_COMMIT_MODE}`,
        this.fastRender
          ? captureFastViewport(resource.cdp)
          : captureCommittedViewport(
              resource.cdp,
              resource.page,
              headlessFrameControl,
            ),
      );
      return {
        data: capture.data,
        videoSurfaces: stateSnap.videoSurfaces,
      };
    };

    const captureRawFrame = async (
      milliseconds: number,
      signal?: AbortSignal,
    ): Promise<{
      rgba: Uint8Array;
      videoSurfaces: readonly TimelineVideoSurface[];
    }> => {
      if (bridge === undefined || rawPageId === undefined) {
        fail("INTERNAL_ERROR", "RawFrameBridge 未连接");
      }
      return bridge.requestCapture(rawPageId, milliseconds, signal);
    };

    const setSubjectDynamic = async (
      subject: Awaited<ReturnType<DynamicSubjectProvider>>,
      signal?: AbortSignal,
    ): Promise<void> => {
      if (
        rawPageId !== undefined &&
        bridge !== undefined &&
        subject.rgba !== undefined &&
        subject.width !== undefined &&
        subject.height !== undefined
      ) {
        await bridge.sendSubject(
          rawPageId,
          subject.rgba,
          subject.width,
          subject.height,
          signal,
        );
        return;
      }
      await browserCall<void>(resource.page, "setSubject", subject.dataUrl);
    };

    return Object.freeze({
      snapshotId,
      isStatic: staticArtifact,
      ...(rawPageId !== undefined && bridge !== undefined
        ? {
            sampleRaw: async (
              request: TimelineSampleRequest,
            ): Promise<RawTimelineSampleResult> => {
              if (state === "closed" || state === "failed") {
                fail("TIMELINE_INSTANCE_CLOSED", "timeline instance 已关闭");
              }
              cancelled(request.signal);
              const time = rationalTime(request.time);
              if (time.numerator < 0n) {
                fail("INVALID_SAMPLE_TIME", "sample time 不能为负数");
              }
              const subject =
                options.dynamicSubjectProvider === undefined
                  ? undefined
                  : await options.dynamicSubjectProvider(time, request.signal);
              cancelled(request.signal);
              const clock = new SampleClock(artifact.composition.fpsSource);
              const modifier = artifact.modifier ?? artifact.motion;
              const phase =
                modifier === undefined
                  ? undefined
                  : clock.phase(
                      time,
                      clock.frameStart(modifier.startFrame),
                      clock.frameStart(modifier.durationInFrames),
                      modifier.fill,
                    );
              const inactiveSubject =
                modifier !== undefined && phase === undefined;
              return runExclusive(async () => {
                cancelled(request.signal);
                if (inactiveSubject) {
                  if (subject === undefined || subject.rgba === undefined) {
                    fail(
                      "MOTION_SUBJECT_MISSING",
                      "fill=none 区间缺少原 subject RGBA",
                    );
                  }
                  return Object.freeze({
                    rgba: subject.rgba,
                    width: artifact.composition.width,
                    height: artifact.composition.height,
                    time,
                    snapshotId,
                    videoSurfaces: Object.freeze([]),
                  });
                }
                state = "sampling";
                try {
                  if (
                    subject !== undefined &&
                    artifact.textSubject === undefined
                  ) {
                    await setSubjectDynamic(subject, request.signal);
                  }
                  const animationTime = phase?.localTime ?? time;
                  const milliseconds = clock.toMilliseconds(animationTime);
                  const { rgba, videoSurfaces } = await captureRawFrame(
                    milliseconds,
                    request.signal,
                  );
                  this.#pool.recordSample(resource);
                  cancelled(request.signal);
                  const frozenSurfaces = Object.freeze(
                    videoSurfaces.map((surface) => Object.freeze(surface)),
                  );
                  state = "ready";
                  return Object.freeze({
                    rgba,
                    width: artifact.composition.width,
                    height: artifact.composition.height,
                    time,
                    snapshotId,
                    videoSurfaces: frozenSurfaces,
                  });
                } catch (error) {
                  if (
                    error instanceof CoreError &&
                    error.code === "RENDER_CANCELLED"
                  ) {
                    state = "ready";
                    throw error;
                  }
                  return permanentlyFail(error);
                }
              });
            },
          }
        : {}),
      ...(this.fastRender &&
      options.dynamicSubjectProvider === undefined &&
      artifact.modifier === undefined &&
      artifact.motion === undefined &&
      artifact.renderer !== "dom-timeline-ffmpeg-video"
        ? {
            captureFrames: (request: FastCaptureRequest) =>
              runExclusive(async () => {
                if (state === "closed" || state === "failed")
                  fail("TIMELINE_INSTANCE_CLOSED", "timeline instance 已关闭");
                state = "sampling";
                try {
                  const result = await captureFastSequence(
                    resource.page,
                    resource.cdp,
                    artifact.composition.fps,
                    this.fastRenderSpeed,
                    request,
                  );
                  this.#pool.recordSample(resource, result.capturedFrames);
                  state = "ready";
                  return result;
                } catch (error) {
                  return permanentlyFail(error);
                }
              }),
          }
        : {}),
      sample: async (
        request: TimelineSampleRequest,
      ): Promise<TimelineSampleResult> => {
        if (state === "closed" || state === "failed") {
          fail("TIMELINE_INSTANCE_CLOSED", "timeline instance 已关闭");
        }
        cancelled(request.signal);
        const time = rationalTime(request.time);
        if (time.numerator < 0n)
          fail("INVALID_SAMPLE_TIME", "sample time 不能为负数");
        const subject =
          options.dynamicSubjectProvider === undefined
            ? undefined
            : await options.dynamicSubjectProvider(time, request.signal);
        cancelled(request.signal);
        const clock = new SampleClock(artifact.composition.fpsSource);
        const modifier = artifact.modifier ?? artifact.motion;
        const phase =
          modifier === undefined
            ? undefined
            : clock.phase(
                time,
                clock.frameStart(modifier.startFrame),
                clock.frameStart(modifier.durationInFrames),
                modifier.fill,
              );
        const inactiveSubject = modifier !== undefined && phase === undefined;
        const timePart = staticArtifact ? "static" : rationalTimeKey(time);
        const cacheKey = [
          snapshotId,
          artifact.propsDigest,
          subject?.digest ?? "static-subject",
          artifact.renderProfile.hash,
          timePart,
        ].join(":");
        return cache.get(cacheKey, () =>
          runExclusive(async () => {
            cancelled(request.signal);
            if (inactiveSubject) {
              if (subject === undefined) {
                fail(
                  "MOTION_SUBJECT_MISSING",
                  "fill=none 区间缺少原 subject PNG",
                );
              }
              let cachedSha256: string | undefined;
              const result = Object.freeze({
                png: subject.png,
                width: artifact.composition.width,
                height: artifact.composition.height,
                time,
                snapshotId,
                get sha256(): string {
                  return (cachedSha256 ??= createHash("sha256")
                    .update(subject.png)
                    .digest("hex"));
                },
                videoSurfaces: Object.freeze([]),
              });
              return result;
            }
            state = "sampling";
            try {
              if (subject !== undefined && artifact.textSubject === undefined) {
                await setSubjectDynamic(subject, request.signal);
              }
              const animationTime = phase?.localTime ?? time;
              const milliseconds = clock.toMilliseconds(animationTime);
              let png: Uint8Array;
              let videoSurfaces: readonly TimelineVideoSurface[];
              if (rawPageId !== undefined && bridge !== undefined) {
                const raw = await captureRawFrame(milliseconds, request.signal);
                this.#pool.recordSample(resource);
                cancelled(request.signal);
                png = encodeRgbaPngFast(
                  raw.rgba,
                  artifact.composition.width,
                  artifact.composition.height,
                );
                videoSurfaces = raw.videoSurfaces;
              } else {
                const captured = await captureFrame(
                  milliseconds,
                  request.signal,
                );
                this.#pool.recordSample(resource);
                cancelled(request.signal);
                const decoded = Buffer.from(captured.data, "base64");
                png = new Uint8Array(
                  decoded.buffer,
                  decoded.byteOffset,
                  decoded.byteLength,
                );
                videoSurfaces = captured.videoSurfaces;
              }
              const frozenSurfaces = Object.freeze(
                videoSurfaces.map((surface) => Object.freeze(surface)),
              );
              let cachedSha256: string | undefined;
              const result = Object.freeze({
                png,
                width: artifact.composition.width,
                height: artifact.composition.height,
                time,
                snapshotId,
                get sha256(): string {
                  return (cachedSha256 ??= createHash("sha256")
                    .update(png)
                    .update(JSON.stringify(frozenSurfaces))
                    .digest("hex"));
                },
                videoSurfaces: frozenSurfaces,
              });
              state = "ready";
              return result;
            } catch (error) {
              if (
                error instanceof CoreError &&
                error.code === "RENDER_CANCELLED"
              ) {
                state = "ready";
                throw error;
              }
              return permanentlyFail(error);
            }
          }),
        );
      },
      close: async () => {
        if (state === "closed" || state === "failed") return;
        state = "closed";
        cache.clear();
        await serial;
        if (rawPageId !== undefined) bridge?.unregisterPage(rawPageId);
        await browserCall(resource.page, "dispose", undefined, 2_000).catch(
          () => undefined,
        );
        await Promise.allSettled([
          resource.page.unroute(FOURIER_DOM_DOCUMENT_URL),
          resource.page.unroute(FOURIER_IMAGE_ASSET_ROUTE),
          resource.page.unroute(FOURIER_DOM_BOOTSTRAP_URL),
        ]);
        if (
          !hasMedia &&
          resource.headlessFrameControl === undefined &&
          !resource.destroyed &&
          !resource.crashed &&
          !resource.page.isClosed()
        ) {
          await withTimeout(
            "Chromium idle page reset",
            resource.page.goto("about:blank", {
              waitUntil: "domcontentloaded",
            }),
            3_000,
          ).catch(() => undefined);
        }
        // A sampled media element leaves Chromium decoder and virtual-time
        // state attached to its context. Reusing that page for a non-media
        // artifact can hang the next synchronous initialize call, so retire
        // media contexts at this boundary.
        await this.#pool.release(resource, hasMedia);
      },
    });
  }

  async close(): Promise<void> {
    this.#bridge?.close();
    this.#bridge = undefined;
    await this.#pool.close();
  }
}

export class VisualTimelineRuntime {
  readonly #dom: DomTimelineAdapter;
  readonly #capacity: RenderCapacity;
  readonly #resolveAuthorImport: ResolveAuthorImport;
  readonly renderMethod: RenderMethod;
  readonly fastRender: boolean;
  readonly fastRenderSpeed: number;
  readonly fastRenderParallel: number;
  readonly maximumDomPages: number;

  constructor(options: VisualTimelineRuntimeOptions) {
    this.renderMethod = resolveRenderMethod(
      options.renderMethod,
      options.fastRender,
      "",
    );
    this.fastRender = this.renderMethod === "fast";
    this.fastRenderSpeed = resolveFastRenderSpeed(
      options.fastRenderSpeed,
      this.fastRender ? process.env.FAST_RENDER_SPEED : "",
    );
    // Preview/runtime users opt in explicitly; export entrypoints resolve the environment.
    this.fastRenderParallel = resolveFastRenderParallel(
      options.fastRenderParallel,
      "",
    );
    this.maximumDomPages = effectiveDomPageCount(
      options.maximumDomPages ??
        (this.fastRenderParallel > 1 ? this.fastRenderParallel : undefined),
      process.platform,
      this.fastRenderParallel > 1,
    );
    this.#dom = new DomTimelineAdapter(
      this.maximumDomPages,
      this.renderMethod,
      this.fastRenderSpeed,
      this.fastRenderParallel > 1,
      options.gpu,
    );
    this.#capacity = new RenderCapacity(this.maximumDomPages);
    this.#resolveAuthorImport = options.resolveAuthorImport;
  }

  async open(
    input: CompiledVisualArtifact | CompileVisualArtifactOptions,
    options: TimelineOpenOptions = {},
  ): Promise<TimelineInstance> {
    const dynamicSubjectProvider =
      options.dynamicSubjectProvider ??
      ("sdkAbiVersion" in input ? undefined : input.dynamicSubjectProvider);
    let artifact: CompiledVisualArtifact;
    if ("sdkAbiVersion" in input) {
      artifact = input;
    } else {
      const { dynamicSubjectProvider: _runtimeProvider, ...compileInput } =
        input;
      artifact = await compileVisualArtifact(compileInput, {
        resolveAuthorImport: this.#resolveAuthorImport,
      });
    }
    const lease = await this.#capacity.acquire(1);
    try {
      const instance = await this.#dom.open(artifact, {
        ...options,
        ...(dynamicSubjectProvider === undefined
          ? {}
          : { dynamicSubjectProvider }),
      });
      let closing: Promise<void> | undefined;
      return Object.freeze({
        ...instance,
        close: () =>
          (closing ??= instance.close().finally(() => lease.release())),
      });
    } catch (error) {
      lease.release();
      throw error;
    }
  }

  /** Export groups share one page budget; concurrent nodes cannot deadlock acquiring pages. */
  async openMany(
    artifact: CompiledVisualArtifact,
    maximumCount: number,
    options: TimelineOpenOptions = {},
    signal?: AbortSignal,
  ): Promise<readonly TimelineInstance[]> {
    const lease = await this.#capacity.acquire(
      artifact.static === true ? 1 : maximumCount,
      signal,
    );
    const settled = await Promise.allSettled(
      Array.from({ length: lease.count }, () =>
        this.#dom.open(artifact, options),
      ),
    );
    const instances = settled.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    const failure = settled.find((result) => result.status === "rejected");
    if (failure?.status === "rejected" || signal?.aborted) {
      await Promise.allSettled(instances.map((instance) => instance.close()));
      lease.release();
      if (failure?.status === "rejected") throw failure.reason;
      fail("RENDER_CANCELLED", "打开渲染页面时已取消");
    }
    return instances.map((instance) => {
      let closing: Promise<void> | undefined;
      return Object.freeze({
        ...instance,
        close: () =>
          (closing ??= instance.close().finally(() => lease.release(1))),
      });
    });
  }

  async close(): Promise<void> {
    this.#capacity.close();
    await this.#dom.close();
  }
}

export interface VisualTimelineRuntimeOptions {
  readonly renderMethod?: RenderMethod;
  readonly fastRender?: boolean;
  readonly fastRenderSpeed?: number;
  readonly fastRenderParallel?: number;
  readonly maximumDomPages?: number;
  readonly gpu?: boolean;
  readonly resolveAuthorImport: ResolveAuthorImport;
}

export interface TimelineOpenOptions {
  readonly dynamicSubjectProvider?: DynamicSubjectProvider;
  /** Completed PNG bytes per instance. Streaming exporters use 0 and own a
   * shared frame budget; standalone consumers default to 32 MiB. */
  readonly frameCacheBytes?: number;
}
