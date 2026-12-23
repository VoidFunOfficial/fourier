import { randomUUID } from "node:crypto";
import type { Server, ServerWebSocket } from "bun";
import { CoreError, fail } from "./errors.ts";
import type { TimelineVideoSurface } from "./visual-timeline-runtime.ts";

export interface RawCaptureResponse {
  readonly rgba: Uint8Array;
  readonly videoSurfaces: readonly TimelineVideoSurface[];
}

export interface BridgeStreamPacket {
  readonly id: number;
  readonly flags: number;
  readonly metadata: Record<string, unknown>;
  readonly payload: Uint8Array;
}

interface SocketData {
  readonly pageId: string;
}

interface PendingRequest {
  readonly resolve: (packet: BridgeStreamPacket) => void;
  readonly reject: (error: unknown) => void;
  readonly cleanup: () => void;
}

const FLAG_ERROR = 1;
const FLAG_STREAM_CHUNK = 2;
const FLAG_STREAM_DONE = 3;

export const RAW_BRIDGE_FLAG_ERROR = FLAG_ERROR;
export const RAW_BRIDGE_FLAG_STREAM_CHUNK = FLAG_STREAM_CHUNK;
export const RAW_BRIDGE_FLAG_STREAM_DONE = FLAG_STREAM_DONE;

function toUint8Array(
  data: string | Buffer | ArrayBuffer | Uint8Array,
): Uint8Array {
  if (typeof data === "string") return new TextEncoder().encode(data);
  if (data instanceof Uint8Array) return data;
  return new Uint8Array(data);
}

export class RawFrameBridge {
  readonly #token = randomUUID();
  readonly #sockets = new Map<string, ServerWebSocket<SocketData>>();
  readonly #readyWaiters = new Map<
    string,
    Array<{ resolve: () => void; reject: (error: unknown) => void }>
  >();
  readonly #pending = new Map<number, PendingRequest>();
  readonly #pageRequests = new Map<string, Set<number>>();
  readonly #streamHandlers = new Map<
    string,
    (packet: BridgeStreamPacket) => void
  >();
  #server: Server<SocketData> | undefined;
  #port = 0;
  #nextId = 1;
  #closed = false;

  get port(): number {
    return this.#port;
  }

  get token(): string {
    return this.#token;
  }

  get httpPrefix(): string {
    return this.#port > 0
      ? `http://127.0.0.1:${this.#port}/${this.#token}/`
      : "";
  }

  get wsPrefix(): string {
    return this.#port > 0 ? `ws://127.0.0.1:${this.#port}/${this.#token}/` : "";
  }

  urlForPage(pageId: string): string {
    if (!this.#server) fail("INTERNAL_ERROR", "RawFrameBridge 尚未启动");
    return `ws://127.0.0.1:${this.#port}/${this.#token}/${encodeURIComponent(pageId)}`;
  }

  start(): void {
    if (this.#server || this.#closed) return;
    const bridge = this;
    this.#server = Bun.serve<SocketData>({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, server) {
        const url = new URL(req.url);
        const prefix = `/${bridge.#token}/`;
        if (!url.pathname.startsWith(prefix)) {
          return new Response("Not found", { status: 404 });
        }
        const pageId = decodeURIComponent(url.pathname.slice(prefix.length));
        if (!pageId) return new Response("Missing pageId", { status: 400 });
        if (server.upgrade(req, { data: { pageId } })) return undefined;
        return new Response("Upgrade failed", { status: 400 });
      },
      websocket: {
        maxPayloadLength: 256 * 1024 * 1024,
        open(ws) {
          const { pageId } = ws.data;
          bridge.#sockets.set(pageId, ws);
          const waiters = bridge.#readyWaiters.get(pageId);
          if (waiters) {
            bridge.#readyWaiters.delete(pageId);
            for (const waiter of waiters) waiter.resolve();
          }
        },
        message(ws, message) {
          bridge.#handleMessage(ws.data.pageId, toUint8Array(message));
        },
        close(ws) {
          bridge.#handleDisconnect(ws.data.pageId, ws);
        },
      },
    });
    this.#port = this.#server.port ?? 0;
  }

  #handleMessage(pageId: string, bytes: Uint8Array): void {
    if (bytes.byteLength < 12) return;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const id = view.getUint32(0, true);
    const flags = view.getUint32(4, true);
    const metaLen = view.getUint32(8, true);
    if (12 + metaLen > bytes.byteLength) return;
    const isStream = flags === FLAG_STREAM_CHUNK || flags === FLAG_STREAM_DONE;
    const handler = isStream ? this.#streamHandlers.get(pageId) : undefined;
    const pending = this.#pending.get(id);
    if (isStream) {
      if (!handler && !(flags === FLAG_STREAM_DONE && pending)) return;
    } else if (!pending) {
      return;
    }

    let metadata: Record<string, unknown> = {};
    if (metaLen > 0) {
      const jsonText = new TextDecoder().decode(
        bytes.subarray(12, 12 + metaLen),
      );
      metadata = JSON.parse(jsonText) as Record<string, unknown>;
    }
    const payload = new Uint8Array(
      bytes.buffer,
      bytes.byteOffset + 12 + metaLen,
      bytes.byteLength - (12 + metaLen),
    );
    // Copy out of shared WebSocket receive buffer if needed so later messages
    // cannot overwrite the view.
    const ownedPayload = new Uint8Array(payload);
    const packet: BridgeStreamPacket = {
      id,
      flags,
      metadata,
      payload: ownedPayload,
    };

    if (isStream) {
      if (handler) handler(packet);
      if (flags === FLAG_STREAM_DONE && pending) {
        this.#pending.delete(id);
        this.#pageRequests.get(pageId)?.delete(id);
        pending.cleanup();
        pending.resolve(packet);
      }
      return;
    }

    if (!pending) return;
    this.#pending.delete(id);
    this.#pageRequests.get(pageId)?.delete(id);
    pending.cleanup();
    if (flags === FLAG_ERROR) {
      const code =
        typeof metadata.code === "string"
          ? metadata.code
          : "DOM_RUNTIME_FAILED";
      const message =
        typeof metadata.message === "string"
          ? metadata.message
          : "Raw frame bridge 捕获失败";
      pending.reject(new CoreError(code, message));
      return;
    }
    pending.resolve(packet);
  }

  #handleDisconnect(pageId: string, ws: ServerWebSocket<SocketData>): void {
    if (this.#sockets.get(pageId) === ws) {
      this.#sockets.delete(pageId);
    }
    const waiters = this.#readyWaiters.get(pageId);
    if (waiters) {
      this.#readyWaiters.delete(pageId);
      const error = new CoreError(
        "DOM_RUNTIME_FAILED",
        "Raw frame bridge WebSocket 已断开",
      );
      for (const waiter of waiters) waiter.reject(error);
    }
    const ids = this.#pageRequests.get(pageId);
    if (ids) {
      this.#pageRequests.delete(pageId);
      const error = new CoreError(
        "DOM_RUNTIME_FAILED",
        "Raw frame bridge 连接在采样期间断开",
      );
      for (const id of ids) {
        const pending = this.#pending.get(id);
        if (pending) {
          this.#pending.delete(id);
          pending.cleanup();
          pending.reject(error);
        }
      }
    }
  }

  async waitReady(
    pageId: string,
    signal?: AbortSignal,
    timeoutMs = 15_000,
  ): Promise<void> {
    if (this.#closed) fail("TIMELINE_INSTANCE_CLOSED", "RawFrameBridge 已关闭");
    if (this.#sockets.has(pageId)) return;
    if (signal?.aborted)
      fail("RENDER_CANCELLED", "等待 WebSocket 连接时已取消");
    await new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const list = this.#readyWaiters.get(pageId);
        if (list) {
          const idx = list.indexOf(entry);
          if (idx !== -1) list.splice(idx, 1);
          if (list.length === 0) this.#readyWaiters.delete(pageId);
        }
      };
      const entry = {
        resolve: () => {
          cleanup();
          resolve();
        },
        reject: (error: unknown) => {
          cleanup();
          reject(error);
        },
      };
      const onAbort = () => {
        entry.reject(
          new CoreError("RENDER_CANCELLED", "等待 WebSocket 连接已取消"),
        );
      };
      timer = setTimeout(() => {
        entry.reject(
          new CoreError(
            "DOM_RUNTIME_TIMEOUT",
            `RawFrameBridge WebSocket 连接超时 (${timeoutMs}ms)`,
          ),
        );
      }, timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      let list = this.#readyWaiters.get(pageId);
      if (!list) {
        list = [];
        this.#readyWaiters.set(pageId, list);
      }
      list.push(entry);
      if (this.#sockets.has(pageId)) entry.resolve();
    });
  }

  async requestCapture(
    pageId: string,
    milliseconds: number,
    signal?: AbortSignal,
    timeoutMs = 15_000,
  ): Promise<RawCaptureResponse> {
    const packet = await this.#sendRpc(
      pageId,
      (id) => JSON.stringify({ type: "capture", id, ms: milliseconds }),
      signal,
      timeoutMs,
    );
    const surfaces = Array.isArray(packet.metadata.videoSurfaces)
      ? (packet.metadata.videoSurfaces as TimelineVideoSurface[])
      : [];
    return { rgba: packet.payload, videoSurfaces: surfaces };
  }

  async sendSubject(
    pageId: string,
    rgba: Uint8Array,
    width: number,
    height: number,
    signal?: AbortSignal,
    timeoutMs = 15_000,
  ): Promise<void> {
    await this.#sendRpc(
      pageId,
      (id) => {
        const frame = new Uint8Array(16 + rgba.byteLength);
        const view = new DataView(frame.buffer);
        view.setUint32(0, 1, true); // type = 1 (subject)
        view.setUint32(4, id, true);
        view.setUint32(8, Math.round(width), true);
        view.setUint32(12, Math.round(height), true);
        frame.set(rgba, 16);
        return frame;
      },
      signal,
      timeoutMs,
    );
  }

  setStreamHandler(
    pageId: string,
    handler: ((packet: BridgeStreamPacket) => void) | undefined,
  ): void {
    if (handler) this.#streamHandlers.set(pageId, handler);
    else this.#streamHandlers.delete(pageId);
  }

  async requestStreamEncode(
    pageId: string,
    command: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = 120_000,
  ): Promise<BridgeStreamPacket> {
    return this.#sendRpc(
      pageId,
      (id) => JSON.stringify({ ...command, id }),
      signal,
      timeoutMs,
    );
  }

  #sendRpc(
    pageId: string,
    buildPayload: (id: number) => string | Uint8Array,
    signal?: AbortSignal,
    timeoutMs = 15_000,
  ): Promise<BridgeStreamPacket> {
    if (this.#closed) fail("TIMELINE_INSTANCE_CLOSED", "RawFrameBridge 已关闭");
    if (signal?.aborted) fail("RENDER_CANCELLED", "画面采样已取消");
    const ws = this.#sockets.get(pageId);
    if (!ws) {
      fail("DOM_RUNTIME_FAILED", `RawFrameBridge 页面未连接: ${pageId}`);
    }
    const id = this.#nextId++;
    return new Promise<BridgeStreamPacket>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        if (this.#pending.delete(id)) {
          this.#pageRequests.get(pageId)?.delete(id);
          cleanup();
          reject(new CoreError("RENDER_CANCELLED", "画面采样已取消"));
        }
      };
      timer = setTimeout(() => {
        if (this.#pending.delete(id)) {
          this.#pageRequests.get(pageId)?.delete(id);
          cleanup();
          reject(
            new CoreError(
              "DOM_RUNTIME_TIMEOUT",
              `RawFrameBridge RPC 超过 ${timeoutMs}ms`,
            ),
          );
        }
      }, timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#pending.set(id, { resolve, reject, cleanup });
      let ids = this.#pageRequests.get(pageId);
      if (!ids) {
        ids = new Set();
        this.#pageRequests.set(pageId, ids);
      }
      ids.add(id);
      try {
        const payload = buildPayload(id);
        ws.send(payload);
      } catch (error) {
        this.#pending.delete(id);
        ids.delete(id);
        cleanup();
        reject(error);
      }
    });
  }

  unregisterPage(pageId: string): void {
    this.#streamHandlers.delete(pageId);
    const ws = this.#sockets.get(pageId);
    this.#sockets.delete(pageId);
    const ids = this.#pageRequests.get(pageId);
    if (ids) {
      this.#pageRequests.delete(pageId);
      const error = new CoreError(
        "TIMELINE_INSTANCE_CLOSED",
        "Raw frame bridge 页面已关闭",
      );
      for (const id of ids) {
        const pending = this.#pending.get(id);
        if (pending) {
          this.#pending.delete(id);
          pending.cleanup();
          pending.reject(error);
        }
      }
    }
    try {
      ws?.close();
    } catch {
      /* closed */
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const error = new CoreError(
      "TIMELINE_INSTANCE_CLOSED",
      "RawFrameBridge 已关闭",
    );
    for (const waiters of this.#readyWaiters.values()) {
      for (const waiter of waiters) waiter.reject(error);
    }
    this.#readyWaiters.clear();
    for (const pending of this.#pending.values()) {
      pending.cleanup();
      pending.reject(error);
    }
    this.#pending.clear();
    this.#pageRequests.clear();
    this.#streamHandlers.clear();
    for (const ws of this.#sockets.values()) {
      try {
        ws.close();
      } catch {
        /* closed */
      }
    }
    this.#sockets.clear();
    try {
      this.#server?.stop(true);
    } catch {
      /* stopped */
    }
    this.#server = undefined;
  }
}
