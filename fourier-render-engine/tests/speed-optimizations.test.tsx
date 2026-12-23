import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Canvas,
  defineProject,
  Project,
  ReactLayer,
  serializeProjectDefinition,
  Timeline,
  Video,
} from "@fourier-video/sdk/project";
import { compileVisualArtifact } from "../src/artifact-compiler.ts";
import { frameExpression } from "../src/ffmpeg.ts";
import { compileProjectDeclaration } from "../src/project-compiler.ts";
import { canUseWebCodecsDirect } from "../src/webcodecs-direct-render.ts";

describe("Speed-first optimizations", () => {
  test("frameExpression RLE-compresses repeated frame runs into compact decision trees", () => {
    const held = Array.from({ length: 300 }, () => 360);
    expect(frameExpression(held)).toBe("360");

    const anim = [10, 20, 30, ...Array.from({ length: 100 }, () => 40)];
    const expr = frameExpression(anim, "n", 0);
    // Should contain 4 leaf values (10, 20, 30, 40), not 103
    expect(expr).toContain("lte(n,");
    expect(expr.match(/40/g)?.length).toBe(1);
    expect(expr.length).toBeLessThan(80);
  });

  test("canUseWebCodecsDirect selects eligible React projects and rejects incompatible options or Video layers", () => {
    const reactProject = compileProjectDeclaration(
      serializeProjectDefinition(
        defineProject(
          <Project id="wc-eligible" version="1.0" audioSampleRate={48_000}>
            <Canvas
              width={1920}
              height={1080}
              fps={30}
              background="#000"
              colorSpace="sRGB"
            />
            <Timeline>
              <ReactLayer
                id="panel"
                at="0f"
                duration="120f"
                component="Panel.tsx"
                x={960}
                y={540}
                width={1920}
                height={1080}
                layer={0}
              />
            </Timeline>
          </Project>,
        ),
      ),
      { projectDir: "/tmp/fourier-wc-test", validateAssets: false },
    );

    expect(
      canUseWebCodecsDirect(
        reactProject,
        { output: "out.mp4", videoEncoder: "auto" },
        "out.mp4",
        new Map(),
        "final",
      )?.length,
    ).toBe(1);

    expect(
      canUseWebCodecsDirect(
        reactProject,
        { output: "out.mp4", videoEncoder: "libx264" },
        "out.mp4",
        new Map(),
        "final",
      ),
    ).toBeUndefined();

    expect(
      canUseWebCodecsDirect(
        reactProject,
        { output: "out.mp4", preset: "ultrafast" },
        "out.mp4",
        new Map(),
        "final",
      ),
    ).toBeUndefined();

    expect(
      canUseWebCodecsDirect(
        reactProject,
        { output: "out.mp4", renderMethod: "preview" },
        "out.mp4",
        new Map(),
        "final",
      ),
    ).toBeUndefined();

    const videoProject = compileProjectDeclaration(
      serializeProjectDefinition(
        defineProject(
          <Project id="wc-video" version="1.0" audioSampleRate={48_000}>
            <Canvas
              width={1920}
              height={1080}
              fps={30}
              background="#000"
              colorSpace="sRGB"
            />
            <Timeline>
              <Video
                id="clip"
                at="0f"
                duration="120f"
                src="clip.mp4"
                sourceIn="0f"
                rate={1}
                fit="stretch"
                audio={false}
                x={960}
                y={540}
                width={1920}
                height={1080}
                layer={0}
              />
            </Timeline>
          </Project>,
        ),
      ),
      { projectDir: "/tmp/fourier-wc-test", validateAssets: false },
    );

    expect(
      canUseWebCodecsDirect(
        videoProject,
        { output: "out.mp4", videoEncoder: "auto" },
        "out.mp4",
        new Map(),
        "final",
      ),
    ).toBeUndefined();
  });

  test("compileVisualArtifact hits content-addressed bundle cache and invalidates on source edit", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fourier-bundle-cache-test-"));
    try {
      const entry = join(dir, "Box.tsx");
      await Bun.write(
        entry,
        `import { defineReact } from "@fourier-video/sdk/react";
export default defineReact({
  name: "BoxCacheV1",
  schema: {},
  component() { return <div>v1</div>; },
  designPreview() { return { props: {}, composition: { width: 64, height: 64, durationSeconds: 0 } }; },
});`,
      );
      const first = await compileVisualArtifact({
        entryPath: entry,
        mode: "production",
      });
      const second = await compileVisualArtifact({
        entryPath: entry,
        mode: "production",
      });
      expect(second.snapshotId).toBe(first.snapshotId);
      expect(second.bundleSnapshot.hash).toBe(first.bundleSnapshot.hash);

      await Bun.write(
        entry,
        `import { defineReact } from "@fourier-video/sdk/react";
export default defineReact({
  name: "BoxCacheV2",
  schema: {},
  component() { return <div>v2</div>; },
  designPreview() { return { props: {}, composition: { width: 64, height: 64, durationSeconds: 0 } }; },
});`,
      );
      const third = await compileVisualArtifact({
        entryPath: entry,
        mode: "production",
      });
      expect(third.snapshotId).not.toBe(first.snapshotId);
      expect(third.name).toBe("BoxCacheV2");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("compileVisualArtifact deduplicates compiled font objects across distinct artifacts", async () => {
    const { copyFile } = await import("node:fs/promises");
    const dir = await mkdtemp(join(tmpdir(), "fourier-font-dedup-test-"));
    try {
      const fontPath = join(dir, "TestFont.ttf");
      await copyFile(join(import.meta.dir, "fonts/TestFont.ttf"), fontPath);
      const makeEntry = async (name: string) => {
        const entry = join(dir, `${name}.tsx`);
        await Bun.write(
          entry,
          `import { defineReact } from "@fourier-video/sdk/react";
export default defineReact({
  name: ${JSON.stringify(name)},
  schema: {},
  component() { return <div>{${JSON.stringify(name)}}</div>; },
  designPreview() { return { props: {}, composition: { width: 64, height: 64, durationSeconds: 0 } }; },
});`,
        );
        return entry;
      };
      const entryA = await makeEntry("FontDedupA");
      const entryB = await makeEntry("FontDedupB");
      const fonts = [{ family: "TestFont", source: fontPath }];
      const first = await compileVisualArtifact({
        entryPath: entryA,
        sourceRoot: dir,
        mode: "production",
        fonts,
      });
      const second = await compileVisualArtifact({
        entryPath: entryB,
        sourceRoot: dir,
        mode: "production",
        fonts,
      });
      expect(first.fonts).toHaveLength(1);
      expect(second.fonts).toHaveLength(1);
      expect(second.fonts[0]).toBe(first.fonts[0]);
      expect(second.fonts[0]!.dataUrl).toBe(first.fonts[0]!.dataUrl);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
