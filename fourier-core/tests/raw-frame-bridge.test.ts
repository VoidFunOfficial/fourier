import { afterEach, describe, expect, test } from "bun:test";
import { RawFrameBridge } from "../src/raw-frame-bridge.ts";
import { encodeRgbaPngFast } from "../src/raw-png.ts";

const bridges: RawFrameBridge[] = [];

afterEach(() => {
  for (const bridge of bridges.splice(0)) bridge.close();
});

describe("RawFrameBridge and fast PNG encoder", () => {
  test("encodeRgbaPngFast produces valid RGBA PNG header and dimensions", () => {
    const rgba = new Uint8Array(2 * 3 * 4).fill(200);
    const png = encodeRgbaPngFast(rgba, 2, 3);
    expect(png.slice(0, 8)).toEqual(
      new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    );
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
    expect(view.getUint32(16)).toBe(2);
    expect(view.getUint32(20)).toBe(3);
    expect(png[24]).toBe(8);
    expect(png[25]).toBe(6);
  });

  test("RawFrameBridge transfers binary capture and subject packets over loopback WebSocket", async () => {
    const bridge = new RawFrameBridge();
    bridges.push(bridge);
    bridge.start();
    const url = bridge.urlForPage("p1");
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    const enc = new TextEncoder();

    let receivedSubjectBytes = 0;
    ws.addEventListener("message", (event) => {
      if (event.data instanceof ArrayBuffer) {
        const view = new DataView(event.data);
        const type = view.getUint32(0, true);
        const id = view.getUint32(4, true);
        receivedSubjectBytes = event.data.byteLength - 16;
        expect(type).toBe(1);
        const ack = new Uint8Array(12);
        new DataView(ack.buffer).setUint32(0, id, true);
        ws.send(ack);
        return;
      }
      const cmd = JSON.parse(String(event.data)) as {
        type: string;
        id: number;
      };
      if (cmd.type === "capture") {
        const meta = enc.encode(JSON.stringify({ videoSurfaces: [] }));
        const pixels = new Uint8Array([10, 20, 30, 255]);
        const out = new Uint8Array(12 + meta.byteLength + pixels.byteLength);
        const view = new DataView(out.buffer);
        view.setUint32(0, cmd.id, true);
        view.setUint32(4, 0, true);
        view.setUint32(8, meta.byteLength, true);
        out.set(meta, 12);
        out.set(pixels, 12 + meta.byteLength);
        ws.send(out);
      }
    });

    await bridge.waitReady("p1");
    const capture = await bridge.requestCapture("p1", 100);
    expect(capture.rgba).toEqual(new Uint8Array([10, 20, 30, 255]));
    expect(capture.videoSurfaces).toEqual([]);

    await bridge.sendSubject("p1", new Uint8Array([1, 2, 3, 4]), 1, 1);
    expect(receivedSubjectBytes).toBe(4);

    ws.close();
  });

  test("RawFrameBridge rejects in-flight requests cleanly on unregister or close", async () => {
    const bridge = new RawFrameBridge();
    bridges.push(bridge);
    bridge.start();
    const ws = new WebSocket(bridge.urlForPage("p2"));
    await bridge.waitReady("p2");

    const pending = bridge.requestCapture("p2", 0);
    bridge.unregisterPage("p2");
    await expect(pending).rejects.toMatchObject({
      code: "TIMELINE_INSTANCE_CLOSED",
    });
    ws.close();
  });
});
