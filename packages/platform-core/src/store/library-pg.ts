import type { Pool, PoolClient, QueryResult } from 'pg';
import { SQL as LIBRARY_MIGRATION_SQL } from './migrations/0002_library_space/postgres.js';
import { LIBRARY_TRASH_INDEX_SQL } from './migrations/0003_library_trash/postgres.js';
import type {
  LibraryItem,
  LibraryItemMember,
  LibraryItemVersion,
  LibraryMemberSubjectType,
  LibrarySpace,
  LibrarySpaceMember,
  LibrarySpaceRole,
  LibrarySpaceRoleMap,
  LibraryUsage,
} from '../types.js';
import {
  escapeLikePattern,
  libraryAccessWhere,
  LIBRARY_ITEM_COLUMNS,
  LIBRARY_ROLE_RANK,
  LibraryStoreError,
  mapLibraryItemRow,
  mapLibraryItemMemberRow,
  mapLibraryItemVersionRow,
  mapLibrarySpaceMemberRow,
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
    await query('ALTER TABLE library_items ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1');
    const index = await query('SELECT indexdef AS definition FROM pg_indexes WHERE schemaname = current_schema() AND indexname = $1', ['idx_library_sibling_name_active']);
    await query('DROP INDEX IF EXISTS idx_library_sibling_name');
    if (!index.rows[0]) await query(LIBRARY_TRASH_INDEX_SQL);
  }

  /** 历史版本占用（只统计未删除的 item 下的版本）。 */
  private async versionBytes(
    queryable: { query: (text: string, values?: unknown[]) => Promise<QueryResult> },
    whereSql: string,
    params: unknown[],
  ): Promise<number> {
    const result = await queryable.query(
      `SELECT COALESCE(SUM(v.size_bytes), 0) AS used
       FROM library_item_versions v
       JOIN library_items i ON i.id = v.item_id AND i.tenant_id = v.tenant_id
       WHERE ${whereSql}`,
      params,
    );
    return Number(result.rows[0]?.used ?? 0);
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
      `SELECT ${LIBRARY_ITEM_COLUMNS} FROM library_items WHERE ${where}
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
      `SELECT ${LIBRARY_ITEM_COLUMNS} FROM library_items WHERE tenant_id=$1 AND deleted_at IS NULL AND kind='folder' AND (${access.sql})
       ORDER BY name ASC`,
      [scope.tenantId, ...access.params],
    );
    return result.rows.map(mapLibraryItemRow);
  }

  async getLibraryItem(id: string, tenantId: string): Promise<LibraryItem | undefined> {
    const result = await this.pool.query('SELECT * FROM library_items WHERE id=$1 AND tenant_id=$2', [id, tenantId]);
    return result.rows[0] ? mapLibraryItemRow(result.rows[0]) : undefined;
  }

  async getLibraryItems(ids: string[], tenantId: string): Promise<LibraryItem[]> {
    const unique = [...new Set(ids.filter(Boolean))];
    if (unique.length === 0) return [];
    const result = await this.pool.query(
      'SELECT * FROM library_items WHERE tenant_id=$1 AND id = ANY($2::text[])',
      [tenantId, unique],
    );
    return result.rows.map(mapLibraryItemRow);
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
    const versions = await this.pool.query(
      `SELECT COALESCE(SUM(v.size_bytes), 0) AS used FROM library_item_versions v
       JOIN library_items i ON i.id = v.item_id AND i.tenant_id = v.tenant_id
       WHERE i.tenant_id=$1 AND i.deleted_at IS NULL AND (${access.sql})${spaceId ? ` AND i.space_id=$${access.params.length + 2}` : ''}`,
      params,
    );
    return { usedBytes: Number(result.rows[0]?.used ?? 0) + Number(versions.rows[0]?.used ?? 0), quotaBytes };
  }

  async listLibrarySpaceUsage(scope: LibraryAccessScope & { space: LibrarySpace }, quotaBytes: number): Promise<LibrarySpaceUsage[]> {
    const result = await this.pool.query(
      `SELECT space_id, COALESCE(SUM(size_bytes), 0) AS used FROM library_items
       WHERE tenant_id=$1 AND space=$2 AND deleted_at IS NULL GROUP BY space_id`,
      [scope.tenantId, scope.space],
    );
    const versions = await this.pool.query(
      `SELECT i.space_id AS space_id, COALESCE(SUM(v.size_bytes), 0) AS used
       FROM library_item_versions v
       JOIN library_items i ON i.id = v.item_id AND i.tenant_id = v.tenant_id
       WHERE i.tenant_id=$1 AND i.space=$2 AND i.deleted_at IS NULL GROUP BY i.space_id`,
      [scope.tenantId, scope.space],
    );
    const merged = new Map<string, number>();
    for (const row of result.rows as Array<{ space_id: string; used: string | number }>) {
      merged.set(row.space_id, Number(row.used ?? 0));
    }
    for (const row of versions.rows as Array<{ space_id: string; used: string | number }>) {
      merged.set(row.space_id, (merged.get(row.space_id) ?? 0) + Number(row.used ?? 0));
    }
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
    await this.transaction(async (client) => {
      // 锁顺序固定：**先租户后空间** —— 两条路径都按这个顺序拿锁，不会死锁。
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`library-tenant:${item.tenantId}`]);
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`library:${item.tenantId}:${item.space}:${item.spaceId}`]);
      const space = await client.query(
        'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_items WHERE tenant_id=$1 AND space=$2 AND space_id=$3 AND deleted_at IS NULL',
        [item.tenantId, item.space, item.spaceId],
      );
      const spaceVersions = await this.versionBytes(
        client,
        'i.tenant_id=$1 AND i.space=$2 AND i.space_id=$3 AND i.deleted_at IS NULL',
        [item.tenantId, item.space, item.spaceId],
      );
      if (Number(space.rows[0]?.used ?? 0) + spaceVersions + item.sizeBytes > quotas.spaceBytes) throw new LibraryStoreError('quota_exceeded');
      const tenant = await client.query(
        'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_items WHERE tenant_id=$1 AND deleted_at IS NULL',
        [item.tenantId],
      );
      const tenantVersions = await this.versionBytes(client, 'i.tenant_id=$1 AND i.deleted_at IS NULL', [item.tenantId]);
      if (Number(tenant.rows[0]?.used ?? 0) + tenantVersions + item.sizeBytes > quotas.tenantBytes) throw new LibraryStoreError('tenant_quota_exceeded');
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
      const spaceVersions = await this.versionBytes(
        client,
        'i.tenant_id=$1 AND i.space=$2 AND i.space_id=$3 AND i.deleted_at IS NULL',
        [item.tenantId, current.rows[0].space, current.rows[0].space_id],
      );
      if (Number(space.rows[0]?.used ?? 0) + spaceVersions - Number(current.rows[0].size_bytes) + item.sizeBytes > quotas.spaceBytes) {
        throw new LibraryStoreError('quota_exceeded');
      }
      const tenant = await client.query(
        'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_items WHERE tenant_id=$1 AND deleted_at IS NULL',
        [item.tenantId],
      );
      const tenantVersions = await this.versionBytes(client, 'i.tenant_id=$1 AND i.deleted_at IS NULL', [item.tenantId]);
      if (Number(tenant.rows[0]?.used ?? 0) + tenantVersions - Number(current.rows[0].size_bytes) + item.sizeBytes > quotas.tenantBytes) {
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
      const ownVersions = await client.query(
        'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_item_versions WHERE tenant_id=$1 AND item_id=$2',
        [tenantId, id],
      );
      const space = await client.query(
        'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_items WHERE tenant_id=$1 AND space=$2 AND space_id=$3 AND deleted_at IS NULL',
        [tenantId, item.space, item.spaceId],
      );
      const spaceVersions = await this.versionBytes(
        client,
        'i.tenant_id=$1 AND i.space=$2 AND i.space_id=$3 AND i.deleted_at IS NULL',
        [tenantId, item.space, item.spaceId],
      );
      if (Number(space.rows[0]?.used ?? 0) + spaceVersions + item.sizeBytes + Number(ownVersions.rows[0]?.used ?? 0) > quotas.spaceBytes) {
        throw new LibraryStoreError('quota_exceeded');
      }
      const tenant = await client.query(
        'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_items WHERE tenant_id=$1 AND deleted_at IS NULL',
        [tenantId],
      );
      const tenantVersions = await this.versionBytes(client, 'i.tenant_id=$1 AND i.deleted_at IS NULL', [tenantId]);
      if (Number(tenant.rows[0]?.used ?? 0) + tenantVersions + item.sizeBytes + Number(ownVersions.rows[0]?.used ?? 0) > quotas.tenantBytes) {
        throw new LibraryStoreError('tenant_quota_exceeded');
      }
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
      await client.query('DELETE FROM library_item_versions WHERE tenant_id=$1 AND item_id=$2', [tenantId, id]);
      await client.query('DELETE FROM library_item_members WHERE tenant_id=$1 AND item_id=$2', [tenantId, id]);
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
      `SELECT ${LIBRARY_ITEM_COLUMNS} FROM library_items WHERE ${where} ORDER BY deleted_at DESC, id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );
    return { items: result.rows.map(mapLibraryItemRow), total: Number(counted.rows[0]?.total ?? 0) };
  }

  async listExpiredLibraryTrash(cutoffIso: string, limit = 200): Promise<LibraryItem[]> {
    const capped = Math.max(1, Math.min(Math.trunc(limit), 500));
    const result = await this.pool.query(
      `SELECT * FROM library_items
       WHERE deleted_at IS NOT NULL AND deleted_at < $1
       ORDER BY deleted_at ASC, id ASC LIMIT $2`,
      [cutoffIso, capped],
    );
    return result.rows.map(mapLibraryItemRow);
  }


  // ===== 团队空间成员级 ACL =====

  async getLibrarySpaceRoles(tenantId: string, userId: string, deptIds: string[]): Promise<LibrarySpaceRoleMap> {
    const uniqueDepts = [...new Set(deptIds)];
    const params: unknown[] = [tenantId, 'user', userId, ...uniqueDepts];
    const deptClause = uniqueDepts.length
      ? ` OR (subject_type='department' AND subject_id = ANY($${4}::text[]))`
      : '';
    const queryParams = uniqueDepts.length ? [tenantId, 'user', userId, uniqueDepts] : [tenantId, 'user', userId];
    const rows = await this.pool.query(
      `SELECT space_id, role FROM library_space_members
       WHERE tenant_id=$1 AND ((subject_type=$2 AND subject_id=$3)${deptClause})`,
      uniqueDepts.length ? queryParams : params.slice(0, 3),
    );
    const roles: LibrarySpaceRoleMap = {};
    for (const row of rows.rows as Array<{ space_id: string; role: LibrarySpaceRole }>) {
      const current = roles[row.space_id];
      if (!current || LIBRARY_ROLE_RANK[row.role] > LIBRARY_ROLE_RANK[current]) roles[row.space_id] = row.role;
    }
    return roles;
  }

  async listLibrarySpaceMembers(tenantId: string, spaceId: string): Promise<LibrarySpaceMember[]> {
    const rows = await this.pool.query(
      'SELECT * FROM library_space_members WHERE tenant_id=$1 AND space_id=$2 ORDER BY subject_type ASC, subject_id ASC',
      [tenantId, spaceId],
    );
    return rows.rows.map(mapLibrarySpaceMemberRow);
  }

  async upsertLibrarySpaceMember(member: LibrarySpaceMember): Promise<void> {
    await this.pool.query(
      `INSERT INTO library_space_members
        (tenant_id, space_id, subject_type, subject_id, role, created_by, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT(tenant_id, space_id, subject_type, subject_id)
       DO UPDATE SET role=EXCLUDED.role, updated_at=EXCLUDED.updated_at`,
      [
        member.tenantId, member.spaceId, member.subjectType, member.subjectId, member.role,
        member.createdBy, member.createdAt, member.updatedAt,
      ],
    );
  }

  async deleteLibrarySpaceMember(
    tenantId: string,
    spaceId: string,
    subjectType: LibraryMemberSubjectType,
    subjectId: string,
  ): Promise<boolean> {
    const result = await this.pool.query(
      'DELETE FROM library_space_members WHERE tenant_id=$1 AND space_id=$2 AND subject_type=$3 AND subject_id=$4',
      [tenantId, spaceId, subjectType, subjectId],
    );
    return result.rowCount === 1;
  }

  // ===== 目录级 ACL（按文件夹向下继承）=====

  async listLibraryItemMembers(tenantId: string, itemId: string): Promise<LibraryItemMember[]> {
    const rows = await this.pool.query(
      'SELECT * FROM library_item_members WHERE tenant_id=$1 AND item_id=$2 ORDER BY subject_type ASC, subject_id ASC',
      [tenantId, itemId],
    );
    return rows.rows.map(mapLibraryItemMemberRow);
  }

  async upsertLibraryItemMember(member: LibraryItemMember): Promise<void> {
    await this.pool.query(
      `INSERT INTO library_item_members
        (tenant_id, item_id, subject_type, subject_id, role, created_by, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT(tenant_id, item_id, subject_type, subject_id)
       DO UPDATE SET role=EXCLUDED.role, updated_at=EXCLUDED.updated_at`,
      [
        member.tenantId, member.itemId, member.subjectType, member.subjectId, member.role,
        member.createdBy, member.createdAt, member.updatedAt,
      ],
    );
  }

  async deleteLibraryItemMember(
    tenantId: string,
    itemId: string,
    subjectType: LibraryMemberSubjectType,
    subjectId: string,
  ): Promise<boolean> {
    const result = await this.pool.query(
      'DELETE FROM library_item_members WHERE tenant_id=$1 AND item_id=$2 AND subject_type=$3 AND subject_id=$4',
      [tenantId, itemId, subjectType, subjectId],
    );
    return result.rowCount === 1;
  }

  async listLibraryFolderAclRoles(tenantId: string, userId: string, deptIds: string[]): Promise<LibrarySpaceRoleMap> {
    const uniqueDepts = [...new Set(deptIds)];
    const deptClause = uniqueDepts.length
      ? ` OR (subject_type='department' AND subject_id IN (${uniqueDepts.map((_, index) => `$${index + 3}`).join(',')}))`
      : '';
    const rows = await this.pool.query(
      `SELECT item_id, role FROM library_item_members
       WHERE tenant_id=$1 AND ((subject_type='user' AND subject_id=$2)${deptClause})`,
      [tenantId, userId, ...uniqueDepts],
    );
    const roles: LibrarySpaceRoleMap = {};
    for (const row of rows.rows as Array<{ item_id: string; role: LibrarySpaceRole }>) {
      const current = roles[row.item_id];
      if (!current || LIBRARY_ROLE_RANK[row.role] > LIBRARY_ROLE_RANK[current]) roles[row.item_id] = row.role;
    }
    return roles;
  }

  async listLibraryFolderParents(tenantId: string): Promise<Record<string, string | undefined>> {
    const rows = await this.pool.query(
      `SELECT id, parent_id FROM library_items
       WHERE tenant_id=$1 AND kind='folder' AND deleted_at IS NULL`,
      [tenantId],
    );
    const map: Record<string, string | undefined> = {};
    for (const row of rows.rows as Array<{ id: string; parent_id: string | null }>) {
      map[row.id] = row.parent_id ?? undefined;
    }
    return map;
  }

  async listLibraryFolderSubtreeIds(tenantId: string, rootIds: string[]): Promise<string[]> {
    const roots = [...new Set(rootIds.filter(Boolean))];
    if (roots.length === 0) return [];
    const rows = await this.pool.query(
      `WITH RECURSIVE sub(id) AS (
         SELECT id FROM library_items WHERE tenant_id=$1 AND id IN (${roots.map((_, index) => `$${index + 2}`).join(',')})
         UNION
         SELECT i.id FROM library_items i JOIN sub ON i.parent_id = sub.id
       ) SELECT id FROM sub`,
      [tenantId, ...roots],
    );
    return (rows.rows as Array<{ id: string }>).map((row) => row.id);
  }

  // ===== 文件版本历史 =====

  async listLibraryItemVersions(tenantId: string, itemId: string): Promise<LibraryItemVersion[]> {
    const rows = await this.pool.query(
      'SELECT * FROM library_item_versions WHERE tenant_id=$1 AND item_id=$2 ORDER BY version DESC',
      [tenantId, itemId],
    );
    return rows.rows.map(mapLibraryItemVersionRow);
  }

  async getLibraryItemVersion(tenantId: string, itemId: string, version: number): Promise<LibraryItemVersion | undefined> {
    const row = await this.pool.query(
      'SELECT * FROM library_item_versions WHERE tenant_id=$1 AND item_id=$2 AND version=$3',
      [tenantId, itemId, version],
    );
    return row.rows[0] ? mapLibraryItemVersionRow(row.rows[0]) : undefined;
  }

  async replaceLibraryItemContent(
    item: LibraryItem,
    previous: LibraryItemVersion,
    quotas: LibraryQuotas,
    retention: number,
  ): Promise<{ item: LibraryItem; prunedObjectKeys: string[] }> {
    return this.transaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`library-tenant:${item.tenantId}`]);
      const currentResult = await client.query(
        'SELECT * FROM library_items WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL FOR UPDATE',
        [item.id, item.tenantId],
      );
      const currentRow = currentResult.rows[0];
      if (!currentRow || currentRow.kind !== 'file') throw new LibraryStoreError('not_found');
      const current = mapLibraryItemRow(currentRow);
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`library:${item.tenantId}:${current.space}:${current.spaceId}`]);
      const itemsUsed = await client.query(
        'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_items WHERE tenant_id=$1 AND space=$2 AND space_id=$3 AND deleted_at IS NULL',
        [item.tenantId, current.space, current.spaceId],
      );
      const versionsUsed = await this.versionBytes(
        client,
        'i.tenant_id=$1 AND i.space=$2 AND i.space_id=$3 AND i.deleted_at IS NULL',
        [item.tenantId, current.space, current.spaceId],
      );
      if (Number(itemsUsed.rows[0]?.used ?? 0) + versionsUsed + item.sizeBytes > quotas.spaceBytes) {
        throw new LibraryStoreError('quota_exceeded');
      }
      const tenantUsed = await client.query(
        'SELECT COALESCE(SUM(size_bytes), 0) AS used FROM library_items WHERE tenant_id=$1 AND deleted_at IS NULL',
        [item.tenantId],
      );
      const tenantVersionsUsed = await this.versionBytes(client, 'i.tenant_id=$1 AND i.deleted_at IS NULL', [item.tenantId]);
      if (Number(tenantUsed.rows[0]?.used ?? 0) + tenantVersionsUsed + item.sizeBytes > quotas.tenantBytes) {
        throw new LibraryStoreError('tenant_quota_exceeded');
      }
      await client.query(
        `INSERT INTO library_item_versions
          (tenant_id, item_id, version, object_key, size_bytes, sha256, mime_type, created_by, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT(tenant_id, item_id, version) DO UPDATE SET
           object_key=EXCLUDED.object_key, size_bytes=EXCLUDED.size_bytes, sha256=EXCLUDED.sha256,
           mime_type=EXCLUDED.mime_type, created_by=EXCLUDED.created_by, created_at=EXCLUDED.created_at`,
        [
          previous.tenantId, previous.itemId, previous.version, previous.objectKey, previous.sizeBytes,
          previous.sha256 ?? null, previous.mimeType ?? null, previous.createdBy, previous.createdAt,
        ],
      );
      const nextVersion = Number(current.version ?? 1) + 1;
      await client.query(
        `UPDATE library_items SET
          mime_type=$1, size_bytes=$2, object_key=$3, version=$4, updated_by=$5, updated_at=$6
         WHERE id=$7 AND tenant_id=$8`,
        [
          item.mimeType ?? null, item.sizeBytes, item.objectKey ?? null, nextVersion,
          item.updatedBy, item.updatedAt, item.id, item.tenantId,
        ],
      );
      const keepHistorical = Math.max(0, Math.floor(retention) - 1);
      const versions = await client.query(
        'SELECT version, object_key FROM library_item_versions WHERE tenant_id=$1 AND item_id=$2 ORDER BY version DESC',
        [item.tenantId, item.id],
      );
      const pruned = (versions.rows as Array<{ version: number; object_key: string }>).slice(keepHistorical);
      const prunedObjectKeys: string[] = [];
      for (const row of pruned) {
        await client.query(
          'DELETE FROM library_item_versions WHERE tenant_id=$1 AND item_id=$2 AND version=$3',
          [item.tenantId, item.id, row.version],
        );
        if (row.object_key) prunedObjectKeys.push(row.object_key);
      }
      const updated = await client.query(
        'SELECT * FROM library_items WHERE id=$1 AND tenant_id=$2',
        [item.id, item.tenantId],
      );
      return { item: mapLibraryItemRow(updated.rows[0]), prunedObjectKeys };
    });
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
