import { withRenderConcurrency } from "./render-concurrency.ts";
import { runRenderPool } from "@fourier-video/core/timeline";
import { missingRecordingWarnings } from "./subtitle-recording.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { executeCompositionRender } from "./composition-renderer.ts";
import { resolveFfmpegEncoding, resolveFfmpegThreads, resolveVideoEncoder } from "./ffmpeg-encoding.ts";
import { fail } from "./errors.ts";
import {
  assertFfmpegTools,
  validateProjectMedia,
} from "./media-probe.ts";
import { loadProject } from "./project-compiler.ts";
import { prepareRenderModuleUnits } from "./render-module-renderer.ts";
import { emitDiagnostic, traceOperation } from "./render-diagnostics.ts";
import type {
  RenderOptions,
  RenderResult,
  ResolvedProject,
  TtsOptions,
} from "./types.ts";
import { prepareGeneratedVisuals } from "./visual-renderer.ts";
import {
  effectiveDomPageCount,
  VisualTimelineRuntime,
} from "./visual-timeline-runtime.ts";
import { writeRenderManifest } from "./render-manifest.ts";
import { resolveFastRender, resolveFastRenderSpeed, resolveFastRenderParallel } from "./render-profile.ts";

function validateRenderOptions(options: RenderOptions): void {
  if (
    options.crf !== undefined &&
    (!Number.isFinite(options.crf) || options.crf < 0 || options.crf > 51)
  ) {
    fail("INVALID_RENDER_OPTION", "crf 必须在 0—51 之间");
  }
  if (
    options.frameConcurrency !== undefined &&
    (!Number.isInteger(options.frameConcurrency) ||
      options.frameConcurrency <= 0)
  ) {
    fail("INVALID_RENDER_OPTION", "frameConcurrency 必须是正整数");
  }
  if (
    options.domPages !== undefined &&
    (!Number.isInteger(options.domPages) || options.domPages <= 0)
  ) {
    fail("INVALID_RENDER_OPTION", "domPages 必须是正整数");
  }
  if (options.signal?.aborted) fail("RENDER_CANCELLED", "渲染已取消");
}

export async function validateProject(
  projectPath: string,
  options: {
    ffmpegPath?: string;
    ffprobePath?: string;
    validateMedia?: boolean;
    tts?: TtsOptions;
    signal?: AbortSignal;
  } = {},
): Promise<ResolvedProject> {
  const project = await loadProject(projectPath, {
    ...(options.tts === undefined ? {} : { tts: options.tts }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (options.validateMedia ?? true) {
    await assertFfmpegTools(options.ffmpegPath, options.ffprobePath);
    await validateProjectMedia(project, options.ffprobePath);
  }
  return project;
}

export async function renderProject(projectPath: string, options: RenderOptions, resolvedProject?: ResolvedProject): Promise<RenderResult> {
  return withRenderConcurrency(resolveFastRenderParallel(options.fastRenderParallel),
    () => renderProjectInternal(projectPath, options, resolvedProject), options);
}

async function renderProjectInternal(
  projectPath: string,
  options: RenderOptions,
  resolvedProject?: ResolvedProject,
): Promise<RenderResult> {
  const fastRender = resolveFastRender(options.fastRender);
  const fastRenderSpeed = resolveFastRenderSpeed(options.fastRenderSpeed, fastRender ? process.env.FAST_RENDER_SPEED : "");
  const fastRenderParallel = resolveFastRenderParallel(options.fastRenderParallel);
  const videoEncoder = resolveVideoEncoder(options.videoEncoder);
  resolveFfmpegThreads(options.ffmpegThreads);
  options = { ...options, fastRender, fastRenderSpeed, fastRenderParallel, videoEncoder };
  validateRenderOptions(options);
  const startedAt = performance.now();
  options.onProgress?.({
    phase: "validating",
    progress: 0,
    totalFrames: 0,
    message: "正在编译并校验工程，并生成字幕音频",
  });
  const project = await traceOperation(
    options,
    {
      phase: "validating",
      scope: "project/load",
      message: "编译 Project JSX、求解时间线并准备 TTS",
      details: { projectPath },
    },
    async () => resolvedProject ?? loadProject(projectPath, {
      ...(options.recordingPackage === undefined ? {} : { recordingPackage: options.recordingPackage }),
      ...(options.tts === undefined ? {} : { tts: options.tts }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    }),
  );
  resolveFfmpegEncoding(options, project.canvas.width, project.canvas.height);
  for (const message of missingRecordingWarnings(project)) {
    if (options.onDiagnostic) emitDiagnostic(options, {
      phase: "validating", scope: "subtitle/recording", status: "info", message,
      details: { code: "SUBTITLE_RECORDING_MISSING", severity: "warning" },
    });
    else console.warn(message);
  }
  await traceOperation(
    options,
    {
      phase: "validating",
      scope: "tools/ffmpeg",
      message: "检查 FFmpeg 与 ffprobe",
      details: {
        ffmpeg: options.ffmpegPath ?? "ffmpeg",
        ffprobe: options.ffprobePath ?? "ffprobe",
      },
    },
    () => assertFfmpegTools(options.ffmpegPath, options.ffprobePath),
  );
  if (options.validateMedia ?? true) {
    await traceOperation(
      options,
      {
        phase: "validating",
        scope: "media/validate",
        message: "使用 ffprobe 校验媒体素材",
      },
      () => validateProjectMedia(project, options.ffprobePath),
    );
  }
  options.onProgress?.({
    phase: "validating",
    progress: 1,
    totalFrames: project.totalFrames,
    message: "工程校验通过",
  });
  const temporaryDirectory = await mkdtemp(
    join(tmpdir(), "ai-video-render-engine-"),
  );
  emitDiagnostic(options, {
    phase: "preparing",
    scope: "render/config",
    status: "info",
    message: "渲染配置已解析",
    details: {
      projectId: project.metadata.id,
      fastRender,
      fastRenderSpeed,
      fastRenderParallel,
      totalFrames: project.totalFrames,
      scenes: project.sceneNodes.length,
      templates: project.templateNodes.length,
      frameConcurrency: options.frameConcurrency ?? "auto",
      domPages: options.domPages ?? "auto",
      temporaryDirectory,
      keepTemporaryFiles: options.keepTemporaryFiles ?? false,
    },
  });
  const timelineRuntime = new VisualTimelineRuntime({
    maximumDomPages: effectiveDomPageCount(fastRenderParallel > 1
      ? Math.min(fastRenderParallel, options.domPages ?? fastRenderParallel) : options.domPages, process.platform, fastRenderParallel > 1),
    fastRender,
    fastRenderSpeed,
    fastRenderParallel,
  });
  try {
    const prepareOptions = {
      fastRender,
      fastRenderSpeed,
      fastRenderParallel,
      ...(options.ffmpegThreads === undefined ? {} : { ffmpegThreads: options.ffmpegThreads }),
      temporaryDirectory,
      timelineRuntime,
      ...(options.ffmpegPath === undefined
        ? {}
        : { ffmpegPath: options.ffmpegPath }),
      ...(options.frameConcurrency === undefined
        ? {}
        : { frameConcurrency: options.frameConcurrency }),
      ...(options.domPages === undefined ? {} : { domPages: options.domPages }),
      ...(options.onProgress === undefined
        ? {}
        : { onProgress: options.onProgress }),
      ...(options.onDiagnostic === undefined
        ? {}
        : { onDiagnostic: options.onDiagnostic }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    };
    let renderModuleUnits: Awaited<ReturnType<typeof prepareRenderModuleUnits>> = new Map();
    let prepared: Awaited<ReturnType<typeof prepareGeneratedVisuals>> = new Map();
    await runRenderPool(2, fastRenderParallel, async (task, _worker, signal) => {
      const localOptions = { ...prepareOptions, signal };
      if (task === 0) renderModuleUnits = await traceOperation(options, {
        phase: "preparing", scope: "modules/all", message: "准备 Scene 与 Template 渲染单元",
      }, () => prepareRenderModuleUnits(project, localOptions));
      else prepared = await traceOperation(options, {
        phase: "preparing", scope: "visuals/root", message: "准备主工程生成式视觉节点",
      }, () => prepareGeneratedVisuals(project, localOptions));
    }, options.signal);
    if (options.signal?.aborted) fail("RENDER_CANCELLED", "渲染已取消");
    const { output } = await executeCompositionRender(
      project,
      prepared,
      resolve(options.output),
      temporaryDirectory,
      options,
      renderModuleUnits,
    );
    const artifacts = [...prepared.values()].flatMap(
      (visual) => visual.timelineArtifacts ?? [],
    );
    const { manifestPath } = await writeRenderManifest({
      fastRender,
      fastRenderSpeed,
      fastRenderParallel,
      output,
      projectId: project.metadata.id,
      totalFrames: project.totalFrames,
      fps: project.canvas.fps,
      executionRevision: project.executionRevision,
      sourceFingerprint: project.sourceFingerprint ?? fail(
        "SECURE_EXECUTION_PROTOCOL_INVALID",
        "渲染工程缺少安全执行 source fingerprint",
      ),
      artifacts,
    });
    const result: RenderResult = {
      output,
      manifestPath,
      projectId: project.metadata.id,
      totalFrames: project.totalFrames,
      durationSeconds: project.totalFrames / project.canvas.fps,
      elapsedMs: Math.round(performance.now() - startedAt),
    };
    options.onProgress?.({
      phase: "completed",
      progress: 1,
      frame: project.totalFrames,
      totalFrames: project.totalFrames,
      message: "渲染完成",
    });
    return result;
  } finally {
    await traceOperation(
      options,
      {
        phase: "cleanup",
        scope: "visuals/runtime",
        message: "关闭整次渲染共享的 DOM Timeline 运行时与 keepAlive page",
      },
      () => timelineRuntime.close(),
    ).catch(() => {});
    if (!options.keepTemporaryFiles) {
      await traceOperation(
        options,
        {
          phase: "cleanup",
          scope: "temporary-files",
          message: "清理渲染临时目录",
          details: { temporaryDirectory },
        },
        () => rm(temporaryDirectory, { recursive: true, force: true }),
      ).catch(() => {});
    } else {
      emitDiagnostic(options, {
        phase: "cleanup",
        scope: "temporary-files",
        status: "info",
        message: "已按 --keep-temp 保留渲染临时目录",
        details: { temporaryDirectory },
      });
    }
  }
}
