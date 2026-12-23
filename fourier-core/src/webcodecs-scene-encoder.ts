import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { type Browser, chromium } from "playwright";
import type { CompiledVisualArtifact } from "./artifact-compiler.ts";
import { chromiumLaunchOptions } from "./browser-platform.ts";
import { CoreError, fail } from "./errors.ts";
import {
  type BundledImageAsset,
  FOURIER_ASSET_ORIGIN,
  FOURIER_IMAGE_ASSET_ROUTE,
} from "./image-assets.ts";
import {
  RAW_BRIDGE_FLAG_STREAM_CHUNK,
  RAW_BRIDGE_FLAG_STREAM_DONE,
  RawFrameBridge,
} from "./raw-frame-bridge.ts";
import { SampleClock } from "./time.ts";

export interface WebCodecsLayerPlacement {
  readonly x: number;
  readonly y: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly rotation: number;
  readonly opacity: number;
}

export interface WebCodecsReactLayerSpec {
  readonly kind: "react";
  readonly id: string;
  readonly startFrame: number;
  readonly endFrame: number;
  readonly originFrame?: number;
  readonly width: number;
  readonly height: number;
  readonly compiled: CompiledVisualArtifact;
  readonly placements: readonly WebCodecsLayerPlacement[];
}

export interface WebCodecsImageLayerSpec {
  readonly kind: "image";
  readonly id: string;
  readonly startFrame: number;
  readonly endFrame: number;
  readonly originFrame?: number;
  readonly width: number;
  readonly height: number;
  readonly png: Uint8Array;
  readonly placements: readonly WebCodecsLayerPlacement[];
}

export type WebCodecsLayerSpec =
  | WebCodecsReactLayerSpec
  | WebCodecsImageLayerSpec;

export interface WebCodecsSceneChunk {
  readonly startFrame: number;
  readonly endFrame: number;
}

export interface WebCodecsEncodeRequest {
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly fpsSource: string;
  readonly background: string;
  readonly totalFrames: number;
  readonly chunks: readonly WebCodecsSceneChunk[];
  readonly layers: readonly WebCodecsLayerSpec[];
  readonly signal?: AbortSignal;
  readonly browserPool?: Promise<readonly Browser[]>;
  readonly chunkOutputDirectory?: string;
  readonly onProgress?: (encodedFrames: number, totalFrames: number) => void;
}

export async function launchWebCodecsBrowserPool(
  count: number,
  signal?: AbortSignal,
): Promise<Browser[]> {
  const target = Math.max(1, Math.min(4, count));
  const launchOpts = {
    ...chromiumLaunchOptions(
      process.platform,
      "single-process",
      "deterministic",
      true,
      true,
    ),
    timeout: 60_000,
  };
  const browsers = await Promise.all(
    Array.from({ length: target }, () => chromium.launch(launchOpts)),
  );
  if (signal?.aborted) {
    await Promise.allSettled(browsers.map((b) => b.close()));
    fail("RENDER_CANCELLED", "WebCodecs 编码已取消");
  }
  return browsers;
}

export interface WebCodecsEncodeResult {
  readonly h264Chunks: readonly Uint8Array[];
  readonly h264Files?: readonly string[];
  readonly codec: string;
}

function sceneDocumentHtml(width: number, height: number): string {
  return `<!doctype html><html><head><style>
html,body{margin:0;padding:0;width:${width}px;height:${height}px;background:transparent;overflow:hidden}
*{box-sizing:border-box}
</style></head><body><canvas id="fourier-master" width="${width}" height="${height}" style="position:fixed;left:0;top:0;width:${width}px;height:${height}px;z-index:10;pointer-events:none"></canvas><div id="fourier-stage" style="position:fixed;left:0;top:0;width:${width}px;height:${height}px;z-index:1"></div></body></html>`;
}

async function runSceneChunkWorker(
  chunkIndex: number,
  chunk: WebCodecsSceneChunk,
  request: WebCodecsEncodeRequest,
  bridge: RawFrameBridge,
  browser: Browser,
  signal: AbortSignal,
): Promise<{ chunks: Uint8Array[]; filePath?: string; codec: string }> {
  const { width, height, fps, fpsSource, background } = request;
  const activeLayers = request.layers.filter(
    (layer) =>
      layer.startFrame < chunk.endFrame && layer.endFrame > chunk.startFrame,
  );
  const pageId = `wc-${chunkIndex}-${randomUUID()}`;
  const receivedPackets: Uint8Array[] = [];
  const filePath =
    request.chunkOutputDirectory !== undefined
      ? join(
          request.chunkOutputDirectory,
          `wc-chunk-${chunkIndex}-${randomUUID()}.h264`,
        )
      : undefined;
  const writer =
    filePath !== undefined ? Bun.file(filePath).writer() : undefined;
  let writerClosed = false;
  let streamError: unknown;
  let codecUsed = "";

  const finishWriter = async () => {
    if (!writer || writerClosed) return;
    writerClosed = true;
    await writer.end();
  };

  bridge.setStreamHandler(pageId, (packet) => {
    if (packet.flags === RAW_BRIDGE_FLAG_STREAM_CHUNK) {
      if (packet.payload.byteLength > 0) {
        if (writer && !writerClosed) {
          writer.write(packet.payload);
        } else if (!writer) {
          receivedPackets.push(packet.payload);
        }
      }
      if (typeof packet.metadata.codec === "string" && !codecUsed) {
        codecUsed = packet.metadata.codec;
      }
    } else if (packet.flags === RAW_BRIDGE_FLAG_STREAM_DONE) {
      if (typeof packet.metadata.codec === "string" && !codecUsed) {
        codecUsed = packet.metadata.codec;
      }
      if (typeof packet.metadata.error === "string") {
        streamError = new CoreError(
          typeof packet.metadata.code === "string"
            ? packet.metadata.code
            : "WEBCODECS_ENCODE_FAILED",
          packet.metadata.error,
        );
      }
    }
  });

  let context: Awaited<ReturnType<Browser["newContext"]>> | undefined;
  const onAbort = () => {
    bridge.unregisterPage(pageId);
    void context?.close().catch(() => undefined);
  };
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    if (signal.aborted) fail("RENDER_CANCELLED", "WebCodecs 编码已取消");
    context = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: 1,
      locale: "en-US",
      timezoneId: "UTC",
      colorScheme: "light",
      reducedMotion: "no-preference",
      serviceWorkers: "block",
    });
    if (signal.aborted) fail("RENDER_CANCELLED", "WebCodecs 编码已取消");

    const imageAssetsByUrl = new Map<string, BundledImageAsset>();
    const staticImageByUrl = new Map<string, Uint8Array>();
    const scriptsByUrl = new Map<string, string>();
    const cssByUrl = new Map<string, string>();
    const fontsByUrl = new Map<string, { contentType: string; body: Buffer }>();
    const fontFaceRules: string[] = [];
    const seenFonts = new Set<string>();
    const docUrl = `${FOURIER_ASSET_ORIGIN}/__fourier_wc_scene__/index.html`;
    let fontCounter = 0;

    for (const [idx, layer] of activeLayers.entries()) {
      if (layer.kind === "react") {
        for (const asset of layer.compiled.bundleSnapshot.imageAssets ?? []) {
          imageAssetsByUrl.set(asset.url, asset);
        }
        scriptsByUrl.set(
          `${FOURIER_ASSET_ORIGIN}/__fourier_wc_scene__/layer-${idx}.js`,
          layer.compiled.bundleSnapshot.javascript,
        );
        if (layer.compiled.bundleSnapshot.css.trim().length > 0) {
          cssByUrl.set(
            `${FOURIER_ASSET_ORIGIN}/__fourier_wc_scene__/layer-${idx}.css`,
            layer.compiled.bundleSnapshot.css,
          );
        }
        for (const font of layer.compiled.fonts) {
          if (font.dataUrl === undefined) continue;
          const fontKey = `${font.family}:${font.sha256}`;
          if (seenFonts.has(fontKey)) continue;
          seenFonts.add(fontKey);
          const match = /^data:([^;]+);base64,(.+)$/.exec(font.dataUrl);
          if (match) {
            const fontUrl = `${FOURIER_ASSET_ORIGIN}/__fourier_wc_scene__/font-${fontCounter++}`;
            fontsByUrl.set(fontUrl, {
              contentType: match[1]!,
              body: Buffer.from(match[2]!, "base64"),
            });
            fontFaceRules.push(
              `@font-face{font-family:${JSON.stringify(font.family)};src:url(${JSON.stringify(fontUrl)})}`,
            );
          } else {
            fontFaceRules.push(
              `@font-face{font-family:${JSON.stringify(font.family)};src:url(${JSON.stringify(font.dataUrl)})}`,
            );
          }
        }
      } else {
        staticImageByUrl.set(
          `${FOURIER_ASSET_ORIGIN}/__fourier_wc_scene__/img-${idx}.png`,
          layer.png,
        );
      }
    }

    await context.route("**/*", async (route) => {
      const url = route.request().url();
      if (url === docUrl) {
        await route.fulfill({
          status: 200,
          contentType: "text/html; charset=utf-8",
          body: sceneDocumentHtml(width, height),
        });
        return;
      }
      const script = scriptsByUrl.get(url);
      if (script !== undefined) {
        await route.fulfill({
          status: 200,
          contentType: "application/javascript; charset=utf-8",
          body: script,
        });
        return;
      }
      const css = cssByUrl.get(url);
      if (css !== undefined) {
        await route.fulfill({
          status: 200,
          contentType: "text/css; charset=utf-8",
          body: css,
        });
        return;
      }
      const font = fontsByUrl.get(url);
      if (font !== undefined) {
        await route.fulfill({
          status: 200,
          contentType: font.contentType,
          body: font.body,
        });
        return;
      }
      const staticPng = staticImageByUrl.get(url);
      if (staticPng !== undefined) {
        await route.fulfill({
          status: 200,
          contentType: "image/png",
          body: Buffer.from(staticPng),
        });
        return;
      }
      const asset = imageAssetsByUrl.get(url);
      if (asset !== undefined) {
        await route.fulfill({
          status: 200,
          contentType: asset.mimeType,
          body: Buffer.from(asset.base64, "base64"),
        });
        return;
      }
      await route.abort("blockedbyclient");
    });

    const page = await context.newPage();
    await page.goto(docUrl, { waitUntil: "load" });

    if (fontFaceRules.length > 0) {
      await page.addStyleTag({ content: fontFaceRules.join("\n") });
    }

    const layerDescriptors: Array<{
      index: number;
      kind: "react" | "image";
      startFrame: number;
      endFrame: number;
      originFrame: number;
      width: number;
      height: number;
      imageUrl?: string;
      scriptUrl?: string;
      cssUrl?: string;
      initConfig?: {
        width: number;
        height: number;
        fps: number;
        durationInFrames: number;
        seed: number;
        durationMilliseconds: number;
        props: Readonly<Record<string, unknown>>;
        useDesignPreview: boolean;
      };
      placements: readonly WebCodecsLayerPlacement[];
    }> = [];

    for (const [idx, layer] of activeLayers.entries()) {
      const sliceStart = chunk.startFrame - layer.startFrame;
      const sliceEnd = chunk.endFrame - layer.startFrame;
      const clampedStart = Math.max(0, sliceStart);
      const clampedEnd = Math.min(layer.endFrame - layer.startFrame, sliceEnd);
      const placementsSlice = layer.placements.slice(clampedStart, clampedEnd);

      if (layer.kind === "image") {
        layerDescriptors.push({
          index: idx,
          kind: "image",
          startFrame: layer.startFrame,
          endFrame: layer.endFrame,
          originFrame: layer.originFrame ?? layer.startFrame,
          width: layer.width,
          height: layer.height,
          imageUrl: `${FOURIER_ASSET_ORIGIN}/__fourier_wc_scene__/img-${idx}.png`,
          placements: placementsSlice,
        });
        continue;
      }

      const modifier = layer.compiled.modifier ?? layer.compiled.motion;
      const durationMilliseconds =
        ((modifier !== undefined
          ? modifier.durationInFrames
          : layer.compiled.composition.durationInFrames) /
          layer.compiled.composition.fps) *
        1000;

      layerDescriptors.push({
        index: idx,
        kind: "react",
        startFrame: layer.startFrame,
        endFrame: layer.endFrame,
        originFrame: layer.originFrame ?? layer.startFrame,
        width: layer.width,
        height: layer.height,
        scriptUrl: `${FOURIER_ASSET_ORIGIN}/__fourier_wc_scene__/layer-${idx}.js`,
        ...(cssByUrl.has(
          `${FOURIER_ASSET_ORIGIN}/__fourier_wc_scene__/layer-${idx}.css`,
        )
          ? {
              cssUrl: `${FOURIER_ASSET_ORIGIN}/__fourier_wc_scene__/layer-${idx}.css`,
            }
          : {}),
        initConfig: {
          width: layer.compiled.composition.width,
          height: layer.compiled.composition.height,
          fps: layer.compiled.composition.fps,
          durationInFrames:
            modifier !== undefined
              ? modifier.durationInFrames
              : layer.compiled.composition.durationInFrames,
          seed: layer.compiled.seed,
          durationMilliseconds,
          props: layer.compiled.props,
          useDesignPreview: layer.compiled.useDesignPreview,
        },
        placements: placementsSlice,
      });
    }

    // Check and run in-page WebCodecs scene compositor + VideoEncoder
    const clock = new SampleClock(fpsSource);
    const frameDurationUs = Math.round(
      (Number(clock.fps.denominator) * 1_000_000) / Number(clock.fps.numerator),
    );
    const gop = Math.max(1, Math.round(fps));
    const wsUrl = bridge.urlForPage(pageId);

    const runResult = await page.evaluate(
      async ({
        wsUrl: url,
        width: W,
        height: H,
        fps: frameRate,
        background: bg,
        startFrame,
        endFrame,
        gop: keyInterval,
        frameDurationUs: durUs,
        layers: layerMetas,
        flagChunk,
        flagDone,
      }) => {
        if (
          typeof VideoEncoder !== "function" ||
          typeof VideoFrame !== "function"
        ) {
          return {
            ok: false,
            code: "WEBCODECS_UNAVAILABLE",
            error: "VideoEncoder 不可用",
          };
        }
        const candidates =
          W * H > 1920 * 1088 || frameRate > 30
            ? ["avc1.640033", "avc1.64002a", "avc1.4d0033", "avc1.42e01f"]
            : ["avc1.64002a", "avc1.4d002a", "avc1.64001f", "avc1.42e01f"];
        const bitrate = Math.min(
          80_000_000,
          Math.max(10_000_000, Math.round(W * H * frameRate * 0.25)),
        );
        let chosenConfig: VideoEncoderConfig | undefined;
        for (const codec of candidates) {
          const cfg: VideoEncoderConfig = {
            codec,
            width: W,
            height: H,
            framerate: frameRate,
            bitrate,
            hardwareAcceleration: "prefer-hardware",
            latencyMode: "quality",
            avc: { format: "annexb" },
          };
          const support = await VideoEncoder.isConfigSupported(cfg).catch(
            () => ({ supported: false }),
          );
          if (support.supported) {
            chosenConfig = cfg;
            break;
          }
        }
        if (!chosenConfig) {
          return {
            ok: false,
            code: "WEBCODECS_UNSUPPORTED",
            error: "当前 Chromium 不支持硬件 H.264 WebCodecs 编码",
          };
        }

        const ws = new WebSocket(url);
        ws.binaryType = "arraybuffer";
        await new Promise<void>((resolve, reject) => {
          ws.addEventListener("open", () => resolve(), { once: true });
          ws.addEventListener(
            "error",
            () => reject(new Error("WebCodecs WebSocket 连接失败")),
            { once: true },
          );
        });

        const enc = new TextEncoder();
        const sendBin = (
          flags: number,
          metadata: Record<string, unknown>,
          payload?: Uint8Array,
        ) => {
          if (ws.readyState !== WebSocket.OPEN) return;
          const metaBytes = enc.encode(JSON.stringify(metadata));
          const payloadLen = payload?.byteLength ?? 0;
          const out = new Uint8Array(12 + metaBytes.byteLength + payloadLen);
          const view = new DataView(out.buffer);
          view.setUint32(0, 1, true);
          view.setUint32(4, flags, true);
          view.setUint32(8, metaBytes.byteLength, true);
          out.set(metaBytes, 12);
          if (payload && payloadLen > 0)
            out.set(payload, 12 + metaBytes.byteLength);
          ws.send(out);
        };

        const master = document.getElementById(
          "fourier-master",
        ) as HTMLCanvasElement;
        const masterCtx = master.getContext("2d")!;
        const stage = document.getElementById("fourier-stage")!;

        const detectDirectCanvas = (root: Element, lw: number, lh: number) => {
          const canvases = root.querySelectorAll("canvas");
          if (canvases.length !== 1) return null;
          if (
            root.querySelector(
              "img,svg,video,audio,p,span,h1,h2,h3,h4,h5,h6,a,button,input,textarea",
            ) !== null
          ) {
            return null;
          }
          const target = canvases[0]!;
          if (target.width !== lw || target.height !== lh) return null;
          let cur: Element | null = target.parentElement;
          while (cur && cur !== root) {
            if (cur.tagName !== "DIV" || cur.childElementCount !== 1)
              return null;
            const style = getComputedStyle(cur);
            if (
              style.backgroundColor !== "rgba(0, 0, 0, 0)" ||
              style.backgroundImage !== "none" ||
              style.borderTopWidth !== "0px" ||
              style.boxShadow !== "none" ||
              style.filter !== "none" ||
              style.backdropFilter !== "none" ||
              style.opacity !== "1" ||
              style.transform !== "none"
            ) {
              return null;
            }
            cur = cur.parentElement;
          }
          return target;
        };

        type DomTimeline = {
          initialize(c: unknown): Promise<{ static: boolean }>;
          setTime(ms: number): Promise<unknown>;
          dispose?: () => void;
        };

        type LayerState = {
          meta: (typeof layerMetas)[number];
          mounted: boolean;
          unmounted: boolean;
          isStatic: boolean;
          timeline?: DomTimeline | undefined;
          layoutCanvas?:
            | (HTMLCanvasElement & { requestPaint?: () => void })
            | undefined;
          layoutCtx?:
            | (CanvasRenderingContext2D & {
                drawElementImage?: (el: Element, x: number, y: number) => void;
              })
            | undefined;
          rootEl?: Element | undefined;
          directCanvas?: HTMLCanvasElement | null | undefined;
          staticBitmap?: HTMLCanvasElement | HTMLImageElement | undefined;
          staticCaptured: boolean;
          styleEl?: HTMLLinkElement | undefined;
          scriptEl?: HTMLScriptElement | undefined;
        };

        const layerStates: LayerState[] = layerMetas.map((meta) => ({
          meta,
          mounted: false,
          unmounted: false,
          isStatic: meta.kind === "image",
          staticCaptured: false,
        }));

        const unmountLayer = (state: LayerState) => {
          if (!state.mounted || state.unmounted) return;
          state.mounted = false;
          state.unmounted = true;
          try {
            state.timeline?.dispose?.();
          } catch {
            // ignore dispose errors
          }
          if (state.layoutCanvas) {
            state.layoutCanvas.width = 0;
            state.layoutCanvas.height = 0;
            state.layoutCanvas.remove();
          }
          state.styleEl?.remove();
          state.scriptEl?.remove();
          if (state.staticBitmap instanceof HTMLImageElement) {
            state.staticBitmap.src = "";
          }
          state.timeline = undefined;
          state.layoutCanvas = undefined;
          state.layoutCtx = undefined;
          state.rootEl = undefined;
          state.directCanvas = undefined;
          state.staticBitmap = undefined;
          state.styleEl = undefined;
          state.scriptEl = undefined;
        };

        const mountLayer = async (state: LayerState) => {
          const meta = state.meta;
          if (meta.kind === "image") {
            const img = new Image();
            img.src = meta.imageUrl!;
            await img.decode();
            state.staticBitmap = img;
            state.staticCaptured = true;
            state.mounted = true;
            return;
          }

          if (meta.cssUrl) {
            const link = document.createElement("link");
            link.id = `style-${meta.index}`;
            link.rel = "stylesheet";
            link.href = meta.cssUrl;
            await new Promise<void>((resolve, reject) => {
              link.addEventListener("load", () => resolve(), { once: true });
              link.addEventListener(
                "error",
                () => reject(new Error(`加载样式失败: ${meta.cssUrl}`)),
                { once: true },
              );
              document.head.appendChild(link);
            });
            state.styleEl = link;
          }

          const canvas = document.createElement(
            "canvas",
          ) as HTMLCanvasElement & {
            requestPaint?: () => void;
          };
          canvas.id = `layout-${meta.index}`;
          canvas.setAttribute("layoutsubtree", "");
          canvas.width = meta.width;
          canvas.height = meta.height;
          canvas.style.cssText = `display:block;width:${meta.width}px;height:${meta.height}px;margin:0;padding:0;background:transparent;position:absolute;left:0;top:0`;
          const root = document.createElement("div");
          root.id = "fourier-root";
          root.style.cssText = `width:${meta.width}px;height:${meta.height}px;margin:0;padding:0;background:transparent;overflow:hidden;position:relative`;
          canvas.appendChild(root);
          stage.appendChild(canvas);
          state.layoutCanvas = canvas;

          const script = document.createElement("script");
          script.id = `script-${meta.index}`;
          script.src = meta.scriptUrl!;
          await new Promise<void>((resolve, reject) => {
            script.addEventListener("load", () => resolve(), { once: true });
            script.addEventListener(
              "error",
              () => reject(new Error(`加载组件脚本失败: ${meta.scriptUrl}`)),
              { once: true },
            );
            document.head.appendChild(script);
          });
          state.scriptEl = script;

          const timeline = (globalThis as Record<string, unknown>)
            .__fourierDomTimeline as DomTimeline | undefined;
          (globalThis as Record<string, unknown>).__fourierDomTimeline =
            undefined;
          if (!timeline) {
            throw Object.assign(new Error("DOM runtime bootstrap 缺失"), {
              code: "DOM_RUNTIME_BOOTSTRAP_MISSING",
            });
          }
          const desc = await timeline.initialize(meta.initConfig);
          root.id = `fourier-root-${meta.index}`;

          const layoutCtx = canvas.getContext("2d") as
            | (CanvasRenderingContext2D & {
                drawElementImage?: (el: Element, x: number, y: number) => void;
              })
            | null;
          if (
            typeof canvas.requestPaint !== "function" ||
            typeof layoutCtx?.drawElementImage !== "function"
          ) {
            throw Object.assign(new Error("CanvasDrawElement 不可用"), {
              code: "CANVAS_DRAW_ELEMENT_UNAVAILABLE",
            });
          }

          state.timeline = timeline;
          state.layoutCtx = layoutCtx;
          state.rootEl = root;
          state.directCanvas = detectDirectCanvas(
            root,
            meta.width,
            meta.height,
          );
          state.isStatic = desc.static === true;
          state.mounted = true;
        };

        let encodeFailure: string | null = null;
        let encodeFailureCode = "WEBCODECS_ENCODE_FAILED";
        const encoder = new VideoEncoder({
          output(chunk) {
            const buf = new Uint8Array(chunk.byteLength);
            chunk.copyTo(buf);
            sendBin(flagChunk, { codec: chosenConfig!.codec }, buf);
          },
          error(err) {
            encodeFailure = String(err);
          },
        });
        encoder.configure(chosenConfig);

        try {
          for (let f = startFrame; f < endFrame; f++) {
            if (encodeFailure || ws.readyState !== WebSocket.OPEN) break;

            for (const state of layerStates) {
              if (state.mounted && f >= state.meta.endFrame) {
                unmountLayer(state);
              }
            }

            const active: LayerState[] = [];
            for (const state of layerStates) {
              if (f >= state.meta.startFrame && f < state.meta.endFrame) {
                if (!state.mounted && !state.unmounted) {
                  try {
                    await mountLayer(state);
                  } catch (error) {
                    const err = error as { code?: string; message?: string };
                    encodeFailureCode = err?.code ?? "WEBCODECS_ENCODE_FAILED";
                    encodeFailure = err?.message ?? String(error);
                    break;
                  }
                }
                if (state.mounted) active.push(state);
              }
            }
            if (encodeFailure || ws.readyState !== WebSocket.OPEN) break;

            // Step 1: advance timeline for active dynamic layers
            const toPaint: LayerState[] = [];
            for (const layer of active) {
              if (layer.meta.kind === "image") continue;
              if (layer.isStatic && layer.staticCaptured) continue;
              const localMs = ((f - layer.meta.originFrame) / frameRate) * 1000;
              await layer.timeline!.setTime(localMs);
              if (layer.directCanvas === null) {
                toPaint.push(layer);
              }
            }

            // Step 2: paint all active DOM layers concurrently
            if (toPaint.length > 0) {
              await Promise.all(
                toPaint.map(
                  (layer) =>
                    new Promise<void>((resolvePaint) => {
                      layer.layoutCanvas!.addEventListener(
                        "paint",
                        () => resolvePaint(),
                        { once: true },
                      );
                      layer.layoutCanvas!.requestPaint!();
                    }),
                ),
              );
              for (const layer of toPaint) {
                layer.layoutCtx!.clearRect(
                  0,
                  0,
                  layer.meta.width,
                  layer.meta.height,
                );
                layer.layoutCtx!.drawElementImage!(layer.rootEl!, 0, 0);
                if (layer.isStatic) {
                  layer.staticBitmap = layer.layoutCanvas!;
                  layer.staticCaptured = true;
                }
              }
            }

            // Step 3: composite onto master canvas
            masterCtx.globalAlpha = 1;
            masterCtx.fillStyle = bg;
            masterCtx.fillRect(0, 0, W, H);

            for (const layer of active) {
              const p =
                layer.meta.placements[
                  Math.max(
                    0,
                    Math.min(
                      layer.meta.placements.length - 1,
                      f - Math.max(startFrame, layer.meta.startFrame),
                    ),
                  )
                ];
              if (!p || p.opacity <= 0 || p.scaleX === 0 || p.scaleY === 0) {
                continue;
              }
              const source: CanvasImageSource | undefined =
                layer.meta.kind === "image"
                  ? layer.staticBitmap
                  : (layer.directCanvas ?? layer.layoutCanvas);
              if (!source) continue;

              masterCtx.save();
              masterCtx.globalAlpha = p.opacity;
              masterCtx.translate(p.x, p.y);
              if (p.rotation !== 0) {
                masterCtx.rotate((p.rotation * Math.PI) / 180);
              }
              if (p.scaleX !== 1 || p.scaleY !== 1) {
                masterCtx.scale(p.scaleX, p.scaleY);
              }
              masterCtx.drawImage(
                source,
                -layer.meta.width / 2,
                -layer.meta.height / 2,
                layer.meta.width,
                layer.meta.height,
              );
              masterCtx.restore();
            }

            // Step 4: zero-readback GPU VideoFrame -> hardware VideoEncoder
            const localIdx = f - startFrame;
            const vf = new VideoFrame(master, {
              timestamp: localIdx * durUs,
              duration: durUs,
            });
            encoder.encode(vf, { keyFrame: localIdx % keyInterval === 0 });
            vf.close();

            while (
              (encoder.encodeQueueSize > 4 ||
                ws.bufferedAmount > 8 * 1024 * 1024) &&
              !encodeFailure &&
              ws.readyState === WebSocket.OPEN
            ) {
              await new Promise((r) => setTimeout(r, 1));
            }
          }

          if (!encodeFailure && ws.readyState === WebSocket.OPEN) {
            await encoder.flush();
          }
        } finally {
          for (const state of layerStates) unmountLayer(state);
          master.width = 0;
          master.height = 0;
          try {
            encoder.close();
          } catch {
            /* closed */
          }
        }

        if (encodeFailure) {
          sendBin(flagDone, {
            code: encodeFailureCode,
            error: encodeFailure,
          });
          ws.close();
          return {
            ok: false,
            code: encodeFailureCode,
            error: encodeFailure,
          };
        }
        sendBin(flagDone, { codec: chosenConfig.codec });
        await new Promise((r) => setTimeout(r, 10));
        ws.close();
        return { ok: true, codec: chosenConfig.codec };
      },
      {
        wsUrl,
        width,
        height,
        fps,
        background,
        startFrame: chunk.startFrame,
        endFrame: chunk.endFrame,
        gop,
        frameDurationUs,
        layers: layerDescriptors,
        flagChunk: RAW_BRIDGE_FLAG_STREAM_CHUNK,
        flagDone: RAW_BRIDGE_FLAG_STREAM_DONE,
      },
    );

    if (!runResult.ok) {
      fail(
        runResult.code ?? "WEBCODECS_ENCODE_FAILED",
        runResult.error ?? "WebCodecs 场景编码失败",
      );
    }
    if (streamError) throw streamError;
    await finishWriter();
    return {
      chunks: receivedPackets,
      ...(filePath === undefined ? {} : { filePath }),
      codec: codecUsed || runResult.codec || "h264",
    };
  } catch (error) {
    await finishWriter().catch(() => undefined);
    if (filePath !== undefined) {
      await rm(filePath, { force: true }).catch(() => undefined);
    }
    throw error;
  } finally {
    signal.removeEventListener("abort", onAbort);
    bridge.unregisterPage(pageId);
    await context?.close().catch(() => undefined);
  }
}

export async function encodeSceneWithWebCodecs(
  request: WebCodecsEncodeRequest,
): Promise<WebCodecsEncodeResult> {
  if (request.signal?.aborted) fail("RENDER_CANCELLED", "渲染已取消");
  const bridge = new RawFrameBridge();
  bridge.start();
  const controller = new AbortController();
  const signal = request.signal
    ? AbortSignal.any([request.signal, controller.signal])
    : controller.signal;
  const ownsBrowsers = request.browserPool === undefined;
  const poolPromise =
    request.browserPool ??
    launchWebCodecsBrowserPool(Math.min(2, request.chunks.length), signal);
  let browsers: readonly Browser[] = [];
  const writtenFiles: string[] = [];

  try {
    browsers = await poolPromise;
    const outputs: Uint8Array[] =
      request.chunkOutputDirectory === undefined
        ? new Array(request.chunks.length)
        : [];
    const outputFiles: string[] =
      request.chunkOutputDirectory !== undefined
        ? new Array(request.chunks.length)
        : [];
    let codec = "h264";
    let completedFrames = 0;
    const maxWorkers = Math.min(request.chunks.length, 4);
    let cursor = 0;

    await Promise.all(
      Array.from({ length: maxWorkers }, async () => {
        while (cursor < request.chunks.length) {
          if (signal.aborted) fail("RENDER_CANCELLED", "渲染已取消");
          const index = cursor++;
          const chunk = request.chunks[index]!;
          const browser = browsers[index % browsers.length]!;
          const result = await runSceneChunkWorker(
            index,
            chunk,
            request,
            bridge,
            browser,
            signal,
          );
          if (!codec && result.codec) codec = result.codec;
          if (result.filePath !== undefined) {
            writtenFiles.push(result.filePath);
            outputFiles[index] = result.filePath;
          } else {
            const totalBytes = result.chunks.reduce(
              (sum, part) => sum + part.byteLength,
              0,
            );
            const merged = new Uint8Array(totalBytes);
            let offset = 0;
            for (const part of result.chunks) {
              merged.set(part, offset);
              offset += part.byteLength;
            }
            result.chunks.length = 0;
            outputs[index] = merged;
          }
          completedFrames += chunk.endFrame - chunk.startFrame;
          request.onProgress?.(completedFrames, request.totalFrames);
        }
      }),
    );

    return {
      h264Chunks: outputs,
      ...(request.chunkOutputDirectory === undefined
        ? {}
        : { h264Files: outputFiles }),
      codec,
    };
  } catch (error) {
    controller.abort();
    await Promise.allSettled(
      writtenFiles.map((file) => rm(file, { force: true })),
    );
    throw error;
  } finally {
    bridge.close();
    if (browsers.length === 0) {
      const settled = await poolPromise.catch(() => []);
      browsers = settled;
    }
    if (ownsBrowsers || browsers.length > 0) {
      await Promise.allSettled(browsers.map((b) => b.close()));
    }
  }
}
