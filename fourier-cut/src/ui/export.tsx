// OpenCut original export trigger markup, with Fourier render options.
import { useState } from "react";
import { HugeiconsIcon } from "@hugeicons/react";
import { TransitionTopIcon } from "@hugeicons/core-free-icons";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "../upstream/opencut/popover.tsx";
import { Button } from "../upstream/opencut/button.tsx";
import {
  RadioGroup,
  RadioGroupItem,
} from "../upstream/opencut/radio-group.tsx";
import { Checkbox } from "../upstream/opencut/checkbox.tsx";
import {
  Section,
  SectionHeader,
  SectionTitle,
  SectionContent,
} from "../upstream/opencut/section.tsx";
import { cn } from "../upstream/opencut/utils.ts";
export interface ExportOptions {
  format: "mp4" | "webm";
  quality: "low" | "medium" | "high" | "very_high";
  audio: boolean;
}
export function Export({
  enabled,
  busy,
  render,
}: {
  enabled: boolean;
  busy: boolean;
  render: (o: ExportOptions) => void;
}) {
  const [isExportPopoverOpen, setIsExportPopoverOpen] = useState(false),
    [format, setFormat] = useState<"mp4" | "webm">("mp4"),
    [quality, setQuality] = useState<ExportOptions["quality"]>("high"),
    [audio, setAudio] = useState(true);
  return (
    <Popover open={isExportPopoverOpen} onOpenChange={setIsExportPopoverOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            "flex items-center gap-1.5 rounded-md bg-[#38BDF8] px-[0.12rem] py-[0.12rem] text-white",
            enabled ? "cursor-pointer" : "cursor-not-allowed opacity-50",
          )}
          onClick={enabled ? () => setIsExportPopoverOpen(true) : undefined}
          disabled={!enabled}
          onKeyDown={(event) => {
            if (enabled && (event.key === "Enter" || event.key === " ")) {
              event.preventDefault();
              setIsExportPopoverOpen(true);
            }
          }}
        >
          <div className="relative flex items-center gap-1.5 rounded-[0.6rem] bg-linear-270 from-[#2567EC] to-[#37B6F7] px-4 py-1 shadow-[0_1px_3px_0px_rgba(0,0,0,0.65)]">
            <HugeiconsIcon icon={TransitionTopIcon} className="z-50 size-3.5" />
            <span className="z-50 text-[0.875rem]">Export</span>
            <div className="absolute top-0 left-0 z-10 flex size-full items-center justify-center rounded-[0.6rem] bg-linear-to-t from-white/0 to-white/50">
              <div className="absolute top-[0.08rem] z-50 h-[calc(100%-2px)] w-[calc(100%-2px)] rounded-[0.6rem] bg-linear-270 from-[#2567EC] to-[#37B6F7]"></div>
            </div>
          </div>
        </button>
      </PopoverTrigger>
      <PopoverContent className="bg-background mr-4 flex w-80 max-w-[calc(100vw-24px)] flex-col p-0">
        <div className="flex items-center justify-between p-3 border-b">
          <h3 className="font-medium text-sm">Export project</h3>
        </div>
        <Section collapsible defaultOpen>
          <SectionHeader>
            <SectionTitle>Format</SectionTitle>
          </SectionHeader>
          <SectionContent>
            <RadioGroup
              value={format}
              onValueChange={(v) => setFormat(v as "mp4" | "webm")}
            >
              {[
                ["mp4", "MP4 (H.264)"],
                ["webm", "WebM (VP9)"],
              ].map(([id, label]) => (
                <label key={id} className="flex items-center gap-2 text-xs">
                  <RadioGroupItem value={id!} />
                  {label}
                </label>
              ))}
            </RadioGroup>
          </SectionContent>
        </Section>
        <Section collapsible defaultOpen>
          <SectionHeader>
            <SectionTitle>Quality</SectionTitle>
          </SectionHeader>
          <SectionContent>
            <RadioGroup
              value={quality}
              onValueChange={(v) => setQuality(v as ExportOptions["quality"])}
            >
              {[
                ["low", "Low — Smallest file size"],
                ["medium", "Medium — Balanced"],
                ["high", "High — Recommended"],
                ["very_high", "Very high — Largest file size"],
              ].map(([id, label]) => (
                <label key={id} className="flex items-center gap-2 text-xs">
                  <RadioGroupItem value={id!} />
                  {label}
                </label>
              ))}
            </RadioGroup>
          </SectionContent>
        </Section>
        <Section>
          <SectionHeader>
            <SectionTitle>Audio</SectionTitle>
          </SectionHeader>
          <SectionContent>
            <label className="flex items-center gap-2 text-xs">
              <Checkbox
                checked={audio}
                onCheckedChange={(v) => setAudio(v === true)}
              />
              Include audio
            </label>
          </SectionContent>
        </Section>
        <div className="p-3">
          <Button
            className="w-full"
            disabled={busy}
            onClick={() => {
              render({ format, quality, audio });
              setIsExportPopoverOpen(false);
            }}
          >
            {busy ? "Exporting…" : "Export video"}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
