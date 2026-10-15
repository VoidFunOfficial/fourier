# Fourier Cut

OpenCut 的编辑界面，连接 Fourier 原生 TSX 工程、逻辑时间线和渲染器。

## 启动

在仓库根目录执行：

```sh
bun install
bun run cut --project fourier-cut/example
# 允许在整个工作目录中切换工程
bun run cut --root /path/to/workspace --project /path/to/workspace/project
```

打开终端打印的完整链接。依赖 Bun、Python 3.11+（表情包服务）、FFmpeg/ffprobe 和 Fourier 使用的 Playwright Chromium；首次安装 Chromium 可运行 `bun run --cwd fourier-render-engine browser:install`。

`--project` 接受工程文件夹或 `main.tsx`。未传 `--root` 时，该工程目录就是可访问范围；未传任何参数时，可从当前仓库选择工程。`--port` 默认 4317。

手机和平板可连接运行渲染器的电脑：启动时添加 `--host 0.0.0.0`，将链接中的 `127.0.0.1` 换成电脑的局域网地址，保留 `#token=…`。媒体和 TSX 在电脑上读取；导入按钮会把选中的媒体复制到该工程的 `assets/cut-imports/`。同一服务实例共享一份当前工程，版本校验会拒绝过期窗口的写入。

## 编辑

- 点击左上角工程菜单打开本地工程。图片、视频、音频、文字、React、Scene、Template 和已有 modifier 会按原生解析结果显示。
- 拖动、调整边界、添加、删除、切分、复制粘贴、分组和添加效果均先打开模式选择框。每次模式为空，必须手动选择，再预览受影响节点，最后确认。
- `S` 从播放头切分；`Q` / `W` 裁掉播放头之前 / 之后的部分，左边界拖动也可裁剪入点；`⌘/Ctrl+C/V/D` 复制 / 粘贴 / 复制一份。带 Transform 的切分保留原生逐帧动画采样；音视频素材入点跟随播放速率推进。
- Shift 或 ⌘/Ctrl 点击多选；多选移动和删除作为一次历史操作撤销。右键菜单提供分组、解组；分组前手选 sequence / parallel。重命名片段会同步更新原生引用。
- `at` 明确改为绝对帧；`after` / `with` 选择引用对象；“保留原关系”只改变 `offset`。Group 子节点使用组内 `offset`，遵守 sequence / parallel 语义。Modifier 时间相对于宿主。
- 删除时选择“按逻辑重排”（有直接引用时手动选择重连对象）或“固定剩余起点”（明确把其余声明改成 `at` / 组内 `offset`）。删除最后一个 Group 成员时连同空 Group 一起移除，预览会列出两者。
- 右侧属性页编辑画面、声音、内容、素材路径和组件参数；逻辑时间页可以再次打开移动/时长对话框。Scene / Template 可打开其模块工程。
- 选中可视片段后直接在画布移动、拖动四角缩放、拖动上方圆点旋转；Shift 约束缩放比例或按 15° 旋转，Alt 从中心缩放。所有数值仍写入 Fourier 声明。
- Transform 属性页提供关键帧增删、前后跳转、通道数值和原版 Bezier 曲线控件；Effects / Adjustment 提供亮度、对比度、饱和度、复古、暗角、模糊、像素化原生 Shader；Transitions 提供淡入淡出、缩放、滑动、旋转等 Transform 预设。效果文件会复制进工程，保存后不依赖编辑器安装路径。
- 未选中片段时，右侧可编辑工程名称、画布比例、尺寸、FPS 和背景色。
- `⌘/Ctrl+Z` 撤销，`⌘/Ctrl+Shift+Z` 重做，`⌘/Ctrl+S` 保存；Delete 删除所选片段。时间码可直接输入 `HH:MM:SS:FF` 或 `123f`。界面的时间码使用非丢帧显示；写入和求解全部使用整数帧。
- 画面使用 Fourier 原生逐帧渲染。首次点击播放会生成当前版本的原生 MP4 预览；完成后可播放。Export 导出当前内存版本，包括尚未保存的修改；支持 MP4/H.264、WebM/VP9、四档画质以及包含 / 去除音频。

## 表情包搜索

Stickers 面板已接入仓库内的 `meme-search-service/meme_search`，首次访问时自动启动只监听回环地址的 Python 服务，编辑器退出时关闭自己启动的进程。支持搜索、来源筛选、翻页、预览、查看来源链接和授权信息；点击添加后仍需手动选择 Fourier 时间关系。

默认运行真实来源模式，免费 Imgflip 可直接使用；X、Reddit、Discord 和本地微信素材按该服务已有配置启用，面板 Sources 会显示未配置或不可用的原因。认证来源仍遵守服务自身的 `MEME_AUTH_NETWORK` 设置。服务返回的授权信息会原样展示，导入不改变其使用许可。

导入会把图片、原始文件及 `source.json` 保存到工程 `assets/memes/`。GIF、APNG 和动画 WebP 转为 WebM 后作为视频插入。下载只接受本次搜索返回的受支持 CDN / 本地素材地址，不提供任意 URL 代理。

| 环境变量 | 用途 |
| --- | --- |
| `FOURIER_MEME_MODE=offline` | 仅使用已有本地数据 |
| `FOURIER_MEME_MODE=demo` | 使用服务自带演示素材，仅供测试 |
| `MEME_SEARCH_URL=http://127.0.0.1:端口` | 复用已运行的本机服务 |
| `MEME_API_KEY` | 复用服务时的 API 密钥；自动启动时生成临时密钥 |
| `MEME_DATA_DIR` | 数据目录，默认 `meme-search-service/data` |
| `FOURIER_PYTHON` | Python 可执行文件路径 |

## 字幕

Captions 可导入 SRT / WebVTT，并将时间码转换成原生 Subtitle 节点；导出 SRT 使用当前求解后的时间。首次添加文字 / 字幕且工程未指定字体时，自动复制内置 Noto Sans SC 字体及 OFL 许可到工程。

选中音频或视频后可生成 Whisper 自动字幕。音频先按素材入点与速率准备为 16 kHz 单声道 PCM，然后在浏览器 Worker 内识别；首次使用从 Hugging Face 下载模型，音频不会上传到识别服务。生成结果仍经手选时间模式、原生预览和确认后加入时间线。支持取消，单次片段最多 30 分钟。

这里沿用 OpenCut 的字幕 Worker 和模型选项，但使用固定版本 Transformers.js 3.8.1 的**浏览器发行文件**（`vendor/transformers`）；只运行浏览器 WASM / WebGPU，不安装或调用 `onnxruntime-node`。WASM 文件随 UI 构建输出；模型下载仍需要网络。Noto Sans SC 来自 [notofonts/noto-cjk](https://github.com/notofonts/noto-cjk)，字体许可位于 `src/builtin/fonts/OFL.txt`。

## 时间模型与保存

`src/model/timeline.ts` 只产生作者声明补丁；`resolveProjectDefinition()` 复用原生项目解析、模块、TTS、时间求解和字体布局链路。界面上求出的横坐标不会隐式覆盖 `after` / `with`。非法前向引用、自引用、负时间、无效参数由原生编译器拒绝，失败不会改变当前工程。

保存不会把 `map()`、变量和函数展开成固定 TSX。第一次保存仅在原 `export default` 表达式外加入 SDK 编辑适配器，并写入：

```text
.fourier-cut/
  runtime-v1.js
  edits-<sha256>.json
  backups/main-<sha256>.tsx
```

再次打开或通过现有 Fourier CLI 渲染时，先执行原 TSX，再应用作者声明补丁。源码里的计算仍然有效。保存采用版本化侧文件、排他锁和入口文件原子替换；回读不一致会恢复入口。主入口、本地 import、已解析子模块或组件源码发生外部变化时拒绝覆盖。备份恢复时，将对应 `main-*.tsx` 内容复制回原工程的 `main.tsx`，保留工程目录内的其他文件。

节点 ID 和嵌套位置是补丁的稳定地址。若在外部重构时删除或改名了被编辑节点，会明确报路径错误，需要调整相应编辑记录。工程应提交 `.fourier-cut/runtime-v1.js` 和入口引用的编辑 JSON，才能在其他机器复现；备份和 `save.lock` 不需要提交。

## OpenCut 来源与边界

已实际克隆 [OpenCut](https://github.com/OpenCut-app/OpenCut)。接入的是包含完整 Web 编辑器的 `classic` 分支，固定在 `cf5e79e919144200294fb9fed22a222592a0aeea`。检查时 `main` 分支的 Web `/editor` 仍为占位页面，不能作为完整界面来源。

`src/upstream/opencut/` 保留原版 Tailwind 主题、Button/Tooltip/Select/Slider/Dropdown/Resizable 等组件、素材侧栏和素材卡片，以及来源记录、MIT 许可。桌面布局与头栏从对应源组件接入；播放器和属性页使用原版布局和控件，回调连接 Fourier。额外的欢迎页大小标题和装饰已移除。详细对应关系见该目录的 `README.md` 和 `provenance.json`。

没有引入 OpenCut 的 WASM 时间模型、轨道持久化、云素材服务或渲染器。OpenCut classic 原本用 MobileGate 阻止手机进入编辑器；这里新增了沿用相同主题的手机面板切换，桌面保持原四栏布局。

Sounds 筛选本地音频，Settings 展示原生节点树。在线账号、云工程同步、OpenCut 商业素材库没有接入；Stickers 使用上述 meme_search。效果预设采用 Fourier Shader / Transform，因此不宣称与 OpenCut 全部效果资源逐项等价。

Group、React、TTS，以及包含自定义 Motion / Shader 的片段，其时长或动画由组件驱动；直接切分会明确拒绝，需要打开模块调整，避免重新启动或丢弃动画。播放仍使用生成的原生预览文件，不是实时逐帧音视频合成。

## 验证

```sh
bun run --cwd fourier-cut typecheck
bun run --cwd fourier-cut build
bun run test:cut
```

测试覆盖逻辑锚点传播、分组/局部 modifier、非整数 FPS、切分动画与素材入点、批量编辑、关键帧、旋转后画布几何、字幕时间码、meme_search 搜索及来源导入、PCM 速率处理、Shader 与中文字体渲染、删除策略、手选模式、撤销重做、源码保存回读、外部依赖冲突、请求隔离、原生 PNG / SVG / Transform，以及未保存版本的 MP4 / WebM 导出。
