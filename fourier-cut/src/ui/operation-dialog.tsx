import { useState } from "react";
import type { EditCommand, EditPreview, ProjectView } from "../model/types.ts";
import { Dialog } from "./common.tsx";
import { api, previewEdit } from "./api.ts";
export interface OperationIntent {
  type: "operation";
  title: string;
  modes: { value: string; label: string }[];
  referenceModes?: string[];
  references?: { id: string; label: string }[];
  build: (mode: string, reference: string) => EditCommand;
}
export function OperationDialog({
  intent,
  view,
  close,
  committed,
}: {
  intent: OperationIntent;
  view: ProjectView;
  close: () => void;
  committed: (v: ProjectView) => void;
}) {
  const [mode, setMode] = useState(""),
    [reference, setReference] = useState("");
  const [preview, setPreview] = useState<EditPreview>(),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const needsReference = (intent.referenceModes ?? ["after", "with"]).includes(
    mode,
  );
  const run = async (commit = false) => {
    setBusy(true);
    setError("");
    try {
      if (commit && preview)
        committed(
          await api<ProjectView>("commit", {
            revision: preview.revision,
            token: preview.token,
          }),
        );
      else setPreview(await previewEdit(view, intent.build(mode, reference)));
    } catch (e) {
      setError((e as Error).message);
      setPreview(undefined);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog title={intent.title} close={() => !busy && close()} wide>
      <div className="dialog-body space-y-4">
        <div className="mode-options">
          {intent.modes.map((option) => (
            <label
              className={`mode-option ${mode === option.value ? "selected" : ""}`}
              key={option.value}
            >
              <input
                type="radio"
                name="timeline-mode"
                value={option.value}
                checked={mode === option.value}
                onChange={() => {
                  setMode(option.value);
                  setPreview(undefined);
                }}
              />
              <span>{option.label}</span>
            </label>
          ))}
        </div>
        {needsReference && (
          <label>
            引用节点
            <select
              value={reference}
              aria-label="引用节点"
              onChange={(e) => {
                setReference(e.target.value);
                setPreview(undefined);
              }}
            >
              <option value="">选择节点</option>
              {intent.references?.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.label}
                </option>
              ))}
            </select>
          </label>
        )}
        {preview && (
          <div className="impact-list">
            {preview.impacts.map((impact, i) => (
              <div key={`${impact.id}-${i}`}>
                <code>{impact.id}</code>
                <span>
                  {impact.before
                    ? `${impact.before.start}–${impact.before.end}f`
                    : "新增"}{" "}
                  →{" "}
                  {impact.after
                    ? `${impact.after.start}–${impact.after.end}f`
                    : "删除"}
                </span>
              </div>
            ))}
          </div>
        )}
        {error && (
          <p role="alert" className="inline-error">
            {error}
          </p>
        )}
      </div>
      <footer className="dialog-actions">
        <button className="button" onClick={close} disabled={busy}>
          取消
        </button>
        <button
          className="button primary"
          disabled={busy || !mode || (needsReference && !reference)}
          onClick={() => void run(!!preview)}
        >
          {busy ? "处理中…" : preview ? "确认修改" : "预览影响"}
        </button>
      </footer>
    </Dialog>
  );
}
