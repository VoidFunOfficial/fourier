# Fourier 仓库 Agent 指南

本文件适用于整个仓库，是 Agent 进入仓库后的第一入口。进入子包后再读该包自己的指南，子包指南在其目录内优先：

- [`fourier-sdk/AGENTS.md`](fourier-sdk/AGENTS.md)：SDK 本体与 React/Motion/Three.js artifact 编写规则
- [`fourier-render-engine/AGENT.md`](fourier-render-engine/AGENT.md)：渲染引擎的数据流、合同与测试矩阵
- [`fourier-avatar/AGENT_GUIDE.md`](fourier-avatar/AGENT_GUIDE.md)：Avatar 工具与示例

## 仓库地图

| 目录 | 类型 | 说明 |
| --- | --- | --- |
| `fourier-core/` | npm 包（TS） | artifact 编译与确定性时间轴，被 SDK 和渲染器共用 |
| `fourier-sdk/` | npm 包 + CLI（TS） | 工程声明、组件编写、预览服务、Fourier World 命令 |
| `fourier-render-engine/` | npm 包 + CLI + HTTP 服务（TS） | 工程编译、缓存、视觉准备、TTS、FFmpeg 合成 |
| `fourier-cut/` | 本地网页应用（TS） | 基于 OpenCut 界面的剪辑器 |
| `fourier-tools/` | HTTP 服务（Python） | FastAPI 媒体处理：抠图、超分、转写、CLIP、TTS |
| `meme-search-service/` | HTTP 服务 + CLI（Python） | 零第三方依赖的梗图自然语言搜索 |
| `fourier-avatar/` | 脚本 | Avatar 预览、检查和渲染脚本，通过 SDK 运行 |
| `fourier-ad/`、`fourier-ad-zh/`、`example-*/`、`daily-video/` | 示例视频工程 | 不是包；只在任务明确要求时修改 |
| `scripts/` | 仓库脚本 | npm 发布、大文件检查 |

根 Bun workspace 包含 `fourier-core`、`fourier-render-engine`、`fourier-sdk`、`fourier-cut`。依赖方向：Core 不依赖其他内部包；SDK 只依赖 Core，不能导入 render-engine；Render Engine 依赖 Core 和 SDK；Cut 可以使用这三个包。`.gitignore` 中列出的独立 checkout（如 `index-tts/`、`fourier-world/`）不属于本仓库，不要修改。

## 环境

- Bun `1.3.14`（见根 `package.json` 的 `packageManager`）
- FFmpeg 与 ffprobe 在 `PATH` 中
- Playwright Chromium：`bunx playwright install chromium`（Linux 用 `bunx playwright install --with-deps chromium`）
- Python 3.11 与 [uv](https://docs.astral.sh/uv/)：仅 Python 服务和 ruff 需要

不需要 `.env` 文件即可开发和测试。可选环境变量见 `fourier-render-engine/README.md`、`fourier-cut/README.md` 和 `meme-search-service/.env.example`。

## 安装与构建

```bash
bun install                       # 安装依赖，并通过 lefthook 安装 Git 钩子
bunx playwright install chromium
bun run build:sdk                 # 构建 Core 和 SDK 的 dist/
bun run --cwd fourier-cut build   # 构建 Cut 前端
```

Render Engine 直接发布源码，没有构建步骤。Python 服务：

```bash
cd fourier-tools && python -m venv .venv && . .venv/bin/activate && pip install -r requirements-dev.txt
# meme-search-service 没有第三方依赖，直接用 python3 运行
```

## 校验命令

先跑与改动最接近的测试，再扩大范围。

| 目的 | 命令（仓库根目录） |
| --- | --- |
| 类型检查（Core、Render Engine、SDK、Avatar、Cut） | `bun run typecheck` |
| TS lint | `bun run lint` |
| Python lint | `bun run lint:py` |
| 单元测试 | `bun run test:core`、`bun run test:sdk`、`bun run test:render`、`bun run test:cut` |
| 真实浏览器测试 | `bun run test:dom` |
| FFmpeg 集成测试 | `bun run test:integration` |
| Fourier Tools 测试 | `cd fourier-tools && python -m pytest -q tests` |
| 梗图服务测试 | `cd meme-search-service && python3 -m unittest discover -s tests` |
| 新增大文件检查 | `bun run check:large-files` |

单个测试文件：在包目录下 `bun test tests/<name>.test.ts`。`bun test` 默认跳过需要 `RUN_DOM_TESTS=1` 或 `RUN_FFMPEG_TESTS=1` 的用例；报告结果时区分 PASS、FAIL、SKIP 和环境不可用。CI（`.github/workflows/ci.yml`）运行同样的命令。

## 运行与交互验证

- 渲染器：`bun run fourier-render-engine/src/cli.ts validate fourier-cut/example/main.tsx`，再用 `render <main.tsx> --output <out.mp4> --overwrite` 生成视频。HTTP 服务：`bun run --cwd fourier-render-engine start`，检查 `GET /health`。
- SDK 预览：`bun run fourier-sdk/src/cli.ts preview fourier-sdk/example/ColorWipe.tsx --open`
- Cut：`bun run cut --project fourier-cut/example`，打开终端打印的带 `#token=` 的链接。
- Fourier Tools：`cd fourier-tools && python main.py`，然后 `curl http://127.0.0.1:8000/health`；`/docs` 是交互文档。
- 梗图服务：`cd meme-search-service && python3 -m meme_search serve --demo`，打开 `http://127.0.0.1:8787`；命令行可用 `python3 -m meme_search search 'confused' --demo`。

以上流程都不需要登录。不要替用户执行 `fourier-sdk login`、真实 `publish`、`bun run publish:npm` 等会写入外部系统的命令。

## 代码规范

- **工具**：TS/JS/CSS/JSON 用 Biome（`biome.json`），Python 用 ruff（`ruff.toml`）。
- **格式化是渐进的**：只检查本次提交或 PR 改动的文件。修改一个文件时格式化整个文件：`bunx biome check --write <file>`、`uvx ruff format <file>`。不要批量格式化无关文件。
- **lint 警告**：`biome.json` 中降为 `warn` 的规则是存量问题。不要新增这类违规；顺手修复时只改本次涉及的代码。
- **命名**：TS 源文件用 kebab-case（`cache-index-store.ts`）；React 组件及其文件用 PascalCase（`ColorWipe.tsx`）；函数和变量用 camelCase；类型、接口、类用 PascalCase；常量和错误码用 UPPER_SNAKE_CASE（`SDK_ABI_VERSION`、`FOURIER_LIFECYCLE`）。Python 模块和函数用 snake_case，类用 PascalCase。
- **TypeScript**：ESM，相对导入带 `.ts` 后缀，类型导入用 `import type`。各包开启 `strict`、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`，边界数据从 `unknown` 开始校验。
- **依赖**：未经要求不要新增依赖、升级版本或改动锁文件。确实改了依赖时，运行 `bun install` 并把 `bun.lock` 一起提交；CI 使用 `--frozen-lockfile`。

## 测试命名

- TS：`tests/<name>.test.ts(x)`；真实浏览器测试 `*.dom.test.ts(x)`；FFmpeg 或跨进程集成测试 `*.integration.test.ts(x)`；示例组件的测试放在示例旁边，如 `example/AuroraFlux.test.ts`。
- Python：`tests/test_<name>.py`。
- 测试创建的临时目录、服务、浏览器必须在 `finally` 或 `afterEach`/`afterAll` 中清理。

## 提交

- 提交信息使用 Conventional Commits（如 `feat(avatar): ...`、`chore(git): ...`），可用 `bunx cz` 生成。
- pre-commit 钩子（`lefthook.yml`）检查：新增文件不超过 5 MiB、暂存文件的 Biome 和 ruff 检查、`bun run typecheck`。不要用 `--no-verify` 绕过。
- 不要提交渲染输出、缓存目录、`.env` 或凭据。大型媒体放在 Git 之外；已跟踪的大字体和演示视频属于例外。
- 修改公开行为时同步 README 与文档；`README.md` 和 `README.zh-CN.md` 保持一致。
