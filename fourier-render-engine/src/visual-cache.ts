import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { ContentIndex, hashFile as sha256 } from "./content-index.ts";
import { deduplicateCacheFile } from "./cache-storage.ts";
import { isSupportedSdkAbiVersion } from "./artifact-protocol.ts";
import { emitDiagnostic, type DiagnosticTarget } from "./render-diagnostics.ts";
import type {
  PreparedTimelineArtifact,
  PreparedVisual,
} from "./visual-renderer.ts";
import type { TimelineVideoSurface } from "./visual-timeline-runtime.ts";

export const VISUAL_CACHE_SCHEMA = "fourier-visual-cache-v2" as const;

interface CachedFile {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
}

interface VisualCacheManifest {
  readonly schema: typeof VISUAL_CACHE_SCHEMA;
  readonly key: string;
  readonly nodeId: string;
  readonly type: "static" | "media";
  readonly path: string;
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  readonly timelineArtifacts: readonly PreparedTimelineArtifact[];
  readonly ffmpegVideo?: {
    readonly projections: readonly TimelineVideoSurface[];
    readonly maskPath: string;
  };
  readonly files: readonly CachedFile[];
}

function safeRelative(root: string, path: string): string {
  const value = relative(root, path);
  if (
    value === "" ||
    value === ".." ||
    value.startsWith(`..${sep}`) ||
    resolve(root, value) !== resolve(path)
  ) {
    throw new Error(`缓存文件不在条目目录内: ${path}`);
  }
  return value;
}

async function listFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  const visit = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile() && entry.name !== "manifest.json") files.push(path);
    }
  };
  await visit(directory);
  return files.sort();
}

function isFinitePositiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function isTimelineArtifact(value: unknown): value is PreparedTimelineArtifact {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const artifact = value as Partial<PreparedTimelineArtifact>;
  const profile = artifact.profile as Partial<PreparedTimelineArtifact["profile"]> | undefined;
  return typeof artifact.nodeId === "string" &&
    (artifact.kind === "react" || artifact.kind === "motion" || artifact.kind === "shader") &&
    typeof artifact.name === "string" &&
    isSupportedSdkAbiVersion(artifact.sdkAbiVersion) &&
    (artifact.renderer === "dom-timeline" ||
      artifact.renderer === "dom-timeline-ffmpeg-video") &&
    typeof artifact.snapshotId === "string" &&
    typeof artifact.dependencyDigest === "string" &&
    typeof profile === "object" &&
    profile !== null &&
    profile.adapter === "dom-timeline" &&
    typeof profile.platform === "string" &&
    typeof profile.hash === "string";
}

function isVideoSurface(value: unknown): value is TimelineVideoSurface {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const surface = value as Partial<TimelineVideoSurface>;
  return typeof surface.videoId === "string" &&
    typeof surface.cornerRadiusRatio === "number" &&
    Number.isFinite(surface.cornerRadiusRatio) &&
    Array.isArray(surface.corners) &&
    surface.corners.length === 4 &&
    surface.corners.every((corner) =>
      typeof corner === "object" &&
      corner !== null &&
      typeof corner.x === "number" &&
      Number.isFinite(corner.x) &&
      typeof corner.y === "number" &&
      Number.isFinite(corner.y)
    );
}

function isManifest(value: unknown, key: string): value is VisualCacheManifest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const manifest = value as Partial<VisualCacheManifest>;
  return manifest.schema === VISUAL_CACHE_SCHEMA &&
    manifest.key === key &&
    typeof manifest.nodeId === "string" &&
    (manifest.type === "static" || manifest.type === "media") &&
    typeof manifest.path === "string" &&
    isFinitePositiveInteger(manifest.width) &&
    isFinitePositiveInteger(manifest.height) &&
    isFinitePositiveInteger(manifest.frameCount) &&
    Array.isArray(manifest.timelineArtifacts) &&
    manifest.timelineArtifacts.every(isTimelineArtifact) &&
    Array.isArray(manifest.files) &&
    (manifest.ffmpegVideo === undefined || (
      manifest.type === "media" &&
      typeof manifest.ffmpegVideo === "object" &&
      manifest.ffmpegVideo !== null &&
      typeof manifest.ffmpegVideo.maskPath === "string" &&
      Array.isArray(manifest.ffmpegVideo.projections) &&
      manifest.ffmpegVideo.projections.length === manifest.frameCount &&
      manifest.ffmpegVideo.projections.every(isVideoSurface)
    ));
}

export class VisualContentDigester extends ContentIndex {
  readonly #dependencies = new Map<string, Promise<string[]>>();

  dependencies(key: string, collect: () => Promise<string[]>): Promise<string[]> {
    let pending = this.#dependencies.get(key);
    if (pending === undefined) {
      pending = collect().catch((error) => { this.#dependencies.delete(key); throw error; });
      this.#dependencies.set(key, pending);
    }
    return pending;
  }

  override digest(input: unknown, files: readonly string[] = []): Promise<string> {
    return super.digest({ schema: VISUAL_CACHE_SCHEMA, input }, files);
  }
}

export class VisualCache {
  readonly #root: string;
  readonly #diagnostics: DiagnosticTarget;
  readonly #persistent: boolean;
  readonly #integrity: ContentIndex;
  readonly #cacheRoot: string;

  constructor(
    projectRoot: string,
    diagnostics: DiagnosticTarget = {},
    persistent = true,
    namespace = "",
  ) {
    this.#root = join(resolve(projectRoot), ".render-cache", "visuals", "v2", namespace);
    this.#cacheRoot = join(resolve(projectRoot), ".render-cache");
    this.#diagnostics = diagnostics;
    this.#persistent = persistent;
    this.#integrity = new ContentIndex(projectRoot, persistent);
  }

  entryPath(key: string): string {
    return join(this.#root, key);
  }

  async createStaging(key: string): Promise<string> {
    const path = join(this.#root, ".staging", `${key}-${randomUUID()}`);
    await mkdir(path, { recursive: true });
    return path;
  }

  async #quarantine(key: string, entry: string, reason: string): Promise<void> {
    const quarantine = join(this.#root, ".corrupt", `${key}-${randomUUID()}`);
    await mkdir(dirname(quarantine), { recursive: true });
    try {
      await rename(entry, quarantine);
      await rm(quarantine, { recursive: true, force: true }).catch(() => {});
    } catch {
      // Another renderer may already have replaced or quarantined the entry.
    }
    emitDiagnostic(this.#diagnostics, {
      phase: "preparing",
      scope: `visual-cache/${key}`,
      status: "info",
      message: "视觉缓存条目损坏，已隔离并重新生成",
      details: { key, reason },
    });
  }

  async load(key: string, reportHit = true, nodeId?: string): Promise<PreparedVisual | undefined> {
    if (!this.#persistent) return undefined;
    const entry = this.entryPath(key);
    const manifestPath = join(entry, "manifest.json");
    if (!(await Bun.file(manifestPath).exists())) {
      if (existsSync(entry)) {
        await this.#quarantine(key, entry, "manifest 缺失");
      }
      return undefined;
    }
    try {
      const value = await Bun.file(manifestPath).json();
      if (!isManifest(value, key)) throw new Error("manifest schema 或内容键无效");
      const manifest = value;
      const declared = new Set<string>();
      for (const file of manifest.files) {
        if (
          typeof file?.path !== "string" ||
          !Number.isSafeInteger(file.size) ||
          file.size < 0 ||
          typeof file.sha256 !== "string"
        ) throw new Error("manifest 文件记录无效");
        const path = join(entry, file.path);
        if (safeRelative(entry, path) !== file.path) throw new Error("manifest 文件路径越界");
        const actual = { size: (await stat(path)).size, sha256: await this.#integrity.file(path) };
        if (actual.size !== file.size || actual.sha256 !== file.sha256) {
          throw new Error(`缓存文件校验失败: ${file.path}`);
        }
        declared.add(file.path);
      }
      const actualFiles = (await listFiles(entry)).map((path) => safeRelative(entry, path));
      if (
        actualFiles.length !== declared.size ||
        actualFiles.some((path) => !declared.has(path))
      ) throw new Error("缓存文件集合与 manifest 不一致");
      const path = join(entry, manifest.path);
      const visualPath = safeRelative(entry, path.replace("%08d", "00000000"));
      if (!declared.has(visualPath)) throw new Error("视觉媒体未在 manifest 文件集合中声明");
      const maskPath = manifest.ffmpegVideo === undefined
        ? undefined
        : join(entry, manifest.ffmpegVideo.maskPath);
      if (maskPath !== undefined) {
        const maskRelative = safeRelative(
          entry,
          maskPath.replace("%08d", "00000000"),
        );
        if (!declared.has(maskRelative)) {
          throw new Error("视频 Motion mask 未在 manifest 文件集合中声明");
        }
      }
      const visual: PreparedVisual = {
        nodeId: nodeId ?? manifest.nodeId,
        type: manifest.type,
        path,
        width: manifest.width,
        height: manifest.height,
        cacheKey: key,
        ...(manifest.timelineArtifacts.length === 0
          ? {}
          : { timelineArtifacts: Object.freeze(manifest.timelineArtifacts) }),
        ...(manifest.ffmpegVideo === undefined
          ? {}
          : {
              ffmpegVideo: Object.freeze({
                projections: Object.freeze(manifest.ffmpegVideo.projections),
                maskPath: maskPath!,
              }),
            }),
      };
      if (reportHit) {
        emitDiagnostic(this.#diagnostics, {
          phase: "preparing",
          scope: `visual-cache/${nodeId ?? manifest.nodeId}`,
          status: "cache-hit",
          message: `复用视觉缓存 ${nodeId ?? manifest.nodeId}`,
          details: { key, entry, frames: manifest.frameCount },
        });
      }
      return visual;
    } catch (error) {
      await this.#quarantine(
        key,
        entry,
        error instanceof Error ? error.message : String(error),
      );
      return undefined;
    }
  }

  async commit(input: {
    key: string;
    staging: string;
    visual: PreparedVisual;
    frameCount: number;
  }): Promise<PreparedVisual> {
    if (!this.#persistent) {
      return { ...input.visual, cacheKey: input.key };
    }
    if (input.visual.type === "sequence") {
      throw new Error("持久视觉缓存禁止提交逐帧图片序列");
    }
    const staging = resolve(input.staging);
    const files = await Promise.all((await listFiles(staging)).map(async (path) => ({
      path: safeRelative(staging, path),
      ...(await sha256(path)),
    })));
    const manifest: VisualCacheManifest = {
      schema: VISUAL_CACHE_SCHEMA,
      key: input.key,
      nodeId: input.visual.nodeId,
      type: input.visual.type,
      path: safeRelative(staging, input.visual.path.replace("%08d", "00000000"))
        .replace("00000000", "%08d"),
      width: input.visual.width,
      height: input.visual.height,
      frameCount: input.frameCount,
      timelineArtifacts: input.visual.timelineArtifacts ?? [],
      ...(input.visual.ffmpegVideo === undefined
        ? {}
        : {
            ffmpegVideo: {
              projections: input.visual.ffmpegVideo.projections,
              maskPath: safeRelative(
                staging,
                input.visual.ffmpegVideo.maskPath.replace("%08d", "00000000"),
              ).replace("00000000", "%08d"),
            },
          }),
      files,
    };
    await Bun.write(join(staging, "manifest.json"), `${JSON.stringify(manifest)}\n`);
    const destination = this.entryPath(input.key);
    await mkdir(dirname(destination), { recursive: true });
    try {
      await rename(staging, destination);
    } catch (error) {
      const winner = await this.load(input.key, true, input.visual.nodeId);
      if (winner !== undefined) {
        await rm(staging, { recursive: true, force: true }).catch(() => {});
        return winner;
      }
      throw error;
    }
    for (const file of files) await deduplicateCacheFile(this.#cacheRoot, join(destination, file.path), file);
    const committed = await this.load(input.key, false, input.visual.nodeId);
    if (committed === undefined) throw new Error(`视觉缓存提交后校验失败: ${input.key}`);
    emitDiagnostic(this.#diagnostics, {
      phase: "preparing",
      scope: `visual-cache/${input.visual.nodeId}`,
      status: "complete",
      message: `已提交视觉缓存 ${input.visual.nodeId}`,
      details: { key: input.key, entry: destination, frames: input.frameCount },
    });
    return committed;
  }

  async discard(staging: string): Promise<void> {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}
