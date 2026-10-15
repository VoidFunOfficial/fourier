import type { ProjectView, EditCommand, EditPreview } from "../model/types.ts";
export const token =
  new URLSearchParams(location.hash.slice(1)).get("token") ?? "";
export async function api<T>(
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(`/api/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(signal ? { signal } : {}),
  });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error ?? `HTTP ${response.status}`);
  return value as T;
}
export const previewEdit = (view: ProjectView, command: EditCommand) =>
  api<EditPreview>("preview-edit", { revision: view.revision, command });
export const mediaUrl = (path: string) =>
  `/api/asset?path=${encodeURIComponent(path)}&token=${token}`;
export const videoUrl = (id: string, download = false) =>
  `/api/video?id=${id}&token=${token}${download ? "&download=1" : ""}`;
export interface Asset {
  path: string;
  name: string;
  extension: string;
  bytes: number;
}
