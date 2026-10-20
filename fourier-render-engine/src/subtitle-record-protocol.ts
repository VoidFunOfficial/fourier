/** Portable, browser-safe subtitle-record v1. No executable project code is included. */
export interface RecordingAudio {
  mimeType: string;
  base64: string;
}
export interface RecordingSegment {
  /** JSON array of Scene/Template instance IDs followed by the subtitle ID. */
  key: string;
  module: string;
  nodeId: string;
  text: string;
  audio?: RecordingAudio;
}
export interface SubtitleRecordPackage {
  format: "fourier-subtitle-record";
  version: 1;
  project: { id: string; entry: string };
  segments: RecordingSegment[];
}
export const MAX_PACKAGE_BYTES = 256 * 1024 * 1024;
export const MAX_AUDIO_BYTES = 32 * 1024 * 1024;
function validBase64(value: string): boolean {
  if (value.length % 4 || /[^A-Za-z0-9+/=]/.test(value)) return false;
  const padding = value.indexOf("=");
  return padding < 0 || (padding >= value.length - 2 && /^={1,2}$/.test(value.slice(padding)));
}
const MIME_TYPES = new Set(["audio/webm", "audio/ogg", "audio/mp4", "audio/wav", "audio/x-wav", "audio/mpeg"]);
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function nonempty(value: unknown): value is string { return typeof value === "string" && value.length > 0; }
export function parseRecordingPackage(input: unknown): SubtitleRecordPackage {
  if (!object(input) || input.format !== "fourier-subtitle-record" || input.version !== 1 ||
    !object(input.project) || !nonempty(input.project.id) || !nonempty(input.project.entry) ||
    !Array.isArray(input.segments) || input.segments.length > 10000) throw new Error("无效的 subtitle-record v1 录音包");
  const keys = new Set<string>();
  let bytes = 0;
  const segments = input.segments.map((segment): RecordingSegment => {
    if (!object(segment) || !nonempty(segment.key) || !nonempty(segment.module) || !nonempty(segment.nodeId) ||
      typeof segment.text !== "string" || segment.text.length > 100000 || keys.has(segment.key)) throw new Error("录音包包含无效或重复字幕");
    const parts: unknown = JSON.parse(segment.key);
    if (!Array.isArray(parts) || !parts.length || !parts.every(nonempty) || parts.at(-1) !== segment.nodeId || JSON.stringify(parts) !== segment.key)
      throw new Error("录音包字幕 key 无效");
    keys.add(segment.key);
    let audio: RecordingAudio | undefined;
    if (segment.audio !== undefined) {
      const a = segment.audio;
      if (!object(a) || !nonempty(a.mimeType) || !MIME_TYPES.has(a.mimeType.split(";")[0]!) || !nonempty(a.base64) ||
        a.base64.length > MAX_AUDIO_BYTES * 4 / 3 + 4 || !validBase64(a.base64))
        throw new Error("录音包音频格式无效或单段超过 32 MiB");
      const decodedBytes = a.base64.length / 4 * 3 - (a.base64.endsWith("==") ? 2 : a.base64.endsWith("=") ? 1 : 0);
      if (decodedBytes > MAX_AUDIO_BYTES) throw new Error("单段录音超过 32 MiB");
      bytes += decodedBytes;
      audio = { mimeType: a.mimeType, base64: a.base64 };
    }
    return { key: segment.key, module: segment.module, nodeId: segment.nodeId, text: segment.text, ...(audio ? { audio } : {}) };
  });
  if (bytes > MAX_PACKAGE_BYTES) throw new Error("录音包超过 256 MiB");
  return { format: "fourier-subtitle-record", version: 1, project: { id: input.project.id, entry: input.project.entry }, segments };
}
export function parseRecordingPackageText(text: string): SubtitleRecordPackage {
  if (text.length > MAX_PACKAGE_BYTES) throw new Error("录音包超过 256 MiB");
  return parseRecordingPackage(JSON.parse(text));
}
