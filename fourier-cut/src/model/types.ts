import type { TransformNode } from "@fourier-video/render-engine";
import type { AuthorElementWireV1 } from "@fourier-video/core/artifact";
import type { NodePath } from "../author/patches.ts";

export type PlacementMode =
  | "preserve"
  | "at"
  | "after"
  | "with"
  | "group-offset";
export type EditCommand =
  | AdvancedEditCommand
  | {
      type: "move";
      path: NodePath;
      startFrame: number;
      mode: PlacementMode;
      reference?: string;
    }
  | {
      type: "resize";
      path: NodePath;
      durationFrames: number;
      mode: "preserve" | "at";
    }
  | {
      type: "add";
      parent: NodePath;
      before?: string;
      node: AuthorElementWireV1;
      startFrame: number;
      mode: Exclude<PlacementMode, "preserve">;
      reference?: string;
    }
  | {
      type: "delete";
      path: NodePath;
      mode: "freeze" | "reconnect";
      reference?: string;
    }
  | { type: "properties"; path: NodePath; values: Record<string, unknown> };

export type AdvancedEditCommand =
  | {
      type: "split";
      path: NodePath;
      frame: number;
      mode: "preserve" | "at";
      keep?: "both" | "left" | "right";
    }
  | {
      type: "duplicate";
      paths: NodePath[];
      startFrame: number;
      mode: Exclude<PlacementMode, "preserve">;
      reference?: string;
    }
  | {
      type: "paste";
      clips: ClipboardClip[];
      sourcePath: string;
      startFrame: number;
      mode: Exclude<PlacementMode, "preserve">;
      reference?: string;
    }
  | { type: "group"; paths: NodePath[]; mode: "parallel" | "sequence" }
  | { type: "ungroup"; path: NodePath; mode: "at" }
  | {
      type: "project";
      values?: Record<string, unknown>;
      canvas?: Record<string, unknown>;
    }
  | { type: "rename"; path: NodePath; id: string }
  | {
      type: "modifier";
      path: NodePath;
      node: AuthorElementWireV1;
      mode: "at" | "after" | "with";
      localFrame: number;
      reference?: string;
    }
  | {
      type: "keyframe";
      path: NodePath;
      frame: number;
      channel: string;
      value?: number;
      remove?: boolean;
      easing?: string;
    }
  | {
      type: "batch";
      sequential?: boolean;
      commands: Exclude<EditCommand, { type: "batch" }>[];
    };

export interface ClipboardClip {
  node: AuthorElementWireV1;
  startFrame: number;
  durationFrames: number;
}

export interface TimelineItem {
  key: string;
  path: NodePath;
  parent: NodePath;
  id: string;
  kind: string;
  props: Readonly<Record<string, unknown>>;
  startFrame: number;
  endFrame: number;
  durationFrames: number;
  localStartFrame: number;
  enabled: boolean;
  resolved: boolean;
  depth: number;
  group?: { id: string; mode: "sequence" | "parallel" };
  host?: string;
  anchor: string;
  visual?: {
    x: number;
    y: number;
    width: number;
    height: number;
    rotation: number;
    opacity: number;
    modifiers: TransformNode[];
  };
}

export interface ProjectView {
  revision: number;
  name: string;
  path: string;
  canvas: {
    width: number;
    height: number;
    fps: number;
    fpsSource: string;
    background: string;
  };
  totalFrames: number;
  items: TimelineItem[];
  dirty: boolean;
  canUndo: boolean;
  canRedo: boolean;
}

export interface Impact {
  id: string;
  kind: "added" | "removed" | "changed";
  before?: { start: number; end: number };
  after?: { start: number; end: number };
  anchor: string;
}

export interface EditPreview {
  token: string;
  revision: number;
  impacts: Impact[];
  totalFrames: number;
}
