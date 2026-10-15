import type {
  AuthorElementWireV1,
  ProjectDefinitionSnapshotV1,
} from "@fourier-video/core/artifact";
import type {
  ResolvedProject,
  TransformNode,
} from "@fourier-video/render-engine";
import { parseTimeToFrames } from "../../../fourier-core/src/time.ts";
import { evaluateTransform } from "../../../fourier-render-engine/src/modifiers.ts";
import {
  nodeAt,
  nodeKey,
  type AuthorPatch,
  type NodePath,
} from "../author/patches.ts";
import type {
  AdvancedEditCommand,
  ClipboardClip,
  EditCommand,
  TimelineItem,
} from "./types.ts";

export const advancedTypes = new Set([
  "split",
  "duplicate",
  "paste",
  "group",
  "ungroup",
  "project",
  "rename",
  "modifier",
  "keyframe",
  "batch",
]);
const channels = [
  "translateX",
  "translateY",
  "scaleX",
  "scaleY",
  "rotation",
  "opacity",
] as const;
export const identityChannels = {
  translateX: 0,
  translateY: 0,
  scaleX: 1,
  scaleY: 1,
  rotation: 0,
  opacity: 1,
};
const key = (path: NodePath) => path.join("/");
const time = (value: unknown, fps: string) =>
  parseTimeToFrames(typeof value === "string" ? value : "0f", fps);
const uid = (base: string) => `${base}-${crypto.randomUUID().slice(0, 8)}`;
const withoutAnchors = (props: Readonly<Record<string, unknown>>) => {
  const next = { ...props };
  for (const name of ["at", "after", "with", "offset"]) delete next[name];
  return next;
};
function roots(paths: NodePath[]): NodePath[] {
  const unique = [...new Map(paths.map((path) => [key(path), path])).values()];
  return unique.filter(
    (path) =>
      !unique.some(
        (parent) =>
          parent.length < path.length &&
          key(path).startsWith(`${key(parent)}/`),
      ),
  );
}
function cloneNodes(
  nodes: readonly AuthorElementWireV1[],
): AuthorElementWireV1[] {
  const ids = new Map<string, string>();
  const collect = (node: AuthorElementWireV1) => {
    ids.set(nodeKey(node), uid(nodeKey(node)));
    node.children.forEach(collect);
  };
  nodes.forEach(collect);
  const clone = (node: AuthorElementWireV1): AuthorElementWireV1 => ({
    ...structuredClone(node),
    props: {
      ...node.props,
      id: ids.get(nodeKey(node)),
      ...(typeof node.props.after === "string" && ids.has(node.props.after)
        ? { after: ids.get(node.props.after) }
        : {}),
      ...(typeof node.props.with === "string" && ids.has(node.props.with)
        ? { with: ids.get(node.props.with) }
        : {}),
    },
    children: node.children.map(clone),
  });
  return nodes.map(clone);
}
export function copyClips(
  definition: ProjectDefinitionSnapshotV1,
  items: TimelineItem[],
  paths: NodePath[],
): ClipboardClip[] {
  return roots(paths).map((path) => {
    const item = items.find((item) => key(item.path) === key(path));
    if (!item || item.host)
      throw new Error("请选择时间线片段；动画使用关键帧编辑器复制");
    return {
      node: structuredClone(nodeAt(definition.root, path)),
      startFrame: item.startFrame,
      durationFrames: item.durationFrames,
    };
  });
}
function integer(value: number, min = 0) {
  if (!Number.isSafeInteger(value) || value < min)
    throw new Error(`时间必须是大于等于 ${min} 的整数帧`);
}
function replaceNode(
  definition: ProjectDefinitionSnapshotV1,
  path: NodePath,
  nodes: AuthorElementWireV1[],
): AuthorPatch[] {
  const parent = nodeAt(definition.root, path.slice(0, -1));
  const index = parent.children.findIndex(
    (child) => nodeKey(child) === path.at(-1),
  );
  const before = parent.children[index + 1];
  return [
    { type: "remove", path },
    ...nodes.map((node) => ({
      type: "insert" as const,
      parent: path.slice(0, -1),
      ...(before ? { before: nodeKey(before) } : {}),
      node,
    })),
  ];
}
function trimNode(
  node: AuthorElementWireV1,
  item: TimelineItem,
  project: ResolvedProject,
  from: number,
  duration: number,
): AuthorElementWireV1 {
  if (
    item.kind === "group" ||
    item.kind === "react" ||
    item.host ||
    item.props.tts ||
    (item.props.record === true && !!item.props.recordSrc)
  )
    throw new Error("该片段的时间由组件或内容驱动；请进入模块调整内容范围");
  if (node.children.some((child) => child.tag !== "transform"))
    throw new Error(
      "包含 Motion / Shader 的片段请先进入组件调整；剪切不会丢弃其动画",
    );
  const props: Record<string, unknown> = {
    ...node.props,
    duration: `${duration}f`,
  };
  if (["audio", "video"].includes(node.tag)) {
    props.sourceIn = `${time(node.props.sourceIn, project.canvas.fpsSource) + Math.round(from * Number(node.props.rate ?? 1))}f`;
  }
  if (["scene", "template"].includes(node.tag)) {
    const start = time(node.props.sourceIn, project.canvas.fpsSource) + from;
    props.sourceIn = `${start}f`;
    props.sourceOut = `${start + duration}f`;
  }
  const resolved = project.nodes.find((entry) => entry.id === item.id);
  const children = node.children.map((child) => {
    const modifier =
      resolved && resolved.kind !== "audio"
        ? resolved.modifiers.find((entry) => entry.id === nodeKey(child))
        : undefined;
    if (!modifier || modifier.kind !== "transform")
      throw new Error("动画未解析");
    // Sample native interpolation at integer frames so the cut does not restart easing.
    const samples = Array.from(
      { length: Math.max(2, duration) },
      (_, index) => ({
        offset: index / (Math.max(2, duration) - 1),
        ...evaluateTransform(modifier, from + Math.min(index, duration - 1)),
      }),
    );
    const same = samples.every((sample) =>
      channels.every((channel) => sample[channel] === samples[0]![channel]),
    );
    return {
      ...child,
      props: {
        ...withoutAnchors(child.props),
        at: "0f",
        duration: `${duration}f`,
        fill: "both",
        easing: "linear",
        keyframes: same ? [samples[0], { ...samples[0], offset: 1 }] : samples,
      },
    };
  });
  return { ...node, props, children };
}

export function advancedPatches(
  definition: ProjectDefinitionSnapshotV1,
  project: ResolvedProject,
  command: AdvancedEditCommand,
  items: TimelineItem[],
  basic: (command: EditCommand) => AuthorPatch[],
): AuthorPatch[] {
  const find = (path: NodePath) => {
    const item = items.find((item) => key(item.path) === key(path));
    if (!item) throw new Error("未找到要编辑的片段");
    return item;
  };
  if (command.type === "batch") {
    if (
      !Array.isArray(command.commands) ||
      !command.commands.length ||
      command.commands.length > 500
    )
      throw new Error("批量编辑数量无效");
    // Batch commands are projected against one revision, then compiled and committed atomically.
    return command.commands.flatMap((child) => {
      if ((child as EditCommand).type === "batch")
        throw new Error("不支持嵌套批量命令");
      return basic(child);
    });
  }
  if (command.type === "project") {
    const values = command.values ?? {};
    const canvas = command.canvas ?? {};
    if (
      Object.keys(values).some(
        (name) => !["id", "audioSampleRate"].includes(name),
      ) ||
      Object.keys(canvas).some(
        (name) => !["width", "height", "fps", "background"].includes(name),
      )
    )
      throw new Error("工程设置包含无效字段");
    return [
      { type: "set", path: [], values },
      { type: "set", path: ["canvas"], values: canvas },
    ];
  }
  if (command.type === "rename") {
    const item = find(command.path);
    if (!/^[\p{L}\p{N}_-]{1,100}$/u.test(command.id))
      throw new Error("ID 仅支持文字、数字、下划线和短横线");
    if (
      items.some(
        (other) =>
          other.id === command.id &&
          other.key !== item.key &&
          other.host === item.host,
      )
    )
      throw new Error("节点 ID 已存在");
    return [
      { type: "set", path: item.path, values: { id: command.id } },
      ...items
        .filter((other) => other.key !== item.key && other.host === item.host)
        .flatMap((other) => {
          const values: Record<string, string> = {};
          for (const prop of ["after", "with"])
            if (other.props[prop] === item.id) values[prop] = command.id;
          return Object.keys(values).length
            ? [{ type: "set" as const, path: other.path, values }]
            : [];
        }),
    ];
  }
  if (command.type === "split") {
    if (!["preserve", "at"].includes(command.mode))
      throw new Error("请手动选择时间线模式");
    const item = find(command.path);
    integer(command.frame);
    if (command.frame <= item.startFrame || command.frame >= item.endFrame)
      throw new Error("播放头必须在所选片段内部");
    const cut = command.frame - item.startFrame;
    const node = nodeAt(definition.root, item.path);
    const keep = command.keep ?? "both";
    if (!["both", "left", "right"].includes(keep))
      throw new Error("剪切模式无效");
    let left = trimNode(node, item, project, 0, cut);
    let right = trimNode(node, item, project, cut, item.durationFrames - cut);
    if (command.mode === "at" && item.group)
      throw new Error("Group 内请使用保留逻辑关系");
    if (command.mode === "at")
      left = {
        ...left,
        props: { ...withoutAnchors(left.props), at: `${item.startFrame}f` },
      };
    if (keep === "right") {
      const anchor = basic({
        type: "move",
        path: item.path,
        startFrame: command.frame,
        mode: command.mode,
      })[0]!;
      if (anchor.type !== "set") throw new Error("无效起点");
      const props = { ...right.props, ...anchor.values };
      for (const field of anchor.unset ?? []) delete props[field];
      right = { ...right, props };
      return replaceNode(definition, item.path, [right]);
    }
    if (keep === "left") return replaceNode(definition, item.path, [left]);
    const rightId = uid(item.id);
    right = {
      ...right,
      children: cloneNodes(right.children),
      props: {
        ...withoutAnchors(right.props),
        id: rightId,
        ...(item.group
          ? {
              offset:
                item.group.mode === "sequence"
                  ? "0f"
                  : `${time(item.props.offset, project.canvas.fpsSource) + cut}f`,
            }
          : command.mode === "at"
            ? { at: `${command.frame}f` }
            : { after: item.id, offset: "0f" }),
      },
    };
    const patches = replaceNode(definition, item.path, [left, right]);
    // References to the end of the original clip continue to mean the whole clip.
    for (const dependent of items)
      if (
        !dependent.host &&
        dependent.key !== item.key &&
        dependent.props.after === item.id
      )
        patches.push({
          type: "set",
          path: dependent.path,
          values: { after: rightId },
        });
    return patches;
  }
  if (command.type === "duplicate" || command.type === "paste") {
    integer(command.startFrame);
    if (!["at", "after", "with", "group-offset"].includes(command.mode))
      throw new Error("请手动选择时间线模式");
    const clips =
      command.type === "duplicate"
        ? copyClips(definition, items, command.paths)
        : command.clips;
    if (!clips.length || clips.length > 200)
      throw new Error("复制片段数量无效");
    if (command.type === "paste" && command.sourcePath !== project.sourcePath)
      throw new Error("跨工程粘贴前请先导入对应素材");
    const nodes = cloneNodes(clips.map((clip) => clip.node));
    const base = Math.min(...clips.map((clip) => clip.startFrame));
    const group =
      command.type === "duplicate" ? find(command.paths[0]!).group : undefined;
    const parent =
      group && command.type === "duplicate"
        ? find(command.paths[0]!).parent
        : ["timeline"];
    if (
      command.type === "duplicate" &&
      command.paths.some((path) => key(find(path).parent) !== key(parent))
    )
      throw new Error("请先分别复制不同 Group 的片段");
    if (!!group !== (command.mode === "group-offset"))
      throw new Error(
        group ? "Group 内请选择组内偏移" : "主时间线请选择 at / after / with",
      );
    const patches: AuthorPatch[] = [];
    let previousEnd =
      items.filter((item) => key(item.parent) === key(parent)).at(-1)
        ?.endFrame ?? 0;
    nodes.forEach((node, index) => {
      const start = command.startFrame + clips[index]!.startFrame - base;
      const props = withoutAnchors(node.props);
      if (group) {
        const origin =
          group.mode === "sequence" ? previousEnd : find(parent).startFrame;
        props.offset = `${start - origin}f`;
      } else if (command.mode === "at") props.at = `${start}f`;
      else {
        const reference = items.find(
          (item) => item.id === command.reference && !item.host,
        );
        if (!reference) throw new Error("请选择引用节点");
        props[command.mode] = reference.id;
        props.offset = `${start - (command.mode === "after" ? reference.endFrame : reference.startFrame)}f`;
      }
      previousEnd = start + clips[index]!.durationFrames;
      patches.push({ type: "insert", parent, node: { ...node, props } });
    });
    return patches;
  }
  if (command.type === "group") {
    if (!["parallel", "sequence"].includes(command.mode))
      throw new Error("请手动选择 Group 模式");
    const selected = roots(command.paths).map(find);
    if (
      !selected.length ||
      selected.some(
        (item) => item.host || key(item.parent) !== key(selected[0]!.parent),
      )
    )
      throw new Error("请在同一层级选择片段");
    const ordered = items.filter((item) =>
      selected.some((other) => other.key === item.key),
    );
    const start = Math.min(...ordered.map((item) => item.startFrame));
    let end = start;
    const children = ordered.map((item) => {
      const node = nodeAt(definition.root, item.path);
      const props = {
        ...withoutAnchors(node.props),
        offset: `${item.startFrame - (command.mode === "sequence" ? end : start)}f`,
      };
      end = item.endFrame;
      return { ...node, props };
    });
    const first = ordered[0]!;
    const groupProps: Record<string, unknown> = {
      id: uid("group"),
      mode: command.mode,
    };
    if (first.group)
      groupProps.offset = `${time(first.props.offset, project.canvas.fpsSource) + start - first.startFrame}f`;
    else groupProps.at = `${start}f`;
    return [
      {
        type: "insert",
        parent: first.parent,
        before: first.id,
        node: { revision: 1, tag: "group", props: groupProps, children },
      },
      ...ordered.map((item) => ({ type: "remove" as const, path: item.path })),
    ];
  }
  if (command.type === "ungroup") {
    if (command.mode !== "at") throw new Error("请手动选择展开后的时间线模式");
    const group = find(command.path);
    if (group.kind !== "group" || group.group)
      throw new Error("请先展开外层 Group");
    const node = nodeAt(definition.root, group.path);
    const children = node.children.map((child) => {
      const item = find([...group.path, nodeKey(child)]);
      return {
        ...child,
        props: { ...withoutAnchors(child.props), at: `${item.startFrame}f` },
      };
    });
    const patches = replaceNode(definition, group.path, children);
    for (const item of items)
      if ([item.props.after, item.props.with].includes(group.id))
        patches.push({
          type: "set",
          path: item.path,
          values: { at: `${item.startFrame}f` },
          unset: ["after", "with", "offset"],
        });
    return patches;
  }
  if (command.type === "modifier") {
    const item = find(command.path);
    if (!["image", "video", "text", "subtitle", "react"].includes(item.kind))
      throw new Error("该片段不支持视觉动画");
    if (!["transform", "motion", "shader"].includes(command.node.tag))
      throw new Error("无效的动画节点");
    if (!["at", "after", "with"].includes(command.mode))
      throw new Error("请手动选择时间线模式");
    integer(command.localFrame);
    const props = withoutAnchors(command.node.props);
    if (command.mode === "at") props.at = `${command.localFrame}f`;
    else {
      const target = items.find(
        (other) => other.id === command.reference && other.host === item.id,
      );
      if (!target) throw new Error("请选择同一宿主内的引用动画");
      props[command.mode] = target.id;
      props.offset = `${command.localFrame - target.localStartFrame - (command.mode === "after" ? target.durationFrames : 0)}f`;
    }
    return [
      { type: "insert", parent: item.path, node: { ...command.node, props } },
    ];
  }
  if (command.type === "keyframe") {
    if (!channels.includes(command.channel as (typeof channels)[number]))
      throw new Error("无效的动画属性");
    const item = find(command.path);
    const node = nodeAt(definition.root, item.path);
    if (item.kind !== "transform") throw new Error("请先添加 Transform 动画");
    integer(command.frame);
    if (command.frame < item.startFrame || command.frame >= item.endFrame)
      throw new Error("播放头必须位于动画范围内");
    const offset =
      (command.frame - item.startFrame) / Math.max(1, item.durationFrames - 1);
    const host = project.nodes.find((host) => host.id === item.host);
    const transform =
      host && host.kind !== "audio"
        ? (host.modifiers.find(
            (modifier) => modifier.id === item.id,
          ) as TransformNode)
        : undefined;
    if (!transform) throw new Error("动画未解析");
    let keyframes = [...transform.keyframes];
    const existing = keyframes.findIndex(
      (frame) =>
        Math.abs(frame.offset - offset) <
        0.5 / Math.max(1, item.durationFrames - 1),
    );
    if (command.remove) {
      if (existing <= 0 || existing === keyframes.length - 1)
        throw new Error("首尾关键帧必须保留");
      keyframes.splice(existing, 1);
    } else {
      if (!Number.isFinite(command.value))
        throw new Error("关键帧值必须是数字");
      const values = evaluateTransform(
        transform,
        command.frame - (host?.startFrame ?? 0),
      );
      const sample = { ...values, offset, [command.channel]: command.value };
      if (existing >= 0)
        keyframes[existing] = {
          ...keyframes[existing]!,
          [command.channel]: command.value,
        };
      else keyframes.push(sample);
      keyframes.sort((a, b) => a.offset - b.offset);
    }
    return [
      {
        type: "set",
        path: item.path,
        values: {
          keyframes,
          ...(command.easing ? { easing: command.easing } : {}),
        },
      },
    ];
  }
  throw new Error("未支持的编辑操作");
}
