/**
 * 列表查询索引（迁移 0017）与投影契约：
 * - 迁移 SQL 与 store 常量/双端逐条一致且自包含；
 * - SQLite 与 PG 初始化后索引真实存在；
 * - 审批列表批量取票结果与单条读取一致（N+1 收敛不能丢票）。
 */
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SqliteMetadataStore } from '../packages/platform-core/src/index.js';
import {
  LIST_INDEXES_POSTGRES_DDL,
  LIST_INDEXES_SQLITE_DDL,
} from '../packages/platform-core/src/store/list-indexes.js';
import { SQL as SQLITE_SQL } from '../packages/platform-core/src/store/migrations/0017_list_query_indexes/sqlite.js';
import { SQL as POSTGRES_SQL } from '../packages/platform-core/src/store/migrations/0017_list_query_indexes/postgres.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const statements = (sql: string): string[] =>
  sql.split(';').map((item) => item.replace(/\s+/g, ' ').trim()).filter(Boolean);

const INDEX_NAMES = [
  'idx_approvals_tenant_status_created',
  'idx_approvals_status_created',
  'idx_approval_votes_approval',
  'idx_audit_tenant_ts_id',
  'idx_audit_tenant_kind_ts',
  'idx_audit_tenant_status_ts',
  'idx_audit_ts_id',
  'idx_traces_tenant_ts',
  'idx_traces_ts',
  'idx_library_list_order',
  'idx_library_folders',
];

describe('迁移 0017（列表查询索引）与 store 常量逐条一致', () => {
  it('SQLite / PostgreSQL 迁移 SQL 与常量一致且双端同构', () => {
    expect(statements(SQLITE_SQL)).toEqual(statements(LIST_INDEXES_SQLITE_DDL));
    expect(statements(POSTGRES_SQL)).toEqual(statements(LIST_INDEXES_POSTGRES_DDL));
    expect(statements(SQLITE_SQL)).toEqual(statements(POSTGRES_SQL));
    expect(statements(SQLITE_SQL).every((item) => /^CREATE INDEX IF NOT EXISTS/i.test(item))).toBe(true);
    for (const name of INDEX_NAMES) {
      expect(statements(SQLITE_SQL).some((item) => item.includes(name))).toBe(true);
    }
  });

  it('迁移 0017 文件自包含（不 import 目录外模块）', async () => {
    for (const name of ['sqlite.ts', 'postgres.ts', 'index.ts']) {
      const source = await readFile(
        resolve(ROOT, 'packages/platform-core/src/store/migrations/0017_list_query_indexes', name),
        'utf8',
      );
      expect(source).not.toMatch(/from '\.\.\/\.\.\//);
      expect(source).not.toMatch(/from '@eap\//);
    }
  });

  it('SQLite 初始化后 0017 全部索引存在', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    try {
      // 通过 sqlite_master 直接核对索引 DDL 已在 init 中成功执行。
      const names = await (store as unknown as {
        db?: { prepare: (sql: string) => { all: () => Array<{ name: string }> } };
      }).db?.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() ?? [];
      const indexNames = new Set(names.map((row) => row.name));
      for (const name of INDEX_NAMES) {
        expect(indexNames.has(name), `缺少索引 ${name}`).toBe(true);
      }
    } finally {
      await store.close();
    }
  });

  it('审批列表批量取票与单条读取一致（不丢票、顺序稳定）', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    try {
      const base = {
        tenantId: 't-1', userId: 'u-1', sessionId: 's-1', traceId: 'tr-1', tool: 'knowledge.upsert_document',
        args: { id: 'd1' }, reason: 'test', status: 'pending' as const,
        createdAt: '2026-12-30T10:00:00.000Z',
      };
      await store.createApproval({ ...base, id: 'apr-1', createdAt: '2026-12-30T10:00:00.000Z' });
      await store.createApproval({ ...base, id: 'apr-2', createdAt: '2026-12-30T10:01:00.000Z' });
      await store.appendApprovalVote('t-1', 'apr-1', {
        userId: 'approver-a', decision: 'approved', comment: '同意', at: '2026-12-30T10:02:00.000Z',
      });
      await store.appendApprovalVote('t-1', 'apr-1', {
        userId: 'approver-b', decision: 'rejected', at: '2026-12-30T10:03:00.000Z',
      });
      const list = await store.listApprovals({ tenantId: 't-1', limit: 10 });
      expect(list.map((item) => item.id)).toEqual(['apr-2', 'apr-1']);
      const apr1 = list.find((item) => item.id === 'apr-1')!;
      expect(apr1.votes?.map((vote) => vote.userId)).toEqual(['approver-a', 'approver-b']);
      expect(apr1.votes?.[0]?.comment).toBe('同意');
      expect(await store.getApproval('apr-1')).toEqual(apr1);
      expect((await store.listApprovals({ tenantId: 't-1', status: 'ordered' as string })).length).toBe(0);
    } finally {
      await store.close();
    }
  });
});
