import { GATEWAY_URL, request, requestRaw, unwrap } from '../api';
import type {
  LibraryItemView,
  LibrarySpace,
  LibrarySpaceUsage,
  LibraryTaskContext,
  LibraryUsage,
  Sensitivity,
} from '../types';

export type { LibraryItemView, LibrarySpaceUsage } from '../types';

export interface LibraryUsageReport {
  personal: LibraryUsage;
  team: LibraryUsage & { spaces: LibrarySpaceUsage[] };
}

export interface LibraryListResult {
  data: LibraryItemView[];
  total: number;
  usage: LibraryUsageReport;
}

export interface LibraryListOptions {
  space?: LibrarySpace;
  /** 只看某个目录下的直属内容；`root: true` 表示根目录。 */
  parentId?: string;
  root?: boolean;
  q?: string;
  recent?: boolean;
  limit?: number;
  offset?: number;
  signal?: AbortSignal;
}

export function listLibraryItems(options: LibraryListOptions = {}): Promise<LibraryListResult> {
  const params = new URLSearchParams();
  if (options.space) params.set('space', options.space);
  if (options.parentId) params.set('parentId', options.parentId);
  if (options.root) params.set('root', '1');
  if (options.q?.trim()) params.set('q', options.q.trim());
  if (options.recent) params.set('recent', '1');
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  if (options.offset !== undefined) params.set('offset', String(options.offset));
  const query = params.toString();
  return request<LibraryListResult>(GATEWAY_URL, `/v1/library/items${query ? `?${query}` : ''}`, { signal: options.signal });
}

export function listLibraryFolders(space?: LibrarySpace, signal?: AbortSignal): Promise<{ data: LibraryItemView[] }> {
  const query = space ? `?space=${encodeURIComponent(space)}` : '';
  return request<{ data: LibraryItemView[] }>(GATEWAY_URL, `/v1/library/folders${query}`, { signal });
}

export function listLibraryTrash(options: Pick<LibraryListOptions, 'q' | 'limit' | 'offset' | 'signal'> = {}): Promise<{ data: LibraryItemView[]; total: number }> {
  const params = new URLSearchParams();
  if (options.q?.trim()) params.set('q', options.q.trim());
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  if (options.offset !== undefined) params.set('offset', String(options.offset));
  const query = params.toString();
  return request<{ data: LibraryItemView[]; total: number }>(GATEWAY_URL, `/v1/library/trash${query ? `?${query}` : ''}`, { signal: options.signal });
}

export async function createLibraryItem(input: {
  kind: 'folder' | 'link';
  name: string;
  space: LibrarySpace;
  spaceId?: string;
  parentId?: string;
  sensitivity: Sensitivity;
  url?: string;
}): Promise<LibraryItemView> {
  return unwrap<LibraryItemView>(await request(GATEWAY_URL, '/v1/library/items', {
    method: 'POST',
    body: input,
  }));
}

export async function updateLibraryItem(id: string, input: {
  name?: string;
  parentId?: string | null;
  sensitivity?: Sensitivity;
  url?: string;
}): Promise<LibraryItemView> {
  return unwrap<LibraryItemView>(await request(GATEWAY_URL, `/v1/library/items/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: input,
  }));
}

export async function deleteLibraryItem(id: string): Promise<{ id: string; trashed: boolean }> {
  return unwrap<{ id: string; trashed: boolean }>(await request(GATEWAY_URL, `/v1/library/items/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  }));
}

export async function restoreLibraryItem(id: string): Promise<{ id: string; restored: boolean }> {
  return unwrap<{ id: string; restored: boolean }>(await request(GATEWAY_URL, `/v1/library/items/${encodeURIComponent(id)}/restore`, {
    method: 'POST',
  }));
}

export async function purgeLibraryItem(id: string): Promise<{ id: string; purged: boolean }> {
  return unwrap<{ id: string; purged: boolean }>(await request(GATEWAY_URL, `/v1/library/items/${encodeURIComponent(id)}/purge`, {
    method: 'DELETE',
  }));
}

function fileQuery(input: { name: string; space: LibrarySpace; spaceId?: string; parentId?: string; sensitivity: Sensitivity; mimeType?: string }): string {
  const params = new URLSearchParams({
    name: input.name,
    space: input.space,
    sensitivity: input.sensitivity,
  });
  if (input.spaceId) params.set('spaceId', input.spaceId);
  if (input.parentId) params.set('parentId', input.parentId);
  if (input.mimeType) params.set('mimeType', input.mimeType);
  return params.toString();
}

export async function uploadLibraryFile(input: {
  file: Blob;
  name: string;
  space: LibrarySpace;
  spaceId?: string;
  parentId?: string;
  sensitivity: Sensitivity;
  mimeType?: string;
}): Promise<LibraryItemView> {
  return unwrap<LibraryItemView>(await requestRaw(GATEWAY_URL, `/v1/library/files?${fileQuery(input)}`, {
    method: 'POST',
    body: input.file,
  }));
}

export async function updateLibraryFile(id: string, file: Blob, mimeType?: string): Promise<LibraryItemView> {
  const params = new URLSearchParams();
  if (mimeType) params.set('mimeType', mimeType);
  const query = params.toString();
  return unwrap<LibraryItemView>(await requestRaw(GATEWAY_URL, `/v1/library/files/${encodeURIComponent(id)}/content${query ? `?${query}` : ''}`, {
    method: 'PUT',
    body: file,
  }));
}

export function downloadLibraryFile(id: string, download = false): Promise<Blob> {
  return requestRaw<Blob>(GATEWAY_URL, `/v1/library/files/${encodeURIComponent(id)}/content${download ? '?download=1' : ''}`, {
    responseType: 'blob',
  });
}

export async function getLibraryTaskContext(id: string): Promise<LibraryTaskContext> {
  return unwrap<LibraryTaskContext>(await request(GATEWAY_URL, `/v1/library/items/${encodeURIComponent(id)}/task-context`));
}
