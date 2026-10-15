import { useState } from "react";
import { NumberField } from "../upstream/opencut/number-field.tsx";
import { KeyframeToggle } from "../upstream/opencut/keyframe-toggle.tsx";
import { BezierGraph } from "../upstream/opencut/bezier-graph.tsx";
import type { NormalizedCubicBezier } from "../upstream/opencut/bezier.ts";
import { Button } from "../upstream/opencut/button.tsx";
import { ChevronLeft, ChevronRight, Trash2 } from "lucide-react";
import { evaluateTransform } from "../../../fourier-render-engine/src/modifiers.ts";
import type { TransformNode } from "@fourier-video/render-engine";
import type { EditCommand, TimelineItem } from "../model/types.ts";
const channels = {
  translateX: "Position X",
  translateY: "Position Y",
  scaleX: "Scale X",
  scaleY: "Scale Y",
  rotation: "Rotation",
  opacity: "Opacity",
};
export function Keyframes({
  item,
  frame,
  seek,
  apply,
  busy,
}: {
  item: TimelineItem;
  frame: number;
  seek: (n: number) => void;
  apply: (c: EditCommand) => Promise<void>;
  busy: boolean;
}) {
  const transform = {
    ...item.props,
    kind: "transform",
    enabled: item.enabled,
    localStartFrame: 0,
    durationFrames: item.durationFrames,
  } as unknown as TransformNode;
  const frames = transform.keyframes;
  const local = frame - item.startFrame;
  const valid = local >= 0 && local < item.durationFrames;
  const sample = evaluateTransform(transform, local);
  const offset = local / Math.max(1, item.durationFrames - 1);
  const index = frames.findIndex(
    (k) =>
      Math.abs(k.offset - offset) < 0.5 / Math.max(1, item.durationFrames - 1),
  );
  const [error, setError] = useState("");
  const [values, setValues] = useState<Record<string, number>>({});
  const curveDefault = String(item.props.easing)
    .match(/^cubic-bezier\((.*)\)$/)?.[1]
    ?.split(",")
    .map(Number) as NormalizedCubicBezier | undefined;
  const [curve, setCurve] = useState<NormalizedCubicBezier>(
    curveDefault ?? [0.42, 0, 0.58, 1],
  );
  const run = async (c: EditCommand) => {
    try {
      setError("");
      await apply(c);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <span className="text-xs">Keyframes</span>
        <div className="flex">
          <Button
            size="icon"
            variant="ghost"
            aria-label="上一个关键帧"
            onClick={() =>
              seek(
                item.startFrame +
                  Math.round(
                    ([...frames].reverse().find((k) => k.offset < offset - 1e-6)
                      ?.offset ?? 0) *
                      (item.durationFrames - 1),
                  ),
              )
            }
          >
            <ChevronLeft size={14} />
          </Button>
          <Button
            size="icon"
            variant="ghost"
            aria-label="下一个关键帧"
            onClick={() =>
              seek(
                item.startFrame +
                  Math.round(
                    (frames.find((k) => k.offset > offset + 1e-6)?.offset ??
                      1) *
                      (item.durationFrames - 1),
                  ),
              )
            }
          >
            <ChevronRight size={14} />
          </Button>
          <Button
            size="icon"
            variant="ghost"
            aria-label="删除关键帧"
            disabled={busy || index <= 0 || index === frames.length - 1}
            onClick={() =>
              void run({
                type: "keyframe",
                path: item.path,
                frame,
                channel: "opacity",
                remove: true,
              })
            }
          >
            <Trash2 size={14} />
          </Button>
        </div>
      </div>
      <div className="space-y-2">
        {Object.entries(channels).map(([channel, label]) => (
          <div
            className="grid grid-cols-[80px_1fr_24px] items-center gap-1"
            key={channel}
          >
            <span className="text-xs text-muted-foreground">{label}</span>
            <NumberField
              aria-label={`关键帧 ${label}`}
              value={
                values[channel] ??
                Number(sample[channel as keyof typeof sample]).toFixed(3)
              }
              disabled={!valid || busy}
              onChange={(e) =>
                setValues((v) => ({ ...v, [channel]: Number(e.target.value) }))
              }
              onScrub={(value) =>
                setValues((v) => ({ ...v, [channel]: value }))
              }
              onBlur={() =>
                values[channel] !== undefined &&
                void run({
                  type: "keyframe",
                  path: item.path,
                  frame,
                  channel,
                  value: values[channel],
                })
              }
              onScrubEnd={() =>
                values[channel] !== undefined &&
                void run({
                  type: "keyframe",
                  path: item.path,
                  frame,
                  channel,
                  value: values[channel],
                })
              }
            />
            <KeyframeToggle
              isActive={index >= 0}
              isDisabled={!valid || busy}
              title={`设置 ${label} 关键帧`}
              onToggle={() =>
                void run({
                  type: "keyframe",
                  path: item.path,
                  frame,
                  channel,
                  value:
                    values[channel] ?? sample[channel as keyof typeof sample],
                })
              }
            />
          </div>
        ))}
      </div>
      <div className="flex flex-wrap gap-1">
        {frames.map((k, i) => (
          <Button
            key={i}
            size="sm"
            variant={index === i ? "secondary" : "ghost"}
            onClick={() =>
              seek(
                item.startFrame +
                  Math.round(k.offset * (item.durationFrames - 1)),
              )
            }
          >
            {Math.round(k.offset * (item.durationFrames - 1))}f
          </Button>
        ))}
      </div>
      <label className="text-xs">
        Easing
        <select
          aria-label="动画缓动"
          value={curveDefault ? "custom" : String(item.props.easing)}
          onChange={(e) => {
            if (e.target.value !== "custom")
              void run({
                type: "properties",
                path: item.path,
                values: { easing: e.target.value },
              });
            else
              void run({
                type: "properties",
                path: item.path,
                values: { easing: `cubic-bezier(${curve.join(",")})` },
              });
          }}
        >
          {[
            "linear",
            "ease-in",
            "ease-out",
            "ease-in-out",
            "step-start",
            "step-end",
            "custom",
          ].map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
      </label>
      <BezierGraph
        value={curve}
        onChange={setCurve}
        onChangeEnd={(value) =>
          void run({
            type: "properties",
            path: item.path,
            values: { easing: `cubic-bezier(${value.join(",")})` },
          })
        }
      />
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
