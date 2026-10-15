import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  loadProject,
  resolveProjectDefinition,
} from "@fourier-video/render-engine";
import { loadProjectModule } from "../../fourier-render-engine/src/project-module-loader.ts";
import { CutSession } from "../src/server/session.ts";
import { integrateSource } from "../src/server/persistence.ts";
import { nodeAt } from "../src/author/patches.ts";
import { fixtureSource } from "./fixtures.ts";
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});
async function fixture(source = fixtureSource) {
  const dir = await mkdtemp(join(tmpdir(), "fourier-cut-save-"));
  dirs.push(dir);
  const path = join(dir, "main.tsx");
  await writeFile(path, source);
  return { dir, path };
}
async function move(session: CutSession, startFrame = 75) {
  const preview = await session.preview(
    {
      type: "move",
      path: ["timeline", "group", "b"],
      startFrame,
      mode: "group-offset",
    },
    session.revision,
  );
  session.commit(preview.token, preview.revision);
}

describe("Source-preserving Fourier project editing", () => {
  test("wraps only the default expression and retains functions, comments, imports and computed JSX", () => {
    const source = integrateSource(
      fixtureSource,
      "./.fourier-cut/edits-test.json",
    );
    expect(source).toContain("const LENGTH = 10 * 3;");
    expect(source).toContain("shots.map");
    expect(source).toContain("// Keep the calculation");
    expect(source.match(/export default/g)).toHaveLength(1);
    expect(() =>
      integrateSource('export { default } from "./other";', "x"),
    ).toThrow("export default");
  });
  test("save + fresh renderer reload agrees exactly; computed source stays live across later author changes", async () => {
    const { path } = await fixture();
    const session = await CutSession.open(path, false);
    await move(session);
    expect(session.view.items.find((item) => item.id === "b")!.startFrame).toBe(
      75,
    );
    await session.save(session.revision);
    expect(session.view.dirty).toBe(false);
    const source = await readFile(path, "utf8");
    expect(source).toContain("shots.map");
    expect(source).toContain("const LENGTH = 10 * 3;");
    const native = await loadProject(path, { validateAssets: false });
    expect(native.timeNodes.get("b")!.startFrame).toBe(75);
    expect(native.timeNodes.get("tail")!.startFrame).toBe(103);
    await writeFile(
      path,
      source.replace("const LENGTH = 10 * 3;", "const LENGTH = 10 * 4;"),
    );
    const changed = await loadProject(path, { validateAssets: false });
    expect(changed.timeNodes.get("b")!.startFrame).toBe(85);
    expect(changed.timeNodes.get("tail")!.startFrame).toBe(123);
    const reopened = await CutSession.open(path, false);
    expect(
      reopened.view.items.find((item) => item.id === "b")!.props.offset,
    ).toBe("15f");
  }, 60_000);
  test("preview is non-mutating; failed previews invalidate old approval tokens; undo/redo are exact", async () => {
    const { path } = await fixture();
    const session = await CutSession.open(path, false);
    const original = session.view;
    const preview = await session.preview(
      {
        type: "move",
        path: ["timeline", "group", "b"],
        startFrame: 80,
        mode: "group-offset",
      },
      1,
    );
    expect(session.view).toEqual(original);
    await expect(
      session.preview(
        {
          type: "move",
          path: ["timeline", "group", "b"],
          startFrame: 80,
        } as never,
        1,
      ),
    ).rejects.toThrow("手动选择");
    expect(() => session.commit(preview.token, 1)).toThrow("预览");
    await move(session);
    const edited = session.view.items;
    expect(() => session.commit("old", 1)).toThrow("版本");
    session.undo(session.revision);
    expect(session.view.items).toEqual(original.items);
    expect(session.view.dirty).toBe(false);
    session.redo(session.revision);
    expect(session.view.items).toEqual(edited);
    expect(await readFile(path, "utf8")).toBe(fixtureSource);
  }, 60_000);
  test("multiple saves and undo after save replace the edit log instead of accumulating duplicated operations", async () => {
    const { path, dir } = await fixture();
    const session = await CutSession.open(path, false);
    await move(session, 75);
    await session.save(session.revision);
    await move(session, 85);
    await session.save(session.revision);
    expect(
      (await loadProject(path, { validateAssets: false })).timeNodes.get("b")!
        .startFrame,
    ).toBe(85);
    session.undo(session.revision);
    expect(session.view.dirty).toBe(true);
    await session.save(session.revision);
    expect(
      (await loadProject(path, { validateAssets: false })).timeNodes.get("b")!
        .startFrame,
    ).toBe(75);
    expect(
      (await readFile(path, "utf8")).match(/Fourier Cut integration v1/g),
    ).toHaveLength(1);
    expect(
      (await readdir(join(dir, ".fourier-cut", "backups"))).length,
    ).toBeGreaterThan(0);
  }, 60_000);
  test("external edits to main prevent saving without touching user changes", async () => {
    const { path } = await fixture();
    const session = await CutSession.open(path, false);
    await move(session);
    const external = fixtureSource + "\n// external editor\n";
    await writeFile(path, external);
    await expect(session.save(session.revision)).rejects.toThrow("外部修改");
    expect(await readFile(path, "utf8")).toBe(external);
  }, 60_000);
  test("external edits to imported expressions are detected before replacing the entry", async () => {
    const source = fixtureSource.replace(
      "const LENGTH = 10 * 3;",
      'import { LENGTH } from "./length.ts";',
    );
    const { path, dir } = await fixture(source);
    await writeFile(join(dir, "length.ts"), "export const LENGTH = 30;");
    const session = await CutSession.open(path, false);
    await move(session);
    await writeFile(join(dir, "length.ts"), "export const LENGTH = 60;");
    await expect(session.save(session.revision)).rejects.toThrow("外部修改");
    expect(await readFile(path, "utf8")).toBe(source);
  }, 60_000);
  test("insert/remove/property edits survive native load without losing after references", async () => {
    const { path } = await fixture();
    const session = await CutSession.open(path, false);
    const add = await session.preview(
      {
        type: "add",
        parent: ["timeline"],
        startFrame: 100,
        mode: "after",
        reference: "group",
        node: {
          revision: 1,
          tag: "image",
          props: {
            id: "new",
            duration: "20f",
            src: "image.png",
            fit: "contain",
            x: 32,
            y: 24,
            width: 64,
            height: 48,
            layer: 3,
          },
          children: [],
        },
      },
      session.revision,
    );
    session.commit(add.token, add.revision);
    const edit = await session.preview(
      {
        type: "properties",
        path: ["timeline", "new"],
        values: { opacity: 0.4 },
      },
      session.revision,
    );
    session.commit(edit.token, edit.revision);
    const remove = await session.preview(
      { type: "delete", path: ["timeline", "tail"], mode: "reconnect" },
      session.revision,
    );
    session.commit(remove.token, remove.revision);
    await session.save(session.revision);
    const module = await loadProjectModule(path);
    expect(
      nodeAt(module.definition.root, ["timeline", "new"]).props,
    ).toMatchObject({ after: "group", offset: "10f", opacity: 0.4 });
    expect(
      (await loadProject(path, { validateAssets: false })).timeNodes.has(
        "tail",
      ),
    ).toBe(false);
  }, 60_000);
  test("edited Scene/Template props resolve through native module loading, not a cached flattened child", async () => {
    const source = `import {Canvas,Project,Timeline,Scene,Template,defineProject} from "@fourier-video/sdk/project";
export default defineProject(<Project id="modules" version="1.0" audioSampleRate={48000}><Canvas width={64} height={48} fps={30} background="#000000" colorSpace="sRGB"/><Timeline><Scene id="scene" at="0f" src="scene"/><Template id="template" after="scene" src="template" props={{length:"10f"}}/></Timeline></Project>);`;
    const { dir, path } = await fixture(source);
    await mkdir(join(dir, "scene"));
    await mkdir(join(dir, "template"));
    await writeFile(join(dir, "scene/main.tsx"), fixtureSource);
    await writeFile(
      join(dir, "template/main.tsx"),
      `import {Canvas,Project,Timeline,Image,defineTemplate} from "@fourier-video/sdk/project"; import {field} from "@fourier-video/sdk/schema";
export default defineTemplate({schema:{length:field.time()},render:({length})=><Project id="card" version="1.0" audioSampleRate={48000}><Canvas width={64} height={48} fps={30} background="#000000" colorSpace="sRGB"/><Timeline><Image id="image" at="0f" duration={length} src="image.png" fit="contain" x={32} y={24} width={64} height={48} layer={0}/></Timeline></Project>});`,
    );
    const session = await CutSession.open(path, false);
    const preview = await session.preview(
      {
        type: "properties",
        path: ["timeline", "template"],
        values: { props: { length: "25f" } },
      },
      session.revision,
    );
    session.commit(preview.token, preview.revision);
    expect(session.state.project.templateNodes[0]!.durationFrames).toBe(25);
    await session.save(session.revision);
    expect(
      (await loadProject(path, { validateAssets: false })).templateNodes[0]!
        .durationFrames,
    ).toBe(25);
    const templatePath = join(dir, "template/main.tsx");
    const child = await CutSession.open(templatePath, false, { length: "25f" });
    const childEdit = await child.preview(
      {
        type: "properties",
        path: ["timeline", "image"],
        values: { opacity: 0.5 },
      },
      child.revision,
    );
    child.commit(childEdit.token, childEdit.revision);
    await child.save(child.revision);
    const bound = await loadProjectModule(templatePath, {
      bindings: { length: "40f" },
    });
    expect(
      nodeAt(bound.definition.root, ["timeline", "image"]).props,
    ).toMatchObject({ duration: "40f", opacity: 0.5 });
    await writeFile(
      join(dir, "scene/main.tsx"),
      fixtureSource + "\n// changed in another editor",
    );
    await expect(session.save(session.revision)).rejects.toThrow("外部修改");
  }, 60_000);
});
