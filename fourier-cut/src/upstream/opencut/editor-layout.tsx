// OpenCut classic editor/[project_id]/page.tsx at cf5e79e.
// Original desktop layout/classes; injected Fourier panels replace EditorProvider.
import { useState, type ReactNode } from "react";
import { useIsMobile } from "./use-mobile.ts";
import { ResizablePanel, ResizablePanelGroup, ResizableHandle } from "./resizable.tsx";
import { Button } from "./button.tsx";

export function EditorLayout({ assets, preview, properties, timeline }: { assets: ReactNode; preview: ReactNode; properties: ReactNode; timeline: ReactNode }) {
  const mobile = useIsMobile();
  const [tab, setTab] = useState("timeline");
  if (mobile) return <div className="mobile-editor"><div className="mobile-preview">{preview}</div><nav className="flex gap-1 px-3" aria-label="编辑面板">{[["assets", "素材"], ["timeline", "时间线"], ["properties", "属性"]].map(([key, label]) => <Button key={key} variant={tab === key ? "secondary" : "ghost"} size="sm" className="flex-1" aria-pressed={tab === key} onClick={() => setTab(key!)}>{label}</Button>)}</nav><div className="mobile-content">{tab === "assets" ? assets : tab === "properties" ? properties : timeline}</div></div>;
  return <ResizablePanelGroup direction="vertical" className="size-full gap-[0.18rem]" autoSaveId="fourier-cut-vertical-v2">
    <ResizablePanel defaultSize={50} minSize={30} maxSize={85} className="min-h-0"><ResizablePanelGroup direction="horizontal" className="size-full gap-[0.19rem] px-3" autoSaveId="fourier-cut-horizontal-v2">
      <ResizablePanel defaultSize={25} minSize={15} maxSize={40} className="min-w-0">{assets}</ResizablePanel>
      <ResizableHandle withHandle />
      <ResizablePanel defaultSize={50} minSize={30} className="min-h-0 min-w-0 flex-1">{preview}</ResizablePanel>
      <ResizableHandle withHandle />
      <ResizablePanel defaultSize={25} minSize={15} maxSize={40} className="min-w-0">{properties}</ResizablePanel>
    </ResizablePanelGroup></ResizablePanel>
    <ResizableHandle withHandle />
    <ResizablePanel defaultSize={50} minSize={15} maxSize={70} className="min-h-0 px-3 pb-3">{timeline}</ResizablePanel>
  </ResizablePanelGroup>;
}
