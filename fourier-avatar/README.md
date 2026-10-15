# Fourier Avatar · voidavatar

VoidAvatar 使用原生 Cubism 头部 XYZ、Fourier 身体与衣服随动、独立眼睛和眉毛、猫咪动作以及十种手持道具。预览和视频共用现有 Avatar/WebGL 渲染器。

在自定义 artifact 中，从 [`voidavatar/index.ts`](../fourier-sdk/example/voidavatar/index.ts) 导入 `VoidAvatar`，即可隐藏模型、Core、后端和 rig 的组装。完整写法与迁移说明见 [Agent 使用教程](./AGENT_GUIDE.md)；通用 SDK 能力见 [Avatar API](../fourier-sdk/docs/AVATAR.md)。

```tsx
import { VoidAvatar } from "./voidavatar/index.ts";

<VoidAvatar
  position={[480, 285]}
  scale={.32}
  animation={{ expression: "happy", hands: { right: "magicWand" } }}
/>
```

组件默认 12 秒、自信表情、自然待机、双手空手。主示例 `VoidAvatar.tsx` 明确选择右手魔法棒，并只展示八项常用控制：表情、人物摆幅、猫咪幅度、动作演示、左手道具、右手道具、角色缩放和透明背景。独立眉毛、道具大小／握持角度和原生模式通过类型化 API 使用。

## 预览、检查与导出

从仓库根目录运行。首次需要阅读并接受官方许可后准备 Cubism Core：

```bash
bun run avatar:setup-core --accept-license
bun run preview:avatar --demo=idle
bun run verify:avatar --demo=props
bun run verify:avatar --demo=actions --video
bun fourier-avatar/scripts/render-video.ts --demo=showcase --output ./fourier-avatar/verification/showcase.mp4
```

`verify` 采样代表帧并检查倒序采样的确定性；`--video` 额外导出视频。导出默认保留已有文件，明确要替换时加 `--overwrite`。`showcase` 的完整 production 导出为 84 秒；宿主设计预览按其 30 秒限制显示前段。

| `--demo` | 入口 | 内容 / 时长 |
| --- | --- | --- |
| `idle` | `VoidAvatar.tsx` | 主角色与常用控制，12 秒 |
| `actions` | `VoidAvatarActions.tsx` | 八段动作，28 秒 |
| `props` | `VoidAvatarProps.tsx` | 十种道具无文字展示，30 秒 |
| `showcase` | `VoidAvatarShowcase.tsx` | 角色、表情、动作与猫咪完整展示，84 秒 |
| `expressions` | `VoidAvatarExpressions.tsx` | 13 种重绘表情与独立眉毛，12 秒 |
| `hair` | `VoidAvatarHair.tsx` | 五种发梢姿态，4 秒 |
| `cat` | `VoidAvatarCat.tsx` | 猫咪特写，12 秒 |

三条命令使用相同 `--demo` 名称，省略时为 `idle`。旧版本前缀选项已由展示入口选择替代。

## 模型与素材范围

默认 `natural` 模式的既有 MOC 负责三个头部参数；身体弹性、发梢、肩口弯曲、眼眉、猫咪和道具由 Fourier 提供。`mode="source"` 通过 `cubism-native-source.ts` 单独读取原生导出，复用 Fourier 时间轴驱动头部、眨眼、眼眉款式、眉毛升降和九路头发关键形。未映射参数保持 MOC 默认值，physics3、exp3 和 motion3 不会自动执行。单独导入 MOC 到其他 Live2D 播放器，不会得到 Fourier 专用动作或道具绑定。

默认模式的资源位于 `fourier-sdk/example/voidavatar/cubism/` 与 `art/`；原生视图使用独立的 `cubism-native/` 导出包，安装新原生导出时不替换这套既有模型。`hand-props.ts` 保存道具运行时 UV、握点与大小；`art/props/asset-metadata.json` 记录十种透明 PNG 的生成提示词、来源、哈希与标定信息。原始 MOC/CMO3、已有绘制素材与历史交付包应保留；运行时不会自行改写或导出 Cubism 工程。

## 开发检查

```bash
bun test fourier-sdk/example/voidavatar
bun test fourier-avatar/scripts/cli.test.ts
bun run --cwd fourier-sdk typecheck
bun run --cwd fourier-sdk tsc --noEmit -p ../fourier-avatar/tsconfig.json
bun run verify:avatar --demo=idle
```

这些是检查命令，不代表每次修改都已通过。记录实际执行结果、跳过项和导出的具体文件。检查源模型可用 `bun run avatar:inspect fourier-sdk/example/voidavatar/cubism/voidavatar.moc3`；通用模型打包与离线口型工具仍在 `scripts/pack-cubism.ts`、`scripts/prepare-speech.ts`。
