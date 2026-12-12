import type Database from 'better-sqlite3';
import { SQL as LIBRARY_MIGRATION_SQL } from './migrations/0002_library_space/sqlite.js';
import { LIBRARY_TRASH_INDEX_SQL } from './migrations/0003_library_trash/sqlite.js';
import { sensitivitiesUpTo } from '../knowledge.js';
import type {
  LibraryItem,
  LibrarySpace,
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
      const deptIds = [...new Set([...scope.deptIds, 'all'])];
      spaces.push(`(space='team' AND space_id IN (${deptIds.map(add).join(',')}))`);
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
  };
}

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
    const index = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_library_sibling_name_active'").get() as { sql?: string } | undefined;
    this.db.exec('DROP INDEX IF EXISTS idx_library_sibling_name');
    if (!index) this.db.exec(LIBRARY_TRASH_INDEX_SQL);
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
      `SELECT * FROM library_items WHERE ${where}
       ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`,
    ).all(...params, limit, offset) as Record<string, unknown>[];
    return { items: rows.map(mapLibraryItemRow), total };
  }

  async listLibraryFolders(scope: LibraryAccessScope): Promise<LibraryItem[]> {
    const access = libraryAccessWhere(scope, () => '?');
    const rows = this.db.prepare(
      `SELECT * FROM library_items WHERE tenant_id=? AND deleted_at IS NULL AND kind='folder' AND (${access.sql})
       ORDER BY name ASC`,
    ).all(scope.tenantId, ...access.params) as Record<string, unknown>[];
    return rows.map(mapLibraryItemRow);
  }

  async getLibraryItem(id: string, tenantId: string): Promise<LibraryItem | undefined> {
    const row = this.db.prepare('SELECT * FROM library_items WHERE id=? AND tenant_id=?').get(id, tenantId) as Record<string, unknown> | undefined;
    return row ? mapLibraryItemRow(row) : undefined;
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
    return { usedBytes: Number(row.used), quotaBytes };
  }

  async listLibrarySpaceUsage(scope: LibraryAccessScope & { space: LibrarySpace }, quotaBytes: number): Promise<LibrarySpaceUsage[]> {
    const rows = this.db.prepare(
      `SELECT space_id, COALESCE(SUM(size_bytes), 0) AS used FROM library_items
       WHERE tenant_id=? AND space=? AND deleted_at IS NULL GROUP BY space_id`,
    ).all(scope.tenantId, scope.space) as { space_id: string; used: number }[];
    return rows
      .filter((row) => {
        if (scope.restricted) return row.space_id === 'all';
        if (scope.space === 'personal') return row.space_id === scope.userId;
        if (scope.admin) return true;
        return row.space_id === 'all' || scope.deptIds.includes(row.space_id);
      })
      .map((row) => ({ spaceId: row.space_id, usedBytes: Number(row.used), quotaBytes }));
  }

  async createLibraryItem(item: LibraryItem, quotas: LibraryQuotas): Promise<void> {
    this.db.transaction(() => {
      const space = this.db.prepare(
        'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_items WHERE tenant_id=? AND space=? AND space_id=? AND deleted_at IS NULL',
      ).get(item.tenantId, item.space, item.spaceId) as { used: number };
      if (Number(space.used) + item.sizeBytes > quotas.spaceBytes) throw new LibraryStoreError('quota_exceeded');
      const tenant = this.db.prepare(
        'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_items WHERE tenant_id=? AND deleted_at IS NULL',
      ).get(item.tenantId) as { used: number };
      if (Number(tenant.used) + item.sizeBytes > quotas.tenantBytes) throw new LibraryStoreError('tenant_quota_exceeded');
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
      if (Number(space.used) - Number(current.size_bytes) + item.sizeBytes > quotas.spaceBytes) {
        throw new LibraryStoreError('quota_exceeded');
      }
      const tenant = this.db.prepare(
        'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_items WHERE tenant_id=? AND deleted_at IS NULL',
      ).get(item.tenantId) as { used: number };
      if (Number(tenant.used) - Number(current.size_bytes) + item.sizeBytes > quotas.tenantBytes) {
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
      const space = this.db.prepare(
        'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_items WHERE tenant_id=? AND space=? AND space_id=? AND deleted_at IS NULL',
      ).get(tenantId, current.space, current.spaceId) as { used: number };
      if (Number(space.used) + current.sizeBytes > quotas.spaceBytes) throw new LibraryStoreError('quota_exceeded');
      const tenant = this.db.prepare(
        'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_items WHERE tenant_id=? AND deleted_at IS NULL',
      ).get(tenantId) as { used: number };
      if (Number(tenant.used) + current.sizeBytes > quotas.tenantBytes) throw new LibraryStoreError('tenant_quota_exceeded');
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
      `SELECT * FROM library_items WHERE ${where} ORDER BY deleted_at DESC, id DESC LIMIT ? OFFSET ?`,
    ).all(...params, limit, offset) as Record<string, unknown>[];
    return { items: rows.map(mapLibraryItemRow), total };
  }

  private getLibraryItemSync(id: string, tenantId: string): LibraryItem | undefined {
    const row = this.db.prepare('SELECT * FROM library_items WHERE id=? AND tenant_id=?').get(id, tenantId) as Record<string, unknown> | undefined;
    return row ? mapLibraryItemRow(row) : undefined;
  }
}
