import { useEffect, useState } from "react";
import { Search, Loader2, Plus, ExternalLink } from "lucide-react";
import { Input } from "../upstream/opencut/input.tsx";
import { Button } from "../upstream/opencut/button.tsx";
import { api, token } from "./api.ts";
import type { MemeResult, MemeSearchResponse } from "../server/memes.ts";
import type { ProjectView } from "../model/types.ts";
import type { TimelineIntent } from "./timeline.tsx";
import { Dialog } from "./common.tsx";
const image = (key: string, full = false) =>
  `/api/memes/image?key=${encodeURIComponent(key)}&token=${token}${full ? "&full=1" : ""}`;
export function Memes({
  view,
  intent,
  refresh,
}: {
  view: ProjectView;
  intent: (i: TimelineIntent) => void;
  refresh: () => void;
}) {
  const [query, setQuery] = useState(""),
    [source, setSource] = useState("all"),
    [data, setData] = useState<MemeSearchResponse>(),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [detail, setDetail] = useState<MemeResult>(),
    [importing, setImporting] = useState("");
  const [status, setStatus] = useState<{
    mode?: string;
    sources?: Record<string, { status: string; detail?: string }>;
  }>();
  useEffect(() => {
    void api<typeof status>("memes/status")
      .then(setStatus)
      .catch((e) => setError(e.message));
  }, []);
  const search = async (more = false) => {
    setBusy(true);
    setError("");
    try {
      const result = await api<MemeSearchResponse>("memes/search", {
        query,
        sources: source === "all" ? undefined : [source],
        ...(more ? { cursor: data?.next_cursor } : {}),
      });
      setData((previous) => ({
        ...result,
        results: more
          ? [...(previous?.results ?? []), ...result.results]
          : result.results,
      }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const add = async (item: MemeResult) => {
    setImporting(item.key);
    setError("");
    try {
      const asset = await api<{ path: string; extension: string }>(
        "memes/import",
        { key: item.key, revision: view.revision },
      );
      refresh();
      setDetail(undefined);
      intent({
        type: "add",
        assetPath: asset.path,
        assetExtension: asset.extension,
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setImporting("");
    }
  };
  return (
    <div className="space-y-4">
      <form
        className="space-y-2"
        onSubmit={(e) => {
          e.preventDefault();
          void search();
        }}
      >
        <div className="relative">
          <Search className="absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
          <Input
            className="pl-9"
            aria-label="搜索表情包"
            placeholder="Search memes…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div className="flex gap-2">
          <select
            aria-label="表情包来源"
            className="min-w-0 flex-1 rounded-md border bg-background px-2 text-xs"
            value={source}
            onChange={(e) => setSource(e.target.value)}
          >
            <option value="all">All sources</option>
            {["imgflip", "x", "reddit", "discord", "wechat"].map((s) => (
              <option key={s} value={s}>
                {s === "wechat" ? "Local / WeChat" : s}
              </option>
            ))}
          </select>
          <Button type="submit" size="sm" disabled={busy || !query.trim()}>
            {busy ? <Loader2 className="animate-spin" /> : "Search"}
          </Button>
        </div>
      </form>
      {status?.mode === "demo" && (
        <p className="text-xs text-muted-foreground">Demo assets</p>
      )}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      <div className="grid grid-cols-2 gap-3">
        {data?.results.map((item) => (
          <div key={item.key} className="group relative">
            <button
              className="aspect-square w-full overflow-hidden rounded-md bg-muted"
              onClick={() => setDetail(item)}
              aria-label={`预览 ${item.title}`}
            >
              <img
                className="size-full object-contain"
                src={image(item.key)}
                alt={item.title}
                loading="lazy"
              />
            </button>
            <Button
              size="icon"
              variant="secondary"
              className="absolute right-1 top-1 size-6 opacity-0 group-hover:opacity-100 focus:opacity-100"
              aria-label={`添加 ${item.title}`}
              disabled={!!importing}
              onClick={() => void add(item)}
            >
              {importing === item.key ? (
                <Loader2 className="animate-spin" />
              ) : (
                <Plus />
              )}
            </Button>
            <div className="mt-1 truncate text-xs" title={item.title}>
              {item.title}
            </div>
            <div className="text-[10px] text-muted-foreground">
              {item.source}
            </div>
          </div>
        ))}
      </div>
      {data && !data.results.length && (
        <p className="py-8 text-center text-sm text-muted-foreground">
          No results
        </p>
      )}
      {data?.next_cursor && (
        <Button
          variant="outline"
          size="sm"
          className="w-full"
          disabled={busy}
          onClick={() => void search(true)}
        >
          Load more
        </Button>
      )}
      <details className="text-xs text-muted-foreground">
        <summary className="cursor-pointer">Sources</summary>
        <div className="mt-2 space-y-2">
          {Object.entries(data?.sources ?? status?.sources ?? {}).map(
            ([name, value]) => (
              <p key={name}>
                <strong>{name}</strong> · {value.status}
                {value.detail && ` — ${value.detail}`}
              </p>
            ),
          )}
        </div>
      </details>
      {detail && (
        <Dialog title={detail.title} close={() => setDetail(undefined)}>
          <div className="dialog-body space-y-3">
            <img
              src={image(detail.key, true)}
              alt={detail.title}
              className="max-h-[50vh] w-full object-contain"
            />
            <p className="text-xs text-muted-foreground">
              {detail.source} · {detail.license} · {detail.usage_rights}
            </p>
            {detail.source_url && /^https?:/.test(detail.source_url) && (
              <a
                className="inline-flex gap-1 text-sm"
                href={detail.source_url}
                target="_blank"
                rel="noreferrer"
              >
                Source <ExternalLink size={14} />
              </a>
            )}
            {error && <p role="alert">{error}</p>}
          </div>
          <footer className="dialog-actions">
            <Button disabled={!!importing} onClick={() => void add(detail)}>
              {importing ? "Importing…" : "Add to timeline"}
            </Button>
          </footer>
        </Dialog>
      )}
    </div>
  );
}
