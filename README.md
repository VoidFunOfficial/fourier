<p align="center">
  <img src="./fourier-icon.png" alt="Fourier icon" width="168" />
</p>

<h1 align="center">Fourier</h1>

<p align="center">A video framework for AI agents and developers.</p>

<p align="center">English · <a href="./README.zh-CN.md">简体中文</a></p>

Fourier lets you build videos with TypeScript, React, and reusable visual components. A `main.tsx` file brings together scenes, animation, images, and audio; the Render Engine compiles the project and produces a video with FFmpeg.

The source stays editable. Change the copy in one scene, adjust a component's props, or replace an asset, then preview and render the result. Fourier is intended for motion graphics, product demos, explainers, UI animation, and data-driven videos.

## Demo

<div align="center">
  <video src="./ad.mp4" controls playsinline preload="metadata" width="100%">
    Use the link below to watch the video if embedded playback is unavailable.
  </video>
</div>

<p align="center"><a href="./ad.mp4">Watch or download the demo</a> · <a href="./ad-zh.mp4">Chinese version</a></p>

The demo was made with Fourier. Its [English project](./fourier-ad/main.tsx) and [Chinese project](./fourier-ad-zh/main.tsx) show how scenes, components, music, and sound effects fit together. The [project guide](./fourier-ad/README.md) explains the layout and render commands.

## Working with Fourier

- **Component-driven projects.** Put layout and visual behavior in React, Motion, Shader, or Three.js components. Compose them into Scenes and Templates, and reuse them across videos.
- **Agent-native animation.** Agents work with TSX, CSS, and Motion-style APIs. Typed props, schemas, and component metadata describe what can be configured. Fourier supplies the animation clock and samples each requested time, including out-of-order seeks.
- **Incremental rendering.** The renderer fingerprints source, dependencies, assets, timing, and render settings. It can reuse unchanged Scene/Template output, prepared visuals, and TTS audio from cache. A local edit still needs final composition, but unrelated preparation work can be reused.
- **Parallel preparation.** Independent visual work can run with bounded concurrency. Browser runtimes are shared, and static components can reuse a single sampled image.
- **Inspect before rendering.** The CLI provides `validate`, `inspect`, and PNG previews. `--ai` emits JSONL events with structured progress and errors for automation.

Keep assets local and drive animation from Fourier's absolute time. Wall-clock time, unseeded randomness, and state accumulated from previous frames make seeking and cache reuse unreliable. See the [Agent SDK guide](./fourier-sdk/docs/AGENT_SDK_GUIDE.md) for the authoring rules.

## Quick start

You need [Bun](https://bun.sh/) `>= 1.3`, FFmpeg and ffprobe on your `PATH`, and Playwright's Chromium for DOM rendering. Python and model weights are only needed for the separate [media tools](./fourier-tools/README.md).

### 1. Get the repository

```bash
git clone https://github.com/VoidFunOfficial/fourier.git
cd fourier
```

If Bun or FFmpeg is missing, run the installer from this directory.

On macOS or Linux:

```bash
bash install.sh --lang en
```

On Windows, in PowerShell:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Lang en
```

The scripts install missing runtimes, install the published SDK and Render Engine globally, and download Chromium. macOS uses Homebrew for FFmpeg; Linux uses the system package manager and may require `sudo`; Windows uses `winget`. If `winget` is missing, install or update App Installer first. Reopen your terminal if newly installed commands are not on `PATH`.

For browser-based development, the project is also available on [CNB](https://cnb.cool/voidfun/fourier).

### 2. Install workspace dependencies

Run these from the repository root, even if you used the installer. The global CLI uses published packages; the commands below use this checkout's source.

```bash
bun install
bunx playwright install chromium
```

On Linux, use `bunx playwright install --with-deps chromium` to install Chromium's system dependencies as well.

Check the CLI entry points:

```bash
bun run fourier-render-engine/src/cli.ts --version
bun run fourier-sdk/src/cli.ts --help
```

### 3. Render a small project

Create a directory and copy the included logo into it:

```bash
mkdir hello
cp fourier-icon.png hello/fourier-icon.png
```

Save the following as `hello/main.tsx`. It displays the logo for two seconds at 1280 × 720, 30 fps, using only the included image.

```tsx
import {
  Canvas,
  defineProject,
  Image,
  Project,
  Timeline,
} from "@fourier-video/sdk/project";

export default defineProject(
  <Project id="hello" version="1.0" audioSampleRate={48_000}>
    <Canvas
      width={1280}
      height={720}
      fps={30}
      background="#101010"
      colorSpace="sRGB"
    />
    <Timeline>
      <Image
        id="logo"
        at="0f"
        duration="2s"
        src="fourier-icon.png"
        fit="contain"
        x={640}
        y={360}
        width={320}
        height={320}
        layer={1}
      />
    </Timeline>
  </Project>,
);
```

Validate and render from the repository root:

```bash
bun run fourier-render-engine/src/cli.ts validate hello/main.tsx
bun run fourier-render-engine/src/cli.ts render hello/main.tsx --output hello/output.mp4 --overwrite
```

The output is `hello/output.mp4`. Asset paths are relative to the project directory, and the entry file must be named `main.tsx`.

For animation, open the SDK's [ColorWipe example](./fourier-sdk/example/ColorWipe.tsx) in the component preview:

```bash
bun run fourier-sdk/src/cli.ts preview fourier-sdk/example/ColorWipe.tsx --open
```

The [SDK README](./fourier-sdk/README.md) covers component authoring and Motion. For a complete composition, start with [Fourier Ad](./fourier-ad/README.md).

## Packages and documentation

| Package | What it does | Documentation |
| --- | --- | --- |
| `@fourier-video/sdk` | Project declarations, React/Motion/Shader components, Three.js, local previews, and component tests | [SDK](./fourier-sdk/README.md) · [API](./fourier-sdk/docs/API.md) |
| `@fourier-video/render-engine` | Project compilation, caching, visual preparation, TTS integration, and FFmpeg composition | [CLI and HTTP API](./fourier-render-engine/README.md) |
| `@fourier-video/core` | Shared artifact compilation and deterministic timeline sampling used by the SDK and renderer | [Core](./fourier-core/README.md) |
| Fourier Tools | HTTP adapters for media processing, including matting, upscaling, transcription, and speech synthesis | [Tools](./fourier-tools/README.md) |

Core, Render Engine, and SDK are the three packages in the root workspace. They have separate versions; check their [Core](./fourier-core/package.json), [Render Engine](./fourier-render-engine/package.json), and [SDK](./fourier-sdk/package.json) manifests for the versions in this checkout. Video and component authors normally import from the SDK.

The SDK also includes Fourier World search, install, and publish commands. See the [World publishing guide](./fourier-sdk/docs/PUBLISHING.md) for the package format and service workflow. The World service source is not included in this repository.

## Development

From the repository root:

```bash
bun run typecheck
bun run test:core
bun run test:sdk
bun run test:dom
```

DOM tests require Chromium. Tests that also encode video can be run with `bun run test:integration` and require FFmpeg. See the [SDK development guide](./fourier-sdk/docs/DEVELOPMENT.md) for component constraints and testing details. Tools has its own Python dependencies and tests.

`bun install` also installs Git pre-commit hooks that check staged files with Biome and ruff, run the typecheck, and reject new files over 5 MiB. Run `bun run lint` for the whole TypeScript codebase. Formatting is checked only on files you change; format a file with `bunx biome check --write <file>`. [AGENTS.md](./AGENTS.md) lists every build, test and run command, and CI runs the same checks.

The standalone Fourier Agent has not been released. Multimodal video understanding and automatic editing are planned work; the current public workflow is to author projects with the SDK and run them through the renderer.

## License

The Core, Render Engine, and SDK package manifests declare the MIT license. Refer to the respective license and attribution information for third-party tools, fonts, and example media.
