/**
 * **场景 9：多副本并发启动**（Batch 1 / B6 设计稿 §9 第 9 行）。
 *
 * ## 要证明什么
 *
 * > 「一个执行，其余等待后放行；不报错、不重复应用」
 * > —— 设计稿 §5「并发副本的行为」：**不是「第二个副本失败退出」**。
 *
 * ## 为什么这是一个**真问题**（不是理论上的）
 *
 * 迁移的执行顺序是「**读状态 → 决定要跑什么 → 应用**」。
 * 如果**读状态**发生在**取锁之前**，那么两个副本会各自读到**同一份过期状态**，
 * 都认为「这两个迁移还没跑」，于是**都去应用** ——
 * 第二个副本在写 `schema_migrations` 时撞上**主键冲突**，
 * 迁移以错误告终（`duplicate key value violates unique constraint`）。
 *
 * 这不是「重复应用」的无害情形：第二个副本可能已经把 DDL 执行了一遍
 * （`CREATE TABLE IF NOT EXISTS` 是幂等的，但 `ALTER TABLE` / `DROP` 不是），
 * 而且整个平台会因为「迁移失败」而拒绝启动。
 *
 * **修法**：把互斥区扩大成「**取锁 → 读状态 → 决定 → 应用**」，
 * 即状态读取必须发生在**锁内**。
 *
 * ## 怎么让这个竞态**可复现**（而不是靠运气）
 *
 * 第二个迁移的 PostgreSQL 脚本里放一句 `SELECT pg_sleep(2)` ——
 * 让第一个副本**确定地**在批次里待够长，
 * 第二个副本的「读状态」必然落在窗口内。
 * 判据因此**不依赖机器速度**（不靠「两个 Promise 挨得够近」这种运气）。
 *
 * ## 独立数据库
 *
 * `eap_migration_concurrency_test` —— 不能与 `tests/storage-migration.test.ts`
 * 共用同一个库：vitest **并行跑测试文件**，共用会互相 `DROP SCHEMA`。
 */
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgMigrationDriver } from '../packages/platform-core/src/store/migrations/pg-driver.js';
import { runMigrations } from '../packages/platform-core/src/store/migrations/migrate.js';
import type { MigrationDriver } from '../packages/platform-core/src/store/migrations/driver.js';
import type { MigrationDefinition } from '../packages/platform-core/src/store/migrations/types.js';

/** 并发演练用**独立数据库**。 */
const CONCURRENCY_DB = 'eap_migration_concurrency_test';

function withDatabase(url: string, db: string): string {
  return url.replace(/\/[^/]*$/, `/${db}`);
}

const POSTGRES_URL = process.env.WORKFLOW_TEST_POSTGRES_URL;
const available = Boolean(POSTGRES_URL);

/** V1 —— 建一张表。 */
const V1: MigrationDefinition = {
  id: '0001_test_base',
  description: '测试用：建表',
  scripts: {
    sqlite: 'CREATE TABLE IF NOT EXISTS concurrency_base (id TEXT PRIMARY KEY);',
    postgres: 'CREATE TABLE IF NOT EXISTS concurrency_base (id TEXT PRIMARY KEY);',
  },
};

/**
 * V2 —— 故意**慢**。
 *
 * `pg_sleep(2)` 让第一个副本确定地在批次里待够长，
 * 第二个副本的「读状态」必然落在这个窗口内 → 竞态**可复现**。
 */
const V2_SLOW: MigrationDefinition = {
  id: '0002_test_slow',
  description: '测试用：慢迁移',
  scripts: {
    sqlite: 'CREATE TABLE IF NOT EXISTS concurrency_slow (id TEXT PRIMARY KEY);',
    postgres: 'SELECT pg_sleep(2); CREATE TABLE IF NOT EXISTS concurrency_slow (id TEXT PRIMARY KEY);',
  },
};

describe('场景 9（多副本并发启动）', () => {
  beforeAll(async () => {
    if (!available) return;
    const admin = new Client({ connectionString: withDatabase(POSTGRES_URL!, 'postgres') });
    await admin.connect();
    try {
      await admin.query('DROP DATABASE IF EXISTS ' + CONCURRENCY_DB);
      await admin.query('CREATE DATABASE ' + CONCURRENCY_DB);
    } finally {
      await admin.end();
    }
    // 真实 PG 建库在并行全量下可能超过默认 20s hook 超时。
  }, 60_000);

  afterAll(async () => {
    if (!available) return;
    const admin = new Client({ connectionString: withDatabase(POSTGRES_URL!, 'postgres') });
    await admin.connect();
    try {
      await admin.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1',
        [CONCURRENCY_DB],
      );
      await admin.query('DROP DATABASE IF EXISTS ' + CONCURRENCY_DB);
    } finally {
      await admin.end();
    }
  }, 60_000);

  const skip = available ? it : it.skip;

  skip('两个副本同时启动：一个执行，其余等待后放行；不报错、不重复应用', async () => {
    const connectionString = withDatabase(POSTGRES_URL!, CONCURRENCY_DB);
    const poolA = new Pool({ connectionString });
    const poolB = new Pool({ connectionString });
    try {
      const driverA = new PgMigrationDriver(poolA);
      const driverB = new PgMigrationDriver(poolB);

      // 两个副本**同时**启动。`allSettled` 而不是 `all` ——
      // `all` 会在第一个 rejection 时立刻抛，第二个的结局就看不到了。
      const settled = await Promise.allSettled([
        runMigrations(driverA, [V1, V2_SLOW], { appliedBy: 'replica-a' }),
        runMigrations(driverB, [V1, V2_SLOW], { appliedBy: 'replica-b' }),
      ]);

      // —— 断言 1：**两个副本都不许失败**。
      // 设计稿写的是「等待后放行」，不是「第二个副本失败退出」。
      const failures = settled
        .map((item, index) => ({ item, index }))
        .filter(({ item }) => item.status === 'rejected')
        .map(({ item, index }) => ({
          replica: index === 0 ? 'A' : 'B',
          reason: item.status === 'rejected' ? String((item.reason as Error)?.message) : '',
        }));
      expect(failures, '两个副本都应当成功（等待后放行），不应有副本失败').toEqual([]);

      const results = settled.map((item) =>
        item.status === 'fulfilled'
          ? item.value
          : {
              applied: [] as string[],
              alreadyApplied: [] as string[],
              adopted: [] as string[],
              plan: { pending: [], adopted: [], applied: [] },
            },
      );

      // —— 断言 2：**每个迁移只被应用一次**。
      // 两个副本的「本次应用」集合必须**不相交**，且合起来正好是全部迁移。
      const appliedByA = results[0]!.applied;
      const appliedByB = results[1]!.applied;
      expect([...appliedByA, ...appliedByB].sort()).toEqual([V1.id, V2_SLOW.id]);
      expect(appliedByA.filter((id) => appliedByB.includes(id))).toEqual([]);

      // —— 断言 3：库里**只有一条**版本记录 —— 重复应用会留下两条。
      const rows = await poolA.query(
        'SELECT version FROM schema_migrations ORDER BY version',
      );
      expect(rows.rows.map((row) => String(row.version))).toEqual([V1.id, V2_SLOW.id]);

      // —— 断言 4：后到的那个副本看到的是「已经是最新」，
      // 而不是「我还要再跑一遍」。
      const alreadyApplied = [...results[0]!.alreadyApplied, ...results[1]!.alreadyApplied];
      expect(alreadyApplied).toContain(V1.id);
      expect(alreadyApplied).toContain(V2_SLOW.id);
    } finally {
      await poolA.end();
      await poolB.end();
    }
  });

  it('判据自检：状态读取必须发生在互斥区**内**（结构断言，不靠竞态）', async () => {
    // 上面那条用例靠 `pg_sleep` 造窗口来触发竞态 ——
    // 但**竞态没触发**时它会**假绿**。所以再补一条**结构断言**：
    // 调用的**顺序**本身就是判据，与机器速度无关。
    const calls: string[] = [];
    const fake: MigrationDriver = {
      dialect: 'sqlite',
      async listApplied() {
        calls.push('listApplied');
        return [];
      },
      async hasSchemaContent() {
        calls.push('hasSchemaContent');
        return false;
      },
      async migrationTableExists() {
        return false;
      },
      async introspectSchema() {
        return { tables: {}, indexes: {} };
      },
      async buildExpectedSchema() {
        return { tables: {}, indexes: {} };
      },
      async withLock<T>(fn: () => Promise<T>): Promise<T> {
        calls.push('lock:enter');
        const result = await fn();
        calls.push('lock:exit');
        return result;
      },
      async runBatch() {
        calls.push('runBatch');
      },
    };

    await runMigrations(fake, [V1], { appliedBy: 'probe' });

    // —— 锁必须**先**拿到。
    expect(calls[0]).toBe('lock:enter');
    // —— 读状态必须在锁**内**。
    expect(calls.indexOf('listApplied')).toBeGreaterThan(calls.indexOf('lock:enter'));
    expect(calls.indexOf('listApplied')).toBeLessThan(calls.indexOf('lock:exit'));
    // —— **`hasSchemaContent` 也是「决定用的读」** —— 它喂给
    //    `planMigrations` 的 `databaseHasContent`，也决定走不走 adopt。
    //    以前这条**只查了 `listApplied`** → 把 `hasSchemaContent` 挪到锁外
    //    **测不出来**（第十六批实测：门槛不响）。
    expect(calls.indexOf('hasSchemaContent')).toBeGreaterThan(calls.indexOf('lock:enter'));
    expect(calls.indexOf('hasSchemaContent')).toBeLessThan(calls.indexOf('lock:exit'));
    // —— 应用也必须在锁**内**，且在读状态**之后**。
    expect(calls.indexOf('runBatch')).toBeGreaterThan(calls.indexOf('listApplied'));
    expect(calls.indexOf('runBatch')).toBeLessThan(calls.indexOf('lock:exit'));
  });
});
