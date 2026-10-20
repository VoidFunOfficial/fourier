import { spawnRenderProcess } from "@fourier-video/core/timeline";
import { contentKey } from "./content-index.ts";
import { fail } from "./errors.ts";
import { executeFfmpegPlan, type FfmpegOutputProfile } from "./ffmpeg.ts";
import { buildRenderCacheIndex } from "./render-cache-index.ts";
import { emitDiagnostic } from "./render-diagnostics.ts";
import type { RenderModuleUnit, RenderOptions, ResolvedProject } from "./types.ts";
import { VisualContentDigester } from "./visual-cache.ts";
import type { PreparedVisual } from "./visual-renderer.ts";

export async function ffmpegIdentity(path: string, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) fail("RENDER_CANCELLED", "渲染已取消");
  const child = await spawnRenderProcess([path, "-version"], { stdout: "pipe", stderr: "pipe",
    ...(signal === undefined ? {} : { signal }) });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (signal?.aborted) fail("RENDER_CANCELLED", "渲染已取消");
  if (code !== 0) fail("FFMPEG_START_FAILED", "无法获取 FFmpeg 缓存身份", { stderr });
  return contentKey(stdout);
}

/** Reuse prepared visuals/modules, then encode audio and video once. No
 * persistent composition media, fixed-duration cuts, or concat pass is needed.
 */
export async function executeCompositionRender(
  project: ResolvedProject, prepared: Map<string, PreparedVisual>, output: string,
  temporaryDirectory: string, options: RenderOptions,
  units: ReadonlyMap<string, RenderModuleUnit> = new Map(), profile: FfmpegOutputProfile = "final",
): Promise<{ output: string; videoKey: string; audioKey: string }> {
  const digester = new VisualContentDigester(project.rootProjectDir, project.sourcePath !== undefined);
  const index = await buildRenderCacheIndex(project, digester, units, prepared, profile === "module");
  await digester.assertUnchanged();
  emitDiagnostic(options, { phase: "encoding", scope: "composition/continuous", status: "info",
    message: "连续编码整条时间线，不生成合成分片缓存",
    details: { totalFrames: project.totalFrames, profile, persistentMedia: false } });
  const result = await executeFfmpegPlan(project, prepared, output, temporaryDirectory, options, units, profile,
    { beforeCommit: () => digester.assertUnchanged() });
  emitDiagnostic(options, { phase: "encoding", scope: "composition/summary", status: "complete",
    message: "连续编码完成，节点和模块缓存继续复用",
    details: { mode: "continuous", totalFrames: project.totalFrames, renderedFrames: project.totalFrames,
      reusedFrames: 0, audioReused: false, persistentMedia: false } });
  return { output: result, videoKey: index.videoKey, audioKey: index.audioKey };
}
