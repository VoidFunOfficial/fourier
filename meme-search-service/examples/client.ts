/** Server-side or same-origin browser client. Never put source credentials here. */
export type Source = 'imgflip' | 'x' | 'reddit' | 'discord' | 'wechat';
export interface MemeResult {
  id: string; source: Source; title: string; image_url: string;
  source_url: string | null; thumbnail_url: string; license: string;
  usage_rights: string; origin_kind: 'live' | 'local_import' | 'fixture';
  content_sha256: string | null; score: number; safety: string;
}
export interface SearchResponse {
  results: MemeResult[]; next_cursor: string | null;
  sources: Record<Source, {status: string; detail: string; retry_after: number | null}>;
  partial: boolean; mode: string;
}
export async function searchMemes(query: string, options: {
  baseURL?: string; apiKey?: string; sources?: Source[]; limit?: number;
  cursor?: string; signal?: AbortSignal;
} = {}): Promise<SearchResponse> {
  const {baseURL = 'http://127.0.0.1:8787', apiKey, sources, limit = 12, cursor, signal} = options;
  const response = await fetch(`${baseURL}/v1/search`, {
    method: 'POST', signal,
    headers: {'Content-Type':'application/json', ...(apiKey ? {Authorization:`Bearer ${apiKey}`} : {})},
    body: JSON.stringify({query, sources, limit, cursor, safe:true}),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || `Meme search HTTP ${response.status}`);
  return data as SearchResponse;
}
/** Use a reviewed, pinned local asset path, never a transient search URL during render. */
export function fourierImageProps(item: MemeResult, localPath: string, options: {id?:string; duration?:string} = {}) {
  if (!/^assets\/[a-zA-Z0-9_./-]+\.(png|jpe?g|webp)$/i.test(localPath) || localPath.includes('..')) {
    throw new Error('Use a project-relative static PNG/JPEG/WebP file under assets/');
  }
  return { id: options.id || 'meme-'+item.id.replace(/[^a-zA-Z0-9_-]/g,'-'),
    src: localPath, duration:options.duration || '3s',
    x: 960, y: 540, width: 720, height: 600, layer: 10, fit:'contain' as const };
}
