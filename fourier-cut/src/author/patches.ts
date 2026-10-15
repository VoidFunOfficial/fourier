import type {
  AuthorElementWireV1,
  ProjectDefinitionSnapshotV1,
} from "@fourier-video/core/artifact";

export type NodePath = readonly string[];
export type AuthorPatch =
  | {
      type: "set";
      path: NodePath;
      values: Readonly<Record<string, unknown>>;
      unset?: readonly string[];
    }
  | {
      type: "insert";
      parent: NodePath;
      before?: string;
      node: AuthorElementWireV1;
    }
  | { type: "remove"; path: NodePath };

export function nodeKey(node: AuthorElementWireV1): string {
  return typeof node.props.id === "string" ? node.props.id : node.tag;
}

export function nodeAt(
  root: AuthorElementWireV1,
  path: NodePath,
): AuthorElementWireV1 {
  let node = root;
  for (const key of path) {
    const matches = node.children.filter((child) => nodeKey(child) === key);
    if (matches.length !== 1)
      throw new Error(`节点路径已变化或不唯一: ${path.join("/")}`);
    node = matches[0]!;
  }
  return node;
}

function update(
  root: AuthorElementWireV1,
  path: NodePath,
  change: (node: AuthorElementWireV1) => AuthorElementWireV1,
): AuthorElementWireV1 {
  if (path.length === 0) return change(root);
  nodeAt(root, [path[0]!]);
  return {
    ...root,
    children: root.children.map((child) =>
      nodeKey(child) === path[0] ? update(child, path.slice(1), change) : child,
    ),
  };
}

/** Author data only. Never writes solved frame positions back into the declaration. */
export function applyAuthorPatches(
  definition: ProjectDefinitionSnapshotV1,
  patches: readonly AuthorPatch[],
): ProjectDefinitionSnapshotV1 {
  let root = definition.root;
  for (const patch of patches) {
    if (patch.type === "set") {
      root = update(root, patch.path, (node) => {
        const props = { ...node.props, ...patch.values };
        for (const key of patch.unset ?? []) delete props[key];
        return { ...node, props };
      });
    } else if (patch.type === "remove") {
      if (patch.path.length === 0) throw new Error("不能删除工程根节点");
      nodeAt(root, patch.path);
      root = update(root, patch.path.slice(0, -1), (node) => ({
        ...node,
        children: node.children.filter(
          (child) => nodeKey(child) !== patch.path.at(-1),
        ),
      }));
    } else {
      root = update(root, patch.parent, (node) => {
        if (
          node.children.some((child) => nodeKey(child) === nodeKey(patch.node))
        )
          throw new Error(`节点 ID 已存在: ${nodeKey(patch.node)}`);
        const index =
          patch.before === undefined
            ? node.children.length
            : node.children.findIndex(
                (child) => nodeKey(child) === patch.before,
              );
        if (index < 0) throw new Error(`插入位置已变化: ${patch.before}`);
        const children = [...node.children];
        children.splice(index, 0, patch.node);
        return { ...node, children };
      });
    }
  }
  return { ...definition, root };
}
