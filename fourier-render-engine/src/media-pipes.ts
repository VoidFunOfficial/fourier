import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fail } from "./errors.ts";
import type { FrameBufferBudget } from "./frame-buffer.ts";

type FrameSource = {
  frames: number;
  workingBytes: number;
  sample: (frame: number, signal: AbortSignal) => Promise<Uint8Array>;
};
type StreamFrameSource = FrameSource & {
  prefetch?: number;
};
type SingleFrameSource = {
  workingBytes: number;
  sample: (frame: number, signal: AbortSignal) => Promise<Uint8Array>;
};
export type MediaSource = (
  signal: AbortSignal,
) => Promise<ReadableStream<Uint8Array>>;

function waitDrain(
  response: ServerResponse,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted || response.destroyed || response.writableEnded) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const finish = () => {
      response.off("drain", finish);
      response.off("close", finish);
      response.off("error", finish);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    response.once("drain", finish);
    response.once("close", finish);
    response.once("error", finish);
    signal.addEventListener("abort", finish, { once: true });
  });
}

function endResponse(
  response: ServerResponse,
  signal: AbortSignal,
  payload?: Uint8Array,
): Promise<void> {
  if (signal.aborted || response.destroyed || response.writableEnded) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      response.off("close", onClose);
      response.off("error", onError);
      signal.removeEventListener("abort", onClose);
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (signal.aborted) resolve();
      else reject(error);
    };
    response.once("close", onClose);
    response.once("error", onError);
    signal.addEventListener("abort", onClose, { once: true });
    const done = (error?: Error | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error && !signal.aborted) reject(error);
      else resolve();
    };
    if (payload !== undefined) response.end(payload, done);
    else response.end(done);
  });
}

/** Local, pull-driven pipes. image2 asks for a frame before it is sampled, so
 * dozens of unopened FFmpeg inputs cannot hold leases and deadlock the budget.
 * Only random capability URLs on loopback are served; nothing is written. */
export class MediaPipes {
  readonly budget: FrameBufferBudget;
  readonly #token = randomUUID();
  readonly #frames = new Map<string, FrameSource>();
  readonly #streams = new Map<string, StreamFrameSource>();
  readonly #rawStreams = new Map<string, StreamFrameSource>();
  readonly #singles = new Map<string, SingleFrameSource>();
  readonly #media = new Map<string, MediaSource>();
  readonly #active = new Set<Promise<void>>();
  readonly #controller = new AbortController();
  #server: Server | undefined;
  #base = "";
  #error: unknown;
  #next = 0;

  constructor(budget: FrameBufferBudget) {
    this.budget = budget;
  }

  get serverTimeouts():
    | {
        timeout: number;
        requestTimeout: number;
        headersTimeout: number;
        keepAliveTimeout: number;
      }
    | undefined {
    if (!this.#server) return undefined;
    return {
      timeout: this.#server.timeout,
      requestTimeout: this.#server.requestTimeout,
      headersTimeout: this.#server.headersTimeout,
      keepAliveTimeout: this.#server.keepAliveTimeout,
    };
  }

  async start(): Promise<void> {
    if (this.#server) return;
    const server = createServer((request, response) => {
      const controller = new AbortController();
      const abort = () => controller.abort();
      this.#controller.signal.addEventListener("abort", abort, { once: true });
      request.once("close", abort);
      response.once("close", abort);
      const pending = this.#serve(
        request.url ?? "",
        response,
        controller.signal,
      )
        .catch((error: unknown) => {
          if (!controller.signal.aborted && !this.#controller.signal.aborted)
            this.#error ??= error;
          response.destroy(error instanceof Error ? error : undefined);
        })
        .finally(() => {
          this.#controller.signal.removeEventListener("abort", abort);
          request.off("close", abort);
          response.off("close", abort);
          this.#active.delete(pending);
        });
      this.#active.add(pending);
    });
    // Long renders stream frames over a single persistent HTTP response for
    // tens of minutes; disable Node/Bun's default 5-minute requestTimeout.
    server.timeout = 0;
    server.requestTimeout = 0;
    server.headersTimeout = 0;
    server.keepAliveTimeout = 0;
    this.#server = server;
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address() as AddressInfo;
    this.#base = `http://127.0.0.1:${address.port}/${this.#token}`;
  }

  frames(source: FrameSource): string {
    if (!this.#base) fail("INTERNAL_ERROR", "帧管道尚未启动");
    const key = String(this.#next++);
    this.#frames.set(key, source);
    return `${this.#base}/frames/${key}/%08d.png`;
  }

  stream(source: StreamFrameSource): string {
    if (!this.#base) fail("INTERNAL_ERROR", "帧管道尚未启动");
    const key = String(this.#next++);
    this.#streams.set(key, source);
    return `${this.#base}/stream/${key}.png`;
  }

  rawStream(source: StreamFrameSource): string {
    if (!this.#base) fail("INTERNAL_ERROR", "帧管道尚未启动");
    const key = String(this.#next++);
    this.#rawStreams.set(key, source);
    return `${this.#base}/raw-stream/${key}.rgba`;
  }

  singleFrame(source: SingleFrameSource): string {
    if (!this.#base) fail("INTERNAL_ERROR", "帧管道尚未启动");
    const key = String(this.#next++);
    this.#singles.set(key, source);
    return `${this.#base}/single/${key}.png`;
  }

  media(source: MediaSource): string {
    if (!this.#base) fail("INTERNAL_ERROR", "媒体管道尚未启动");
    const key = String(this.#next++);
    this.#media.set(key, source);
    return `${this.#base}/media/${key}.mp4`;
  }

  throwIfFailed(): void {
    if (this.#error !== undefined) throw this.#error;
  }

  async #serveSingle(
    source: SingleFrameSource,
    response: ServerResponse,
    signal: AbortSignal,
  ): Promise<void> {
    const release = await this.budget.acquire(source.workingBytes, signal);
    try {
      const png = await source.sample(0, signal);
      if (
        Number.isFinite(this.budget.limit) &&
        png.byteLength > source.workingBytes
      ) {
        fail("FRAME_BUFFER_LIMIT", "帧数据超过预留缓冲");
      }
      if (signal.aborted) return;
      response.writeHead(200, {
        "Content-Type": "image/png",
        "Content-Length": png.byteLength,
        "Cache-Control": "no-store",
      });
      await endResponse(response, signal, png);
    } finally {
      release();
    }
  }

  async #serveStream(
    source: StreamFrameSource,
    response: ServerResponse,
    signal: AbortSignal,
  ): Promise<void> {
    type Entry = {
      promise: Promise<Uint8Array>;
      release: () => void;
      abort: AbortController;
      done: boolean;
    };
    const maxWindow = Math.max(
      1,
      Math.min(source.prefetch ?? 4, 6, source.frames),
    );
    const inflight = new Map<number, Entry>();
    let nextToWrite = 0;

    const dropEntry = (frame: number) => {
      const entry = inflight.get(frame);
      if (!entry) return;
      inflight.delete(frame);
      entry.abort.abort();
      if (entry.done) entry.release();
    };

    const removePressure = this.budget.onPressure(() => {
      const lookahead = [...inflight.keys()]
        .filter((frame) => frame > nextToWrite)
        .sort((left, right) => right - left);
      const target = lookahead[0];
      if (target !== undefined) dropEntry(target);
    });

    const launchLookahead = (frame: number, release: () => void) => {
      const controller = new AbortController();
      const onParentAbort = () => controller.abort();
      signal.addEventListener("abort", onParentAbort, { once: true });
      let released = false;
      const releaseOnce = () => {
        if (released) return;
        released = true;
        release();
      };
      const entry: Entry = {
        release: releaseOnce,
        abort: controller,
        done: false,
        promise: source.sample(frame, controller.signal).finally(() => {
          entry.done = true;
          signal.removeEventListener("abort", onParentAbort);
          if (!inflight.has(frame)) releaseOnce();
        }),
      };
      // Prevent unhandled rejections if a lookahead entry is evicted under pressure.
      void entry.promise.catch(() => {});
      inflight.set(frame, entry);
    };

    try {
      response.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Cache-Control": "no-store",
      });
      while (nextToWrite < source.frames && !signal.aborted) {
        let demand = inflight.get(nextToWrite);
        if (!demand) {
          const release = await this.budget.acquire(
            source.workingBytes,
            signal,
          );
          if (signal.aborted) {
            release();
            break;
          }
          launchLookahead(nextToWrite, release);
          demand = inflight.get(nextToWrite)!;
        }
        // Gradual slow-start: keep window = 1 until frame 0 drains so FFmpeg's
        // avformat_open_input across future scenes does not prefetch them.
        const window =
          nextToWrite === 0
            ? 1
            : nextToWrite === 1
              ? Math.min(2, maxWindow)
              : nextToWrite < 4
                ? Math.min(4, maxWindow)
                : maxWindow;
        if (!response.writableNeedDrain) {
          const horizon = Math.min(source.frames, nextToWrite + window);
          for (let frame = nextToWrite + 1; frame < horizon; frame++) {
            if (inflight.has(frame)) continue;
            const release = this.budget.tryAcquire(source.workingBytes);
            if (!release) break;
            launchLookahead(frame, release);
          }
        }

        let png: Uint8Array;
        try {
          png = await demand.promise;
        } catch (error) {
          if (signal.aborted || demand.abort.signal.aborted) {
            dropEntry(nextToWrite);
            continue;
          }
          throw error;
        }
        if (
          Number.isFinite(this.budget.limit) &&
          png.byteLength > source.workingBytes
        ) {
          fail("FRAME_BUFFER_LIMIT", "帧数据超过预留缓冲");
        }
        if (signal.aborted) break;
        const ok = response.write(png);
        dropEntry(nextToWrite);
        nextToWrite++;
        if (!ok && !signal.aborted) {
          for (const frame of [...inflight.keys()]) dropEntry(frame);
          await waitDrain(response, signal);
        }
      }
      await endResponse(response, signal);
    } finally {
      removePressure();
      for (const frame of [...inflight.keys()]) dropEntry(frame);
    }
  }

  async #serve(
    path: string,
    response: ServerResponse,
    signal: AbortSignal,
  ): Promise<void> {
    if (!path.startsWith(`/${this.#token}/`)) {
      response.writeHead(404).end();
      return;
    }
    const singleMatch = /\/single\/(\d+)\.png$/.exec(path);
    if (singleMatch) {
      const source = this.#singles.get(singleMatch[1]!);
      if (!source) {
        response.writeHead(404).end();
        return;
      }
      await this.#serveSingle(source, response, signal);
      return;
    }
    const streamMatch = /\/stream\/(\d+)\.png$/.exec(path);
    if (streamMatch) {
      const source = this.#streams.get(streamMatch[1]!);
      if (!source) {
        response.writeHead(404).end();
        return;
      }
      await this.#serveStream(source, response, signal);
      return;
    }
    const rawStreamMatch = /\/raw-stream\/(\d+)\.rgba$/.exec(path);
    if (rawStreamMatch) {
      const source = this.#rawStreams.get(rawStreamMatch[1]!);
      if (!source) {
        response.writeHead(404).end();
        return;
      }
      await this.#serveStream(source, response, signal);
      return;
    }
    const frameMatch = /\/frames\/(\d+)\/(\d{8,})\.png$/.exec(path);
    if (frameMatch) {
      const source = this.#frames.get(frameMatch[1]!);
      const frame = Number(frameMatch[2]);
      if (
        !source ||
        frame < 0 ||
        frame >= source.frames ||
        !Number.isSafeInteger(frame)
      ) {
        response.writeHead(404).end();
        return;
      }
      const release = await this.budget.acquire(source.workingBytes, signal);
      try {
        const png = await source.sample(frame, signal);
        if (
          Number.isFinite(this.budget.limit) &&
          png.byteLength > source.workingBytes
        ) {
          fail("FRAME_BUFFER_LIMIT", "帧数据超过预留缓冲");
        }
        if (signal.aborted) return;
        response.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Length": png.byteLength,
          "Cache-Control": "no-store",
        });
        await endResponse(response, signal, png);
      } finally {
        release();
      }
      return;
    }
    const mediaMatch = /\/media\/(\d+)\.mp4$/.exec(path);
    const source = mediaMatch ? this.#media.get(mediaMatch[1]!) : undefined;
    if (!source) {
      response.writeHead(404).end();
      return;
    }
    const stream = await source(signal);
    const reader = stream.getReader();
    const cancel = () => {
      void reader.cancel().catch(() => {});
    };
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    try {
      response.writeHead(200, {
        "Content-Type": "video/mp4",
        "Cache-Control": "no-store",
      });
      while (!signal.aborted) {
        const next = await reader.read();
        if (next.done) break;
        if (!response.write(next.value)) {
          await waitDrain(response, signal);
        }
      }
      await endResponse(response, signal);
    } finally {
      signal.removeEventListener("abort", cancel);
      await reader.cancel().catch(() => {});
    }
  }

  async close(): Promise<void> {
    this.#controller.abort();
    this.#server?.closeAllConnections();
    await Promise.allSettled([...this.#active]);
    const server = this.#server;
    if (server?.listening)
      await new Promise<void>((resolve) => server.close(() => resolve()));
    this.#server = undefined;
    this.#frames.clear();
    this.#streams.clear();
    this.#rawStreams.clear();
    this.#singles.clear();
    this.#media.clear();
  }
}
