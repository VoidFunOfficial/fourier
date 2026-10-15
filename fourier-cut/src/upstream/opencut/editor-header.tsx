import {Export,type ExportOptions} from "../../ui/export.tsx";
// OpenCut classic components/editor/editor-header.tsx: original header markup/classes.
// Project actions are local Fourier commands; remote feedback/account links are omitted.
import { useState } from "react";
import { HugeiconsIcon } from "@hugeicons/react";
import { Sun03Icon, Folder03Icon, FloppyDiskIcon, ArrowDown01Icon } from "@hugeicons/core-free-icons";
import { Button } from "./button.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./dropdown-menu.tsx";

export function EditorHeader({ name, dirty, busy, canSave, open, save, render, rendering }: { name: string; dirty: boolean; busy: boolean; canSave: boolean; open: () => void; save: () => void; render: (options:ExportOptions) => void; rendering: boolean }) {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains("dark"));
  return <header className="bg-background flex h-[3.4rem] shrink-0 items-center justify-between px-3 pt-0.5">
    <div className="flex min-w-0 items-center gap-1">
      <DropdownMenu><DropdownMenuTrigger asChild><Button variant="ghost" size="icon" className="p-1 rounded-sm size-8" aria-label="工程菜单"><svg className="size-5" width="32" height="32" viewBox="0 0 32 32" fill="none"><path d="M32 9.37305V22.627L22.627 32H9.37305L0 22.627V9.37305L9.37305 0H22.627L32 9.37305ZM8 8V24H24V8H8Z" fill="currentColor"/></svg></Button></DropdownMenuTrigger><DropdownMenuContent align="start" className="z-100 w-44"><DropdownMenuItem onClick={open} icon={<HugeiconsIcon icon={Folder03Icon}/>}>打开工程</DropdownMenuItem><DropdownMenuItem disabled={!canSave || busy} onClick={save} icon={<HugeiconsIcon icon={FloppyDiskIcon}/>}>保存工程 <span className="ml-auto text-muted-foreground text-xs">⌘S</span></DropdownMenuItem></DropdownMenuContent></DropdownMenu>
      <button onClick={open} className="text-[0.9rem] h-8 px-2 py-1 rounded-sm bg-transparent outline-none cursor-pointer hover:bg-accent hover:text-accent-foreground truncate" title={name}>{name}{dirty && <span className="ml-2 text-primary" aria-label="未保存">•</span>}</button>
    </div>
    <nav className="flex shrink-0 items-center gap-2">
      <Button variant="ghost" size="sm" disabled={!canSave || busy} onClick={save}>保存</Button>
      <Export enabled={!!name} busy={rendering} render={render}/>
      <Button size="icon" variant="ghost" className="size-8" aria-label={dark ? "浅色主题" : "深色主题"} onClick={() => { const next = !dark; document.documentElement.classList.toggle("dark", next); localStorage.setItem("fourier-cut-theme", next ? "dark" : "light"); setDark(next); }}><HugeiconsIcon icon={Sun03Icon} className="!size-[1.1rem]"/></Button>
    </nav>
  </header>;
}
