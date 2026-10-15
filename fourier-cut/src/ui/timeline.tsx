import {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
} from "../upstream/opencut/context-menu.tsx";
import {
  Scissors,
  Copy,
  Clipboard,
  CopyPlus,
  Group,
  Ungroup,
} from "lucide-react";
import { api } from "./api.ts";
import type { ClipboardClip } from "../model/types.ts";
import type { OperationIntent } from "./operation-dialog.tsx";
import { Slider } from "../upstream/opencut/slider.tsx";
import { HugeiconsIcon } from "@hugeicons/react";
import {
  Add01Icon,
  Delete02Icon,
  MagnetIcon,
  SearchAddIcon,
  SearchMinusIcon,
  ArrowLeftRightIcon,
  Undo03Icon,
  Redo03Icon,
} from "@hugeicons/core-free-icons";
import { mediaUrl } from "./api.ts";
import { useEffect, useRef, useState, type PointerEvent } from "react";
import {
  Plus,
  Trash2,
  ZoomIn,
  ZoomOut,
  Magnet,
  Maximize2,
  ArrowLeftRight,
  GripVertical,
} from "lucide-react";
import type { ProjectView, TimelineItem } from "../model/types.ts";
import { TimelineRuler } from "../upstream/opencut/timeline-ruler.tsx";
import { IconButton, KindIcon, timecode } from "./common.tsx";

export type TimelineIntent =
  | { type: "move"; item: TimelineItem; startFrame: number }
  | { type: "resize"; item: TimelineItem; durationFrames: number }
  | { type: "delete"; item: TimelineItem }
  | { type: "add"; assetPath?: string; assetExtension?: string };

export function Timeline({
  view,
  selected,
  select,
  frame,
  seek,
  intent,
  busy,
  undo,
  redo,
  operate,
  error,
}: {
  view: ProjectView;
  selected: string | undefined;
  select: (key: string) => void;
  frame: number;
  seek: (frame: number) => void;
  intent: (action: TimelineIntent) => void;
  busy: boolean;
  undo: () => void;
  redo: () => void;
  operate: (i: OperationIntent) => void;
  error: (s: string) => void;
}) {
  const [zoom, setZoom] = useState(1.6);
  const [selection, setSelection] = useState<string[]>([]);
  const ownSelection = useRef(selected);
  useEffect(() => {
    if (selected !== ownSelection.current) {
      ownSelection.current = selected;
      setSelection(selected ? [selected] : []);
    }
  }, [selected]);
  const [clipboard, setClipboard] = useState<{
    sourcePath: string;
    clips: ClipboardClip[];
  }>();
  useEffect(() => {
    setSelection((keys) =>
      keys.filter((key) => view.items.some((item) => item.key === key)),
    );
  }, [view.revision, view.path]);
  const selectedItems = view.items.filter((item) =>
    selection.includes(item.key),
  );
  const choose = (key: string, multi = false) => {
    ownSelection.current = key;
    select(key);
    setSelection((keys) =>
      multi
        ? keys.includes(key)
          ? keys.filter((k) => k !== key)
          : [...keys, key]
        : [key],
    );
  };
  const [snap, setSnap] = useState(true);
  const scroll = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState(1000);
  const [left, setLeft] = useState(0);
  const [ghost, setGhost] = useState<{
    key: string;
    start: number;
    duration: number;
  }>();
  const drag = useRef<{
    item: TimelineItem;
    x: number;
    type: "move" | "resize" | "trim-start";
    moved: boolean;
  } | null>(null);
  useEffect(() => {
    if (!scroll.current) return;
    const observer = new ResizeObserver(([entry]) =>
      setViewport(entry!.contentRect.width),
    );
    observer.observe(scroll.current);
    return () => observer.disconnect();
  }, []);
  const labelWidth = 112;
  const ppf = (50 * zoom) / view.canvas.fps;
  const width = Math.max(viewport - labelWidth, view.totalFrames * ppf + 130);
  const current = view.items.find((item) => item.key === selected);
  const actionItems = selectedItems.length
    ? selectedItems
    : current
      ? [current]
      : [];
  const roots = actionItems.filter(
    (item) =>
      !actionItems.some((parent) => item.key.startsWith(`${parent.key}/`)),
  );
  const paths = roots.map((item) => item.path);
  const references = view.items
    .filter((item) => !item.host)
    .map((item) => ({ id: item.id, label: item.id }));
  const split = (keep: "both" | "left" | "right" = "both") => {
    if (!current) return;
    operate({
      type: "operation",
      title:
        keep === "both"
          ? "Split clip"
          : keep === "right"
            ? "Trim start"
            : "Trim end",
      modes: [
        { value: "preserve", label: "保留逻辑关系" },
        ...(!current.group
          ? [{ value: "at", label: "固定当前起点 · at" }]
          : []),
      ],
      build: (mode) => ({
        type: "split",
        path: current.path,
        frame,
        keep,
        mode: mode as "preserve",
      }),
    });
  };
  const copy = async () => {
    try {
      setClipboard(await api("copy", { revision: view.revision, paths }));
    } catch (e) {
      error((e as Error).message);
    }
  };
  const duplicate = (paste = false) => {
    if ((paste && !clipboard) || (!paste && !paths.length)) return;
    const inGroup = !paste && !!actionItems[0]?.group;
    operate({
      type: "operation",
      title: paste ? "Paste clips" : "Duplicate clips",
      modes: inGroup
        ? [{ value: "group-offset", label: "组内偏移 · offset" }]
        : [
            { value: "at", label: "绝对起点 · at" },
            { value: "after", label: "引用结束点 · after" },
            { value: "with", label: "引用起点 · with" },
          ],
      references,
      build: (mode, reference) =>
        paste
          ? {
              type: "paste",
              ...clipboard!,
              startFrame: frame,
              mode: mode as "at",
              reference,
            }
          : {
              type: "duplicate",
              paths,
              startFrame: frame,
              mode: mode as "at",
              reference,
            },
    });
  };
  const remove = () => {
    if (roots.length <= 1) {
      if (current) intent({ type: "delete", item: current });
      return;
    }
    const ids = new Set(roots.map((i) => i.id));
    const hasReferences = view.items.some(
      (i) =>
        !ids.has(i.id) &&
        (ids.has(String(i.props.after)) || ids.has(String(i.props.with))),
    );
    operate({
      type: "operation",
      title: "Delete clips",
      modes: [
        { value: "reconnect", label: "按逻辑重排" },
        { value: "freeze", label: "固定剩余起点" },
      ],
      referenceModes: hasReferences ? ["reconnect"] : [],
      references: references.filter((r) => !ids.has(r.id)),
      build: (mode, reference) => ({
        type: "batch",
        sequential: true,
        commands: [...roots].reverse().map((item) => ({
          type: "delete",
          path: item.path,
          mode: mode as "freeze",
          reference,
        })),
      }),
    });
  };
  const group = () =>
    operate({
      type: "operation",
      title: "Group clips",
      modes: [
        { value: "parallel", label: "并行 · parallel" },
        { value: "sequence", label: "顺序 · sequence" },
      ],
      build: (mode) => ({ type: "group", paths, mode: mode as "parallel" }),
    });
  const ungroup = () =>
    current &&
    operate({
      type: "operation",
      title: "Ungroup",
      modes: [{ value: "at", label: "展开为绝对起点 · at" }],
      build: () => ({ type: "ungroup", path: current.path, mode: "at" }),
    });
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (
        (e.target as HTMLElement).closest(
          'input,textarea,select,dialog,[role="dialog"],[contenteditable="true"]',
        )
      )
        return;
      const mod = e.ctrlKey || e.metaKey,
        k = e.key.toLowerCase();
      if (mod && ["c", "v", "d", "a"].includes(k)) {
        e.preventDefault();
        if (k === "c") void copy();
        if (k === "v") duplicate(true);
        if (k === "d") duplicate();
        if (k === "a")
          setSelection(view.items.filter((i) => !i.host).map((i) => i.key));
      }
      if (!mod && ["s", "q", "w"].includes(k) && current) {
        e.preventDefault();
        split(k === "q" ? "right" : k === "w" ? "left" : "both");
      }
      if (["delete", "backspace"].includes(k) && current) {
        e.preventDefault();
        remove();
      }
      if (!mod && k === "n") {
        e.preventDefault();
        setSnap((v) => !v);
      }
      if (k === "escape") setSelection([]);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  });
  const snapFrame = (target: number, item: TimelineItem) => {
    if (!snap) return target;
    const candidates = [
      0,
      frame,
      ...view.items
        .filter((entry) => entry.key !== item.key)
        .flatMap((entry) => [entry.startFrame, entry.endFrame]),
    ];
    return candidates.reduce(
      (best, next) =>
        Math.abs(next - target) < Math.abs(best - target) &&
        Math.abs(next - target) * ppf < 7
          ? next
          : best,
      target + 8 / ppf,
    ) ===
      target + 8 / ppf
      ? target
      : (candidates
          .filter((next) => Math.abs(next - target) * ppf < 7)
          .sort((a, b) => Math.abs(a - target) - Math.abs(b - target))[0] ??
          target);
  };
  const down = (
    event: PointerEvent,
    item: TimelineItem,
    type: "move" | "resize" | "trim-start",
  ) => {
    if (busy || !item.resolved || event.button !== 0) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    if (event.shiftKey || event.metaKey || event.ctrlKey) {
      choose(item.key, true);
      return;
    }
    if (!selection.includes(item.key)) choose(item.key);
    else {
      ownSelection.current = item.key;
      select(item.key);
    }
    drag.current = { item, x: event.clientX, type, moved: false };
  };
  const move = (event: PointerEvent) => {
    const active = drag.current;
    if (!active) return;
    const delta = Math.round((event.clientX - active.x) / ppf);
    if (Math.abs(event.clientX - active.x) > 3) active.moved = true;
    if (!active.moved) return;
    setGhost({
      key: active.item.key,
      start:
        active.type === "move"
          ? Math.max(0, snapFrame(active.item.startFrame + delta, active.item))
          : active.type === "trim-start"
            ? Math.min(
                active.item.endFrame - 1,
                Math.max(
                  active.item.startFrame,
                  snapFrame(active.item.startFrame + delta, active.item),
                ),
              )
            : active.item.startFrame,
      duration:
        active.type === "resize"
          ? Math.max(
              1,
              snapFrame(active.item.endFrame + delta, active.item) -
                active.item.startFrame,
            )
          : active.type === "trim-start"
            ? active.item.endFrame -
              Math.min(
                active.item.endFrame - 1,
                Math.max(
                  active.item.startFrame,
                  snapFrame(active.item.startFrame + delta, active.item),
                ),
              )
            : active.item.durationFrames,
    });
  };
  const up = () => {
    const active = drag.current;
    drag.current = null;
    if (active?.moved && ghost && active.type === "trim-start") {
      if (ghost.start > active.item.startFrame)
        operate({
          type: "operation",
          title: "Trim start",
          modes: [
            { value: "preserve", label: "保留逻辑关系" },
            ...(!active.item.group
              ? [{ value: "at", label: "绝对起点 · at" }]
              : []),
          ],
          build: (mode) => ({
            type: "split",
            path: active.item.path,
            frame: ghost.start,
            keep: "right",
            mode: mode as "preserve",
          }),
        });
    } else if (
      active?.moved &&
      ghost &&
      active.type === "move" &&
      roots.length > 1
    ) {
      const delta = ghost.start - active.item.startFrame;
      operate({
        type: "operation",
        title: "Move clips",
        modes: [
          { value: "preserve", label: "保留逻辑关系" },
          ...(!roots.some((i) => i.group)
            ? [{ value: "at", label: "绝对起点 · at" }]
            : []),
        ],
        build: (mode) => ({
          type: "batch",
          sequential: true,
          commands: roots.map((item) => ({
            type: "move",
            path: item.path,
            startFrame: item.startFrame + delta,
            mode: mode as "preserve",
          })),
        }),
      });
    } else if (active?.moved && ghost)
      intent(
        active.type === "move"
          ? { type: "move", item: active.item, startFrame: ghost.start }
          : {
              type: "resize",
              item: active.item,
              durationFrames: ghost.duration,
            },
      );
    setGhost(undefined);
  };
  return (
    <section
      className="panel bg-background timeline-panel rounded-sm border"
      aria-label="Fourier 时间线"
    >
      <div className="timeline-toolbar">
        <div className="toolbar-group">
          <IconButton
            label="撤销"
            disabled={!view.canUndo || busy}
            onClick={undo}
          >
            <HugeiconsIcon icon={Undo03Icon} />
          </IconButton>
          <IconButton
            label="重做"
            disabled={!view.canRedo || busy}
            onClick={redo}
          >
            <HugeiconsIcon icon={Redo03Icon} />
          </IconButton>
          <IconButton
            label="添加片段"
            disabled={busy}
            onClick={() => intent({ type: "add" })}
          >
            <HugeiconsIcon icon={Add01Icon} />
          </IconButton>
          <IconButton
            label="删除片段"
            disabled={!current || busy}
            onClick={remove}
          >
            <HugeiconsIcon icon={Delete02Icon} />
          </IconButton>
          <IconButton
            label="修改时间位置"
            disabled={!current || busy}
            onClick={() =>
              current &&
              intent({
                type: "move",
                item: current,
                startFrame: current.startFrame,
              })
            }
          >
            <HugeiconsIcon icon={ArrowLeftRightIcon} />
          </IconButton>
          <IconButton
            label="Split (S)"
            disabled={!current || busy}
            onClick={() => split()}
          >
            <Scissors size={16} />
          </IconButton>
          <IconButton
            label="Duplicate (⌘D)"
            disabled={!actionItems.length || busy}
            onClick={() => duplicate()}
          >
            <CopyPlus size={16} />
          </IconButton>
          <IconButton
            label="Group clips"
            disabled={!actionItems.length || busy}
            onClick={group}
          >
            <Group size={16} />
          </IconButton>
          <span className="toolbar-separator" />
          <IconButton
            label="边界吸附"
            aria-pressed={snap}
            onClick={() => setSnap(!snap)}
          >
            <HugeiconsIcon icon={MagnetIcon} />
          </IconButton>
        </div>
        <div className="toolbar-group">
          <IconButton
            label="缩小时间线"
            onClick={() => setZoom(Math.max(0.1, zoom / 1.4))}
          >
            <HugeiconsIcon icon={SearchMinusIcon} />
          </IconButton>
          <Slider
            aria-label="时间线缩放"
            className="w-24 mx-2 zoom-slider"
            min={0.1}
            max={12}
            step={0.1}
            value={[Math.min(12, zoom)]}
            onValueChange={([next]) => setZoom(next!)}
          />
          <IconButton
            label="放大时间线"
            onClick={() => setZoom(Math.min(100, zoom * 1.4))}
          >
            <HugeiconsIcon icon={SearchAddIcon} />
          </IconButton>
          <IconButton
            label="适应整个工程"
            onClick={() =>
              setZoom(
                Math.max(
                  0.1,
                  (viewport - labelWidth - 80) /
                    (view.totalFrames / view.canvas.fps) /
                    50,
                ),
              )
            }
          >
            <Maximize2 size={16} />
          </IconButton>
        </div>
      </div>
      <div
        ref={scroll}
        className="timeline-scroll"
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes("application/x-fourier-asset"))
            event.preventDefault();
        }}
        onDrop={(event) => {
          const raw = event.dataTransfer.getData("application/x-fourier-asset");
          if (raw) {
            event.preventDefault();
            try {
              const asset = JSON.parse(raw);
              intent({
                type: "add",
                assetPath: asset.assetPath,
                assetExtension: asset.assetExtension,
              });
            } catch {}
          }
        }}
        onScroll={(event) => setLeft(event.currentTarget.scrollLeft)}
      >
        <div
          className="timeline-content"
          style={
            {
              width: width + labelWidth,
              minHeight: "100%",
              "--label-width": `${labelWidth}px`,
            } as React.CSSProperties
          }
        >
          <div className="ruler-row">
            <div className="track-label ruler-label-cell" />
            <TimelineRuler
              fps={view.canvas.fps}
              zoom={zoom}
              width={width}
              scrollLeft={left}
              viewportWidth={viewport}
              frame={frame}
              seek={seek}
            />
          </div>
          {view.items.map((item) => {
            const position =
              ghost?.key === item.key
                ? ghost
                : { start: item.startFrame, duration: item.durationFrames };
            return (
              <ContextMenu key={item.key}>
                <ContextMenuTrigger asChild>
                  <div
                    style={{
                      height: [
                        "image",
                        "video",
                        "react",
                        "scene",
                        "template",
                      ].includes(item.kind)
                        ? 71
                        : item.kind === "audio"
                          ? 56
                          : 31,
                    }}
                    className={`track-row ${selection.includes(item.key) || selected === item.key ? "selected" : ""} ${item.enabled ? "" : "disabled"}`}
                  >
                    <button
                      className="track-label"
                      onClick={(event) =>
                        choose(
                          item.key,
                          event.shiftKey || event.metaKey || event.ctrlKey,
                        )
                      }
                      style={{ paddingLeft: 12 + item.depth * 11 }}
                      title={item.id}
                    >
                      <KindIcon kind={item.kind} />
                      <span>{item.id}</span>
                    </button>
                    <div
                      className="track-lane"
                      style={{ width }}
                      onDoubleClick={(event) =>
                        seek(
                          Math.round(
                            (event.clientX -
                              event.currentTarget.getBoundingClientRect()
                                .left) /
                              ppf,
                          ),
                        )
                      }
                    >
                      <div
                        role="button"
                        tabIndex={0}
                        aria-label={`片段 ${item.id}`}
                        data-testid={`clip-${item.id}`}
                        title={`${item.id} · ${item.anchor}`}
                        className={`clip clip-${item.kind} ${selection.includes(item.key) || selected === item.key ? "clip-selected" : ""} ${ghost?.key === item.key ? "clip-ghost" : ""}`}
                        style={{
                          left: position.start * ppf,
                          width: Math.max(12, position.duration * ppf),
                        }}
                        onPointerDown={(event) => down(event, item, "move")}
                        onPointerMove={move}
                        onPointerUp={up}
                        onPointerCancel={() => {
                          drag.current = null;
                          setGhost(undefined);
                        }}
                        onContextMenu={() => {
                          if (!selection.includes(item.key)) choose(item.key);
                        }}
                        onKeyDown={(event) => {
                          if (["ArrowLeft", "ArrowRight"].includes(event.key)) {
                            event.preventDefault();
                            intent({
                              type: "move",
                              item,
                              startFrame: Math.max(
                                0,
                                item.startFrame +
                                  (event.key === "ArrowRight" ? 1 : -1),
                              ),
                            });
                          }
                          if (event.key === "Enter") select(item.key);
                        }}
                      >
                        <span className="clip-title">
                          <KindIcon kind={item.kind} size={13} />
                          {item.id}
                        </span>
                        {item.kind === "image" &&
                          typeof item.props.src === "string" && (
                            <div
                              className="clip-thumbnail"
                              style={{
                                backgroundImage: `url(${JSON.stringify(mediaUrl(item.props.src))})`,
                              }}
                            />
                          )}
                        {!item.host &&
                          !item.props.tts &&
                          !["group", "react"].includes(item.kind) &&
                          item.durationFrames > 1 && (
                            <div
                              className="clip-resize clip-trim-start"
                              role="slider"
                              tabIndex={0}
                              aria-label={`裁剪 ${item.id} 入点`}
                              aria-valuemin={item.startFrame}
                              aria-valuemax={item.endFrame - 1}
                              aria-valuenow={item.startFrame}
                              onPointerDown={(event) =>
                                down(event, item, "trim-start")
                              }
                              onKeyDown={(event) => {
                                if (event.key === "ArrowRight") {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  choose(item.key);
                                  operate({
                                    type: "operation",
                                    title: "Trim start",
                                    modes: [
                                      {
                                        value: "preserve",
                                        label: "保留逻辑关系",
                                      },
                                    ],
                                    build: (mode) => ({
                                      type: "split",
                                      path: item.path,
                                      frame: item.startFrame + 1,
                                      keep: "right",
                                      mode: mode as "preserve",
                                    }),
                                  });
                                }
                              }}
                            >
                              <GripVertical size={11} />
                            </div>
                          )}
                        {item.kind !== "group" && !item.props.tts && (
                          <div
                            className="clip-resize"
                            role="slider"
                            tabIndex={0}
                            aria-label={`调整 ${item.id} 时长`}
                            aria-valuemin={1}
                            aria-valuenow={item.durationFrames}
                            onPointerDown={(event) =>
                              down(event, item, "resize")
                            }
                            onKeyDown={(event) => {
                              if (
                                ["ArrowLeft", "ArrowRight"].includes(event.key)
                              ) {
                                event.stopPropagation();
                                event.preventDefault();
                                intent({
                                  type: "resize",
                                  item,
                                  durationFrames: Math.max(
                                    1,
                                    item.durationFrames +
                                      (event.key === "ArrowRight" ? 1 : -1),
                                  ),
                                });
                              }
                            }}
                          >
                            <GripVertical size={11} />
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                </ContextMenuTrigger>
                <ContextMenuContent>
                  <ContextMenuItem onSelect={() => split()}>
                    Split <ContextMenuShortcut>S</ContextMenuShortcut>
                  </ContextMenuItem>
                  <ContextMenuItem onSelect={() => split("right")}>
                    Trim start <ContextMenuShortcut>Q</ContextMenuShortcut>
                  </ContextMenuItem>
                  <ContextMenuItem onSelect={() => split("left")}>
                    Trim end <ContextMenuShortcut>W</ContextMenuShortcut>
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem onSelect={() => void copy()}>
                    Copy <ContextMenuShortcut>⌘C</ContextMenuShortcut>
                  </ContextMenuItem>
                  <ContextMenuItem
                    disabled={!clipboard}
                    onSelect={() => duplicate(true)}
                  >
                    Paste <ContextMenuShortcut>⌘V</ContextMenuShortcut>
                  </ContextMenuItem>
                  <ContextMenuItem onSelect={() => duplicate()}>
                    Duplicate <ContextMenuShortcut>⌘D</ContextMenuShortcut>
                  </ContextMenuItem>
                  <ContextMenuItem onSelect={group}>Group</ContextMenuItem>
                  <ContextMenuItem
                    disabled={item.kind !== "group"}
                    onSelect={ungroup}
                  >
                    Ungroup
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem onSelect={remove}>
                    Delete <ContextMenuShortcut>⌫</ContextMenuShortcut>
                  </ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
            );
          })}
          <div className="playhead" style={{ left: labelWidth + frame * ppf }}>
            <span />
          </div>
        </div>
      </div>
    </section>
  );
}
