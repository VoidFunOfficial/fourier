import { Captions } from "./captions.tsx";
import { Effects } from "./effects.tsx";
import type { OperationIntent } from "./operation-dialog.tsx";
import { Memes } from "./memes.tsx";
import { useRef, useState } from "react";
import { HugeiconsIcon } from "@hugeicons/react";
import {
  CloudUploadIcon,
  LeftToRightListDashIcon,
  GridViewIcon,
  SortingOneNineIcon,
} from "@hugeicons/core-free-icons";
import type { ProjectView } from "../model/types.ts";
import { mediaUrl, token, type Asset } from "./api.ts";
import { KindIcon } from "./common.tsx";
import type { TimelineIntent } from "./timeline.tsx";
import { Button } from "../upstream/opencut/button.tsx";
import { Separator } from "../upstream/opencut/separator.tsx";
import { PanelView } from "../upstream/opencut/base-panel.tsx";
import { TabBar } from "../upstream/opencut/tabbar.tsx";
import {
  useAssetsPanelStore,
  tabs,
} from "../upstream/opencut/assets-panel-store.tsx";
import { DraggableItem } from "../upstream/opencut/draggable-item.tsx";

export function Assets({
  assets,
  view,
  selected,
  select,
  intent,
  refresh,
  error,
  operate,
}: {
  assets: Asset[];
  view: ProjectView;
  selected: string | undefined;
  select: (key: string) => void;
  intent: (value: TimelineIntent) => void;
  refresh: () => void;
  error: (value: string) => void;
  operate: (i: OperationIntent) => void;
}) {
  const {
    activeTab: tab,
    mediaViewMode,
    setMediaViewMode,
  } = useAssetsPanelStore();
  const [descending, setDescending] = useState(false);
  const [uploading, setUploading] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    setUploading(true);
    try {
      const form = new FormData();
      form.set("revision", String(view.revision));
      for (const file of Array.from(files)) form.append("files", file);
      const response = await fetch("/api/import-assets", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      });
      if (!response.ok) throw new Error((await response.json()).error);
      refresh();
    } catch (cause) {
      error((cause as Error).message);
    } finally {
      setUploading(false);
      if (input.current) input.current.value = "";
    }
  };
  const mediaTab = ["media", "sounds"].includes(tab);
  const filtered = assets
    .filter((asset) =>
      tab === "sounds"
        ? /\.(wav|mp3|m4a|ogg|flac)$/.test(asset.path)
        : tab === "stickers"
          ? /\.(png|jpe?g|webp|svg|gif)$/.test(asset.path)
          : true,
    )
    .sort((a, b) => (descending ? -1 : 1) * a.name.localeCompare(b.name));
  const nodes = view.items.filter((item) =>
    tab === "captions"
      ? item.kind === "subtitle"
      : ["effects", "transitions", "adjustment"].includes(tab)
        ? ["transform", "shader", "motion"].includes(item.kind)
        : true,
  );
  return (
    <section className="panel bg-background flex h-full rounded-sm border overflow-hidden">
      <TabBar />
      <Separator orientation="vertical" />
      <div className="flex-1 min-w-0 overflow-hidden">
        <input
          ref={input}
          type="file"
          multiple
          hidden
          accept="image/*,video/*,audio/*,.ttf,.otf,.woff,.woff2"
          onChange={(event) => void upload(event.target.files)}
        />
        <PanelView
          title={tab === "media" ? "Assets" : tabs[tab].label}
          contentClassName="h-full"
          actions={
            mediaTab && (
              <div className="flex gap-1.5">
                <Button
                  size="icon"
                  variant="ghost"
                  title="切换素材视图"
                  aria-label="切换素材视图"
                  onClick={() =>
                    setMediaViewMode(mediaViewMode === "grid" ? "list" : "grid")
                  }
                >
                  <HugeiconsIcon
                    icon={
                      mediaViewMode === "grid"
                        ? LeftToRightListDashIcon
                        : GridViewIcon
                    }
                  />
                </Button>
                <Button
                  size="icon"
                  variant="ghost"
                  title="名称排序"
                  aria-label="名称排序"
                  onClick={() => setDescending(!descending)}
                >
                  <HugeiconsIcon icon={SortingOneNineIcon} />
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="gap-1.5"
                  disabled={uploading}
                  onClick={() => input.current?.click()}
                >
                  <HugeiconsIcon icon={CloudUploadIcon} />
                  {uploading ? "…" : "Import"}
                </Button>
              </div>
            )
          }
          onDragOver={(event) => {
            if (event.dataTransfer.types.includes("Files"))
              event.preventDefault();
          }}
          onDrop={(event) => {
            if (event.dataTransfer.files.length) {
              event.preventDefault();
              void upload(event.dataTransfer.files);
            }
          }}
        >
          {tab === "captions" ? (
            <Captions
              view={view}
              selected={selected}
              select={select}
              operate={operate}
            />
          ) : ["effects", "transitions", "adjustment"].includes(tab) ? (
            <Effects
              view={view}
              selected={selected}
              tab={tab}
              operate={operate}
            />
          ) : tab === "stickers" ? (
            <Memes view={view} intent={intent} refresh={refresh} />
          ) : mediaTab ? (
            filtered.length ? (
              <div
                className={
                  mediaViewMode === "grid"
                    ? "grid gap-4"
                    : "flex flex-col gap-1.5"
                }
                style={
                  mediaViewMode === "grid"
                    ? {
                        gridTemplateColumns:
                          "repeat(auto-fill, minmax(88px, 1fr))",
                      }
                    : {}
                }
              >
                {filtered.map((asset) => (
                  <DraggableItem
                    key={asset.path}
                    name={asset.name}
                    containerClassName="w-full"
                    variant={mediaViewMode === "grid" ? "card" : "compact"}
                    dragData={{
                      assetPath: asset.path,
                      assetExtension: asset.extension,
                    }}
                    onAddToTimeline={() =>
                      intent({
                        type: "add",
                        assetPath: asset.path,
                        assetExtension: asset.extension,
                      })
                    }
                    preview={
                      <div className="relative flex size-full items-center justify-center bg-muted">
                        {/\.(png|jpe?g|webp|svg|gif)$/.test(asset.path) ? (
                          <img
                            src={mediaUrl(asset.path)}
                            alt=""
                            className="size-full object-cover"
                            loading="lazy"
                          />
                        ) : (
                          <KindIcon
                            kind={
                              /\.(wav|mp3|m4a|ogg)$/.test(asset.path)
                                ? "audio"
                                : "video"
                            }
                            size={24}
                          />
                        )}
                      </div>
                    }
                  />
                ))}
              </div>
            ) : (
              <button
                className="flex size-full flex-col items-center justify-center gap-3 text-muted-foreground text-sm"
                onClick={() => input.current?.click()}
              >
                <HugeiconsIcon icon={CloudUploadIcon} size={32} />
                Import media
              </button>
            )
          ) : tab === "text" ? (
            <DraggableItem
              name="Default text"
              isDraggable={false}
              shouldShowLabel={false}
              dragData={{ assetPath: "", assetExtension: "" }}
              onAddToTimeline={() => intent({ type: "add" })}
              preview={
                <div className="bg-accent flex size-full items-center justify-center rounded">
                  <span className="text-xs select-none">Default text</span>
                </div>
              }
            />
          ) : (
            <div className="node-tree">
              {nodes.map((item) => (
                <button
                  key={item.key}
                  className={selected === item.key ? "active" : ""}
                  style={{ paddingLeft: 8 + item.depth * 10 }}
                  onClick={() => select(item.key)}
                >
                  <KindIcon kind={item.kind} />
                  <span>
                    {item.id}
                    <small>{item.anchor}</small>
                  </span>
                </button>
              ))}
              {!nodes.length && (
                <div className="flex items-center justify-center p-6 text-xs text-muted-foreground">
                  No elements
                </div>
              )}
            </div>
          )}
        </PanelView>
      </div>
    </section>
  );
}
