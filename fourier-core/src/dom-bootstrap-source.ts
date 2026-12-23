import { SUPPORTED_SDK_ABI_VERSIONS } from "./artifact-protocol.ts";

export function createDomBootstrapSource(entryPath: string): string {
  return `
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import {
  SDK_ARTIFACT,
  bindSchemaProps,
  createFourierRuntimeController,
  FourierRuntimeProvider,
} from "@fourier-video/sdk";
import artifact from ${JSON.stringify(entryPath)};

const metadata = artifact?.[SDK_ARTIFACT];
const supportedSdkAbiVersions = ${JSON.stringify([...SUPPORTED_SDK_ABI_VERSIONS])};
if (!supportedSdkAbiVersions.includes(metadata?.sdkAbiVersion) || !["dom-timeline", "dom-timeline-ffmpeg-video"].includes(metadata?.renderer)) {
  throw Object.assign(new Error("browser bundle 需要受支持的 SDK ABI dom-timeline artifact"), {
    code: "ARTIFACT_RUNTIME_MISMATCH",
  });
}

const origGetContext = HTMLCanvasElement.prototype.getContext;
if (!origGetContext.__fourierPatched) {
  const wrappedGetContext = function(type, options) {
    if ((type === "webgl" || type === "webgl2") && (!options || options.preserveDrawingBuffer === undefined)) {
      return origGetContext.call(this, type, { ...(options ?? {}), preserveDrawingBuffer: true });
    }
    return origGetContext.call(this, type, options);
  };
  wrappedGetContext.__fourierPatched = true;
  HTMLCanvasElement.prototype.getContext = wrappedGetContext;
}

const rootNode = document.getElementById("fourier-root");
if (rootNode === null) throw new Error("missing #fourier-root");
const uncaughtRootErrors = [];
const root = createRoot(rootNode, {
  onUncaughtError(error) {
    uncaughtRootErrors.push(error);
  },
});
let controller;
let animations = [];
let mediaElements = [];
let smilAnimations = [];
let smilRoots = [];
let fastFrame;
let fastDone = Promise.resolve();
let finishFast;
let fastMilliseconds = 0;
let activeSubjectBlobUrl;

function fail(code, message, details) {
  throw Object.assign(new Error(message), { code, details });
}

function throwUncaughtRootError() {
  if (uncaughtRootErrors.length === 0) return;
  throw uncaughtRootErrors.shift();
}

function synchronous(value, operation) {
  if (value !== null && (typeof value === "object" || typeof value === "function") && typeof value.then === "function") {
    fail("FOURIER_LIFECYCLE_ASYNC", operation + " 必须同步返回");
  }
  return value;
}

function forceLayout() {
  void rootNode.getBoundingClientRect();
  void getComputedStyle(rootNode).opacity;
}

function mediaError(media, operation) {
  const source = media.currentSrc || media.getAttribute("src") || "";
  const sourcePreview = source.slice(0, 160);
  const code = media.error?.code;
  fail(
    "DOM_MEDIA_FAILED",
    operation + " media 失败" + (sourcePreview === "" ? "" : ": " + sourcePreview),
    { operation, source: sourcePreview, sourceLength: source.length, mediaErrorCode: code },
  );
}

function waitForMediaEvent(media, eventName, operation) {
  return new Promise((resolve, reject) => {
    const complete = () => {
      cleanup();
      resolve();
    };
    const failed = () => {
      cleanup();
      try {
        mediaError(media, operation);
      } catch (error) {
        reject(error);
      }
    };
    const cleanup = () => {
      media.removeEventListener(eventName, complete);
      media.removeEventListener("error", failed);
    };
    media.addEventListener(eventName, complete, { once: true });
    media.addEventListener("error", failed, { once: true });
  });
}

async function prepareMedia(media) {
  media.pause();
  media.playbackRate = 1;
  if (media.error !== null) mediaError(media, "初始化");
  if (media.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
    const declaredSource = media.getAttribute("src") ??
      media.querySelector("source[src]")?.getAttribute("src") ?? "";
    if (declaredSource === "") mediaError(media, "初始化（缺少 source）");
    const loaded = waitForMediaEvent(media, "loadeddata", "加载当前帧");
    media.load();
    await loaded;
  }
  await setMediaTime(media, 0);
}

function resolvedMediaTime(media, milliseconds) {
  const seconds = milliseconds / 1000;
  const duration = media.duration;
  if (!Number.isFinite(duration) || duration <= 0) return seconds;
  if (media.loop) return seconds % duration;
  return Math.min(seconds, duration);
}

async function setMediaTime(media, milliseconds) {
  const target = resolvedMediaTime(media, milliseconds);
  media.pause();
  media.playbackRate = 1;
  if (media.error !== null) mediaError(media, "采样");
  if (Math.abs(media.currentTime - target) <= 1e-7 && !media.seeking) return;
  try {
    media.currentTime = target;
  } catch {
    mediaError(media, "seek");
  }
  if (media.seeking) await waitForMediaEvent(media, "seeked", "seek");
}

function collectSmilTimelines() {
  smilAnimations = Array.from(
    rootNode.querySelectorAll("animate,animateMotion,animateTransform,set"),
  );
  smilRoots = Array.from(new Set(smilAnimations.map((animation) => {
    let svg = animation.ownerSVGElement;
    while (svg?.ownerSVGElement !== null && svg?.ownerSVGElement !== undefined) {
      svg = svg.ownerSVGElement;
    }
    return svg;
  })))
    .filter((svg) => svg !== null);
  for (const svg of smilRoots) {
    if (typeof svg.pauseAnimations !== "function" || typeof svg.setCurrentTime !== "function") {
      fail("DOM_SMIL_UNSUPPORTED", "当前浏览器不支持宿主控制 SMIL timeline");
    }
    svg.pauseAnimations();
    svg.setCurrentTime(0);
    svg.pauseAnimations();
  }
}

async function readinessBarrier() {
  await document.fonts.ready;
  await Promise.all(Array.from(rootNode.querySelectorAll("img"), (image) => image.decode()));
}

function lifecycleCommit(callback, label) {
  let result;
  flushSync(() => {
    result = callback();
  });
  synchronous(result, label);
  forceLayout();
}

function subjectFromConfig(config, preview) {
  if (config.subjectDataUrl !== undefined) {
    return React.createElement("img", {
      src: config.subjectDataUrl,
      alt: "",
      "data-fourier-subject": "",
      style: { width: "100%", height: "100%", display: "block" },
    });
  }
  return config.useDesignPreview === true ? preview?.subject : undefined;
}

async function initialize(config) {
  const preview = synchronous(metadata.designPreview(), metadata.name + ".designPreview()");
  controller = createFourierRuntimeController({
    width: config.width,
    height: config.height,
    seed: config.seed,
    fps: config.fps,
    durationInFrames: config.durationInFrames,
  }, config.durationMilliseconds);
  const resolvedProps = config.useDesignPreview === true
    ? bindSchemaProps(metadata.schema, preview.props, { fps: config.fps })
    : config.props;
  const textSubject = config.textSubject !== undefined
    ? config.textSubject
    : config.useDesignPreview === true && preview.text !== undefined
      ? preview.text
      : undefined;
  const textMotion = metadata.kind === "motion" && textSubject !== undefined;
  if (textMotion && (!metadata.supportsTextMotion || typeof metadata.textComponent !== "function")) {
    fail("TEXT_MOTION_UNSUPPORTED", metadata.name + " 未实现 Text Motion");
  }
  const component = textMotion ? metadata.textComponent : metadata.component;
  const componentProps = metadata.kind === "react"
    ? { props: Object.freeze({ ...resolvedProps }) }
    : metadata.kind === "shader"
      ? {
          source: config.subjectDataUrl ?? preview.subject,
          props: Object.freeze({ ...resolvedProps }),
        }
    : metadata.renderer === "dom-timeline-ffmpeg-video"
      ? {
          video: Object.freeze({ id: config.videoId ?? "subject" }),
          props: Object.freeze({ ...resolvedProps }),
        }
    : textMotion
      ? {
          text: textSubject,
          props: Object.freeze({ ...resolvedProps }),
        }
      : {
          subject: subjectFromConfig(config, preview),
          props: Object.freeze({ ...resolvedProps }),
        };
  const componentElement = React.createElement(component, componentProps);
  const element = metadata.kind === "motion" &&
      metadata.renderer !== "dom-timeline-ffmpeg-video" &&
      config.directPreview === true
    ? React.createElement(React.Fragment, null,
        React.createElement("div", {
          "data-fourier-motion-layer": "",
          style: { width: "100%", height: "100%", display: "block" },
          children: componentElement,
        }),
        React.createElement("div", {
          "data-fourier-original-layer": "",
          style: { width: "100%", height: "100%", display: "none" },
          children: subjectFromConfig(config, preview),
        }),
      )
    : componentElement;
  flushSync(() => root.render(
    React.createElement(FourierRuntimeProvider, {
      bindings: controller.bindings,
      children: element,
    }),
  ));
  forceLayout();
  throwUncaughtRootError();
  await Promise.resolve();
  throwUncaughtRootError();

  const lifecycle = controller.getLifecycle();
  if (metadata.kind === "motion" && lifecycle === undefined) {
    fail("FOURIER_LIFECYCLE_REQUIRED", "SDK ABI Motion 必须恰好注册一个 lifecycle");
  }
  if (lifecycle !== undefined) {
    lifecycleCommit(() => lifecycle.fourierStart(), metadata.name + ".fourierStart()");
    lifecycleCommit(() => lifecycle.fourierEnd(), metadata.name + ".fourierEnd()");
  }

  await controller.prepareRenderDrivers();
  controller.renderFrame(0);

  mediaElements = Array.from(rootNode.querySelectorAll("audio,video"));
  await Promise.all(mediaElements.map(prepareMedia));
  collectSmilTimelines();

  animations = rootNode.getAnimations({ subtree: true });
  const registered = new Set(controller.getAnimations());
  const unregisteredWaapi = animations.filter((animation) =>
    animation.constructor.name === "Animation" && !registered.has(animation));
  if (unregisteredWaapi.length > 0) {
    fail("UNREGISTERED_WAAPI_ANIMATION", "原生 WAAPI 必须通过 useFourierTimeline() 注册");
  }
  for (const animation of animations) animation.pause();
  for (const animation of animations) {
    animation.currentTime = 0;
    animation.playbackRate = 1;
    animation.pause();
  }
  forceLayout();
  await Promise.resolve();
  if (animations.some((animation) => animation.currentTime === null)) {
    fail("DOM_ANIMATION_NOT_READY", "DOM animation 初始化后仍没有 currentTime");
  }
  await readinessBarrier();
  const renderState = controller.getRenderState();
  const inferredStatic = lifecycle === undefined && animations.length === 0 &&
    mediaElements.length === 0 && smilAnimations.length === 0 && renderState.driverCount === 0;
  if (metadata.static === true && !inferredStatic) {
    fail(
      "STATIC_REACT_TIMELINE_VIOLATION",
      metadata.name + " 声明 static: true，但注册了 lifecycle、animation、media、SMIL 或 render driver",
      {
        hasLifecycle: lifecycle !== undefined,
        animationCount: animations.length,
        mediaCount: mediaElements.length,
        smilAnimationCount: smilAnimations.length,
        renderDriverCount: renderState.driverCount,
      },
    );
  }
  return {
    kind: metadata.kind,
    name: metadata.name,
    animationCount: animations.length,
    mediaCount: mediaElements.length,
    smilAnimationCount: smilAnimations.length,
    renderDriverCount: renderState.driverCount,
    static: metadata.static ?? inferredStatic,
  };
}

async function setTime(milliseconds) {
  if (!Number.isFinite(milliseconds) || milliseconds < 0) {
    fail("INVALID_SAMPLE_TIME", "sample time 必须是有限非负毫秒数");
  }
  for (let i = 0; i < animations.length; i++) {
    animations[i].currentTime = milliseconds;
  }
  if (mediaElements.length > 0) {
    await Promise.all(mediaElements.map((media) => setMediaTime(media, milliseconds)));
  }
  for (let i = 0; i < smilRoots.length; i++) {
    smilRoots[i].setCurrentTime(milliseconds / 1000);
  }
  controller.renderFrame(milliseconds);
  throwUncaughtRootError();
  return { videoSurfaces: controller.getRenderState().videoSurfaces };
}

function timelineSnapshot() {
  return {
    animations: animations.map((animation) => ({
      currentTime: animation.currentTime === null ? null : Number(animation.currentTime),
      playState: animation.playState,
      playbackRate: animation.playbackRate,
    })),
    media: mediaElements.map((media) => ({
      currentTime: media.currentTime,
      paused: media.paused,
      playbackRate: media.playbackRate,
    })),
    smil: smilRoots.map((svg) => ({
      currentTime: svg.getCurrentTime(),
      paused: svg.animationsPaused(),
    })),
    videoSurfaces: controller.getRenderState().videoSurfaces,
  };
}

async function setSubject(dataUrl) {
  const images = Array.from(rootNode.querySelectorAll("img[data-fourier-subject]"));
  if (images.length === 0 || images.some((image) => !(image instanceof HTMLImageElement))) {
    fail("MOTION_SUBJECT_MISSING", "动态 modifier subject image 不存在");
  }
  for (const image of images) image.src = dataUrl;
  await Promise.all(images.map((image) => image.decode()));
}

const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const CRC_TBL = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.byteLength);
  out[4] = type.charCodeAt(0); out[5] = type.charCodeAt(1); out[6] = type.charCodeAt(2); out[7] = type.charCodeAt(3);
  out.set(data, 8);
  let c = 0xffffffff;
  for (let i = 4; i < 8 + data.byteLength; i++) c = CRC_TBL[(c ^ out[i]) & 0xff] ^ (c >>> 8);
  view.setUint32(8 + data.byteLength, (c ^ 0xffffffff) >>> 0);
  return out;
}
const PNG_IEND = pngChunk("IEND", new Uint8Array(0));

function rgbaToStoredPngBlob(rgba, width, height) {
  const rowBytes = width * 4;
  const rawLen = (rowBytes + 1) * height;
  const blockCount = Math.ceil(rawLen / 65535);
  const zlib = new Uint8Array(2 + rawLen + blockCount * 5 + 4);
  zlib[0] = 0x78; zlib[1] = 0x01;
  let pos = 2;
  let remaining = rawLen;
  let y = 0;
  let rowOffset = 0;
  let a = 1, b = 0;
  while (remaining > 0) {
    const chunkLen = Math.min(65535, remaining);
    remaining -= chunkLen;
    zlib[pos++] = remaining === 0 ? 1 : 0;
    zlib[pos++] = chunkLen & 0xff; zlib[pos++] = (chunkLen >>> 8) & 0xff;
    zlib[pos++] = (~chunkLen) & 0xff; zlib[pos++] = ((~chunkLen) >>> 8) & 0xff;
    let left = chunkLen;
    while (left > 0) {
      if (rowOffset === 0) {
        zlib[pos++] = 0;
        b = (b + a) % 65521;
        rowOffset = 1;
        left--;
      } else {
        const take = Math.min(left, (rowBytes + 1) - rowOffset);
        const srcStart = y * rowBytes + (rowOffset - 1);
        for (let k = 0; k < take; k++) {
          const v = rgba[srcStart + k];
          zlib[pos++] = v;
          a = (a + v) % 65521;
          b = (b + a) % 65521;
        }
        rowOffset += take;
        left -= take;
        if (rowOffset === rowBytes + 1) {
          rowOffset = 0;
          y++;
        }
      }
    }
  }
  const adler = ((b << 16) | a) >>> 0;
  zlib[pos++] = (adler >>> 24) & 0xff; zlib[pos++] = (adler >>> 16) & 0xff;
  zlib[pos++] = (adler >>> 8) & 0xff; zlib[pos++] = adler & 0xff;
  const ihdrData = new Uint8Array(13);
  const iv = new DataView(ihdrData.buffer);
  iv.setUint32(0, width); iv.setUint32(4, height); ihdrData[8] = 8; ihdrData[9] = 6;
  const ihdr = pngChunk("IHDR", ihdrData);
  const idat = pngChunk("IDAT", zlib);
  return new Blob([PNG_SIG, ihdr, idat, PNG_IEND], { type: "image/png" });
}

async function setSubjectRaw(rgba, width, height) {
  const blob = rgbaToStoredPngBlob(rgba, width, height);
  const url = URL.createObjectURL(blob);
  const prev = activeSubjectBlobUrl;
  activeSubjectBlobUrl = url;
  try {
    await setSubject(url);
  } finally {
    if (prev !== undefined) URL.revokeObjectURL(prev);
  }
}

function setMotionActive(active) {
  const motionLayer = rootNode.querySelector("[data-fourier-motion-layer]");
  const originalLayer = rootNode.querySelector("[data-fourier-original-layer]");
  if (!(motionLayer instanceof HTMLElement) || !(originalLayer instanceof HTMLElement)) {
    if (!active) fail("MOTION_PREVIEW_LAYER_MISSING", "直接 DOM preview 缺少原 subject layer");
    return;
  }
  motionLayer.style.display = active ? "block" : "none";
  originalLayer.style.display = active ? "none" : "block";
}

function snapshot() {
  return timelineSnapshot();
}

function drawFast(milliseconds) {
  for (const animation of animations) animation.currentTime = milliseconds;
  for (const svg of smilRoots) svg.setCurrentTime(milliseconds / 1000);
  controller.renderFrame(milliseconds);
  throwUncaughtRootError();
}

async function setTimeFast(milliseconds) {
  if (mediaElements.length > 0) {
    await Promise.all(mediaElements.map((media) => setMediaTime(media, milliseconds)));
  }
  drawFast(milliseconds);
  return timelineSnapshot();
}

function stopFast() {
  clearTimeout(fastFrame);
  for (const media of mediaElements) media.pause();
  finishFast?.();
  finishFast = undefined;
}

async function startFast(config) {
  stopFast();
  for (const media of mediaElements) {
    media.muted = true;
    media.playbackRate = config.playbackRate;
    await media.play();
  }
  const start = performance.now();
  const startedAt = performance.timeOrigin + start;
  fastDone = new Promise((resolve, reject) => {
    finishFast = resolve;
    function tick() {
      try {
        const milliseconds = Math.min(config.durationMilliseconds, Math.max(0, performance.now() - start) * config.playbackRate);
        fastMilliseconds = (config.startMilliseconds ?? 0) + milliseconds;
        drawFast(fastMilliseconds);
        // The wall clock advances independently of compositor frame delivery.
        if (milliseconds < config.durationMilliseconds) fastFrame = setTimeout(tick, 1000 / 120);
        else stopFast();
      } catch (error) {
        reject(error);
        stopFast();
      }
    }
    fastFrame = setTimeout(tick, 0);
  });
  // The host installs waitFast immediately after startFast returns.
  fastDone.catch(() => {});
  return { startedAt };
}

function dispose() {
  stopFast();
  try {
    for (const canvas of rootNode.querySelectorAll("canvas")) {
      try {
        const gl = canvas.getContext("webgl2") ?? canvas.getContext("webgl");
        gl?.getExtension?.("WEBGL_lose_context")?.loseContext?.();
      } catch {
        // ignore WebGL context release errors
      }
      canvas.width = 0;
      canvas.height = 0;
    }
  } catch {
    // ignore canvas cleanup errors
  }
  for (const media of mediaElements) {
    try {
      media.pause();
      media.removeAttribute("src");
      media.load();
    } catch {
      // ignore media cleanup errors
    }
  }
  try {
    root.unmount();
  } catch {
    // ignore unmount errors
  }
  if (activeSubjectBlobUrl !== undefined) {
    URL.revokeObjectURL(activeSubjectBlobUrl);
    activeSubjectBlobUrl = undefined;
  }
  animations = [];
  mediaElements = [];
  smilAnimations = [];
  smilRoots = [];
  if (typeof globalThis.__fourierRawCaptureClose === "function") {
    try {
      globalThis.__fourierRawCaptureClose();
    } catch {
      // ignore raw bridge cleanup errors
    }
  }
}

globalThis.__fourierDomTimeline = Object.freeze({
  setTimeFast,
  startFast,
  waitFast: () => fastDone,
  stopFast,
  fastStatus: () => ({ milliseconds: fastMilliseconds, now: performance.now(), visibility: document.visibilityState }),
  initialize,
  setTime,
  setSubject,
  setSubjectRaw,
  setMotionActive,
  snapshot,
  dispose,
});
`;
}
