import { open } from "node:fs/promises";
import { contentKey } from "./content-index.ts";
import { fail } from "./errors.ts";

const MAX_HEADER_BYTES = 8 * 1024 * 1024;
type Box = { type: string; start: number; data: number; end: number };

function boxAt(data: Buffer, start: number, limit: number): Box | undefined {
  if (start + 8 > limit) return undefined;
  let size = data.readUInt32BE(start);
  let header = 8;
  if (size === 1) {
    if (start + 16 > limit) return undefined;
    const large = data.readBigUInt64BE(start + 8);
    if (large > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
    size = Number(large);
    header = 16;
  } else if (size === 0) size = limit - start;
  if (size < header || start + size > limit) return undefined;
  return {
    type: data.toString("ascii", start + 4, start + 8),
    start,
    data: start + header,
    end: start + size,
  };
}

function children(data: Buffer, start: number, end: number): Box[] {
  const result: Box[] = [];
  for (let cursor = start; cursor < end; ) {
    const box = boxAt(data, cursor, end);
    if (!box) fail("REUSE_INCOMPATIBLE", "MP4 初始化信息无效");
    result.push(box);
    cursor = box.end;
  }
  return result;
}

function child(data: Buffer, parent: Box, type: string): Box {
  const result = children(data, parent.data, parent.end).find(
    (box) => box.type === type,
  );
  if (!result) fail("REUSE_INCOMPATIBLE", `MP4 缺少 ${type}`);
  return result;
}

export interface Mp4Configuration {
  signature: string;
  timescale: number;
}

/** Compare actual AVC parameter sets, color/geometry metadata and media time
 * base before a generated fragment is admitted to the concat demuxer. */
export function mp4Configuration(data: Buffer): Mp4Configuration {
  const moov = children(data, 0, data.length).find(
    (box) => box.type === "moov",
  );
  if (!moov) fail("REUSE_INCOMPATIBLE", "MP4 缺少 moov");
  const videos = children(data, moov.data, moov.end)
    .filter((box) => box.type === "trak")
    .filter((trak) => {
      const mdia = child(data, trak, "mdia");
      const hdlr = child(data, mdia, "hdlr");
      return data.toString("ascii", hdlr.data + 8, hdlr.data + 12) === "vide";
    });
  if (videos.length !== 1)
    fail("REUSE_INCOMPATIBLE", "局部复用要求唯一的视频轨道");
  const mdia = child(data, videos[0]!, "mdia");
  const mdhd = child(data, mdia, "mdhd");
  const timescaleOffset = mdhd.data + (data[mdhd.data] === 1 ? 20 : 12);
  if (timescaleOffset + 4 > mdhd.end)
    fail("REUSE_INCOMPATIBLE", "MP4 时间基准无效");
  const timescale = data.readUInt32BE(timescaleOffset);
  if (!timescale) fail("REUSE_INCOMPATIBLE", "MP4 时间基准为零");
  const stsd = child(
    data,
    child(data, child(data, mdia, "minf"), "stbl"),
    "stsd",
  );
  const descriptions = children(data, stsd.data + 8, stsd.end);
  if (descriptions.length !== 1 || descriptions[0]?.type !== "avc1")
    fail("REUSE_INCOMPATIBLE", "局部复用仅支持 avc1/H.264");
  const description = descriptions[0];
  if (description.data + 78 > description.end)
    fail("REUSE_INCOMPATIBLE", "AVC sample description 无效");
  const extensions = children(data, description.data + 78, description.end);
  const avc = extensions.find((box) => box.type === "avcC");
  if (!avc) fail("REUSE_INCOMPATIBLE", "MP4 缺少 AVC 参数集");
  const selected = extensions
    .filter((box) =>
      ["avcC", "colr", "pasp", "clap", "fiel"].includes(box.type),
    )
    .map((box) => [box.type, data.subarray(box.data, box.end).toString("hex")]);
  return {
    timescale,
    signature: contentKey({
      timescale,
      width: data.readUInt16BE(description.data + 24),
      height: data.readUInt16BE(description.data + 26),
      depth: data.readUInt16BE(description.data + 74),
      extensions: selected,
    }),
  };
}

export async function readMp4Configuration(
  path: string,
): Promise<Mp4Configuration> {
  const file = await open(path, "r");
  try {
    const size = (await file.stat()).size;
    const header = Buffer.alloc(16);
    for (let cursor = 0; cursor + 8 <= size; ) {
      await file.read(header, 0, 16, cursor);
      let length = header.readUInt32BE(0);
      if (length === 1) {
        const large = header.readBigUInt64BE(8);
        if (large > BigInt(Number.MAX_SAFE_INTEGER)) break;
        length = Number(large);
      } else if (!length) length = size - cursor;
      if (length < 8 || cursor + length > size) break;
      if (header.toString("ascii", 4, 8) === "moov") {
        if (length > MAX_HEADER_BYTES)
          fail("REUSE_INCOMPATIBLE", "成片初始化信息超出局部复用的内存上限");
        const bytes = Buffer.alloc(length);
        const { bytesRead } = await file.read(bytes, 0, length, cursor);
        if (bytesRead !== length)
          fail("REUSE_INCOMPATIBLE", "无法读取完整的 MP4 初始化信息");
        return mp4Configuration(bytes);
      }
      cursor += length;
    }
    fail("REUSE_INCOMPATIBLE", "上次成片没有可读取的 MP4 初始化信息");
  } finally {
    await file.close();
  }
}

export async function verifyFragmentHeader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  expected: Mp4Configuration,
): Promise<Uint8Array> {
  let bytes = Buffer.alloc(0);
  let cursor = 0;
  for (;;) {
    while (cursor + 8 <= bytes.length) {
      const box = boxAt(bytes, cursor, bytes.length);
      if (!box) break;
      if (box.type === "moov") {
        const actual = mp4Configuration(bytes.subarray(box.start, box.end));
        if (actual.signature !== expected.signature)
          fail(
            "REUSE_INCOMPATIBLE",
            "区间的 AVC 参数、颜色或时间基准与原成片不兼容",
            { expected, actual },
          );
        return bytes;
      }
      if (box.type === "mdat" || box.type === "moof")
        fail("REUSE_INCOMPATIBLE", "区间未在媒体数据前提供初始化信息");
      cursor = box.end;
    }
    const next = await reader.read();
    if (next.done) fail("REUSE_INCOMPATIBLE", "区间缺少 MP4 初始化信息");
    if (bytes.length + next.value.byteLength > MAX_HEADER_BYTES)
      fail("REUSE_INCOMPATIBLE", "区间初始化信息超过内存上限");
    bytes = Buffer.concat([bytes, next.value]);
  }
}
