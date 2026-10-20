import { expect, test } from "bun:test";
import { strToU8, strFromU8, unzipSync, zipSync } from "fflate";
import { decodeRecordingPackage, encodeRecordingPackage } from "../src/recording-archive.ts";
import type { SubtitleRecordPackage } from "../src/subtitle-record-protocol.ts";
const pack: SubtitleRecordPackage = {
  format: "fourier-subtitle-record", version: 1, project: { id: "测试工程", entry: "../main.tsx" },
  segments: [{ key: '["s","a"]', nodeId: "a", module: "scene/main.tsx", text: "第一句\n原文", audio: { mimeType: "audio/mp4", base64: "AAECAwQF" } },
    { key: '["b"]', nodeId: "b", module: "main.tsx", text: "待录" }],
};
test("标准 ZIP 由独立索引与原始音频组成，支持未录部分和旧 JSON", () => {
  const bytes = encodeRecordingPackage(pack);
  expect([...bytes.slice(0, 4)]).toEqual([0x50, 0x4b, 3, 4]);
  const files = unzipSync(bytes);
  expect(Object.keys(files).sort()).toEqual(["audio/00001.m4a", "index.json"]);
  const index = JSON.parse(strFromU8(files["index.json"]!));
  expect(index.version).toBe(2);
  expect(index.segments[0].audio).toEqual({ mimeType: "audio/mp4", file: "audio/00001.m4a" });
  expect([...files["audio/00001.m4a"]!]).toEqual([0, 1, 2, 3, 4, 5]);
  expect(decodeRecordingPackage(bytes)).toEqual(pack);
  expect(decodeRecordingPackage(strToU8(JSON.stringify(pack)))).toEqual(pack);
});
test("读取 Finder 重新压缩的录音包时忽略 macOS 元数据，保留原始录音和字幕", () => {
  const files = unzipSync(encodeRecordingPackage(pack));
  const metadata = strToU8("Finder AppleDouble metadata");
  const bytes = zipSync({
    "__MACOSX/": new Uint8Array(),
    "__MACOSX/._audio": metadata,
    "__MACOSX/audio/": new Uint8Array(),
    "__MACOSX/audio/._00001.m4a": metadata,
    "__MACOSX/._index.json": metadata,
    "__MACOSX/._.DS_Store": metadata,
    "__MACOSX/audio/._.DS_Store": metadata,
    ".DS_Store": metadata,
    "audio/.DS_Store": metadata,
    "._index.json": metadata,
    "audio/._00001.m4a": metadata,
    "audio/": new Uint8Array(),
    ...files,
  });
  expect(decodeRecordingPackage(bytes)).toEqual(pack);
});
test("Finder 附加文件不会让合法的大录音包触发旧目录项数量上限", () => {
  const many: SubtitleRecordPackage = {
    ...pack,
    segments: Array.from({ length: 5001 }, (_, index) => ({
      key: JSON.stringify([`line-${index}`]), nodeId: `line-${index}`, module: "main.tsx", text: "口播",
      audio: { mimeType: "audio/mp4", base64: "AQ==" },
    })),
  };
  const files = unzipSync(encodeRecordingPackage(many));
  for (const name of Object.keys(files)) if (name.startsWith("audio/")) files[`__MACOSX/audio/._${name.slice("audio/".length)}`] = new Uint8Array([1]);
  expect(Object.keys(files).length).toBe(10003);
  expect(decodeRecordingPackage(zipSync(files, { level: 0 }))).toEqual(many);
});
test("macOS 元数据路径不能隐藏越界路径、其他文件或代替真实录音", () => {
  const files = unzipSync(encodeRecordingPackage(pack));
  for (const name of ["__MACOSX/../index.json", "__MACOSX/audio/../._00001.m4a", "__MACOSX/audio/00001.m4a", "__MACOSX/secret.txt", "audio/._../evil.wav"])
    expect(() => decodeRecordingPackage(zipSync({ ...files, [name]: new Uint8Array([1]) }))).toThrow("非法文件路径");
  expect(() => decodeRecordingPackage(zipSync({
    "index.json": files["index.json"]!, "__MACOSX/audio/._00001.m4a": files["audio/00001.m4a"]!,
  }))).toThrow("缺少音频");
});
test("被忽略的 macOS 元数据仍校验 CRC、重复路径、解压大小和目录大小", () => {
  const files = unzipSync(encodeRecordingPackage(pack));
  const bytes = zipSync({ ".DS_Store": new Uint8Array([1]), ...files }, { level: 0 });
  const corrupt = bytes.slice();
  const local = new DataView(corrupt.buffer);
  const dataStart = 30 + local.getUint16(26, true) + local.getUint16(28, true);
  corrupt[dataStart] = corrupt[dataStart]! ^ 1;
  expect(() => decodeRecordingPackage(corrupt)).toThrow("校验失败：.DS_Store");
  const oversized = bytes.slice();
  const view = new DataView(oversized.buffer);
  view.setUint32(view.getUint32(bytes.length - 22 + 16, true) + 24, 0xffffffff, true);
  expect(() => decodeRecordingPackage(oversized)).toThrow("大小限制");
  expect(() => decodeRecordingPackage(zipSync({ ...files, "__MACOSX/": new Uint8Array([1]) }))).toThrow("目录项无效");
  const duplicates = zipSync({
    ...files, "__MACOSX/audio/._00001.m4a": new Uint8Array([1]), "__MACOSX/audio/._00002.m4a": new Uint8Array([2]),
  }, { level: 0 });
  const needle = strToU8("__MACOSX/audio/._00002.m4a");
  for (let offset = 0; offset <= duplicates.length - needle.length; offset++) if (needle.every((value, i) => duplicates[offset + i] === value)) duplicates.set(strToU8("__MACOSX/audio/._00001.m4a"), offset);
  expect(() => decodeRecordingPackage(duplicates)).toThrow("重复");
});
test("拒绝丢失音频、未索引音频和路径逃逸", () => {
  const files = unzipSync(encodeRecordingPackage(pack));
  expect(() => decodeRecordingPackage(zipSync({ "index.json": files["index.json"]! }))).toThrow("缺少音频");
  expect(() => decodeRecordingPackage(zipSync({ ...files, "audio/extra.wav": new Uint8Array([1]) }))).toThrow("未索引");
  expect(() => decodeRecordingPackage(zipSync({ ...files, "../evil": new Uint8Array([1]) }))).toThrow("非法文件路径");
});
test("拒绝 CRC 损坏、重复目录项、伪造解压大小和截断文件", () => {
  const files = unzipSync(encodeRecordingPackage(pack));
  const bytes = zipSync(files, { level: 0 });
  const corrupt = bytes.slice();
  const local = new DataView(corrupt.buffer);
  const dataStart = 30 + local.getUint16(26, true) + local.getUint16(28, true);
  corrupt[dataStart] = corrupt[dataStart]! ^ 1;
  expect(() => decodeRecordingPackage(corrupt)).toThrow("校验失败");
  expect(() => decodeRecordingPackage(bytes.slice(0, -1))).toThrow();
  const oversized = bytes.slice();
  const view = new DataView(oversized.buffer);
  const central = view.getUint32(bytes.length - 22 + 16, true);
  view.setUint32(central + 24, 0xffffffff, true);
  expect(() => decodeRecordingPackage(oversized)).toThrow("大小限制");
  // Both same-length audio paths become identical in local and central headers.
  const duplicates = zipSync({ "index.json": files["index.json"]!, "audio/00001.m4a": new Uint8Array([1]), "audio/00002.m4a": new Uint8Array([2]) }, { level: 0 });
  const needle = strToU8("audio/00002.m4a");
  for (let offset = 0; offset <= duplicates.length - needle.length; offset++) if (needle.every((value, i) => duplicates[offset + i] === value)) duplicates.set(strToU8("audio/00001.m4a"), offset);
  expect(() => decodeRecordingPackage(duplicates)).toThrow("重复");
});
