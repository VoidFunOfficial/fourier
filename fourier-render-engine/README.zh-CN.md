# Fourier Render Engine

[English](./README.md) | 简体中文

**把结构化视频工程稳定地编译成可交付结果。**

Fourier Render Engine 是 Fourier 的确定性执行层。它读取 SDK 声明的 `main.tsx`，将品牌 JSX 节点编译为 `ResolvedProject`，准备 React、Motion、Shader、文字、媒体和 TTS 内容，最后通过 FFmpeg 合成视频。TSX 是声明层，不是新的浏览器渲染后端。

## 为什么选择 Fourier Render Engine

- **确定性执行**：宿主控制绝对时间、随机种子、资源和浏览器采样，相同工程可以稳定重建。
- **增量渲染**：依赖指纹与分层缓存会复用未变化的 Scene/Template 模块、artifact 帧、已准备视觉结果和 TTS 输出，因此局部修改不必从头执行全部高成本工作。
- **高效渲染**：独立视觉任务可以并发准备，共享浏览器 runtime 避免逐帧启动，静态 artifact 只生成一张图片，没有 DOM 处理需求的普通媒体则直接交给 FFmpeg。
- **结构化而非黑盒**：Project、Scene、Template 和节点会先编译成统一 IR，错误可以定位到具体声明与资源。
- **适合复杂工程**：模块化时间线、有界并发、缓存完整性校验与 FFmpeg 合成共同支撑长视频、反复修改和批量生产。
- **预览就是同一套语义**：CLI、HTTP、Preview 与正式 Render 复用编译器和视觉运行时，减少“预览正确、导出不同”的分叉。
- **Agent 友好**：`validate`、`inspect`、稳定错误码和 `--ai` JSONL 事件让自动化可以先检查、再执行、再诊断。

如果你只需要一次性的不可编辑视频结果，通用生成模型可能更直接；如果视频需要持续修改、批量生成、组件复用和可验证交付，Fourier 的工程化执行模型更合适。

本包负责工程执行、缓存、TTS、Preview、CLI/HTTP 与工程级 FFmpeg 合成。共用的 artifact 编译与确定性 DOM 采样来自 [Fourier Core](../fourier-core/README.md)。工程声明与视觉能力开发见 [Fourier SDK](../fourier-sdk/README.zh-CN.md)，素材处理见 [Fourier Tools](../fourier-tools/README.zh-CN.md)，组件发现见 [Fourier World](../fourier-world/README.zh-CN.md)。

## 增量渲染与高效渲染

Fourier 围绕视频工程的结构做优化，而不是把每次渲染都当成一个全新的黑盒任务：

1. **建立内容索引**：缓存依据编译后的工程语义、组件递归依赖（含 CSS 资源与 Cubism 纹理）、素材、字体、效果时间及渲染配置计算身份。持久文件索引在文件身份、大小、纳秒级 mtime/ctime 均未变化时复用 SHA-256；同大小编辑、恢复 mtime 和原子替换也会触发重新计算。
2. **细分缓存层**：静态文字/SVG、React 底图、Motion/Shader 效果、模块原始/派生单元分别缓存。移动节点不重生成局部动画，修改 Motion 可复用 React 底图；仅调整工程源码注释或格式，不会让语义未变的模块缓存失效。
3. **连续合成输出**：已移除固定两秒切段、分片媒体缓存、独立音轨缓存和最终码流拼接。Scene/Template 缓存未命中时连续编码一次，缓存命中时直接复用完整模块；最终输出的音视频通过一次连续 FFmpeg 编码生成。热缓存导出仍需编码整条时间线，但无需重新采样未变化的视觉节点。节点、效果及子模块边界只形成内存中的依赖区间，不产生分片文件。
4. **并发准备独立任务**：视觉节点和 artifact 采样使用有界并发与共享浏览器 runtime，不会为每个节点或每一帧重新启动 Chromium。
5. **保持快速路径简单**：没有 Motion/Shader 的 Image 和 Video 直接交给 FFmpeg，只有 Text、React、Motion 与 Shader 内容进入视觉准备阶段。

这套性能模型建立在确定性之上。缓存条目包含内容哈希与渲染配置信息，使用前会校验，身份或完整性不匹配时会重新构建，从而在加速迭代的同时避免悄悄复用过期像素。

CLI、HTTP 和 `renderProject()` 自动使用以上机制。缓存校验覆盖文件集合、大小和 SHA-256；已验证且文件身份未变化的缓存媒体也可通过索引复用摘要。写入使用 staging + 原子 rename，损坏条目单独重建，生成期间素材变化会阻止提交旧键。模块缓存键还覆盖 FFmpeg 构建版本、滤镜线程配置、画布及运行时身份；最终编码器与质量参数每次导出时直接应用。修改组件或共享字体仍可能使所有使用者失效，因为任意组件代码不能安全地假定只影响局部帧。

持久数据位于 `.render-cache/` 下的 `visuals/v2`、`scenes`、`templates` 和单个 `index/v2/index.sqlite`，不再写入 `composition/v1`。文件指纹及媒体去重索引共用数据库，不为每个文件生成 JSON，也不记录渲染暂存路径。有效的旧 `index/v1` 文件摘要在读取时迁移；跨进程写入使用事务，每次操作后关闭连接。索引缺失或不可用时重新计算素材摘要。内存工程的视觉准备使用临时目录。`--ai` 通过 `composition/continuous` 和 `composition/summary` 报告连续编码；summary 的 `mode` 为 `continuous`、`persistentMedia` 为 `false`，`renderedFrames` 是整条时间线帧数，`reusedFrames` 为 `0`、`audioReused` 为 `false`。节点和模块命中由各自的 cache-hit 事件报告。运行 `bun run test:cache` 可执行缓存完整性、依赖区间、真实 FFmpeg 输出和 DOM 复用回归。

新缓存中 SHA-256 完全相同的媒体通过硬链接共用磁盘空间，不支持硬链接的文件系统保留独立副本。各条目的路径与完整性检查保留，原始素材和录音不参与硬链接。完整使用模块时，各种 overflow 策略均直接复用 raw 媒体，避免重复编码派生视频。缓存 manifest 使用紧凑 JSON；成片 manifest 保留便于审计的可读格式。

整理已积累的缓存并移除已停用的合成分片和音轨（先停止使用旧引擎的渲染进程）：

```bash
fourier cache compact /path/to/project --dry-run
fourier cache compact /path/to/project
# 也接受 main.tsx 路径；--ai 输出 JSONL。
```

整理会移除已停用且文件集合完整的 `composition/v1` 条目及旧合成索引，校验其他媒体哈希、合并相同媒体的存储、压缩已知 manifest、合并旧索引并移除过时摘要。原始素材、录音、TTS、成片、暂存目录、符号链接及未知文件保留。报告分别统计逻辑大小和实际占用，硬链接只计算一次；`removedCompositionEntries` 和 `removedCompositionBytes` 报告移除数量和媒体逻辑大小。`--dry-run` 只报告，不改动文件。其余视觉/模块缓存保留且不设置容量上限。Library 可调用 `compactRenderCache(projectPath, { dryRun, signal })`。

## 安全执行开关

安全执行默认开启。对于可信的本地工程，可以在启动 CLI、HTTP 服务或 Fourier Cut 前设置 `FOURIER_SECURE_EXECUTION=0`：

```bash
FOURIER_SECURE_EXECUTION=0 bun run src/cli.ts validate /path/to/project/main.tsx
```

关闭后，工程声明与组件检查改用本机 Worker，以当前用户权限执行，跳过 Chromium 安全执行器及其队列、超时、CPU/内存限制。源码/导入、数据格式校验和取消能力保留，HTTP 编译子进程会继承此设置。`false`、`off` 也可关闭（不区分大小写）；删除变量或设为 `1` 即恢复默认。DOM/Shader 画面渲染仍使用 Chromium。

## 实验性 FAST_RENDER

```bash
FAST_RENDER=1 FAST_RENDER_SPEED=8 fourier render main.tsx -o output.mp4
# 等价的显式参数：
fourier render main.tsx -o output.mp4 --fast-render --fast-render-speed 8
```

`FAST_RENDER` 默认关闭。`FAST_RENDER_SPEED` 控制浏览器渲染时钟，默认 `4`，接受有限正数。这是时钟倍率，不代表完整导出一定获得相同倍率的提速。调高后捕获更快，但可能跳过更多动画中间状态。输出保持工程的分辨率、帧率、帧数、时长与音频时间线。

动态 React 图层使用加速时钟与 PNG 连续捕获，不再为每个输出帧执行确定性定位、截图及漂移检查。漏帧沿用上一张捕获画面，首尾帧显式捕获，透明通道保留。需要逐帧更新宿主素材或计算视频投影的 Motion/Shader 使用减少同步等待的截图兼容路径；静态图层仍复用单张图片。Preview/testing 保持确定性。

JS API 与 `POST /v1/render` 接受 `fastRender: true`、`fastRenderSpeed: 8`；`renderVisualArtifactVideo()` 也支持。显式参数优先于环境变量，`--no-fast-render` 或 `fastRender: false` 可以覆盖环境开关。HTTP 渲染子进程继承这两个变量。组件内嵌的浏览器媒体需要支持指定的播放倍率。

快速模式与默认模式隔离视觉及模块缓存，改变时钟倍率也会更换缓存身份。输出 manifest 记录 `renderMode` 与 `fastRenderSpeed`。采用 libx264 时，快速模式默认使用 `ultrafast`，可通过 `--preset` 覆盖，文件可能更大。实际收益取决于 DOM、编码、缓存与工程组成。

运行 `bun run benchmark:fast --iterations 2`，可对同一编码配置进行冷缓存、交替顺序的对照测试，并验证输出帧数与时长。详见[基准说明](benchmark/README.md)。

## 并行渲染

```bash
# 变量名含连字符，bash/zsh 中需通过 env 设置。
env 'FAST_RENDER-PARA=4' fourier render main.tsx -o output.mp4
# 4 路并行叠加 FAST_RENDER 加速时钟：
env 'FAST_RENDER-PARA=4' FAST_RENDER=1 FAST_RENDER_SPEED=8 fourier render main.tsx -o output.mp4
# 等价 CLI 参数：
fourier render main.tsx -o output.mp4 --fast-render-para 4 --fast-render --fast-render-speed 8
```

`FAST_RENDER-PARA=n` 接受正安全整数，默认 `1`，保留原有导出调度。大于 `1` 时，独立节点、Scene/Template 与主工程视觉任务同时推进，整次导出共享 `n` 个 DOM 采样页面和 `n` 个编码工作位，模块嵌套不会逐层放大并发。采样与编码可以同时运行：React、普通 Motion、Shader 的动态 PNG 直接流入分片无损编码器，结束后按时间线拼接缓存，省去中间 PNG 落盘及重读。它独立于 `FAST_RENDER`，确定性逐帧模式也可并行。静态节点只采样一次，缓存命中的节点和模块不占编码任务；帧数或待准备节点较少时，实际并发会降低。显式 `domPages`、`frameConcurrency` 可进一步限制 DOM 并发；显式并行导出在 Linux 上也启用多个隔离页面与 renderer；未启用并行时继续使用默认的单页容器模式。`ffmpegThreads` 继续控制每个 FFmpeg 进程的滤镜线程数。

确定性采样保留绝对时间、资源就绪和动画状态检查。macOS 上直接捕获已提交的 Chromium 视口，并使用快速无损 PNG 压缩，不跳过动画中间状态。运行时 profile 已更新，受影响的旧视觉缓存会在首次使用时重建。

`renderProject()`、`renderVisualArtifactVideo()` 和 `POST /v1/render` 支持 `fastRenderParallel: 4`。显式参数优先于环境变量，包括用 `1` 恢复原有调度。HTTP 渲染子进程继承 `FAST_RENDER-PARA`；timeline/preview runtime 只接受显式并发配置。诊断记录请求和实际 worker 数、流式编码的帧区间，以及 `render/parallel` 的峰值编码器数量，输出 manifest 记录 `fastRenderParallel`。

FAST_RENDER 连续捕获按绝对帧区间分配给采样工作位，每个区间首尾精确采样，输出按原帧号写入。时钟倍率和请求工作位数共同进入视觉及模块缓存身份，页面上限降低时采样边界仍保持一致。确定性视觉/模块缓存可跨并发数复用；局部修改只重新采样受影响的节点、重建受影响的模块。视觉流式编码的临时文件在节点媒体合并后删除，最终合成不使用固定时长分片。失败或取消时停止派发，取消并等待活动任务退出后清理临时文件；最终文件仅在连续编码成功且素材身份复查通过后提交。

运行 `bun run benchmark:parallel --workers 1,4,8 --iterations 2` 可比较多节点冷缓存吞吐量和热缓存耗时，并验证输出尺寸、帧数、时长及完整缓存命中。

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
