# Fourier 梗图自然语言搜索接口

用中文或英文描述情绪、场景，返回图片地址、缩略图、原始出处、匹配解释和授权状态。Python 3.11+，运行时零第三方依赖；附本地网页、TypeScript 客户端与 Fourier 接入示例。

## 先看真实覆盖范围

| 来源 | 已实现 | 默认状态 |
|---|---|---|
| Imgflip（补充公开源） | 官方免费热门模板目录；在本地做中文/英文场景匹配 | 可联网时免密钥可用；不是全站搜索 |
| X | 官方近期图片帖搜索、媒体关联、分页、敏感标记过滤 | 未配置；须有获准 API 凭据和费用预算 |
| Reddit | 获准 OAuth 搜索；直接图片、图库、预览提取 | 未配置；须获 Reddit 批准和 OAuth |
| Discord | 明确配置服务器内的图片/贴纸消息搜索 | 未配置；须 bot 已获相应权限/Intent，不是全网搜索 |
| 微信表情 | 用户主动导入的本地图像、标题、双语标签检索 | 本地库可用；不读取微信私聊、账号或会话 |

同一来源也可以使用你有权保存的本地图片，和线上结果合并去重。额外提供 X / Reddit 手动搜索链接，明确标记为导航链接，不计入图片搜索结果。

“逆向接口”在这里落实为统一的检索封装和来源适配层：不伪造可用的全网接口，不绕过登录/验证码/权限，不收集私人聊天。没有验证到可公开调用的微信全网表情搜索端点。普通公开检索可以扩展新适配器，但本包没有暗中接入收费代理或盗用令牌。

## 1. 立即运行：无需账号、无需安装依赖

这是便携源码目录，不是 pip/wheel 安装包。保留 web/docs/fixtures 与 meme_search 同级，在解压根目录中运行：

```bash
python3 -m meme_search serve --demo
# 打开 http://127.0.0.1:8787
```

Windows 可将 `python3` 换成 `py`。`--demo` 完全离线，展示 8 张原创测试表情。所有演示结果的 `origin_kind` 都是 `fixture`，页面也标记“离线演示”；它们不是从微信获取的图片。

试试：“老板又让我加班，假装没事”“两个选项都不想选，纠结”“看不懂，一脸疑惑”。

```bash
# 纯命令行
python3 -m meme_search search '老板又让我加班，假装没事' --demo
# 正常模式：开启免费 Imgflip 目录，以及你的本地库
python3 -m meme_search serve
# 完全离线，使用真实本地导入库
python3 -m meme_search serve --offline
# 自定义数据目录要写在子命令之前
python3 -m meme_search --data-dir ./my-library serve --offline
```

正常模式不会自动使用 X、Reddit、Discord 凭据。必须同时配置相应令牌和 `MEME_AUTH_NETWORK=1` 才会启用它们。默认免费源只请求固定的 `get_memes` 目录，用户的搜索原文不会发给 Imgflip；其他线上搜索源会收到归一化后的查询文本。

## 2. API

推荐用 POST，避免查询出现在 URL 历史记录里：

```bash
curl http://127.0.0.1:8787/v1/search \
  -H 'Content-Type: application/json' \
  -d '{"query":"老板又让我加班，假装没事","sources":["imgflip","x","reddit","discord","wechat"],"limit":12,"safe":true}'
```

也支持：

```text
GET /v1/search?q=confused%20cat&sources=imgflip,wechat&limit=12
GET /v1/sources
GET /health
GET /openapi.json
GET /assets/{local-asset-id}
```

核心响应字段：

```json
{
  "query": {"intents": ["tired", "fine", "office"], "language": "zh"},
  "results": [{
    "id": "...",
    "source": "wechat",
    "title": "假装没事",
    "image_url": "/assets/...",
    "thumbnail_url": "/assets/...",
    "source_url": null,
    "origin_kind": "local_import",
    "license": "unknown",
    "usage_rights": "user_asserted",
    "safety": "unknown",
    "content_sha256": "...",
    "score": 12,
    "matched_terms": ["假装没事", "fine"],
    "provenance": []
  }],
  "next_cursor": "opaque-single-use-cursor-or-null",
  "sources": {"x": {"status": "not_configured", "detail": "..."}},
  "partial": true
}
```

这是精简结构示意，不是在线查询记录。`artifacts/demo-response.json` 才是执行生成的完整离线响应。

分页：重复相同 `query`、`sources` 顺序和 `safe`，把 `next_cursor` 作为下一次请求的 `cursor`。可修改 `limit`（1–50）。游标单次消费、10 分钟到期、进程重启后失效；重放/过期返回 410。排序只保证每个已获取批次内的相关性，不声称跨平台全局最优排名。先消费当前候选，再读取下一批上游；每来源每次搜索最多 5 页。达到上限会显示 `pagination_limited`。

部分来源失败仍返回成功来源和本地结果，HTTP 200 中有每来源状态。输入错误为 400，服务认证失败为 401，Host/Origin 拒绝为 403，游标失效为 410，服务并发忙为 429。上游 401/403/429、超时、索引中等体现在来源状态中。

`/health` 只表示服务进程正常；`/v1/sources` 表示配置能力，不等于上游已经登录成功。实际连通性以搜索响应和 smoke test 为准。

## 3. 导入你有权使用的微信表情 / 本地素材

1. 将你主动导出或保存的 PNG/JPEG/GIF/WebP 放入一个目录
2. 按 `examples/import-manifest.json` 写清单，提供标题、情绪、场景、别名；中文和英文标签可混用
3. 确认你有权索引、保存和使用这些图片，再运行：

```bash
python3 -m meme_search ingest \
  --root ./my-stickers \
  --manifest ./examples/import-manifest.json \
  --rights-confirmed
```

示例里的 `my-sticker.png` 需要换成你的真实文件。`file` 解析后必须在 `--root` 内，拒绝越界路径和越界符号链接；单文件最多 10 MiB，仅接收四类栅格格式。素材按 SHA-256 复制到数据目录，元数据保存到 SQLite。不修改原文件，不上传外部服务。同来源同内容再次导入会更新元数据；跨来源相同内容会保留不同出处记录。

文件名、标题、标签参与检索。这里是双语意图词典、已知模板语义注释和关键词/中文二元词匹配，**没有假装做视觉识别、OCR、向量嵌入或通用大模型推理**。未标注图片的召回有限；补全标题/场景标签会明显改善效果。`meme_search/query.py` 可扩展词典与模板注释。

`license=unknown` 不代表可商用；`--rights-confirmed` 是你对导入权限的声明，不会自动获得版权许可。原始链接不明时保持 `source_url=null`，不编造出处。

## 4. 配置真实在线来源

`.env.example` 仅为说明，不会自动加载；通过操作系统的环境变量或你的密钥管理器注入。不要把令牌发到聊天、写到前端、提交到 Git，或把包含令牌的运行环境交给其他人。

| 变量 | 用途 |
|---|---|
| `MEME_PUBLIC_NETWORK=1` | 允许免费 Imgflip 目录；设 0 禁用 |
| `MEME_AUTH_NETWORK=1` | 明确启用凭据型来源；默认关闭 |
| `X_BEARER_TOKEN` | 已获准的 X API app token；近期搜索可能计费 |
| `REDDIT_ACCESS_TOKEN` | 已获平台批准用途的 OAuth access token；到期后由你的安全流程更新 |
| `REDDIT_USER_AGENT` | 真实、可识别的应用 User-Agent |
| `DISCORD_BOT_TOKEN` | 已获授权的 bot token；不接受用户账号 token |
| `DISCORD_GUILD_IDS` | 逗号分隔的明确服务器白名单，最多 5 个 |
| `MEME_API_KEY` | 本服务访问密钥；HTTP 启用 X/Reddit/Discord 时必须设置，API/本地素材都要 Bearer header |
| `MEME_DATA_DIR` | 本地数据目录，默认 `./data` |

X：最近 7 天、只取图片，真实使用前确认账号额度和费用。Reddit：有 token 也不等于获准，必须满足平台批准和使用条件。Discord：需要 bot 对相应服务器/频道有读取历史权限，且 Message Content Intent 已获启用/批准；`include_nsfw=false` 配合安全模式。Discord 不把多种情绪硬拼成 AND 查询，而是保留用户语言中的一个主要意图短语（例如“猫咪震惊”→“震惊”）；词典之外保留原查询。这是召回启发式，完整语义排序仍在本地完成。图片与贴纸分别查询，PNG/APNG/GIF 贴纸可返回，Lottie 不当作图片展示；自定义贴纸只覆盖匹配消息中出现的内容。首次搜索可能处于上游索引中，显示等待状态。附件链接可能过期，要重新检索来源而不是把签名 URL 当永久资产。

在线请求只访问固定 HTTPS API 主机，不跟随跳转、不执行返回内容、不代理下载任意 URL；超时 10 秒、响应上限 4 MB。不会自动获取/刷新凭据、接受新授权、创建账号或调用收费的 Imgflip 全站搜索。

本服务只绑定 `127.0.0.1`，校验 Host/Origin/Sec-Fetch-Site，不开放跨域，最多 8 个并行搜索。标准库 HTTP server 面向个人本地开发，不是多租户互联网生产服务；不要直接暴露到公网。若要部署，需另加成熟反向代理、TLS、用户隔离、限流、审计和来源合规审核。

## 5. 接入 Fourier

源码是独立服务，可放在 Fourier 仓库的 `fourier-tools/meme-search/`。没有修改 Fourier 根包、SDK 或头像工程。

已核对 Fourier 公开仓库的包结构和 SDK ImageProps；示例采用 `@fourier-video/sdk/project` 的 `<Image src duration x y width height layer fit>` 接口。相关背景见 [Fourier 仓库](https://github.com/VoidFunOfficial/fourier) 和 `docs/SOURCE_RESEARCH.md`。

建议工作流：

1. 在视频预制作阶段调用 `examples/client.ts` 的 `searchMemes()`
2. 人工检查内容、图片授权和出处，选择具体结果
3. 将获准使用的静态图片保存至项目 `assets/memes/`，保留素材 JSON 和文件哈希作为来源清单
4. 用 `fourierImageProps()` 产生可放入现有 Timeline 的 Image 参数，参考 `examples/fourier-scene.tsx`
5. 渲染阶段只读已固定的本地素材，不在每帧中搜索、不依赖临时 CDN 链接；GIF/APNG 动画应先在素材准备阶段转成确定的视频/帧序列

服务不自动下载/发布选中的第三方图片，也不替你确认商用授权。示例只做接口衔接，不代表已渲染完整 Fourier 视频；现有 Fourier 工程仍需执行自己的类型检查/validate/render。

## 6. 测试与验证

```bash
python3 -m unittest discover -s tests -v
python3 examples/smoke.py          # 本机 HTTP、离线素材、分页、静态 UI
python3 examples/smoke.py --live   # 单次官方免费 Imgflip GET；无付费/凭据调用
node --check web/app.js
```

`--live` 失败会给出结构化原因并退出 2，不用样例替换真实结果。凭据型来源使用合成的真实形状 JSON 契约测试；未配置/没有获得许可时，不会进行付费或受限线上测试。验证记录见 `docs/VALIDATION.md`。

## 目录

- `meme_search/`：查询归一化、数据模型、固定主机 HTTP、来源适配器、本地索引、聚合分页、HTTP/CLI
- `web/`：手机/桌面自适应的同源检索界面
- `examples/`：TS 客户端、Fourier Image 片段、导入清单、可移植 smoke test
- `tests/`：离线单元和 HTTP 集成测试
- `fixtures/`：原创演示栅格和可复现生成器
- `docs/openapi.json`：OpenAPI 3.1；`SOURCE_RESEARCH.md`：官方资料、接口边界
- `artifacts/`：真实执行的测试输出和明确标记的演示响应

## 限制

查询扩展是可解释的规则与元数据匹配，不理解任意视觉内容。去重为同内容 SHA-256/规范化 URL，不是感知去重；相同梗的不同截图仍可能重复。平台 API 结果不保证永久存在或版权可用。`safe=true` 仅过滤平台已标记的内容，未知状态仍可返回。页数、候选数量和会话数有边界，避免无限抓取。没有完成任何 X/Reddit/Discord 真实账号联调，也没有实现微信服务端全网搜索。
