import { useState } from "react";
import { NumberField } from "../upstream/opencut/number-field.tsx";
import { ColorPicker } from "../upstream/opencut/color-picker.tsx";
import { Button } from "../upstream/opencut/button.tsx";
import { Input } from "../upstream/opencut/input.tsx";
import {
  Section,
  SectionContent,
  SectionHeader,
  SectionTitle,
} from "../upstream/opencut/section.tsx";
import type { ProjectView, EditCommand } from "../model/types.ts";
export function ProjectSettings({
  view,
  apply,
  busy,
}: {
  view: ProjectView;
  apply: (c: EditCommand) => Promise<void>;
  busy: boolean;
}) {
  const [name, setName] = useState(view.name),
    [canvas, setCanvas] = useState(view.canvas),
    [error, setError] = useState("");
  return (
    <section className="panel bg-background h-full overflow-y-auto rounded-sm border">
      <Section>
        <SectionHeader>
          <SectionTitle>Project settings</SectionTitle>
        </SectionHeader>
        <SectionContent className="space-y-4">
          <label className="text-xs">
            Name
            <Input
              aria-label="工程名称"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label className="text-xs">
            Aspect ratio
            <select
              className="block w-full rounded-md border bg-background p-2 mt-1"
              aria-label="画布比例"
              value="custom"
              onChange={(e) => {
                const [width, height] = e.target.value.split("x").map(Number);
                if (width && height)
                  setCanvas((v) => ({ ...v, width, height }));
              }}
            >
              <option value="custom">Custom</option>
              <option value="1920x1080">16:9 · 1920 × 1080</option>
              <option value="1080x1920">9:16 · 1080 × 1920</option>
              <option value="1080x1080">1:1 · 1080 × 1080</option>
              <option value="1280x720">16:9 · 1280 × 720</option>
            </select>
          </label>
          <div className="grid grid-cols-2 gap-2">
            {(["width", "height", "fps"] as const).map((key) => (
              <label className="text-xs" key={key}>
                {key}
                <NumberField
                  aria-label={`画布 ${key}`}
                  value={canvas[key]}
                  onChange={(e) =>
                    setCanvas((v) => ({ ...v, [key]: Number(e.target.value) }))
                  }
                  onScrub={(value) =>
                    setCanvas((v) => ({ ...v, [key]: value }))
                  }
                />
              </label>
            ))}
          </div>
          <label className="text-xs block">
            Background
            <ColorPicker
              value={canvas.background.replace(/^#/, "")}
              onChange={(color) =>
                setCanvas((v) => ({ ...v, background: `#${color}` }))
              }
            />
          </label>
          <Button
            className="w-full"
            disabled={busy}
            onClick={async () => {
              try {
                await apply({
                  type: "project",
                  values: { id: name },
                  canvas: {
                    width: canvas.width,
                    height: canvas.height,
                    fps: canvas.fps,
                    background: canvas.background,
                  },
                });
              } catch (e) {
                setError((e as Error).message);
              }
            }}
          >
            Apply
          </Button>
          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}
        </SectionContent>
      </Section>
    </section>
  );
}
