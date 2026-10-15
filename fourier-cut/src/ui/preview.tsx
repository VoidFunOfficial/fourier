import { CanvasSelection } from "./canvas-selection.tsx";
import type { EditCommand, TimelineItem } from "../model/types.ts";
import { EditableTimecode } from "../upstream/opencut/editable-timecode.tsx";
import { formatTimecode } from "../upstream/opencut/timecode.ts";
import { Button } from "../upstream/opencut/button.tsx";
import {
  Select,
  SelectContent,
  SelectTrigger,
  SelectItem,
  SelectSeparator,
} from "../upstream/opencut/select.tsx";
import { HugeiconsIcon } from "@hugeicons/react";
import {
  PlayIcon,
  PauseIcon,
  FullScreenIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";
import {
  Play,
  Pause,
  SkipBack,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Maximize2,
  Volume2,
} from "lucide-react";
import type { ProjectView } from "../model/types.ts";
import { token, videoUrl } from "./api.ts";
import { IconButton, timecode } from "./common.tsx";

export function Preview({
  view,
  frame,
  seek,
  render,
  proxy,
  working,
  selected,
  apply,
}: {
  view: ProjectView;
  frame: number;
  seek: (frame: number) => void;
  render: () => void;
  proxy: string | undefined;
  working: boolean;
  selected: TimelineItem | undefined;
  apply: (c: EditCommand) => Promise<void>;
}) {
  const [image, setImage] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [playing, setPlaying] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const imageUrl = useRef("");
  const playbackFrame = useRef(-1);
  const [zoom, setZoom] = useState("fit");
  useEffect(() => {
    if (proxy) {
      setError("");
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    let disposed = false;
    const timer = setTimeout(() => {
      setLoading(true);
      setError("");
      void fetch(`/api/frame?frame=${frame}&revision=${view.revision}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      })
        .then(async (response) => {
          if (!response.ok) throw new Error((await response.json()).error);
          const blob = await response.blob();
          if (disposed) return;
          const url = URL.createObjectURL(blob);
          URL.revokeObjectURL(imageUrl.current);
          imageUrl.current = url;
          setImage(url);
        })
        .catch((cause: unknown) => {
          if (!disposed) setError((cause as Error).message);
        })
        .finally(() => {
          if (!disposed) setLoading(false);
        });
    }, 140);
    return () => {
      disposed = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [view.path, view.revision, frame, proxy]);
  useEffect(() => () => URL.revokeObjectURL(imageUrl.current), []);
  useEffect(() => {
    if (proxy && video.current && frame !== playbackFrame.current)
      video.current.currentTime = frame / view.canvas.fps;
  }, [frame, proxy, view.canvas.fps]);
  useEffect(() => {
    setPlaying(false);
    playbackFrame.current = -1;
  }, [view.revision, proxy]);
  const play = () => {
    if (!proxy) {
      render();
      return;
    }
    if (!video.current) return;
    if (video.current.paused) {
      if (video.current.ended) video.current.currentTime = 0;
      void video.current.play();
    } else video.current.pause();
  };
  useEffect(() => {
    if (!playing || !video.current) return;
    let raf = 0;
    const tick = () => {
      const next = Math.min(
        view.totalFrames - 1,
        Math.floor((video.current?.currentTime ?? 0) * view.canvas.fps),
      );
      playbackFrame.current = next;
      seek(next);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, view.totalFrames, view.canvas.fps, seek]);
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (
        (event.target as HTMLElement).closest(
          'input,textarea,select,dialog,[role="dialog"],[contenteditable="true"]',
        ) ||
        event.metaKey ||
        event.ctrlKey
      )
        return;
      const key = event.key.toLowerCase();
      if (key === " " || key === "k") {
        event.preventDefault();
        play();
      } else if (key === "home" || key === "enter") {
        event.preventDefault();
        seek(0);
      } else if (key === "end") {
        event.preventDefault();
        seek(view.totalFrames - 1);
      } else if (key === "j" || key === "l") {
        event.preventDefault();
        seek(frame + (key === "l" ? 1 : -1) * Math.round(view.canvas.fps));
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  });
  return (
    <section className="panel bg-background relative flex size-full min-h-0 min-w-0 flex-col rounded-sm border">
      <div className="flex min-h-0 min-w-0 flex-1 p-2 pb-0">
        <div ref={stage} className="preview-stage">
          <div
            className="preview-canvas"
            style={
              {
                aspectRatio: `${view.canvas.width}/${view.canvas.height}`,
                background: view.canvas.background,
                "--ratio": view.canvas.width / view.canvas.height,
                transform:
                  zoom === "fit" ? undefined : `scale(${Number(zoom) / 100})`,
              } as React.CSSProperties
            }
          >
            {proxy ? (
              <video
                ref={video}
                src={videoUrl(proxy)}
                playsInline
                preload="auto"
                onPlay={() => setPlaying(true)}
                onPause={() => setPlaying(false)}
                onEnded={() => setPlaying(false)}
                onError={() => setError("浏览器无法播放此预览")}
              />
            ) : image ? (
              <img src={image} alt="Fourier 工程当前帧" />
            ) : (
              <div className="flex size-full items-center justify-center">
                <Loader2 size={16} className="spin" />
              </div>
            )}
            {!playing && (
              <CanvasSelection
                view={view}
                item={selected}
                frame={frame}
                apply={apply}
              />
            )}
            {loading && !error && (
              <div className="preview-loading">
                <Loader2 size={13} className="spin" />
              </div>
            )}
            {error && (
              <div className="preview-error" role="alert">
                {error}
              </div>
            )}
          </div>
        </div>
      </div>
      <div className="preview-controls grid grid-cols-[1fr_auto_1fr] items-center pb-3 pt-5 px-5">
        <div className="flex items-center">
          <EditableTimecode
            time={frame}
            duration={view.totalFrames}
            fps={view.canvas.fps}
            onTimeChange={({ time }) => seek(time)}
            className="text-center"
          />
          <span className="text-muted-foreground px-2 font-mono text-xs">
            /
          </span>
          <span className="text-muted-foreground font-mono text-xs">
            {formatTimecode({ time: view.totalFrames, rate: view.canvas.fps })}
          </span>
        </div>
        <Button
          variant="text"
          size="icon"
          aria-label={playing ? "暂停" : "播放预览"}
          disabled={working}
          onClick={play}
        >
          {working ? (
            <Loader2 size={16} className="spin" />
          ) : (
            <HugeiconsIcon icon={playing ? PauseIcon : PlayIcon} />
          )}
        </Button>
        <div className="justify-self-end flex items-center gap-2.5">
          <Select value={zoom} onValueChange={setZoom}>
            <SelectTrigger aria-label="画面缩放" className="tabular-nums">
              {zoom === "fit" ? "Fit" : `${zoom}%`}
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="fit">Fit</SelectItem>
              <SelectSeparator />
              {[25, 50, 75, 100, 150, 200].map((preset) => (
                <SelectItem key={preset} value={String(preset)}>
                  {preset}%
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <div className="h-4 w-px bg-border" />
          <Button
            variant="text"
            aria-label="全屏预览"
            onClick={() => void stage.current?.requestFullscreen?.()}
          >
            <HugeiconsIcon icon={FullScreenIcon} />
          </Button>
        </div>
      </div>
    </section>
  );
}
