<p align="center">
  <img src="./fourier-icon.png" alt="Fourier 图标" width="168" />
</p>

<h1 align="center">Fourier</h1>

<p align="center">面向 AI Agent 和开发者的视频创作框架。</p>

<p align="center"><a href="./README.md">English</a> · 简体中文</p>

Fourier 用 TypeScript、React 和可复用组件来制作视频。你在 `main.tsx` 中组织场景、动画、图片和音频，Render Engine 负责编译工程，再通过 FFmpeg 输出视频。

视频的源代码可以继续修改：改一段文案、调整一个组件的参数，或替换一张图片，再预览和渲染。Fourier 主要用于 MG 动画、产品演示、讲解视频、UI 动效和数据驱动视频。

## 示例视频

<div align="center">
  <video src="./ad-zh.mp4" controls playsinline preload="metadata" width="100%">
    如果无法直接播放，请使用下方链接观看。
  </video>
</div>

<p align="center"><a href="./ad-zh.mp4">播放或下载示例视频</a> · <a href="./ad.mp4">英文版</a></p>

这支视频使用 Fourier 制作。[中文工程](./fourier-ad-zh/main.tsx)和[英文工程](./fourier-ad/main.tsx)展示了场景、组件、配乐和音效的组合方式。[工程说明](./fourier-ad/README.zh-CN.md)介绍了目录结构和渲染命令。

## 用 Fourier 制作视频

- **组件驱动。** 用 React、Motion、Shader 或 Three.js 组件封装布局和视觉效果，再组合成 Scene 和 Template，在不同视频中复用。
- **面向 Agent 的动画接口。** Agent 使用熟悉的 TSX、CSS 和 Motion 风格 API；类型、schema 和组件元数据描述可配置的参数。Fourier 提供动画时钟，按指定时间采样，也支持乱序跳转。
- **增量渲染。** 渲染器为源码、依赖、素材、时间和渲染配置建立指纹，复用未变化的 Scene/Template 输出、已准备的画面和 TTS 音频。局部修改仍需最终合成，但不相关的准备工作可以使用缓存。
- **并行准备。** 独立的视觉任务可以在并发上限内执行，共享浏览器运行时；静态组件可以只采样一张图片，再按时长复用。
- **先检查，再渲染。** CLI 提供 `validate`、`inspect` 和 PNG 预览；加上 `--ai` 可输出 JSONL 格式的进度和错误，供 Agent 或脚本处理。

素材保存在工程内，动画由 Fourier 的绝对时间驱动。系统时钟、无种子随机数和依赖上一帧的状态累加，会让跳转和缓存复用失去可靠依据。具体约束见 [Agent SDK 操作手册](./fourier-sdk/docs/AGENT_SDK_GUIDE.md)。

## 快速开始

需要 [Bun](https://bun.sh/) `>= 1.3`、可从 `PATH` 调用的 FFmpeg 和 ffprobe，以及用于 DOM 渲染的 Playwright Chromium。Python 和模型权重只在使用独立的[素材工具](./fourier-tools/README.zh-CN.md)时需要。

### 1. 获取仓库

```bash
git clone https://github.com/VoidFunOfficial/fourier.git
cd fourier
```

如果还没有 Bun 或 FFmpeg，在这个目录运行安装脚本。

macOS 或 Linux：

```bash
bash install.sh --lang zh
```

Windows PowerShell：

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Lang zh
```

脚本会安装缺失的运行环境、全局安装已发布的 SDK 和 Render Engine，并下载 Chromium。macOS 通过 Homebrew 安装 FFmpeg；Linux 使用系统包管理器，可能需要 `sudo`；Windows 使用 `winget`。如果缺少 `winget`，请先安装或更新“应用安装程序”。安装后找不到命令时，重新打开终端以加载新的 `PATH`。

也可以在 [CNB](https://cnb.cool/voidfun/fourier) 上通过浏览器开发。

### 2. 安装工作区依赖

无论是否运行过安装脚本，都需要在仓库根目录执行下面的命令。全局 CLI 使用已发布的包；下面的命令使用当前仓库的源码。

```bash
bun install
bunx playwright install chromium
```

Linux 下可改用 `bunx playwright install --with-deps chromium`，同时安装 Chromium 所需的系统依赖。

检查 CLI 入口：

```bash
bun run fourier-render-engine/src/cli.ts --version
bun run fourier-sdk/src/cli.ts --help
```

### 3. 渲染一个小工程

新建目录，把仓库自带的图标复制进去：

```bash
mkdir hello
cp fourier-icon.png hello/fourier-icon.png
```

将下面的代码保存为 `hello/main.tsx`。它以 1280 × 720、30 fps 显示图标两秒，不需要音频或外部服务。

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

在仓库根目录校验并渲染：

```bash
bun run fourier-render-engine/src/cli.ts validate hello/main.tsx
bun run fourier-render-engine/src/cli.ts render hello/main.tsx --output hello/output.mp4 --overwrite
```

输出文件是 `hello/output.mp4`。素材路径相对于工程目录解析，工程入口必须命名为 `main.tsx`。

想看动画，可以打开 SDK 的 [ColorWipe 示例](./fourier-sdk/example/ColorWipe.tsx)：

```bash
bun run fourier-sdk/src/cli.ts preview fourier-sdk/example/ColorWipe.tsx --open
```

[SDK README](./fourier-sdk/README.zh-CN.md)介绍组件和 Motion 的写法；完整视频的编排可以参考 [Fourier Ad](./fourier-ad/README.zh-CN.md)。

## 包与文档

| 包 | 用途 | 文档 |
| --- | --- | --- |
| `@fourier-video/sdk` | 工程声明、React/Motion/Shader 组件、Three.js、本地预览和组件测试 | [SDK](./fourier-sdk/README.zh-CN.md) · [API](./fourier-sdk/docs/API.md) |
| `@fourier-video/render-engine` | 工程编译、缓存、视觉准备、TTS 接入和 FFmpeg 合成 | [CLI 与 HTTP API](./fourier-render-engine/README.zh-CN.md) |
| `@fourier-video/core` | SDK 和渲染器共用的 artifact 编译与确定性时间线采样 | [Core](./fourier-core/README.md) |
| Fourier Tools | 抠图、超分、转录、语音合成等素材处理能力的 HTTP 接口 | [Tools](./fourier-tools/README.zh-CN.md) |

Core、Render Engine 和 SDK 是根工作区的三个包，版本独立维护。当前源码版本以 [Core](./fourier-core/package.json)、[Render Engine](./fourier-render-engine/package.json) 和 [SDK](./fourier-sdk/package.json) 的包配置为准。编写视频和组件通常只需从 SDK 导入接口。

SDK 还提供 Fourier World 的搜索、安装和发布命令。包格式及服务使用流程见 [World 发布规范](./fourier-sdk/docs/PUBLISHING.md)。本仓库不包含 World 服务端源码。

## 开发

在仓库根目录运行：

```bash
bun run typecheck
bun run test:core
bun run test:sdk
bun run test:dom
```

DOM 测试需要 Chromium。包含视频编码的测试使用 `bun run test:integration`，还需要 FFmpeg。组件约束和测试方式见 [SDK 开发规范](./fourier-sdk/docs/DEVELOPMENT.md)。Tools 的 Python 依赖和测试单独维护。

`bun install` 会同时安装 Git pre-commit 钩子：用 Biome 和 ruff 检查暂存文件、运行类型检查，并拒绝新增超过 5 MiB 的文件。`bun run lint` 检查全部 TypeScript 代码。格式只检查你改动的文件，可用 `bunx biome check --write <文件>` 格式化。所有构建、测试和运行命令见 [AGENTS.md](./AGENTS.md)，CI 运行同样的检查。

独立的 Fourier Agent 尚未发布。多模态视频理解和自动剪辑属于后续计划；当前公开流程是通过 SDK 编写工程，再交给渲染器执行。

## 许可

Core、Render Engine 和 SDK 的包配置均标注为 MIT。第三方工具、字体和示例素材的许可与署名信息，请查阅各自的说明。
