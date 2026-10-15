import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { defineAvatarSpeech, pcmToSpeech, phonemesToSpeech } from "../../fourier-sdk/src/avatar.ts";

/** Local preparation step: consumes an existing TTS WAV/MP3 and optional alignment JSON. */
const [audioPath, outputPath, phonemesPath] = Bun.argv.slice(2);
if (!audioPath || !outputPath) throw new Error("用法: bun fourier-avatar/scripts/prepare-speech.ts audio.wav speech.json [phonemes.json]");
const audio = await readFile(resolve(audioPath));
const alignmentBytes = phonemesPath ? await readFile(resolve(phonemesPath)) : undefined;
const audioHash = createHash("sha256").update(audio).digest("hex");
const cacheKey = createHash("sha256").update("fourier-avatar-speech-v1\0").update(audio).update(alignmentBytes ?? "pcm-rms-50hz").digest("hex");
const output = resolve(outputPath);
try {
  const cached = JSON.parse(await readFile(output, "utf8")) as { cacheKey?: string };
  if (cached.cacheKey === cacheKey) { defineAvatarSpeech(cached); console.log(`命中缓存 ${output}`); process.exit(0); }
} catch (error) { if (!(error instanceof Error)) throw error; }
const child = Bun.spawn(["ffmpeg", "-v", "error", "-i", resolve(audioPath), "-f", "f32le", "-ac", "1", "-ar", "24000", "pipe:1"], { stdout: "pipe", stderr: "pipe" });
const [bytes, error, code] = await Promise.all([new Response(child.stdout).arrayBuffer(), new Response(child.stderr).text(), child.exited]);
if (code !== 0) throw new Error(`音频解码失败: ${error}`);
const samples = new Float32Array(bytes);
const result = alignmentBytes
  ? phonemesToSpeech({ audioHash, duration: samples.length / 24000, phonemes: JSON.parse(alignmentBytes.toString("utf8")) })
  : pcmToSpeech(samples, 24000, audioHash);
await mkdir(dirname(output), { recursive: true });
await writeFile(output, JSON.stringify({ ...result, cacheKey, method: alignmentBytes ? "phonemes" : "amplitude-fallback" }, null, 2) + "\n");
console.log(JSON.stringify({ output, duration: result.duration, cues: result.cues.length, audioHash, cacheKey }));
