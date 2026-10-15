import { useState } from "react";
import type { ProjectView } from "../model/types.ts";
import type { OperationIntent } from "./operation-dialog.tsx";
import { Button } from "../upstream/opencut/button.tsx";
import { DraggableItem } from "../upstream/opencut/draggable-item.tsx";
import { api } from "./api.ts";
const identity = {
  translateX: 0,
  translateY: 0,
  scaleX: 1,
  scaleY: 1,
  rotation: 0,
  opacity: 1,
};
const motion = [
  { name: "Fade in", from: { opacity: 0 }, to: {} },
  { name: "Fade out", from: {}, to: { opacity: 0 } },
  { name: "Zoom in", from: { scaleX: 0.6, scaleY: 0.6, opacity: 0 }, to: {} },
  { name: "Slide left", from: { translateX: 160, opacity: 0 }, to: {} },
  { name: "Slide up", from: { translateY: 100, opacity: 0 }, to: {} },
  {
    name: "Rotate",
    from: { rotation: -180, scaleX: 0.5, scaleY: 0.5 },
    to: {},
  },
];
const filters = [
  { name: "Adjustments", props: {} },
  { name: "Black & white", props: { saturation: 0 } },
  { name: "Sepia", props: { sepia: 1 } },
  { name: "Vignette", props: { vignette: 0.8 } },
  { name: "Blur", props: { blur: 4 } },
  { name: "Pixelate", props: { pixelate: 8 } },
  { name: "Bright", props: { brightness: 0.15 } },
  { name: "Contrast", props: { contrast: 1.4 } },
];
export function Effects({
  view,
  selected,
  tab,
  operate,
}: {
  view: ProjectView;
  selected: string | undefined;
  tab: string;
  operate: (i: OperationIntent) => void;
}) {
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const current = view.items.find((item) => item.key === selected),
    host = current?.host
      ? view.items.find((i) => i.id === current.host)
      : current;
  const add = async (index: number) => {
    if (!host || !host.visual) {
      setError("Select a visual clip on the timeline");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const isMotion = tab === "transitions";
      const preset = isMotion ? motion[index]! : filters[index]!;
      const builtin = isMotion
        ? undefined
        : await api<{ component: string }>("builtin", {
            revision: view.revision,
            kind: "adjustments",
          });
      const duration = isMotion
        ? Math.min(
            host.durationFrames,
            Math.max(2, Math.round(view.canvas.fps * 0.5)),
          )
        : host.durationFrames;
      const props = isMotion
        ? {
            fill: "forwards",
            easing: "ease-in-out",
            keyframes: [
              { offset: 0, ...identity, ...motion[index]!.from },
              { offset: 1, ...identity, ...motion[index]!.to },
            ],
          }
        : {
            fill: "none",
            component: builtin!.component,
            layer: 0,
            props: filters[index]!.props,
          };
      operate({
        type: "operation",
        title: preset.name,
        modes: [
          { value: "at", label: "局部起点 · at" },
          { value: "after", label: "引用动画结束点 · after" },
          { value: "with", label: "引用动画起点 · with" },
        ],
        references: view.items
          .filter((i) => i.host === host.id)
          .map((i) => ({ id: i.id, label: i.id })),
        build: (mode, reference) => ({
          type: "modifier",
          path: host.path,
          mode: mode as "at",
          reference,
          localFrame:
            isMotion && index === 1
              ? Math.max(0, host.durationFrames - duration)
              : 0,
          node: {
            revision: 1,
            tag: isMotion ? "transform" : "shader",
            props: {
              id: `${isMotion ? "animation" : "effect"}-${crypto.randomUUID().slice(0, 8)}`,
              duration: `${duration}f`,
              ...props,
            },
            children: [],
          },
        }),
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const presets = tab === "transitions" ? motion : filters;
  return (
    <div className="space-y-3">
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      <div className="grid grid-cols-2 gap-4">
        {presets.map((preset, index) => (
          <DraggableItem
            key={preset.name}
            name={preset.name}
            dragData={{ assetPath: "", assetExtension: "" }}
            isDraggable={false}
            containerClassName="w-full"
            onAddToTimeline={() => !busy && void add(index)}
            preview={
              <div className="flex size-full items-center justify-center bg-muted p-2 text-xs text-center">
                <div className="rounded-md bg-linear-to-br from-primary/70 to-muted p-3">
                  {preset.name}
                </div>
              </div>
            }
          />
        ))}
      </div>
    </div>
  );
}
