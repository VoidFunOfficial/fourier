import { expect, test } from "bun:test";
import { nodeAt } from "../src/author/patches.ts";
import { editDeclaration, timelineItems } from "../src/model/timeline.ts";
import { copyClips } from "../src/model/commands.ts";
import { evaluateTransform } from "../../fourier-render-engine/src/modifiers.ts";
import type { EditCommand } from "../src/model/types.ts";
import { compile, definition, image, transform, wire } from "./fixtures.ts";
function apply(d: ReturnType<typeof definition>, c: EditCommand) {
  const edit = editDeclaration(d, compile(d), c);
  return { ...edit, project: compile(edit.definition) };
}
const path = ["timeline", "a"];
test("split preserves integer-frame animation and references to the original end", () => {
  const d = definition([
    image("a", { at: "10f" }, [
      transform("fade", { duration: "30f", easing: "ease-in-out" }),
    ]),
    image("b", { after: "a" }),
  ]);
  const result = apply(d, { type: "split", path, frame: 23, mode: "preserve" });
  const [left, right, tail] = result.project.nodes;
  expect([
    left!.startFrame,
    left!.durationFrames,
    right!.startFrame,
    right!.durationFrames,
    tail!.startFrame,
  ]).toEqual([10, 13, 23, 17, 40]);
  const original = compile(d).nodes[0]!;
  for (let f = 0; f < 30; f++) {
    const target = f < 13 ? left! : right!;
    if (original.kind === "image" && target.kind === "image")
      expect(
        evaluateTransform(target.modifiers[0] as any, f < 13 ? f : f - 13)
          .opacity,
      ).toBeCloseTo(
        evaluateTransform(original.modifiers[0] as any, f).opacity,
        5,
      );
  }
});
test("split in sequential group does not change downstream timing; trim right advances source", () => {
  const d = definition([
    wire("group", { id: "g", at: "0f", mode: "sequence" }, [
      image("a"),
      image("b"),
    ]),
  ]);
  const r = apply(d, {
    type: "split",
    path: ["timeline", "g", "a"],
    frame: 12,
    mode: "preserve",
  });
  expect(r.project.timeNodes.get("b")!.startFrame).toBe(30);
  const v = definition([
    wire("video", {
      ...image("a", { at: "0f" }).props,
      src: "a.mp4",
      sourceIn: "4f",
      rate: 2,
      audio: false,
      volume: 1,
    }),
  ]);
  const trim = apply(v, {
    type: "split",
    path,
    frame: 12,
    mode: "preserve",
    keep: "right",
  });
  expect(nodeAt(trim.definition.root, path).props.sourceIn).toBe("28f");
  expect(trim.project.nodes[0]!.startFrame).toBe(12);
});
test("duplicate and paste keep selected relative timing and remap modifiers", () => {
  const d = definition([
    image("a", { at: "0f" }, [transform("f")]),
    image("b", { after: "a", offset: "-5f" }),
  ]);
  const result = apply(d, {
    type: "duplicate",
    paths: [path, ["timeline", "b"]],
    startFrame: 100,
    mode: "at",
  });
  expect(result.project.nodes.map((n) => n.startFrame)).toEqual([
    0, 25, 100, 125,
  ]);
  expect(result.project.nodes[2]!.id).not.toBe("a");
  const p = compile(d);
  const clips = copyClips(d, timelineItems(d, p), [path]);
  const pasted = apply(d, {
    type: "paste",
    clips,
    sourcePath: p.sourcePath!,
    startFrame: 90,
    mode: "at",
  });
  expect(pasted.project.nodes.at(-1)!.startFrame).toBe(90);
});
test("group and ungroup preserve visible timing and external references", () => {
  const d = definition([
    image("a", { at: "10f" }),
    image("b", { with: "a", offset: "20f" }),
    image("c", { after: "b" }),
  ]);
  for (const mode of ["sequence", "parallel"] as const) {
    const r = apply(d, {
      type: "group",
      paths: [path, ["timeline", "b"]],
      mode,
    });
    expect(r.project.nodes.map((n) => n.startFrame)).toEqual([10, 30, 60]);
    const g = r.definition.root.children[1]!.children[0]!;
    const u = apply(r.definition, {
      type: "ungroup",
      path: ["timeline", String(g.props.id)],
      mode: "at",
    });
    expect(u.project.nodes.map((n) => n.startFrame)).toEqual([10, 30, 60]);
  }
});
test("rename rewrites references; project settings use compiler validation", () => {
  const d = definition([image("a", { at: "0f" }), image("b", { after: "a" })]);
  const r = apply(d, { type: "rename", path, id: "renamed" });
  expect(nodeAt(r.definition.root, ["timeline", "b"]).props.after).toBe(
    "renamed",
  );
  expect(
    apply(d, { type: "project", canvas: { width: 1280, height: 720 } }).project
      .canvas.width,
  ).toBe(1280);
  expect(() => apply(d, { type: "project", canvas: { width: -1 } })).toThrow();
});
test("native keyframes insert sampled channel values and remove interior samples", () => {
  const d = definition([
    image("a", { at: "10f" }, [transform("f", { duration: "30f" })]),
  ]);
  const r = apply(d, {
    type: "keyframe",
    path: [...path, "f"],
    frame: 20,
    channel: "translateX",
    value: 12,
  });
  const frames = nodeAt(r.definition.root, [...path, "f"]).props
    .keyframes as any[];
  expect(frames).toHaveLength(3);
  expect(frames[1].translateX).toBe(12);
  expect(frames[1].opacity).toBeCloseTo(10 / 29);
  const u = apply(r.definition, {
    type: "keyframe",
    path: [...path, "f"],
    frame: 20,
    channel: "translateX",
    remove: true,
  });
  expect(
    nodeAt(u.definition.root, [...path, "f"]).props.keyframes,
  ).toHaveLength(2);
  expect(() =>
    apply(d, {
      type: "keyframe",
      path: [...path, "f"],
      frame: 10,
      channel: "opacity",
      remove: true,
    }),
  ).toThrow();
});
test("all timeline-changing commands reject absent mode", () => {
  const d = definition([image("a", { at: "0f" })]);
  for (const command of [
    { type: "split", path, frame: 10 },
    { type: "duplicate", paths: [path], startFrame: 40 },
    { type: "group", paths: [path] },
    { type: "modifier", path, localFrame: 0, node: transform("f") },
  ])
    expect(() => apply(d, command as EditCommand)).toThrow("手动选择");
});
