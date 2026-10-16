# AI 时代的 Programming · 第一课

入口为 `main.tsx`。文案来源是原始 `文案.md`，制作脚本只提取口播段落，不改写源文件；代码块用于画面，镜头指示和 Markdown 标记不作为口播字幕。

v5 新绘制并接入 33 张素材，主角是傻呆的奶龙大学生，道具也统一为同一套圆润 3D 卡通画风。网页、成绩处理、变量抽屉、换值、条件闸门、检查作业、循环传送带、函数打招呼、相机拆解和 AI 查错各有对应情境；原先反复使用的软件城市、写实机器及物件均已移除。片尾由奶龙拼接代码模块，过渡到自己做出的成绩管理工具。

按用户要求，开头保留原来的老实验录像与原始闪回片段，仅把电脑外框改绘为卡通风格。其余人物及动物继续使用原创奶龙。

代码、变量值、标签和解释文字使用不透明衬底；变量名字与数值分开排布。代码高亮绑定实际文本片段，括号和引号的嵌套高亮共用连续边界，四格缩进逐格描边。字幕使用与画面一致的暖黑底板，宽度按实际字形计算并留出左右余量，取消贯穿画面底部的黑色横条。

工程包含 14 个 Fourier Scene、49 个视觉镜头、322 条 `Subtitle record={true}`。1920 × 1080，30 fps。尚未配音时使用约 15 分 39 秒的编辑预排；配音后会随实际录音长度改变。

画面使用原生 FourierMotion，颜色为奶油白、暖黑、朱红、橄榄绿和浅草绿。动作包含过冲落定、预备动作、挤压回弹、错峰、数据传送和推镜。片头通过原生 Video 插入原来的 `water-experiment.mp4`，新电脑外框由原生 Image 承载。当前素材依赖、来源与校验值见 `assets/sources.json` 的 `activeInV5`。33 张新素材及完整提示词保存在 `assets/nailong-v5/`，由内置 image_gen 生成；v4 的角色参考和七张画稿保留在 `assets/nailong/`。旧版素材保留用于追溯。字体由 `daily-video/fonts` 内字体复制并派生子集。

从仓库根目录执行：

```sh
# 刷新录音、字幕节拍和原生 Scene 声明
bun daily-video/ai-coding/scripts/build.ts

# 生成完整视频（没有录音时输出无配音版，保留动作音效）
bun daily-video/ai-coding/scripts/build.ts --render

# 使用 Fourier 原生预览检查关键镜头；--all 检查全部 49 镜
bun daily-video/ai-coding/scripts/render.ts --compile
bun daily-video/ai-coding/scripts/review-v5.ts --all

# 检查变量替换、条件分流、队列传送、边界修正和结尾组装的前后状态
bun daily-video/ai-coding/scripts/review-v5.ts --beats

# 校验原文、原生可录音字幕、背景跟随、素材数量与最终视频
python3 daily-video/ai-coding/scripts/audit-v5.py --video
```

本轮输出视频为 `output/ai-coding-v5-nailong-1080p.mp4`，v1、v2、v3、v4 保留；字幕为 `output/ai-coding.srt`。当前没有用户配音，导出保留动作音效。关键帧见 `output/qa-v5/`，角色替换与原文校验见 `output/revision-v5.json`。最终导出显式使用逐帧确定性渲染，保留完整 30 fps 动画采样。

配音使用原生 Subtitle 的 `record` / `recordSrc` 机制。可以在 Fourier Cut 中录音或导入音频。按字幕 ID 保存的音频也可放进 `audio/recordings/`，例如 `p000-00.webm`；ID 与原文对应关系见 `storyboard.json`。已有音频路径可写入 `audio/recordings.json`。执行 `build.ts` 会使用 Fourier 的 `prepareSubtitleRecording` 获取实际音频长度，刷新镜头内部动作节拍；字幕音轨及 `after` / `with` 依赖由引擎自动求解，不另建字幕对齐器。

`scenes/*.tsx` 是按内容拆分的视觉组合，`scenes/<镜头>/Visual.tsx` 是可独立预览的 artifact。`sequences/` 下是最终的原生 Scene。调整视觉只需编辑对应组合文件；`scripts/author.py`、`materialize.py`、`sequences.py` 只负责提取文案与生成原生声明，不实现渲染。

复用来源：`example-ad-apple/components/Stage.tsx` 的 Stage/Draw 组织方式，以及 `fourier-ad/scenes/scene5/components/MacWindowChrome.tsx` 的浏览器控件。旧版梗图检索记录仍保存在 `assets/memes/`。
