// UI adapter: OpenCut's editable timecode consumes Fourier integer frames.
// This is a non-drop-frame display; no OpenCut ticks enter the author model.
export type MediaTime = number;
export type FrameRate = number;
export type TimeCodeFormat = "HH:MM:SS:FF";
export function formatTimecode({ time, rate }: { time: MediaTime; rate: FrameRate; format?: TimeCodeFormat }): string {
  const nominal = Math.ceil(rate); const seconds = Math.floor(time / nominal);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60, time % nominal].map((part) => String(part).padStart(2, "0")).join(":");
}
export function parseMediaTimecode({ timeCode, fps }: { timeCode: string; fps: FrameRate; format?: TimeCodeFormat }): number | null {
  if (/^\d+f$/.test(timeCode)) return Number(timeCode.slice(0, -1));
  const parts = timeCode.split(":"); if (parts.length !== 4 || parts.some((part) => !/^\d+$/.test(part))) return null;
  const [hours, minutes, seconds, frames] = parts.map(Number) as [number, number, number, number];
  const nominal = Math.ceil(fps); if (minutes > 59 || seconds > 59 || frames >= nominal) return null;
  const result = ((hours * 60 + minutes) * 60 + seconds) * nominal + frames;
  return Number.isSafeInteger(result) ? result : null;
}
export function snapSeekMediaTime({ time, duration }: { time: number; duration: number; fps: number }): number { return Math.max(0, Math.min(duration - 1, time)); }
