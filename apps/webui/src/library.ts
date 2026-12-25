/**
 * 资料空间的**纯函数**层 —— 目录树、路径、防环集合、密级选项。
 *
 * 单独抽出来是为了能脱离 React 断言（见 `tests/library-ui.test.ts`）：
 * 这些规则一旦写错，前端表现是「树乱了」或「目录成环」，很难靠肉眼发现。
 */
import type { LibraryItemView, Sensitivity } from './types';

/** 目录树的一个节点。 */
export interface LibraryTreeNode {
  item: LibraryItemView;
  depth: number;
  children: LibraryTreeNode[];
}

/**
 * 按 `parentId` 拼出目录树。
 *
 * 父节点不在集合里的（跨空间、或调用者看不到的）一律**提到根** ——
 * 不能因为缺一个父节点就把整棵子树丢掉。
 */
export function buildLibraryTree(folders: readonly LibraryItemView[]): LibraryTreeNode[] {
  const byParent = new Map<string | undefined, LibraryItemView[]>();
  const folderIds = new Set<string>();
  for (const folder of folders) {
    folderIds.add(folder.id);
    const key = folder.parentId;
    const bucket = byParent.get(key) ?? [];
    bucket.push(folder);
    byParent.set(key, bucket);
  }
  const sorted = (items: LibraryItemView[]): LibraryItemView[] =>
    [...items].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  const build = (items: LibraryItemView[], depth: number): LibraryTreeNode[] =>
    items.map((item) => ({
      item,
      depth,
      children: build(sorted(byParent.get(item.id) ?? []), depth + 1),
    }));
  const roots = sorted(byParent.get(undefined) ?? []);
  // 孤儿（父目录不在可见集合里）提到根 —— 不能因为缺一个父节点就把整棵子树丢掉。
  const orphans = sorted(folders.filter((folder) => folder.parentId !== undefined && !folderIds.has(folder.parentId)));
  return [...build(roots, 0), ...build(orphans, 0)];
}

/** 某个目录在树中的路径（面包屑）。 */
export function libraryItemPath(item: LibraryItemView, folders: readonly LibraryItemView[]): string[] {
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  const names: string[] = [item.name];
  const visited = new Set([item.id]);
  let parentId = item.parentId;
  while (parentId && !visited.has(parentId)) {
    visited.add(parentId);
    const parent = byId.get(parentId);
    if (!parent) break;
    names.unshift(parent.name);
    parentId = parent.parentId;
  }
  return names;
}

/**
 * 某个目录的全部后代 id —— 「移动」时用来排除不能选的目标。
 *
 * 只在**目录**之间判环：文件没有子节点。
 */
export function libraryDescendantIds(folders: readonly LibraryItemView[], rootId: string): Set<string> {
  const childrenOf = new Map<string, string[]>();
  for (const folder of folders) {
    if (!folder.parentId) continue;
    const bucket = childrenOf.get(folder.parentId) ?? [];
    bucket.push(folder.id);
    childrenOf.set(folder.parentId, bucket);
  }
  const result = new Set<string>();
  const queue = [rootId];
  while (queue.length) {
    const id = queue.shift() as string;
    if (result.has(id)) continue;
    result.add(id);
    for (const child of childrenOf.get(id) ?? []) queue.push(child);
  }
  return result;
}

/** 密级门槛顺序 —— 「可选密级」按调用者自己的密级收敛。 */
const SENSITIVITY_ORDER: Sensitivity[] = ['public', 'internal', 'confidential'];

/** 调用者可以设置的密级 —— 不能高于本人密级。 */
export function availableSensitivities(clearance: string): Sensitivity[] {
  const index = SENSITIVITY_ORDER.indexOf(clearance as Sensitivity);
  const limit = index >= 0 ? index : SENSITIVITY_ORDER.indexOf('internal');
  return SENSITIVITY_ORDER.slice(0, limit + 1);
}

/**
 * 回收站条目在保留期配置下的剩余天数（向上取整；0 表示今天到期即将清理）。
 * 未开启保留期（<= 0）或缺少 deletedAt 时返回 null（不显示倒计时）。
 */
export function trashRemainingDays(
  deletedAt: string | undefined,
  retentionDays: number,
  now: number = Date.now(),
): number | null {
  if (!retentionDays || retentionDays <= 0 || !deletedAt) return null;
  const deletedMs = Date.parse(deletedAt);
  if (!Number.isFinite(deletedMs)) return null;
  const remainingMs = deletedMs + retentionDays * 86_400_000 - now;
  return Math.max(0, Math.ceil(remainingMs / 86_400_000));
}
