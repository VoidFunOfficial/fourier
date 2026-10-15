# 验证记录

日期：2026-10-14。交付：Fourier Meme Search 1.0.0，便携源码目录。

## 已通过

- Python 3.12.14：68 项单元/集成测试全部通过，完整记录 `artifacts/tests.txt`
- 本机 HTTP 离线 smoke：进程健康、搜索、真实 PNG 字节、静态页面、来源状态、OpenAPI 和分页，见 `artifacts/offline-smoke.json`
- Chromium / Playwright 1.62.0：桌面图片加载、快速切换查询保留最新结果、空来源选择错误及恢复、390px 手机布局无横向溢出、无前端 JS 异常，见 `artifacts/browser-smoke.json`
- 桌面/手机截图已目视检查：`artifacts/ui-desktop.png`、`artifacts/ui-mobile.png`
- `node --check web/app.js` 通过；`python -m compileall -q meme_search` 通过
- TypeScript 5.9.3 对 `examples/client.ts` 执行 strict/noEmit/ES2022/DOM 类型检查通过
- 提取到独立临时目录后的 Python HTTP smoke 通过，不依赖源工作区的相对文件

## 测试覆盖

1. 中英双向意图扩展、Unicode、词边界、最大查询长度、引用闭合、查询操作符注入
2. 合成上游 JSON：Imgflip 目录、X 图片关联、Reddit 直图/图库/预览、Discord 图片/贴纸和分页
3. HTTP 401/403/429、超时、202 索引中、无效 JSON、响应超限、拒绝重定向、固定出站 API 主机
4. 结果 HTTPS 协议、拒绝用户信息 URL、私网 IP/localhost/本地域名/异常端口；服务不代理任意图片 URL
5. 本地导入权限确认、文件大小/格式、目录越界和越界符号链接、无效清单、原子索引更新、同内容去重
6. 跨来源去重/出处合并、部分失败保留成功结果、游标过期/重放/并发/参数不匹配、页数与会话预算
7. 服务 Bearer、Host/Origin/Sec-Fetch-Site、禁止跨站访问、凭据型在线来源必须设置服务密钥、异常认证头不崩溃
8. 未配置来源明确不可用；演示与真实数据分离；错误不回显上游密钥或原始错误正文

独立复核再次通过全部 68 项测试、离线 smoke、前端语法、OpenAPI 完整性和跨站请求 403 回归检查。对已文档化的本地原型范围，没有剩余发布阻断缺陷。

## 没有通过、或没有执行的环节

- **服务端真实 Imgflip 网络 smoke 未通过**：当前执行环境直接请求曾返回 HTTP 403，最终便携 smoke 记录为 `network_error`；见 `artifacts/live-smoke.json`。这个环境的出站网络受到限制，不能把结果写成在线端到端成功，也不能仅凭一次错误断言 Imgflip 服务不可用
- **公开资料核实成功**：通过网页研究独立读到了官方 `https://api.imgflip.com/get_memes` 的实时 JSON；这只验证公开端点响应，不替代上述服务运行环境的网络测试
- **X / Reddit / Discord 没有真实账号联调**：未提供或启用获准凭据，未发起收费请求。协议解析与异常处理经过合成 fixture 测试，不等于真实权限/额度测试
- **没有微信全网接口**：只做显式本地导入；没有读取微信聊天、会话凭据或私人群内容
- **Fourier 示例不是完整视频测试**：TypeScript 客户端通过类型检查；TSX Image 片段按已核对的 SDK ImageProps 编写。没有为这个独立服务运行完整 Fourier validate/render
- **Windows/macOS 未实机运行**：已处理 UTF-8 和纯标准库可移植路径，实际验证平台为 Linux
- **不是 pip/wheel 分发包**：使用解压目录运行。不要移动或遗漏并列的 web/docs/fixtures 文件夹

## 接到你自己的运行环境后的检查

```bash
python3 -m unittest discover -s tests -v
python3 examples/smoke.py
python3 examples/smoke.py --live
```

最后一条只调用一次官方免费 Imgflip 目录，失败退出 2，并给出结构化原因。若要测 X/Reddit/Discord，先确认平台批准、权限、费用预算和安全注入的凭据，再启用 `MEME_AUTH_NETWORK=1`；HTTP 模式也必须配置 `MEME_API_KEY`。可先只选择一个来源和一个查询，检查返回的来源状态、原始链接及图片。不要用缓存/样例伪装连通。

可选 UI 测试：安装或使用已有的 Playwright 与浏览器后，在项目根目录运行 `node examples/browser-smoke.mjs`。通过 `PLAYWRIGHT_MODULE` / `BROWSER_PATH` 指定已有安装；脚本会自己启动完全离线的临时测试服务。它们不是服务运行时依赖。
