import type { ExportOptions } from "./export.tsx";
import { OperationDialog, type OperationIntent } from "./operation-dialog.tsx";
import { EditorHeader } from "../upstream/opencut/editor-header.tsx";
import { TooltipProvider } from "../upstream/opencut/tooltip.tsx";
import { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  FolderOpen,
  Undo2,
  Redo2,
  Save,
  Download,
  ChevronDown,
  Loader2,
  X,
  ArrowUpRight,
  Folder,
  FileVideo,
  Plus,
} from "lucide-react";
import type { EditCommand, ProjectView } from "../model/types.ts";
import { EditorLayout } from "../upstream/opencut/editor-layout.tsx";
import { api, previewEdit, videoUrl, type Asset } from "./api.ts";
import { Dialog, IconButton } from "./common.tsx";
import { Timeline, type TimelineIntent } from "./timeline.tsx";
import { EditDialog } from "./edit-dialog.tsx";
import { Inspector } from "./inspector.tsx";
import { Preview } from "./preview.tsx";
import { Assets } from "./assets.tsx";
import "./app.css";

interface RenderJob {
  id: string;
  revision: number;
  status: string;
  progress: number;
  message: string;
  format?: string;
}
function App() {
  const [view, setView] = useState<ProjectView | null>(null);
  const [assets, setAssets] = useState<Asset[]>([]);
  const [selected, setSelected] = useState<string>();
  const [frame, setFrame] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [recordingWarnings, setRecordingWarnings] = useState<string[]>([]);
  const [opening, setOpening] = useState(false);
  const [projects, setProjects] = useState<string[]>([]);
  const [root, setRoot] = useState("");
  const [path, setPath] = useState("");
  const [moduleBindings, setModuleBindings] =
    useState<Record<string, unknown>>();
  const [discard, setDiscard] = useState(false);
  const [intent, setIntent] = useState<TimelineIntent>();
  const [operation, setOperation] = useState<OperationIntent>();
  const [job, setJob] = useState<RenderJob>();
  const [proxy, setProxy] = useState<{
    id: string;
    revision: number;
    path: string;
  }>();
  const [exporting, setExporting] = useState(false);
  const refreshAssets = useCallback(() => {
    void api<Asset[]>("assets")
      .then(setAssets)
      .catch((cause: Error) => setError(cause.message));
  }, []);
  const update = useCallback((next: ProjectView) => {
    setView(next);
    setFrame((current) => Math.min(current, next.totalFrames - 1));
    setSelected((key) =>
      next.items.some((entry) => entry.key === key) ? key : undefined,
    );
    setIntent(undefined);
    setOperation(undefined);
    setNotice("");
  }, []);
  useEffect(() => {
    void api<ProjectView | null>("state")
      .then((value) => {
        setView(value);
        if (value) refreshAssets();
      })
      .catch((cause: Error) => setError(cause.message));
  }, [refreshAssets]);
  useEffect(() => {
    const onUnload = (event: BeforeUnloadEvent) => {
      if (view?.dirty) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [view?.dirty]);
  const seek = useCallback(
    (next: number) =>
      setFrame(Math.max(0, Math.min((view?.totalFrames ?? 1) - 1, next))),
    [view?.totalFrames],
  );
  const action = useCallback(
    async (name: string) => {
      if (!view || busy) return;
      setBusy(true);
      setError("");
      try {
        update(await api<ProjectView>(name, { revision: view.revision }));
        if (name === "save") setNotice("已保存到 Fourier 工程");
      } catch (cause) {
        setError((cause as Error).message);
      } finally {
        setBusy(false);
      }
    },
    [view, busy, update],
  );
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (
        (event.target as HTMLElement).closest("input, textarea, select, dialog")
      )
        return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void action("save");
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
        event.preventDefault();
        void action(event.shiftKey ? "redo" : "undo");
      }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [view, selected, action, busy]);
  const openPicker = () => {
    setOpening(true);
    setDiscard(false);
    setPath("");
    setModuleBindings(undefined);
    void api<{ root: string; projects: string[] }>("projects")
      .then((data) => {
        setProjects(data.projects);
        setRoot(data.root);
      })
      .catch((cause: Error) => setError(cause.message));
  };
  const open = async (nextPath: string) => {
    if (view?.dirty && !discard) {
      setPath(nextPath);
      return;
    }
    setBusy(true);
    setError("");
    try {
      update(
        await api<ProjectView>("open", {
          path: nextPath,
          discard,
          ...(nextPath === path && moduleBindings
            ? { bindings: moduleBindings }
            : {}),
        }),
      );
      setOpening(false);
      setSelected(undefined);
      setFrame(0);
      setProxy(undefined);
      setJob(undefined);
      refreshAssets();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const openModule = (module: string, bindings?: Record<string, unknown>) => {
    setModuleBindings(bindings);
    setOpening(true);
    setPath(
      `${view!.path.slice(0, view!.path.lastIndexOf("/"))}/${module}/main.tsx`,
    );
    setDiscard(false);
  };
  const apply = async (command: EditCommand) => {
    if (!view) return;
    setBusy(true);
    setError("");
    try {
      const preview = await previewEdit(view, command);
      update(
        await api<ProjectView>("commit", {
          revision: preview.revision,
          token: preview.token,
        }),
      );
    } catch (cause) {
      setError((cause as Error).message);
      throw cause;
    } finally {
      setBusy(false);
    }
  };
  const render = async (download = false, options?: ExportOptions) => {
    if (!view || job?.status === "running") return;
    setExporting(download);
    setError("");
    try {
      const result = await api<{ id: string; warnings?: string[] }>("render", {
        revision: view.revision,
        ...(options ? { options } : {}),
      });
      setRecordingWarnings(result.warnings ?? []);
      setJob({
        id: result.id,
        revision: view.revision,
        status: "running",
        progress: 0,
        message: "正在准备 Fourier 渲染",
      });
    } catch (cause) {
      setError((cause as Error).message);
    }
  };
  useEffect(() => {
    if (!job || job.status !== "running") return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await api<RenderJob>(`job?id=${job.id}`);
        if (stopped) return;
        setJob(next);
        if (next.status === "complete") {
          if (view && next.revision === view.revision)
            setProxy({ id: next.id, revision: next.revision, path: view.path });
          if (exporting) {
            const anchor = document.createElement("a");
            anchor.href = videoUrl(next.id, true);
            anchor.download = `${view?.name ?? "fourier-cut"}.${next.format ?? "mp4"}`;
            anchor.click();
          }
        } else if (next.status === "error") setError(next.message);
        else if (next.status === "running")
          timer = setTimeout(() => void poll(), 750);
      } catch (cause) {
        if (!stopped) {
          setError((cause as Error).message);
          setJob(undefined);
        }
      }
    };
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [job?.id, job?.status, view?.revision, view?.path, exporting]);
  const activeProxy =
    proxy?.revision === view?.revision && proxy?.path === view?.path
      ? proxy?.id
      : undefined;
  const renderBusy = job?.status === "running";
  return (
    <main className="app-shell">
      <EditorHeader
        name={view?.name ?? ""}
        dirty={!!view?.dirty}
        busy={busy}
        canSave={!!view?.dirty}
        open={openPicker}
        save={() => void action("save")}
        render={(options) => void render(true, options)}
        rendering={renderBusy}
      />
      {recordingWarnings.length > 0 && <Dialog title="缺少字幕配音" close={() => setRecordingWarnings([])}>
        <div className="dialog-body space-y-3" role="alert">
          {recordingWarnings.map((warning, index) => <p key={index}>{warning}</p>)}
          <p>合成已继续；已有的音轨保持正常播放。</p>
          <button onClick={() => setRecordingWarnings([])}>知道了</button>
        </div>
      </Dialog>}
      {(error || notice) && (
        <div
          className={`message-banner ${error ? "error-banner" : ""}`}
          role={error ? "alert" : "status"}
        >
          <span>{error || notice}</span>
          <IconButton
            label="关闭提示"
            onClick={() => {
              setError("");
              setNotice("");
            }}
          >
            <X size={15} />
          </IconButton>
        </div>
      )}
      {renderBusy && (
        <div className="render-progress">
          <Loader2 size={14} className="spin" />
          <span>{job.message}</span>
          <progress value={job.progress} max={1} />
          <button onClick={() => void api("cancel-render", { id: job.id })}>
            取消渲染
          </button>
        </div>
      )}
      <div className="workspace">
        {view ? (
          <EditorLayout
            assets={
              <Assets
                assets={assets}
                view={view}
                selected={selected}
                select={setSelected}
                intent={setIntent}
                refresh={refreshAssets}
                operate={setOperation}
                error={setError}
              />
            }
            preview={
              <Preview
                view={view}
                frame={frame}
                seek={seek}
                render={() => void render()}
                proxy={activeProxy}
                working={renderBusy}
                selected={view.items.find((item) => item.key === selected)}
                apply={apply}
              />
            }
            properties={
              <Inspector
                item={view.items.find((item) => item.key === selected)}
                view={view}
                apply={apply}
                intent={setIntent}
                busy={busy}
                openModule={openModule}
                frame={frame}
                seek={seek}
              />
            }
            timeline={
              <Timeline
                view={view}
                frame={frame}
                seek={seek}
                selected={selected}
                select={setSelected}
                intent={setIntent}
                busy={busy}
                undo={() => void action("undo")}
                redo={() => void action("redo")}
                operate={setOperation}
                error={setError}
              />
            }
          />
        ) : (
          <div className="flex size-full items-center justify-center">
            <button className="button primary" onClick={openPicker}>
              <FolderOpen size={16} />
              打开 Fourier 工程
            </button>
          </div>
        )}
      </div>
      {view && operation && (
        <OperationDialog
          key={view.revision}
          intent={operation}
          view={view}
          close={() => setOperation(undefined)}
          committed={update}
        />
      )}
      {view && intent && (
        <EditDialog
          key={`${intent.type}-${view.revision}-${"item" in intent ? intent.item.key : "add"}`}
          intent={intent}
          view={view}
          assets={assets}
          frame={frame}
          close={() => setIntent(undefined)}
          committed={update}
        />
      )}
      {opening && (
        <Dialog
          title="打开 Fourier 工程"
          close={() => {
            if (!busy) setOpening(false);
          }}
          wide
        >
          <div className="dialog-body">
            <p className="muted">选择服务器上的工程文件夹或 main.tsx</p>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void open(path);
              }}
            >
              <div className="open-path">
                <input
                  autoFocus
                  aria-label="工程路径"
                  placeholder={root ? `${root}/项目/main.tsx` : "工程路径"}
                  value={path}
                  onChange={(event) => {
                    setPath(event.target.value);
                    setModuleBindings(undefined);
                  }}
                />
                <button
                  className="button primary"
                  disabled={!path || busy || (!!view?.dirty && !discard)}
                  type="submit"
                >
                  {busy ? "打开中…" : "打开"}
                </button>
              </div>
            </form>
            {view?.dirty && (
              <label className="discard-choice">
                <input
                  type="checkbox"
                  checked={discard}
                  onChange={(event) => setDiscard(event.target.checked)}
                />
                放弃当前工程未保存的修改
              </label>
            )}
            {error && (
              <div className="inline-error" role="alert">
                {error}
              </div>
            )}
            <div className="project-list">
              {projects.map((project) => (
                <button
                  key={project}
                  disabled={busy || (!!view?.dirty && !discard)}
                  onClick={() => void open(project)}
                >
                  <span className="project-list-icon">
                    <FileVideo size={19} />
                  </span>
                  <span>
                    <strong>{project.split("/").at(-2)}</strong>
                    <small>
                      {project.startsWith(root)
                        ? project.slice(root.length + 1)
                        : project}
                    </small>
                  </span>
                  <ArrowUpRight size={16} />
                </button>
              ))}
            </div>
          </div>
        </Dialog>
      )}
    </main>
  );
}
createRoot(document.getElementById("root")!).render(
  <TooltipProvider>
    <App />
  </TooltipProvider>,
);
