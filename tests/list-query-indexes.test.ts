/**
 * 列表查询索引（迁移 0017）与投影契约：
 * - 迁移 SQL 与 store 常量/双端逐条一致且自包含；
 * - SQLite 与 PG 初始化后索引真实存在；
 * - 审批列表批量取票结果与单条读取一致（N+1 收敛不能丢票）。
 */
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { PgMetadataStore, SqliteMetadataStore } from '../packages/platform-core/src/index.js';
import {
  KNOWLEDGE_DOC_SELECT_COLUMNS,
  MESSAGE_SELECT_COLUMNS,
  SESSION_SELECT_COLUMNS,
  SKILL_SELECT_COLUMNS,
  SKILL_TRIGGER_SELECT_COLUMNS,
  WORKFLOW_SELECT_COLUMNS,
  WORKFLOW_TEMPLATE_SELECT_COLUMNS,
} from '../packages/platform-core/src/store/list-columns.js';
import {
  LIST_INDEXES_POSTGRES_DDL,
  LIST_INDEXES_SQLITE_DDL,
} from '../packages/platform-core/src/store/list-indexes.js';
import { SQL as SQLITE_SQL } from '../packages/platform-core/src/store/migrations/0017_list_query_indexes/sqlite.js';
import { SQL as POSTGRES_SQL } from '../packages/platform-core/src/store/migrations/0017_list_query_indexes/postgres.js';
import { SQL as ACTIVE_SQLITE_SQL } from '../packages/platform-core/src/store/migrations/0018_library_active_indexes/sqlite.js';
import { SQL as ACTIVE_POSTGRES_SQL } from '../packages/platform-core/src/store/migrations/0018_library_active_indexes/postgres.js';
import { LIBRARY_ACTIVE_INDEXES_SQLITE_DDL } from '../packages/platform-core/src/store/library-active-indexes.js';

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
    // 0018 部分索引与常量/双端同构
    expect(statements(ACTIVE_SQLITE_SQL)).toEqual(statements(LIBRARY_ACTIVE_INDEXES_SQLITE_DDL));
    expect(statements(ACTIVE_POSTGRES_SQL)).toEqual(statements(ACTIVE_SQLITE_SQL));
    expect(statements(ACTIVE_SQLITE_SQL).every((item) => item.includes('WHERE deleted_at IS NULL'))).toBe(true);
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

  it('SQLite 初始化后 0017/0018 全部索引存在', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    try {
      // 通过 sqlite_master 直接核对索引 DDL 已在 init 中成功执行。
      const names = await (store as unknown as {
        db?: { prepare: (sql: string) => { all: () => Array<{ name: string }> } };
      }).db?.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() ?? [];
      const indexNames = new Set(names.map((row) => row.name));
      for (const name of [...INDEX_NAMES, 'idx_library_active_order', 'idx_library_active_folders']) {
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

const PG_DB = 'eap_list_indexes_test';
const POSTGRES_URL = process.env.WORKFLOW_TEST_POSTGRES_URL;

function withDatabase(url: string, db: string): string {
  return url.replace(/\/[^/]*$/, `/${db}`);
}

const PLAN_CASES: Array<{ label: string; sql: string; args: unknown[]; index: string; sqliteIndex?: string }> = [
  {
    label: '审批按租户 + 状态 + 时间',
    sql: 'SELECT id FROM approvals WHERE tenant_id=? AND status=? ORDER BY created_at DESC, id DESC LIMIT ?',
    args: ['t-1', 'pending', 20],
    index: 'idx_approvals_tenant_status_created',
  },
  {
    label: '平台管理员审批按状态 + 时间',
    sql: 'SELECT id FROM approvals WHERE status=? ORDER BY created_at DESC, id DESC LIMIT ?',
    args: ['pending', 20],
    index: 'idx_approvals_status_created',
  },
  {
    label: '审计按租户 + 游标排序',
    sql: 'SELECT id FROM audit_events WHERE tenant_id=? ORDER BY ts DESC, id DESC LIMIT ?',
    args: ['t-1', 20],
    index: 'idx_audit_tenant_ts_id',
  },
  {
    label: '审计按租户 + kind',
    sql: 'SELECT COUNT(*) FROM audit_events WHERE tenant_id=? AND kind=?',
    args: ['t-1', 'admin'],
    index: 'idx_audit_tenant_kind_ts',
  },
  {
    label: '审计按租户 + status',
    sql: 'SELECT COUNT(*) FROM audit_events WHERE tenant_id=? AND status=?',
    args: ['t-1', 'error'],
    index: 'idx_audit_tenant_status_ts',
  },
  {
    label: 'Trace 按租户 + 时间',
    sql: 'SELECT trace_id FROM traces WHERE tenant_id=? ORDER BY ts DESC LIMIT ?',
    args: ['t-1', 20],
    index: 'idx_traces_tenant_ts',
  },
  {
    label: '资料空间列表排序',
    sql: 'SELECT id FROM library_items WHERE tenant_id=? AND deleted_at IS NULL ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?',
    args: ['t-1', 20, 0],
    index: 'idx_library_active_order',
    sqliteIndex: 'idx_library_list_order',
  },
  {
    label: '资料空间文件夹列表',
    sql: "SELECT id FROM library_items WHERE tenant_id=? AND deleted_at IS NULL AND kind='folder' ORDER BY name ASC LIMIT ?",
    args: ['t-1', 20],
    index: 'idx_library_active_folders',
    sqliteIndex: 'idx_library_folders',
  },
];

describe('列表查询计划（EXPLAIN）命中 0017/0018 索引', () => {
  it('SQLite EXPLAIN QUERY PLAN 命中断言（含列表投影常量可执行）', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    try {
      const db = (store as unknown as {
        db: { prepare: (sql: string) => { all: (...args: unknown[]) => Array<Record<string, unknown>> } };
      }).db;
      for (const item of PLAN_CASES) {
        const plan = db.prepare(`EXPLAIN QUERY PLAN ${item.sql}`).all(...item.args)
          .map((row) => String(row.detail ?? ''))
          .join(' | ');
        const expectedIndex = item.sqliteIndex ?? item.index;
        expect(plan, `${item.label} 未命中 ${expectedIndex}：${plan}`).toContain(expectedIndex);
      }
      // 投影常量可被真实表执行（列名拼写错误会直接报 no such column）。
      db.prepare(`SELECT ${SESSION_SELECT_COLUMNS} FROM sessions LIMIT 0`).all();
      db.prepare(`SELECT ${MESSAGE_SELECT_COLUMNS} FROM messages LIMIT 0`).all();
      db.prepare(`SELECT ${WORKFLOW_SELECT_COLUMNS} FROM workflows LIMIT 0`).all();
      db.prepare(`SELECT ${WORKFLOW_TEMPLATE_SELECT_COLUMNS} FROM workflow_templates LIMIT 0`).all();
      db.prepare(`SELECT ${SKILL_SELECT_COLUMNS} FROM skills LIMIT 0`).all();
      db.prepare(`SELECT ${SKILL_TRIGGER_SELECT_COLUMNS} FROM skill_triggers LIMIT 0`).all();
      db.prepare(`SELECT ${KNOWLEDGE_DOC_SELECT_COLUMNS} FROM knowledge_docs LIMIT 0`).all();
    } finally {
      await store.close();
    }
  });

  it.skipIf(!POSTGRES_URL)('PostgreSQL EXPLAIN 命中断言（真实库）', async () => {
    const admin = new Client({ connectionString: withDatabase(POSTGRES_URL!, 'postgres') });
    await admin.connect();
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${PG_DB}`);
      await admin.query(`CREATE DATABASE ${PG_DB}`);
    } finally {
      await admin.end();
    }
    const store = new PgMetadataStore(withDatabase(POSTGRES_URL!, PG_DB));
    await store.init();
    const client = await (store as unknown as {
      pool: { connect: () => Promise<{
        query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
        release: () => void;
      }> };
    }).pool.connect();
    try {
      await client.query('BEGIN');
      // 给审批表灌一批分布数据并 ANALYZE，让规划器基于真实选择率选复合索引（空表两个候选同价）。
      await client.query(`
        INSERT INTO approvals (id, tenant_id, user_id, session_id, trace_id, tool, args, reason, status, created_at)
        SELECT 'a' || g,
          CASE WHEN g % 2 = 0 THEN 't-1' ELSE 't-2' END,
          'u', 's', 'tr', 'tool', '{}', 'r',
          CASE WHEN g % 3 = 0 THEN 'approved' ELSE 'pending' END,
          TIMESTAMPTZ '2026-01-01T00:00:00Z' + (g * INTERVAL '1 second')
        FROM generate_series(1, 600) AS g
      `);
      await client.query('ANALYZE approvals');
      await client.query(`
        INSERT INTO audit_events (id, ts, kind, tenant_id, user_id, trace_id, status)
        SELECT 'ev' || g,
          TIMESTAMPTZ '2026-01-01T00:00:00Z' + (g * INTERVAL '1 second'),
          CASE WHEN g % 3 = 0 THEN 'admin' WHEN g % 3 = 1 THEN 'tool' ELSE 'llm' END,
          CASE WHEN g % 2 = 0 THEN 't-1' ELSE 't-2' END,
          'u', 'tr', CASE WHEN g % 3 = 0 THEN 'error' ELSE 'ok' END
        FROM generate_series(1, 900) AS g
      `);
      await client.query('ANALYZE audit_events');
      await client.query(`
        INSERT INTO library_items (
          id, tenant_id, space, space_id, parent_id, kind, name, mime_type, size_bytes,
          object_key, url, sensitivity, owner_id, updated_by, created_at, updated_at, deleted_at, version
        )
        SELECT 'li' || g, 't-1', 'team', 'sp-1', NULL,
          CASE WHEN g % 2 = 0 THEN 'folder' ELSE 'file' END,
          'name-' || lpad(g::text, 4, '0'),
          CASE WHEN g % 2 = 1 THEN 'text/plain' ELSE NULL END,
          0,
          CASE WHEN g % 2 = 1 THEN 'obj-' || g ELSE NULL END,
          NULL, 'internal', 'u', 'u',
          TIMESTAMPTZ '2026-01-01T00:00:00Z',
          TIMESTAMPTZ '2026-01-01T00:00:00Z' + (g * INTERVAL '1 second'),
          NULL, 1
        FROM generate_series(1, 600) AS g
      `);
      await client.query('ANALYZE library_items');
      await client.query('SET LOCAL enable_seqscan = off');
      const pgCases = PLAN_CASES.filter((item) => !item.sql.includes(' IN (?, ?)'))
        .map((item) => ({
          ...item,
          sql: item.sql.replace(/\?/g, (_, index) => `$${item.sql.slice(0, index).split('?').length}`),
        }));
      for (const item of pgCases) {
        const result = await client.query(`EXPLAIN ${item.sql}`, item.args);
        const plan = result.rows.map((row) => String(row['QUERY PLAN'] ?? '')).join('\n');
        expect(plan, `${item.label} 未命中 ${item.index}：${plan}`).toContain(item.index);
      }
      // 审批票批量 ANY 查询（与 store 实际 SQL 同形）
      const votePlan = await client.query(
        'EXPLAIN SELECT approval_id, user_id, decision, comment, at FROM approval_votes WHERE approval_id = ANY($1::text[]) ORDER BY at, user_id',
        [['apr-1', 'apr-2']],
      );
      expect(votePlan.rows.map((row) => String(row['QUERY PLAN'] ?? '')).join('\n')).toContain('idx_approval_votes_approval');
      await client.query('COMMIT');
      // Trace 游标分页：PG 侧 ts::timestamptz 比较 + 同毫秒按 trace_id 倒序兜底
      for (const traceId of ['trace-c', 'trace-b', 'trace-a']) {
        await store.appendTrace({
          traceId, tenantId: 't-1', userId: 'u', name: 'chat', ts: '2026-01-02T00:00:00.000Z',
          promptTokens: 1, completionTokens: 1, costUsd: 0, metadata: {},
        });
      }
      const firstPage = await store.listTraces({ tenantId: 't-1', limit: 2 });
      expect(firstPage.map((trace) => trace.traceId)).toEqual(['trace-c', 'trace-b']);
      const secondPage = await store.listTraces({
        tenantId: 't-1',
        limit: 2,
        cursor: { ts: firstPage[1].ts, traceId: firstPage[1].traceId },
      });
      expect(secondPage.map((trace) => trace.traceId)).toEqual(['trace-a']);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
      await store.close();
      const cleanup = new Client({ connectionString: withDatabase(POSTGRES_URL!, 'postgres') });
      await cleanup.connect();
      try {
        await cleanup.query(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1',
          [PG_DB],
        );
        await cleanup.query(`DROP DATABASE IF EXISTS ${PG_DB}`);
      } finally {
        await cleanup.end();
      }
    }
  }, 120_000);
});
