import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import {
  type Browser,
  type ConnectOverCDPTransport,
  chromium,
  type LaunchOptions,
} from "playwright";

/** Keep Playwright's Chromium pipe in its own process on Bun/macOS. Starting an
 * artifact inspector in the same process can invalidate another browser's pipe. */
export async function launchPreviewBrowser(
  options: LaunchOptions,
): Promise<Browser> {
  const program = `
    import { chromium } from ${JSON.stringify(import.meta.resolve("playwright"))};
    import { mkdtemp, readFile, rm } from 'node:fs/promises';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    const parentClosed = new Promise(resolve => process.stdin.once('end', resolve));
    process.stdin.resume();
    const dir = await mkdtemp(join(tmpdir(), 'fourier-canvas-driver-'));
    let context;
    try {
      context = await chromium.launchPersistentContext(dir, ${JSON.stringify({
        ...options,
        args: [
          ...(options.args ?? []),
          "--remote-debugging-address=127.0.0.1",
          "--remote-debugging-port=0",
        ],
      })});
      const closed = new Promise(resolve => context.once('close', resolve));
      const [port, path] = (await readFile(join(dir, 'DevToolsActivePort'), 'utf8')).trim().split('\\n');
      console.log('ws://127.0.0.1:' + port + path);
      await Promise.race([parentClosed, closed]);
    } finally {
      try { await context?.close(); }
      finally { await rm(dir, { recursive: true, force: true }); process.stdin.destroy(); }
    }
  `;
  const driver = spawn(process.execPath, ["-e", program], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = createInterface({ input: driver.stdout });
  let errorText = "";
  driver.stderr.on("data", (data) => {
    errorText = (errorText + data).slice(-2048);
  });
  const timeout = options.timeout ?? 30_000;
  let socket: WebSocket | undefined;
  const close = () => {
    driver.stdin.end();
    socket?.close();
  };
  try {
    const deadline = AbortSignal.timeout(timeout);
    const endpoint = await Promise.race([
      once(lines, "line", { signal: deadline }).then(([line]) => String(line)),
      once(driver, "exit").then(([code]) => {
        throw new Error(
          `Preview Chromium driver exited (${code}): ${errorText}`,
        );
      }),
    ]);
    const ws = (socket = new WebSocket(endpoint));
    await once(ws, "open", { signal: deadline });
    const transport: ConnectOverCDPTransport = {
      send(message) {
        ws.send(JSON.stringify(message));
      },
      close,
    };
    ws.addEventListener("message", (event) =>
      transport.onmessage?.(JSON.parse(event.data)),
    );
    ws.addEventListener("close", () => {
      driver.stdin.end();
      transport.onclose?.();
    });
    return await chromium.connectOverCDP(transport, { isLocal: true, timeout });
  } catch (error) {
    close();
    throw error;
  } finally {
    lines.close();
  }
}
