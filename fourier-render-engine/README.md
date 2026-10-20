# Fourier Render Engine

English | [简体中文](./README.zh-CN.md)

**Compile structured video projects into reliable deliverables.**

Fourier Render Engine is Fourier's deterministic execution layer. It loads an SDK-authored `main.tsx`, compiles branded JSX nodes into a `ResolvedProject`, prepares React, Motion, Shader, text, media, and TTS content, and uses FFmpeg to produce the final video. TSX is the declaration layer, not a separate browser rendering backend.

## Why Fourier Render Engine

- **Deterministic execution:** the host controls absolute time, random seeds, assets, and browser sampling so the same project can be rebuilt consistently.
- **Incremental rendering:** dependency fingerprints and layered caches reuse unchanged Scene/Template modules, artifact frames, prepared visuals, and TTS output, so a local edit does not restart all expensive work.
- **Efficient rendering:** independent visual preparation can run concurrently, shared browser runtimes avoid per-frame startup, static artifacts reuse one image, and FFmpeg consumes simple media layers directly when no DOM preparation is needed.
- **Structured rather than opaque:** Projects, Scenes, Templates, and nodes compile into one intermediate representation, allowing errors to point to a declaration or asset.
- **Designed for real projects:** modular timelines, bounded parallelism, cache integrity checks, and FFmpeg composition support long videos, repeated revisions, and batch production.
- **One set of semantics:** CLI, HTTP, Preview, and final Render share the compiler and visual runtime, reducing preview/export drift.
- **Agent-friendly operation:** `validate`, `inspect`, stable error codes, and `--ai` JSONL events support inspect-before-execute automation and precise diagnosis.

If all you need is a one-off, non-editable result, a general video model may be more direct. Fourier is a better fit when the video must remain editable, repeatable, batchable, component-based, and verifiable.

This package owns project execution, caching, TTS, Preview, CLI/HTTP, and project-level FFmpeg composition. Shared artifact compilation and deterministic DOM sampling come from [Fourier Core](../fourier-core/README.md). Use the [Fourier SDK](../fourier-sdk/README.md) to declare projects and build visual capabilities, [Fourier Tools](../fourier-tools/README.md) to prepare media, and [Fourier World](../fourier-world/README.md) to discover reusable visual resources.

## Incremental and efficient rendering

Fourier optimizes around the structure of the video project rather than treating every render as a new opaque job:

1. **Index content:** resolved project semantics, component imports (including CSS resources and Cubism textures), local assets, fonts, effect timing and render profiles determine content identity. A persistent file index reuses SHA-256 digests only while file identity, size, nanosecond mtime and ctime remain unchanged. Same-size edits and atomic file replacements invalidate the digest.
2. **Separate cache layers:** static text/SVG, React base visuals, Motion/Shader effects and raw/derived module units are cached independently. Moving a node does not regenerate its local animation; editing Motion can reuse its React base. Comments and formatting do not invalidate semantically unchanged modules.
3. **Compose continuously:** fixed two-second cuts, cached composition fragments, separate audio-track caches and the final concat pass have been removed. A missing Scene/Template is encoded once; an unchanged module reuses its complete media. Final audio and video are encoded in one continuous FFmpeg pass. Warm exports still encode the full timeline while reusing unchanged visual samples. Node, effect and child-module boundaries form in-memory dependency intervals only; they create no fragment files.
4. **Prepare independent work concurrently:** visual nodes and artifact sampling can use bounded concurrency and a shared browser runtime; one Chromium process is not launched for every node or frame.
5. **Keep the fast path simple:** Image and Video nodes without Motion or Shader go directly to FFmpeg, while only Text, React, Motion, and Shader content enters visual preparation.

The performance model depends on determinism. Cache entries include content hashes and render-profile information, are validated before use, and are rebuilt when their identity or integrity no longer matches. The result is faster iteration without silently accepting stale pixels.

This behavior is automatic in CLI, HTTP and `renderProject()`. Cache manifests validate the file set, size and SHA-256; unchanged cached media can reuse a verified digest through the same file index. Writes use staging plus atomic rename, corrupt entries rebuild individually, and source changes during generation prevent committing a stale key. Module cache keys include FFmpeg build, filter-thread settings, canvas and runtime identity; final encoder and quality settings apply on every export. A changed component or shared font can still invalidate all nodes that consume it; arbitrary component code cannot safely be assumed to affect only some frames.

Persistent caches live under `.render-cache/`: `visuals/v2`, `scenes`, `templates`, and a single `index/v2/index.sqlite`; renders no longer write `composition/v1`. File fingerprints and media deduplication records share the database, excluding temporary render paths. Valid legacy `index/v1` file digests migrate on use. Writes are transactional across processes and connections close after each operation. Missing or unusable indexes fall back to hashing source bytes. In-memory visual preparation uses temporary storage. `--ai` reports `composition/continuous` and `composition/summary`: `mode: "continuous"`, `persistentMedia: false`, `renderedFrames` equal to the timeline length, `reusedFrames: 0` and `audioReused: false`. Visual/module cache hits are reported separately. Run `bun run test:cache` for integrity, dependency intervals, real FFmpeg output and DOM reuse regressions.

New cache media with identical SHA-256 share disk storage through hard links within the project. Filesystems without hard-link support retain independent copies. Cache paths and integrity checks remain independent, and source assets/recordings are never linked into the cache. Full-length module instances reuse their raw media for all overflow policies; no redundant derived video is encoded. Cache manifests use compact JSON, while final output manifests retain their readable audit format.

Compact existing caches and remove retired composition media (stop renders using the old engine first):

```bash
fourier cache compact /path/to/project --dry-run
fourier cache compact /path/to/project
# Also accepts main.tsx and --ai for JSONL results.
```

Compaction removes complete retired `composition/v1` entries and their obsolete indexes, verifies other media hashes, deduplicates identical media, compacts manifests and migrates legacy indexes. Source assets, recordings, TTS, delivered outputs, staging, symlinks and unknown files are preserved. Reports distinguish logical size and allocated bytes; hard links count once. `removedCompositionEntries` and `removedCompositionBytes` report retired entries and their logical media bytes. Dry runs make no changes. Other visual/module caches are retained without a size cap. Library callers can use `compactRenderCache(projectPath, { dryRun, signal })`.

## Execution mode

Secure execution is enabled by default. For trusted local projects, set `FOURIER_SECURE_EXECUTION=0` before starting the CLI, HTTP server, or Fourier Cut:

```bash
FOURIER_SECURE_EXECUTION=0 bun run src/cli.ts validate /path/to/project/main.tsx
```

This runs project declarations and artifact inspection in native workers with the current user's permissions, bypassing the Chromium evaluator and its queue/time/CPU/memory limits. Source/import and wire-format checks, cancellation, and normal rendering remain active. HTTP job workers inherit the setting. `false` and `off` also disable it; unset the variable or use `1` to restore the default. DOM/Shader rendering still uses Chromium.

## Experimental FAST_RENDER

```bash
FAST_RENDER=1 FAST_RENDER_SPEED=8 fourier render main.tsx -o output.mp4
# Equivalent explicit options:
fourier render main.tsx -o output.mp4 --fast-render --fast-render-speed 8
```

`FAST_RENDER` is off by default. `FAST_RENDER_SPEED` controls the accelerated browser clock and defaults to `4`; it accepts a finite positive number. This is a clock multiplier, not a promise of the same end-to-end speedup. Higher values finish capture sooner but can skip more intermediate animation states. The output retains the project's resolution, FPS, frame count, duration and audio timeline.

Dynamic React layers use continuous PNG compositor capture with a real-time clock, instead of a deterministic seek/screenshot/check transaction for every output frame. Missed frames hold the previous captured image; the first and last frames are captured explicitly. PNG alpha is preserved. Motion/Shader inputs that require per-frame subject updates or video projections use a faster snapshot compatibility path. Static layers still reuse one image. Preview/testing remain deterministic.

The JS API and `POST /v1/render` accept `fastRender: true` and `fastRenderSpeed: 8`; `renderVisualArtifactVideo()` accepts the same options. Explicit values override the environment. Use `--no-fast-render` or `fastRender: false` to override an enabled environment switch. A server inherits these environment variables into render workers. Embedded browser media must support the selected playback rate.

Fast and deterministic output have separate visual/module caches; changing the clock multiplier also changes the fast cache identity. The render manifest records `renderMode` and `fastRenderSpeed`. When using libx264, the default fast preset is `ultrafast`, overridable with `--preset`; output size may increase. Speed benefits depend on DOM cost, encoding, cached content and project structure.

Run `bun run benchmark:fast --iterations 2` for a cold-cache, alternating-order comparison using the same encoder preset, with frame-count and duration verification. See [the benchmark instructions](benchmark/README.md).

## Parallel rendering

```bash
# A hyphenated variable name requires env in bash/zsh.
env 'FAST_RENDER-PARA=4' fourier render main.tsx -o output.mp4
# Combine four workers with the accelerated capture clock:
env 'FAST_RENDER-PARA=4' FAST_RENDER=1 FAST_RENDER_SPEED=8 fourier render main.tsx -o output.mp4
# Equivalent CLI option:
fourier render main.tsx -o output.mp4 --fast-render-para 4 --fast-render --fast-render-speed 8
```

`FAST_RENDER-PARA=n` accepts a positive safe integer and defaults to `1`, preserving the existing export scheduling. Values above `1` schedule independent nodes, Scene/Template modules and root visuals concurrently. The entire export shares `n` sampling pages and `n` encoder slots, including nested modules. Sampling and encoding overlap: dynamic React, ordinary Motion and Shader PNGs stream directly into lossless fragment encoders, removing intermediate PNG disk writes and reads. It is independent of `FAST_RENDER`: deterministic capture also supports parallel export. Static visuals still need only one sample, and cached visuals/modules do not occupy encoding workers. Fewer frames or missing visuals may need fewer workers. Explicit `domPages` and `frameConcurrency` can further reduce DOM concurrency; explicit parallel exports also use multiple isolated pages/renderers on Linux, while default exports retain the single-page container mode. `ffmpegThreads` continues to control each process's filter threads.

Deterministic sampling keeps absolute-time, resource readiness and animation-state checks. On macOS, prepared viewports use direct Chromium capture with fast lossless PNG compression; no intermediate animation states are skipped. The runtime profile revision invalidates affected older visual caches once.

Use `fastRenderParallel: 4` in `renderProject()`, `renderVisualArtifactVideo()` or `POST /v1/render`. Explicit options override the environment, including `1`. HTTP job workers inherit `FAST_RENDER-PARA`; timeline/preview runtimes only opt in through explicit runtime options. Diagnostics report requested/active workers, streamed frame ranges and the peak encoder count in `render/parallel`; output manifests record `fastRenderParallel`.

Continuous FAST_RENDER capture assigns absolute frame ranges to sampling workers, preserves exact endpoints and writes frames by their original index. Visual/module cache identity includes the clock multiplier and requested worker count even when fewer pages are available. Deterministic visual/module caches remain reusable across worker counts. Edits resample affected nodes and rebuild affected modules. Temporary visual stream files are removed after joining each node's media; final composition never uses fixed-duration fragments. Failure or cancellation stops and drains active workers before cleanup. The final file commits only after continuous encoding succeeds and source identity is rechecked.

Run `bun run benchmark:parallel --workers 1,4,8 --iterations 2` to compare cold multi-node throughput and warm-cache time, with output dimensions, frame count, duration and cache reuse checks.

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
