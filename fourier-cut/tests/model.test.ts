import { describe, expect, test } from "bun:test";
import { applyAuthorPatches, nodeAt } from "../src/author/patches.ts";
import {
  changes,
  editDeclaration,
  timelineItems,
} from "../src/model/timeline.ts";
import type { EditCommand } from "../src/model/types.ts";
import { compile, definition, image, transform, wire } from "./fixtures.ts";

const chain = () =>
  definition([
    image("a", { at: "1s", duration: "30f" }),
    image("b", { after: "a", offset: "-5f" }),
    image("c", { with: "b", offset: "3f" }),
  ]);
const group = (mode = "sequence") =>
  definition([
    wire("group", { id: "g", mode, at: "20f" }, [
      image("a"),
      image("b", { offset: "-5f" }),
      image("c", { duration: "10f" }),
    ]),
    image("tail", { after: "g", duration: "10f" }),
  ]);
function apply(value: ReturnType<typeof definition>, command: EditCommand) {
  const edit = editDeclaration(value, compile(value), command);
  return { ...edit, project: compile(edit.definition) };
}

describe("Fourier Cut preserves the author timeline", () => {
  test("moving an after node edits offset and propagates with dependents", () => {
    const value = chain();
    const edited = apply(value, {
      type: "move",
      path: ["timeline", "b"],
      startFrame: 75,
      mode: "preserve",
    });
    expect(
      nodeAt(edited.definition.root, ["timeline", "b"]).props,
    ).toMatchObject({ after: "a", offset: "15f" });
    expect(
      nodeAt(edited.definition.root, ["timeline", "b"]).props.at,
    ).toBeUndefined();
    expect(edited.project.timeNodes.get("c")!.startFrame).toBe(78);
    expect(compile(value).timeNodes.get("b")!.startFrame).toBe(55);
  });
  test("at mode explicitly detaches a relationship, never silently", () => {
    const edited = apply(chain(), {
      type: "move",
      path: ["timeline", "b"],
      startFrame: 80,
      mode: "at",
    });
    const props = nodeAt(edited.definition.root, ["timeline", "b"]).props;
    expect(props.at).toBe("80f");
    expect(props.after).toBeUndefined();
    expect(props.offset).toBeUndefined();
    expect(edited.project.timeNodes.get("c")!.startFrame).toBe(83);
  });
  test("explicit with and after calculate offsets in Fourier integer frames", () => {
    const edited = apply(chain(), {
      type: "move",
      path: ["timeline", "c"],
      startFrame: 40,
      mode: "with",
      reference: "a",
    });
    expect(
      nodeAt(edited.definition.root, ["timeline", "c"]).props,
    ).toMatchObject({ with: "a", offset: "10f" });
    expect(edited.project.timeNodes.get("c")!.startFrame).toBe(40);
  });
  test("forward references, self references and negative starts are rejected by the owning compiler", () => {
    expect(() =>
      apply(chain(), {
        type: "move",
        path: ["timeline", "a"],
        startFrame: 10,
        mode: "after",
        reference: "c",
      }),
    ).toThrow();
    expect(() =>
      apply(chain(), {
        type: "move",
        path: ["timeline", "a"],
        startFrame: 10,
        mode: "after",
        reference: "a",
      }),
    ).toThrow();
    expect(() =>
      apply(chain(), {
        type: "move",
        path: ["timeline", "a"],
        startFrame: -1,
        mode: "at",
      }),
    ).toThrow();
    expect(() =>
      apply(chain(), {
        type: "move",
        path: ["timeline", "a"],
        startFrame: 1.3,
        mode: "at",
      }),
    ).toThrow();
  });
  test("every move/add/delete/resize rejects a missing mode, including no-op moves", () => {
    const commands = [
      { type: "move", path: ["timeline", "a"], startFrame: 30 },
      { type: "resize", path: ["timeline", "a"], durationFrames: 30 },
      { type: "add", parent: ["timeline"], node: image("new"), startFrame: 0 },
      { type: "delete", path: ["timeline", "a"] },
    ];
    for (const command of commands)
      expect(() => apply(chain(), command as unknown as EditCommand)).toThrow(
        "手动选择",
      );
  });
  test("compound literals and non-integer FPS use the Fourier parser, with no cumulative seconds rounding", () => {
    const value = definition(
      [
        image("a", { at: "1s2f", offset: "-500ms", duration: "1s" }),
        image("b", { after: "a" }),
      ],
      29.97,
    );
    expect(compile(value).timeNodes.get("a")!.startFrame).toBe(17);
    const edited = apply(value, {
      type: "move",
      path: ["timeline", "a"],
      startFrame: 18,
      mode: "preserve",
    });
    expect(
      nodeAt(edited.definition.root, ["timeline", "a"]).props,
    ).toMatchObject({ at: "1s2f", offset: "-14f" });
    expect(edited.project.timeNodes.get("b")!.startFrame).toBe(48);
  });
  test("sequence children are offset-only, with cursor and negative overlap semantics", () => {
    const edited = apply(group(), {
      type: "move",
      path: ["timeline", "g", "b"],
      startFrame: 60,
      mode: "group-offset",
    });
    expect(edited.project.timeNodes.get("a")!.startFrame).toBe(20);
    expect(edited.project.timeNodes.get("b")!.startFrame).toBe(60);
    expect(edited.project.timeNodes.get("c")!.startFrame).toBe(90);
    expect(edited.project.timeNodes.get("tail")!.startFrame).toBe(100);
    expect(
      nodeAt(edited.definition.root, ["timeline", "g", "b"]).props.at,
    ).toBeUndefined();
    expect(() =>
      apply(group(), {
        type: "move",
        path: ["timeline", "g", "b"],
        startFrame: 60,
        mode: "at",
      }),
    ).toThrow("Group");
  });
  test("parallel group duration is max(end); after-group changes while siblings stay put", () => {
    const edited = apply(group("parallel"), {
      type: "move",
      path: ["timeline", "g", "b"],
      startFrame: 60,
      mode: "group-offset",
    });
    expect(edited.project.timeNodes.get("a")!.startFrame).toBe(20);
    expect(edited.project.timeNodes.get("c")!.startFrame).toBe(20);
    expect(edited.project.timeNodes.get("tail")!.startFrame).toBe(90);
  });
  test("moving an entire group retains child declarations", () => {
    const before = group();
    const edited = apply(before, {
      type: "move",
      path: ["timeline", "g"],
      startFrame: 40,
      mode: "preserve",
    });
    expect(nodeAt(edited.definition.root, ["timeline", "g"]).children).toEqual(
      nodeAt(before.root, ["timeline", "g"]).children,
    );
    expect(edited.project.timeNodes.get("a")!.startFrame).toBe(40);
    expect(edited.project.timeNodes.get("tail")!.startFrame).toBe(105);
  });
  test("insert in the middle of a sequence uses its previous cursor and shifts following children", () => {
    const edited = apply(group(), {
      type: "add",
      parent: ["timeline", "g"],
      before: "b",
      node: image("insert", { duration: "7f" }),
      startFrame: 50,
      mode: "group-offset",
    });
    expect(edited.project.timeNodes.get("insert")!.startFrame).toBe(50);
    expect(edited.project.timeNodes.get("b")!.startFrame).toBe(52);
    expect(edited.project.timeNodes.get("tail")!.startFrame).toBe(92);
  });
  test("top-level addition keeps a logical after reference", () => {
    const edited = apply(chain(), {
      type: "add",
      parent: ["timeline"],
      node: image("new"),
      startFrame: 65,
      mode: "after",
      reference: "a",
    });
    expect(
      nodeAt(edited.definition.root, ["timeline", "new"]).props,
    ).toMatchObject({ after: "a", offset: "5f" });
  });
  test("freeze deletion preserves every surviving global start, including sequence children and group dependents", () => {
    const before = group();
    const old = compile(before);
    const edited = apply(before, {
      type: "delete",
      path: ["timeline", "g", "b"],
      mode: "freeze",
    });
    for (const id of ["a", "c", "g", "tail"])
      expect(edited.project.timeNodes.get(id)!.startFrame).toBe(
        old.timeNodes.get(id)!.startFrame,
      );
    expect(
      nodeAt(edited.definition.root, ["timeline", "tail"]).props.after,
    ).toBeUndefined();
  });
  test("logical deletion reconnects explicit dependencies only to a user-selected reference", () => {
    expect(() =>
      apply(chain(), {
        type: "delete",
        path: ["timeline", "b"],
        mode: "reconnect",
      }),
    ).toThrow("手动选择重连");
    const edited = apply(chain(), {
      type: "delete",
      path: ["timeline", "b"],
      mode: "reconnect",
      reference: "a",
    });
    expect(
      nodeAt(edited.definition.root, ["timeline", "c"]).props,
    ).toMatchObject({ with: "a", offset: "3f" });
    expect(edited.project.timeNodes.get("c")!.startFrame).toBe(33);
  });
  test("logical sequence deletion ripples; freeze and reconnect are observably different", () => {
    const edited = apply(group(), {
      type: "delete",
      path: ["timeline", "g", "b"],
      mode: "reconnect",
    });
    expect(edited.project.timeNodes.get("c")!.startFrame).toBe(50);
    expect(edited.project.timeNodes.get("tail")!.startFrame).toBe(60);
  });
  test("deleting the last group member removes its empty group and shows both impacts", () => {
    const value = definition([
      wire("group", { id: "g", at: "0f", mode: "sequence" }, [image("a")]),
      image("tail", { after: "g" }),
    ]);
    const edited = apply(value, {
      type: "delete",
      path: ["timeline", "g", "a"],
      mode: "freeze",
    });
    expect(edited.project.groups).toHaveLength(0);
    expect(edited.project.timeNodes.get("tail")!.startFrame).toBe(30);
    const diff = changes(
      timelineItems(value, compile(value)),
      timelineItems(edited.definition, edited.project),
    );
    expect(
      diff.filter((entry) => entry.kind === "removed").map((entry) => entry.id),
    ).toEqual(["g", "a"]);
  });
  test("duration changes propagate after, but not with, and retain author time anchors", () => {
    const edited = apply(chain(), {
      type: "resize",
      path: ["timeline", "a"],
      durationFrames: 60,
      mode: "preserve",
    });
    expect(edited.project.timeNodes.get("b")!.startFrame).toBe(85);
    expect(edited.project.timeNodes.get("c")!.startFrame).toBe(88);
    expect(nodeAt(edited.definition.root, ["timeline", "a"]).props.at).toBe(
      "1s",
    );
  });
  test("modifier anchors are local to the host, including after / with edits", () => {
    const second = transform("second", { after: "first", offset: "2f" });
    const { at, ...props } = second.props;
    const value = definition([
      image("host", { at: "100f", duration: "90f" }, [
        transform("first"),
        { ...second, props },
      ]),
    ]);
    const edited = apply(value, {
      type: "move",
      path: ["timeline", "host", "second"],
      startFrame: 135,
      mode: "after",
      reference: "first",
    });
    expect(
      nodeAt(edited.definition.root, ["timeline", "host", "second"]).props,
    ).toMatchObject({ after: "first", offset: "25f" });
    expect(
      timelineItems(edited.definition, edited.project).find(
        (entry) => entry.id === "second",
      ),
    ).toMatchObject({ startFrame: 135, localStartFrame: 35 });
    expect(() =>
      apply(value, {
        type: "move",
        path: ["timeline", "host", "second"],
        startFrame: 95,
        mode: "at",
      }),
    ).toThrow();
  });
  test("modifier freeze deletion does not flatten unrelated top-level nodes", () => {
    const value = definition([
      image("host", { at: "100f", duration: "90f" }, [
        transform("first"),
        transform("second", { at: "20f" }),
      ]),
      image("tail", { after: "host" }),
    ]);
    const edited = apply(value, {
      type: "delete",
      path: ["timeline", "host", "first"],
      mode: "freeze",
    });
    expect(
      nodeAt(edited.definition.root, ["timeline", "tail"]).props.after,
    ).toBe("host");
    expect(
      timelineItems(edited.definition, edited.project).find(
        (entry) => entry.id === "second",
      )!.startFrame,
    ).toBe(120);
  });
  test("properties cannot smuggle timeline mode changes or rename reference IDs", () => {
    for (const key of [
      "id",
      "at",
      "after",
      "with",
      "offset",
      "duration",
      "children",
    ])
      expect(() =>
        apply(chain(), {
          type: "properties",
          path: ["timeline", "a"],
          values: { [key]: "x" },
        }),
      ).toThrow();
  });
  test("stale edit paths fail closed instead of matching a different generated node", () => {
    expect(() =>
      applyAuthorPatches(chain(), [
        {
          type: "set",
          path: ["timeline", "missing"],
          values: { duration: "1s" },
        },
      ]),
    ).toThrow("路径");
  });
});
