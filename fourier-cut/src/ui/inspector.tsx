import { NumberField } from "../upstream/opencut/number-field.tsx";
import { ColorPicker } from "../upstream/opencut/color-picker.tsx";
import { Switch } from "../upstream/opencut/switch.tsx";
import { Keyframes } from "./keyframes.tsx";
import { ProjectSettings } from "./project-settings.tsx";
import { Button } from "../upstream/opencut/button.tsx";
import { HugeiconsIcon } from "@hugeicons/react";
import {
  Settings05Icon,
  Clock01Icon,
  CodeIcon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";
import {
  SlidersHorizontal,
  ArrowUpRight,
  Link2,
  ChevronDown,
  MousePointer2,
} from "lucide-react";
import type { EditCommand, ProjectView, TimelineItem } from "../model/types.ts";
import { KindIcon } from "./common.tsx";
import type { TimelineIntent } from "./timeline.tsx";

const labels: Record<string, string> = {
  x: "位置 X",
  y: "位置 Y",
  width: "宽度",
  height: "高度",
  layer: "图层",
  opacity: "不透明度",
  rotation: "旋转",
  volume: "音量",
  fontSize: "字号",
  lineHeight: "行高",
  rate: "播放速率",
};
export function Inspector({
  item,
  view,
  apply,
  intent,
  busy,
  openModule,
  frame,
  seek,
}: {
  item: TimelineItem | undefined;
  view: ProjectView;
  apply: (command: EditCommand) => Promise<void>;
  intent: (action: TimelineIntent) => void;
  busy: boolean;
  frame: number;
  seek: (n: number) => void;
  openModule: (path: string, bindings?: Record<string, unknown>) => void;
}) {
  if (!item)
    return (
      <ProjectSettings
        key={view.revision}
        view={view}
        apply={apply}
        busy={busy}
      />
    );
  return (
    <InspectorForm
      key={`${item.key}-${view.revision}`}
      item={item}
      apply={apply}
      intent={intent}
      busy={busy}
      openModule={openModule}
      frame={frame}
      seek={seek}
    />
  );
}

function InspectorForm({
  item,
  apply,
  intent,
  busy,
  openModule,
  frame,
  seek,
}: {
  item: TimelineItem;
  apply: (command: EditCommand) => Promise<void>;
  intent: (action: TimelineIntent) => void;
  busy: boolean;
  frame: number;
  seek: (n: number) => void;
  openModule: (path: string, bindings?: Record<string, unknown>) => void;
}) {
  const [nodeId, setNodeId] = useState(item.id);
  const [tab, setTab] = useState("properties");
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [jsonText, setJsonText] = useState(
    JSON.stringify(item.props.props ?? {}, null, 2),
  );
  const [jsonDirty, setJsonDirty] = useState(false);
  const [keyframes, setKeyframes] = useState(
    JSON.stringify(item.props.keyframes ?? [], null, 2),
  );
  const [keyframesDirty, setKeyframesDirty] = useState(false);
  const [error, setError] = useState("");
  const defaults: Record<string, unknown> = {
    ...(item.visual ? { opacity: 1, rotation: 0, layer: 0 } : {}),
    ...(["audio", "video"].includes(item.kind) ? { rate: 1, volume: 1 } : {}),
  };
  const value = (key: string) =>
    values[key] ?? item.props[key] ?? defaults[key];
  const set = (key: string, next: unknown) =>
    setValues((old) => ({ ...old, [key]: next }));
  const submit = async () => {
    setError("");
    try {
      const properties: EditCommand = {
        type: "properties",
        path: item.path,
        values: {
          ...values,
          ...(jsonDirty ? { props: JSON.parse(jsonText) } : {}),
          ...(keyframesDirty ? { keyframes: JSON.parse(keyframes) } : {}),
        },
      };
      await apply(
        nodeId !== item.id
          ? {
              type: "batch",
              commands: [
                properties,
                { type: "rename", path: item.path, id: nodeId },
              ],
            }
          : properties,
      );
      setValues({});
    } catch (cause) {
      setError((cause as Error).message);
    }
  };
  return (
    <section className="panel bg-background flex h-full overflow-hidden rounded-sm border">
      <div className="flex shrink-0 flex-col gap-0.5 border-r p-1 scrollbar-hidden overflow-y-auto">
        {[
          { id: "properties", label: "属性", icon: Settings05Icon },
          { id: "timing", label: "逻辑时间", icon: Clock01Icon },
          { id: "data", label: "声明数据", icon: CodeIcon },
        ].map((entry) => (
          <Button
            key={entry.id}
            variant={tab === entry.id ? "secondary" : "ghost"}
            size="icon"
            className={`shrink-0 h-8 w-8 ${tab !== entry.id ? "text-muted-foreground" : ""}`}
            aria-label={entry.label}
            title={entry.label}
            onClick={() => setTab(entry.id)}
          >
            <HugeiconsIcon icon={entry.icon} />
          </Button>
        ))}
      </div>
      <div className="inspector flex min-w-0 flex-1 flex-col">
        <div className="inspector-scroll" data-tab={tab}>
          <div className="inspector-section timing-section">
            <h3>
              <Link2 size={14} />
              逻辑时间
            </h3>
            <button
              className="anchor-card"
              onClick={() =>
                intent({ type: "move", item, startFrame: item.startFrame })
              }
            >
              <code>{item.anchor}</code>
              <ArrowUpRight size={14} />
            </button>
            <div className="timing-grid">
              <span>
                起点<strong>{item.startFrame}f</strong>
              </span>
              <span>
                终点<strong>{item.endFrame}f</strong>
              </span>
              <span>
                时长
                <button
                  onClick={() =>
                    intent({
                      type: "resize",
                      item,
                      durationFrames: item.durationFrames,
                    })
                  }
                  disabled={item.kind === "group" || !!item.props.tts}
                >
                  {item.durationFrames}f
                </button>
              </span>
            </div>
            {item.host && (
              <small className="muted">
                宿主 {item.host} · 局部起点 {item.localStartFrame}f
              </small>
            )}
          </div>
          {item.props.content !== undefined && (
            <div className="inspector-section">
              <h3>文字内容</h3>
              <textarea
                aria-label="内容"
                value={String(value("content"))}
                onChange={(event) => set("content", event.target.value)}
                rows={4}
              />
            </div>
          )}
          {Object.keys(labels).some((key) => value(key) !== undefined) && (
            <div className="inspector-section">
              <h3>画面与声音</h3>
              <div className="property-grid">
                {Object.entries(labels)
                  .filter(([key]) => value(key) !== undefined)
                  .map(([key, label]) => (
                    <label key={key}>
                      {label}
                      <NumberField
                        aria-label={label}
                        onScrub={(next) => set(key, next)}
                        step={
                          key === "opacity" || key === "volume" ? 0.05 : "any"
                        }
                        value={String(value(key))}
                        onChange={(event) =>
                          set(
                            key,
                            event.target.value === "auto"
                              ? "auto"
                              : Number(event.target.value),
                          )
                        }
                      />
                    </label>
                  ))}
              </div>
            </div>
          )}
          <div className="inspector-section">
            <h3>片段设置</h3>
            <label>
              Name
              <input
                aria-label="片段名称"
                value={nodeId}
                onChange={(event) => setNodeId(event.target.value)}
              />
            </label>
            {[
              "src",
              "component",
              "font",
              "color",
              "background",
              "sourceIn",
              "sourceOut",
              "easing",
            ]
              .filter((key) => item.props[key] !== undefined)
              .map((key) => (
                <label key={key}>
                  {
                    (
                      {
                        src: "素材路径",
                        component: "组件",
                        font: "字体",
                        color: "颜色",
                        background: "背景",
                        sourceIn: "素材入点",
                        sourceOut: "素材出点",
                        easing: "缓动",
                      } as Record<string, string>
                    )[key]
                  }
                  {["color", "background"].includes(key) ? (
                    <ColorPicker
                      value={String(value(key)).replace(/^#/, "")}
                      onChange={(color) => set(key, `#${color}`)}
                    />
                  ) : (
                    <input
                      aria-label={`属性 ${key}`}
                      value={String(value(key))}
                      onChange={(event) => set(key, event.target.value)}
                    />
                  )}
                </label>
              ))}
            {[
              "fit",
              "align",
              "verticalAlign",
              "mode",
              "fill",
              "overflow",
              "blend",
            ]
              .filter((key) => item.props[key] !== undefined)
              .map((key) => {
                const choices: Record<string, string[]> = {
                  fit: ["contain", "cover", "stretch"],
                  align: ["left", "center", "right"],
                  verticalAlign: ["top", "center", "bottom"],
                  mode: ["sequence", "parallel"],
                  fill: ["none", "forwards", "backwards", "both"],
                  overflow: ["error", "clip", "hold", "loop", "ellipsis"],
                  blend: [
                    "normal",
                    "multiply",
                    "screen",
                    "overlay",
                    "darken",
                    "lighten",
                    "addition",
                  ],
                };
                return (
                  <label key={key}>
                    {key}
                    <select
                      aria-label={`属性 ${key}`}
                      value={String(value(key))}
                      onChange={(event) => set(key, event.target.value)}
                    >
                      {choices[key]!.map((option) => (
                        <option key={option}>{option}</option>
                      ))}
                    </select>
                  </label>
                );
              })}
            {["enabled", "audio", "muted", "loop"]
              .filter(
                (key) =>
                  key === "enabled" || typeof item.props[key] === "boolean",
              )
              .map((key) => (
                <label className="switch-field" key={key}>
                  {
                    (
                      {
                        enabled: "启用片段",
                        audio: "包含声音",
                        muted: "静音",
                        loop: "循环",
                      } as Record<string, string>
                    )[key]
                  }
                  <input
                    aria-label={`属性 ${key}`}
                    type="checkbox"
                    checked={
                      value(key) === undefined ? true : value(key) === true
                    }
                    onChange={(event) => set(key, event.target.checked)}
                  />
                </label>
              ))}
            {["scene", "template"].includes(item.kind) && (
              <button
                className="button full"
                onClick={() =>
                  openModule(
                    String(item.props.src),
                    item.kind === "template"
                      ? (item.props.props as Record<string, unknown>)
                      : undefined,
                  )
                }
              >
                打开模块工程 <ArrowUpRight size={14} />
              </button>
            )}
          </div>
          {item.kind === "shader" &&
            String(item.props.component).startsWith("Adjustments-") && (
              <div className="inspector-section space-y-3">
                {Object.entries({
                  brightness: 0,
                  contrast: 1,
                  saturation: 1,
                  sepia: 0,
                  vignette: 0,
                  blur: 0,
                  pixelate: 0,
                }).map(([name, defaultValue]) => (
                  <label className="text-xs" key={name}>
                    {name}
                    <NumberField
                      aria-label={name}
                      value={Number(
                        (
                          value("props") as Record<string, unknown> | undefined
                        )?.[name] ?? defaultValue,
                      )}
                      onChange={(e) =>
                        set("props", {
                          ...(value("props") as object),
                          [name]: Number(e.target.value),
                        })
                      }
                      onScrub={(next) =>
                        set("props", {
                          ...(value("props") as object),
                          [name]: next,
                        })
                      }
                    />
                  </label>
                ))}
              </div>
            )}
          {["react", "motion", "shader", "template"].includes(item.kind) && (
            <div className="inspector-section">
              <h3>组件参数</h3>
              <textarea
                className="code-input"
                aria-label="属性参数 JSON"
                value={jsonText}
                spellCheck={false}
                onChange={(event) => {
                  setJsonText(event.target.value);
                  setJsonDirty(true);
                }}
                rows={6}
              />
            </div>
          )}
          {item.kind === "transform" && (
            <div className="inspector-section">
              <Keyframes
                item={item}
                frame={frame}
                seek={seek}
                apply={apply}
                busy={busy}
              />
            </div>
          )}
          <details open className="inspector-section data-section">
            <summary>
              声明数据 <ChevronDown size={13} />
            </summary>
            <pre>{JSON.stringify(item.props, null, 2)}</pre>
          </details>
          {error && (
            <div className="inline-error" role="alert">
              {error}
            </div>
          )}
        </div>
        <footer className="inspector-actions">
          <button
            className="button primary full"
            disabled={
              busy ||
              (!Object.keys(values).length &&
                !jsonDirty &&
                !keyframesDirty &&
                nodeId === item.id)
            }
            onClick={() => void submit()}
          >
            应用属性
          </button>
        </footer>
      </div>
    </section>
  );
}
