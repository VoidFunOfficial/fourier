import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectComponentDependencies,
  type ComponentDescriptor,
} from "../src/visual-renderer.ts";
import { compileVisualArtifact } from "../src/artifact-compiler.ts";

const ONE_PIXEL_PNG = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+Xq2pAAAAAElFTkSuQmCC",
    "base64",
  ),
);

describe("React component image assets", () => {
  test("缓存依赖包含 CSS 间接资源和 Cubism 的纹理与模型文件", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "fourier-transitive-assets-")));
    try {
      await mkdir(join(directory, "model"));
      await Promise.all([
        Bun.write(join(directory, "Panel.tsx"), `import "./style.css"; import model from "./model/avatar.moc3"; export default model;`),
        Bun.write(join(directory, "style.css"), `@import "./theme.css"; .panel { background: url('./poster.png') }`),
        Bun.write(join(directory, "theme.css"), `@font-face { font-family: Local; src: url('./local.woff2') }`),
        Bun.write(join(directory, "poster.png"), ONE_PIXEL_PNG),
        Bun.write(join(directory, "local.woff2"), "font-data"),
        Bun.write(join(directory, "model/avatar.moc3"), "MOC3"),
        Bun.write(join(directory, "model/avatar.model3.json"), JSON.stringify({ Version: 3, FileReferences: { Moc: "avatar.moc3", Textures: ["texture.png"] } })),
        Bun.write(join(directory, "model/texture.png"), ONE_PIXEL_PNG),
      ]);
      const files = await collectComponentDependencies({ id: "panel", component: "Panel.tsx", componentPath: join(directory, "Panel.tsx"), exportName: "default" }, [directory]);
      expect(files).toEqual(["Panel.tsx", "local.woff2", "model/avatar.moc3", "model/avatar.model3.json", "model/texture.png", "poster.png", "style.css", "theme.css"].map((path) => join(directory, path)).sort());
      await Bun.write(join(directory, "theme.css"), `@import "../outside.css";`);
      await expect(collectComponentDependencies({ id: "panel", component: "Panel.tsx", componentPath: join(directory, "Panel.tsx"), exportName: "default" }, [directory])).rejects.toMatchObject({ code: "COMPONENT_IMPORT_NOT_FOUND" });
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  test("PNG imports remain binary dependencies instead of being parsed as TSX", async () => {
    const directory = await mkdtemp(join(tmpdir(), "fourier-component-image-"));
    const bundleDirectory = join(directory, "bundles");
    try {
      const imagePath = join(directory, "poster.png");
      const componentPath = join(directory, "Poster.tsx");
      await Promise.all([
        Bun.write(imagePath, ONE_PIXEL_PNG),
        Bun.write(componentPath, `import posterUrl from "./poster.png";
import { defineReact, defineSchema, field } from "@fourier-video/sdk";
export { posterUrl };
export default defineReact({
  name: "BinaryPoster",
  schema: defineSchema({
    poster: field.asset({ accept: ["image/png"], default: posterUrl }),
  }),
  static: true,
  component({ props }) { return <img src={props.poster} />; },
  designPreview() {
    return { props: {}, composition: { width: 1, height: 1, durationSeconds: 0 } };
  },
});`),
      ]);
      const node: ComponentDescriptor = {
        id: "poster",
        kind: "react",
        component: "Poster.tsx",
        componentPath,
        exportName: "default",
      };

      const dependencies = await collectComponentDependencies(node, [directory]);
      expect(dependencies).toContain(await realpath(componentPath));
      expect(dependencies).toContain(await realpath(imagePath));

      const artifact = await compileVisualArtifact({ entryPath: componentPath });
      expect(artifact.props.poster).toStartWith(
        "https://fourier.invalid/__fourier_image_assets__/",
      );
      expect(artifact.bundleSnapshot.javascript).toContain(artifact.props.poster as string);
      expect(artifact.bundleSnapshot.imageAssets).toEqual([
        expect.objectContaining({
          url: artifact.props.poster,
          mimeType: "image/png",
        }),
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
