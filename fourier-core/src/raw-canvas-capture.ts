export function rawCanvasDocument(width: number, height: number): string {
  return `<!doctype html><html><head></head><body><canvas layoutsubtree width="${width}" height="${height}" style="display:block;width:${width}px;height:${height}px;margin:0;padding:0;background:transparent"><div id="fourier-root"></div></canvas></body></html>`;
}

/**
 * Installed inside the page when raw WebSocket RGBA transport is active.
 * Connects to Bun's loopback RawFrameBridge and streams raw RGBA pixels
 * directly without PNG encoding or Base64/CDP roundtrips.
 */
export function installRawCanvasCapture(wsUrl: string): Promise<boolean> {
  const root = document.getElementById("fourier-root");
  if (!root || !(root.parentElement instanceof HTMLCanvasElement)) {
    return Promise.resolve(false);
  }
  const layoutCanvas = root.parentElement as HTMLCanvasElement & {
    requestPaint?: () => void;
  };
  const ctx = layoutCanvas.getContext("2d", {
    willReadFrequently: true,
  }) as
    | (CanvasRenderingContext2D & {
        drawElementImage?: (element: Element, x: number, y: number) => void;
      })
    | null;
  if (
    typeof layoutCanvas.requestPaint !== "function" ||
    typeof ctx?.drawElementImage !== "function"
  ) {
    return Promise.resolve(false);
  }
  const timeline = (globalThis as Record<string, unknown>)
    .__fourierDomTimeline as
    | {
        setTime(ms: number): Promise<{ videoSurfaces: readonly unknown[] }>;
        setSubjectRaw(
          rgba: Uint8Array,
          width: number,
          height: number,
        ): Promise<void>;
      }
    | undefined;
  if (!timeline) return Promise.resolve(false);

  const width = layoutCanvas.width;
  const height = layoutCanvas.height;
  const pixelBytes = width * height * 4;
  const encoder = new TextEncoder();

  // Detect pure single-canvas (e.g., Three.js / WebGL shader) components so we
  // can skip requestPaint() + drawElementImage() and read the canvas directly.
  const findDirectCanvas = (): HTMLCanvasElement | null => {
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
    if (target.width !== width || target.height !== height) return null;
    const rect = target.getBoundingClientRect();
    if (
      Math.abs(rect.left) > 0.5 ||
      Math.abs(rect.top) > 0.5 ||
      Math.abs(rect.width - width) > 0.5 ||
      Math.abs(rect.height - height) > 0.5
    ) {
      return null;
    }
    let cur: Element | null = target.parentElement;
    while (cur && cur !== root) {
      if (cur.tagName !== "DIV" || cur.childElementCount !== 1) return null;
      const style = getComputedStyle(cur);
      if (
        style.backgroundColor !== "rgba(0, 0, 0, 0)" ||
        style.backgroundImage !== "none" ||
        style.borderTopWidth !== "0px" ||
        style.borderRightWidth !== "0px" ||
        style.borderBottomWidth !== "0px" ||
        style.borderLeftWidth !== "0px" ||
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
    const rootStyle = getComputedStyle(root);
    if (
      rootStyle.backgroundColor !== "rgba(0, 0, 0, 0)" ||
      rootStyle.backgroundImage !== "none" ||
      rootStyle.filter !== "none"
    ) {
      return null;
    }
    // Check no stray text nodes inside root
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      if ((walker.currentNode.textContent ?? "").trim().length > 0) return null;
    }
    return target;
  };

  let directCanvasChecked = false;
  let directCanvas: HTMLCanvasElement | null = null;
  let reusePacket: Uint8Array | undefined;

  const sendPacket = (
    ws: WebSocket,
    id: number,
    flags: number,
    metadata: Record<string, unknown>,
    payload?: Uint8Array,
  ) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    const metaBytes =
      Object.keys(metadata).length > 0
        ? encoder.encode(JSON.stringify(metadata))
        : new Uint8Array(0);
    const payloadLen = payload?.byteLength ?? 0;
    const totalLen = 12 + metaBytes.byteLength + payloadLen;
    if (!reusePacket || reusePacket.byteLength !== totalLen) {
      reusePacket = new Uint8Array(totalLen);
    }
    const view = new DataView(reusePacket.buffer);
    view.setUint32(0, id, true);
    view.setUint32(4, flags, true);
    view.setUint32(8, metaBytes.byteLength, true);
    if (metaBytes.byteLength > 0) reusePacket.set(metaBytes, 12);
    if (payload && payloadLen > 0) {
      reusePacket.set(payload, 12 + metaBytes.byteLength);
    }
    ws.send(reusePacket);
  };

  return new Promise<boolean>((resolveInit) => {
    let settled = false;
    const ws = new WebSocket(wsUrl);
    ws.binaryType = "arraybuffer";

    const releaseBuffers = () => {
      reusePacket = undefined;
      directCanvas = null;
    };

    (globalThis as Record<string, unknown>).__fourierRawCaptureClose = () => {
      releaseBuffers();
      try {
        ws.close();
      } catch {
        /* closed */
      }
    };

    const failInit = () => {
      releaseBuffers();
      if (!settled) {
        settled = true;
        resolveInit(false);
      }
    };

    ws.addEventListener("open", () => {
      if (!settled) {
        settled = true;
        resolveInit(true);
      }
    });
    ws.addEventListener("error", failInit);
    ws.addEventListener("close", failInit);

    let queue = Promise.resolve();
    const handle = async (data: string | ArrayBuffer) => {
      if (data instanceof ArrayBuffer) {
        const view = new DataView(data);
        const type = view.getUint32(0, true);
        const id = view.getUint32(4, true);
        if (type === 1) {
          const subjW = view.getUint32(8, true);
          const subjH = view.getUint32(12, true);
          const rgba = new Uint8Array(data, 16);
          try {
            await timeline.setSubjectRaw(rgba, subjW, subjH);
            sendPacket(ws, id, 0, {});
          } catch (error) {
            const err = error as { code?: string; message?: string };
            sendPacket(ws, id, 1, {
              code: err?.code ?? "DOM_RUNTIME_FAILED",
              message: err?.message ?? String(error),
            });
          }
        }
        return;
      }

      const cmd = JSON.parse(data) as {
        type: string;
        id: number;
        ms?: number;
      };
      if (cmd.type !== "capture") return;
      const id = cmd.id;
      const ms = cmd.ms ?? 0;
      try {
        const state = await timeline.setTime(ms);
        if (!directCanvasChecked) {
          directCanvasChecked = true;
          directCanvas = findDirectCanvas();
        }
        ctx.clearRect(0, 0, width, height);
        if (directCanvas !== null) {
          ctx.drawImage(directCanvas, 0, 0);
        } else {
          await new Promise<void>((resolvePaint) => {
            layoutCanvas.addEventListener("paint", () => resolvePaint(), {
              once: true,
            });
            layoutCanvas.requestPaint!();
          });
          ctx.drawElementImage!(root, 0, 0);
        }
        const img = ctx.getImageData(0, 0, width, height);
        const rgba = new Uint8Array(
          img.data.buffer,
          img.data.byteOffset,
          pixelBytes,
        );
        const meta =
          state.videoSurfaces && state.videoSurfaces.length > 0
            ? { videoSurfaces: state.videoSurfaces }
            : {};
        sendPacket(ws, id, 0, meta, rgba);
      } catch (error) {
        const err = error as { code?: string; message?: string };
        sendPacket(ws, id, 1, {
          code: err?.code ?? "DOM_RUNTIME_FAILED",
          message: err?.message ?? String(error),
        });
      }
    };

    ws.addEventListener("message", (event) => {
      const payload = event.data as string | ArrayBuffer;
      queue = queue.then(
        () => handle(payload),
        () => handle(payload),
      );
    });
  });
}
