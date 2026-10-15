import { useState } from "react";
import { ArrowRight, Link2, Clock3, GitBranch, Pin, Check } from "lucide-react";
import type { AuthorElementWireV1 } from "@fourier-video/core/artifact";
import type { EditCommand, EditPreview, ProjectView } from "../model/types.ts";
import type { TimelineIntent } from "./timeline.tsx";
import { api, previewEdit, type Asset } from "./api.ts";
import { Dialog } from "./common.tsx";

export function EditDialog({
  intent,
  view,
  assets,
  frame,
  close,
  committed,
}: {
  intent: TimelineIntent;
  view: ProjectView;
  assets: Asset[];
  frame: number;
  close: () => void;
  committed: (view: ProjectView) => void;
}) {
  // Deliberately no preselected or remembered mode. Every gesture requires a choice.
  const [mode, setMode] = useState("");
  const [reference, setReference] = useState("");
  const [position, setPosition] = useState(
    intent.type === "move"
      ? intent.startFrame
      : intent.type === "resize"
        ? intent.durationFrames
        : frame,
  );
  const [preview, setPreview] = useState<EditPreview>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [kind, setKind] = useState(
    intent.type === "add" ? kindForExtension(intent.assetExtension) : "text",
  );
  const [id, setId] = useState(`clip-${crypto.randomUUID().slice(0, 8)}`);
  const [source, setSource] = useState(
    intent.type === "add" ? (intent.assetPath ?? "") : "",
  );
  const [duration, setDuration] = useState("3s");
  const [content, setContent] = useState("Your next story.");
  const [font, setFont] = useState(
    assets.find((asset) =>
      [".ttf", ".otf", ".woff", ".woff2"].includes(asset.extension),
    )?.path ??
      String(view.items.find((entry) => entry.props.font)?.props.font ?? ""),
  );
  const [parent, setParent] = useState("timeline");
  const [before, setBefore] = useState("");
  const [propsText, setPropsText] = useState("{}");
  const item = "item" in intent ? intent.item : undefined;
  const inGroup = intent.type === "add" ? parent !== "timeline" : !!item?.group;
  const references = view.items.filter(
    (entry) =>
      entry.resolved &&
      (item?.host ? entry.host === item.host : !entry.host) &&
      entry.key !== item?.key &&
      !entry.key.startsWith(`${item?.key}/`),
  );
  const dependents = item
    ? view.items.filter(
        (entry) =>
          (entry.props.after === item.id || entry.props.with === item.id) &&
          (item.host ? entry.host === item.host : !entry.host),
      )
    : [];
  const labels = {
    move: "移动片段",
    resize: "调整时长",
    add: "添加片段",
    delete: "删除片段",
  };
  const modes =
    intent.type === "delete"
      ? [
          {
            value: "reconnect",
            title: "按逻辑重排",
            detail: "顺序组自动收拢；有引用的节点由你选择重连目标。",
            icon: GitBranch,
          },
          {
            value: "freeze",
            title: "固定剩余起点",
            detail: "剩余节点转为 at 或组内 offset，保留当前绝对起点。",
            icon: Pin,
          },
        ]
      : intent.type === "resize"
        ? [
            {
              value: "preserve",
              title: "保留逻辑关系",
              detail: "修改 duration，依赖结束时间的节点随之重算。",
              icon: Link2,
            },
            ...(!inGroup
              ? [
                  {
                    value: "at",
                    title: "固定当前起点 · at",
                    detail: "改为绝对起点，再修改 duration。下游引用继续生效。",
                    icon: Clock3,
                  },
                ]
              : []),
          ]
        : inGroup
          ? [
              {
                value: "group-offset",
                title: "组内偏移 · offset",
                detail: "服从当前 Group 的顺序或并行模式。",
                icon: GitBranch,
              },
            ]
          : [
              ...(intent.type === "move"
                ? [
                    {
                      value: "preserve",
                      title: "保留原关系",
                      detail: "只修改 offset，保留现有 at / after / with。",
                      icon: Link2,
                    },
                  ]
                : []),
              {
                value: "at",
                title: "绝对起点 · at",
                detail: "直接设置起始帧，不跟随其他节点。",
                icon: Clock3,
              },
              {
                value: "after",
                title: "引用结束点 · after",
                detail: "跟随指定节点的结束时间，并保留本次偏移。",
                icon: GitBranch,
              },
              {
                value: "with",
                title: "引用起点 · with",
                detail: "跟随指定节点的开始时间，并保留本次偏移。",
                icon: Link2,
              },
            ];
  const invalidate = () => {
    setPreview(undefined);
    setError("");
  };
  const command = (): EditCommand => {
    if (!mode) throw new Error("请手动选择时间线模式");
    if (intent.type === "move")
      return {
        type: "move",
        path: intent.item.path,
        startFrame: position,
        mode: mode as "at",
        ...(reference ? { reference } : {}),
      };
    if (intent.type === "resize")
      return {
        type: "resize",
        path: intent.item.path,
        durationFrames: position,
        mode: mode as "preserve",
      };
    if (intent.type === "delete")
      return {
        type: "delete",
        path: intent.item.path,
        mode: mode as "freeze",
        ...(reference ? { reference } : {}),
      };
    const visual = {
      x: view.canvas.width / 2,
      y: view.canvas.height / 2,
      width: view.canvas.width,
      height: view.canvas.height,
      layer:
        Math.max(
          0,
          ...view.items.map((entry) => Number(entry.props.layer) || 0),
        ) + 1,
    };
    let props: Record<string, unknown> = { id, duration };
    if (kind === "text")
      props = {
        ...props,
        ...visual,
        role: "title",
        content,
        font,
        fontSize: Math.round(view.canvas.width / 22),
        lineHeight: 1.2,
        color: "#FFFFFF",
        align: "center",
      };
    if (kind === "image")
      props = { ...props, ...visual, src: source, fit: "contain" };
    if (kind === "video")
      props = {
        ...props,
        ...visual,
        src: source,
        fit: "contain",
        audio: true,
        sourceIn: "0f",
      };
    if (kind === "audio")
      props = { ...props, src: source, sourceIn: "0f", volume: 1 };
    if (kind === "react")
      props = {
        ...props,
        ...visual,
        component: source,
        props: JSON.parse(propsText),
      };
    if (kind === "scene" || kind === "template")
      props = {
        id,
        src: source,
        layer: visual.layer,
        ...(kind === "template" ? { props: JSON.parse(propsText) } : {}),
      };
    const node: AuthorElementWireV1 = {
      revision: 1,
      tag: kind,
      props,
      children: [],
    };
    return {
      type: "add",
      parent: parent.split("/"),
      ...(before ? { before } : {}),
      node,
      startFrame: position,
      mode: mode as "at",
      ...(reference ? { reference } : {}),
    };
  };
  async function calculate() {
    setBusy(true);
    setError("");
    try {
      const next = command();
      if (
        next.type === "add" &&
        next.node.tag === "text" &&
        !next.node.props.font
      ) {
        const builtin = await api<{ path: string }>("builtin", {
          revision: view.revision,
          kind: "font",
        });
        next.node = {
          ...next.node,
          props: { ...next.node.props, font: builtin.path },
        };
        setFont(builtin.path);
      }
      setPreview(await previewEdit(view, next));
    } catch (cause) {
      setError(String((cause as Error).message));
    } finally {
      setBusy(false);
    }
  }
  async function commit() {
    if (!preview) return;
    setBusy(true);
    try {
      committed(
        await api<ProjectView>("commit", {
          token: preview.token,
          revision: preview.revision,
        }),
      );
    } catch (cause) {
      setError((cause as Error).message);
      setPreview(undefined);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      title={`${labels[intent.type]}${item ? ` · ${item.id}` : ""}`}
      close={() => {
        if (!busy) close();
      }}
      wide
    >
      <div className="dialog-body" onChange={invalidate}>
        {intent.type === "add" && (
          <div className="add-fields">
            <div className="field-grid">
              <label>
                片段类型
                <select
                  aria-label="片段类型"
                  value={kind}
                  onChange={(event) => setKind(event.target.value)}
                >
                  {[
                    ["text", "文字"],
                    ["image", "图片"],
                    ["video", "视频"],
                    ["audio", "音频"],
                    ["react", "React 组件"],
                    ["scene", "Scene"],
                    ["template", "Template"],
                  ].map(([value, title]) => (
                    <option key={value} value={value}>
                      {title}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                节点 ID
                <input
                  aria-label="节点 ID"
                  value={id}
                  onChange={(event) => setId(event.target.value)}
                  pattern="[A-Za-z][A-Za-z0-9_-]*"
                />
              </label>
            </div>
            {kind === "text" ? (
              <>
                <label>
                  文字内容
                  <textarea
                    aria-label="文字内容"
                    value={content}
                    onChange={(event) => setContent(event.target.value)}
                  />
                </label>
                <label>
                  字体路径
                  <input
                    aria-label="字体路径"
                    value={font}
                    onChange={(event) => setFont(event.target.value)}
                    list="font-assets"
                  />
                  <datalist id="font-assets">
                    {assets
                      .filter((asset) => /\.(ttf|otf|woff2?)$/.test(asset.path))
                      .map((asset) => (
                        <option key={asset.path}>{asset.path}</option>
                      ))}
                  </datalist>
                </label>
              </>
            ) : (
              <label>
                {kind === "react"
                  ? "组件路径"
                  : kind === "scene" || kind === "template"
                    ? "模块文件夹"
                    : "素材路径"}
                <input
                  aria-label="素材路径"
                  value={source}
                  onChange={(event) => setSource(event.target.value)}
                  list="all-assets"
                />
                <datalist id="all-assets">
                  {assets.map((asset) => (
                    <option key={asset.path}>{asset.path}</option>
                  ))}
                </datalist>
              </label>
            )}
            {(kind === "react" || kind === "template") && (
              <label>
                组件参数 · JSON
                <textarea
                  aria-label="组件参数"
                  value={propsText}
                  onChange={(event) => setPropsText(event.target.value)}
                  spellCheck={false}
                />
              </label>
            )}
            <div className="field-grid">
              {!["scene", "template"].includes(kind) && (
                <label>
                  时长
                  <input
                    aria-label="片段时长"
                    value={duration}
                    onChange={(event) => setDuration(event.target.value)}
                    placeholder="3s / 90f"
                  />
                </label>
              )}
              <label>
                添加到
                <select
                  aria-label="添加到"
                  value={parent}
                  onChange={(event) => {
                    setParent(event.target.value);
                    setMode("");
                    setBefore("");
                  }}
                >
                  <option value="timeline">主时间线</option>
                  {view.items
                    .filter((entry) => entry.kind === "group")
                    .map((entry) => (
                      <option key={entry.key} value={entry.key}>
                        {entry.id} · {String(entry.props.mode)}
                      </option>
                    ))}
                </select>
              </label>
              <label>
                声明位置
                <select
                  aria-label="声明位置"
                  value={before}
                  onChange={(event) => setBefore(event.target.value)}
                >
                  <option value="">末尾</option>
                  {view.items
                    .filter((entry) => entry.parent.join("/") === parent)
                    .map((entry) => (
                      <option key={entry.key} value={entry.id}>
                        {entry.id} 之前
                      </option>
                    ))}
                </select>
              </label>
            </div>
          </div>
        )}
        <div className="dialog-section-heading">
          <span className="step-number">1</span>
          <h3>选择时间线模式</h3>
          <span className="required-choice">每次操作必选</span>
        </div>
        <div className="mode-options" role="radiogroup" aria-label="时间线模式">
          {modes.map(({ value, title, detail, icon: Icon }) => (
            <label
              key={value}
              className={`mode-option ${mode === value ? "active" : ""}`}
            >
              <input
                type="radio"
                name="timeline-mode"
                value={value}
                checked={mode === value}
                onChange={() => {
                  setMode(value);
                  invalidate();
                }}
              />
              <Icon size={18} />
              <span>
                <strong>{title}</strong>
                <small>{detail}</small>
              </span>
              {mode === value && <Check size={16} />}
            </label>
          ))}
        </div>
        {intent.type !== "delete" && (
          <label className="inline-field">
            {intent.type === "resize" ? "新时长（帧）" : "目标起点（工程帧）"}
            <input
              aria-label={intent.type === "resize" ? "新时长" : "目标起点"}
              type="number"
              min={intent.type === "resize" ? 1 : 0}
              step={1}
              value={position}
              onChange={(event) => setPosition(Number(event.target.value))}
            />
          </label>
        )}
        {(["after", "with"].includes(mode) ||
          (intent.type === "delete" && mode === "reconnect")) && (
          <label>
            引用 / 重连目标
            {intent.type === "delete" && dependents.length === 0 && (
              <span className="muted"> · 无直接引用时可留空</span>
            )}
            <select
              aria-label="引用节点"
              value={reference}
              onChange={(event) => setReference(event.target.value)}
            >
              <option value="">请选择节点</option>
              {references.map((entry) => (
                <option key={entry.key} value={entry.id}>
                  {entry.id} · {entry.startFrame}—{entry.endFrame}f
                </option>
              ))}
            </select>
          </label>
        )}
        {error && (
          <div className="inline-error" role="alert">
            {error}
          </div>
        )}
        {preview && (
          <div className="impact-preview">
            <div className="dialog-section-heading">
              <span className="step-number">2</span>
              <h3>求解结果</h3>
              <span>{preview.totalFrames} 帧</span>
            </div>
            {preview.impacts.length === 0 ? (
              <p>没有变化。</p>
            ) : (
              preview.impacts.map((impact, index) => (
                <div className="impact-row" key={`${impact.id}-${index}`}>
                  <span>
                    <strong>{impact.id}</strong>
                    <small>{impact.anchor}</small>
                  </span>
                  <code>
                    {impact.before
                      ? `${impact.before.start}—${impact.before.end}f`
                      : "新增"}
                  </code>
                  <ArrowRight size={13} />
                  <code>
                    {impact.after
                      ? `${impact.after.start}—${impact.after.end}f`
                      : "删除"}
                  </code>
                </div>
              ))
            )}
          </div>
        )}
      </div>
      <footer className="dialog-footer">
        <button className="button" disabled={busy} onClick={close}>
          取消
        </button>
        {preview ? (
          <button
            className="button primary"
            disabled={busy || !preview.impacts.length}
            onClick={() => void commit()}
          >
            {busy ? "应用中…" : "确认修改"}
          </button>
        ) : (
          <button
            className="button primary"
            disabled={!mode || busy}
            onClick={() => void calculate()}
          >
            {busy ? "求解中…" : "预览时间变化"}
          </button>
        )}
      </footer>
    </Dialog>
  );
}
function kindForExtension(extension: string | undefined): string {
  if (!extension) return "text";
  if ([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"].includes(extension))
    return "image";
  if ([".mp4", ".mov", ".webm"].includes(extension)) return "video";
  if ([".wav", ".mp3", ".ogg", ".m4a"].includes(extension)) return "audio";
  if (extension === ".tsx") return "react";
  return "text";
}
