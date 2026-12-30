import type Database from 'better-sqlite3';
import { SQL as LIBRARY_MIGRATION_SQL } from './migrations/0002_library_space/sqlite.js';
import { LIBRARY_TRASH_INDEX_SQL } from './migrations/0003_library_trash/sqlite.js';
import { sensitivitiesUpTo } from '../knowledge.js';
import type {
  LibraryItem,
  LibraryItemMember,
  LibraryItemVersion,
  LibraryMemberSubjectType,
  LibrarySpace,
  LibrarySpaceMember,
  LibrarySpaceRole,
  LibrarySpaceRoleMap,
  LibrarySpaceUsage,
  LibraryUsage,
  SensitivityLevel,
} from '../types.js';

export type { LibraryItem, LibrarySpace, LibrarySpaceUsage, LibraryUsage } from '../types.js';

export interface LibraryAccessScope {
  tenantId: string;
  userId: string;
  deptIds: string[];
  maxSensitivity: SensitivityLevel;
  admin: boolean;
  restricted: boolean;
  space?: LibrarySpace;
  /** 显式成员 ACL 授予可见的团队 spaceId（角色判定另走能力函数；受限身份不享用）。 */
  memberSpaceIds?: string[];
  /** 目录级 ACL（授予文件夹向下继承）命中的可见 team item id（含文件夹自身与全部子孙）。 */
  memberItemIds?: string[];
}

/**
 * 容量上限 —— **两层**：
 * - `spaceBytes`：每个个人/团队空间的容量（个人空间按人，团队空间按部门）。
 * - `tenantBytes`：整个租户的总量上限 —— 否则「每空间一份」会随部门数无限放大。
 */
export interface LibraryQuotas {
  spaceBytes: number;
  tenantBytes: number;
}

/** 列表查询条件 —— 分页与过滤**下推到存储层**，不在网关里做全量过滤。 */
export interface LibraryListOptions {
  /** 只看某个目录下的直属内容；`null` = 根目录，省略 = 不按目录过滤。 */
  parentId?: string | null;
  /** 最近更新等场景使用：在 COUNT/LIMIT 之前排除文件夹。 */
  excludeFolders?: boolean;
  /** 名称模糊搜索（大小写不敏感）。 */
  q?: string;
  limit?: number;
  offset?: number;
}

export interface LibraryListPage {
  items: LibraryItem[];
  total: number;
}

export interface LibraryStore {
  listLibraryItems(scope: LibraryAccessScope, options?: LibraryListOptions): Promise<LibraryListPage>;
  /** 目录树用 —— 只要文件夹，且不分页（文件夹数量远小于文件）。 */
  listLibraryFolders(scope: LibraryAccessScope): Promise<LibraryItem[]>;
  getLibraryItem(id: string, tenantId: string): Promise<LibraryItem | undefined>;
  getLibraryItems(ids: string[], tenantId: string): Promise<LibraryItem[]>;
  getLibraryUsage(scope: LibraryAccessScope & { space: LibrarySpace; spaceId?: string }, quotaBytes: number): Promise<LibraryUsage>;
  /** 按空间列出用量 —— 调用者可见的每个空间一项。 */
  listLibrarySpaceUsage(scope: LibraryAccessScope & { space: LibrarySpace }, quotaBytes: number): Promise<LibrarySpaceUsage[]>;
  createLibraryItem(item: LibraryItem, quotas: LibraryQuotas): Promise<void>;
  updateLibraryItem(item: LibraryItem, quotas: LibraryQuotas): Promise<void>;
  /** 软删除（进回收站）；文件对象**保留**，还原后还能取回。 */
  deleteLibraryItem(id: string, tenantId: string): Promise<boolean>;
  /** 从回收站还原。 */
  restoreLibraryItem(id: string, tenantId: string, quotas: LibraryQuotas): Promise<boolean>;
  /** 彻底删除（含对象存储清理）—— 由网关在拿到对象键后执行。 */
  purgeLibraryItem(id: string, tenantId: string): Promise<LibraryItem | undefined>;
  /** 回收站列表 —— 调用者可见范围内的已删除资料，分页同样在存储层完成。 */
  listLibraryTrash(scope: LibraryAccessScope, options?: Pick<LibraryListOptions, 'limit' | 'offset' | 'q'>): Promise<LibraryListPage>;
  /**
   * 超过保留期的回收站条目（跨租户维护任务用）。
   * 按 `deleted_at` 升序：子项先于父目录被删除，避免父目录因「非空」被跳过。
   */
  listExpiredLibraryTrash(cutoffIso: string, limit?: number): Promise<LibraryItem[]>;

  // —— 团队空间成员级 ACL ——
  getLibrarySpaceRoles(tenantId: string, userId: string, deptIds: string[]): Promise<LibrarySpaceRoleMap>;
  listLibrarySpaceMembers(tenantId: string, spaceId: string): Promise<LibrarySpaceMember[]>;
  upsertLibrarySpaceMember(member: LibrarySpaceMember): Promise<void>;
  deleteLibrarySpaceMember(tenantId: string, spaceId: string, subjectType: LibraryMemberSubjectType, subjectId: string): Promise<boolean>;

  // —— 目录级 ACL（按文件夹向下继承）——
  listLibraryItemMembers(tenantId: string, itemId: string): Promise<LibraryItemMember[]>;
  upsertLibraryItemMember(member: LibraryItemMember): Promise<void>;
  deleteLibraryItemMember(tenantId: string, itemId: string, subjectType: LibraryMemberSubjectType, subjectId: string): Promise<boolean>;
  listLibraryFolderAclRoles(tenantId: string, userId: string, deptIds: string[]): Promise<LibrarySpaceRoleMap>;
  listLibraryFolderParents(tenantId: string): Promise<Record<string, string | undefined>>;
  listLibraryFolderSubtreeIds(tenantId: string, rootIds: string[]): Promise<string[]>;

  // —— 文件版本历史 ——
  listLibraryItemVersions(tenantId: string, itemId: string): Promise<LibraryItemVersion[]>;
  getLibraryItemVersion(tenantId: string, itemId: string, version: number): Promise<LibraryItemVersion | undefined>;
  replaceLibraryItemContent(
    item: LibraryItem,
    previous: LibraryItemVersion,
    quotas: LibraryQuotas,
    retention: number,
  ): Promise<{ item: LibraryItem; prunedObjectKeys: string[] }>;
}

export class LibraryStoreError extends Error {
  constructor(readonly code: 'quota_exceeded' | 'tenant_quota_exceeded' | 'folder_not_empty' | 'not_found' | 'already_deleted' | 'parent_deleted') {
    super(code);
    this.name = 'LibraryStoreError';
  }
}

/**
 * 可见性条件 —— **列表与单条读同一套口径**。
 *
 * 空间维度：
 * - 个人空间：`space_id = 本人 userId`（管理员也看不到别人的个人空间）。
 * - 团队空间：`space_id IN (本人部门 ∪ 'all')`；管理员跨部门；受限身份只看 `all`。
 * 密级维度：`sensitivity <= 调用者密级`；受限身份只到 internal。
 */
export function libraryAccessWhere(
  scope: LibraryAccessScope,
  placeholder: (index: number) => string,
): { sql: string; params: unknown[] } {
  const params: unknown[] = [];
  const add = (value: unknown): string => {
    params.push(value);
    return placeholder(params.length);
  };
  const spaces: string[] = [];

  if (!scope.restricted && (!scope.space || scope.space === 'personal')) {
    spaces.push(`(space='personal' AND space_id=${add(scope.userId)})`);
  }
  if (!scope.space || scope.space === 'team') {
    if (scope.restricted) {
      spaces.push(`(space='team' AND space_id='all')`);
    } else if (scope.admin) {
      spaces.push(`space='team'`);
    } else {
      // 部门共享（兼容现有）+ 显式成员 ACL（user/department 命中即可见）
      const deptIds = [...new Set([...scope.deptIds, 'all', ...(scope.memberSpaceIds ?? [])])];
      spaces.push(`(space='team' AND space_id IN (${deptIds.map(add).join(',')}))`);
      // 目录继承 ACL：授予文件夹后其子孙项对本用户可见（与空间角色取并集）
      if (scope.memberItemIds && scope.memberItemIds.length > 0) {
        spaces.push(`(space='team' AND id IN (${scope.memberItemIds.map(add).join(',')}))`);
      }
    }
  }

  const levels = scope.restricted
    ? (['public', 'internal'] as SensitivityLevel[])
    : sensitivitiesUpTo(scope.maxSensitivity);
  const access = spaces.length > 0 ? `(${spaces.join(' OR ')})` : '1=0';
  const sensitivity = levels.length > 0
    ? `sensitivity IN (${levels.map(add).join(',')})`
    : '1=0';
  return { sql: `${access} AND ${sensitivity}`, params };
}

/** 资料项表显式列投影（列表/单条共用；与 mapLibraryItemRow 字段一一对应）。 */
export const LIBRARY_ITEM_COLUMNS =
  'id, tenant_id, space, space_id, parent_id, kind, name, mime_type, size_bytes, object_key, url, sensitivity, owner_id, updated_by, created_at, updated_at, deleted_at, version';

/** 转义 LIKE 通配符 —— 搜索词里的 `%` / `_` 不该被当成通配符。 */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

export function mapLibraryItemRow(row: Record<string, unknown>): LibraryItem {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    space: String(row.space) as LibraryItem['space'],
    spaceId: String(row.space_id),
    parentId: row.parent_id === null || row.parent_id === undefined ? undefined : String(row.parent_id),
    kind: String(row.kind) as LibraryItem['kind'],
    name: String(row.name),
    mimeType: row.mime_type === null || row.mime_type === undefined ? undefined : String(row.mime_type),
    sizeBytes: Number(row.size_bytes ?? 0),
    objectKey: row.object_key === null || row.object_key === undefined ? undefined : String(row.object_key),
    url: row.url === null || row.url === undefined ? undefined : String(row.url),
    sensitivity: String(row.sensitivity) as LibraryItem['sensitivity'],
    ownerId: String(row.owner_id),
    updatedBy: String(row.updated_by),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    deletedAt: row.deleted_at === null || row.deleted_at === undefined ? undefined : String(row.deleted_at),
    version: Number(row.version ?? 1),
  };
}

export function mapLibrarySpaceMemberRow(row: Record<string, unknown>): LibrarySpaceMember {
  return {
    tenantId: String(row.tenant_id),
    spaceId: String(row.space_id),
    subjectType: String(row.subject_type) as LibraryMemberSubjectType,
    subjectId: String(row.subject_id),
    role: String(row.role) as LibrarySpaceRole,
    createdBy: String(row.created_by),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function mapLibraryItemMemberRow(row: Record<string, unknown>): LibraryItemMember {
  return {
    tenantId: String(row.tenant_id),
    itemId: String(row.item_id),
    subjectType: String(row.subject_type) as LibraryMemberSubjectType,
    subjectId: String(row.subject_id),
    role: String(row.role) as LibrarySpaceRole,
    createdBy: String(row.created_by),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function mapLibraryItemVersionRow(row: Record<string, unknown>): LibraryItemVersion {
  return {
    tenantId: String(row.tenant_id),
    itemId: String(row.item_id),
    version: Number(row.version),
    objectKey: String(row.object_key),
    sizeBytes: Number(row.size_bytes ?? 0),
    sha256: row.sha256 === null || row.sha256 === undefined ? undefined : String(row.sha256),
    mimeType: row.mime_type === null || row.mime_type === undefined ? undefined : String(row.mime_type),
    createdBy: String(row.created_by),
    createdAt: String(row.created_at),
  };
}

export const LIBRARY_ROLE_RANK: Record<LibrarySpaceRole, number> = {
  viewer: 1,
  editor: 2,
  owner: 3,
};

export const SQLITE_LIBRARY_SCHEMA = LIBRARY_MIGRATION_SQL;

/**
 * 目录过滤 —— 三种口径：
 * - `undefined`：**不按目录过滤**（搜索、最近更新用）。
 * - `null`：根目录（`parent_id IS NULL`）。
 * - 其它：某个目录的直接子项。
 */
function parentCondition(parentId: string | null | undefined): { sql: string; params: unknown[] } {
  if (parentId === undefined) return { sql: '1=1', params: [] };
  if (parentId === null) return { sql: 'parent_id IS NULL', params: [] };
  return { sql: 'parent_id = ?', params: [parentId] };
}

/** 名称搜索条件 —— 大小写不敏感的包含匹配。 */
function nameCondition(q: string | undefined): { sql: string; params: unknown[] } {
  const keyword = (q ?? '').trim();
  if (!keyword) return { sql: '1=1', params: [] };
  return {
    sql: "LOWER(name) LIKE '%' || LOWER(?) || '%' ESCAPE '\\'",
    params: [escapeLikePattern(keyword)],
  };
}

export class SqliteLibraryStore implements LibraryStore {
  constructor(private readonly db: Database.Database) {}

  init(): void {
    const columns = this.db.prepare('PRAGMA table_info(library_items)').all() as { name: string }[];
    if (!columns.some((column) => column.name === 'deleted_at')) {
      this.db.exec('ALTER TABLE library_items ADD COLUMN deleted_at TEXT');
    }
    if (!columns.some((column) => column.name === 'version')) {
      this.db.exec('ALTER TABLE library_items ADD COLUMN version INTEGER NOT NULL DEFAULT 1');
    }
    const index = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_library_sibling_name_active'").get() as { sql?: string } | undefined;
    this.db.exec('DROP INDEX IF EXISTS idx_library_sibling_name');
    if (!index) this.db.exec(LIBRARY_TRASH_INDEX_SQL);
  }

  /** 历史版本占用（只统计未删除且可见的 item 下的版本）。 */
  private versionBytes(whereSql: string, params: unknown[]): number {
    const row = this.db.prepare(
      `SELECT COALESCE(SUM(v.size_bytes), 0) AS used
       FROM library_item_versions v
       JOIN library_items i ON i.id = v.item_id AND i.tenant_id = v.tenant_id
       WHERE ${whereSql}`,
    ).get(...params) as { used: number };
    return Number(row.used ?? 0);
  }

  async listLibraryItems(scope: LibraryAccessScope, options: LibraryListOptions = {}): Promise<LibraryListPage> {
    const access = libraryAccessWhere(scope, () => '?');
    const parent = parentCondition(options.parentId);
    const name = nameCondition(options.q);
    const kind = options.excludeFolders ? `kind <> 'folder'` : '1=1';
    const where = `tenant_id=? AND deleted_at IS NULL AND (${access.sql}) AND ${parent.sql} AND ${name.sql} AND ${kind}`;
    const params = [scope.tenantId, ...access.params, ...parent.params, ...name.params];
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS total FROM library_items WHERE ${where}`).get(...params) as { total: number }).total);
    const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
    const offset = Math.max(0, options.offset ?? 0);
    const rows = this.db.prepare(
      `SELECT ${LIBRARY_ITEM_COLUMNS} FROM library_items WHERE ${where}
       ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`,
    ).all(...params, limit, offset) as Record<string, unknown>[];
    return { items: rows.map(mapLibraryItemRow), total };
  }

  async listLibraryFolders(scope: LibraryAccessScope): Promise<LibraryItem[]> {
    const access = libraryAccessWhere(scope, () => '?');
    const rows = this.db.prepare(
      `SELECT ${LIBRARY_ITEM_COLUMNS} FROM library_items WHERE tenant_id=? AND deleted_at IS NULL AND kind='folder' AND (${access.sql})
       ORDER BY name ASC`,
    ).all(scope.tenantId, ...access.params) as Record<string, unknown>[];
    return rows.map(mapLibraryItemRow);
  }

  async getLibraryItem(id: string, tenantId: string): Promise<LibraryItem | undefined> {
    const row = this.db.prepare('SELECT * FROM library_items WHERE id=? AND tenant_id=?').get(id, tenantId) as Record<string, unknown> | undefined;
    return row ? mapLibraryItemRow(row) : undefined;
  }

  async getLibraryItems(ids: string[], tenantId: string): Promise<LibraryItem[]> {
    const unique = [...new Set(ids.filter(Boolean))];
    if (unique.length === 0) return [];
    const placeholders = unique.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT * FROM library_items WHERE tenant_id=? AND id IN (${placeholders})`)
      .all(tenantId, ...unique) as Record<string, unknown>[];
    return rows.map(mapLibraryItemRow);
  }

  async getLibraryUsage(scope: LibraryAccessScope & { space: LibrarySpace; spaceId?: string }, quotaBytes: number): Promise<LibraryUsage> {
    const access = libraryAccessWhere(scope, () => '?');
    const spaceId = scope.spaceId;
    const spaceFilter = spaceId ? ' AND space_id=?' : '';
    const params = [scope.tenantId, ...access.params, ...(spaceId ? [spaceId] : [])];
    const row = this.db.prepare(
      `SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_items
       WHERE tenant_id=? AND deleted_at IS NULL AND (${access.sql})${spaceFilter}`,
    ).get(...params) as { used: number };
    const versions = this.versionBytes(
      `i.tenant_id=? AND i.deleted_at IS NULL AND (${access.sql})${spaceId ? ' AND i.space_id=?' : ''}`,
      params,
    );
    return { usedBytes: Number(row.used) + versions, quotaBytes };
  }

  async listLibrarySpaceUsage(scope: LibraryAccessScope & { space: LibrarySpace }, quotaBytes: number): Promise<LibrarySpaceUsage[]> {
    const rows = this.db.prepare(
      `SELECT space_id, COALESCE(SUM(size_bytes), 0) AS used FROM library_items
       WHERE tenant_id=? AND space=? AND deleted_at IS NULL GROUP BY space_id`,
    ).all(scope.tenantId, scope.space) as { space_id: string; used: number }[];
    const versionRows = this.db.prepare(
      `SELECT i.space_id AS space_id, COALESCE(SUM(v.size_bytes), 0) AS used
       FROM library_item_versions v
       JOIN library_items i ON i.id = v.item_id AND i.tenant_id = v.tenant_id
       WHERE i.tenant_id=? AND i.space=? AND i.deleted_at IS NULL GROUP BY i.space_id`,
    ).all(scope.tenantId, scope.space) as { space_id: string; used: number }[];
    const merged = new Map<string, number>();
    for (const row of rows) merged.set(row.space_id, Number(row.used ?? 0));
    for (const row of versionRows) merged.set(row.space_id, (merged.get(row.space_id) ?? 0) + Number(row.used ?? 0));
    const allowed = (spaceId: string): boolean => {
      if (scope.restricted) return spaceId === 'all';
      if (scope.space === 'personal') return spaceId === scope.userId;
      if (scope.admin) return true;
      return spaceId === 'all' || scope.deptIds.includes(spaceId) || (scope.memberSpaceIds ?? []).includes(spaceId);
    };
    return [...merged.entries()]
      .filter(([spaceId]) => allowed(spaceId))
      .map(([spaceId, used]) => ({ spaceId, usedBytes: used, quotaBytes }));
  }

  async createLibraryItem(item: LibraryItem, quotas: LibraryQuotas): Promise<void> {
    this.db.transaction(() => {
      const space = this.db.prepare(
        'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_items WHERE tenant_id=? AND space=? AND space_id=? AND deleted_at IS NULL',
      ).get(item.tenantId, item.space, item.spaceId) as { used: number };
      const spaceVersions = this.versionBytes(
        'i.tenant_id=? AND i.space=? AND i.space_id=? AND i.deleted_at IS NULL',
        [item.tenantId, item.space, item.spaceId],
      );
      if (Number(space.used) + spaceVersions + item.sizeBytes > quotas.spaceBytes) throw new LibraryStoreError('quota_exceeded');
      const tenant = this.db.prepare(
        'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_items WHERE tenant_id=? AND deleted_at IS NULL',
      ).get(item.tenantId) as { used: number };
      const tenantVersions = this.versionBytes('i.tenant_id=? AND i.deleted_at IS NULL', [item.tenantId]);
      if (Number(tenant.used) + tenantVersions + item.sizeBytes > quotas.tenantBytes) throw new LibraryStoreError('tenant_quota_exceeded');
      this.db.prepare(
        `INSERT INTO library_items (
          id, tenant_id, space, space_id, parent_id, kind, name, mime_type, size_bytes,
          object_key, url, sensitivity, owner_id, updated_by, created_at, updated_at, deleted_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`,
      ).run(
        item.id, item.tenantId, item.space, item.spaceId, item.parentId ?? null, item.kind,
        item.name, item.mimeType ?? null, item.sizeBytes, item.objectKey ?? null, item.url ?? null,
        item.sensitivity, item.ownerId, item.updatedBy, item.createdAt, item.updatedAt,
      );
    })();
  }

  async updateLibraryItem(item: LibraryItem, quotas: LibraryQuotas): Promise<void> {
    this.db.transaction(() => {
      const current = this.db.prepare(
        'SELECT size_bytes, space, space_id FROM library_items WHERE id=? AND tenant_id=? AND deleted_at IS NULL',
      ).get(item.id, item.tenantId) as { size_bytes: number; space: string; space_id: string } | undefined;
      if (!current) throw new LibraryStoreError('not_found');
      // 空间归属**以库里为准** —— 空间不可迁移，用调用方传的值算配额会算错空间。
      const space = this.db.prepare(
        'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_items WHERE tenant_id=? AND space=? AND space_id=? AND deleted_at IS NULL',
      ).get(item.tenantId, current.space, current.space_id) as { used: number };
      const spaceVersions = this.versionBytes(
        'i.tenant_id=? AND i.space=? AND i.space_id=? AND i.deleted_at IS NULL',
        [item.tenantId, current.space, current.space_id],
      );
      if (Number(space.used) + spaceVersions - Number(current.size_bytes) + item.sizeBytes > quotas.spaceBytes) {
        throw new LibraryStoreError('quota_exceeded');
      }
      const tenant = this.db.prepare(
        'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_items WHERE tenant_id=? AND deleted_at IS NULL',
      ).get(item.tenantId) as { used: number };
      const tenantVersions = this.versionBytes('i.tenant_id=? AND i.deleted_at IS NULL', [item.tenantId]);
      if (Number(tenant.used) + tenantVersions - Number(current.size_bytes) + item.sizeBytes > quotas.tenantBytes) {
        throw new LibraryStoreError('tenant_quota_exceeded');
      }
      this.db.prepare(
        `UPDATE library_items SET
          name=?, parent_id=?, mime_type=?, size_bytes=?, object_key=?, url=?,
          sensitivity=?, updated_by=?, updated_at=?
         WHERE id=? AND tenant_id=?`,
      ).run(
        item.name, item.parentId ?? null, item.mimeType ?? null, item.sizeBytes,
        item.objectKey ?? null, item.url ?? null, item.sensitivity, item.updatedBy,
        item.updatedAt, item.id, item.tenantId,
      );
    })();
  }

  async deleteLibraryItem(id: string, tenantId: string): Promise<boolean> {
    return this.db.transaction(() => {
      const current = this.getLibraryItemSync(id, tenantId);
      if (!current || current.deletedAt) return false;
      if (current.kind === 'folder') {
        const child = this.db.prepare(
          'SELECT 1 FROM library_items WHERE tenant_id=? AND parent_id=? AND deleted_at IS NULL LIMIT 1',
        ).get(tenantId, id);
        if (child) throw new LibraryStoreError('folder_not_empty');
      }
      return this.db.prepare(
        'UPDATE library_items SET deleted_at=?, updated_at=? WHERE id=? AND tenant_id=? AND deleted_at IS NULL',
      ).run(new Date().toISOString(), new Date().toISOString(), id, tenantId).changes === 1;
    })();
  }

  async restoreLibraryItem(id: string, tenantId: string, quotas: LibraryQuotas): Promise<boolean> {
    return this.db.transaction(() => {
      const current = this.getLibraryItemSync(id, tenantId);
      if (!current || !current.deletedAt) return false;
      if (current.parentId) {
        const parent = this.getLibraryItemSync(current.parentId, tenantId);
        if (!parent || parent.deletedAt || parent.space !== current.space || parent.spaceId !== current.spaceId) {
          throw new LibraryStoreError('parent_deleted');
        }
      }
      const ownVersions = Number((this.db.prepare(
        'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_item_versions WHERE tenant_id=? AND item_id=?',
      ).get(tenantId, id) as { used: number }).used ?? 0);
      const space = this.db.prepare(
        'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_items WHERE tenant_id=? AND space=? AND space_id=? AND deleted_at IS NULL',
      ).get(tenantId, current.space, current.spaceId) as { used: number };
      const spaceVersions = this.versionBytes(
        'i.tenant_id=? AND i.space=? AND i.space_id=? AND i.deleted_at IS NULL',
        [tenantId, current.space, current.spaceId],
      );
      if (Number(space.used) + spaceVersions + current.sizeBytes + ownVersions > quotas.spaceBytes) {
        throw new LibraryStoreError('quota_exceeded');
      }
      const tenant = this.db.prepare(
        'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_items WHERE tenant_id=? AND deleted_at IS NULL',
      ).get(tenantId) as { used: number };
      const tenantVersions = this.versionBytes('i.tenant_id=? AND i.deleted_at IS NULL', [tenantId]);
      if (Number(tenant.used) + tenantVersions + current.sizeBytes + ownVersions > quotas.tenantBytes) {
        throw new LibraryStoreError('tenant_quota_exceeded');
      }
      // 目录允许有子项；同级重名仍由部分唯一索引拦截。
      return this.db.prepare(
        'UPDATE library_items SET deleted_at=NULL, updated_at=? WHERE id=? AND tenant_id=? AND deleted_at IS NOT NULL',
      ).run(new Date().toISOString(), id, tenantId).changes === 1;
    })();
  }

  async purgeLibraryItem(id: string, tenantId: string): Promise<LibraryItem | undefined> {
    return this.db.transaction(() => {
      const current = this.getLibraryItemSync(id, tenantId);
      if (!current || !current.deletedAt) return undefined;
      if (current.kind === 'folder') {
        const child = this.db.prepare(
          'SELECT 1 FROM library_items WHERE tenant_id=? AND parent_id=? LIMIT 1',
        ).get(tenantId, id);
        if (child) throw new LibraryStoreError('folder_not_empty');
      }
      this.db.prepare('DELETE FROM library_item_versions WHERE tenant_id=? AND item_id=?').run(tenantId, id);
      this.db.prepare('DELETE FROM library_item_members WHERE tenant_id=? AND item_id=?').run(tenantId, id);
      this.db.prepare('DELETE FROM library_items WHERE id=? AND tenant_id=?').run(id, tenantId);
      return current;
    })();
  }

  async listLibraryTrash(
    scope: LibraryAccessScope,
    options: Pick<LibraryListOptions, 'limit' | 'offset' | 'q'> = {},
  ): Promise<LibraryListPage> {
    const access = libraryAccessWhere(scope, () => '?');
    const name = nameCondition(options.q);
    const where = `tenant_id=? AND deleted_at IS NOT NULL AND (${access.sql}) AND ${name.sql}`;
    const params = [scope.tenantId, ...access.params, ...name.params];
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS total FROM library_items WHERE ${where}`).get(...params) as { total: number }).total);
    const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
    const offset = Math.max(0, options.offset ?? 0);
    const rows = this.db.prepare(
      `SELECT ${LIBRARY_ITEM_COLUMNS} FROM library_items WHERE ${where} ORDER BY deleted_at DESC, id DESC LIMIT ? OFFSET ?`,
    ).all(...params, limit, offset) as Record<string, unknown>[];
    return { items: rows.map(mapLibraryItemRow), total };
  }

  async listExpiredLibraryTrash(cutoffIso: string, limit = 200): Promise<LibraryItem[]> {
    const capped = Math.max(1, Math.min(Math.trunc(limit), 500));
    const rows = this.db.prepare(
      `SELECT ${LIBRARY_ITEM_COLUMNS} FROM library_items
       WHERE deleted_at IS NOT NULL AND deleted_at < ?
       ORDER BY deleted_at ASC, id ASC LIMIT ?`,
    ).all(cutoffIso, capped) as Record<string, unknown>[];
    return rows.map(mapLibraryItemRow);
  }


  // ===== 团队空间成员级 ACL =====

  async getLibrarySpaceRoles(tenantId: string, userId: string, deptIds: string[]): Promise<LibrarySpaceRoleMap> {
    const uniqueDepts = [...new Set(deptIds)];
    const params: unknown[] = [tenantId, userId, ...uniqueDepts];
    const deptClause = uniqueDepts.length
      ? ` OR (subject_type='department' AND subject_id IN (${uniqueDepts.map(() => '?').join(',')}))`
      : '';
    const rows = this.db.prepare(
      `SELECT space_id, role FROM library_space_members
       WHERE tenant_id=? AND ((subject_type='user' AND subject_id=?)${deptClause})`,
    ).all(...params) as Array<{ space_id: string; role: LibrarySpaceRole }>;
    const roles: LibrarySpaceRoleMap = {};
    for (const row of rows) {
      const current = roles[row.space_id];
      if (!current || LIBRARY_ROLE_RANK[row.role] > LIBRARY_ROLE_RANK[current]) roles[row.space_id] = row.role;
    }
    return roles;
  }

  async listLibrarySpaceMembers(tenantId: string, spaceId: string): Promise<LibrarySpaceMember[]> {
    const rows = this.db.prepare(
      'SELECT * FROM library_space_members WHERE tenant_id=? AND space_id=? ORDER BY subject_type ASC, subject_id ASC',
    ).all(tenantId, spaceId) as Record<string, unknown>[];
    return rows.map(mapLibrarySpaceMemberRow);
  }

  async upsertLibrarySpaceMember(member: LibrarySpaceMember): Promise<void> {
    this.db.prepare(
      `INSERT INTO library_space_members
        (tenant_id, space_id, subject_type, subject_id, role, created_by, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(tenant_id, space_id, subject_type, subject_id)
       DO UPDATE SET role=excluded.role, updated_at=excluded.updated_at`,
    ).run(
      member.tenantId, member.spaceId, member.subjectType, member.subjectId, member.role,
      member.createdBy, member.createdAt, member.updatedAt,
    );
  }

  async deleteLibrarySpaceMember(
    tenantId: string,
    spaceId: string,
    subjectType: LibraryMemberSubjectType,
    subjectId: string,
  ): Promise<boolean> {
    return this.db.prepare(
      'DELETE FROM library_space_members WHERE tenant_id=? AND space_id=? AND subject_type=? AND subject_id=?',
    ).run(tenantId, spaceId, subjectType, subjectId).changes === 1;
  }

  // ===== 目录级 ACL（按文件夹向下继承）=====

  async listLibraryItemMembers(tenantId: string, itemId: string): Promise<LibraryItemMember[]> {
    const rows = this.db.prepare(
      'SELECT * FROM library_item_members WHERE tenant_id=? AND item_id=? ORDER BY subject_type ASC, subject_id ASC',
    ).all(tenantId, itemId) as Record<string, unknown>[];
    return rows.map(mapLibraryItemMemberRow);
  }

  async upsertLibraryItemMember(member: LibraryItemMember): Promise<void> {
    this.db.prepare(
      `INSERT INTO library_item_members
        (tenant_id, item_id, subject_type, subject_id, role, created_by, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(tenant_id, item_id, subject_type, subject_id)
       DO UPDATE SET role=excluded.role, updated_at=excluded.updated_at`,
    ).run(
      member.tenantId, member.itemId, member.subjectType, member.subjectId, member.role,
      member.createdBy, member.createdAt, member.updatedAt,
    );
  }

  async deleteLibraryItemMember(
    tenantId: string,
    itemId: string,
    subjectType: LibraryMemberSubjectType,
    subjectId: string,
  ): Promise<boolean> {
    return this.db.prepare(
      'DELETE FROM library_item_members WHERE tenant_id=? AND item_id=? AND subject_type=? AND subject_id=?',
    ).run(tenantId, itemId, subjectType, subjectId).changes === 1;
  }

  async listLibraryFolderAclRoles(tenantId: string, userId: string, deptIds: string[]): Promise<LibrarySpaceRoleMap> {
    const uniqueDepts = [...new Set(deptIds)];
    const params: unknown[] = [tenantId, userId, ...uniqueDepts];
    const deptClause = uniqueDepts.length
      ? ` OR (subject_type='department' AND subject_id IN (${uniqueDepts.map(() => '?').join(',')}))`
      : '';
    const rows = this.db.prepare(
      `SELECT item_id, role FROM library_item_members
       WHERE tenant_id=? AND ((subject_type='user' AND subject_id=?)${deptClause})`,
    ).all(...params) as Array<{ item_id: string; role: LibrarySpaceRole }>;
    const roles: LibrarySpaceRoleMap = {};
    for (const row of rows) {
      const current = roles[row.item_id];
      if (!current || LIBRARY_ROLE_RANK[row.role] > LIBRARY_ROLE_RANK[current]) roles[row.item_id] = row.role;
    }
    return roles;
  }

  async listLibraryFolderParents(tenantId: string): Promise<Record<string, string | undefined>> {
    const rows = this.db.prepare(
      `SELECT id, parent_id FROM library_items
       WHERE tenant_id=? AND kind='folder' AND deleted_at IS NULL`,
    ).all(tenantId) as Array<{ id: string; parent_id: string | null }>;
    const map: Record<string, string | undefined> = {};
    for (const row of rows) map[row.id] = row.parent_id ?? undefined;
    return map;
  }

  async listLibraryFolderSubtreeIds(tenantId: string, rootIds: string[]): Promise<string[]> {
    const roots = [...new Set(rootIds.filter(Boolean))];
    if (roots.length === 0) return [];
    const rows = this.db.prepare(
      `WITH RECURSIVE sub(id) AS (
         SELECT id FROM library_items WHERE tenant_id=? AND id IN (${roots.map(() => '?').join(',')})
         UNION
         SELECT i.id FROM library_items i JOIN sub ON i.parent_id = sub.id
       ) SELECT id FROM sub`,
    ).all(tenantId, ...roots) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  // ===== 文件版本历史 =====

  async listLibraryItemVersions(tenantId: string, itemId: string): Promise<LibraryItemVersion[]> {
    const rows = this.db.prepare(
      'SELECT * FROM library_item_versions WHERE tenant_id=? AND item_id=? ORDER BY version DESC',
    ).all(tenantId, itemId) as Record<string, unknown>[];
    return rows.map(mapLibraryItemVersionRow);
  }

  async getLibraryItemVersion(tenantId: string, itemId: string, version: number): Promise<LibraryItemVersion | undefined> {
    const row = this.db.prepare(
      'SELECT * FROM library_item_versions WHERE tenant_id=? AND item_id=? AND version=?',
    ).get(tenantId, itemId, version) as Record<string, unknown> | undefined;
    return row ? mapLibraryItemVersionRow(row) : undefined;
  }

  async replaceLibraryItemContent(
    item: LibraryItem,
    previous: LibraryItemVersion,
    quotas: LibraryQuotas,
    retention: number,
  ): Promise<{ item: LibraryItem; prunedObjectKeys: string[] }> {
    return this.db.transaction(() => {
      const current = this.getLibraryItemSync(item.id, item.tenantId);
      if (!current || current.deletedAt || current.kind !== 'file') throw new LibraryStoreError('not_found');
      // 空间归属以库里为准（空间不可迁移）。
      const itemsUsed = Number((this.db.prepare(
        'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_items WHERE tenant_id=? AND space=? AND space_id=? AND deleted_at IS NULL',
      ).get(item.tenantId, current.space, current.spaceId) as { used: number }).used ?? 0);
      const versionsUsed = this.versionBytes(
        'i.tenant_id=? AND i.space=? AND i.space_id=? AND i.deleted_at IS NULL',
        [item.tenantId, current.space, current.spaceId],
      );
      // 旧当前版变为历史版本：净增量 = 新版本大小（旧版大小仍计入版本占用）
      if (itemsUsed + versionsUsed + item.sizeBytes > quotas.spaceBytes) throw new LibraryStoreError('quota_exceeded');
      const tenantItemsUsed = Number((this.db.prepare(
        'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_items WHERE tenant_id=? AND deleted_at IS NULL',
      ).get(item.tenantId) as { used: number }).used ?? 0);
      const tenantVersionsUsed = this.versionBytes('i.tenant_id=? AND i.deleted_at IS NULL', [item.tenantId]);
      if (tenantItemsUsed + tenantVersionsUsed + item.sizeBytes > quotas.tenantBytes) {
        throw new LibraryStoreError('tenant_quota_exceeded');
      }
      this.db.prepare(
        `INSERT INTO library_item_versions
          (tenant_id, item_id, version, object_key, size_bytes, sha256, mime_type, created_by, created_at)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(tenant_id, item_id, version) DO UPDATE SET
           object_key=excluded.object_key, size_bytes=excluded.size_bytes, sha256=excluded.sha256,
           mime_type=excluded.mime_type, created_by=excluded.created_by, created_at=excluded.created_at`,
      ).run(
        previous.tenantId, previous.itemId, previous.version, previous.objectKey, previous.sizeBytes,
        previous.sha256 ?? null, previous.mimeType ?? null, previous.createdBy, previous.createdAt,
      );
      const nextVersion = Number(current.version ?? 1) + 1;
      this.db.prepare(
        `UPDATE library_items SET
          mime_type=?, size_bytes=?, object_key=?, version=?, updated_by=?, updated_at=?
         WHERE id=? AND tenant_id=?`,
      ).run(
        item.mimeType ?? null, item.sizeBytes, item.objectKey ?? null, nextVersion,
        item.updatedBy, item.updatedAt, item.id, item.tenantId,
      );
      const keepHistorical = Math.max(0, Math.floor(retention) - 1);
      const versions = this.db.prepare(
        'SELECT version, object_key FROM library_item_versions WHERE tenant_id=? AND item_id=? ORDER BY version DESC',
      ).all(item.tenantId, item.id) as Array<{ version: number; object_key: string }>;
      const pruned = versions.slice(keepHistorical);
      const prunedObjectKeys: string[] = [];
      for (const row of pruned) {
        this.db.prepare(
          'DELETE FROM library_item_versions WHERE tenant_id=? AND item_id=? AND version=?',
        ).run(item.tenantId, item.id, row.version);
        if (row.object_key) prunedObjectKeys.push(row.object_key);
      }
      return { item: this.getLibraryItemSync(item.id, item.tenantId) as LibraryItem, prunedObjectKeys };
    })();
  }

  private getLibraryItemSync(id: string, tenantId: string): LibraryItem | undefined {
    const row = this.db.prepare('SELECT * FROM library_items WHERE id=? AND tenant_id=?').get(id, tenantId) as Record<string, unknown> | undefined;
    return row ? mapLibraryItemRow(row) : undefined;
  }
}
