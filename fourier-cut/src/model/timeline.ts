import type {
  AuthorElementWireV1,
  ProjectDefinitionSnapshotV1,
} from "@fourier-video/core/artifact";
import type { ResolvedProject } from "@fourier-video/render-engine";
import { parseTimeToFrames } from "../../../fourier-core/src/time.ts";
import {
  applyAuthorPatches,
  nodeAt,
  nodeKey,
  type AuthorPatch,
  type NodePath,
} from "../author/patches.ts";
import type {
  AdvancedEditCommand,
  EditCommand,
  Impact,
  PlacementMode,
  TimelineItem,
} from "./types.ts";
import { advancedPatches, advancedTypes } from "./commands.ts";

const modifiers = new Set(["motion", "shader", "transform"]);
export const pathKey = (path: NodePath): string => path.join("/");
const expression = (value: unknown): string =>
  typeof value === "string"
    ? value
    : typeof value === "object" && value !== null && "source" in value
      ? String(value.source)
      : "0f";

export function timelineItems(
  definition: ProjectDefinitionSnapshotV1,
  project: ResolvedProject,
): TimelineItem[] {
  const result: TimelineItem[] = [];
  function visit(
    node: AuthorElementWireV1,
    path: string[],
    group?: TimelineItem["group"],
    host?: string,
  ): void {
    const id = nodeKey(node);
    const modifier =
      host === undefined
        ? undefined
        : project.nodes.find((entry) => entry.id === host);
    const time =
      modifiers.has(node.tag) && modifier && modifier.kind !== "audio"
        ? modifier.modifiers.find((entry) => entry.id === id)
        : project.timeNodes.get(id);
    const start =
      time && "absoluteStartFrame" in time
        ? time.absoluteStartFrame
        : (time?.startFrame ?? 0);
    const end =
      time && "absoluteEndFrame" in time
        ? time.absoluteEndFrame
        : (time?.endFrame ?? 0);
    const anchor = group
      ? `${group.mode} · ${group.id}`
      : ["at", "after", "with"]
          .map((key) =>
            node.props[key] === undefined
              ? ""
              : `${key} ${expression(node.props[key])}`,
          )
          .filter(Boolean)
          .join(" ");
    const item: TimelineItem = {
      key: pathKey(path),
      path,
      parent: path.slice(0, -1),
      id,
      kind: node.tag,
      props: node.props,
      startFrame: start,
      endFrame: end,
      durationFrames: time?.durationFrames ?? 0,
      localStartFrame:
        time && "localStartFrame" in time ? time.localStartFrame : start,
      enabled: time?.enabled ?? node.props.enabled !== false,
      resolved: !!time,
      depth: path.length - 2,
      ...(group ? { group } : {}),
      ...(host ? { host } : {}),
      anchor: `${anchor}${node.props.offset === undefined ? "" : ` · offset ${expression(node.props.offset)}`}`,
    };
    const visual = project.nodes.find((entry) => entry.id === id);
    if (visual && visual.kind !== "audio")
      item.visual = {
        x: visual.x,
        y: visual.y,
        width: visual.width,
        height: visual.height,
        rotation: visual.rotation,
        opacity: visual.opacity,
        modifiers: visual.modifiers.filter(
          (modifier) => modifier.kind === "transform",
        ),
      };
    result.push(item);
    for (const child of node.children)
      visit(
        child,
        [...path, nodeKey(child)],
        node.tag === "group"
          ? { id, mode: node.props.mode as "sequence" | "parallel" }
          : undefined,
        modifiers.has(child.tag) ? id : undefined,
      );
  }
  const timeline = definition.root.children.find(
    (node) => node.tag === "timeline",
  );
  for (const node of timeline?.children ?? [])
    visit(node, ["timeline", nodeKey(node)]);
  return result;
}

function integer(value: number, label: string, positive = false): void {
  if (!Number.isSafeInteger(value) || (positive ? value <= 0 : value < 0))
    throw new Error(`${label} 必须是${positive ? "正" : "非负"}整数帧`);
}

function placement(
  item: TimelineItem,
  startFrame: number,
  mode: PlacementMode,
  reference: string | undefined,
  items: TimelineItem[],
  fps: string,
): Pick<Extract<AuthorPatch, { type: "set" }>, "values" | "unset"> {
  integer(startFrame, "开始时间");
  if (!["preserve", "at", "after", "with", "group-offset"].includes(mode))
    throw new Error("请手动选择时间线模式");
  const delta = startFrame - item.startFrame;
  if (mode === "preserve" || mode === "group-offset") {
    if (mode === "group-offset" && !item.group)
      throw new Error("组内偏移只适用于 Group 子节点");
    if (!item.resolved) throw new Error("未解析的节点不能拖动");
    return {
      values: {
        offset: `${parseTimeToFrames(expression(item.props.offset), fps) + delta}f`,
      },
    };
  }
  if (item.group)
    throw new Error("Group 子节点仅支持组内 offset；请先在源码中移出组");
  const localFrame = item.host ? item.localStartFrame + delta : startFrame;
  integer(localFrame, "局部开始时间");
  if (mode === "at")
    return {
      values: { at: `${localFrame}f` },
      unset: ["after", "with", "offset"],
    };
  if (!reference) throw new Error("请选择引用节点");
  const target = items.find(
    (entry) =>
      entry.id === reference &&
      (item.host ? entry.host === item.host : !entry.host),
  );
  if (!target || target.key === item.key || !target.resolved)
    throw new Error("引用节点无效");
  const base = mode === "after" ? target.endFrame : target.startFrame;
  return {
    values: { [mode]: reference, offset: `${startFrame - base}f` },
    unset: ["at", mode === "after" ? "with" : "after"],
  };
}

export function commandPatches(
  definition: ProjectDefinitionSnapshotV1,
  project: ResolvedProject,
  input: EditCommand,
): AuthorPatch[] {
  const items = timelineItems(definition, project);
  if (advancedTypes.has(input.type))
    return advancedPatches(
      definition,
      project,
      input as AdvancedEditCommand,
      items,
      (child) => commandPatches(definition, project, child),
    );
  const command = input as Exclude<EditCommand, AdvancedEditCommand>;
  const item =
    "path" in command
      ? items.find((entry) => entry.key === pathKey(command.path))
      : undefined;
  if ("path" in command && !item) throw new Error("未找到要编辑的节点");
  if (command.type === "move")
    return [
      {
        type: "set",
        path: command.path,
        ...placement(
          item!,
          command.startFrame,
          command.mode,
          command.reference,
          items,
          project.canvas.fpsSource,
        ),
      },
    ];
  if (command.type === "resize") {
    if (!["preserve", "at"].includes(command.mode))
      throw new Error("请手动选择时间线模式");
    integer(command.durationFrames, "时长", true);
    if (item!.props.record === true && item!.props.recordSrc)
      throw new Error("配音字幕时长由音频推导，请先移除配音再调整时长");
    if (item!.kind === "group" || item!.props.tts !== undefined)
      throw new Error("Group / TTS 时长由内容推导，不能直接修改");
    const anchor =
      command.mode === "at"
        ? placement(
            item!,
            item!.startFrame,
            "at",
            undefined,
            items,
            project.canvas.fpsSource,
          )
        : { values: {} };
    return [
      {
        type: "set",
        path: command.path,
        ...anchor,
        values: { ...anchor.values, duration: `${command.durationFrames}f` },
      },
    ];
  }
  if (command.type === "properties") {
    const forbidden = new Set([
      "id",
      "children",
      "at",
      "after",
      "with",
      "offset",
      "duration",
    ]);
    if (Object.keys(command.values).some((key) => forbidden.has(key)))
      throw new Error("时间与 ID 字段必须通过时间线操作修改");
    const values = { ...command.values };
    if (item?.kind === "subtitle" && values.record === false && item.props.duration === undefined)
      values.duration = `${item.durationFrames}f`;
    return [{ type: "set", path: command.path, values }];
  }
  if (command.type === "add") {
    if (!["at", "after", "with", "group-offset"].includes(command.mode))
      throw new Error("请手动选择时间线模式");
    integer(command.startFrame, "开始时间");
    const parent = nodeAt(definition.root, command.parent);
    if (!["timeline", "group"].includes(parent.tag))
      throw new Error("片段只能添加到 Timeline 或 Group");
    if (items.some((entry) => entry.id === command.node.props.id))
      throw new Error("节点 ID 已存在");
    const node = structuredClone(command.node);
    const props = { ...node.props };
    for (const key of ["at", "after", "with", "offset"]) delete props[key];
    if (parent.tag === "group") {
      if (command.mode !== "group-offset")
        throw new Error("Group 子节点必须手动选择组内偏移");
      const group = items.find(
        (entry) => entry.key === pathKey(command.parent),
      )!;
      const index =
        command.before === undefined
          ? parent.children.length
          : parent.children.findIndex(
              (child) => nodeKey(child) === command.before,
            );
      if (index < 0) throw new Error("插入位置无效");
      const previous =
        index > 0
          ? items.find(
              (entry) =>
                entry.key ===
                pathKey([
                  ...command.parent,
                  nodeKey(parent.children[index - 1]!),
                ]),
            )
          : undefined;
      const base =
        parent.props.mode === "sequence" && previous
          ? previous.endFrame
          : group.startFrame;
      props.offset = `${command.startFrame - base}f`;
    } else if (command.mode === "at") props.at = `${command.startFrame}f`;
    else {
      if (command.mode === "group-offset" || !command.reference)
        throw new Error("请选择引用节点");
      const target = items.find(
        (entry) => entry.id === command.reference && !entry.host,
      );
      if (!target) throw new Error("引用节点不存在");
      props[command.mode] = command.reference;
      props.offset = `${command.startFrame - (command.mode === "after" ? target.endFrame : target.startFrame)}f`;
    }
    return [
      {
        type: "insert",
        parent: command.parent,
        ...(command.before === undefined ? {} : { before: command.before }),
        node: { ...node, props },
      },
    ];
  }
  if (!["freeze", "reconnect"].includes(command.mode))
    throw new Error("请手动选择删除后的时间线模式");
  let removePath = command.path;
  // Removing the last member also removes its now-empty Group; this appears in the impact preview.
  if (
    item!.group &&
    nodeAt(definition.root, item!.parent).children.length === 1
  )
    removePath = item!.parent;
  const isRemoved = (entry: TimelineItem): boolean =>
    entry.key === pathKey(removePath) ||
    entry.key.startsWith(`${pathKey(removePath)}/`);
  const removed = new Set(items.filter(isRemoved).map((entry) => entry.id));
  const remaining = items.filter((entry) => !isRemoved(entry));
  const patches: AuthorPatch[] = [{ type: "remove", path: removePath }];
  if (command.mode === "reconnect") {
    const dependents = remaining.filter(
      (entry) =>
        (item!.host ? entry.host === item!.host : !entry.host) &&
        [entry.props.after, entry.props.with].some(
          (value) => typeof value === "string" && removed.has(value),
        ),
    );
    if (
      dependents.length &&
      (!command.reference || removed.has(command.reference))
    )
      throw new Error("有节点引用被删片段，请手动选择重连目标");
    for (const dependent of dependents)
      patches.push({
        type: "set",
        path: dependent.path,
        values: {
          [dependent.props.after ? "after" : "with"]: command.reference,
        },
      });
  } else {
    for (const entry of remaining) {
      if (
        !entry.resolved ||
        (item!.host ? entry.host !== item!.host : !!entry.host)
      )
        continue;
      if (entry.group) {
        const group = remaining.find(
          (candidate) =>
            candidate.id === entry.group!.id && candidate.kind === "group",
        )!;
        const siblings = remaining.filter(
          (candidate) => candidate.group?.id === entry.group!.id,
        );
        const previous = siblings[siblings.indexOf(entry) - 1];
        const base =
          entry.group.mode === "sequence" && previous
            ? previous.endFrame
            : group.startFrame;
        patches.push({
          type: "set",
          path: entry.path,
          values: { offset: `${entry.startFrame - base}f` },
        });
      } else
        patches.push({
          type: "set",
          path: entry.path,
          values: {
            at: `${entry.host ? entry.localStartFrame : entry.startFrame}f`,
          },
          unset: ["after", "with", "offset"],
        });
    }
  }
  return patches;
}

export function editDeclaration(
  definition: ProjectDefinitionSnapshotV1,
  project: ResolvedProject,
  command: EditCommand,
): { definition: ProjectDefinitionSnapshotV1; patches: AuthorPatch[] } {
  const patches = commandPatches(definition, project, command);
  return { definition: applyAuthorPatches(definition, patches), patches };
}

export function changes(
  before: TimelineItem[],
  after: TimelineItem[],
): Impact[] {
  const result: Impact[] = [];
  for (const old of before) {
    const next = after.find((entry) => entry.key === old.key);
    if (
      !next ||
      old.startFrame !== next.startFrame ||
      old.endFrame !== next.endFrame ||
      JSON.stringify(old.props) !== JSON.stringify(next.props)
    )
      result.push({
        id: old.id,
        kind: next ? "changed" : "removed",
        before: { start: old.startFrame, end: old.endFrame },
        ...(next
          ? { after: { start: next.startFrame, end: next.endFrame } }
          : {}),
        anchor: next?.anchor ?? old.anchor,
      });
  }
  for (const entry of after)
    if (!before.some((old) => old.key === entry.key))
      result.push({
        id: entry.id,
        kind: "added",
        after: { start: entry.startFrame, end: entry.endFrame },
        anchor: entry.anchor,
      });
  return result;
}
