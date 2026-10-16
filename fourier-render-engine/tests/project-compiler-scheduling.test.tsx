import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Canvas,
  defineProject,
  defineTemplate,
  Image,
  Project,
  serializeProjectDefinition,
  Template,
  Timeline,
} from "@fourier-video/sdk/project";
import { loadProject, resolveProjectDefinition } from "../src/project-compiler.ts";
import { ProjectExecutionSession, type LoadedProjectModule } from "../src/project-module-loader.ts";
import { RenderEngineError } from "../src/errors.ts";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function templateTree() {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "fourier-module-scheduling-")));
  directories.push(directory);
  const modules = new Map<string, LoadedProjectModule>();
  const write = async (path: string, depth: number): Promise<string> => {
    await mkdir(path, { recursive: true });
    const sourcePath = join(path, "main.tsx");
    // The loader below supplies snapshots, but path discovery still uses real files.
    await Bun.write(sourcePath, "// scheduling fixture");
    const children = depth === 0 ? [] : ["a", "b", "c"];
    for (const id of children) await write(join(path, id), depth - 1);
    const root = <Project id="module" version="1.0" audioSampleRate={48000}>
      <Canvas width={32} height={32} fps={10} background="#000" colorSpace="sRGB" />
      <Timeline>{depth === 0
        ? <Image id="image" at="0f" duration="1f" src="missing.png"
            fit="stretch" x={16} y={16} width={32} height={32} layer={1} />
        : children.map((id, index) => <Template key={id} id={id} src={id} at={`${index}f`} />)
      }</Timeline>
    </Project>;
    modules.set(sourcePath, {
      definition: serializeProjectDefinition(path === directory
        ? defineProject(root)
        : defineTemplate({ schema: {}, render: () => root })),
      sourcePath,
      bundleHash: sourcePath,
      executionRevision: "project-wire-v1",
    });
    return sourcePath;
  };
  const entry = await write(directory, 3);
  return { directory, entry, modules };
}

describe("project module scheduling", () => {
  test("nested template branches share the two-module concurrency budget", async () => {
    const { entry, modules } = await templateTree();
    let active = 0;
    let peak = 0;
    const visited = new Set<string>();
    const loader = spyOn(ProjectExecutionSession.prototype, "load").mockImplementation(async (path) => {
      active += 1;
      peak = Math.max(peak, active);
      visited.add(path);
      try {
        await Bun.sleep(1);
        return modules.get(path)!;
      } finally {
        active -= 1;
      }
    });
    try {
      const project = await loadProject(entry, { validateAssets: false });
      expect(project.templateNodes.map((node) => node.id)).toEqual(["a", "b", "c"]);
      expect(visited.size).toBe(modules.size);
      expect(peak).toBe(2);
      expect(active).toBe(0);
    } finally {
      loader.mockRestore();
    }
  });

  test("failure stops sibling work, preserves the nested error, and permits retry", async () => {
    const { directory, entry, modules } = await templateTree();
    const visited: string[] = [];
    let shouldFail = true;
    let active = 0;
    const brokenPath = join(directory, "a", "a", "main.tsx");
    const delayedPath = join(directory, "b", "main.tsx");
    const loader = spyOn(ProjectExecutionSession.prototype, "load").mockImplementation(async (path) => {
      visited.push(path);
      active += 1;
      try {
        if (shouldFail && path === brokenPath) {
          throw new RenderEngineError("BROKEN_MODULE", "broken template");
        }
        await Bun.sleep(shouldFail && path === delayedPath ? 25 : 1);
        return modules.get(path)!;
      } finally {
        active -= 1;
      }
    });
    try {
      await expect(loadProject(entry, { validateAssets: false })).rejects.toMatchObject({
        code: "BROKEN_MODULE",
        message: 'Template "a" 编译失败: Template "a" 编译失败: broken template',
        details: { moduleStack: [{ kind: "template", id: "a" }, { kind: "template", id: "a" }] },
      });
      expect(active).toBe(0);
      expect(new Set(visited)).toEqual(new Set([
        entry, join(directory, "a", "main.tsx"), brokenPath, delayedPath,
      ]));

      shouldFail = false;
      visited.length = 0;
      await loadProject(entry, { validateAssets: false });
      expect(visited.length).toBe(modules.size);
      expect(active).toBe(0);
    } finally {
      loader.mockRestore();
    }
  });

  test("an already cancelled edit does not start loading modules", async () => {
    const { entry, modules } = await templateTree();
    const loader = spyOn(ProjectExecutionSession.prototype, "load");
    const controller = new AbortController();
    controller.abort();
    try {
      await expect(resolveProjectDefinition(modules.get(entry)!.definition, entry, {
        validateAssets: false,
        signal: controller.signal,
      })).rejects.toMatchObject({ code: "ARTIFACT_EXECUTION_FAILED" });
      expect(loader).not.toHaveBeenCalled();
    } finally {
      loader.mockRestore();
    }
  });
});
