# Fourier Render Engine

English | [简体中文](./README.zh-CN.md)

**Compile structured video projects into reliable deliverables.**

Fourier Render Engine is Fourier's deterministic execution layer. It loads an SDK-authored `main.tsx`, compiles branded JSX nodes into a `ResolvedProject`, prepares React, Motion, Shader, text, media, and TTS content, and uses FFmpeg to produce the final video. TSX is the declaration layer, not a separate browser rendering backend.

## Why Fourier Render Engine

- **Deterministic execution:** the host controls absolute time, random seeds, assets, and browser sampling so the same project can be rebuilt consistently.
- **Incremental rendering:** small dependency indexes and verified previous deliverables support whole-output, audio-only and safe local packet reuse.
- **Efficient rendering:** on-demand sampling uses bounded memory and a shared browser runtime; FFmpeg consumes simple media layers directly.
- **Structured rather than opaque:** Projects, Scenes, Templates, and nodes compile into one intermediate representation, allowing errors to point to a declaration or asset.
- **Designed for real projects:** modular timelines, bounded parallelism, cache integrity checks, and FFmpeg composition support long videos, repeated revisions, and batch production.
- **One set of semantics:** CLI, HTTP, Preview, and final Render share the compiler and visual runtime, reducing preview/export drift.
- **Agent-friendly operation:** `validate`, `inspect`, stable error codes, and `--ai` JSONL events support inspect-before-execute automation and precise diagnosis.

If all you need is a one-off, non-editable result, a general video model may be more direct. Fourier is a better fit when the video must remain editable, repeatable, batchable, component-based, and verifiable.

This package owns project execution, caching, TTS, Preview, CLI/HTTP, and project-level FFmpeg composition. Shared artifact compilation and deterministic DOM sampling come from [Fourier Core](../fourier-core/README.md). Use the [Fourier SDK](../fourier-sdk/README.md) to declare projects and build visual capabilities, [Fourier Tools](../fourier-tools/README.md) to prepare media, and [Fourier World](../fourier-world/README.md) to discover reusable visual resources.

## Incremental rendering and storage

Project rendering persists metadata only in `.render-cache/index/v2/index.sqlite`. The database has a **32 MiB per-project limit**, an LRU eviction policy and a **30-day idle TTL**. It records source fingerprints, dependencies, separate video/audio identities, timeline intervals, and the latest deliverable's path, SHA-256 and encoding configuration. Media deduplication records, visual/module MOVs, cropped copies and PNG frame sequences are retired. TTS and user recordings remain source assets and are preserved.

| Change | Work performed |
| --- | --- |
| Content and export parameters unchanged | Verify and copy the previous deliverable; no sampling or encoding |
| Audio only, with unchanged pictures and timing | Copy the previous video stream and rebuild audio |
| Local visual edit | Expand affected intervals to verified closed-GOP boundaries, render those intervals from original sources and copy the remaining encoded video packets |
| Resolution, FPS, encoder or global visual identity changed | Render all affected pictures |
| Previous output missing or invalid | Render from original sources |

Partial reuse currently requires deterministic libx264 H.264 in MP4/MOV, a prior export made by this engine with closed GOPs and no B frames, and compatible stream configuration and time bases. New software exports use approximately one-second closed GOPs. Every packet's timestamp and every copied packet's SHA-256 are checked before commit; changed fragments must match the original AVC configuration, dimensions, color metadata and pixel aspect ratio. Incompatible streams fall back to a full render. Hardware, MKV and fast-mode outputs can use whole-output/audio-only reuse but currently fall back to full rendering for visual changes. Arbitrary component or cross-frame effect changes invalidate the complete affected node interval; dependency intervals are not disk slices.

Scene/Template instances retain composition recipes; clip, loop and hold retain operation parameters. Generated RGBA/PNG frames are sampled only when FFmpeg requests them through capability-protected loopback pipes. One shared browser runtime serves the export. The **256 MiB default frame-buffer budget** is reserved before sampling and released when the consumer drains; the bounded in-memory frame cache shares this budget. Saturation pauses sampling; a single frame and its working buffers exceeding the limit fail with `FRAME_BUFFER_LIMIT`. This is an application frame-buffer limit, not a cap on Chromium or FFmpeg process memory.

```bash
fourier render main.tsx -o output.mp4 --frame-buffer-mib 256
```

Library and HTTP callers use `frameBufferBytes` (bytes). Static frames may be reused in memory; raster Image/Video inputs without Motion/Shader go directly to FFmpeg. Cancellation or failed sampling closes pipes and browser pages and removes the unfinished output. Source identity is rechecked before atomic commit. The old deliverable and the new output coexist during export; both are output space, excluded from cache usage. Without a valid previous deliverable, the index cannot restore old pixels.

`composition/summary` reports `mode: streaming | output | video | partial`, `renderedFrames`, `reusedFrames`, `audioReused`, `frameBufferBytes`, `peakFrameBufferBytes` and `persistentMedia: false`. `RenderResult.reuse` uses `rendered` for a complete render. `--keep-temp` retains filter scripts and compiled code for diagnosis, never intermediate render media. Preview images explicitly requested by the caller remain preview outputs. Run `bun run test:cache` for metadata limits, dependency identity, streaming and encoded-packet reuse regressions.

Remove historical reconstructible media after stopping exports using the old engine:

```bash
fourier cache compact /path/to/project --dry-run
fourier cache compact /path/to/project
# Also accepts main.tsx and --ai for JSONL results.
```

Cleanup recognizes old visual, Scene/Template and composition manifests and verifies owned media paths, sizes and SHA-256 before deleting individual files. It preserves recordings, TTS, delivered outputs, staging, symlinks, unknown files and ambiguous/damaged entries. It never deletes `.render-cache` recursively. Reports include managed logical/allocated bytes, `removedMediaEntries`, `removedMediaBytes`, `preservedFiles` and `skippedFiles`; hard links count once for allocated size. Dry runs change nothing. Library callers use `compactRenderCache(projectPath, { dryRun, signal })`.

## Execution mode

Secure execution is enabled by default. For trusted local projects, set `FOURIER_SECURE_EXECUTION=0` before starting the CLI, HTTP server, or Fourier Cut:

```bash
FOURIER_SECURE_EXECUTION=0 bun run src/cli.ts validate /path/to/project/main.tsx
```

This runs project declarations and artifact inspection in native workers with the current user's permissions, bypassing the Chromium evaluator and its queue/time/CPU/memory limits. Source/import and wire-format checks, cancellation, and normal rendering remain active. HTTP job workers inherit the setting. `false` and `off` also disable it; unset the variable or use `1` to restore the default. DOM/Shader rendering still uses Chromium.

## Preview render method

```bash
fourier render main.tsx -o output.mp4 --render-method preview
```

`renderProject()` and `POST /v1/render` accept `renderMethod: "preview"`. Chromium captures the mounted SDK component into a transparent canvas, sampling at most 10 times per second by default. It samples every third frame at 24 fps and every sixth frame at 60 fps. FFmpeg holds each sample until the next update and preserves the project frame rate, duration and audio. Animation states shorter than the sampling interval can disappear. Ordinary video clips and project layer transforms still run at the project frame rate.

For a faster draft, add `--preview-fps 5` or set `previewFps: 5` in the API. Preview uses the `ultrafast` preset with libx264 by default. Pass `--preset` to override it.

`--render-method` also accepts `deterministic` and `fast`. An explicit method takes precedence over the `FAST_RENDER` environment variable. The manifest records `renderMode: "preview"` and DOM snapshots use the `preview-canvas` profile. Output reuse is isolated by method. Run `bun run benchmark:fast --render-method preview --iterations 2` from this package to compare cold exports.

## Experimental FAST_RENDER

```bash
FAST_RENDER=1 FAST_RENDER_SPEED=8 fourier render main.tsx -o output.mp4
fourier render main.tsx -o output.mp4 --fast-render --fast-render-speed 8
```

`FAST_RENDER` is off by default. Project exports now use the fast snapshot path on demand for all generated layers, preserving the declared frame count and timing while avoiding an unbounded continuous-capture backlog. This experimental path reduces synchronization checks and does not provide deterministic-mode guarantees. `FAST_RENDER_SPEED` (default `4`) remains the browser playback-rate setting, not an end-to-end speed promise. Static frames reuse bounded memory. Preview/testing remain deterministic.

Library/HTTP options are `fastRender` and `fastRenderSpeed`; explicit options override the environment, and `--no-fast-render` restores deterministic rendering. Fast mode, speed and requested page count participate in output reuse identity and the manifest. libx264 defaults to `ultrafast` in fast mode unless a preset is supplied. Core's standalone `renderVisualArtifactVideo()` retains its own capture implementation; it is separate from project export.

## Parallel rendering

`FAST_RENDER-PARA=n`, `--fast-render-para n` and `fastRenderParallel: n` remain accepted, defaulting to `1`. In project exports they control the shared runtime's resident-page capacity (further limited by `domPages`), not independent intermediate encoders. Frame requests and dependent Motion/Shader stages are serviced serially under the shared buffer budget while FFmpeg consumes the stream. There are no per-node media shards or parallel disk caches. `frameConcurrency` remains accepted for compatibility but does not raise streaming sampling concurrency. `ffmpegThreads` still controls FFmpeg filter threads.

Deterministic sampling retains absolute-time and resource/state checks. Explicit page capacity can avoid reopening recently used components; it does not guarantee proportional throughput. The output manifest records requested `fastRenderParallel`; `composition/summary` reports actual rendered/reused frames and buffer peak. `bun run benchmark:parallel --workers 1,4 --iterations 2` compares page capacities and validates cold renders versus whole-output warm reuse.

## macOS / Apple Silicon composition

Project exports retain libx264 and their original CRF/preset by default; filter optimizations apply automatically. In the measured M5 Pro layered fixture, optimized software and hardware encoding were close, with software faster at 4K, so hardware remains optional. Select `videoEncoder: "auto"` to try VideoToolbox H.264 on Apple Silicon and use libx264 elsewhere. Auto falls back to libx264 with a diagnostic when hardware is unavailable; explicitly selected hardware reports failures instead. Odd canvas dimensions select libx264 in auto mode and retain their original size. This is independent of `FAST_RENDER` and does not skip composition frames.

```bash
fourier render main.tsx -o output.mp4
FOURIER_VIDEO_ENCODER=auto fourier render main.tsx -o output.mp4
fourier render main.tsx -o output.mp4 --video-encoder h264_videotoolbox --video-quality 80
FOURIER_VIDEO_ENCODER=libx264 fourier render main.tsx -o output.mp4
```

`--video-quality` / `videoQuality` is VideoToolbox's separate 1–100 quality scale (default 75, higher is better), not an x264 CRF equivalent. Explicit `--crf` or `--preset` selects libx264 in auto mode; those controls cannot be combined with forced hardware encoding. Hardware quality and compression differ from x264. Intermediate modules continue to use qtrle with alpha.

Constant opacity uses an alpha lookup table, ordinary video avoids RGB/YUV round trips, and normal Scene/Template layers overlay directly onto the parent canvas. Simple filter graphs use eight threads on Apple Silicon; graphs containing per-pixel expressions retain FFmpeg's automatic thread selection. Override with `--ffmpeg-threads` / `ffmpegThreads` or `FOURIER_FFMPEG_THREADS` (0 means FFmpeg auto). `renderProject()` and `POST /v1/render` support `videoEncoder`, `videoQuality`, and `ffmpegThreads`; workers inherit both `FOURIER_` environment variables. Explicit options take precedence. These controls apply to project composition; standalone artifact exports retain their existing encoder options.

Run `bun run benchmark:ffmpeg --directory /tmp/fourier-ffmpeg-benchmark --iterations 3` to measure composition separately, or add `--scale 2` for 4K. The report validates dimensions, frame count, FPS, video and audio duration, and separates filter improvements from hardware encoding gains.

## Project entry point

Every video project uses `main.tsx` as its entry point:

```tsx
import {
  Canvas,
  defineProject,
  Image,
  Project,
  Timeline,
} from "@fourier-video/sdk/project";

export default defineProject(
  <Project id="example" version="1.0" audioSampleRate={48_000}>
    <Canvas
      width={1920}
      height={1080}
      fps={30}
      background="#000000"
      colorSpace="sRGB"
    />
    <Timeline>
      <Image
        id="cover"
        at="0f"
        duration="3s"
        src="assets/cover.png"
        fit="cover"
        x={960}
        y={540}
        width={1920}
        height={1080}
        layer={1}
      />
    </Timeline>
  </Project>,
);
```

Available nodes include `Project`, `Canvas`, `Timeline`, `Group`, `Video`, `Audio`, `Image`, `Text`, `Subtitle`, `ReactLayer`, `Scene`, `Template`, `Motion`, `Shader`, and `Transform`.

All visual hosts accept any number of Shader modifiers from the project's `shaders/` directory. The engine renders Motion first, folds enabled Shader passes by ascending `layer` and declaration-order ties, then applies Transform during final composition. Each Shader pass preserves host dimensions; inactive `fill="none"` ranges pass the previous raster through unchanged.

Declarations use native values:

- `content` is a string; `props`, `tts`, and `keyframes` are objects.
- `audio`, `enabled`, and `loop` are booleans.
- `after` and `with` reference a bare node ID.
- Media and module trimming uses `sourceIn` and `sourceOut`.
- Artifact export selection uses `exportName`.
- Time values support `30f`, `1s`, `500ms`, and the SDK `TimeValue` type.

## CLI

From this package directory:

```bash
bun run src/cli.ts validate /path/to/project/main.tsx
bun run src/cli.ts inspect /path/to/project/main.tsx
bun run src/cli.ts preview /path/to/project/main.tsx \
  --output /tmp/preview.png \
  --anchor 1s \
  --range-start 0s \
  --range-end 2s
bun run src/cli.ts render /path/to/project/main.tsx \
  --output /tmp/output.mp4 \
  --overwrite
```

After installing the package CLI, replace `bun run src/cli.ts` with `fourier`. The `--ai` flag emits a stable JSONL event stream for automation:

```bash
fourier --ai inspect /path/to/project/main.tsx
fourier --ai render /path/to/project/main.tsx -o /tmp/output.mp4
```

An entry point whose filename is not `main.tsx` fails with `UNSUPPORTED_PROJECT_ENTRY`.

## Artifact MP4 API

Component-publishing tools can render a standalone compiled React or Motion artifact without wrapping it in a project. `renderVisualArtifactVideo` drives the same deterministic DOM timeline used by the engine, writes every sampled frame, and lets FFmpeg encode a browser-compatible H.264/yuv420p MP4:

```ts
import { renderVisualArtifactVideo } from "@fourier-video/render-engine";

const result = await renderVisualArtifactVideo(
  { entryPath: "/absolute/path/to/MetricPanel.tsx" },
  { output: "/tmp/MetricPanel.mp4", overwrite: true },
);

console.log(result.sha256, result.totalFrames);
```

This import remains compatible and is a resolver-bound facade over `@fourier-video/core`. New SDK/render integrations should create a Core artifact host; existing Render Engine callers do not need to change imports.

Dynamic artifacts preserve their declared frame count and frame rate. `domPages` controls how many DOM Timeline pages sample dynamic frames in parallel; static artifacts still use one page and are encoded as a one-second still video. Transparent pixels are composited over `#101010` by default; `background`, `crf`, `preset`, `ffmpegPath`, cancellation, and progress callbacks are configurable.

## Subtitle TTS

`Subtitle` and `Text role="subtitle"` nodes can enable speech by passing an empty `tts` object. Do not supply a manual `duration`; the synthesized audio determines it:

```tsx
<Subtitle
  id="voice"
  at="0f"
  content="This subtitle is synthesized and timed automatically."
  tts={{}}
  x={960}
  y={950}
  width={1600}
  height={120}
  layer={20}
  font="fonts/Inter-Bold.ttf"
  fontSize={52}
  lineHeight={1.2}
  color="#FFFFFF"
  align="center"
/>
```

`volume`, `reference`, and the legacy-compatible `style` field are optional. By default, an independent TTS service owns model and voice selection. Only an explicit `--tts-model` or `TTS_MODEL` makes the client validate a local model directory and send `modelPath` to that service. Bind a local service persistently with:

```bash
fourier tts bind --port 8765
```

## Scenes and Templates

Scene and Template directories also use `main.tsx`. A Scene default-exports `defineProject(...)`; a Template default-exports `defineTemplate(...)`:

```tsx
import { field } from "@fourier-video/sdk";
import {
  Canvas,
  defineTemplate,
  Project,
  Text,
  Timeline,
} from "@fourier-video/sdk/project";

export default defineTemplate({
  schema: {
    title: field.string(),
    duration: field.time({ default: "2s" }),
  },
  render: ({ title, duration }) => (
    <Project id="title-card" version="1.0" audioSampleRate={48_000}>
      <Canvas
        width={1920}
        height={1080}
        fps={30}
        background="#000000"
        colorSpace="sRGB"
      />
      <Timeline>
        <Text
          id="title"
          duration={duration}
          role="title"
          content={title}
          x={960}
          y={540}
          width={1400}
          height={200}
          layer={1}
          font="fonts/Inter.ttf"
          fontSize={96}
          lineHeight={1.1}
          color="#FFF"
          align="center"
        />
      </Timeline>
    </Project>
  ),
});
```

The parent passes values with `<Template props={{ title: "Hello" }} />`. The schema handles required and unknown fields, defaults, and type validation. Recursive Template cycles are rejected.

## HTTP API

Start the service:

```bash
bun run src/server.ts
```

The request body accepts an absolute project path or a path allowed by the server configuration:

```json
{
  "project": "/absolute/path/to/main.tsx",
  "output": "/tmp/output.mp4",
  "overwrite": true
}
```

The server, CLI, Preview, `renderProject`, and `validateProject` use the same TSX loader and Project Compiler.

## Rendering architecture

```text
main.tsx + local static imports
  -> Bun bundle with the SDK/React author runtime bound by the host
  -> SDK-branded JSX declaration
  -> Project Compiler
  -> ResolvedProject IR
  -> React/Motion/Shader visual preparation + TTS
  -> FFmpeg plan
  -> media output
```

The package dependency direction is `render-engine → core` plus the existing `render-engine → SDK` peer/runtime relationship. Core never imports the SDK package; render binds author-runtime imports through its local Core host. The SDK has no dependency on render-engine.

Scene and Template bundle content participates in the project fingerprint, and the rendering cache schema changes when entry-point semantics change. Resource scoping, node ordering, time anchors, cycle detection, TTS, and FFmpeg behavior remain centralized in the engine.

## Development and verification

```bash
bun install
bun run typecheck
bun test
bun run browser:check
bun run test:dom
```

Core owns the protocol/time/browser/timeline suites. When changing a render facade or shared artifact behavior, also run the corresponding commands from `../fourier-core`.

Run a real FFmpeg integration smoke test with:

```bash
RUN_FFMPEG_TESTS=1 bun test tests/ffmpeg.test.tsx
```

The benchmark tool also generates `main.tsx` projects:

```bash
fourier benchmark --resolutions 1080p --frames 12
```

For the complete authoring workflow, see the [Fourier Agent SDK Guide](../fourier-sdk/docs/AGENT_SDK_GUIDE.md).

### Subtitle recording packages

`fourier record-export main.tsx -o script.subtitle-record.zip` exports enabled narration across Scene/Template instances. Record it in the React Android app, then render with `fourier render main.tsx --recording-package voice.subtitle-record.zip -o out.mp4`, set `Project.recordingPackage`, or pass the package itself to `fourier render`. See [protocol and complete workflow](../docs/subtitle-record-v1.md).

Packages recompressed with macOS Finder are supported: known `.DS_Store` and AppleDouble (`._*`, including `__MACOSX/`) metadata entries are ignored after size and CRC validation. Keep `index.json` and `audio/` at the ZIP root. Duplicate paths, traversal paths, and missing or unindexed audio are still rejected.
