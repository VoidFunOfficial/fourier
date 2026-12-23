import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, readdir, realpath, rm } from "node:fs/promises";
import {
  basename,
  dirname,
  extname,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";
import {
  runFrameShards,
  spawnRenderProcess,
} from "@fourier-video/core/timeline";
import { Resvg } from "@resvg/resvg-js";
import React from "react";
import satori from "satori";
import type {
  CompiledVisualArtifact,
  DynamicSubjectProvider,
} from "./artifact-compiler.ts";
import { compileVisualArtifact } from "./artifact-compiler.ts";
import {
  bindSdkArtifactProps,
  isSupportedSdkAbiVersion,
  readSdkArtifact,
  SDK_ARTIFACT,
  type SupportedSdkAbiVersion,
} from "./artifact-protocol.ts";
import {
  isCompilerInjectedReactImport,
  isReactRuntimeImport,
  isSdkAuthorImport,
} from "./author-runtime.ts";
import { hashSeed } from "./deterministic.ts";
import { fail } from "./errors.ts";
import { imageAssetExtensions } from "./image-assets.ts";
import { sampleModifier } from "./modifiers.ts";
import { normalizeOpenTypeFont } from "./open-type-font.ts";
import { emitDiagnostic, traceOperation } from "./render-diagnostics.ts";
import {
  DOM_RENDER_PROFILE,
  LEGACY_RENDER_PROFILE,
  projectDomProfile,
  type RenderMethod,
  type RenderProfile,
  sampledSnapshotId,
} from "./render-profile.ts";
import { StreamingVisuals } from "./streaming-visuals.ts";
import { SampleClock } from "./time.ts";
import type {
  AudioNode,
  ImageNode,
  MotionContext,
  MotionNode,
  ReactNode,
  RenderContext,
  RenderNode,
  RenderOptions,
  RenderProgress,
  ResolvedProject,
  ShaderNode,
  TextNode,
  VideoNode,
  VisualNode,
} from "./types.ts";
import type { VisualContentDigester } from "./visual-cache.ts";
import {
  effectiveDomPageCount,
  type TimelineInstance,
  type TimelineVideoSurface,
  VisualTimelineRuntime,
} from "./visual-timeline-runtime.ts";

export interface SatoriFont {
  name: string;
  data: ArrayBuffer;
  weight: 400;
  style: "normal";
}

export interface PreparedVisual {
  nodeId: string;
  type: "static" | "sequence" | "media" | "stream";
  path: string;
  width: number;
  height: number;
  /** True when a stream visual produces identical pixels for every frame. */
  static?: boolean;
  /** Internal stream flag when FFmpeg should treat the stream as a single-frame input. */
  singleFrame?: boolean;
  /** Wire pixel format when streaming frames to FFmpeg. */
  pixelFormat?: "png" | "rgba";
  /** Lazy frame source; formal rendering never materializes these PNGs. */
  sample?: (frame: number, signal: AbortSignal) => Promise<Uint8Array>;
  /** Lazy raw RGBA frame source; skips PNG encode/decode roundtrips. */
  sampleRaw?: (frame: number, signal: AbortSignal) => Promise<Uint8Array>;
  close?: () => Promise<void>;
  frameOffset?: number;
  /** Sparse image-sequence rate. frameOffset stays in host frames. */
  inputFps?: string;
  /** Internal content identity used to compose Motion cache keys. */
  cacheKey?: string;
  timelineArtifacts?: readonly PreparedTimelineArtifact[];
  ffmpegVideo?: Readonly<{
    projections: readonly TimelineVideoSurface[];
    /** Per-frame opaque convex quad on black, used to clear perspective spill. */
    maskPath: string;
  }>;
}

export interface PreparedTimelineArtifact {
  readonly nodeId: string;
  /** Identifies the owning instance across incremental exports, including nested modules. */
  readonly reuseScope?: string;
  readonly kind: "react" | "motion" | "shader";
  readonly name: string;
  readonly sdkAbiVersion: SupportedSdkAbiVersion;
  readonly renderer: "dom-timeline" | "dom-timeline-ffmpeg-video";
  readonly snapshotId: string;
  readonly dependencyDigest: string;
  readonly profile: RenderProfile;
}

export function timelineArtifactRecord(
  nodeId: string,
  artifact: CompiledVisualArtifact,
  runtime?: VisualTimelineRuntime,
): PreparedTimelineArtifact {
  if (
    !isSupportedSdkAbiVersion(artifact.sdkAbiVersion) ||
    !["dom-timeline", "dom-timeline-ffmpeg-video"].includes(artifact.renderer)
  ) {
    fail(
      "ARTIFACT_RUNTIME_MISMATCH",
      "timeline manifest 只记录受支持 SDK ABI DOM artifact",
    );
  }
  const renderer = artifact.renderer as PreparedTimelineArtifact["renderer"];
  return Object.freeze({
    nodeId,
    kind: artifact.kind,
    name: artifact.name,
    sdkAbiVersion: artifact.sdkAbiVersion,
    renderer,
    snapshotId: sampledSnapshotId(artifact.snapshotId, runtime?.renderMethod),
    dependencyDigest: artifact.dependencyDigest,
    profile:
      runtime && runtime.renderMethod !== "deterministic"
        ? projectDomProfile(runtime)
        : artifact.renderProfile,
  });
}

interface PreparedTextLayout {
  element: React.ReactNode;
  fonts: SatoriFont[];
  width: number;
  height: number;
}

interface PreparedRasterMotionSubject {
  kind: "raster";
  visual: PreparedVisual;
}

interface PreparedTextMotionSubject {
  kind: "text";
  content: string;
  layout: PreparedTextLayout;
}

type PreparedMotionSubject =
  | PreparedRasterMotionSubject
  | PreparedTextMotionSubject;

interface PrepareOptions {
  renderMethod?: RenderMethod;
  fastRender?: boolean;
  fastRenderSpeed?: number;
  fastRenderParallel?: number;
  temporaryDirectory: string;
  ffmpegPath?: string;
  frameConcurrency?: number;
  domPages?: number;
  timelineRuntime?: VisualTimelineRuntime;
  onProgress?: (progress: RenderProgress) => void;
  onDiagnostic?: NonNullable<RenderOptions["onDiagnostic"]>;
  signal?: AbortSignal;
}

export interface ComponentDescriptor {
  id: string;
  kind?: "react" | "motion" | "shader";
  component: string;
  componentPath: string;
  exportName: string;
}

const DETERMINISM_VIOLATIONS: Array<[RegExp, string]> = [
  [/\b(?:fetch|XMLHttpRequest|WebSocket|EventSource)\b/, "网络访问 API"],
  [/\bDate\s*(?:\.|\()/, "系统时间 Date"],
  [/\bperformance\.now\s*\(/, "系统时间 performance.now"],
  [/\bMath\.random\s*\(/, "Math.random"],
  [/\b(?:setTimeout|setInterval|requestAnimationFrame)\s*\(/, "浏览器计时器"],
  [/\b(?:Bun|Deno|process)\b/, "运行时全局对象"],
];

function verticalJustify(
  value: TextNode["verticalAlign"],
): "flex-start" | "center" | "flex-end" {
  if (value === "top") return "flex-start";
  if (value === "bottom") return "flex-end";
  return "center";
}

export async function rasterizeReact(
  element: React.ReactNode,
  width: number,
  height: number,
  fonts: SatoriFont[],
): Promise<Uint8Array> {
  let svg: string;
  try {
    svg = await satori(element, {
      width,
      height,
      fonts,
    });
  } catch (error) {
    fail(
      "VISUAL_RENDER_FAILED",
      `无法生成 SVG: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    return new Resvg(svg, {
      fitTo: { mode: "original" },
    })
      .render()
      .asPng();
  } catch (error) {
    fail(
      "VISUAL_RENDER_FAILED",
      `无法栅格化 SVG: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function prepareTextLayout(
  node: TextNode,
  maximumWidth: number,
): Promise<PreparedTextLayout> {
  let fontData: ArrayBuffer;
  try {
    fontData = normalizeOpenTypeFont(
      await Bun.file(node.fontPath).arrayBuffer(),
    );
  } catch (error) {
    fail(
      "VISUAL_RENDER_FAILED",
      `无法加载 ${node.kind} "${node.id}" 的 OpenType 字体: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { node: node.id, font: node.font },
    );
  }
  const fontName = `ProjectFont-${node.id}`;
  const fonts: SatoriFont[] = [
    {
      name: fontName,
      data: fontData,
      weight: 400,
      style: "normal",
    },
  ];
  const textStyle: Record<string, unknown> = {
    width: "100%",
    color: node.color,
    fontFamily: fontName,
    fontSize: node.fontSize,
    lineHeight: node.lineHeight,
    textAlign: node.align,
    whiteSpace: "pre-wrap",
    overflowWrap: "break-word",
    overflow: "hidden",
    textOverflow: node.overflow === "ellipsis" ? "ellipsis" : "clip",
    ...(node.maxLines === undefined ? {} : { lineClamp: node.maxLines }),
  };
  const content = React.createElement(
    "div",
    { style: textStyle },
    node.content,
  );
  const containerStyle = (
    width?: number,
    height?: number,
  ): Record<string, unknown> => ({
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
    display: "flex",
    flexDirection: "column",
    ...(height === undefined
      ? {}
      : { justifyContent: verticalJustify(node.verticalAlign) }),
    overflow: "hidden",
    ...(node.background === undefined ? {} : { background: node.background }),
  });
  const measure = async (
    width?: number,
  ): Promise<{ width: number; height: number }> => {
    let root: { width: number; height: number } | undefined;
    await satori(
      React.createElement("div", { style: containerStyle(width) }, content),
      {
        ...(width === undefined
          ? { height: Math.max(1, node.height) }
          : { width }),
        fonts,
        onNodeDetected(detected) {
          root ??= { width: detected.width, height: detected.height };
        },
      },
    );
    if (root === undefined) {
      fail(
        "VISUAL_RENDER_FAILED",
        `无法测量 ${node.kind} "${node.id}" 的文本尺寸`,
        { node: node.id },
      );
    }
    return root;
  };

  const measuredWidth = node.autoWidth
    ? Math.ceil((await measure()).width)
    : node.width;
  const resolvedWidth = node.autoWidth
    ? Math.max(1, Math.min(maximumWidth, measuredWidth))
    : measuredWidth;
  const measuredHeight = Math.ceil((await measure(resolvedWidth)).height);
  const resolvedHeight = Math.max(1, node.height, measuredHeight);

  const element = React.createElement(
    "div",
    { style: containerStyle(resolvedWidth, resolvedHeight) },
    content,
  );
  return {
    element,
    fonts,
    width: resolvedWidth,
    height: resolvedHeight,
  };
}

async function renderTextNode(
  node: TextNode,
  outputPath: string,
  maximumWidth: number,
): Promise<{ width: number; height: number }> {
  const prepared = await prepareTextLayout(node, maximumWidth);
  await Bun.write(
    outputPath,
    await rasterizeReact(
      prepared.element,
      prepared.width,
      prepared.height,
      prepared.fonts,
    ),
  );
  return { width: prepared.width, height: prepared.height };
}

export async function resolveProjectTextLayouts(
  project: ResolvedProject,
): Promise<void> {
  const visited = new WeakSet<ResolvedProject>();
  const resolveProject = async (current: ResolvedProject): Promise<void> => {
    if (visited.has(current)) return;
    visited.add(current);
    for (const node of current.nodes) {
      if (node.kind !== "text" && node.kind !== "subtitle") continue;
      const layout = await prepareTextLayout(node, current.canvas.width);
      node.width = layout.width;
      node.height = layout.height;
    }
    for (const moduleNode of [
      ...current.sceneNodes,
      ...current.templateNodes,
    ]) {
      await resolveProject(moduleNode.project);
    }
  };
  await resolveProject(project);
}

async function findProjectFonts(
  projectRoots: readonly string[],
): Promise<string[]> {
  const byName = new Map<string, string>();
  for (const projectRoot of projectRoots) {
    const fontsDirectory = join(projectRoot, "fonts");
    try {
      const entries = await readdir(fontsDirectory, {
        recursive: true,
        withFileTypes: true,
      });
      for (const entry of entries) {
        if (
          !entry.isFile() ||
          ![".ttf", ".otf"].includes(extname(entry.name).toLowerCase())
        )
          continue;
        const name = basename(entry.name, extname(entry.name));
        if (!byName.has(name))
          byName.set(name, join(entry.parentPath, entry.name));
      }
    } catch {
      // A scope without a fonts directory contributes no fonts.
    }
  }
  return [...byName.values()].sort();
}

export async function loadProjectFonts(
  projectDirOrRoots: string | readonly string[],
): Promise<SatoriFont[]> {
  const roots =
    typeof projectDirOrRoots === "string"
      ? [projectDirOrRoots]
      : projectDirOrRoots;
  const paths = await findProjectFonts(roots);
  const fonts = await Promise.all(
    paths.map(async (path) => ({
      name: basename(path, extname(path)),
      data: await Bun.file(path).arrayBuffer(),
      weight: 400 as const,
      style: "normal" as const,
    })),
  );
  if (fonts[0] !== undefined) {
    fonts.push({
      name: "RenderEngineFallback",
      data: fonts[0].data.slice(0),
      weight: 400,
      style: "normal",
    });
  }
  return fonts;
}

export async function loadProjectFontSources(
  projectDirOrRoots: string | readonly string[],
): Promise<Array<{ family: string; source: string }>> {
  const roots =
    typeof projectDirOrRoots === "string"
      ? [projectDirOrRoots]
      : projectDirOrRoots;
  return (await findProjectFonts(roots)).map((source) => ({
    family: basename(source, extname(source)),
    source,
  }));
}

function validateDeterministicSource(
  node: ComponentDescriptor,
  source: string,
): void {
  for (const [pattern, label] of DETERMINISM_VIOLATIONS) {
    if (pattern.test(source)) {
      fail(
        "NON_DETERMINISTIC_COMPONENT",
        `React 组件 "${node.component}" 使用了禁止的 ${label}`,
        { node: node.id, component: node.component, violation: label },
      );
    }
  }
}

function resolveLocalImport(importer: string, specifier: string): string {
  const base = resolve(dirname(importer), specifier);
  const extension = extname(base).toLowerCase();
  const sourceBase = extension === "" ? base : base.slice(0, -extension.length);
  const sourceSubstitutions =
    extension === ".js"
      ? [`${sourceBase}.ts`, `${sourceBase}.tsx`]
      : extension === ".jsx"
        ? [`${sourceBase}.tsx`]
        : extension === ".mjs"
          ? [`${sourceBase}.mts`]
          : extension === ".cjs"
            ? [`${sourceBase}.cts`]
            : [];
  const candidates = [
    base,
    ...sourceSubstitutions,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.jsx`,
    `${base}.mjs`,
    `${base}.cjs`,
    `${base}.css`,
    `${base}.json`,
    join(base, "index.ts"),
    join(base, "index.tsx"),
    join(base, "index.js"),
    join(base, "index.jsx"),
  ];
  const found = candidates.find(
    (path) => existsSync(path) && statSync(path).isFile(),
  );
  if (found === undefined) {
    fail("COMPONENT_IMPORT_NOT_FOUND", `React 组件依赖不存在: "${specifier}"`, {
      importer,
      specifier,
    });
  }
  return found;
}

const componentBinaryAssetExtensions = new Set([
  ...imageAssetExtensions,
  ".glb",
  ".otf",
  ".ttf",
  ".woff",
  ".woff2",
]);

function isWithinRoot(path: string, root: string): boolean {
  const pathFromRoot = relative(root, path);
  return pathFromRoot !== ".." && !pathFromRoot.startsWith(`..${sep}`);
}

async function resolveArtifactSourceRoot(
  node: ComponentDescriptor,
  projectRoots: readonly string[],
): Promise<string> {
  const [canonicalComponentPath, canonicalRoots] = await Promise.all([
    realpath(node.componentPath).catch(() => undefined),
    Promise.all(projectRoots.map(async (root) => await realpath(root))),
  ]);
  if (canonicalComponentPath === undefined) {
    fail(
      "COMPONENT_IMPORT_NOT_FOUND",
      `React 组件不存在: "${node.componentPath}"`,
      {
        node: node.id,
        path: node.componentPath,
      },
    );
  }
  const containingRoots = canonicalRoots.filter((root) =>
    isWithinRoot(canonicalComponentPath, root),
  );
  if (containingRoots.length === 0) {
    fail(
      "INVALID_COMPONENT_IMPORT",
      `React 组件不在允许的资源作用域内: "${node.componentPath}"`,
      { node: node.id, path: node.componentPath },
    );
  }
  return containingRoots.reduce((broadest, candidate) =>
    isWithinRoot(broadest, candidate) ? candidate : broadest,
  );
}

export async function collectComponentDependencies(
  node: ComponentDescriptor,
  projectRoots: readonly string[],
): Promise<string[]> {
  const canonicalRoots = await Promise.all(
    projectRoots.map(async (root) => await realpath(root)),
  );
  const visited = new Set<string>();
  const canonicalComponentPath = await realpath(node.componentPath).catch(
    () => undefined,
  );
  if (
    canonicalComponentPath === undefined ||
    !canonicalRoots.some((root) => isWithinRoot(canonicalComponentPath, root))
  ) {
    fail(
      "INVALID_COMPONENT_IMPORT",
      `React 组件不在允许的资源作用域内: "${node.componentPath}"`,
      { node: node.id, path: node.componentPath },
    );
  }
  const visit = async (path: string): Promise<void> => {
    const canonical = await realpath(path).catch(() => undefined);
    if (canonical === undefined) {
      fail("COMPONENT_IMPORT_NOT_FOUND", `React 组件依赖不存在: "${path}"`, {
        node: node.id,
        path,
      });
    }
    if (visited.has(canonical)) return;
    if (!canonicalRoots.some((root) => isWithinRoot(canonical, root))) {
      fail(
        "INVALID_COMPONENT_IMPORT",
        `React 组件依赖必须位于允许的模块目录内: "${canonical}"`,
        { node: node.id, path: canonical },
      );
    }
    visited.add(canonical);
    const extension = extname(canonical).toLowerCase();
    if (extension === ".moc3" || canonical.endsWith(".model3.json")) {
      const settings =
        extension === ".moc3"
          ? canonical.replace(/\.moc3$/, ".model3.json")
          : canonical;
      const model: unknown = await Bun.file(settings).json();
      if (
        !model ||
        typeof model !== "object" ||
        !("FileReferences" in model) ||
        !model.FileReferences ||
        typeof model.FileReferences !== "object"
      ) {
        fail("INVALID_CUBISM_ASSET", "Cubism 导出缺少 FileReferences");
      }
      const refs = model.FileReferences as Record<string, unknown>;
      if (!Array.isArray(refs.Textures))
        fail("INVALID_CUBISM_ASSET", "Cubism 导出缺少 Textures");
      await visit(settings);
      for (const value of [refs.Moc, ...refs.Textures]) {
        if (
          typeof value !== "string" ||
          !value ||
          /^(?:[a-z]+:|\/|\\)/i.test(value)
        ) {
          fail("INVALID_CUBISM_ASSET", "Cubism 资源必须是模型目录内的相对路径");
        }
        const path = await realpath(resolve(dirname(settings), value));
        if (!isWithinRoot(path, dirname(settings)))
          fail("INVALID_CUBISM_ASSET", "Cubism 资源不能越过模型目录");
        await visit(path);
      }
      return;
    }
    if (extension === ".css") {
      const source = (await Bun.file(canonical).text()).replace(
        /\/\*[\s\S]*?\*\//g,
        "",
      );
      const resources = [
        ...[...source.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)].map(
          (match) => match[1]?.trim(),
        ),
        ...[...source.matchAll(/@import\s+["']([^"']+)["']/gi)].map((match) =>
          match[1]?.trim(),
        ),
      ];
      for (const resource of resources) {
        if (
          !resource ||
          resource.startsWith("data:") ||
          resource.startsWith("#")
        )
          continue;
        if (/^(?:[a-z]+:|\/\/|\/)/i.test(resource))
          fail("INVALID_COMPONENT_IMPORT", "CSS 资源必须是本地相对路径");
        await visit(resolveLocalImport(canonical, resource));
      }
      return;
    }
    if (extension === ".json" || componentBinaryAssetExtensions.has(extension))
      return;
    const source = await Bun.file(canonical).text();
    validateDeterministicSource(node, source);
    const loader =
      extension === ".ts" || extension === ".mts" || extension === ".cts"
        ? "ts"
        : extension === ".js" || extension === ".mjs" || extension === ".cjs"
          ? "js"
          : extension === ".jsx"
            ? "jsx"
            : "tsx";
    const imports = new Bun.Transpiler({ loader }).scanImports(source);
    for (const dependency of imports) {
      if (
        isCompilerInjectedReactImport(dependency) ||
        isSdkAuthorImport(dependency.path)
      ) {
        continue;
      }
      if (isReactRuntimeImport(dependency.path)) {
        fail(
          "INVALID_COMPONENT_IMPORT",
          `React 组件必须从 @fourier-video/sdk 导入 React 能力，禁止直接导入 "${dependency.path}"`,
          { node: node.id, importer: canonical, specifier: dependency.path },
        );
      }
      if (!dependency.path.startsWith(".")) {
        fail(
          "INVALID_COMPONENT_IMPORT",
          `React 组件只允许导入工程内相对模块和 @fourier-video/sdk，收到 "${dependency.path}"`,
          {
            node: node.id,
            importer: canonical,
            specifier: dependency.path,
          },
        );
      }
      await visit(resolveLocalImport(canonical, dependency.path));
    }
  };
  await visit(canonicalComponentPath);
  return [...visited].sort();
}

export async function inspectSdkArtifact(
  node: ComponentDescriptor,
  _bundleDirectory: string,
  projectDirOrRoots: string | readonly string[],
): Promise<unknown> {
  if (node.exportName !== "default") {
    fail(
      "ARTIFACT_EXPORT_INVALID",
      "SDK ABI Artifact 只接受 default export；exportName 已 deprecated",
    );
  }
  const projectRoots =
    typeof projectDirOrRoots === "string"
      ? [projectDirOrRoots]
      : projectDirOrRoots;
  const sourceRoot = await resolveArtifactSourceRoot(node, projectRoots);
  let compiled: CompiledVisualArtifact;
  try {
    compiled = await compileVisualArtifact({
      entryPath: node.componentPath,
      sourceRoot,
      resourceRoots: projectRoots,
      mode: "design-preview",
    });
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      ["ARTIFACT_EXPORT_INVALID", "ARTIFACT_ENTRY_NOT_FOUND"].includes(
        String(error.code),
      )
    ) {
      fail(
        "LEGACY_COMPONENT_UNSUPPORTED",
        `组件 "${node.component}" 必须迁移为 default-export defineReact()/defineMotion()/defineShader() SDK Artifact`,
        { node: node.id, component: node.component },
      );
    }
    throw error;
  }
  const expectedKind = node.kind ?? "react";
  if (compiled.kind !== expectedKind) {
    fail(
      "ARTIFACT_KIND_MISMATCH",
      `期望 ${expectedKind} Artifact，收到 ${compiled.kind}`,
    );
  }
  const proxy = (() => null) as unknown as Record<PropertyKey, unknown>;
  const metadata = Object.freeze({
    package: "@fourier-video/sdk" as const,
    sdkAbiVersion: compiled.sdkAbiVersion,
    renderer: compiled.renderer,
    kind: compiled.kind,
    name: compiled.name,
    schema: compiled.schema,
    static: compiled.static,
    supportsTextMotion: compiled.supportsTextMotion,
    videoComposition: compiled.videoComposition,
    component: () => null,
    designPreview: () => compiled.designPreview,
    ...(compiled.supportsTextMotion === true
      ? { textComponent: () => null }
      : {}),
  });
  Object.defineProperty(proxy, SDK_ARTIFACT, { value: metadata });
  return proxy;
}

async function openTimelineInstances(
  runtime: VisualTimelineRuntime,
  artifact: CompiledVisualArtifact,
  count: number,
  dynamicSubjectProvider?: DynamicSubjectProvider,
  signal?: AbortSignal,
): Promise<readonly TimelineInstance[]> {
  return runtime.openMany(
    artifact,
    count,
    dynamicSubjectProvider === undefined ? {} : { dynamicSubjectProvider },
    signal,
  );
}

function sourceFramePath(prepared: PreparedVisual, localFrame: number): string {
  if (prepared.type === "static") return prepared.path;
  if (prepared.type === "media") {
    fail(
      "INTERNAL_ERROR",
      `缓存媒体 ${prepared.nodeId} 不能作为逐帧 Motion subject`,
    );
  }
  return prepared.path.replace("%08d", localFrame.toString().padStart(8, "0"));
}

function motionSubjectSize(subject: PreparedMotionSubject): {
  width: number;
  height: number;
} {
  return subject.kind === "text"
    ? { width: subject.layout.width, height: subject.layout.height }
    : { width: subject.visual.width, height: subject.visual.height };
}

export async function pngDataUri(path: string): Promise<string> {
  const bytes = await Bun.file(path).arrayBuffer();
  return `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`;
}

async function renderImageSubject(
  node: ImageNode,
  outputPath: string,
): Promise<void> {
  await Bun.write(outputPath, await renderImagePng(node));
}

export async function renderImagePng(node: ImageNode): Promise<Uint8Array> {
  const source = await Bun.file(node.sourcePath).arrayBuffer();
  const extension = extname(node.sourcePath).toLowerCase();
  // Rasterize SVG before embedding it in Satori's SVG. Nested SVG image text
  // otherwise loses its font resolution, and a PNG MIME type drops the image.
  const bytes =
    extension === ".svg"
      ? new Resvg(Buffer.from(source)).render().asPng()
      : new Uint8Array(source);
  const mediaType =
    extension === ".jpg" || extension === ".jpeg"
      ? "image/jpeg"
      : extension === ".webp"
        ? "image/webp"
        : extension === ".gif"
          ? "image/gif"
          : "image/png";
  const uri = `data:${mediaType};base64,${Buffer.from(bytes).toString("base64")}`;
  const element = React.createElement("img", {
    src: uri,
    width: node.width,
    height: node.height,
    style: {
      width: node.width,
      height: node.height,
      objectFit: node.fit === "stretch" ? "fill" : node.fit,
    },
  });
  return rasterizeReact(element, node.width, node.height, []);
}

export function videoFitFilters(node: VideoNode): string[] {
  if (node.fit === "stretch") {
    return [`scale=${node.width}:${node.height}`];
  }
  if (node.fit === "cover") {
    return [
      `scale=${node.width}:${node.height}:force_original_aspect_ratio=increase`,
      `crop=${node.width}:${node.height}`,
    ];
  }
  return [
    `scale=${node.width}:${node.height}:force_original_aspect_ratio=decrease`,
    `pad=${node.width}:${node.height}:(ow-iw)/2:(oh-ih)/2:color=black@0`,
  ];
}

async function renderVideoSubjectFrame(
  project: ResolvedProject,
  node: VideoNode,
  localFrame: number,
  outputPath: string,
  ffmpegPath: string,
): Promise<void> {
  const sourceSeconds =
    (node.inFrame + localFrame * node.rate) / project.canvas.fps;
  const process = await spawnRenderProcess(
    [
      ffmpegPath,
      "-hide_banner",
      "-loglevel",
      "error",
      ...(node.loop ? ["-stream_loop", "-1"] : []),
      "-i",
      node.sourcePath,
      "-ss",
      String(sourceSeconds),
      "-vf",
      ["format=rgba", ...videoFitFilters(node)].join(","),
      "-frames:v",
      "1",
      "-y",
      outputPath,
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  const [exitCode, stderr] = await Promise.all([
    process.exited,
    new Response(process.stderr).text(),
  ]);
  if (exitCode !== 0) {
    fail(
      "VISUAL_RENDER_FAILED",
      `无法提取视频宿主 "${node.id}" 的 ${localFrame}f: ${stderr}`,
    );
  }
}

export function sparseRoundedAlpha(
  ratio: number,
  width: number,
  height: number,
): string {
  const radius = ratio * Math.min(width, height);
  if (radius <= 0) return "alpha(X,Y)";
  const value = Number(radius.toFixed(12)).toString();
  const right = Number((width - radius - 1).toFixed(12)).toString();
  const bottom = Number((height - radius - 1).toFixed(12)).toString();
  const nearestX = `if(lt(X,${value}),${value},${right})`;
  const nearestY = `if(lt(Y,${value}),${value},${bottom})`;
  return (
    `alpha(X,Y)*(if(between(X,${value},${right}),1,` +
    `if(between(Y,${value},${bottom}),1,` +
    `lte(pow(X-(${nearestX}),2)+pow(Y-(${nearestY}),2),pow(${value},2)))))`
  );
}

async function compositeFfmpegVideoMotionFrame(
  project: ResolvedProject,
  node: VideoNode,
  surface: TimelineVideoSurface,
  localFrame: number,
  panelPath: string,
  maskPath: string,
  outputPath: string,
  ffmpegPath: string,
): Promise<void> {
  const sourceSeconds =
    (node.inFrame + localFrame * node.rate) / project.canvas.fps;
  const [topLeft, topRight, bottomLeft, bottomRight] = surface.corners;
  const perspective = [
    `x0=${topLeft.x}`,
    `y0=${topLeft.y}`,
    `x1=${topRight.x}`,
    `y1=${topRight.y}`,
    `x2=${bottomLeft.x}`,
    `y2=${bottomLeft.y}`,
    `x3=${bottomRight.x}`,
    `y3=${bottomRight.y}`,
    "interpolation=cubic",
    "sense=destination",
    "eval=init",
  ].join(":");
  const filters = [
    `[0:v]trim=start=${sourceSeconds}:duration=${1 / project.canvas.fps},` +
      `setpts=PTS-STARTPTS,format=rgba,${videoFitFilters(node).join(",")},` +
      `geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':` +
      `a='${sparseRoundedAlpha(surface.cornerRadiusRatio, node.width, node.height)}',` +
      `perspective=${perspective},split=2[video_color_source][video_alpha_source]`,
    "[video_color_source]format=rgb24[video_color]",
    "[video_alpha_source]alphaextract[video_alpha]",
    `[2:v]format=gray,scale=${node.width}:${node.height}[video_quad_mask]`,
    "[video_alpha][video_quad_mask]blend=all_mode=multiply[video_clipped_alpha]",
    "[video_color][video_clipped_alpha]alphamerge[video]",
    `[1:v]format=rgba,scale=${node.width}:${node.height}[panel]`,
    "[panel][video]overlay=x=0:y=0:shortest=1[out]",
  ].join(";");
  const process = await spawnRenderProcess(
    [
      ffmpegPath,
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      ...(node.loop ? ["-stream_loop", "-1"] : []),
      "-i",
      node.sourcePath,
      "-i",
      panelPath,
      "-i",
      maskPath,
      "-filter_complex",
      filters,
      "-map",
      "[out]",
      "-frames:v",
      "1",
      outputPath,
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  const [exitCode, stderr] = await Promise.all([
    process.exited,
    new Response(process.stderr).text(),
  ]);
  if (exitCode !== 0) {
    fail("FFMPEG_FAILED", `FFmpeg Video Motion 合成失败: ${stderr}`);
  }
}

async function renderSparseFfmpegVideoMotion(
  project: ResolvedProject,
  node: VideoNode,
  motion: MotionNode,
  component: unknown,
  localFrame: number,
  outputPath: string,
  ffmpegPath: string,
  domPages?: number,
): Promise<void> {
  if (sampleModifier(motion, localFrame) === undefined) {
    await renderVideoSubjectFrame(
      project,
      node,
      localFrame,
      outputPath,
      ffmpegPath,
    );
    return;
  }
  const metadata = readSdkArtifact(component, "motion");
  if (
    metadata === undefined ||
    !isSupportedSdkAbiVersion(metadata.sdkAbiVersion) ||
    metadata.renderer !== "dom-timeline-ffmpeg-video"
  ) {
    fail(
      "ARTIFACT_RUNTIME_MISMATCH",
      `Motion "${motion.id}" 不是 FFmpeg Video Motion`,
    );
  }
  const props = bindSdkArtifactProps(component, motion.props, {
    fps: project.canvas.fps,
    ...(motion.propTypes === undefined
      ? {}
      : { declarations: motion.propTypes }),
  });
  const compiled = await compileVisualArtifact({
    entryPath: motion.componentPath,
    sourceRoot: project.rootProjectDir,
    resourceRoots: project.resourceRoots,
    mode: "production",
    props,
    composition: {
      width: node.width,
      height: node.height,
      fps: project.canvas.fps,
      fpsSource: project.canvas.fpsSource,
      durationInFrames: node.durationFrames,
    },
    fonts: await loadProjectFontSources(project.resourceRoots),
    seed: hashSeed(`${project.metadata.id}:${motion.id}`),
    motion: {
      startFrame: motion.localStartFrame,
      durationInFrames: motion.durationFrames,
      fill: motion.fill,
    },
  });
  const runtime = new VisualTimelineRuntime({ maximumDomPages: domPages ?? 1 });
  const panelPath = `${outputPath}.panel.png`;
  const maskPath = `${outputPath}.video-mask.png`;
  try {
    const instance = await runtime.open(compiled);
    try {
      const result = await instance.sample({
        time: new SampleClock(project.canvas.fpsSource).frameStart(localFrame),
      });
      if (
        result.videoSurfaces.length !== 1 ||
        result.videoSurfaces[0]?.videoId !== "subject"
      ) {
        fail(
          result.videoSurfaces.length === 0
            ? "VIDEO_SURFACE_REQUIRED"
            : "VIDEO_SURFACE_MULTIPLE",
          `FFmpeg Video Motion "${metadata.name}" 必须输出一个 subject surface`,
        );
      }
      const surface = result.videoSurfaces[0];
      await Promise.all([
        Bun.write(panelPath, result.png),
        Bun.write(
          maskPath,
          videoSurfaceMaskPng(surface, node.width, node.height),
        ),
      ]);
      await compositeFfmpegVideoMotionFrame(
        project,
        node,
        surface,
        localFrame,
        panelPath,
        maskPath,
        outputPath,
        ffmpegPath,
      );
    } finally {
      await instance.close();
    }
  } finally {
    await runtime.close();
    await Promise.all([
      rm(panelPath, { force: true }).catch(() => undefined),
      rm(maskPath, { force: true }).catch(() => undefined),
    ]);
  }
}

async function renderReactFrame(
  project: ResolvedProject,
  node: ReactNode,
  localFrame: number,
  outputPath: string,
  bundleDirectory: string,
  fonts: SatoriFont[],
  domPages?: number,
): Promise<void> {
  const component = await inspectSdkArtifact(
    node,
    bundleDirectory,
    project.resourceRoots,
  );
  const props = bindSdkArtifactProps(component, node.props, {
    fps: project.canvas.fps,
    ...(node.propTypes === undefined ? {} : { declarations: node.propTypes }),
  });
  const metadata = readSdkArtifact(component, "react");
  if (
    metadata === undefined ||
    !isSupportedSdkAbiVersion(metadata.sdkAbiVersion)
  ) {
    fail(
      "LEGACY_COMPONENT_UNSUPPORTED",
      `ReactLayer "${node.component}" 必须迁移为 default-export defineReact() SDK Artifact`,
    );
  }
  {
    if (node.exportName !== "default") {
      fail(
        "ARTIFACT_EXPORT_INVALID",
        "SDK ABI React preview entry 必须是 default export",
      );
    }
    const runtime = new VisualTimelineRuntime({
      maximumDomPages: effectiveDomPageCount(domPages ?? 1),
    });
    try {
      const compiled = await compileVisualArtifact({
        entryPath: node.componentPath,
        sourceRoot: project.rootProjectDir,
        resourceRoots: project.resourceRoots,
        mode: "production",
        props,
        composition: {
          width: node.width,
          height: node.height,
          fps: project.canvas.fps,
          fpsSource: project.canvas.fpsSource,
          durationInFrames: node.durationFrames,
        },
        fonts: await loadProjectFontSources(project.resourceRoots),
        seed: hashSeed(`${project.metadata.id}:${node.id}`),
      });
      const [instance] = await openTimelineInstances(runtime, compiled, 1);
      if (instance === undefined)
        fail("INTERNAL_ERROR", "DOM preview page worker 不存在");
      try {
        const result = await instance.sample({
          time: new SampleClock(project.canvas.fpsSource).frameStart(
            localFrame,
          ),
        });
        await Bun.write(outputPath, result.png);
      } finally {
        await instance.close();
      }
    } finally {
      await runtime.close();
    }
    return;
  }
  fail(
    "LEGACY_COMPONENT_UNSUPPORTED",
    `ReactLayer "${node.component}" 不是 SDK Artifact`,
  );
}

async function preparedSubjectPng(
  subject: PreparedMotionSubject,
  hostFrame: number,
): Promise<Uint8Array> {
  if (subject.kind === "raster") {
    return new Uint8Array(
      await Bun.file(sourceFramePath(subject.visual, hostFrame)).arrayBuffer(),
    );
  }
  return rasterizeReact(
    subject.layout.element,
    subject.layout.width,
    subject.layout.height,
    subject.layout.fonts,
  );
}

async function renderDomMotionSamples(
  project: ResolvedProject,
  node: VisualNode,
  motion: MotionNode,
  subject: PreparedMotionSubject,
  component: unknown,
  frames: readonly number[],
  outputPath: (hostFrame: number) => string,
  onFrame: () => void,
  concurrency = 1,
  domPages?: number,
  signal?: AbortSignal,
  sharedRuntime?: VisualTimelineRuntime,
  onDiagnostic?: RenderOptions["onDiagnostic"],
): Promise<PreparedTimelineArtifact> {
  const metadata = readSdkArtifact(component, "motion");
  if (
    metadata === undefined ||
    !isSupportedSdkAbiVersion(metadata.sdkAbiVersion)
  ) {
    fail(
      "LEGACY_COMPONENT_UNSUPPORTED",
      `Motion "${motion.component}" 必须迁移为 default-export defineMotion() SDK Artifact`,
    );
  }
  if (subject.kind === "text" && !metadata.supportsTextMotion) {
    fail(
      "TEXT_MOTION_UNSUPPORTED",
      `Motion "${metadata.name}" 不支持 Text 宿主`,
      { artifact: metadata.name, motionId: motion.id, hostId: node.id },
    );
  }
  if (motion.exportName !== "default") {
    fail(
      "ARTIFACT_EXPORT_INVALID",
      "SDK ABI Motion production entry 必须是 default export",
    );
  }
  const { width, height } = motionSubjectSize(subject);
  const props = bindSdkArtifactProps(component, motion.props, {
    fps: project.canvas.fps,
    ...(motion.propTypes === undefined
      ? {}
      : { declarations: motion.propTypes }),
  });
  const seed = hashSeed(`${project.metadata.id}:${motion.id}`);
  const clock = new SampleClock(project.canvas.fpsSource);
  const provider = async (
    time: { numerator: bigint; denominator: bigint },
    providerSignal?: AbortSignal,
  ) => {
    if (providerSignal?.aborted)
      fail("RENDER_CANCELLED", "Motion subject 已取消");
    const hostFrame = clock.frameAt(time);
    const png = await preparedSubjectPng(subject, hostFrame);
    const digest = createHash("sha256").update(png).digest("hex");
    return {
      png,
      digest,
      dataUrl: `data:image/png;base64,${Buffer.from(png).toString("base64")}`,
    };
  };
  const diagnosticTarget = {
    ...(onDiagnostic === undefined ? {} : { onDiagnostic }),
  };
  const scope = `visual/motion/${motion.id}`;
  const compiled = await traceOperation(
    diagnosticTarget,
    {
      phase: "preparing",
      scope: `${scope}/compile`,
      message: "编译 Motion DOM Timeline artifact",
      details: { host: node.id, frames: frames.length },
    },
    async () =>
      compileVisualArtifact({
        entryPath: motion.componentPath,
        sourceRoot: project.rootProjectDir,
        resourceRoots: project.resourceRoots,
        mode: "production",
        props,
        composition: {
          width,
          height,
          fps: project.canvas.fps,
          fpsSource: project.canvas.fpsSource,
          durationInFrames: node.durationFrames,
        },
        fonts: await loadProjectFontSources(project.resourceRoots),
        seed,
        motion: {
          startFrame: motion.localStartFrame,
          durationInFrames: motion.durationFrames,
          fill: motion.fill,
        },
        ...(subject.kind === "text" ? { textSubject: subject.content } : {}),
      }),
  );
  const pageCount = Math.min(
    frames.length,
    concurrency,
    sharedRuntime?.maximumDomPages ?? effectiveDomPageCount(domPages),
  );
  const ownsRuntime = sharedRuntime === undefined;
  const runtime =
    sharedRuntime ?? new VisualTimelineRuntime({ maximumDomPages: pageCount });
  try {
    const instances = await traceOperation(
      diagnosticTarget,
      {
        phase: "preparing",
        scope: `${scope}/pages`,
        message: `启动 ${pageCount} 个 Motion DOM Timeline page`,
        details: { pageCount, host: node.id },
      },
      () =>
        openTimelineInstances(runtime, compiled, pageCount, provider, signal),
    );
    try {
      await runFrameShards(
        frames.length,
        runtime.fastRenderParallel,
        instances.length,
        async (index, workerIndex, workerSignal) => {
          const hostFrame = frames[index];
          const instance = instances[workerIndex];
          if (hostFrame === undefined || instance === undefined) {
            fail("INTERNAL_ERROR", "DOM Motion page worker 不存在");
          }
          if (workerSignal.aborted)
            fail("RENDER_CANCELLED", "Motion 渲染已取消");
          const result = await instance.sample({
            time: clock.frameStart(hostFrame),
            signal: workerSignal,
          });
          await Bun.write(outputPath(hostFrame), result.png);
          onFrame();
        },
        signal,
      );
    } finally {
      await Promise.allSettled(instances.map((instance) => instance.close()));
    }
  } finally {
    if (ownsRuntime) await runtime.close();
  }
  return timelineArtifactRecord(motion.id, compiled, runtime);
}

async function renderSparseVisualBeforeShaders(
  project: ResolvedProject,
  node: Exclude<RenderNode, AudioNode>,
  localFrame: number,
  outputPath: string,
  options: {
    bundleDirectory: string;
    fonts: SatoriFont[];
    ffmpegPath?: string;
    domPages?: number;
  },
): Promise<void> {
  if (
    !Number.isInteger(localFrame) ||
    localFrame < 0 ||
    localFrame >= node.durationFrames
  ) {
    fail(
      "INVALID_PREVIEW_TIME",
      `节点 "${node.id}" 的预览局部帧 ${localFrame}f 超出范围`,
    );
  }
  const motion = node.modifiers.find(
    (modifier): modifier is MotionNode =>
      modifier.kind === "motion" && modifier.enabled,
  );
  if (motion !== undefined) {
    const candidate = await inspectSdkArtifact(
      motion,
      options.bundleDirectory,
      project.resourceRoots,
    );
    const metadata = readSdkArtifact(candidate, "motion");
    if (
      metadata !== undefined &&
      isSupportedSdkAbiVersion(metadata.sdkAbiVersion) &&
      metadata.renderer === "dom-timeline-ffmpeg-video"
    ) {
      if (node.kind !== "video") {
        fail(
          "FFMPEG_VIDEO_MOTION_HOST_REQUIRED",
          `FFmpeg Video Motion "${metadata.name}" 只能挂载到 video`,
        );
      }
      await renderSparseFfmpegVideoMotion(
        project,
        node,
        motion,
        candidate,
        localFrame,
        outputPath,
        options.ffmpegPath ?? "ffmpeg",
        options.domPages,
      );
      return;
    }
  }
  if (
    motion !== undefined &&
    (node.kind === "text" || node.kind === "subtitle")
  ) {
    const layout = await prepareTextLayout(node, project.canvas.width);
    const component = await inspectSdkArtifact(
      motion,
      options.bundleDirectory,
      project.resourceRoots,
    );
    await renderDomMotionSamples(
      project,
      node,
      motion,
      { kind: "text", content: node.content, layout },
      component,
      [localFrame],
      () => outputPath,
      () => {},
      1,
      options.domPages,
    );
    return;
  }
  const subjectPath =
    motion === undefined ? outputPath : `${outputPath}.subject.png`;
  if (node.kind === "text" || node.kind === "subtitle") {
    await renderTextNode(node, subjectPath, project.canvas.width);
  } else if (node.kind === "react") {
    await renderReactFrame(
      project,
      node,
      localFrame,
      subjectPath,
      options.bundleDirectory,
      options.fonts,
      options.domPages,
    );
  } else if (node.kind === "image") {
    await renderImageSubject(node, subjectPath);
  } else if (node.kind === "video") {
    await renderVideoSubjectFrame(
      project,
      node,
      localFrame,
      subjectPath,
      options.ffmpegPath ?? "ffmpeg",
    );
  } else {
    fail("INTERNAL_ERROR", `无法识别预览视觉节点 "${node.id}"`);
  }
  if (motion === undefined) return;
  const component = await inspectSdkArtifact(
    motion,
    options.bundleDirectory,
    project.resourceRoots,
  );
  await renderDomMotionSamples(
    project,
    node,
    motion,
    {
      kind: "raster",
      visual: {
        nodeId: node.id,
        type: "static",
        path: subjectPath,
        width: node.width,
        height: node.height,
      },
    },
    component,
    [localFrame],
    () => outputPath,
    () => {},
    1,
    options.domPages,
  );
}

async function renderSparseShaderFrame(
  project: ResolvedProject,
  node: VisualNode,
  shader: ShaderNode,
  localFrame: number,
  inputPath: string,
  outputPath: string,
  bundleDirectory: string,
  domPages?: number,
): Promise<void> {
  const component = await inspectSdkArtifact(
    shader,
    bundleDirectory,
    project.resourceRoots,
  );
  const metadata = readSdkArtifact(component, "shader");
  if (metadata === undefined) {
    fail(
      "ARTIFACT_KIND_MISMATCH",
      `Shader "${shader.component}" 必须由 defineShader() 创建`,
    );
  }
  const props = bindSdkArtifactProps(component, shader.props, {
    fps: project.canvas.fps,
    ...(shader.propTypes === undefined
      ? {}
      : { declarations: shader.propTypes }),
  });
  const png = new Uint8Array(await Bun.file(inputPath).arrayBuffer());
  const provider: DynamicSubjectProvider = async () => ({
    png,
    digest: createHash("sha256").update(png).digest("hex"),
    dataUrl: `data:image/png;base64,${Buffer.from(png).toString("base64")}`,
  });
  const compiled = await compileVisualArtifact({
    entryPath: shader.componentPath,
    sourceRoot: project.rootProjectDir,
    resourceRoots: project.resourceRoots,
    mode: "production",
    props,
    composition: {
      width: node.width,
      height: node.height,
      fps: project.canvas.fps,
      fpsSource: project.canvas.fpsSource,
      durationInFrames: node.durationFrames,
    },
    seed: hashSeed(`${project.metadata.id}:${shader.id}`),
    modifier: {
      startFrame: shader.localStartFrame,
      durationInFrames: shader.durationFrames,
      fill: shader.fill,
    },
  });
  const runtime = new VisualTimelineRuntime({ maximumDomPages: domPages ?? 1 });
  try {
    const instance = await runtime.open(compiled, {
      dynamicSubjectProvider: provider,
    });
    try {
      const result = await instance.sample({
        time: new SampleClock(project.canvas.fpsSource).frameStart(localFrame),
      });
      await Bun.write(outputPath, result.png);
    } finally {
      await instance.close();
    }
  } finally {
    await runtime.close();
  }
}

export async function renderSparseVisualFrame(
  project: ResolvedProject,
  node: Exclude<RenderNode, AudioNode>,
  localFrame: number,
  outputPath: string,
  options: {
    bundleDirectory: string;
    fonts: SatoriFont[];
    ffmpegPath?: string;
    domPages?: number;
  },
): Promise<void> {
  const shaders = node.modifiers
    .filter(
      (modifier): modifier is ShaderNode =>
        modifier.kind === "shader" && modifier.enabled,
    )
    .sort(
      (left, right) =>
        left.layer - right.layer ||
        left.declarationOrder - right.declarationOrder,
    );
  if (shaders.length === 0) {
    await renderSparseVisualBeforeShaders(
      project,
      node,
      localFrame,
      outputPath,
      options,
    );
    return;
  }
  const temporaryPaths = shaders.map(
    (_, index) => `${outputPath}.shader-${index}.png`,
  );
  try {
    await renderSparseVisualBeforeShaders(
      project,
      node,
      localFrame,
      temporaryPaths[0]!,
      options,
    );
    for (let index = 0; index < shaders.length; index++) {
      const shader = shaders[index]!;
      const inputPath = temporaryPaths[index]!;
      const targetPath =
        index === shaders.length - 1 ? outputPath : temporaryPaths[index + 1]!;
      await renderSparseShaderFrame(
        project,
        node,
        shader,
        localFrame,
        inputPath,
        targetPath,
        options.bundleDirectory,
        options.domPages,
      );
    }
  } finally {
    await Promise.all(temporaryPaths.map((path) => rm(path, { force: true })));
  }
}

function flatVideoSurface(width: number, height: number): TimelineVideoSurface {
  return Object.freeze({
    videoId: "subject",
    cornerRadiusRatio: 0,
    corners: Object.freeze([
      Object.freeze({ x: 0, y: 0 }),
      Object.freeze({ x: width, y: 0 }),
      Object.freeze({ x: 0, y: height }),
      Object.freeze({ x: width, y: height }),
    ]) as TimelineVideoSurface["corners"],
  });
}

const roundedMaskCache = new Map<string, Uint8Array>();

export function roundedRectMaskPng(
  width: number,
  height: number,
  radius: number,
): Uint8Array {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const r = Number(Math.max(0, radius).toFixed(4));
  const key = `${w}x${h}:${r}`;
  const existing = roundedMaskCache.get(key);
  if (existing !== undefined) return existing;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
    `<rect width="${w}" height="${h}" fill="black"/>` +
    `<rect width="${w}" height="${h}" rx="${r}" ry="${r}" fill="white"/>` +
    `</svg>`;
  const png = new Resvg(svg).render().asPng();
  if (roundedMaskCache.size >= 64) {
    const oldest = roundedMaskCache.keys().next().value;
    if (oldest !== undefined) roundedMaskCache.delete(oldest);
  }
  roundedMaskCache.set(key, png);
  return png;
}

export function videoSurfaceMaskPng(
  surface: TimelineVideoSurface,
  width: number,
  height: number,
): Uint8Array {
  const [topLeft, topRight, bottomLeft, bottomRight] = surface.corners;
  const points = [topLeft, topRight, bottomRight, bottomLeft]
    .map(({ x, y }) => `${Number(x.toFixed(6))},${Number(y.toFixed(6))}`)
    .join(" ");
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
    `<rect width="${width}" height="${height}" fill="black"/>` +
    `<polygon points="${points}" fill="white"/>` +
    `</svg>`;
  return new Resvg(svg).render().asPng();
}

function textCacheIdentity(node: TextNode): Record<string, unknown> {
  return {
    content: node.content,
    role: node.role,
    font: node.font,
    fontSize: node.fontSize,
    lineHeight: node.lineHeight,
    color: node.color,
    align: node.align,
    verticalAlign: node.verticalAlign,
    maxLines: node.maxLines,
    overflow: node.overflow,
    background: node.background,
    autoWidth: node.autoWidth,
    autoHeight: node.autoHeight,
    width: node.width,
    height: node.height,
  };
}

function baseNodeCacheIdentity(
  project: ResolvedProject,
  node: Exclude<RenderNode, AudioNode>,
  animated = false,
): Record<string, unknown> {
  const temporal = animated || node.kind === "react" || node.kind === "video";
  const common = {
    ...(temporal
      ? {
          projectId: project.metadata.id,
          nodeId: node.id,
          durationFrames: node.durationFrames,
          fps: project.canvas.fps,
          fpsSource: project.canvas.fpsSource,
        }
      : {}),
    kind: node.kind,
    width: node.width,
    height: node.height,
    canvasWidth: project.canvas.width,
    profiles: [LEGACY_RENDER_PROFILE.hash, DOM_RENDER_PROFILE.hash],
  };
  if (node.kind === "text" || node.kind === "subtitle") {
    return { ...common, text: textCacheIdentity(node) };
  }
  if (node.kind === "react") {
    return {
      ...common,
      component: node.component,
      exportName: node.exportName,
      props: node.props,
      propTypes: node.propTypes,
    };
  }
  if (node.kind === "image") {
    return { ...common, fit: node.fit };
  }
  if ("inFrame" in node) {
    return {
      ...common,
      inFrame: node.inFrame,
      fit: node.fit,
      rate: node.rate,
      loop: node.loop,
    };
  }
  fail("INTERNAL_ERROR", `无法计算视觉缓存身份: ${node.id}`);
}

export async function visualNodeCacheKey(input: {
  project: ResolvedProject;
  node: Exclude<RenderNode, AudioNode>;
  digester: VisualContentDigester;
  phase: "base" | "motion";
  subjectKey?: string;
  ffmpegPath?: string;
}): Promise<string> {
  const { project, node, phase } = input;
  const files = new Set<string>();
  const components: ComponentDescriptor[] = [];
  if (phase === "base" && node.kind === "react") components.push(node);
  const motion =
    phase === "motion"
      ? node.modifiers.find(
          (modifier): modifier is MotionNode =>
            modifier.kind === "motion" && modifier.enabled,
        )
      : undefined;
  if (motion !== undefined) components.push(motion);
  if (node.kind === "text" || node.kind === "subtitle")
    files.add(node.fontPath);
  if (node.kind === "image" || node.kind === "video") {
    files.add(node.sourcePath);
  }
  for (const component of components) {
    for (const path of await input.digester.dependencies(
      JSON.stringify([component.componentPath, project.resourceRoots]),
      () => collectComponentDependencies(component, project.resourceRoots),
    ))
      files.add(path);
  }
  if (components.length > 0) {
    for (const font of await loadProjectFontSources(project.resourceRoots)) {
      files.add(font.source);
    }
  }
  return input.digester.digest(
    {
      phase,
      base: baseNodeCacheIdentity(project, node, phase === "motion"),
      subjectKey: input.subjectKey,
      ...(motion === undefined
        ? {}
        : {
            motion: {
              id: motion.id,
              component: motion.component,
              exportName: motion.exportName,
              props: motion.props,
              propTypes: motion.propTypes,
              localStartFrame: motion.localStartFrame,
              durationFrames: motion.durationFrames,
              fill: motion.fill,
            },
            ffmpegPath: input.ffmpegPath ?? "ffmpeg",
          }),
    },
    [...files],
  );
}

export async function shaderCacheKey(input: {
  project: ResolvedProject;
  node: Exclude<RenderNode, AudioNode>;
  shader: ShaderNode;
  subjectKey: string;
  digester: VisualContentDigester;
}): Promise<string> {
  const dependencies = await input.digester.dependencies(
    JSON.stringify([input.shader.componentPath, input.project.resourceRoots]),
    () =>
      collectComponentDependencies(input.shader, input.project.resourceRoots),
  );
  return input.digester.digest(
    {
      phase: "shader",
      base: baseNodeCacheIdentity(input.project, input.node, true),
      subjectKey: input.subjectKey,
      shader: {
        id: input.shader.id,
        component: input.shader.component,
        exportName: input.shader.exportName,
        props: input.shader.props,
        propTypes: input.shader.propTypes,
        localStartFrame: input.shader.localStartFrame,
        durationFrames: input.shader.durationFrames,
        fill: input.shader.fill,
        layer: input.shader.layer,
      },
    },
    dependencies,
  );
}

/** Build lazy sources. Call close() on a returned visual after consuming them. */
export async function prepareGeneratedVisuals(
  project: ResolvedProject,
  options: PrepareOptions,
): Promise<Map<string, PreparedVisual>> {
  return new StreamingVisuals(options).describe(project);
}
