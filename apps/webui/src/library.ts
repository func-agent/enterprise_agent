/**
 * 资料空间的**纯函数**层 —— 目录树、路径、防环集合、密级选项。
 *
 * 单独抽出来是为了能脱离 React 断言（见 `tests/library-ui.test.ts`）：
 * 这些规则一旦写错，前端表现是「树乱了」或「目录成环」，很难靠肉眼发现。
 */
import type { LibraryAccessSource, LibraryItemAccess, LibraryItemView, LibraryMemberSubjectType, LibrarySpaceRole, Sensitivity } from './types';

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


/** 回收站中 ≤ thresholdDays 天将自动清理的条目数（保留期未开启时返回 0）。 */
export function countTrashExpiringSoon(
  items: readonly Pick<LibraryItemView, 'deletedAt'>[],
  retentionDays: number,
  thresholdDays = 3,
  now: number = Date.now(),
): number {
  let count = 0;
  for (const item of items) {
    const days = trashRemainingDays(item.deletedAt, retentionDays, now);
    if (days !== null && days <= thresholdDays) count += 1;
  }
  return count;
}

function csvCell(value: string | number): string {
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** 生成「回收站待清理清单」CSV（带 BOM 便于 Excel 打开中文）。 */
export function buildTrashCleanupCsv(
  items: readonly LibraryItemView[],
  retentionDays: number,
  now: number = Date.now(),
): string {
  const header = ['名称', '类型', '密级', '大小(字节)', '删除时间', '剩余天数', '更新人'];
  const rows = items.map((item) => [
    item.name,
    item.kind === 'folder' ? 'folder' : (item.mimeType ?? 'file'),
    item.sensitivity,
    item.kind === 'file' ? item.sizeBytes : 0,
    item.deletedAt ?? '',
    trashRemainingDays(item.deletedAt, retentionDays, now) ?? '',
    item.updatedBy,
  ]);
  return `\uFEFF${[header, ...rows].map((cells) => cells.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

/** 文本对比的一行（简单行级 LCS；用于资料版本对比展示）。 */
export interface LineDiffRow {
  type: 'same' | 'added' | 'removed';
  text: string;
}

/**
 * 行级文本对比（LCS）。
 *
 * 为了避免超长文件把页面卡死：行数乘积超过上限时退化为「旧全文删除 + 新全文新增」。
 * 行级对比保持纯文本行；相邻的「删一行 + 加一行」在 UI 侧用 `diffChars` 高亮到字符级。
 */
export function diffLines(oldText: string, newText: string): LineDiffRow[] {
  const oldLines = oldText === '' ? [] : oldText.split('\n');
  const newLines = newText === '' ? [] : newText.split('\n');
  const m = oldLines.length;
  const n = newLines.length;
  if (m === 0 && n === 0) return [];
  if (m * n > 1_000_000) {
    return [
      ...oldLines.map((text) => ({ type: 'removed' as const, text })),
      ...newLines.map((text) => ({ type: 'added' as const, text })),
    ];
  }
  // dp[i][j] = oldLines[i..] 与 newLines[j..] 的 LCS 长度
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i]![j] = oldLines[i] === newLines[j]
        ? dp[i + 1]![j + 1]! + 1
        : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const rows: LineDiffRow[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) {
      rows.push({ type: 'same', text: oldLines[i]! });
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      rows.push({ type: 'removed', text: oldLines[i]! });
      i += 1;
    } else {
      rows.push({ type: 'added', text: newLines[j]! });
      j += 1;
    }
  }
  while (i < m) rows.push({ type: 'removed', text: oldLines[i++]! });
  while (j < n) rows.push({ type: 'added', text: newLines[j++]! });
  return rows;
}

export interface SideBySideDiffRow {
  left: string | undefined;
  right: string | undefined;
  leftType: 'same' | 'removed' | 'empty';
  rightType: 'same' | 'added' | 'empty';
}

/**
 * 并排对比行：以 `diffLines` 的 LCS 结果为准，把连续删除/新增配对成左右两列。
 * 删除多出的行右列为空（empty），新增多出的行左列为空（empty）。
 */
export function sideBySideDiff(oldText: string, newText: string): SideBySideDiffRow[] {
  const removedQueue: string[] = [];
  const rows: SideBySideDiffRow[] = [];
  const flushRemoved = (): void => {
    while (removedQueue.length > 0) {
      rows.push({ left: removedQueue.shift(), right: undefined, leftType: 'removed', rightType: 'empty' });
    }
  };
  for (const row of diffLines(oldText, newText)) {
    if (row.type === 'same') {
      flushRemoved();
      rows.push({ left: row.text, right: row.text, leftType: 'same', rightType: 'same' });
    } else if (row.type === 'removed') {
      removedQueue.push(row.text);
    } else {
      const left = removedQueue.shift();
      rows.push({
        left,
        right: row.text,
        leftType: left === undefined ? 'empty' : 'removed',
        rightType: 'added',
      });
    }
  }
  flushRemoved();
  return rows;
}

export interface CharDiffSegment {
  type: 'same' | 'added' | 'removed';
  text: string;
}

/**
 * 单行字符级 diff（LCS）。
 * 超长行（字符乘积 > 160k）退化为整行删除 + 整行新增，避免 O(n*m) 卡顿。
 */
export function diffChars(oldText: string, newText: string): CharDiffSegment[] {
  if (oldText === newText) return oldText ? [{ type: 'same', text: oldText }] : [];
  const a = [...oldText];
  const b = [...newText];
  const m = a.length;
  const n = b.length;
  if (m === 0) return [{ type: 'added', text: newText }];
  if (n === 0) return [{ type: 'removed', text: oldText }];
  const push = (segments: CharDiffSegment[], type: CharDiffSegment['type'], text: string): void => {
    if (!text) return;
    const last = segments[segments.length - 1];
    if (last && last.type === type) last.text += text;
    else segments.push({ type, text });
  };
  if (m * n > 160_000) {
    return [{ type: 'removed', text: oldText }, { type: 'added', text: newText }];
  }
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const segments: CharDiffSegment[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      push(segments, 'same', a[i]!);
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      push(segments, 'removed', a[i]!);
      i += 1;
    } else {
      push(segments, 'added', b[j]!);
      j += 1;
    }
  }
  while (i < m) push(segments, 'removed', a[i++]!);
  while (j < n) push(segments, 'added', b[j++]!);
  return segments;
}

export interface PairedDiffRow extends LineDiffRow {
  /** 相邻删/加块按行配对后的字符级片段（仅配对成功的行有） */
  segments?: CharDiffSegment[];
}

/**
 * 把行级 diff 的连续「删块 + 加块」按行配对，便于 UI 做字符级高亮。
 * 之前只配对单个 `-` 紧跟单个 `+`；多行替换（多行删 + 多行加）会漏掉高亮。
 * 配对规则：一段连续 removed 后紧接一段连续 added 时按索引一一配对；多出来的行原样保留。
 */
export function pairDiffRows(rows: readonly LineDiffRow[]): PairedDiffRow[] {
  const out: PairedDiffRow[] = [];
  let index = 0;
  while (index < rows.length) {
    const row = rows[index]!;
    if (row.type === 'removed') {
      const removed: LineDiffRow[] = [];
      while (index < rows.length && rows[index]!.type === 'removed') {
        removed.push(rows[index]!);
        index += 1;
      }
      const added: LineDiffRow[] = [];
      while (index < rows.length && rows[index]!.type === 'added') {
        added.push(rows[index]!);
        index += 1;
      }
      const pairs = Math.min(removed.length, added.length);
      removed.forEach((item, i) => {
        out.push(i < pairs
          ? { type: 'removed', text: item.text, segments: diffChars(item.text, added[i]!.text) }
          : { type: 'removed', text: item.text });
      });
      added.forEach((item, i) => {
        out.push(i < pairs
          ? { type: 'added', text: item.text, segments: diffChars(removed[i]!.text, item.text) }
          : { type: 'added', text: item.text });
      });
      continue;
    }
    out.push({ type: row.type, text: row.text });
    index += 1;
  }
  return out;
}

/** 权限来源中文说明（详情/成员对话框共用）。 */
export function libraryAccessSourceLabel(source: LibraryAccessSource): string {
  switch (source.kind) {
    case 'personal-owner': return '个人资料所有者';
    case 'owner': return '资料所有者';
    case 'admin': return '平台管理员';
    case 'department': return `部门共享（${source.spaceId === 'all' ? '全员' : source.spaceId}）`;
    case 'space-member': return `空间成员（${source.role}）`;
    case 'folder-acl':
      return `目录「${source.folderName ?? source.folderId ?? ''}」继承（${source.role}${source.depth && source.depth > 1 ? `，第 ${source.depth} 级` : ''}）`;
  }
}

/** 我的有效权限摘要：带有效角色与达到该等级的来源。 */
export function libraryAccessSummary(access: Pick<LibraryItemAccess, 'effectiveRole' | 'sources'>): string {
  const role = access.effectiveRole === 'owner' ? '可管理' : access.effectiveRole === 'editor' ? '可编辑' : '只读';
  const effective = access.sources.filter((source) => source.effective);
  const shown = effective.length > 0 ? effective : access.sources;
  return shown.length > 0 ? `${role} · 来源：${shown.map(libraryAccessSourceLabel).join(' + ')}` : role;
}

export interface ParsedMemberBatch {
  members: Array<{ subjectType: LibraryMemberSubjectType; subjectId: string; role: LibrarySpaceRole }>;
  errors: string[];
}

/**
 * 解析成员批量粘贴文本：每行 `subjectType:subjectId:role`（支持中英文冒号/逗号/空白分隔），
 * 空行与 `#` 开头的注释忽略；任一行非法会把原因收集进 `errors`（调用方应整批拒绝）。
 */
export function parseMemberBatch(input: string): ParsedMemberBatch {
  const members: ParsedMemberBatch['members'] = [];
  const errors: string[] = [];
  const types = new Set(['user', 'department']);
  const roles = new Set(['viewer', 'editor', 'owner']);
  const subjectPattern = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
  const lines = input.split(/\r?\n/);
  lines.forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const parts = line.split(/[:：,，\s]+/).filter(Boolean);
    if (parts.length !== 3) {
      errors.push(`第 ${index + 1} 行应为「主体类型:主体ID:角色」`);
      return;
    }
    const [subjectType, subjectId, role] = parts as [string, string, string];
    if (!types.has(subjectType)) {
      errors.push(`第 ${index + 1} 行主体类型必须是 user 或 department`);
      return;
    }
    if (!subjectPattern.test(subjectId)) {
      errors.push(`第 ${index + 1} 行主体 ID 格式无效`);
      return;
    }
    if (!roles.has(role)) {
      errors.push(`第 ${index + 1} 行角色必须是 viewer / editor / owner`);
      return;
    }
    members.push({
      subjectType: subjectType as LibraryMemberSubjectType,
      subjectId,
      role: role as LibrarySpaceRole,
    });
  });
  return { members, errors };
}

/**
 * 列表页批量回滚可选择的对象：仅当前用户可编辑的文件（目录/链接/只读项不参与）。
 * 结果去重，顺序沿用列表顺序。
 */
export function selectableBatchRestoreIds(
  items: readonly Pick<LibraryItemView, 'id' | 'kind' | 'canEdit'>[],
): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of items) {
    if (item.kind !== 'file' || !item.canEdit || seen.has(item.id)) continue;
    seen.add(item.id);
    ids.push(item.id);
  }
  return ids;
}

/**
 * 版本历史中「最高的历史版本号」（排除当前版）。
 * 版本列表通常按版本号降序返回，但这里不依赖顺序；没有历史版本时返回 null。
 */
export function latestHistoricalVersion(
  versions: readonly { version: number; current: boolean }[],
): number | null {
  let max: number | null = null;
  for (const version of versions) {
    if (version.current) continue;
    if (max === null || version.version > max) max = version.version;
  }
  return max;
}
