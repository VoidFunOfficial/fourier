import { useState, useRef, useEffect, type PointerEvent } from "react";
import {
  CornerHandle,
  CircleHandle,
  getResizeCursor,
} from "../upstream/opencut/handle-primitives.tsx";
import { evaluateVisualPlacement } from "../../../fourier-render-engine/src/modifiers.ts";
import type { VisualNode } from "../../../fourier-render-engine/src/types.ts";
import type { TimelineItem, ProjectView, EditCommand } from "../model/types.ts";
import {
  resizePlacement,
  rotationDelta,
  type Corner,
} from "./canvas-geometry.ts";
export function CanvasSelection({
  view,
  item,
  frame,
  apply,
}: {
  view: ProjectView;
  item: TimelineItem | undefined;
  frame: number;
  apply: (c: EditCommand) => Promise<void>;
}) {
  const root = useRef<HTMLDivElement>(null);
  const drag = useRef<{
    kind: Corner | "move" | "rotate";
    startX: number;
    startY: number;
    centerX: number;
    centerY: number;
    angle: number;
  } | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [next, setNext] = useState<Record<string, number>>({});
  const [error, setError] = useState("");
  useEffect(() => {
    if (!root.current) return;
    const observer = new ResizeObserver(([r]) =>
      setSize({ w: r!.contentRect.width, h: r!.contentRect.height }),
    );
    observer.observe(root.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    setNext({});
    drag.current = null;
  }, [view.revision, item?.key, frame]);
  const visual = item?.visual;
  const active =
    !!item &&
    !!visual &&
    item.enabled &&
    frame >= item.startFrame &&
    frame < item.endFrame;
  const placement = active
    ? evaluateVisualPlacement(visual as VisualNode, frame - item.startFrame)
    : undefined;
  const sx = size.w / view.canvas.width,
    sy = size.h / view.canvas.height;
  const down = (kind: Corner | "move" | "rotate") => (e: PointerEvent) => {
    if (!active || !placement || e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const rect = root.current!.getBoundingClientRect();
    const centerX = rect.left + placement.x * sx,
      centerY = rect.top + placement.y * sy;
    drag.current = {
      kind,
      startX: e.clientX,
      startY: e.clientY,
      centerX,
      centerY,
      angle: Math.atan2(e.clientY - centerY, e.clientX - centerX),
    };
  };
  const values = (e: PointerEvent): Record<string, number> => {
    const d = drag.current;
    if (!visual || !placement || !d) return {};
    const dx = (e.clientX - d.startX) / sx,
      dy = (e.clientY - d.startY) / sy;
    if (d.kind === "move") return { x: visual.x + dx, y: visual.y + dy };
    if (d.kind === "rotate")
      return {
        rotation:
          visual.rotation +
          rotationDelta(
            d.angle,
            Math.atan2(e.clientY - d.centerY, e.clientX - d.centerX),
            e.shiftKey,
          ),
      };
    const resized = resizePlacement({
      width: visual.width,
      height: visual.height,
      rotation: placement.rotation,
      scaleX: placement.scaleX,
      scaleY: placement.scaleY,
      corner: d.kind,
      dx,
      dy,
      centered: e.altKey,
      aspect: e.shiftKey,
    });
    return {
      width: resized.width,
      height: resized.height,
      x: visual.x + resized.x,
      y: visual.y + resized.y,
    };
  };
  const move = (e: PointerEvent) => {
    if (drag.current) {
      e.stopPropagation();
      setNext(values(e));
    }
  };
  const up = async (e: PointerEvent) => {
    if (!drag.current || !item) return;
    if (
      e.type === "pointerleave" &&
      e.currentTarget.hasPointerCapture(e.pointerId)
    )
      return;
    e.stopPropagation();
    const changed =
      Math.hypot(
        e.clientX - drag.current.startX,
        e.clientY - drag.current.startY,
      ) > 1;
    const final = values(e);
    drag.current = null;
    setNext({});
    if (!changed) return;
    try {
      await apply({ type: "properties", path: item.path, values: final });
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const x =
    (placement?.x ?? 0) +
    (next.x === undefined ? 0 : next.x - (visual?.x ?? 0));
  const y =
    (placement?.y ?? 0) +
    (next.y === undefined ? 0 : next.y - (visual?.y ?? 0));
  const w =
    (next.width ?? visual?.width ?? 0) * Math.abs(placement?.scaleX ?? 1) * sx;
  const h =
    (next.height ?? visual?.height ?? 0) *
    Math.abs(placement?.scaleY ?? 1) *
    sy;
  const rotation =
    (placement?.rotation ?? 0) +
    (next.rotation === undefined ? 0 : next.rotation - (visual?.rotation ?? 0));
  return (
    <div
      ref={root}
      className="absolute inset-0 pointer-events-none"
      aria-label="画布编辑"
    >
      {active && placement && (
        <div
          aria-label="移动画布对象"
          className="absolute border border-white/90 pointer-events-auto cursor-move touch-none"
          style={{
            left: x * sx - w / 2,
            top: y * sy - h / 2,
            width: w,
            height: h,
            transform: `rotate(${rotation}deg)`,
          }}
          onPointerDown={down("move")}
          onPointerMove={move}
          onPointerUp={(e) => void up(e)}
          onPointerCancel={() => {
            drag.current = null;
            setNext({});
          }}
        >
          {(["nw", "ne", "sw", "se"] as const).map((corner) => (
            <CornerHandle
              key={corner}
              screen={{
                x: corner.endsWith("e") ? w : 0,
                y: corner.startsWith("s") ? h : 0,
              }}
              cursor={getResizeCursor({
                angleDeg:
                  rotation + (corner === "nw" || corner === "se" ? 45 : 135),
              })}
              onPointerDown={down(corner)}
              onPointerMove={move}
              onPointerUp={(e) => void up(e)}
            />
          ))}
          <div
            className="absolute h-4 w-px bg-white/75"
            style={{ left: w / 2, top: -16 }}
          />
          <CircleHandle
            screen={{ x: w / 2, y: -22 }}
            cursor="grab"
            onPointerDown={down("rotate")}
            onPointerMove={move}
            onPointerUp={(e) => void up(e)}
          />
        </div>
      )}
      {error && (
        <p
          role="alert"
          className="absolute bottom-0 bg-background text-xs text-destructive"
        >
          {error}
        </p>
      )}
    </div>
  );
}
