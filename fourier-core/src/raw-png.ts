import { deflateSync } from "node:zlib";

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(type: Uint8Array, data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < type.length; i++) {
    c = CRC_TABLE[(c ^ type[i]!) & 0xff]! ^ (c >>> 8);
  }
  for (let i = 0; i < data.length; i++) {
    c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.byteLength);
  const view = new DataView(out.buffer);
  const tag = new TextEncoder().encode(type);
  view.setUint32(0, data.byteLength);
  out.set(tag, 4);
  out.set(data, 8);
  view.setUint32(8 + data.byteLength, crc32(tag, data));
  return out;
}

const IEND_CHUNK = pngChunk("IEND", new Uint8Array(0));

export function encodeRgbaPngFast(
  rgba: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const src = y * stride;
    const dst = y * (stride + 1);
    raw[dst] = 0;
    raw.set(rgba.subarray(src, src + stride), dst + 1);
  }
  const compressed = deflateSync(raw, { level: 1 });
  const ihdrData = new Uint8Array(13);
  const ihdrView = new DataView(ihdrData.buffer);
  ihdrView.setUint32(0, width);
  ihdrView.setUint32(4, height);
  ihdrData[8] = 8;
  ihdrData[9] = 6;
  const ihdr = pngChunk("IHDR", ihdrData);
  const idat = pngChunk("IDAT", compressed);
  const png = new Uint8Array(
    PNG_SIGNATURE.byteLength +
      ihdr.byteLength +
      idat.byteLength +
      IEND_CHUNK.byteLength,
  );
  let offset = 0;
  png.set(PNG_SIGNATURE, offset);
  offset += PNG_SIGNATURE.byteLength;
  png.set(ihdr, offset);
  offset += ihdr.byteLength;
  png.set(idat, offset);
  offset += idat.byteLength;
  png.set(IEND_CHUNK, offset);
  return png;
}
