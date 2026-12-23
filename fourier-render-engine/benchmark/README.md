# Fourier TSX 渲染基准工具

## FAST_RENDER 对照实验

```bash
bun run benchmark:fast --iterations 2
bun run benchmark:fast --render-method preview --iterations 2
FAST_RENDER_SPEED=8 bun run benchmark:fast --iterations 2 --output /absolute/path/to/new-results
```

默认比较同一 1080p、30 fps、180 帧的透明动画工程。两种模式均使用 `ultrafast` / CRF 24，
每轮使用独立工程目录和独立 CLI/浏览器进程确保冷启动，第二轮反转执行顺序。默认对照 deterministic 与 fast，指定 `--render-method preview` 可对照 deterministic 与 preview。报告包含总耗时、速度比，
以及 ffprobe 验证的分辨率、帧数和时长。默认写入新的临时目录；`--output` 请指定一个新的目录。
还支持 `--width`、`--height`、`--fps`、`--frames`。preview 对照可用 `--preview-fps 5` 调低采样上限。快速时钟默认 4 倍，环境变量
`FAST_RENDER_SPEED` 可以调整；时钟倍率不等同于整次导出提速，报告的 `meetsTarget` 检查是否达到 2 倍。

## FFmpeg 合成基准

```bash
bun run benchmark:ffmpeg --directory /tmp/fourier-ffmpeg-1080p --iterations 3
bun run benchmark:ffmpeg --directory /tmp/fourier-ffmpeg-4k --iterations 3 --scale 2 --frames 180
```

使用原生视频、四个半透明 PNG 图层和音轨，默认 1080p / 30 fps / 360 帧。
对照旧滤镜链、优化后 libx264、优化后 VideoToolbox（仅 Apple Silicon；可用 `--no-hardware` 排除）。
旧滤镜链由同一固定样例重建：逐像素 geq 透明度、视频 RGB 转换、末端 YUV444 中转及自动线程数。
两组软件编码均为 medium / CRF 18，硬件为独立的质量 75，并不宣称等价画质。
每组使用新的 FFmpeg 进程、交替执行顺序；计时包含进程启动和编码收尾，不包含素材生成或浏览器渲染。
保存命令、滤镜图、视频、逐轮耗时与 ffprobe 检查；视频尺寸、帧率、帧数、音视频时长必须一致。
适用于定位合成与编码瓶颈，不代表完整工程导出都能获得相同提速。

## 常规基准

该工具会为 1080p、4K、8K 分别生成可复现的随机 Fourier TSX 工程，完成静态校验和真实
FFmpeg 渲染，最后在终端打印速度汇总，并保存 JSON/Markdown 报告。

每个 TSX 工程固定覆盖以下能力，随机种子只改变布局、颜色、动画参数和文案：

- `video`、`audio`、`image`、`text`、`subtitle`、`react`
- `parallel` 与 `sequence` Group
- Motion、多个 Transform、完整 Keyframe
- 图层、透明度、旋转、素材适配和音频混合

静态字幕不包含 TTS，因此报告测量的是渲染核心，而不是语音模型加载或合成时间。
测试图片、视频和音频由 FFmpeg 在结果目录内生成，字体会从常见 macOS/Linux
系统路径选择，也可通过 `BENCHMARK_FONT_PATH` 指定。素材生成、随机 TSX 工程和渲染前
的独立校验不计入计时；单次计时本身包含引擎内部
的解析校验、React/Motion 画面预生成和 FFmpeg 合成编码。

## 运行

全局安装后执行：

```bash
fourier benchmark
```

默认配置为每个分辨率 30 帧、30 fps、1 次计时、无预热，使用 x264
`ultrafast`。8K 仍会消耗较多内存和时间，可以先运行一个短的 1080p 冒烟测试：

```bash
fourier benchmark --resolutions 1080p --frames 12
```

更稳定的对比可增加预热和计时次数：

```bash
fourier benchmark \
  --frames 60 \
  --warmup 1 \
  --iterations 3 \
  --seed 20260727 \
  --frame-concurrency 2
```

完整参数：

```bash
fourier benchmark --help
```

## 输出

每次运行写入新的 `benchmark/results/<时间-种子>/` 目录：

```text
report.json
report.md
1080p/iteration-01/main.tsx
1080p/iteration-01/render.mp4
4k/iteration-01/main.tsx
4k/iteration-01/render.mp4
8k/iteration-01/main.tsx
8k/iteration-01/render.mp4
```

报告包含 wall-clock 耗时、引擎耗时、渲染 FPS、实时倍率、MP/s、输出大小以及
校验/画面预生成/编码的近似阶段耗时。阶段边界来自引擎进度事件，适合定位瓶颈，
总耗时和整体吞吐量才是跨机器比较的主要指标。


## 多路采样与编码

```bash
bun run benchmark:parallel --workers 1,4,8 --iterations 2
bun run benchmark:parallel --workers 1,4 --mode deterministic --frames 60
```

默认生成四个连续的动态 React 节点，每个 120 帧、1280×720、30 fps。每个并发数与每轮测量使用独立源码目录，随后用相同目录测量一次热缓存。偶数轮反转并发数顺序。可用 `--nodes`、`--frames`、`--width`、`--height`、`--output` 调整样例。

`report.json` 记录总耗时、CFR 帧数、尺寸、时长，以及 `composition/summary` 的重绘／复用帧数和帧缓冲峰值。当前工程导出的 workers 参数控制驻留页面容量，按需串行采样，不再创建分片编码器；热导出必须直接复用已校验成片，重绘帧数为零。每次导出的 JSONL 诊断实时写入测量目录。安全执行模式由当前环境决定，对照测试应保持相同配置。
