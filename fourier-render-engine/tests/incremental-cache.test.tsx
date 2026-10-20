import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat, symlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Canvas, defineProject, Image, Project, serializeProjectDefinition, Timeline, Transform } from "@fourier-video/sdk/project";
import { ContentIndex, contentKey } from "../src/content-index.ts";
import { buildRenderCacheIndex, deriveVideoSegments, indexVideoIntervals } from "../src/render-cache-index.ts";
import { compileProjectDeclaration } from "../src/project-compiler.ts";
import { renderModuleContentKey } from "../src/render-module-renderer.ts";
import { VisualContentDigester } from "../src/visual-cache.ts";
import { visualNodeCacheKey } from "../src/visual-renderer.ts";
import type { SceneNode, TextNode } from "../src/types.ts";

const directories: string[] = [];
afterEach(async () => { for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true }); });
async function directory() {
  const path = await mkdtemp(join(tmpdir(), "fourier-incremental-")); directories.push(path); return path;
}
export function fixtureProject(path: string) {
  return compileProjectDeclaration(serializeProjectDefinition(defineProject(
    <Project id="incremental" version="1.0" audioSampleRate={48000}>
      <Canvas width={64} height={64} fps={10} background="#000000" colorSpace="sRGB" />
      <Timeline>
        {["a", "b", "c"].map((id, i) => <Image id={id} at={`${i * 20}f`} duration="20f" src={`${id}.png`}
          fit="stretch" width={64} height={64} x={32} y={32} layer={0} />)}
      </Timeline>
    </Project>
  )), { projectDir: path, validateAssets: false });
}

describe("文件内容索引", () => {
  test("跨渲染复用摘要，同大小写入且恢复 mtime 也会重新计算", async () => {
    const root = await directory(); const path = join(root, "asset.bin");
    await Bun.write(path, "first"); const before = await stat(path);
    const initial = new ContentIndex(root, true);
    const first = await initial.file(path);
    expect(initial.stats.hashedFiles).toBe(1);
    const warm = new ContentIndex(root, true);
    expect(await warm.file(path)).toBe(first);
    expect(warm.stats).toEqual({ hashedFiles: 0, reusedDigests: 1 });
    await Bun.write(path, "other"); await utimes(path, before.atime, before.mtime);
    const changed = new ContentIndex(root, true);
    expect(await changed.file(path)).not.toBe(first);
    expect(changed.stats.hashedFiles).toBe(1);
    expect(await initial.file(path)).not.toBe(first);
  });
  test("渲染期间改变素材不会以旧键提交", async () => {
    const root = await directory(); const path = join(root, "asset.bin");
    await Bun.write(path, "first");
    const index = new ContentIndex(root);
    await index.file(path);
    await Bun.write(path, "other");
    await expect(index.assertUnchanged()).rejects.toMatchObject({ code: "RENDER_INPUT_CHANGED" });
  });
  test("渲染期间符号链接改指向也不能提交旧身份", async () => {
    const root = await directory();
    const source = join(root, "asset.bin");
    const first = join(root, "first.bin"); const second = join(root, "second.bin");
    await Bun.write(first, "first"); await Bun.write(second, "other");
    await symlink(first, source);
    const index = new ContentIndex(root);
    await index.file(source);
    await rm(source); await symlink(second, source);
    await expect(index.assertUnchanged()).rejects.toMatchObject({ code: "RENDER_INPUT_CHANGED" });
  });
});

describe("精确节点和时间区间身份", () => {
  test("长节点的依赖区间不再按两秒切分", async () => {
    const root = await directory(); const project = fixtureProject(root);
    await Bun.write(join(root, "a.png"), "pixels");
    project.nodes = [{ ...project.nodes[0]!, endFrame: 60, durationFrames: 60 }];
    const intervals = indexVideoIntervals(project,
      await buildRenderCacheIndex(project, new VisualContentDigester(root)), "test");
    expect(intervals.map(({ startFrame, endFrame }) => [startFrame, endFrame])).toEqual([[0, 60]]);
  });

  test("密集节点只建立依赖元数据，不使用两秒编码网格", async () => {
    const root = await directory(); const project = fixtureProject(root);
    for (const id of ["a", "b", "c"]) await Bun.write(join(root, `${id}.png`), `image-${id}`);
    const node = project.nodes[0]!;
    project.nodes = Array.from({ length: 60 }, (_, frame) => ({ ...node, id: `frame-${frame}`,
      declarationOrder: frame, startFrame: frame, endFrame: frame + 1, durationFrames: 1 }));
    const chunks = async () => indexVideoIntervals(project, await buildRenderCacheIndex(project, new VisualContentDigester(root)), "test");
    const first = await chunks();
    expect(first.map((part) => [part.startFrame, part.endFrame])).toEqual(Array.from({ length: 60 }, (_, i) => [i, i + 1]));
    expect(first[0]!.nodeIds).toEqual(["frame-0"]);
    const changed = project.nodes[25]!;
    if (changed.kind !== "image") throw new Error("fixture");
    changed.sourcePath = join(root, "b.png");
    const second = await chunks();
    expect(second.filter((part, i) => part.key !== first[i]!.key).map((part) => part.startFrame)).toEqual([25]);
    project.nodes.splice(25, 1);
    const removed = await chunks();
    expect(removed.filter((part, i) => part.key !== first[i]!.key).map((part) => part.startFrame)).toEqual([25]);
  });

  test("静态底图不受位置、时长和节点 ID 影响，字体和文字修改仍失效", async () => {
    const root = await directory(); const project = fixtureProject(root);
    await Bun.write(join(root, "font.ttf"), "font-1");
    const node: TextNode = { ...project.nodes[0] as Exclude<typeof project.nodes[number], { kind: "audio" }>,
      kind: "text", content: "Title", role: "title", font: "font.ttf", fontPath: join(root, "font.ttf"),
      fontSize: 12, lineHeight: 1, align: "center", verticalAlign: "center", overflow: "clip", color: "red", autoWidth: false, autoHeight: false };
    const key = (text: TextNode) => visualNodeCacheKey({ project, node: text, phase: "base", digester: new VisualContentDigester(root) });
    const original = await key(node);
    expect(await key({ ...node, id: "renamed", x: 10, layer: 20, startFrame: 20, durationFrames: 80 })).toBe(original);
    expect(await key({ ...node, content: "Other" })).not.toBe(original);
    await Bun.write(node.fontPath, "font-2");
    expect(await key(node)).not.toBe(original);
  });

  test("修改单个素材只影响相交的依赖区间，音量不影响视频身份", async () => {
    const root = await directory(); const project = fixtureProject(root);
    for (const id of ["a", "b", "c"]) await Bun.write(join(root, `${id}.png`), `image-${id}`);
    const build = async () => {
      const index = await buildRenderCacheIndex(project, new VisualContentDigester(root));
      return { index, chunks: indexVideoIntervals(project, index, "test") };
    };
    const initial = await build();
    expect(initial.chunks.map((c) => [c.startFrame, c.endFrame])).toEqual([[0, 20], [20, 40], [40, 60]]);
    await Bun.write(join(root, "b.png"), "image-d");
    const edited = await build();
    expect(edited.chunks.map((c, i) => c.key === initial.chunks[i]?.key)).toEqual([true, false, true]);
    expect(edited.index.audioKey).toBe(initial.index.audioKey);
    project.nodes.push({ id: "audio", kind: "audio", enabled: true, preview: false, startFrame: 0, endFrame: 60,
      durationFrames: 60, offsetFrames: 0, declarationOrder: 3, sourcePath: join(root, "a.png"), src: "a.png", inFrame: 0, volume: 1, rate: 1, muted: false });
    const voiced = await build();
    expect(voiced.chunks.map((c) => c.key)).toEqual(edited.chunks.map((c) => c.key));
    expect(voiced.index.audioKey).not.toBe(edited.index.audioKey);
    expect(voiced.index.dependencies["a.png"]).toEqual(["a", "audio"]);
  });

  test("Transform 在后半段的修改不会污染未变化的前半段帧", async () => {
    const root = await directory();
    await Bun.write(join(root, "a.png"), "pixels");
    const project = compileProjectDeclaration(serializeProjectDefinition(defineProject(
      <Project id="transform" version="1.0" audioSampleRate={48000}>
        <Canvas width={64} height={64} fps={10} background="#000" colorSpace="sRGB" />
        <Timeline><Image id="a" at="0f" duration="40f" src="a.png" fit="stretch" width={64} height={64} x={32} y={32} layer={0}>
          <Transform id="move" at="20f" duration="20f" fill="none" easing="linear" keyframes={[
            { offset: 0, translateX: 0, translateY: 0, scaleX: 1, scaleY: 1, rotation: 0, opacity: 1 },
            { offset: 1, translateX: 10, translateY: 0, scaleX: 1, scaleY: 1, rotation: 0, opacity: 1 },
          ]} />
        </Image></Timeline>
      </Project>
    )), { projectDir: root, validateAssets: false });
    const chunks = async () => indexVideoIntervals(project, await buildRenderCacheIndex(project, new VisualContentDigester(root)), "test");
    const first = await chunks();
    const node = project.nodes[0]!;
    if (node.kind === "audio") throw new Error("fixture");
    const modifier = node.modifiers[0]!;
    if (modifier.kind !== "transform") throw new Error("fixture");
    modifier.keyframes[1]!.translateX = 20;
    const second = await chunks();
    expect(second[0]!.key).toBe(first[0]!.key);
    expect(second[1]!.key).not.toBe(first[1]!.key);
  });

  test("模块使用解析后的语义，源码指纹变化不再全量失效", async () => {
    const root = await directory(); const project = fixtureProject(root);
    for (const id of ["a", "b", "c"]) await Bun.write(join(root, `${id}.png`), `image-${id}`);
    const scene: SceneNode = { id: "scene", kind: "scene", enabled: true, preview: false,
      declarationOrder: 0, startFrame: 0, endFrame: 60, durationFrames: 60, offsetFrames: 0,
      src: ".", sourcePath: join(root, "main.tsx"), moduleDir: root, sceneDir: root,
      rawDurationFrames: 60, inFrame: 0, outFrame: 60, layer: 0, opacity: 1,
      blend: "normal", audio: true, volume: 1, overflow: "clip", project };
    const first = await renderModuleContentKey(scene);
    expect(await renderModuleContentKey(scene, new Map(), undefined, false, 4, 3)).toBe(first);
    expect(await renderModuleContentKey(scene, new Map(), undefined, true, 4, 2))
      .not.toBe(await renderModuleContentKey(scene, new Map(), undefined, true, 4, 3));
    project.sourceFingerprint = "unrelated-source-edit";
    project.nodes[0]!.preview = true;
    project.canvas.background = "#ffffff"; // Raw module backgrounds remain transparent.
    expect(await renderModuleContentKey(scene)).toBe(first);
    const node = project.nodes[0]!;
    if (node.kind === "audio") throw new Error("fixture");
    node.x += 2;
    expect(await renderModuleContentKey(scene)).not.toBe(first);
    const raw = [{ startFrame: 0, endFrame: 10, key: "a" }, { startFrame: 10, endFrame: 20, key: "b" }];
    const loop = { ...scene, inFrame: 5, outFrame: 15, durationFrames: 23, overflow: "loop" as const };
    const repeated = deriveVideoSegments(loop, raw);
    expect(repeated.map((part) => [part.startFrame, part.endFrame])).toEqual([[0, 5], [5, 10], [10, 15], [15, 20], [20, 23]]);
    expect(repeated[0]!.key).toBe(repeated[2]!.key);
    expect(repeated[1]!.key).toBe(repeated[3]!.key);
    const changed = deriveVideoSegments(loop, [raw[0]!, { ...raw[1]!, key: "changed" }]);
    expect(changed.map((part, i) => part.key === repeated[i]!.key)).toEqual([true, false, true, false, true]);
    const held = deriveVideoSegments({ ...loop, overflow: "hold" }, raw);
    expect(held.map((part) => [part.startFrame, part.endFrame])).toEqual([[0, 5], [5, 10], [10, 23]]);
    expect(held[2]!.key).not.toBe(held[1]!.key);
  });
});
