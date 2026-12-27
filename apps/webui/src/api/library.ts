import { GATEWAY_URL, request, requestRaw, unwrap } from '../api';
import type {
  LibraryItemAccess,
  LibraryItemMember,
  LibraryItemView,
  LibraryMemberSubjectType,
  LibrarySpace,
  LibrarySpaceMember,
  LibrarySpaceRole,
  LibrarySpaceUsage,
  LibraryTaskContext,
  LibraryUsage,
  Sensitivity,
} from '../types';

export type { LibraryItemAccess, LibraryItemView, LibrarySpaceUsage } from '../types';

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

export interface LibraryTrashResult {
  data: LibraryItemView[];
  total: number;
  /** 回收站保留期（天），0 = 未开启自动清理 */
  retentionDays: number;
}

export function listLibraryTrash(options: Pick<LibraryListOptions, 'q' | 'limit' | 'offset' | 'signal'> = {}): Promise<LibraryTrashResult> {
  const params = new URLSearchParams();
  if (options.q?.trim()) params.set('q', options.q.trim());
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  if (options.offset !== undefined) params.set('offset', String(options.offset));
  const query = params.toString();
  return request<LibraryTrashResult>(GATEWAY_URL, `/v1/library/trash${query ? `?${query}` : ''}`, { signal: options.signal });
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

export function downloadLibraryFile(id: string, download = false, version?: number): Promise<Blob> {
  const params = new URLSearchParams();
  if (download) params.set('download', '1');
  if (version !== undefined) params.set('version', String(version));
  const query = params.toString();
  return requestRaw<Blob>(GATEWAY_URL, `/v1/library/files/${encodeURIComponent(id)}/content${query ? `?${query}` : ''}`, {
    responseType: 'blob',
  });
}

export interface LibraryVersionEntry {
  version: number;
  current: boolean;
  sizeBytes: number;
  mimeType?: string;
  createdBy: string;
  createdAt: string;
  sha256: string | null;
}

export async function fetchLibraryItemAccess(id: string): Promise<LibraryItemAccess> {
  return unwrap<LibraryItemAccess>(await request(
    GATEWAY_URL,
    `/v1/library/items/${encodeURIComponent(id)}/access`,
  ));
}

export async function listLibraryItemVersions(id: string): Promise<{ currentVersion: number; versions: LibraryVersionEntry[] }> {
  return unwrap<{ currentVersion: number; versions: LibraryVersionEntry[] }>(
    await request(GATEWAY_URL, `/v1/library/items/${encodeURIComponent(id)}/versions`),
  );
}

/** 回滚到历史版本：服务端把目标版本内容复制为新的当前版（version+1），不改写历史。 */
export async function restoreLibraryItemVersion(id: string, version: number): Promise<LibraryItemView> {
  return unwrap<LibraryItemView>(await request(
    GATEWAY_URL,
    `/v1/library/files/${encodeURIComponent(id)}/versions/${version}/restore`,
    { method: 'POST', body: {} },
  ));
}

export interface LibraryBatchRestoreItemResult {
  id: string;
  version: number;
  newVersion: number;
}

export interface LibraryBatchRestoreFailure {
  id: string;
  version: number;
  status: number;
  error: string;
  message: string;
}

export interface LibraryBatchRestoreResult {
  restored: LibraryBatchRestoreItemResult[];
  failed: LibraryBatchRestoreFailure[];
  restoredCount: number;
  failedCount: number;
}

/**
 * 批量回滚到各自指定的历史版本：服务端按文件逐项执行（同一文件只取最后一次版本号），
 * 单项失败不阻断其它文件，返回逐项成功/失败清单。
 */
export async function restoreLibraryItemVersionsBatch(
  items: Array<{ id: string; version: number }>,
): Promise<LibraryBatchRestoreResult> {
  return unwrap<LibraryBatchRestoreResult>(await request(
    GATEWAY_URL,
    '/v1/library/files/versions/batch-restore',
    { method: 'POST', body: { items } },
  ));
}

export function fetchLibrarySpaceRoles(): Promise<{ roles: Record<string, LibrarySpaceRole>; spaces: Array<{ spaceId: string; role: LibrarySpaceRole }> }> {
  return request<{ data: { roles: Record<string, LibrarySpaceRole>; spaces: Array<{ spaceId: string; role: LibrarySpaceRole }> } }>(
    GATEWAY_URL,
    '/v1/library/spaces',
  ).then((payload) => payload.data);
}

export async function listLibrarySpaceMembers(spaceId: string): Promise<LibrarySpaceMember[]> {
  const payload = await request<{ data: LibrarySpaceMember[] }>(
    GATEWAY_URL,
    `/v1/library/spaces/${encodeURIComponent(spaceId)}/members`,
  );
  return payload.data;
}

export async function upsertLibrarySpaceMember(
  spaceId: string,
  input: { subjectType: LibraryMemberSubjectType; subjectId: string; role: LibrarySpaceRole },
): Promise<LibrarySpaceMember> {
  const payload = await request<{ data: LibrarySpaceMember }>(
    GATEWAY_URL,
    `/v1/library/spaces/${encodeURIComponent(spaceId)}/members`,
    { method: 'POST', body: input },
  );
  return payload.data;
}

export async function upsertLibrarySpaceMembersBatch(
  spaceId: string,
  members: Array<{ subjectType: LibraryMemberSubjectType; subjectId: string; role: LibrarySpaceRole }>,
): Promise<{ spaceId: string; upserted: number; members: LibrarySpaceMember[] }> {
  const payload = await request<{ data: { spaceId: string; upserted: number; members: LibrarySpaceMember[] } }>(
    GATEWAY_URL,
    `/v1/library/spaces/${encodeURIComponent(spaceId)}/members/batch`,
    { method: 'POST', body: { members } },
  );
  return payload.data;
}

export interface LibraryAclHistoryEvent {
  id: string;
  ts: string;
  userId: string;
  role?: string;
  reason: string;
  detail?: Record<string, unknown>;
}

export function listLibrarySpaceAclHistory(spaceId: string): Promise<LibraryAclHistoryEvent[]> {
  return request<{ data: LibraryAclHistoryEvent[] }>(
    GATEWAY_URL,
    `/v1/library/spaces/${encodeURIComponent(spaceId)}/members/history`,
  ).then((payload) => payload.data);
}

export function listLibraryItemAclHistory(itemId: string): Promise<LibraryAclHistoryEvent[]> {
  return request<{ data: LibraryAclHistoryEvent[] }>(
    GATEWAY_URL,
    `/v1/library/items/${encodeURIComponent(itemId)}/members/history`,
  ).then((payload) => payload.data);
}

export async function listLibraryItemMembers(itemId: string): Promise<LibraryItemMember[]> {
  const payload = await request<{ data: LibraryItemMember[] }>(
    GATEWAY_URL,
    `/v1/library/items/${encodeURIComponent(itemId)}/members`,
  );
  return payload.data;
}

export async function upsertLibraryItemMember(
  itemId: string,
  input: { subjectType: LibraryMemberSubjectType; subjectId: string; role: LibrarySpaceRole },
): Promise<LibraryItemMember> {
  const payload = await request<{ data: LibraryItemMember }>(
    GATEWAY_URL,
    `/v1/library/items/${encodeURIComponent(itemId)}/members`,
    { method: 'POST', body: input },
  );
  return payload.data;
}

export async function upsertLibraryItemMembersBatch(
  itemId: string,
  members: Array<{ subjectType: LibraryMemberSubjectType; subjectId: string; role: LibrarySpaceRole }>,
): Promise<{ spaceId: string; itemId: string; upserted: number; members: LibraryItemMember[] }> {
  const payload = await request<{ data: { spaceId: string; itemId: string; upserted: number; members: LibraryItemMember[] } }>(
    GATEWAY_URL,
    `/v1/library/items/${encodeURIComponent(itemId)}/members/batch`,
    { method: 'POST', body: { members } },
  );
  return payload.data;
}

export async function deleteLibraryItemMember(
  itemId: string,
  subjectType: LibraryMemberSubjectType,
  subjectId: string,
): Promise<void> {
  await request(
    GATEWAY_URL,
    `/v1/library/items/${encodeURIComponent(itemId)}/members/${encodeURIComponent(subjectType)}/${encodeURIComponent(subjectId)}`,
    { method: 'DELETE' },
  );
}

export async function deleteLibrarySpaceMember(
  spaceId: string,
  subjectType: LibraryMemberSubjectType,
  subjectId: string,
): Promise<void> {
  await request(
    GATEWAY_URL,
    `/v1/library/spaces/${encodeURIComponent(spaceId)}/members/${encodeURIComponent(subjectType)}/${encodeURIComponent(subjectId)}`,
    { method: 'DELETE' },
  );
}

export async function getLibraryTaskContext(id: string, version?: number): Promise<LibraryTaskContext> {
  const query = version !== undefined ? `?version=${version}` : '';
  return unwrap<LibraryTaskContext>(await request(GATEWAY_URL, `/v1/library/items/${encodeURIComponent(id)}/task-context${query}`));
}

export interface LibraryContentSearchResult {
  items: Array<{ item: LibraryItemView; snippet: string }>;
  scanned: number;
  matched: number;
  skipped: number;
  total: number;
  truncated: boolean;
}

export async function searchLibraryContent(
  q: string,
  options: { space?: 'personal' | 'team'; limit?: number; signal?: AbortSignal } = {},
): Promise<LibraryContentSearchResult> {
  const params = new URLSearchParams({ q });
  if (options.space) params.set('space', options.space);
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  return unwrap<LibraryContentSearchResult>(await request(
    GATEWAY_URL,
    `/v1/library/content-search?${params.toString()}`,
    { signal: options.signal },
  ));
}
