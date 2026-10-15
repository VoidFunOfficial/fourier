import { existsSync } from "node:fs";
import { extname, resolve } from "node:path";

export const demoNames = ["idle", "actions", "props", "showcase", "expressions", "hair", "cat"] as const;
export type DemoName = typeof demoNames[number];
export type DemoCommand = "preview" | "verify" | "render-video";
export interface DemoConfig {
  readonly entry: string;
  readonly width: number;
  readonly height: number;
  readonly durationSeconds: number;
  readonly frames: readonly number[];
}
const config = (entry: string, width: number, height: number, durationSeconds: number, frames: readonly number[]): DemoConfig =>
  Object.freeze({ entry, width, height, durationSeconds, frames: Object.freeze([...new Set(frames)].sort((a, b) => a - b)) });

/** Shared production sizes and samples; preview still reads each artifact's designPreview(). */
export const demos: Readonly<Record<DemoName, DemoConfig>> = Object.freeze({
  idle: config("VoidAvatar.tsx", 960, 540, 12, [0, 44, 65, 88, 96, 113, 137, 144, 281, 350, 439, 546, 590, 615, 719]),
  actions: config("VoidAvatarActions.tsx", 1920, 1080, 28, [0, 90, 306, 510, 720, 918, 1152, 1341, 1566, 1679]),
  props: config("VoidAvatarProps.tsx", 1920, 1080, 30, [0, 14, 179, 180, 181, ...Array.from({ length: 10 }, (_, i) => i * 180 + 90), 1799]),
  showcase: config("VoidAvatarShowcase.tsx", 1920, 1080, 84, [0, 660, 756, 936, 1116, 1296, 1476, 1656, 1836, 1950, 2070, 2190, 2310, 2400, 2520, 2628, 2655, 2676, 2706, 2796, 2880, 3000, 3120, 3240, 3396, 3576, 3756, 3936, 4200, 4500, 4740, 4926, 5039]),
  expressions: config("VoidAvatarExpressions.tsx", 1920, 1320, 12, [0, 88, 96, 175, 350, 540, 719]),
  hair: config("VoidAvatarHair.tsx", 1920, 800, 4, [0, 60, 120, 180, 239]),
  cat: config("VoidAvatarCat.tsx", 960, 540, 12, [0, 88, 97, 128, 194, 241, 274, 328, 389, 403, 486, 569, 615, 719]),
});
export const sdkRoot = resolve(import.meta.dir, "../../fourier-sdk");
export const verificationRoot = resolve(import.meta.dir, "../verification");
export const demoFps = 60;
export const demoPrefix = (demo: DemoName): string => `voidavatar-${demo}`;
export const demoEntry = (demo: DemoName): string => resolve(sdkRoot, "example", demos[demo].entry);
export const defaultVideoOutput = (demo: DemoName): string => resolve(verificationRoot, `${demoPrefix(demo)}.mp4`);
export function productionOptions(demo: DemoName) {
  const value = demos[demo];
  return {
    entryPath: demoEntry(demo), sourceRoot: sdkRoot, resourceRoots: [sdkRoot], mode: "production" as const, props: {},
    composition: { width: value.width, height: value.height, fps: demoFps, durationInFrames: value.durationSeconds * demoFps },
  };
}

export interface DemoCliOptions {
  readonly demo: DemoName;
  readonly help: boolean;
  readonly video: boolean;
  readonly overwrite: boolean;
  readonly output?: string;
}
/** Parse before loading the SDK: --help and invalid input never start a browser. */
export function parseDemoArgs(command: DemoCommand, args: readonly string[]): DemoCliOptions {
  let demo: DemoName = "idle", help = false, video = false, overwrite = false, output: string | undefined;
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const token = args[index]!;
    const equals = token.indexOf("=");
    const option = equals >= 0 ? token.slice(0, equals) : token;
    if (!["--demo", "--help", "--video", "--output", "--overwrite"].includes(option)) throw new Error(`未知参数 ${token}；运行 --help 查看用法。`);
    if (seen.has(option)) throw new Error(`参数 ${option} 不能重复或同时指定多个值。`);
    seen.add(option);
    if (option === "--video" && command !== "verify") throw new Error("--video 仅适用于 verify.ts。");
    if ((option === "--output" || option === "--overwrite") && command === "preview") throw new Error(`${option} 不适用于 preview.ts。`);
    if (option === "--help" || option === "--video" || option === "--overwrite") {
      if (equals >= 0) throw new Error(`${option} 是开关，不能附带值。`);
      if (option === "--help") help = true;
      else if (option === "--video") video = true;
      else overwrite = true;
      continue;
    }
    const value = equals >= 0 ? token.slice(equals + 1) : args[++index];
    if (value === undefined || value.trim() === "" || value.startsWith("--")) throw new Error(`${option} 需要一个非空值。`);
    if (option === "--demo") {
      if (!(demoNames as readonly string[]).includes(value)) throw new Error(`未知示例 ${value}；可选：${demoNames.join("、")}。`);
      demo = value as DemoName;
    } else {
      if (extname(value).toLowerCase() !== ".mp4") throw new Error("--output 必须是 .mp4 文件路径。");
      output = resolve(value);
    }
  }
  if (command === "verify" && !video && (output !== undefined || overwrite)) throw new Error("verify.ts 的 --output / --overwrite 必须配合 --video。");
  return Object.freeze({ demo, help, video, overwrite, ...(output === undefined ? {} : { output }) });
}
export function assertVideoOutputAvailable(output: string, overwrite: boolean): void {
  if (!overwrite && existsSync(output)) throw new Error(`视频已存在：${output}；换一个 --output 路径，或显式传入 --overwrite。`);
}
export function renderWorkerArgs(options: DemoCliOptions): readonly string[] {
  if (!options.video) throw new Error("只有 --video 才能创建视频导出子进程。");
  return [process.execPath, resolve(import.meta.dir, "render-video.ts"), `--demo=${options.demo}`,
    ...(options.output === undefined ? [] : [`--output=${options.output}`]), ...(options.overwrite ? ["--overwrite"] : [])];
}
export function demoHelp(command: DemoCommand): string {
  const common = `用法：bun fourier-avatar/scripts/${command}.ts [--demo=<名称>] [--help]\n\n示例：${demoNames.join(" | ")}（默认 idle）\n--demo 可写为 --demo=props 或 --demo props。未知参数和重复参数都会报错。`;
  if (command === "preview") return `${common}\n\n通过 SDK 预览服务器打开所选示例，使用示例的 designPreview。\nshowcase 的设计预览为前 30 秒；完整导出为 84 秒。\n--help 只打印帮助，不启动服务器或浏览器。`;
  const videoOptions = "--output=<路径.mp4>  指定视频路径；默认 verification/voidavatar-<名称>.mp4\n--overwrite          明确允许覆盖已有视频；默认拒绝覆盖";
  if (command === "verify") return `${common}\n\n按 production 尺寸和完整时长采样 PNG，再按反序比较结果。\n--video              截图验证后在新进程中导出完整视频\n${videoOptions}\n--output / --overwrite 必须与 --video 一起使用。\n结果写入 fourier-avatar/verification/。showcase 验证覆盖完整 84 秒。`;
  return `${common}\n\n通过 SDK/Core 导出 production 视频，统一 60 fps。\n${videoOptions}\n完整时长：idle 12秒、actions 28秒、props 30秒、showcase 84秒、expressions 12秒、hair 4秒、cat 12秒。`;
}
