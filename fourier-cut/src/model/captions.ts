export interface CaptionCue {
  start: number;
  end: number;
  text: string;
}
const timestamp = (value: string) => {
  const parts = value.trim().replace(",", ".").split(":").map(Number);
  if (parts.some((n) => !Number.isFinite(n)))
    throw new Error("Invalid subtitle timestamp");
  return parts.reduce((sum, n) => sum * 60 + n, 0);
};
export function parseCaptions(text: string): CaptionCue[] {
  const lines = text
      .replace(/^\uFEFF/, "")
      .replace(/\r/g, "")
      .split("\n"),
    cues: CaptionCue[] = [];
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i]!.match(
      /^(\d{1,2}:\d{2}(?::\d{2})?[,.]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}(?::\d{2})?[,.]\d{1,3})/,
    );
    if (!match) continue;
    const start = timestamp(match[1]!),
      end = timestamp(match[2]!);
    const content: string[] = [];
    while (i + 1 < lines.length && lines[i + 1]!.trim())
      content.push(lines[++i]!);
    const value = content
      .join("\n")
      .replace(/<[^>]*>/g, "")
      .trim();
    if (end <= start || !value)
      throw new Error("Subtitle cues require text and a positive duration");
    cues.push({ start, end, text: value });
  }
  if (!cues.length) throw new Error("No SRT / WebVTT cues found");
  if (cues.length > 500) throw new Error("Import up to 500 cues at a time");
  return cues;
}
function stamp(seconds: number) {
  const total = Math.round(seconds * 1000),
    ms = total % 1000,
    s = Math.floor(total / 1000) % 60,
    m = Math.floor(total / 60000) % 60,
    h = Math.floor(total / 3600000);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
}
export const captionsSRT = (cues: CaptionCue[]) =>
  cues
    .map(
      (cue, index) =>
        `${index + 1}\n${stamp(cue.start)} --> ${stamp(cue.end)}\n${cue.text}\n`,
    )
    .join("\n");
