# Vendored OpenCut UI

Source: https://github.com/OpenCut-app/OpenCut/tree/classic
Commit: `cf5e79e919144200294fb9fed22a222592a0aeea` (MIT; see LICENSE).

This directory contains UI code copied from a real Git clone. `provenance.json` records source paths and SHA-256 hashes of the upstream files before adaptation.

- `globals.css`: original light/dark/panel tokens, typography, radii, utilities and Tailwind plugins; only explicit Tailwind source discovery was added.
- `button`, `tooltip`, `separator`, `dropdown-menu`, `select`, `slider`, `aspect-ratio`, `resizable`, `utils`, `icons-*`: original components, with local import paths. Separator uses the same Radix primitive from the aggregate package. Dropdown/Select omit OpenCut's shortcut-store hook.
- `tabbar`, `assets-panel-store`, `base-panel`: original asset rail, UI-only view preferences, and panel shell.
- `draggable-item`: original cards/list/drag overlay; callbacks and drag payload connect to Fourier; accessible add labels were added.
- `editor-layout`: desktop JSX/classes from `app/editor/[project_id]/page.tsx`; panels are injected and sizes persist locally. Classic's desktop-only gate is replaced by mobile panel tabs.
- `editor-header`: header JSX/classes and project icon from `components/editor/editor-header.tsx`; local open/save/export actions replace OpenCut services and next/router.
- `editable-timecode`: original control; `timecode.ts` supplies integer-frame formatting/parsing instead of importing WASM.
- `ruler-utils`, `scale`, `timeline-ruler`: ruler presentation adapted to Fourier integer-frame projection, without OpenCut ticks or timeline storage.
- `use-mobile`: responsive hook from the main branch (`e668010778568641babef2cc40be4703ae6916d6`).
- `context-menu`, `popover`, `tabs`, `input`, `switch`, `radio-group`, `checkbox`, `section`, `number-field`, `color-picker`: original UI controls, with local imports and strict TypeScript adaptations.
- `keyframe-toggle`, `bezier-graph`, `handle-primitives`: original keyframe/curve/canvas controls, wired to Fourier channels and geometry.
- `transcription/`: original model/language lists, caption chunking, browser worker and service; the worker uses local bundled WASM, while the service adds cancellation/error cleanup. No OpenCut timeline/storage code is imported.
- `../../ui/export.tsx`: original gradient Export trigger markup and original popover/section controls; settings are implemented by the native Fourier rendering pipeline.
- `inter.woff2`: Inter Latin variable font from `@fontsource-variable/inter` under SIL OFL, included as `INTER-LICENSE`.

In `../../ui`, assets use these components directly. Preview retains the original `preview/components/index.tsx` shell and `toolbar.tsx` layout; properties use the original vertical tab rail; timeline uses the original panel/toolbar/track label dimensions and palette. Fourier-only mode selection and source properties use the same theme tokens. OpenCut's editor model, WASM, engine and account/storage services are not included.
