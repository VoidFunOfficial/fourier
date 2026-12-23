import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { spawnRenderProcess } from "@fourier-video/core/timeline";
import { fail } from "./errors.ts";
import {
  buildFfmpegPlan,
  createTemporaryOutput,
  executeFfmpegCommand,
  type FfmpegPlan,
  type FfmpegSelection,
  type FrameRange,
} from "./ffmpeg.ts";
import {
  type Mp4Configuration,
  readMp4Configuration,
  verifyFragmentHeader,
} from "./mp4-configuration.ts";
import {
  assertPreviousOutput,
  inspectReusableVideo,
  type OutputSnapshot,
  type ReusableVideo,
  verifyCopiedPackets,
} from "./output-reuse.ts";
import { SampleClock } from "./time.ts";
import type {
  RenderModuleUnit,
  RenderOptions,
  ResolvedProject,
} from "./types.ts";
import type { PreparedVisual } from "./visual-renderer.ts";

function seconds(frame: number, fps: string): string {
  const time = new SampleClock(fps).frameStart(frame);
  return (Number(time.numerator) / Number(time.denominator)).toFixed(12);
}

async function fragmentStream(
  args: string[],
  expected: Mp4Configuration,
  options: RenderOptions,
  signal: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
  const combined = options.signal
    ? AbortSignal.any([signal, options.signal])
    : signal;
  const child = await spawnRenderProcess(
    [options.ffmpegPath ?? "ffmpeg", ...args],
    { stdout: "pipe", stderr: "pipe", signal: combined },
  );
  const stderr = new Response(child.stderr).text();
  const reader = child.stdout!.getReader();
  const close = async () => {
    child.kill();
    await reader.cancel().catch(() => {});
    await child.exited;
    await stderr;
  };
  let first: Uint8Array;
  try {
    first = await verifyFragmentHeader(reader, expected);
  } catch (error) {
    await close();
    throw error;
  }
  let sentHeader = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (!sentHeader) {
          sentHeader = true;
          controller.enqueue(first);
          return;
        }
        const next = await reader.read();
        if (!next.done) {
          controller.enqueue(next.value);
          return;
        }
        const code = await child.exited;
        const error = await stderr;
        if (combined.aborted) fail("RENDER_CANCELLED", "局部复用已取消");
        if (code !== 0)
          fail("REUSE_FRAGMENT_FAILED", "局部编码或视频流复制失败", {
            stderr: error.slice(-12_000),
            exitCode: code,
          });
        controller.close();
      } catch (error) {
        await close();
        controller.error(error);
      }
    },
    cancel: close,
  });
}

const fragmentOptions = (timescale: number) => [
  "-video_track_timescale",
  String(timescale),
  "-movflags",
  "+frag_keyframe+empty_moov+default_base_moof",
  "-flush_packets",
  "1",
  "-f",
  "mp4",
  "pipe:1",
];

/** Changed intervals are encoded directly from the original recipes. Other
 * intervals remux the old H.264 packets. All fragments exist only in pipes. */
export async function renderPacketReuse(input: {
  project: ResolvedProject;
  prepared: Map<string, PreparedVisual>;
  units: ReadonlyMap<string, RenderModuleUnit>;
  output: string;
  temporaryDirectory: string;
  options: RenderOptions;
  selection: FfmpegSelection;
  previous: OutputSnapshot;
  previousStamp: string;
  probe: ReusableVideo;
  dirty: readonly FrameRange[];
  audioUnchanged: boolean;
}): Promise<void> {
  const {
    project,
    prepared,
    units,
    output,
    temporaryDirectory,
    options,
    selection,
    previous,
    previousStamp,
    probe,
  } = input;
  const pipes = selection.pipes;
  if (!pipes) fail("INTERNAL_ERROR", "局部复用缺少流式管道");
  const configuration = await readMp4Configuration(previous.output);
  const parts: Array<FrameRange & { render: boolean }> = [];
  let cursor = 0;
  for (const dirty of input.dirty) {
    if (cursor < dirty.startFrame)
      parts.push({
        startFrame: cursor,
        endFrame: dirty.startFrame,
        render: false,
      });
    parts.push({ ...dirty, render: true });
    cursor = dirty.endFrame;
  }
  if (cursor < project.totalFrames)
    parts.push({
      startFrame: cursor,
      endFrame: project.totalFrames,
      render: false,
    });
  const list: string[] = ["ffconcat version 1.0"];
  for (const part of parts) {
    const frames = part.endFrame - part.startFrame;
    const url = pipes.media(async (signal) => {
      await assertPreviousOutput(previous, previousStamp);
      let args: string[];
      if (part.render) {
        const plan = buildFfmpegPlan(
          project,
          prepared,
          output,
          options,
          units,
          "final",
          {
            ...selection,
            streams: "video",
            videoRange: part,
          },
        );
        const script = join(temporaryDirectory, `filter-${randomUUID()}.txt`);
        await Bun.write(script, plan.filterGraph);
        args = plan.args.map((arg) =>
          arg === "__FILTER_SCRIPT__" ? script : arg,
        );
        // A fragment is a streaming transport, never a seekable cache file.
        args.splice(args.indexOf("-movflags"));
      } else {
        args = [
          "-hide_banner",
          "-loglevel",
          "warning",
          "-ss",
          seconds(part.startFrame, project.canvas.fpsSource),
          "-i",
          previous.output,
          "-map",
          "0:v:0",
          "-frames:v",
          String(frames),
          "-an",
          "-c:v",
          "copy",
          "-map_metadata",
          "-1",
        ];
      }
      args.push(...fragmentOptions(configuration.timescale));
      return fragmentStream(args, configuration, options, signal);
    });
    list.push(
      `file '${url}'`,
      `duration ${seconds(frames, project.canvas.fpsSource)}`,
    );
  }
  const listPath = join(temporaryDirectory, `reuse-${randomUUID()}.ffconcat`);
  await Bun.write(listPath, `${list.join("\n")}\n`);
  const concatInput = [
    "-protocol_whitelist",
    "file,http,tcp",
    "-f",
    "concat",
    "-safe",
    "0",
    "-auto_convert",
    "0",
    "-i",
    listPath,
  ];
  let plan: FfmpegPlan;
  if (input.audioUnchanged) {
    const temporaryOutput = createTemporaryOutput(output);
    plan = {
      filterGraph: "",
      temporaryOutput,
      args: [
        "-hide_banner",
        "-loglevel",
        "warning",
        "-y",
        ...concatInput,
        "-i",
        previous.output,
        "-map",
        "0:v:0",
        "-map",
        "1:a:0",
        "-c:a",
        "copy",
        "-c:v",
        "copy",
        "-map_metadata",
        "-1",
        "-movflags",
        "+faststart",
        "-progress",
        "pipe:1",
        "-nostats",
        temporaryOutput,
      ],
    };
  } else {
    plan = buildFfmpegPlan(
      project,
      new Map(),
      output,
      options,
      units,
      "final",
      { streams: "audio" },
    );
    plan.args.splice(
      plan.args.indexOf("-filter_complex_script"),
      0,
      ...concatInput,
    );
    plan.args.splice(
      plan.args.length - 1,
      0,
      "-map",
      `${plan.inputCount}:v:0`,
      "-c:v",
      "copy",
    );
  }
  const fps = new SampleClock(project.canvas.fpsSource).fps;
  const step =
    (BigInt(configuration.timescale) * fps.denominator) / fps.numerator;
  // concat durations use microseconds. Regenerate timestamps from packet
  // indices in the exact original time base without touching encoded bytes.
  plan.args.splice(
    plan.args.length - 1,
    0,
    "-video_track_timescale",
    String(configuration.timescale),
    "-bsf:v",
    `setts=pts=N*${step}:dts=N*${step}:duration=${step}:time_base=1/${configuration.timescale}`,
  );
  await executeFfmpegCommand(
    project,
    plan,
    output,
    temporaryDirectory,
    options,
    "final",
    async () => {
      pipes.throwIfFailed();
      const actual = await inspectReusableVideo(
        plan.temporaryOutput,
        project,
        options,
      );
      if (
        !actual ||
        JSON.stringify(actual.signature) !== JSON.stringify(probe.signature)
      ) {
        fail("REUSE_INCOMPATIBLE", "拼接成片的参数、帧数或时间戳校验失败");
      }
      if (
        !(await verifyCopiedPackets(
          previous.output,
          plan.temporaryOutput,
          parts.filter((part) => !part.render),
          project.totalFrames,
          options,
        ))
      ) {
        fail("REUSE_INCOMPATIBLE", "未修改区间的视频包与原成片不一致");
      }
      await selection.beforeCommit?.();
      await assertPreviousOutput(previous, previousStamp);
    },
  );
}
