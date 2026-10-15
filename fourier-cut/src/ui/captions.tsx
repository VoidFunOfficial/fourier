import { SubtitleRecording } from "./subtitle-recording.tsx";
import { useState, useRef, useEffect } from "react";
import { Button } from "../upstream/opencut/button.tsx";
import { api, token } from "./api.ts";
import type { ProjectView, EditCommand } from "../model/types.ts";
import type { OperationIntent } from "./operation-dialog.tsx";
import {
  parseCaptions,
  captionsSRT,
  type CaptionCue,
} from "../model/captions.ts";
import { transcriptionService } from "../upstream/opencut/transcription/service.ts";
import { TRANSCRIPTION_MODELS } from "../upstream/opencut/transcription/models.ts";
import { buildCaptionChunks } from "../upstream/opencut/transcription/caption.ts";
import type { TranscriptionModelId } from "../upstream/opencut/transcription/types.ts";
export function Captions({
  view,
  selected,
  operate,
  select,
}: {
  view: ProjectView;
  selected: string | undefined;
  operate: (i: OperationIntent) => void;
  select: (key: string) => void;
}) {
  const [busy, setBusy] = useState(false),
    [status, setStatus] = useState(""),
    [error, setError] = useState(""),
    [model, setModel] = useState<TranscriptionModelId>("whisper-tiny"),
    [language, setLanguage] = useState("auto");
  const input = useRef<HTMLInputElement>(null),
    controller = useRef<AbortController | undefined>(undefined),
    generation = useRef(0);
  const current = view.items.find((item) => item.key === selected),
    captions = view.items.filter((item) => item.kind === "subtitle");
  useEffect(
    () => () => {
      generation.current++;
      controller.current?.abort();
      transcriptionService.terminate();
    },
    [],
  );
  const offer = async (cues: CaptionCue[], base = 0) => {
    const font = String(
      view.items.find((item) => item.props.font)?.props.font ??
        (
          await api<{ path: string }>("builtin", {
            revision: view.revision,
            kind: "font",
          })
        ).path,
    );
    operate({
      type: "operation",
      title: "Add captions",
      modes: [
        { value: "at", label: "字幕时间码 · at" },
        { value: "after", label: "引用结束点 · after" },
        { value: "with", label: "引用起点 · with" },
      ],
      references: view.items
        .filter((i) => !i.host)
        .map((i) => ({ id: i.id, label: i.id })),
      build: (mode, reference) => ({
        type: "batch",
        commands: cues.map((cue) => ({
          type: "add",
          parent: ["timeline"],
          mode: mode as "at",
          reference,
          startFrame: base + Math.round(cue.start * view.canvas.fps),
          node: {
            revision: 1,
            tag: "subtitle",
            props: {
              id: `caption-${crypto.randomUUID().slice(0, 8)}`,
              role: "subtitle",
              content: cue.text,
              duration: `${Math.max(1, Math.round(cue.end * view.canvas.fps) - Math.round(cue.start * view.canvas.fps))}f`,
              font,
              fontSize: Math.round(view.canvas.height * 0.05),
              lineHeight: 1.2,
              color: "#ffffff",
              align: "center",
              verticalAlign: "center",
              x: view.canvas.width / 2,
              y: view.canvas.height * 0.86,
              width: view.canvas.width * 0.88,
              height: view.canvas.height * 0.2,
              layer:
                Math.max(
                  0,
                  ...view.items.map((i) => Number(i.props.layer) || 0),
                ) + 1,
            },
            children: [],
          },
        })),
      }),
    });
  };
  const generate = async () => {
    if (!current) return;
    setBusy(true);
    setError("");
    const id = ++generation.current;
    controller.current = new AbortController();
    try {
      setStatus("Preparing audio…");
      const response = await fetch("/api/transcription-audio", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ revision: view.revision, id: current.id }),
        signal: controller.current.signal,
      });
      if (!response.ok) throw new Error((await response.json()).error);
      const result = await transcriptionService.transcribe({
        audioData: new Float32Array(await response.arrayBuffer()),
        modelId: model,
        language: language as "auto",
        onProgress: (p) => {
          if (id === generation.current)
            setStatus(`${p.message ?? p.status} ${Math.round(p.progress)}%`);
        },
      });
      if (id !== generation.current) return;
      const cues = buildCaptionChunks({ segments: result.segments })
        .map((c) => ({
          start: c.startTime,
          end: Math.min(
            c.startTime + c.duration,
            current.durationFrames / view.canvas.fps,
          ),
          text: c.text,
        }))
        .filter((c) => c.end > c.start);
      if (!cues.length) throw new Error("No speech detected");
      await offer(cues, current.startFrame);
    } catch (e) {
      if (id === generation.current) setError((e as Error).message);
    } finally {
      if (id === generation.current) {
        setBusy(false);
        setStatus("");
      }
    }
  };
  const cancel = () => {
    generation.current++;
    controller.current?.abort();
    transcriptionService.terminate();
    setBusy(false);
    setStatus("");
  };
  const exportSRT = () => {
    const text = captionsSRT(
      captions.map((i) => ({
        start: i.startFrame / view.canvas.fps,
        end: i.endFrame / view.canvas.fps,
        text: String(i.props.content),
      })),
    );
    const url = URL.createObjectURL(
      new Blob([text], { type: "application/x-subrip" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = `${view.name}.srt`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <div className="space-y-4 text-xs">
      <input
        hidden
        type="file"
        accept=".srt,.vtt"
        ref={input}
        onChange={async (e) => {
          const file = e.target.files?.[0];
          if (!file) return;
          try {
            setError("");
            await offer(parseCaptions(await file.text()));
          } catch (e) {
            setError((e as Error).message);
          }
          if (input.current) input.current.value = "";
        }}
      />
      <div className="flex gap-2">
        <Button
          size="sm"
          variant="outline"
          onClick={() => input.current?.click()}
          disabled={busy}
        >
          Import subtitles
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={!captions.length}
          onClick={exportSRT}
        >
          Export SRT
        </Button>
      </div>
      {current?.kind === "subtitle" && <SubtitleRecording
        key={`${view.path}:${view.revision}:${current.key}`} view={view} item={current} operate={operate} />}
      <div className="space-y-3 border-y py-4">
        <label className="block">
          Model
          <select
            className="mt-1 w-full rounded-md border bg-background p-2"
            value={model}
            onChange={(e) => setModel(e.target.value as TranscriptionModelId)}
          >
            {TRANSCRIPTION_MODELS.map((m) => (
              <option value={m.id} key={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </label>
        <label className="block">
          Language
          <select
            className="mt-1 w-full rounded-md border bg-background p-2"
            value={language}
            onChange={(e) => setLanguage(e.target.value)}
          >
            {[
              ["auto", "Auto detect"],
              ["zh", "中文"],
              ["en", "English"],
              ["ja", "日本語"],
              ["ko", "한국어"],
              ["es", "Español"],
            ].map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <p className="text-muted-foreground">
          {current && ["video", "audio"].includes(current.kind)
            ? current.id
            : "Select an audio or video clip"}
        </p>
        <Button
          className="w-full"
          disabled={
            busy || !current || !["video", "audio"].includes(current.kind)
          }
          onClick={() => void generate()}
        >
          Generate captions
        </Button>
        <p className="text-muted-foreground">
          首次使用会下载 Whisper 模型，音频在浏览器中处理。
        </p>
        {busy && (
          <div className="space-y-2">
            <p role="status">{status}</p>
            <Button variant="outline" size="sm" onClick={cancel}>
              Cancel
            </Button>
          </div>
        )}
      </div>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <div className="space-y-1">
        {captions.map((c) => (
          <button
            key={c.key}
            onClick={() => select(c.key)}
            className="w-full rounded px-2 py-2 text-left hover:bg-accent"
          >
            <span className="text-muted-foreground">
              {(c.startFrame / view.canvas.fps).toFixed(2)}s
            </span>
            <p className="mt-1">{String(c.props.content)}</p>
          </button>
        ))}
      </div>
    </div>
  );
}
