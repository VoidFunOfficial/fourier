import { Button } from "../upstream/opencut/button.tsx";
import {
  useEffect,
  useRef,
  type ReactNode,
  type ButtonHTMLAttributes,
} from "react";
import {
  X,
  Image,
  Type,
  Film,
  Music2,
  Layers,
  Box,
  Sparkles,
  Move,
  Code2,
} from "lucide-react";
export function IconButton({
  label,
  children,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  label: string;
  children: ReactNode;
}) {
  return (
    <Button
      variant="ghost"
      size="icon"
      className="icon-button"
      title={label}
      aria-label={label}
      {...props}
    >
      {children}
    </Button>
  );
}
export function KindIcon({ kind, size = 16 }: { kind: string; size?: number }) {
  const Icon =
    (
      {
        image: Image,
        video: Film,
        audio: Music2,
        text: Type,
        subtitle: Type,
        group: Layers,
        scene: Box,
        template: Box,
        motion: Sparkles,
        shader: Sparkles,
        transform: Move,
      } as Record<string, typeof Image>
    )[kind] ?? Code2;
  return <Icon size={size} />;
}
export function Dialog({
  title,
  children,
  close,
  wide = false,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      className={`dialog ${wide ? "dialog-wide" : ""}`}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div className="dialog-heading">
        <h2>{title}</h2>
        <IconButton label="关闭" onClick={close}>
          <X size={18} />
        </IconButton>
      </div>
      {children}
    </dialog>
  );
}
export function timecode(frame: number, fps: number): string {
  const seconds = Math.floor(frame / fps);
  const frames = Math.floor(frame - seconds * fps);
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}:${String(frames).padStart(2, "0")}`;
}
