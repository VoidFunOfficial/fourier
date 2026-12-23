# Fourier Render Engine

[English](./README.md) | 简体中文

**把结构化视频工程稳定地编译成可交付结果。**

Fourier Render Engine 是 Fourier 的确定性执行层。它读取 SDK 声明的 `main.tsx`，将品牌 JSX 节点编译为 `ResolvedProject`，准备 React、Motion、Shader、文字、媒体和 TTS 内容，最后通过 FFmpeg 合成视频。TSX 是声明层，不是新的浏览器渲染后端。

## 为什么选择 Fourier Render Engine

- **确定性执行**：宿主控制绝对时间、随机种子、资源和浏览器采样，相同工程可以稳定重建。
- **增量渲染**：小型依赖索引与已校验的上次成片支持整片、仅音频及安全的局部编码包复用。
- **高效渲染**：按需采样使用有界内存与共享浏览器 runtime，普通媒体直接交给 FFmpeg。
- **结构化而非黑盒**：Project、Scene、Template 和节点会先编译成统一 IR，错误可以定位到具体声明与资源。
- **适合复杂工程**：模块化时间线、有界并发、缓存完整性校验与 FFmpeg 合成共同支撑长视频、反复修改和批量生产。
- **预览就是同一套语义**：CLI、HTTP、Preview 与正式 Render 复用编译器和视觉运行时，减少“预览正确、导出不同”的分叉。
- **Agent 友好**：`validate`、`inspect`、稳定错误码和 `--ai` JSONL 事件让自动化可以先检查、再执行、再诊断。

如果你只需要一次性的不可编辑视频结果，通用生成模型可能更直接；如果视频需要持续修改、批量生成、组件复用和可验证交付，Fourier 的工程化执行模型更合适。

本包负责工程执行、缓存、TTS、Preview、CLI/HTTP 与工程级 FFmpeg 合成。共用的 artifact 编译与确定性 DOM 采样来自 [Fourier Core](../fourier-core/README.md)。工程声明与视觉能力开发见 [Fourier SDK](../fourier-sdk/README.zh-CN.md)，素材处理见 [Fourier Tools](../fourier-tools/README.zh-CN.md)，组件发现见 [Fourier World](../fourier-world/README.zh-CN.md)。

## 增量渲染与存储

工程渲染只在 `.render-cache/index/v2/index.sqlite` 持久保存元数据。数据库上限为 **32 MiB／工程**，按 LRU 淘汰，记录 **30 天未使用**后过期。内容包括素材指纹、依赖关系、独立的画面／音频指纹、时间区间，以及上次成片的位置、SHA-256 和编码配置。不再保存媒体去重记录、视觉／模块 MOV、裁剪副本或 PNG 帧序列。TTS 与用户录音作为源素材保留。

| 修改情况 | 执行工作 |
| --- | --- |
| 内容和导出参数未变 | 校验后复制上次成片，无需采样和编码 |
| 仅音频变化，画面及时序未变 | 复制原视频流，重新处理音频 |
| 局部画面修改 | 将受影响区间扩展到已验证的闭合 GOP 边界，从原素材重绘这些区间，其余视频包直接复制 |
| 分辨率、帧率、编码器或全局画面身份变化 | 重绘全部受影响画面 |
| 上次成片缺失或校验失败 | 从原素材重新渲染 |

局部复用目前支持确定性模式的 libx264 H.264 MP4/MOV，要求旧成片由本引擎生成、使用闭合 GOP 且没有 B 帧，并通过编码配置与时间基准检查。新软件编码输出使用约一秒的闭合 GOP。提交前检查每个包的时间戳，并逐包校验复制区间的 SHA-256；重绘区间的 AVC 配置、尺寸、颜色信息及像素宽高比必须匹配旧成片。不兼容时回退完整重绘。硬件编码、MKV 与快速模式支持整片／仅音频复用，画面变化时目前完整重绘。任意组件代码或跨帧效果修改会使整个相关节点区间失效；这些依赖区间不会变成磁盘切片。

Scene/Template 保留组合关系，裁剪、循环、停帧保留操作参数。FFmpeg 通过带随机访问令牌的本机管道按需请求 RGBA/PNG 帧，整次导出共享浏览器 runtime。帧缓冲默认 **256 MiB**，在采样前预留额度，消费者读取结束后释放；有限的内存帧缓存也计入同一额度。达到上限即暂停采样，单帧及其处理缓冲超过上限时以 `FRAME_BUFFER_LIMIT` 失败。该上限只约束应用帧缓冲，不代表 Chromium 或 FFmpeg 整个进程的内存。

```bash
fourier render main.tsx -o output.mp4 --frame-buffer-mib 256
```

Library 和 HTTP 使用 `frameBufferBytes`，单位为字节。静态帧可在内存中复用；不含 Motion/Shader 的位图 Image／Video 直接由 FFmpeg 处理。取消或采样失败时关闭管道和页面并移除未完成的输出，原子提交前再次检查素材身份。导出期间旧成片与新输出会同时存在，属于输出空间，不计入缓存统计。没有有效旧成片时，索引无法恢复历史画面。

`composition/summary` 报告 `mode: streaming | output | video | partial`、`renderedFrames`、`reusedFrames`、`audioReused`、`frameBufferBytes`、`peakFrameBufferBytes` 以及 `persistentMedia: false`。`RenderResult.reuse` 对完整重绘使用 `rendered`。`--keep-temp` 只保留滤镜脚本与编译代码等诊断文件，不保留渲染中间媒体。用户显式请求的 Preview 图片仍作为预览输出保存。运行 `bun run test:cache` 验证索引限额、依赖身份、流式渲染和编码包复用。

清理历史可重建媒体前，先停止使用旧引擎的渲染进程：

```bash
fourier cache compact /path/to/project --dry-run
fourier cache compact /path/to/project
# 也接受 main.tsx 路径；--ai 输出 JSONL。
```

清理识别旧视觉、Scene/Template 和合成清单，校验所属媒体的路径、大小与 SHA-256 后逐文件删除。录音、TTS、成片、暂存内容、符号链接、未知文件及有歧义／损坏的条目保留，不递归删除 `.render-cache`。报告包括受管理数据的逻辑大小／分配块占用、`removedMediaEntries`、`removedMediaBytes`、`preservedFiles` 和 `skippedFiles`，硬链接的分配块只计算一次。`--dry-run` 不改动文件。Library 可调用 `compactRenderCache(projectPath, { dryRun, signal })`。

## 安全执行开关

安全执行默认开启。对于可信的本地工程，可以在启动 CLI、HTTP 服务或 Fourier Cut 前设置 `FOURIER_SECURE_EXECUTION=0`：

```bash
FOURIER_SECURE_EXECUTION=0 bun run src/cli.ts validate /path/to/project/main.tsx
```

关闭后，工程声明与组件检查改用本机 Worker，以当前用户权限执行，跳过 Chromium 安全执行器及其队列、超时、CPU/内存限制。源码/导入、数据格式校验和取消能力保留，HTTP 编译子进程会继承此设置。`false`、`off` 也可关闭（不区分大小写）；删除变量或设为 `1` 即恢复默认。DOM/Shader 画面渲染仍使用 Chromium。

## Preview 渲染方式

```bash
fourier render main.tsx -o output.mp4 --render-method preview
```

`renderProject()` 和 `POST /v1/render` 均接受 `renderMethod: "preview"`。Chromium 从已挂载的 SDK 组件取透明画面，默认按整数帧间隔每秒最多采样 10 次。24 fps 工程每 3 帧取一张，60 fps 工程每 6 帧取一张。FFmpeg 将采样画面保持到下一次更新，成片保留工程帧率、时长和音轨。短于采样间隔的组件动画可能跳过。普通视频素材和工程图层的 Transform 按原帧率合成。

需要更快的草稿时，加 `--preview-fps 5` 将采样上限降到每秒 5 次。API 对应 `previewFps: 5`。使用 libx264 时，preview 默认采用 `ultrafast`，可用 `--preset` 指定其他编码预设。

`--render-method` 还支持 `deterministic` 和 `fast`。显式方法优先于环境变量 `FAST_RENDER`。清单记录 `renderMode: "preview"`，DOM 快照使用独立的 `preview-canvas` profile，按渲染方式隔离成片复用。在本包目录运行 `bun run benchmark:fast --render-method preview --iterations 2` 可对比两轮冷启动导出。

## 实验性 FAST_RENDER

```bash
FAST_RENDER=1 FAST_RENDER_SPEED=8 fourier render main.tsx -o output.mp4
fourier render main.tsx -o output.mp4 --fast-render --fast-render-speed 8
```

`FAST_RENDER` 默认关闭。工程导出现在对所有生成图层按需使用快速截图路径，保留声明帧数与时间，避免连续捕获积压无界帧队列。该实验性路径减少同步检查，不提供确定性模式的保证。`FAST_RENDER_SPEED`（默认 `4`）继续设置浏览器播放倍率，不代表端到端提速倍率；静态帧在有限内存中复用。Preview/testing 保持确定性。

Library／HTTP 参数为 `fastRender` 和 `fastRenderSpeed`，显式参数覆盖环境配置；`--no-fast-render` 恢复确定性模式。快速模式、倍率和请求页面数参与成片复用身份及 manifest；未指定 preset 时，快速模式的 libx264 默认使用 `ultrafast`。Core 单独导出 artifact 的 `renderVisualArtifactVideo()` 保留自己的捕获实现，与工程导出分开。

## 并行渲染

继续接受 `FAST_RENDER-PARA=n`、`--fast-render-para n` 和 `fastRenderParallel: n`，默认 `1`。工程导出中，它们控制共享 runtime 的驻留页面数量（还受 `domPages` 约束），不再启动独立的中间媒体编码器。帧请求及依赖的 Motion/Shader 步骤在共享缓冲预算下串行处理，同时 FFmpeg 消费流；不生成节点分片和并行磁盘缓存。`frameConcurrency` 为兼容旧调用保留，但不提高流式采样并发数。`ffmpegThreads` 仍控制 FFmpeg 滤镜线程。

确定性采样保留绝对时间、资源就绪与状态检查。增加驻留页面可以减少组件页面的反复打开，不承诺按比例提速。manifest 记录请求的 `fastRenderParallel`，`composition/summary` 记录实际重绘／复用帧数及帧缓冲峰值。`bun run benchmark:parallel --workers 1,4 --iterations 2` 比较页面容量，并验证冷导出与整片复用的热导出。

## macOS / Apple Silicon 合成

工程导出默认保留 libx264 及原有 CRF/preset，合成滤镜优化自动生效。在 M5 Pro 的多层样例中，优化后的软件编码与硬件编码速度接近，4K 下软件更快，因此不默认切换编码器。选择 `videoEncoder: "auto"` 后，Apple Silicon 会尝试 VideoToolbox H.264，其他平台使用 libx264。硬件会话不可用时自动回退并记录诊断；显式要求硬件时失败会直接报告。奇数宽高在 auto 下使用 libx264，保留原始尺寸。此设置独立于 `FAST_RENDER`，不跳过合成帧。

```bash
# 默认使用优化后的软件合成
fourier render main.tsx -o output.mp4
# 自动尝试硬件，并在不可用时回退（可与 FAST_RENDER 一起使用）
FOURIER_VIDEO_ENCODER=auto fourier render main.tsx -o output.mp4
# 显式使用 M 系列芯片的硬件编码，质量越高文件通常越大
fourier render main.tsx -o output.mp4 --video-encoder h264_videotoolbox --video-quality 80
# 固定使用 x264
FOURIER_VIDEO_ENCODER=libx264 fourier render main.tsx -o output.mp4
```

`--video-quality` / `videoQuality` 为 VideoToolbox 独立的 1—100 质量刻度，默认 75，不能与 x264 CRF 等同。`auto` 下显式设置 `--crf` 或 `--preset` 会选择 libx264；强制硬件编码时不能同时传这两个软件参数。硬件编码与软件编码的画质、压缩率不同，模块中间文件仍保留 qtrle 透明通道。

固定透明度使用 alpha 查表，普通视频减少 RGB/YUV 往返转换，正常混合的 Scene/Template 直接合成到父画布。Apple Silicon 的普通滤镜链默认 8 个线程；仍包含逐像素表达式的链路保留 FFmpeg 自动线程数。可通过 `--ffmpeg-threads` / `ffmpegThreads` 或 `FOURIER_FFMPEG_THREADS` 覆盖（0 表示 FFmpeg 自动选择）。JS `renderProject()` 与 `POST /v1/render` 支持 `videoEncoder`、`videoQuality`、`ffmpegThreads`，HTTP worker 继承两个 `FOURIER_` 环境变量；显式选项优先。这些选项针对工程合成，独立 artifact 导出接口仍使用原有编码参数。

运行 `bun run benchmark:ffmpeg --directory /tmp/fourier-ffmpeg-benchmark --iterations 3` 可单独测合成阶段；`--scale 2` 使用 4K。报告验证尺寸、帧数、帧率、视频及音频时长，并分别列出滤镜优化和硬件编码收益。

## 工程入口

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

可用节点：`Project`、`Canvas`、`Timeline`、`Group`、`Video`、`Audio`、`Image`、`Text`、`Subtitle`、`ReactLayer`、`Scene`、`Template`、`Motion`、`Shader`、`Transform`。

所有视觉宿主都可从工程 `shaders/` 声明任意多个 Shader 修饰。执行顺序固定为 Motion → Shader → Transform；Shader 按 `layer` 升序、同层按声明顺序。每个 pass 保持宿主尺寸，`fill="none"` 的非活动区透传上一张画面。

声明使用原生值：

- `content` 是字符串；`props`、`tts`、`keyframes` 是对象。
- `audio`、`enabled`、`loop` 等是 boolean。
- `after`/`with` 使用裸节点 ID。
- 媒体或模块裁切使用 `sourceIn`/`sourceOut`。
- Artifact 导出名使用 `exportName`。
- 时间支持 `30f`、`1s`、`500ms` 和 SDK `TimeValue`。

## CLI

```bash
bun run src/cli.ts validate /path/to/project/main.tsx
bun run src/cli.ts inspect /path/to/project/main.tsx
bun run src/cli.ts preview /path/to/project/main.tsx \
  --output /tmp/preview.png \
  --anchor 1s --range-start 0s --range-end 2s
bun run src/cli.ts render /path/to/project/main.tsx \
  --output /tmp/output.mp4 \
  --overwrite
```

全局安装后把 `bun run src/cli.ts` 替换为 `fourier`。`--ai` 输出稳定 JSONL 事件，适合自动化调用：

```bash
fourier --ai inspect /path/to/project/main.tsx
fourier --ai render /path/to/project/main.tsx -o /tmp/output.mp4
```

非 `main.tsx` 入口会返回 `UNSUPPORTED_PROJECT_ENTRY`。

## Artifact MP4 API

组件发布工具可以直接渲染一个已编译的 React 或 Motion artifact，不需要把它包装成视频工程。`renderVisualArtifactVideo` 是 Core 实现的兼容 facade，会驱动同一条确定性 DOM timeline，采样全部帧，再由 FFmpeg 编码为浏览器兼容的 H.264/yuv420p MP4：

```ts
import { renderVisualArtifactVideo } from "@fourier-video/render-engine";

const result = await renderVisualArtifactVideo(
  { entryPath: "/absolute/path/to/MetricPanel.tsx" },
  { output: "/tmp/MetricPanel.mp4", overwrite: true },
);

console.log(result.sha256, result.totalFrames);
```

动态 artifact 保留声明的帧数和帧率；静态 artifact 会编码为 1 秒静帧视频。透明像素默认合成到 `#101010` 背景，也可以配置 `background`、`crf`、`preset`、`ffmpegPath`、取消信号和进度回调。

## 字幕 TTS

`Subtitle` 和 `role="subtitle"` 的 `Text` 可以通过空的 `tts` 对象启用配音，
不需要传入风格提示词，也不要手工声明 `duration`：

```tsx
<Subtitle
  id="voice"
  at="0f"
  content="这段字幕会自动生成配音并匹配时长"
  tts={{}}
  x={960}
  y={950}
  width={1600}
  height={120}
  layer={20}
  font="fonts/SourceHanSansSC-Bold.otf"
  fontSize={52}
  lineHeight={1.2}
  color="#FFFFFF"
  align="center"
/>
```

`volume`、`reference` 和兼容旧服务的 `style` 都是可选字段。默认由独立 TTS
服务选择模型和音色；只有显式设置 `--tts-model`/`TTS_MODEL` 时，客户端才校验模型目录并把
`modelPath` 发送给服务。通过 `fourier tts bind --port 8765` 可以持久绑定本机服务。

## Scene 与 Template

Scene 和 Template 目录同样只发现 `main.tsx`。Scene 默认导出 `defineProject(...)`；Template 默认导出 `defineTemplate(...)`：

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
      <Canvas width={1920} height={1080} fps={30} background="#000000" colorSpace="sRGB" />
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

父工程通过 `<Template props={{ title: "Hello" }} />` 传值。schema 负责必填、未知字段、默认值和类型校验，递归 Template 循环会被拒绝。

## HTTP API

启动服务：

```bash
bun run src/server.ts
```

请求体中的 `project` 传绝对或允许的工程路径：

```json
{
  "project": "/absolute/path/to/main.tsx",
  "output": "/tmp/output.mp4",
  "overwrite": true
}
```

服务端、CLI、preview、`renderProject` 与 `validateProject` 共用同一个 TSX loader 和 Project Compiler。

## 渲染架构

```text
main.tsx + local static imports
  -> Bun bundle（绑定 SDK/React author runtime）
  -> SDK branded JSX declaration
  -> Project Compiler
  -> ResolvedProject IR
  -> React/Motion/Shader visual preparation + TTS
  -> FFmpeg plan
  -> media output
```

Scene/Template bundle 内容纳入工程指纹；渲染缓存 schema 会随入口语义变更。资源作用域、节点顺序、时间锚点、循环检测、TTS 与 FFmpeg 行为仍由现有引擎实现。

## 开发与验证

```bash
bun install
bun run typecheck
bun test
bun run browser:check
bun run test:dom
```

真实 FFmpeg 集成冒烟：

```bash
RUN_FFMPEG_TESTS=1 bun test tests/ffmpeg.test.tsx
```

基准工具也生成 `main.tsx` 工程：

```bash
fourier benchmark --resolutions 1080p --frames 12
```

更完整的创作说明见 [Fourier Agent SDK 操作手册](../fourier-sdk/docs/AGENT_SDK_GUIDE.md)。
