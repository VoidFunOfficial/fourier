import { createHash } from "node:crypto";
import { spawnRenderProcess } from "@fourier-video/core/timeline";
import { mkdir, readFile, writeFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { fail } from "./errors.ts";
import type { ResolvedProject, SubtitleTtsArtifact } from "./types.ts";

/** Decode microphone containers (including WebM without duration metadata) to exact PCM samples. */
export async function prepareSubtitleRecording(
  source: string, projectDir: string, signal?: AbortSignal,
): Promise<SubtitleTtsArtifact> {
  signal?.throwIfAborted();
  const hash = createHash("sha256").update(await readFile(source)).digest("hex");
  const directory = join(projectDir, ".render-cache", "recordings");
  const sourcePath = join(directory, `${hash}-mono-48000.wav`);
  const artifact = (samples: number): SubtitleTtsArtifact => ({
    sourcePath, samples, sampleRate: 48000, durationSeconds: samples / 48000,
  });
  try {
    const cached = await readFile(sourcePath);
    if (cached.toString("ascii", 0, 4) === "RIFF" && cached.length > 44 && cached.readUInt32LE(40) === cached.length - 44)
      return artifact((cached.length - 44) / 2);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const child = await spawnRenderProcess(["ffmpeg", "-v", "error", "-nostdin", "-i", source,
    "-map", "0:a:0", "-vn", "-ac", "1", "-ar", "48000", "-f", "s16le", "pipe:1"],
    { stdout: "pipe", stderr: "pipe" });
  const abort = () => { child.kill(); };
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  let pcm: Buffer;
  try {
    const [bytes, error, code] = await Promise.all([
      new Response(child.stdout).arrayBuffer(), new Response(child.stderr).text(), child.exited,
    ]);
    signal?.throwIfAborted();
    if (code !== 0 || bytes.byteLength === 0)
      fail("INVALID_RECORDING", "配音文件没有可解码的音频", { source, error: error.slice(-800) });
    pcm = Buffer.from(bytes);
  } finally { signal?.removeEventListener("abort", abort); }
  const header = Buffer.alloc(44);
  header.write("RIFF"); header.writeUInt32LE(36 + pcm.length, 4); header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(48000, 24); header.writeUInt32LE(96000, 28);
  header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  await mkdir(directory, { recursive: true });
  const temporary = `${sourcePath}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporary, Buffer.concat([header, pcm]));
    await rename(temporary, sourcePath);
  } finally { await rm(temporary, { force: true }); }
  return artifact(pcm.length / 2);
}

export function missingRecordingWarnings(project: ResolvedProject): string[] {
  return [
    ...project.nodes.filter(node => node.kind === "subtitle" && node.enabled && node.record && !node.voice)
      .map(node => `字幕「${node.id}」尚未录音或导入配音，将以静音继续合成。`),
    ...[...project.sceneNodes, ...project.templateNodes].filter(node => node.enabled)
      .flatMap(node => missingRecordingWarnings(node.project)),
  ];
}
