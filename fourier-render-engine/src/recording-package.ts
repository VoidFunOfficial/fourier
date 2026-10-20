import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import type { ResolvedProject } from "./types.ts";
import { loadProject } from "./project-compiler.ts";
import { MAX_PACKAGE_BYTES, type RecordingSegment, type SubtitleRecordPackage } from "./subtitle-record-protocol.ts";

import { decodeRecordingPackage, encodeRecordingPackage } from "./recording-archive.ts";

export async function readRecordingPackage(path: string): Promise<SubtitleRecordPackage> {
  if ((await stat(path)).size > MAX_PACKAGE_BYTES) throw new Error("录音包超过 256 MiB");
  return decodeRecordingPackage(await readFile(path));
}
export async function materializeRecording(segment: RecordingSegment, projectDir: string): Promise<string> {
  const bytes = Buffer.from(segment.audio!.base64, "base64");
  const hash = createHash("sha256").update(bytes).digest("hex");
  const directory = resolve(projectDir, ".render-cache", "recording-packages");
  await mkdir(directory, { recursive: true });
  const path = resolve(directory, `${hash}.audio`);
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  try { await writeFile(temporary, bytes); await rename(temporary, path); }
  finally { await rm(temporary, { force: true }); }
  return path;
}
export async function exportRecordingPackage(projectPath: string, output: string): Promise<SubtitleRecordPackage> {
  const segments: RecordingSegment[] = [];
  const project = await loadProject(projectPath, { validateAssets: false, recordingCatalog: segments });
  const order = new Map<string, number>();
  const visit = (current: ResolvedProject, path: string[]): void => {
    const nodes = [...current.nodes, ...current.sceneNodes, ...current.templateNodes]
      .filter(node => node.enabled).sort((a, b) => a.startFrame - b.startFrame);
    for (const node of nodes) {
      if (node.kind === "scene" || node.kind === "template") visit(node.project, [...path, node.id]);
      else if (node.kind === "subtitle") order.set(JSON.stringify([...path, node.id]), order.size);
    }
  };
  visit(project, []);
  const result: SubtitleRecordPackage = {
    format: "fourier-subtitle-record", version: 1,
    project: { id: project.metadata.id, entry: relative(dirname(resolve(output)), resolve(projectPath)).replaceAll("\\", "/") },
    segments: segments.sort((a, b) => (order.get(a.key) ?? 0) - (order.get(b.key) ?? 0)),
  };
  const archive = encodeRecordingPackage(result);
  await mkdir(dirname(resolve(output)), { recursive: true });
  await writeFile(output, archive, { flag: "wx" });
  return result;
}
