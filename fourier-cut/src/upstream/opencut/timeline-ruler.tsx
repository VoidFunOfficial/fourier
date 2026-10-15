// Visible tick rendering adapted from OpenCut classic timeline-ruler / timeline-tick (MIT).
// Coordinates are an integer-frame projection; no OpenCut time model or WASM is used.
import { getRulerConfig, shouldShowLabel, formatRulerLabel } from "./ruler-utils.ts";
export function TimelineRuler({ fps, zoom, width, scrollLeft, viewportWidth, frame, seek }: { fps: number; zoom: number; width: number; scrollLeft: number; viewportWidth: number; frame: number; seek: (frame: number) => void }) {
  const pixelsPerSecond = 50 * zoom;
  const { labelIntervalSeconds, tickIntervalSeconds } = getRulerConfig({ zoomLevel: zoom, fps });
  const start = Math.max(0, Math.floor((scrollLeft - 200) / pixelsPerSecond / tickIntervalSeconds));
  const end = Math.min(Math.ceil(width / pixelsPerSecond / tickIntervalSeconds), Math.ceil((scrollLeft + viewportWidth + 200) / pixelsPerSecond / tickIntervalSeconds));
  return <div className="timeline-ruler" role="slider" tabIndex={0} aria-label="时间标尺" aria-valuemin={0} aria-valuemax={Math.round(width / pixelsPerSecond * fps)} aria-valuenow={frame}
    onKeyDown={(event) => { if (event.key === "ArrowLeft" || event.key === "ArrowRight") { event.preventDefault(); seek(frame + (event.key === "ArrowRight" ? 1 : -1)); } }}
    onPointerDown={(event) => { const rect = event.currentTarget.getBoundingClientRect(); seek(Math.round((event.clientX - rect.left) / pixelsPerSecond * fps)); }} style={{ width }}>
    {Array.from({ length: Math.max(0, end - start + 1) }, (_, i) => { const time = (start + i) * tickIntervalSeconds; const label = shouldShowLabel({ time, labelIntervalSeconds }); return <span key={start + i} className={label ? "ruler-label" : "ruler-tick"} style={{ left: time * pixelsPerSecond }}>{label ? formatRulerLabel({ timeInSeconds: time, fps }) : ""}</span>; })}
  </div>;
}
