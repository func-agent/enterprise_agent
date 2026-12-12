import type { Pool, PoolClient, QueryResult } from 'pg';
import { SQL as LIBRARY_MIGRATION_SQL } from './migrations/0002_library_space/postgres.js';
import { LIBRARY_TRASH_INDEX_SQL } from './migrations/0003_library_trash/postgres.js';
import type { LibraryItem, LibrarySpace, LibraryUsage } from '../types.js';
import {
  escapeLikePattern,
  libraryAccessWhere,
  LibraryStoreError,
  mapLibraryItemRow,
  type LibraryAccessScope,
  type LibraryListOptions,
  type LibraryListPage,
  type LibraryQuotas,
  type LibrarySpaceUsage,
  type LibraryStore,
} from './library.js';

export const PG_LIBRARY_SCHEMA = LIBRARY_MIGRATION_SQL;

function parentCondition(parentId: string | null | undefined, offset: number): { sql: string; params: unknown[] } {
  if (parentId === undefined) return { sql: '1=1', params: [] };
  if (parentId === null) return { sql: 'parent_id IS NULL', params: [] };
  return { sql: `parent_id = $${offset}`, params: [parentId] };
}

function nameCondition(q: string | undefined, offset: number): { sql: string; params: unknown[] } {
  const keyword = (q ?? '').trim();
  if (!keyword) return { sql: '1=1', params: [] };
  return {
    sql: `LOWER(name) LIKE '%' || LOWER($${offset}) || '%' ESCAPE '\\'`,
    params: [escapeLikePattern(keyword)],
  };
}

export class PgLibraryStore implements LibraryStore {
  constructor(private readonly pool: Pool) {}

  async init(query: (text: string, values?: unknown[]) => Promise<QueryResult>): Promise<void> {
    await query('ALTER TABLE library_items ADD COLUMN IF NOT EXISTS deleted_at TEXT');
    const index = await query('SELECT indexdef AS definition FROM pg_indexes WHERE schemaname = current_schema() AND indexname = $1', ['idx_library_sibling_name_active']);
    await query('DROP INDEX IF EXISTS idx_library_sibling_name');
    if (!index.rows[0]) await query(LIBRARY_TRASH_INDEX_SQL);
  }

  async listLibraryItems(scope: LibraryAccessScope, options: LibraryListOptions = {}): Promise<LibraryListPage> {
    const access = libraryAccessWhere(scope, (index) => `$${index + 1}`);
    let cursor = access.params.length + 2;
    const parent = parentCondition(options.parentId, cursor);
    cursor += parent.params.length;
    const name = nameCondition(options.q, cursor);
    cursor += name.params.length;
    const kind = options.excludeFolders ? `kind <> 'folder'` : '1=1';
    const where = `tenant_id=$1 AND deleted_at IS NULL AND (${access.sql}) AND ${parent.sql} AND ${name.sql} AND ${kind}`;
    const params = [scope.tenantId, ...access.params, ...parent.params, ...name.params];
    const counted = await this.pool.query(`SELECT COUNT(*)::int AS total FROM library_items WHERE ${where}`, params);
    const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
    const offset = Math.max(0, options.offset ?? 0);
    const result = await this.pool.query(
      `SELECT * FROM library_items WHERE ${where}
       ORDER BY updated_at DESC, id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );
    return {
      items: result.rows.map(mapLibraryItemRow),
      total: Number(counted.rows[0]?.total ?? 0),
    };
  }

  async listLibraryFolders(scope: LibraryAccessScope): Promise<LibraryItem[]> {
    const access = libraryAccessWhere(scope, (index) => `$${index + 1}`);
    const result = await this.pool.query(
      `SELECT * FROM library_items WHERE tenant_id=$1 AND deleted_at IS NULL AND kind='folder' AND (${access.sql})
       ORDER BY name ASC`,
      [scope.tenantId, ...access.params],
    );
    return result.rows.map(mapLibraryItemRow);
  }

  async getLibraryItem(id: string, tenantId: string): Promise<LibraryItem | undefined> {
    const result = await this.pool.query('SELECT * FROM library_items WHERE id=$1 AND tenant_id=$2', [id, tenantId]);
    return result.rows[0] ? mapLibraryItemRow(result.rows[0]) : undefined;
  }

  async getLibraryUsage(scope: LibraryAccessScope & { space: LibrarySpace; spaceId?: string }, quotaBytes: number): Promise<LibraryUsage> {
    const access = libraryAccessWhere(scope, (index) => `$${index + 1}`);
    const spaceId = scope.spaceId;
    const spaceFilter = spaceId ? ` AND space_id=$${access.params.length + 2}` : '';
    const params = [scope.tenantId, ...access.params, ...(spaceId ? [spaceId] : [])];
    const result = await this.pool.query(
      `SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_items
       WHERE tenant_id=$1 AND deleted_at IS NULL AND (${access.sql})${spaceFilter}`,
      params,
    );
    return { usedBytes: Number(result.rows[0]?.used ?? 0), quotaBytes };
  }

  async listLibrarySpaceUsage(scope: LibraryAccessScope & { space: LibrarySpace }, quotaBytes: number): Promise<LibrarySpaceUsage[]> {
    const result = await this.pool.query(
      `SELECT space_id, COALESCE(SUM(size_bytes), 0) AS used FROM library_items
       WHERE tenant_id=$1 AND space=$2 AND deleted_at IS NULL GROUP BY space_id`,
      [scope.tenantId, scope.space],
    );
    return result.rows
      .filter((row: { space_id: string }) => {
        if (scope.restricted) return row.space_id === 'all';
        if (scope.space === 'personal') return row.space_id === scope.userId;
        if (scope.admin) return true;
        return row.space_id === 'all' || scope.deptIds.includes(row.space_id);
      })
      .map((row: { space_id: string; used: string | number }) => ({
        spaceId: row.space_id,
        usedBytes: Number(row.used),
        quotaBytes,
      }));
  }

  async createLibraryItem(item: LibraryItem, quotas: LibraryQuotas): Promise<void> {
    await this.transaction(async (client) => {
      // 锁顺序固定：**先租户后空间** —— 两条路径都按这个顺序拿锁，不会死锁。
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`library-tenant:${item.tenantId}`]);
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`library:${item.tenantId}:${item.space}:${item.spaceId}`]);
      const space = await client.query(
        'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_items WHERE tenant_id=$1 AND space=$2 AND space_id=$3 AND deleted_at IS NULL',
        [item.tenantId, item.space, item.spaceId],
      );
      if (Number(space.rows[0]?.used ?? 0) + item.sizeBytes > quotas.spaceBytes) throw new LibraryStoreError('quota_exceeded');
      const tenant = await client.query(
        'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_items WHERE tenant_id=$1 AND deleted_at IS NULL',
        [item.tenantId],
      );
      if (Number(tenant.rows[0]?.used ?? 0) + item.sizeBytes > quotas.tenantBytes) throw new LibraryStoreError('tenant_quota_exceeded');
      await client.query(
        `INSERT INTO library_items (
          id, tenant_id, space, space_id, parent_id, kind, name, mime_type, size_bytes,
          object_key, url, sensitivity, owner_id, updated_by, created_at, updated_at, deleted_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,NULL)`,
        [
          item.id, item.tenantId, item.space, item.spaceId, item.parentId ?? null, item.kind,
          item.name, item.mimeType ?? null, item.sizeBytes, item.objectKey ?? null, item.url ?? null,
          item.sensitivity, item.ownerId, item.updatedBy, item.createdAt, item.updatedAt,
        ],
      );
    });
  }

  async updateLibraryItem(item: LibraryItem, quotas: LibraryQuotas): Promise<void> {
    await this.transaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`library-tenant:${item.tenantId}`]);
      const current = await client.query(
        'SELECT size_bytes, space, space_id FROM library_items WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL FOR UPDATE',
        [item.id, item.tenantId],
      );
      if (!current.rows[0]) throw new LibraryStoreError('not_found');
      // 空间归属**以库里为准** —— 空间不可迁移，用调用方传的值算配额会算错空间。
      const space = await client.query(
        'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_items WHERE tenant_id=$1 AND space=$2 AND space_id=$3 AND deleted_at IS NULL',
        [item.tenantId, current.rows[0].space, current.rows[0].space_id],
      );
      if (Number(space.rows[0]?.used ?? 0) - Number(current.rows[0].size_bytes) + item.sizeBytes > quotas.spaceBytes) {
        throw new LibraryStoreError('quota_exceeded');
      }
      const tenant = await client.query(
        'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_items WHERE tenant_id=$1 AND deleted_at IS NULL',
        [item.tenantId],
      );
      if (Number(tenant.rows[0]?.used ?? 0) - Number(current.rows[0].size_bytes) + item.sizeBytes > quotas.tenantBytes) {
        throw new LibraryStoreError('tenant_quota_exceeded');
      }
      await client.query(
        `UPDATE library_items SET
          name=$1, parent_id=$2, mime_type=$3, size_bytes=$4, object_key=$5, url=$6,
          sensitivity=$7, updated_by=$8, updated_at=$9
         WHERE id=$10 AND tenant_id=$11`,
        [
          item.name, item.parentId ?? null, item.mimeType ?? null, item.sizeBytes,
          item.objectKey ?? null, item.url ?? null, item.sensitivity, item.updatedBy,
          item.updatedAt, item.id, item.tenantId,
        ],
      );
    });
  }

  async deleteLibraryItem(id: string, tenantId: string): Promise<boolean> {
    return this.transaction(async (client) => {
      const current = await client.query(
        'SELECT kind FROM library_items WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL FOR UPDATE',
        [id, tenantId],
      );
      if (!current.rows[0]) return false;
      if (current.rows[0].kind === 'folder') {
        const child = await client.query(
          'SELECT 1 FROM library_items WHERE tenant_id=$1 AND parent_id=$2 AND deleted_at IS NULL LIMIT 1',
          [tenantId, id],
        );
        if (child.rowCount) throw new LibraryStoreError('folder_not_empty');
      }
      const now = new Date().toISOString();
      const result = await client.query(
        'UPDATE library_items SET deleted_at=$1, updated_at=$1 WHERE id=$2 AND tenant_id=$3 AND deleted_at IS NULL',
        [now, id, tenantId],
      );
      return result.rowCount === 1;
    });
  }

  async restoreLibraryItem(id: string, tenantId: string, quotas: LibraryQuotas): Promise<boolean> {
    return this.transaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`library-tenant:${tenantId}`]);
      const current = await client.query(
        'SELECT * FROM library_items WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NOT NULL FOR UPDATE',
        [id, tenantId],
      );
      if (!current.rows[0]) return false;
      const item = mapLibraryItemRow(current.rows[0]);
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`library:${tenantId}:${item.space}:${item.spaceId}`]);
      if (item.parentId) {
        const parent = await client.query(
          'SELECT 1 FROM library_items WHERE id=$1 AND tenant_id=$2 AND space=$3 AND space_id=$4 AND deleted_at IS NULL',
          [item.parentId, tenantId, item.space, item.spaceId],
        );
        if (!parent.rowCount) throw new LibraryStoreError('parent_deleted');
      }
      const space = await client.query(
        'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_items WHERE tenant_id=$1 AND space=$2 AND space_id=$3 AND deleted_at IS NULL',
        [tenantId, item.space, item.spaceId],
      );
      if (Number(space.rows[0]?.used ?? 0) + item.sizeBytes > quotas.spaceBytes) throw new LibraryStoreError('quota_exceeded');
      const tenant = await client.query(
        'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_items WHERE tenant_id=$1 AND deleted_at IS NULL',
        [tenantId],
      );
      if (Number(tenant.rows[0]?.used ?? 0) + item.sizeBytes > quotas.tenantBytes) throw new LibraryStoreError('tenant_quota_exceeded');
      const result = await client.query(
        'UPDATE library_items SET deleted_at=NULL, updated_at=$1 WHERE id=$2 AND tenant_id=$3 AND deleted_at IS NOT NULL',
        [new Date().toISOString(), id, tenantId],
      );
      return result.rowCount === 1;
    });
  }

  async purgeLibraryItem(id: string, tenantId: string): Promise<LibraryItem | undefined> {
    return this.transaction(async (client) => {
      const current = await client.query(
        'SELECT * FROM library_items WHERE id=$1 AND tenant_id=$2 FOR UPDATE',
        [id, tenantId],
      );
      if (!current.rows[0] || !current.rows[0].deleted_at) return undefined;
      if (current.rows[0].kind === 'folder') {
        const child = await client.query(
          'SELECT 1 FROM library_items WHERE tenant_id=$1 AND parent_id=$2 LIMIT 1',
          [tenantId, id],
        );
        if (child.rowCount) throw new LibraryStoreError('folder_not_empty');
      }
      await client.query('DELETE FROM library_items WHERE id=$1 AND tenant_id=$2', [id, tenantId]);
      return mapLibraryItemRow(current.rows[0]);
    });
  }

  async listLibraryTrash(
    scope: LibraryAccessScope,
    options: Pick<LibraryListOptions, 'limit' | 'offset' | 'q'> = {},
  ): Promise<LibraryListPage> {
    const access = libraryAccessWhere(scope, (index) => `$${index + 1}`);
    const name = nameCondition(options.q, access.params.length + 2);
    const where = `tenant_id=$1 AND deleted_at IS NOT NULL AND (${access.sql}) AND ${name.sql}`;
    const params = [scope.tenantId, ...access.params, ...name.params];
    const counted = await this.pool.query(`SELECT COUNT(*)::int AS total FROM library_items WHERE ${where}`, params);
    const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
    const offset = Math.max(0, options.offset ?? 0);
    const result = await this.pool.query(
      `SELECT * FROM library_items WHERE ${where} ORDER BY deleted_at DESC, id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );
    return { items: result.rows.map(mapLibraryItemRow), total: Number(counted.rows[0]?.total ?? 0) };
  }

  private async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Preserve the original failure.
      }
      throw err;
    } finally {
      client.release();
    }
  }
}
