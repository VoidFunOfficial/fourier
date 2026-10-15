import { expect, test } from "bun:test";
import { parseCaptions, captionsSRT } from "../src/model/captions.ts";
test("SRT and WebVTT preserve cue timestamps, multiline content and export round-trip", () => {
  const srt =
    "1\n00:00:01,250 --> 00:00:02,500\n你好\nWorld\n\n2\n00:00:03,000 --> 00:00:04,000\nDone\n";
  const cues = parseCaptions(srt);
  expect(cues[0]).toEqual({ start: 1.25, end: 2.5, text: "你好\nWorld" });
  expect(parseCaptions(captionsSRT(cues))).toEqual(cues);
  expect(
    parseCaptions("WEBVTT\n\n00:01.250 --> 00:02.500 align:start\n<b>Hi</b>\n"),
  ).toEqual([{ start: 1.25, end: 2.5, text: "Hi" }]);
  expect(() => parseCaptions("1\n00:00:02,000 --> 00:00:01,000\nNo")).toThrow();
});
