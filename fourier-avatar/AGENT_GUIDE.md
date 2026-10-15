# VoidAvatar Agent 使用教程

本教程面向在 Fourier artifact 中使用已有角色的 Agent。先阅读 [`fourier-sdk/AGENTS.md`](../fourier-sdk/AGENTS.md) 与 [SDK artifact 指南](../fourier-sdk/docs/AGENT_SDK_GUIDE.md)。角色入口是 [`fourier-sdk/example/voidavatar/index.ts`](../fourier-sdk/example/voidavatar/index.ts)；通用渲染 API 来自 `@fourier-video/sdk` 的公开子路径。

## 1. 最小可运行 artifact

将下面的文件保存为 `fourier-sdk/example/MyVoidScene.tsx`。相对导入基于这个位置；放到其他目录时同步调整路径。

```tsx
import { defineReact, defineSchema } from "@fourier-video/sdk/react";
import { VoidAvatar } from "./voidavatar/index.ts";

export default defineReact({
  name: "MyVoidScene",
  schema: defineSchema({}),
  component() {
    return <div style={{ width: "100%", height: "100%", position: "relative", overflow: "hidden" }}>
      <VoidAvatar position={[480, 285]} scale={.32}
        animation={{ expression: "happy", hands: { right: "magicWand" } }} />
    </div>;
  },
  designPreview() {
    return {
      props: {},
      composition: { width: 960, height: 540, durationSeconds: 12 },
      seed: 7,
      player: { background: "#f5f2ed", loop: true },
    };
  },
});
```

画面背景由外层容器决定。示例没有绘制底色，因此可作为透明角色素材使用；`player.background` 只是预览底色。宿主控制帧时间，组件不需要自己的计时器。

`<VoidAvatar />` 默认使用 12 秒、自信表情、`seed=7`、面向相机、人物与猫咪幅度均为 1、双手空手。主示例 `VoidAvatar.tsx` 的右手魔法棒是该示例显式配置的默认值。

## 2. 组件与时间轴合同

组件接收 `animation` 或 `timeline`，两者互斥。布局属性为 `position`、`scale`、`opacity`、`style`、`className`；`mode` 为 `natural` 或 `source`，默认 `natural`。

`animation`、`timeline`、`mode` 在挂载时准备并固定；布局属性可以更新。需要替换动画配置或模式时，为 `<VoidAvatar>` 使用新的 React `key` 重新挂载。组件只在准备时烘焙时间轴，不会因父级普通重渲染而重复创建。

- `animation`：传入角色动画配置，由组件创建时间轴。
- `timeline`：传入已创建的 `AvatarTimeline`，角色按其时长采样；无需给组件重复传 `duration` 或 `actions`。
- `mode="source"`：通过独立的 `cubism-native-source.ts` 读取原生导出；现有 Fourier 时间轴经 `native-controls.ts` 驱动原生头部、眨眼、眼眉款式、眉毛升降和九路头发关键形，不叠加 Fourier 身体、眼眉和道具网格后端。身体、猫咪和袖臂的 21 个新增通道映射已准备，共 41 个映射；当前内置 MOC 仍为 v2，新增 18 个参数 ID 及本轮身体 XYZ 关键形须在新原生包导出后同步才可接入。未映射参数保留 MOC 默认值，缺失 ID 不参与写入；physics3、exp3、motion3 不会自动执行。默认 `natural` 模式保留 `cubism-source.ts` 的既有模型与动作后端。

`VoidAnimationOptions` 的配置分为四组：

| 配置 | 内容 |
| --- | --- |
| 基本时间线 | `duration`、`expression`、`seed`、`lookAt`、`targets`、`actions` |
| `motion` | `amount` 人物摆幅、`catAmount` 猫咪幅度，均为 `0–1.5` |
| `hands` | `left`、`right` 道具 ID，`scale` 为 `0.65–1.35`、`angle` 为 `-30–30` 度 |
| `brows` | `expression` 独立眉毛表情或 `follow`，`lift: [左, 右]`、`tilt: [左, 右]` |

只写需要改变的字段即可。当前自然时间轴支持 `4–1199` 秒。`animation.duration` 或 `timeline.duration` 不会更改宿主 composition，场景需要自行匹配两侧时长；最小示例两侧均为 12 秒。设计预览的动态时长应为 `1–30` 整数秒，较长内容通过 production composition 导出。例如 Showcase 的完整时间轴为 84 秒，正式导出为 60 fps、5040 帧；设计预览有意只显示前 30 秒。

## 3. 安排动作

在组件中使用 `animation`，或先创建一个时间轴再传入。以下片段放在 `component()` 内：

```tsx
const timeline = createVoidTimeline({
  duration: 12,
  expression: "confident",
  targets: { marker: [.7, -.12] },
  actions: [
    { at: 1, action: "wave", duration: 2 },
    { at: 4, action: "point", target: "marker", duration: 2.2 },
    { at: 7, action: "motion", name: "thankYou", duration: 2.8 },
  ],
  hands: { right: "conductorBaton" },
});
return <VoidAvatar timeline={timeline} position={[480, 285]} scale={.32} />;
```

此片段需从 `./voidavatar/index.ts` 额外导入 `createVoidTimeline`。动作的 `at` 和 `duration` 单位为秒，并应完整落在时间轴内。视线目标使用 `[-1,1]` 坐标，X 向右、Y 向下，`camera` 为正前方。

内置动作包括 `nod`、`shakeHead`、`wave`、`point`、`thinking`、`explain`、`emphasize`、`lookAt`。角色还提供命名动作 `doubleWave`、`thankYou`、`cheer`、`shy`，通过 `action: "motion"` 与 `name` 使用。动作采样基于绝对时间，支持倒序 seek；无需缓存上一帧姿态。

## 4. 表情、独立眉毛与手持道具

角色共有 13 种表情：`neutral`、`happy`、`confident`、`thinking`、`surprised`、`wink`、`shy`、`sleepy`、`angry`、`sad`、`mischievous`、`curious`、`determined`。枚举由入口原样导出的 `voidavatarExpressionNames` 提供。

```tsx
<VoidAvatar animation={{
  expression: "happy",
  motion: { amount: .8, catAmount: .6 },
  brows: { expression: "curious", lift: [.15, -.1], tilt: [.1, -.08] },
  hands: { left: "foldingFan", right: "magicWand", scale: 1, angle: 0 },
}} />
```

`brows.expression="follow"` 跟随整体表情；升降与倾斜每侧范围均为 `[-1,1]`。眨眼只混合眼部画稿，不改变独立眉毛姿态。

| 道具 ID | 含义 |
| --- | --- |
| `none` | 空手 |
| `magicWand` | 魔法棒 |
| `conductorBaton` | 指挥棒 |
| `microphone` | 麦克风 |
| `bouquet` | 小花束 |
| `heartSign` | 爱心手牌 |
| `lollipop` | 棒棒糖 |
| `coffeeCup` | 咖啡杯 |
| `book` | 小书本 |
| `paintbrush` | 画笔 |
| `foldingFan` | 折扇 |

道具枚举由 `voidavatarHandPropNames` 提供。两手均可独立选择，`hands.scale` 和 `hands.angle` 同时影响两侧；默认值分别为 `1` 和 `0`。握点随已弯曲的手掌移动，身体变换只施加一次。新增素材时，在 `hand-props.ts` 配置运行时 UV 区域、握点与显示高度，并同步 `art/props/asset-metadata.json` 中的生成来源、提示词、哈希与标定记录；随后用真实渲染检查握持位置。

## 5. 自定义布局或镜头

常规场景直接使用 `VoidAvatar` 的布局属性。只有需要变换网格、裁取猫咪或自定义镜头的示例才调用 `await createVoidBackend()`；它已包含完整动作后端与 rig，返回公开 `AvatarBackend` 合同。

不能再给这个后端套一次 `createAvatarMeshRig`，否则身体变换会重复。采样使用 `backend.sample(parameters)`，结束后调用 `backend.dispose()`；包装器负责释放上游一次。自定义时间轴只需实现公开 `AvatarTimeline` 的 `duration` 与纯 `sample(timeSeconds)`。

## 6. 准备、预览与验证

从 Fourier 仓库根目录运行。已有依赖时无需重新安装；缺少依赖时使用项目的 Bun workspace 安装流程。Cubism Core 需另行阅读并接受官方许可：

```bash
bun run avatar:setup-core --accept-license
bun run preview:avatar --demo=idle
bun run preview:avatar --demo=props
bun run verify:avatar --demo=props
bun run verify:avatar --demo=actions --video
bun fourier-avatar/scripts/render-video.ts --demo=showcase --output ./fourier-avatar/verification/showcase.mp4
```

`--demo` 支持 `idle|actions|props|showcase|expressions|hair|cat`，三种入口命令使用同一选择表。`showcase` 正式导出为 84 秒，设计预览为前 30 秒；`props` 为 30 秒，`actions` 为 28 秒。已有视频需明确加 `--overwrite` 才会替换。详细展示列表见 [README](./README.md)。

新增自定义 artifact 可用 SDK 自身预览命令：

```bash
bun run --cwd fourier-sdk preview ./example/MyVoidScene.tsx --open
```

按改动选择检查，记录实际结果：

```bash
bun test fourier-sdk/example/voidavatar
bun test fourier-avatar/scripts/cli.test.ts
bun run --cwd fourier-sdk typecheck
bun run --cwd fourier-sdk tsc --noEmit -p ../fourier-avatar/tsconfig.json
bun run verify:avatar --demo=idle
bun run verify:avatar --demo=props
```

`verify` 检查代表帧和倒序采样；它不等于所有参数极值、所有动作组合或独立 Cubism Viewer 已验收。涉及 SDK 渲染行为时再运行相应 DOM 测试。导出后记录视频元数据与完整解码结果，不把“开始导出”视为成功。

## 7. 源码入口图

```text
VoidAvatar*.tsx 展示入口
  └─ voidavatar/index.ts：组件、时间轴、完整后端、类型与枚举
      ├─ component.tsx / animation.ts：角色组件、配置与时间轴适配
      ├─ natural-timeline.ts / gestures.ts：待机和命名动作
      ├─ cubism-source.ts：默认 Fourier 模式的既有模型与后端
      ├─ cubism-native-source.ts / native-controls.ts：独立原生视图资源与时间轴映射
      ├─ native-head.ts：两种模式共有的头部 XYZ 映射
      ├─ sleeve / hair / cat / cat-eye / painted-eye / hand-props 后端
      └─ demo-rig.ts：共享身体与层级变换
```

`cubism/` 保存默认模式的既有 MOC、model3、图集与来源；`cubism-native/` 保存独立原生视图的新导出包；`art/` 保存默认模式的重绘眼睛、眉毛和十种道具。`showcase-timeline.ts`、`props-timeline.ts` 负责专用展示编排。CLI 位于 `fourier-avatar/scripts/`，统一调用 SDK 预览、取帧和视频宿主。

## 8. 实现边界与迁移

默认模式的头部 XYZ 由既有 MOC 原生参数驱动，其余效果属于 Fourier 网格层。独立 v2 原生导出已包含新眼眉和九路头发关键形，source 模式用 Fourier 时间轴驱动它们。完整身体、猫咪和袖臂映射已准备，仍依赖本轮新工程的保存、对应关键形完成及一致的原生导出包。21 个分段头发旋转参数尚未接入 source 物理解算；复制 physics3 文件不会使它们自动运动，隐藏道具选择也仍待迁移。不要为普通场景修改原始 Cubism 文件。保留角色原始素材、生成提示词、历史交付和资源哈希。

artifact 中不要创建新 ticker、定时器、`requestAnimationFrame`、随机墙钟状态或独立渲染器。React、类型与渲染能力使用公开 SDK import；本地素材使用相对静态 import。资源准备放在现有宿主准备阶段，逐帧采样必须同步且确定。

下表用于把旧的手工 Avatar 组装迁移到类型化角色入口。主示例从 16 项缩减为八项常用 UI 属性，其余控制移到此 API。

| 旧写法 | 新写法 |
| --- | --- |
| `model`、`createBackend`、`rig` 三项组装 | 使用 `<VoidAvatar />` |
| `duration`、`expression`、`seed`、`lookAt`、`targets`、`actions` | 放入 `animation` |
| `idleAmount` / `catAmount` | `animation.motion.amount` / `animation.motion.catAmount` |
| `leftProp` / `rightProp` | `animation.hands.left` / `animation.hands.right` |
| `propScale` / `propAngle` | `animation.hands.scale` / `animation.hands.angle` |
| `browExpression` | `animation.brows.expression` |
| `browLiftL`、`browLiftR` | `animation.brows.lift: [左, 右]` |
| `browTiltL`、`browTiltR` | `animation.brows.tilt: [左, 右]` |
| `motion="source"` | `mode="source"` |
| 同时传 `timeline` 与重复的时长／动作 | 只传 `timeline` |
| `transparent` | 控制外层容器背景；主示例仍提供此 UI 开关 |

维护底层实现前先读对应测试。若 rig 报缺少网格，应检查是否组装了完整后端，不能放宽 SDK 的拓扑校验来掩盖错误。
