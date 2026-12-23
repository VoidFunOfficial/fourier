import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Canvas,
  defineProject,
  Motion,
  Project,
  ReactLayer,
  serializeProjectDefinition,
  Timeline,
} from "@fourier-video/sdk/project";
import { compileProjectDeclaration } from "../src/project-compiler.ts";
import type { RenderDiagnostic } from "../src/types.ts";
import { prepareGeneratedVisuals } from "../src/visual-renderer.ts";

const integration =
  Bun.env.RUN_DOM_TESTS === "1" && Bun.env.RUN_FFMPEG_TESTS === "1"
    ? test
    : test.skip;

integration(
  "Motion 使用有界内存帧，移动宿主保持局部画面，源码修改重新采样",
  async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "fourier-layered-visuals-")),
    );
    try {
      await copyFile(
        join(import.meta.dir, "components/DomTimelinePanel.tsx"),
        join(root, "Panel.tsx"),
      );
      await mkdir(join(root, "motions"));
      const motionPath = join(root, "motions/Motion.tsx");
      await copyFile(
        join(import.meta.dir, "components/DomMotion.tsx"),
        motionPath,
      );
      const project = compileProjectDeclaration(
        serializeProjectDefinition(
          defineProject(
            <Project id="cache-motion" version="1.0" audioSampleRate={48000}>
              <Canvas
                width={32}
                height={24}
                fps={10}
                background="#000000"
                colorSpace="sRGB"
              />
              <Timeline>
                <ReactLayer
                  id="panel"
                  at="0f"
                  duration="4f"
                  component="Panel.tsx"
                  x={16}
                  y={12}
                  width={32}
                  height={24}
                  layer={0}
                >
                  <Motion
                    id="motion"
                    at="0f"
                    duration="4f"
                    fill="both"
                    component="Motion.tsx"
                  />
                </ReactLayer>
              </Timeline>
            </Project>,
          ),
        ),
        { projectDir: root, validateAssets: true },
      );
      project.sourcePath = join(root, "main.tsx");
      const prepare = async (name: string) => {
        const events: RenderDiagnostic[] = [];
        const visuals = await prepareGeneratedVisuals(project, {
          temporaryDirectory: join(root, name),
          frameConcurrency: 1,
          domPages: 1,
          onDiagnostic(event) {
            events.push(event);
          },
        });
        const visual = visuals.get("panel")!;
        const png = await visual.sample!(0, new AbortController().signal);
        const artifacts = visual.timelineArtifacts;
        await visual.close?.();
        return { visual, events, png, artifacts };
      };
      const first = await prepare("first");
      expect(first.visual.type).toBe("stream");
      expect(first.artifacts).toHaveLength(2);
      const node = project.nodes[0]!;
      node.startFrame = 40;
      node.endFrame = 44;
      const moved = await prepare("moved");
      expect(moved.png).toEqual(first.png);
      expect(moved.visual.path).toBe("");
      const source = await Bun.file(motionPath).text();
      await Bun.write(
        motionPath,
        source.replace("opacity: 0.2", "opacity: 0.6"),
      );
      const edited = await prepare("edited");
      expect(edited.png).not.toEqual(first.png);
      expect(
        edited.artifacts?.find((artifact) => artifact.kind === "react")
          ?.snapshotId,
      ).toBe(
        first.artifacts?.find((artifact) => artifact.kind === "react")
          ?.snapshotId,
      );
      expect(
        edited.artifacts?.find((artifact) => artifact.kind === "motion")
          ?.snapshotId,
      ).not.toBe(
        first.artifacts?.find((artifact) => artifact.kind === "motion")
          ?.snapshotId,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000,
);
