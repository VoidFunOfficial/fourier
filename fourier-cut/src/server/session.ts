import { readFile, writeFile, rename, rm } from "node:fs/promises";
import type { ProjectDefinitionSnapshotV1 } from "@fourier-video/core/artifact";
import {
  resolveProjectDefinition,
  type ResolvedProject,
} from "@fourier-video/render-engine";
import { loadProjectModule } from "../../../fourier-render-engine/src/project-module-loader.ts";
import { changes, editDeclaration, timelineItems } from "../model/timeline.ts";
import type { EditCommand, EditPreview, ProjectView } from "../model/types.ts";
import type { AuthorPatch } from "../author/patches.ts";
import {
  readSavedPatches,
  saveProjectEdits,
  sourceRevision,
} from "./persistence.ts";

interface State {
  definition: ProjectDefinitionSnapshotV1;
  project: ResolvedProject;
  patches: readonly AuthorPatch[];
}
function moduleEntries(project: ResolvedProject): string[] {
  return [
    ...new Set([
      ...project.nodes.flatMap((node) =>
        node.kind === "audio"
          ? []
          : [
              ...(node.kind === "react" ? [node.componentPath] : []),
              ...node.modifiers.flatMap((modifier) =>
                modifier.kind === "transform" ? [] : [modifier.componentPath],
              ),
            ],
      ),
      ...[...project.sceneNodes, ...project.templateNodes].flatMap((node) => [
        ...(node.project.sourcePath ? [node.project.sourcePath] : []),
        ...moduleEntries(node.project),
      ]),
    ]),
  ];
}
export class CutSession {
  revision = 1;
  private history: State[];
  private cursor = 0;
  private savedSignature = "[]";
  private pending: { preview: EditPreview; state: State } | undefined;
  private source: string;
  private fingerprint: string;
  private constructor(
    readonly path: string,
    state: State,
    source: string,
    fingerprint: string,
    private readonly savedPatches: readonly AuthorPatch[],
    private readonly validateAssets: boolean,
    private readonly dependencies: readonly string[],
    private readonly bindings: Readonly<Record<string, unknown>>,
  ) {
    this.history = [state];
    this.source = source;
    this.fingerprint = fingerprint;
  }
  static async open(
    path: string,
    validateAssets = true,
    bindings: Readonly<Record<string, unknown>> = {},
  ): Promise<CutSession> {
    const revision = await sourceRevision(path);
    const module = await loadProjectModule(path, { bindings });
    const project = await resolveProjectDefinition(
      module.definition,
      path,
      { validateAssets },
      module.bundleHash,
    );
    const source = await readFile(path, "utf8");
    if ((await sourceRevision(path)) !== revision)
      throw new Error("打开期间工程源码发生变化，请重试");
    const dependencies = moduleEntries(project);
    const fingerprint = await sourceRevision(path, dependencies);
    return new CutSession(
      path,
      { definition: module.definition, project, patches: [] },
      source,
      fingerprint,
      await readSavedPatches(path),
      validateAssets,
      dependencies,
      bindings,
    );
  }
  get state(): State {
    return this.history[this.cursor]!;
  }
  get view(): ProjectView {
    return {
      revision: this.revision,
      name: this.state.project.metadata.id,
      path: this.path,
      canvas: this.state.project.canvas,
      totalFrames: this.state.project.totalFrames,
      items: timelineItems(this.state.definition, this.state.project),
      dirty: JSON.stringify(this.state.patches) !== this.savedSignature,
      canUndo: this.cursor > 0,
      canRedo: this.cursor < this.history.length - 1,
    };
  }
  assertRevision(revision: number): void {
    if (revision !== this.revision)
      throw new Error("工程版本已变化，请刷新后重试");
  }
  async preview(command: EditCommand, revision: number): Promise<EditPreview> {
    this.assertRevision(revision);
    // Invalidate even if this candidate fails. An earlier approval cannot be reused.
    this.pending = undefined;
    const commands =
      command.type === "batch" && command.sequential
        ? command.commands
        : [command];
    if (!commands.length || commands.length > 500)
      throw new Error("批量编辑数量无效");
    let edited = {
        definition: this.state.definition,
        patches: [] as AuthorPatch[],
      },
      project = this.state.project;
    for (const next of commands) {
      const change = editDeclaration(edited.definition, project, next);
      edited = {
        definition: change.definition,
        patches: [...edited.patches, ...change.patches],
      };
      project = await resolveProjectDefinition(edited.definition, this.path, {
        validateAssets: this.validateAssets,
      });
    }
    this.assertRevision(revision);
    const preview: EditPreview = {
      token: crypto.randomUUID(),
      revision,
      totalFrames: project.totalFrames,
      impacts: changes(
        timelineItems(this.state.definition, this.state.project),
        timelineItems(edited.definition, project),
      ),
    };
    this.pending = {
      preview,
      state: {
        definition: edited.definition,
        project,
        patches: [...this.state.patches, ...edited.patches],
      },
    };
    return preview;
  }
  commit(token: string, revision: number): ProjectView {
    this.assertRevision(revision);
    if (!this.pending || this.pending.preview.token !== token)
      throw new Error("请先选择时间线模式并预览本次修改");
    this.history.splice(this.cursor + 1);
    this.history.push(this.pending.state);
    this.cursor++;
    this.pending = undefined;
    this.revision++;
    return this.view;
  }
  undo(revision: number): ProjectView {
    this.assertRevision(revision);
    if (this.cursor > 0) {
      this.cursor--;
      this.revision++;
    }
    this.pending = undefined;
    return this.view;
  }
  redo(revision: number): ProjectView {
    this.assertRevision(revision);
    if (this.cursor + 1 < this.history.length) {
      this.cursor++;
      this.revision++;
    }
    this.pending = undefined;
    return this.view;
  }
  async save(revision: number): Promise<ProjectView> {
    this.assertRevision(revision);
    const checkDependencies = async () => {
      if (
        (await sourceRevision(this.path, this.dependencies)) !==
        this.fingerprint
      )
        throw new Error("工程源码或导入依赖已被外部修改，请重新打开后再保存");
    };
    await checkDependencies();
    this.assertRevision(revision);
    const oldSource = this.source;
    const next = await saveProjectEdits(
      this.path,
      oldSource,
      [...this.savedPatches, ...this.state.patches],
      checkDependencies,
    );
    try {
      const roundtrip = await loadProjectModule(this.path, {
        bindings: this.bindings,
      });
      if (
        JSON.stringify(roundtrip.definition) !==
        JSON.stringify(this.state.definition)
      )
        throw new Error("保存往返验证不一致，已恢复原入口文件");
      this.source = next;
      this.fingerprint = await sourceRevision(this.path, this.dependencies);
      this.savedSignature = JSON.stringify(this.state.patches);
      this.pending = undefined;
      this.revision++;
      return this.view;
    } catch (error) {
      if ((await readFile(this.path, "utf8")) === next) {
        const restore = `${this.path}.cut-${crypto.randomUUID()}.tmp`;
        try {
          await writeFile(restore, oldSource);
          await rename(restore, this.path);
        } finally {
          await rm(restore, { force: true });
        }
      }
      throw error;
    }
  }
}
