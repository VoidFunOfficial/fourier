import type { TimelineVideoSurface } from "./visual-timeline-runtime.ts";

// Chromium 151 exposes HTML-in-Canvas behind CanvasDrawElement.
interface DrawableCanvas extends HTMLCanvasElement {
  requestPaint(): void;
}

interface DrawableContext extends CanvasRenderingContext2D {
  drawElementImage(element: Element, x: number, y: number): void;
}

export function previewCanvasDocument(width: number, height: number): string {
  return `<!doctype html><html><head></head><body><canvas layoutsubtree width="${width}" height="${height}" style="display:block"><div id="fourier-root"></div></canvas></body></html>`;
}

/** Installed by the host on this page only. Seek, paint and snapshot share one browser call. */
export function installPreviewCanvasCapture(): boolean {
  const root = document.getElementById("fourier-root");
  if (!root || !(root.parentElement instanceof HTMLCanvasElement)) return false;
  const canvas = root.parentElement as DrawableCanvas;
  const context = canvas.getContext("2d") as DrawableContext | null;
  if (
    typeof canvas.requestPaint !== "function" ||
    typeof context?.drawElementImage !== "function"
  )
    return false;
  type State = { videoSurfaces: readonly TimelineVideoSurface[] };
  const scope = globalThis as typeof globalThis & {
    __fourierDomTimeline: {
      setTime(ms: number): Promise<State>;
      snapshot(): State;
    };
  };
  const timeline = scope.__fourierDomTimeline;
  const capturePreviewFrame = async (milliseconds: number) => {
    const state = await timeline.setTime(milliseconds);
    // A requested paint fires even for an unchanged frame. Waiting for it
    // prevents reading the previous seek's paint record.
    await new Promise<void>((resolve) => {
      canvas.addEventListener("paint", () => resolve(), { once: true });
      canvas.requestPaint();
    });
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.drawElementImage(root, 0, 0);
    const prefix = "data:image/png;base64,";
    const url = canvas.toDataURL("image/png");
    if (!url.startsWith(prefix)) {
      throw Object.assign(new Error("Chromium 无法读取 preview 画布像素"), {
        code: "PREVIEW_CANVAS_CAPTURE_FAILED",
      });
    }
    return {
      data: url.slice(prefix.length),
      videoSurfaces: state.videoSurfaces,
    };
  };
  scope.__fourierDomTimeline = Object.freeze({
    ...timeline,
    capturePreviewFrame,
  });
  return true;
}
