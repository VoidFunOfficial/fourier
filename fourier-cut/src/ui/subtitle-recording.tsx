import { useEffect, useRef, useState } from "react";
import { Button } from "../upstream/opencut/button.tsx";
import { mediaUrl, token } from "./api.ts";
import type { ProjectView, TimelineItem } from "../model/types.ts";
import type { OperationIntent } from "./operation-dialog.tsx";

/** Mounted per project revision/selection so a late microphone response cannot attach to another clip. */
export function SubtitleRecording({ view, item, operate }: {
  view: ProjectView; item: TimelineItem; operate: (intent: OperationIntent) => void;
}) {
  const [phase, setPhase] = useState<"idle" | "requesting" | "recording" | "uploading">("idle");
  const [error, setError] = useState("");
  const [draft, setDraft] = useState<File>();
  const [draftUrl, setDraftUrl] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const recorder = useRef<MediaRecorder | undefined>(undefined);
  const stream = useRef<MediaStream | undefined>(undefined);
  const alive = useRef(true);
  const controller = useRef<AbortController | undefined>(undefined);
  const enabled = item.props.record === true;
  const source = typeof item.props.recordSrc === "string" ? item.props.recordSrc : "";
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      controller.current?.abort();
      if (recorder.current?.state === "recording") recorder.current.stop();
      stream.current?.getTracks().forEach(track => track.stop());
    };
  }, []);
  useEffect(() => {
    if (!draft) { setDraftUrl(""); return; }
    const url = URL.createObjectURL(draft);
    setDraftUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [draft]);
  const edit = (values: Record<string, unknown>, title: string) => operate({
    type: "operation", title,
    modes: [{ value: "preserve", label: "保留字幕起点，按配音时长自动对齐" }],
    build: () => ({ type: "properties", path: item.path, values }),
  });
  const start = async () => {
    setError(""); setPhase("requesting");
    let acquired: MediaStream | undefined;
    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined")
        throw new Error("当前浏览器不能录音，请使用 localhost 或 HTTPS，或导入配音文件。");
      acquired = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!alive.current) { acquired.getTracks().forEach(track => track.stop()); return; }
      stream.current = acquired;
      const mimeType = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus"]
        .find(type => MediaRecorder.isTypeSupported(type));
      const next = new MediaRecorder(acquired, mimeType ? { mimeType } : undefined);
      recorder.current = next;
      const chunks: Blob[] = [];
      let failed = false;
      next.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
      next.onerror = () => {
        failed = true;
        acquired?.getTracks().forEach(track => track.stop());
        if (alive.current) { setError("录音失败，请重试或导入配音。"); setPhase("idle"); }
      };
      next.onstop = () => {
        acquired?.getTracks().forEach(track => track.stop());
        if (!alive.current || failed) return;
        setPhase("idle");
        const type = next.mimeType || chunks[0]?.type || "audio/webm";
        const extension = type.includes("mp4") ? "m4a" : type.includes("ogg") ? "ogg" : "webm";
        const file = new File(chunks, `recording.${extension}`, { type });
        if (!file.size) { setError("没有录到声音，请重新录音。"); return; }
        setDraft(file);
      };
      next.start();
      setPhase("recording");
    } catch (cause) {
      acquired?.getTracks().forEach(track => track.stop());
      if (alive.current) { setPhase("idle"); setError((cause as Error).message); }
    }
  };
  const upload = async () => {
    if (!draft) return;
    setPhase("uploading"); setError("");
    controller.current = new AbortController();
    try {
      const form = new FormData();
      form.set("revision", String(view.revision)); form.set("files", draft);
      const response = await fetch("/api/import-assets", {
        method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form,
        signal: controller.current.signal,
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      if (alive.current) edit({ record: true, recordSrc: result.paths[0] }, "应用字幕配音");
    } catch (cause) {
      if (alive.current) setError((cause as Error).message);
    } finally { if (alive.current) setPhase("idle"); }
  };
  return <section className="space-y-3 border-y py-4" aria-label="字幕配音">
    <p>{String(item.props.content)}</p>
    <label className="flex items-center gap-2">
      <input type="checkbox" checked={enabled} disabled={phase !== "idle" || !!item.props.tts}
        onChange={event => edit({ record: event.target.checked }, "字幕配音设置")} />
      配音 / 录音
    </label>
    {item.props.tts ? <p>该字幕正在使用 TTS，移除 TTS 后可启用录音。</p> : null}
    {enabled && <>
      <p className="text-muted-foreground">配音从字幕起点播放，字幕时长及 after / 顺序组中的后续片段自动跟随。</p>
      {!source && <p role="status">尚无配音，合成时此字幕保持静音。</p>}
      {source && <audio controls src={mediaUrl(source)} className="w-full" />}
      <input hidden ref={input} type="file" accept="audio/*,.webm,.mp4" onChange={event => {
        const file = event.target.files?.[0]; if (file) { setDraft(file); setError(""); }
        event.target.value = "";
      }} />
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={phase !== "idle"} onClick={() => input.current?.click()}>导入配音</Button>
        <Button size="sm" disabled={phase !== "idle" && phase !== "recording"} onClick={() => {
          if (phase === "recording") { recorder.current?.stop(); stream.current?.getTracks().forEach(track => track.stop()); }
          else void start();
        }}>{phase === "recording" ? "停止录音" : phase === "requesting" ? "等待麦克风…" : "开始录音"}</Button>
        {source && <Button size="sm" variant="ghost" disabled={phase !== "idle"} onClick={() => edit({ recordSrc: "" }, "移除字幕配音")}>移除配音</Button>}
      </div>
      {phase === "recording" && <p role="status">正在录音…</p>}
      {draft && <div className="space-y-2">
        <p>{draft.name}</p><audio controls src={draftUrl} className="w-full" />
        <Button size="sm" disabled={phase !== "idle"} onClick={() => void upload()}>应用并自动对齐</Button>
        <Button size="sm" variant="ghost" disabled={phase !== "idle"} onClick={() => setDraft(undefined)}>丢弃</Button>
      </div>}
    </>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
  </section>;
}
