import { inflateSync, zipSync, type Zippable } from "fflate";
import { MAX_AUDIO_BYTES, MAX_PACKAGE_BYTES, parseRecordingPackage, parseRecordingPackageText, type SubtitleRecordPackage } from "./subtitle-record-protocol.ts";

const MAX_INDEX_BYTES = 16 * 1024 * 1024;
// 10,000 recordings plus Finder's per-file AppleDouble metadata and directories.
const MAX_ZIP_ENTRIES = 20016;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const extensions: Record<string, string> = { "audio/mp4": "m4a", "audio/webm": "webm", "audio/ogg": "ogg", "audio/wav": "wav", "audio/x-wav": "wav", "audio/mpeg": "mp3" };
const audioPath = /^audio\/[A-Za-z0-9_-]+\.(m4a|webm|ogg|wav|mp3)$/;
function isFinderMetadata(name: string): boolean {
  if (name === "__MACOSX/" || name === "__MACOSX/audio/") return true;
  const relative = name.startsWith("__MACOSX/") ? name.slice("__MACOSX/".length) : name;
  if ([".DS_Store", "audio/.DS_Store", "._.DS_Store", "audio/._.DS_Store", "._index.json", "._audio"].includes(relative)) return true;
  return relative.startsWith("audio/._") && audioPath.test(`audio/${relative.slice("audio/._".length)}`);
}
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value >>> 0;
});
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255]!;
  return (crc ^ 0xffffffff) >>> 0;
}
export function bytesBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 49152) chunks.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + 49152))));
  return chunks.join("");
}

/** ZIP v2 on disk; v1 remains the normalized in-memory/draft shape for upgrades. */
export function encodeRecordingPackage(input: SubtitleRecordPackage): Uint8Array {
  const pack = parseRecordingPackage(input);
  const files: Zippable = {};
  let total = 0;
  const segments = pack.segments.map(({ audio, ...segment }, index) => {
    if (!audio) return segment;
    const file = `audio/${String(index + 1).padStart(5, "0")}.${extensions[audio.mimeType.split(";")[0]!]}`;
    const bytes = Uint8Array.from(atob(audio.base64), char => char.charCodeAt(0));
    total += bytes.length;
    files[file] = [bytes, { level: 1 }];
    return { ...segment, audio: { mimeType: audio.mimeType, file } };
  });
  const index = encoder.encode(JSON.stringify({ ...pack, version: 2, segments }, null, 2));
  if (index.length > MAX_INDEX_BYTES || total + index.length > MAX_PACKAGE_BYTES) throw new Error("录音包超过大小限制");
  files["index.json"] = [index, { level: 6 }];
  const zip = zipSync(files);
  if (zip.length > MAX_PACKAGE_BYTES) throw new Error("录音包超过 256 MiB");
  return zip;
}

/** Validate ZIP metadata before allocating decompressed files, then verify CRCs. No archive paths reach disk. */
function readArchive(bytes: Uint8Array): Record<string, Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (offset: number) => view.getUint16(offset, true);
  const u32 = (offset: number) => view.getUint32(offset, true);
  let end = bytes.length - 22;
  for (; end >= Math.max(0, bytes.length - 65557); end--) {
    if (u32(end) === 0x06054b50 && end + 22 + u16(end + 20) === bytes.length) break;
  }
  if (end < 0 || u32(end) !== 0x06054b50) throw new Error("ZIP 录音包不完整");
  const count = u16(end + 10), size = u32(end + 12), start = u32(end + 16);
  if (u16(end + 4) || u16(end + 6) || count !== u16(end + 8) || count > MAX_ZIP_ENTRIES || start + size !== end) throw new Error("不支持的 ZIP 录音包");
  const entries = new Map<string, { size: number; crc: number; dataStart: number; compressed: number; method: number; metadata: boolean }>();
  let offset = start, total = 0;
  for (let index = 0; index < count; index++) {
    if (offset + 46 > end || u32(offset) !== 0x02014b50) throw new Error("ZIP 目录损坏");
    const flags = u16(offset + 8), method = u16(offset + 10), compressed = u32(offset + 20), original = u32(offset + 24);
    const nameLength = u16(offset + 28), local = u32(offset + 42);
    const next = offset + 46 + nameLength + u16(offset + 30) + u16(offset + 32);
    if (next > end) throw new Error("ZIP 目录不完整");
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    const metadata = isFinderMetadata(name);
    if (entries.has(name) || !(name === "index.json" || name === "audio/" || audioPath.test(name) || metadata)) throw new Error(`ZIP 包含重复或非法文件路径：${name}`);
    if ((flags & 1) || ![0, 8].includes(method) || u16(offset + 34) || original > (name === "index.json" ? MAX_INDEX_BYTES : MAX_AUDIO_BYTES)) throw new Error("ZIP 文件格式无效或超过大小限制");
    if (name.endsWith("/") && original !== 0) throw new Error("ZIP 目录项无效");
    total += original;
    if (total > MAX_PACKAGE_BYTES) throw new Error("ZIP 解压后超过 256 MiB");
    if (local + 30 > start || u32(local) !== 0x04034b50 || u16(local + 6) !== flags || u16(local + 8) !== method) throw new Error("ZIP 文件头损坏");
    const dataStart = local + 30 + u16(local + 26) + u16(local + 28);
    if (dataStart + compressed > start || decoder.decode(bytes.subarray(local + 30, local + 30 + u16(local + 26))) !== name) throw new Error("ZIP 文件数据不完整");
    entries.set(name, { size: original, crc: u32(offset + 16), dataStart, compressed, method, metadata });
    offset = next;
  }
  if (offset !== end || !entries.has("index.json")) throw new Error("ZIP 缺少有效 index.json");
  const files: Record<string, Uint8Array> = {};
  for (const [name, entry] of entries) {
    const compressed = bytes.subarray(entry.dataStart, entry.dataStart + entry.compressed);
    const data = entry.method === 0 ? compressed : inflateSync(compressed, new Uint8Array(entry.size));
    if (data.length !== entry.size || crc32(data) !== entry.crc) throw new Error(`ZIP 文件校验失败：${name}`);
    // Validate ignored entries too; only their content is excluded from the package.
    if (!entry.metadata) files[name] = data;
  }
  return files;
}

export function decodeRecordingPackage(bytes: Uint8Array): SubtitleRecordPackage {
  if (bytes.length > MAX_PACKAGE_BYTES) throw new Error("录音包超过 256 MiB");
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) return parseRecordingPackageText(decoder.decode(bytes));
  const files = readArchive(bytes);
  const index: unknown = JSON.parse(decoder.decode(files["index.json"]!));
  if (typeof index !== "object" || index === null || !("version" in index) || index.version !== 2 || !("segments" in index) || !Array.isArray(index.segments) || index.segments.length > 10000) throw new Error("无效的 subtitle-record ZIP v2 索引");
  const used = new Set<string>(["index.json", "audio/"]);
  const segments = index.segments.map((segment: unknown) => {
    if (typeof segment !== "object" || segment === null) throw new Error("录音包字幕无效");
    if (!("audio" in segment)) return segment;
    const audio = segment.audio;
    if (typeof audio !== "object" || audio === null || !("file" in audio) || typeof audio.file !== "string" || !audioPath.test(audio.file) || !("mimeType" in audio)) throw new Error("录音包音频索引无效");
    const data = files[audio.file];
    if (!data?.length) throw new Error(`录音包缺少音频：${audio.file}`);
    used.add(audio.file);
    return { ...segment, audio: { mimeType: audio.mimeType, base64: bytesBase64(data) } };
  });
  if (Object.keys(files).some(name => !used.has(name))) throw new Error("录音包包含未索引的音频");
  return parseRecordingPackage({ ...index, version: 1, segments });
}
