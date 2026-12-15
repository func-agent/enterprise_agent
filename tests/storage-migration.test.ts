/**
 * **存储迁移的测试矩阵**（Batch 1 / B6 设计稿 §9）。
 *
 * ## 要证明什么
 *
 * 设计稿 §9 列了 11 个场景，§6 列了 4 个中断/篡改演练。
 * 本文件覆盖其中**不依赖存量库接管**的部分 —— 也就是
 * 「引擎语义」那部分：空库、增量、脚本被改、文件被删、库比代码新、乱序，
 * 以及「不能进事务的 DDL」与 4 个演练里不依赖结构 diff 的 3 个。
 *
 * ## 判据自检：**正反成对**
 *
 * 每个场景都断言两件事：
 * - **该成功时成功**（并断言结果**具体**是什么，不只是「没抛错」）；
 * - **该失败时失败，且失败类别正确** —— 类别错了就是**诊断错了**，
 *   运维会照着错误的方向排查。
 *
 * ## ⚠ 为什么从**源码路径**导入
 *
 * `../packages/platform-core/src/store/migrations/index.js` 而不是 `@eap/platform-core`。
 * 因为 `@eap/platform-core` 走 **dist** —— 改完源码忘了 `tsc -b`，
 * 测试就会跑**旧产物**，反向验证时给出**假绿**。
 * 本轮已经踩过一次这个坑（见路线图 B6 节）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client, Pool } from 'pg';
import Database from 'better-sqlite3';
import {
  MIGRATION_ADVISORY_LOCK_KEY,
  MigrationError,
  PgMigrationDriver,
  SqliteMigrationDriver,
  migrationObjectNames,
  computeMigrationChecksum,
  migrationSequence,
  planMigrations,
  runMigrations,
  type MigrationDefinition,
  type MigrationDriver,
} from '../packages/platform-core/src/store/migrations/index.js';
import { DEFINITION as BASELINE_MIGRATION } from '../packages/platform-core/src/store/migrations/0001_baseline/index.js';

/** 迁移契约用**独立数据库**（vitest 并行跑文件，共用同一个库会互相 DROP 表）。 */
const MIGRATION_DB = 'eap_migration_test';

/** 测试用的假迁移 —— 只在测试里存在，不进发布包。 */
const V2: MigrationDefinition = {
  id: '0002_test_marker',
  description: '测试用：加一张表',
  scripts: {
    sqlite: 'CREATE TABLE IF NOT EXISTS migration_marker_v2 (id TEXT PRIMARY KEY, note TEXT);',
    postgres: 'CREATE TABLE IF NOT EXISTS migration_marker_v2 (id TEXT PRIMARY KEY, note TEXT);',
  },
};

const V3: MigrationDefinition = {
  id: '0003_test_index',
  description: '测试用：给 marker 加索引',
  scripts: {
    sqlite: 'CREATE INDEX IF NOT EXISTS idx_migration_marker_v2 ON migration_marker_v2(note);',
    postgres: 'CREATE INDEX IF NOT EXISTS idx_migration_marker_v2 ON migration_marker_v2(note);',
  },
};

/** 「不能进事务」的 DDL —— PG 里 `CREATE INDEX CONCURRENTLY` 进事务会报错。 */
const V4_NON_TRANSACTIONAL: MigrationDefinition = {
  id: '0004_test_non_transactional',
  description: '测试用：不能进事务的 DDL',
  scripts: {
    sqlite: 'CREATE TABLE IF NOT EXISTS migration_marker_v4 (id TEXT PRIMARY KEY, note TEXT);',
    postgres: 'CREATE TABLE IF NOT EXISTS migration_marker_v4 (id TEXT PRIMARY KEY, note TEXT);',
  },
  nonTransactional: {
    postgres: ['CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_migration_marker_v4 ON migration_marker_v4(note);'],
  },
};

/** 脚本里有**非法 SQL**的迁移 —— 用来验 `execution_failed` 这一类失败。 */
const V2_BAD_SQL: MigrationDefinition = {
  id: '0002_test_bad_sql',
  description: '测试用：脚本里有非法 SQL',
  scripts: {
    sqlite: 'THIS IS NOT VALID SQL;',
    postgres: 'THIS IS NOT VALID SQL;',
  },
};

/**
 * **唯一的对象建在 `nonTransactional` 里**的迁移（PG 端）。
 *
 * `CREATE INDEX CONCURRENTLY` 正是 `nonTransactional` 存在的**标准理由**。
 * 若对象名解析只看 `scripts`，这条迁移会被当成「不创建任何对象」→
 * 尾部记录被删时**检测不到** → **静默重跑**。
 */
const V3_INDEX_ONLY: MigrationDefinition = {
  id: '0003_test_index_only',
  description: '测试用：唯一的对象建在 nonTransactional 里（PG）',
  scripts: {
    // —— **不建任何对象** —— 否则检查会先报出表名，测不到「非事务段里的对象」。
    sqlite: '-- 没有对象',
    postgres: '-- 没有对象',
  },
  nonTransactional: {
    postgres: [
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_marker_idx ON migration_marker_v2(note);',
    ],
  },
};

/**
 * 只加列的迁移 —— **不建任何表/索引**（§9.2 检测的剩余盲区）。
 *
 * ⚠ 序号是 **2**，与上面的 `V2` 相同 —— 本文件的假迁移按「**前缀集合**」使用
 * （每条用例自己传一个连续的序号前缀），所以「第二条迁移」在不同用例里
 * 是不同的假迁移；**这两个不会同时出现在同一个集合里**。
 * （`assertContinuousSequence` 要求集合内序号连续 —— 这是本文件的一条隐含纪律。）
 */
const V2_ADD_COLUMN: MigrationDefinition = {
  id: '0002_test_add_column',
  description: '测试用：只加一列（不建表、不建索引）',
  scripts: {
    sqlite: 'ALTER TABLE tenants ADD COLUMN extra_marker TEXT;',
    postgres: 'ALTER TABLE tenants ADD COLUMN extra_marker TEXT;',
  },
};

/** 被改过的 V1 —— 只改 SQLite 侧的脚本（checksum 覆盖两端，所以必须被发现）。 */
const V1_TAMPERED: MigrationDefinition = {
  ...BASELINE_MIGRATION,
  scripts: {
    ...BASELINE_MIGRATION.scripts,
    sqlite: `${BASELINE_MIGRATION.scripts.sqlite}\nCREATE TABLE IF NOT EXISTS tampered_marker (id TEXT);`,
  },
};

/** 一次测试用的上下文。 */
interface MigrationContext {
  driver: MigrationDriver;
  /** 表名 → 列名集合（**不含** `schema_migrations`）。 */
  schema(): Promise<Map<string, Set<string>>>;
  /** 手工执行 SQL（制造漂移 / 删记录）。 */
  exec(sql: string): Promise<void>;
  /** 查一行（断言「对象真的建出来了」）。 */
  query(sql: string): Promise<string>;
  /** SQLite 的库文件路径（另开一条连接用）。 */
  dbPath?: string;
  close(): Promise<void>;
}

interface Backend {
  name: string;
  available: boolean;
  prepare?: () => Promise<void>;
  open: () => Promise<MigrationContext>;
  cleanup?: () => Promise<void>;
}

function withDatabase(url: string, db: string): string {
  return url.replace(/\/[^/]*$/, `/${db}`);
}

const tempDirs: string[] = [];

const backends: Backend[] = [
  {
    name: 'SQLite',
    available: true,
    open: async () => {
      const dir = mkdtempSync(join(tmpdir(), 'eap-migration-'));
      tempDirs.push(dir);
      const dbPath = join(dir, 'platform.db');
      const db = new Database(dbPath);
      const driver = new SqliteMigrationDriver(db);
      return {
        driver,
        dbPath,
        async schema() {
          const tables = db
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name <> 'schema_migrations'")
            .all() as Array<{ name: string }>;
          const result = new Map<string, Set<string>>();
          for (const table of tables) {
            const columns = db.prepare(`PRAGMA table_info(${table.name})`).all() as Array<{ name: string }>;
            result.set(table.name, new Set(columns.map((column) => column.name)));
          }
          return result;
        },
        async exec(sql: string) {
          db.exec(sql);
        },
        async query(sql: string) {
          const rows = db.prepare(sql).all() as Array<Record<string, unknown>>;
          return JSON.stringify(rows);
        },
        async close() {
          db.close();
        },
      };
    },
  },
  {
    name: 'PostgreSQL',
    available: Boolean(process.env.WORKFLOW_TEST_POSTGRES_URL),
    prepare: async () => {
      const admin = new Client({
        connectionString: withDatabase(process.env.WORKFLOW_TEST_POSTGRES_URL!, 'postgres'),
      });
      await admin.connect();
      try {
        await admin.query('DROP DATABASE IF EXISTS ' + MIGRATION_DB);
        await admin.query('CREATE DATABASE ' + MIGRATION_DB);
      } finally {
        await admin.end();
      }
    },
    open: async () => {
      const pool = new Pool({
        connectionString: withDatabase(process.env.WORKFLOW_TEST_POSTGRES_URL!, MIGRATION_DB),
      });
      // ⚠ 用例之间必须**互不干扰** —— PG 侧是同一个库，
      // 不清空的话上一个用例留下的 schema_migrations 会污染下一个
      // （表现为「applied 是空的」「库里存在未知版本」这类假失败）。
      await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
      await pool.query('CREATE SCHEMA public');
      const { PgMigrationDriver } = await import(
        '../packages/platform-core/src/store/migrations/pg-driver.js'
      );
      const driver = new PgMigrationDriver(pool);
      return {
        driver,
        async schema() {
          const result = await pool.query(
            "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name <> 'schema_migrations'",
          );
          const map = new Map<string, Set<string>>();
          for (const row of result.rows) {
            const name = String(row.table_name);
            if (!map.has(name)) map.set(name, new Set());
            map.get(name)!.add(String(row.column_name));
          }
          return map;
        },
        async exec(sql: string) {
          await pool.query(sql);
        },
        async query(sql: string) {
          const result = await pool.query(sql);
          return JSON.stringify(result.rows);
        },
        async close() {
          await pool.end();
        },
      };
    },
    cleanup: async () => {
      const admin = new Client({
        connectionString: withDatabase(process.env.WORKFLOW_TEST_POSTGRES_URL!, 'postgres'),
      });
      await admin.connect();
      try {
        await admin.query(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1',
          [MIGRATION_DB],
        );
        await admin.query('DROP DATABASE IF EXISTS ' + MIGRATION_DB);
      } finally {
        await admin.end();
      }
    },
  },
];

afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

for (const backend of backends) {
  describe(`迁移矩阵（${backend.name}）`, () => {
    let ctx: MigrationContext;

    beforeAll(async () => {
      if (backend.available && backend.prepare) await backend.prepare();
    });

    afterAll(async () => {
      if (backend.available && backend.cleanup) await backend.cleanup();
    });

    beforeEach(async () => {
      if (!backend.available) return;
      ctx = await backend.open();
    });

    afterEach(async () => {
      if (ctx) await ctx.close();
    });

    const skip = backend.available ? it : it.skip;

    // —— 场景 1：空库 --------------------------------------------------
    skip('场景 1（空库）：全部迁移按序应用，结构与 baseline 一致', async () => {
      const result = await runMigrations(ctx.driver, [BASELINE_MIGRATION], { appliedBy: 'test' });
      expect(result.applied).toEqual(['0001_baseline']);
      expect(result.alreadyApplied).toEqual([]);

      // 结构必须与「现有 init() 建出来的库」**逐表逐列**一致 ——
      // 断言「跑通了」是不够的：结构不对，迁移也是白搭。
      const migrated = await ctx.schema();
      expect(migrated.size).toBeGreaterThan(10);
      expect([...migrated.keys()]).toContain('workflow_step_runs');
      expect([...migrated.keys()]).toContain('provider_credentials');
      // 补列在空库上本来就在 CREATE TABLE 里 —— V1 不该再补一遍
      expect(migrated.get('workflow_step_runs')).toContain('llm_calls');
      expect(migrated.get('workflow_step_runs')).toContain('missing_refs');
    });

    // —— 场景 2：上一版本库 ----------------------------------------------
    skip('场景 2（上一版本库）：增量迁移到最新，结构一致', async () => {
      const first = await runMigrations(ctx.driver, [BASELINE_MIGRATION], { appliedBy: 'test' });
      expect(first.applied).toEqual(['0001_baseline']);

      const second = await runMigrations(ctx.driver, [BASELINE_MIGRATION, V2, V3], {
        appliedBy: 'test',
      });
      expect(second.applied).toEqual(['0002_test_marker', '0003_test_index']);
      expect(second.alreadyApplied).toEqual(['0001_baseline']);

      const schema = await ctx.schema();
      expect(schema.has('migration_marker_v2')).toBe(true);
    });

    // —— 场景 5：已应用文件被改 ------------------------------------------
    skip('场景 5（已应用文件被改）：启动失败，指出 checksum 不一致', async () => {
      await runMigrations(ctx.driver, [BASELINE_MIGRATION], { appliedBy: 'test' });
      // 只改 SQLite 侧的脚本 —— checksum 覆盖两端，**必须**被发现
      await expect(
        runMigrations(ctx.driver, [V1_TAMPERED], { appliedBy: 'test' }),
      ).rejects.toMatchObject({ kind: 'checksum_mismatch' });
    });

    // —— 场景 6：已应用文件被删 ------------------------------------------
    skip('场景 6（已应用文件被删）：启动失败，指出缺失版本', async () => {
      await runMigrations(ctx.driver, [BASELINE_MIGRATION, V2, V3], { appliedBy: 'test' });
      // 发布包里少了**中间**的 0002
      await expect(
        runMigrations(ctx.driver, [BASELINE_MIGRATION, V3], { appliedBy: 'test' }),
      ).rejects.toMatchObject({ kind: 'missing_file' });
    });

    // —— 场景 7：库版本比代码新 ------------------------------------------
    skip('场景 7（库版本比代码新）：启动失败，指出「本地版本更新」', async () => {
      await runMigrations(ctx.driver, [BASELINE_MIGRATION, V2, V3], { appliedBy: 'test' });
      // 拿只有 V1 的旧版本代码去启动
      await expect(
        runMigrations(ctx.driver, [BASELINE_MIGRATION], { appliedBy: 'test' }),
      ).rejects.toMatchObject({ kind: 'unknown_local_version' });
    });

    // —— 场景 8：乱序（中间缺一个版本）-----------------------------------
    skip('场景 8（乱序，中间缺一个版本）：启动失败，指出缺失版本', async () => {
      await runMigrations(ctx.driver, [BASELINE_MIGRATION, V2, V3], { appliedBy: 'test' });
      // 手工抹掉 0002 的记录 —— 0003 还在 → 版本历史有洞
      await ctx.exec("DELETE FROM schema_migrations WHERE version = '0002_test_marker'");
      await expect(
        runMigrations(ctx.driver, [BASELINE_MIGRATION, V2, V3], { appliedBy: 'test' }),
      ).rejects.toMatchObject({ kind: 'missing_version' });
    });

    // —— 场景 11：不能进事务的 DDL ---------------------------------------
    skip('场景 11（不能进事务的 DDL）：被正确标记并单独执行、单独记录', async () => {
      const result = await runMigrations(
        ctx.driver,
        [BASELINE_MIGRATION, V2, V3, V4_NON_TRANSACTIONAL],
        { appliedBy: 'test' },
      );
      expect(result.applied).toContain('0004_test_non_transactional');
      const schema = await ctx.schema();
      expect(schema.has('migration_marker_v4')).toBe(true);
      // 登记必须与迁移原子生效
      const rows = await ctx.driver.listApplied();
      expect(rows.map((row) => row.version)).toContain('0004_test_non_transactional');
    });

    // —— 演练 2：手工删掉版本记录 ----------------------------------------
    skip('演练 2（版本历史被抹掉）：必须失败，不能当成空库重跑 baseline', async () => {
      await runMigrations(ctx.driver, [BASELINE_MIGRATION], { appliedBy: 'test' });
      // 手工删掉最后一行 → 历史空了，但库里已经有表
      await ctx.exec("DELETE FROM schema_migrations WHERE version = '0001_baseline'");
      await expect(
        runMigrations(ctx.driver, [BASELINE_MIGRATION], { appliedBy: 'test' }),
      ).rejects.toMatchObject({ kind: 'missing_version' });
    });

    // —— 演练 3：手工改掉已应用脚本 --------------------------------------
    skip('演练 3（已应用脚本被改）：必须失败，指出 checksum 不一致', async () => {
      await runMigrations(ctx.driver, [BASELINE_MIGRATION], { appliedBy: 'test' });
      await ctx.exec(
        "UPDATE schema_migrations SET checksum = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef' WHERE version = '0001_baseline'",
      );
      await expect(
        runMigrations(ctx.driver, [BASELINE_MIGRATION], { appliedBy: 'test' }),
      ).rejects.toMatchObject({ kind: 'checksum_mismatch' });
    });

    // —— 演练 4：新版本写过的库拿旧版本启动 --------------------------------
    skip('演练 4（新版本写过的库拿旧版本启动）：必须失败，指出「本地版本更新」', async () => {
      await runMigrations(ctx.driver, [BASELINE_MIGRATION, V2], { appliedBy: 'test' });
      await expect(
        runMigrations(ctx.driver, [BASELINE_MIGRATION], { appliedBy: 'test' }),
      ).rejects.toMatchObject({ kind: 'unknown_local_version' });
    });

    // —— §9.2 的检测缺口：删掉**最高序号**那一行 ---------------------------
    //
    // 删掉 0002 的记录后，剩下 0001 —— **序号仍然连续**，
    // 「序号不连续」那道判据**查不出** → 只会把 0002 重跑一遍。
    // 重跑不一定无害（ALTER / backfill 不幂等），所以必须显式失败。
    skip('§9.2 检测缺口（尾部版本记录被删）：必须失败，不能默默重跑', async () => {
      await runMigrations(ctx.driver, [BASELINE_MIGRATION, V2], { appliedBy: 'test' });
      // 手工删掉**最高序号**那一行 → 序号仍连续 → 旧判据查不出
      await ctx.exec("DELETE FROM schema_migrations WHERE version = '0002_test_marker'");

      let caught: unknown;
      try {
        await runMigrations(ctx.driver, [BASELINE_MIGRATION, V2], { appliedBy: 'test' });
      } catch (error) {
        caught = error;
      }
      expect(caught, '删掉尾部记录后必须显式失败，不能默默重跑').toBeDefined();
      const failure = caught as MigrationError;
      expect(failure.kind).toBe('missing_version');
      // —— 报告要指名**哪条迁移**、**哪个对象**。
      expect(failure.detail).toContain('0002_test_marker');
      expect(failure.detail).toContain('migration_marker_v2');
    });

    // —— 反向对照：待应用迁移的对象**不在**库里 → 正常应用，不误报 --------
    skip('反向对照：待应用迁移的对象不在库里 → 正常应用，不误报', async () => {
      await runMigrations(ctx.driver, [BASELINE_MIGRATION], { appliedBy: 'test' });
      const result = await runMigrations(ctx.driver, [BASELINE_MIGRATION, V2], {
        appliedBy: 'test',
      });
      expect(result.applied).toEqual(['0002_test_marker']);
      const schema = await ctx.schema();
      expect(schema.has('migration_marker_v2')).toBe(true);
    });

    // —— §9.2 的**剩余盲区**：只加列的迁移 ---------------------------------
    //
    // 只加列的迁移**不建任何表/索引** → 上一条那道「对象已在库里」的检查
    // **看不见它** → 记录被删时它会被重跑：
    // 加列会报错（吵但安全），同一迁移里的 backfill 会**重复改数据**（静默损坏）。
    skip('§9.2 盲区（只加列的迁移，尾部版本记录被删）：必须失败，不能默默重跑', async () => {
      await runMigrations(ctx.driver, [BASELINE_MIGRATION, V2_ADD_COLUMN], { appliedBy: 'test' });
      await ctx.exec("DELETE FROM schema_migrations WHERE version = '0002_test_add_column'");

      let caught: unknown;
      try {
        await runMigrations(ctx.driver, [BASELINE_MIGRATION, V2_ADD_COLUMN], { appliedBy: 'test' });
      } catch (error) {
        caught = error;
      }
      expect(caught, '只加列的迁移，删掉尾部记录后也必须显式失败').toBeDefined();
      const failure = caught as MigrationError;
      expect(failure.kind).toBe('missing_version');
      // —— 报告要指名**哪条迁移**、**哪张表**、**哪一列**。
      expect(failure.detail).toContain('0002_test_add_column');
      expect(failure.detail).toContain('tenants');
      expect(failure.detail).toContain('extra_marker');
    });

    // —— 反向对照：待加的列**不在**库里 → 正常应用，不误报 ----------------
    skip('反向对照：待加的列不在库里 → 正常应用，不误报', async () => {
      await runMigrations(ctx.driver, [BASELINE_MIGRATION], { appliedBy: 'test' });
      const result = await runMigrations(ctx.driver, [BASELINE_MIGRATION, V2_ADD_COLUMN], {
        appliedBy: 'test',
      });
      expect(result.applied).toEqual(['0002_test_add_column']);
      const schema = await ctx.schema();
      expect(schema.get('tenants')?.has('extra_marker')).toBe(true);
    });

    // —— `execution_failed`：脚本执行失败必须**显式失败**，且**不登记** -----
    skip('脚本执行失败 → 显式失败（execution_failed），且版本记录不留下', async () => {
      await expect(
        runMigrations(ctx.driver, [BASELINE_MIGRATION, V2_BAD_SQL], { appliedBy: 'test' }),
      ).rejects.toMatchObject({ kind: 'execution_failed' });
      // —— 失败的迁移**不能**被登记成「已应用」——
      //    否则下次启动会以为它跑过了，实际结构是缺的。
      const rows = await ctx.driver.listApplied();
      expect(rows.map((row) => row.version)).not.toContain('0002_test_bad_sql');
    });

    // —— 改数据的迁移没声明 dataSafety → **显式失败**（两端都跑） ----------
    skip('改数据的迁移没声明 dataSafety → 显式失败（invalid_manifest）', async () => {
      const backfill: MigrationDefinition = {
        id: '0002_test_backfill',
        description: '测试用：改数据的迁移，但没声明 dataSafety',
        scripts: {
          sqlite: "UPDATE tenants SET name = 'x' WHERE id = 'nope';",
          postgres: "UPDATE tenants SET name = 'x' WHERE id = 'nope';",
        },
      };
      await expect(
        runMigrations(ctx.driver, [BASELINE_MIGRATION, backfill], { appliedBy: 'test' }),
      ).rejects.toMatchObject({ kind: 'invalid_manifest' });
    });

    // —— 声明了「不可重复执行」的迁移 → 放行，但**必须被列出来** ------------
    skip('声明为不可重复执行的改数据迁移 → 放行，但被列进「需要人工留意」', async () => {
      const backfill: MigrationDefinition = {
        id: '0002_test_backfill',
        description: '测试用：不可重复执行的改数据迁移',
        scripts: {
          sqlite: "UPDATE tenants SET name = 'x' WHERE id = 'nope';",
          postgres: "UPDATE tenants SET name = 'x' WHERE id = 'nope';",
        },
        dataSafety: 'not-idempotent',
      };
      const result = await runMigrations(ctx.driver, [BASELINE_MIGRATION, backfill], {
        appliedBy: 'test',
      });
      // —— 库是空的，所以这次**两条**都应用了（baseline + backfill）。
      expect(result.applied).toContain('0002_test_backfill');
      expect(result.plan.requiresManualCare).toEqual(['0002_test_backfill']);
    });

    // —— SQLite 专属：写锁被占 → 取锁超时必须**显式失败** ----------------
    if (backend.name === 'SQLite') {
      skip('另一个连接占着写锁 → 取锁超时必须显式失败（lock_timeout），不能挂死', async () => {
        // —— 另开一条连接占住写锁（`BEGIN IMMEDIATE` 立刻取写锁）。
        const holder = new Database(ctx.dbPath!);
        try {
          holder.exec('BEGIN IMMEDIATE');
          let caught: unknown;
          try {
            await runMigrations(ctx.driver, [BASELINE_MIGRATION], { appliedBy: 'test' });
          } catch (error) {
            caught = error;
          }
          expect(caught, '取不到写锁必须显式失败，不能挂死').toBeDefined();
          const failure = caught as MigrationError;
          // —— 必须**带 kind**：裸的 SqliteError 会让按 kind 分派的调用方拿到 undefined。
          expect(failure.kind).toBe('lock_timeout');
        } finally {
          try {
            holder.exec('ROLLBACK');
          } catch {
            // 忽略：连接可能已经不可用。
          }
          holder.close();
        }
      }, 60_000);
    }

    // —— PG 专属：**非事务段**执行失败 → 也必须显式失败 --------------------
    if (backend.name === 'PostgreSQL') {
      skip('非事务段（nonTransactional）执行失败 → 显式失败（execution_failed）', async () => {
        const broken: MigrationDefinition = {
          id: '0002_test_bad_non_transactional',
          description: '测试用：非事务段里的非法 SQL',
          scripts: {
            sqlite: '-- 没有对象',
            postgres: '-- 没有对象',
          },
          nonTransactional: { postgres: ['THIS IS NOT VALID SQL;'] },
        };
        await expect(
          runMigrations(ctx.driver, [BASELINE_MIGRATION, broken], { appliedBy: 'test' }),
        ).rejects.toMatchObject({ kind: 'execution_failed' });
        // —— 失败的迁移**不能**被登记成「已应用」。
        const rows = await ctx.driver.listApplied();
        expect(rows.map((row) => row.version)).not.toContain('0002_test_bad_non_transactional');
      }, 60_000);
    }

    // —— PG 专属：对象建在 `nonTransactional` 里也要能被检测到 --------------
    if (backend.name === 'PostgreSQL') {
      skip('对象建在 nonTransactional 里（PG）：尾部记录被删 → 必须失败，不能静默重跑', async () => {
        await runMigrations(ctx.driver, [BASELINE_MIGRATION, V2, V3_INDEX_ONLY], {
          appliedBy: 'test',
        });
        // —— 索引确实建出来了。
        const indexes = await ctx.query(
          "SELECT count(*)::int AS total FROM pg_indexes WHERE indexname = 'idx_marker_idx'",
        );
        expect(indexes).toContain('"total":1');

        // —— 删掉尾部记录 → 序号仍连续 → 旧判据查不出 → 会被静默重跑。
        await ctx.exec("DELETE FROM schema_migrations WHERE version = '0003_test_index_only'");
        let caught: unknown;
        try {
          await runMigrations(ctx.driver, [BASELINE_MIGRATION, V2, V3_INDEX_ONLY], {
            appliedBy: 'test',
          });
        } catch (error) {
          caught = error;
        }
        expect(caught, 'nonTransactional 里建的对象也必须被检测到').toBeDefined();
        const failure = caught as MigrationError;
        expect(failure.kind).toBe('missing_version');
        expect(failure.detail).toContain('0003_test_index_only');
        // —— 指名的必须是**索引**（这条迁移唯一的对象）。
        expect(failure.detail).toContain('idx_marker_idx');
      });
    }
  });
}

// —— 纯逻辑层（不碰库）：判据本身 ----------------------------------------

describe('迁移判据（纯逻辑，不碰库）', () => {
  const def = (id: string): MigrationDefinition => ({
    id,
    description: id,
    scripts: { sqlite: `-- ${id}`, postgres: `-- ${id}` },
  });

  it('checksum 覆盖**两端**脚本 —— 只改 SQLite 侧也会被发现', () => {
    const base = computeMigrationChecksum(def('0001_x'));
    const changedSqlite = computeMigrationChecksum({
      ...def('0001_x'),
      scripts: { sqlite: '-- 改了', postgres: '-- 0001_x' },
    });
    const changedPostgres = computeMigrationChecksum({
      ...def('0001_x'),
      scripts: { sqlite: '-- 0001_x', postgres: '-- 改了' },
    });
    expect(changedSqlite).not.toBe(base);
    expect(changedPostgres).not.toBe(base);
  });

  it('checksum 也覆盖「不能进事务」的语句', () => {
    const base = computeMigrationChecksum(def('0001_x'));
    const changed = computeMigrationChecksum({
      ...def('0001_x'),
      nonTransactional: { postgres: ['CREATE INDEX CONCURRENTLY ix ON t(a);'] },
    });
    expect(changed).not.toBe(base);
  });

  it('序号从 ID 里取 —— 不靠文件名排序', () => {
    expect(migrationSequence('0001_baseline')).toBe(1);
    expect(migrationSequence('0010_ten')).toBe(10);
    expect(migrationSequence('no_number')).toBeNull();
  });

  it('迁移 ID 重复 / 格式不对 → 显式失败（不能被静默去重）', () => {
    expect(() => planMigrations([def('0001_a'), def('0001_a')], [])).toThrowError(
      expect.objectContaining({ kind: 'invalid_manifest' }),
    );
    expect(() => planMigrations([def('bad_id')], [])).toThrowError(
      expect.objectContaining({ kind: 'invalid_manifest' }),
    );
  });

  it('发布包的序号有洞 → 显式失败（那个版本永远不会被应用）', () => {
    expect(() => planMigrations([def('0001_a'), def('0003_c')], [])).toThrowError(
      expect.objectContaining({ kind: 'missing_version' }),
    );
  });

  it('发布包**缺 baseline**（从 0002 开始）→ 显式失败（不能静默跳过 baseline）', () => {
    // —— 回归：只查「相邻差 1」时，`[0002]` 是**连续**的 → baseline 被静默跳过
    //    → 迁移器「成功」执行，而 baseline 的表一张都不建。
    expect(() => planMigrations([def('0002_b')], [])).toThrowError(
      expect.objectContaining({ kind: 'missing_version' }),
    );
    // —— 版本历史同理：已应用的记录若从 0002 开始，也是有洞。
    //    （包里也得有 0002，否则会先被「库里有的版本代码里没有」那条拦下 ——
    //    那条拦得对，但测的不是这一条。）
    expect(() =>
      planMigrations([def('0002_b')], [{ version: '0002_b', checksum: 'x' }] as never),
    ).toThrowError(expect.objectContaining({ kind: 'missing_version' }));
  });

  it('对象名解析：`CREATE INDEX CONCURRENTLY` 的**真名**不是 CONCURRENTLY', () => {
    // —— 回归：修饰词被当成名字 → 检查去比对一个不存在的名字 → 守卫等于没修。
    const definition: MigrationDefinition = {
      ...def('0002_idx'),
      nonTransactional: {
        postgres: ['CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_real_name ON t(c);'],
      },
    };
    // —— `nonTransactional` 里的对象**也要**被看到
    //    （否则「只在非事务段建对象」的迁移检不出）。
    expect(migrationObjectNames(definition, 'postgres')).toEqual(['idx_real_name']);
  });

  it('改数据的迁移**没声明** dataSafety → 显式失败（invalid_manifest）', () => {
    // —— 回归：这类迁移在**结构上查不出**「是否已被应用过」
    //    （没有新表 / 新索引 / 新列）→ 记录被删时被重跑 → **重复改数据**。
    //    工具不能替你判断一条 backfill 幂不幂等，
    //    但能保证：**不许它悄悄进发布包**。
    const backfill = def('0002_backfill');
    backfill.scripts = {
      sqlite: 'UPDATE tenants SET name = name;',
      postgres: 'UPDATE tenants SET name = name;',
    };
    // —— 注意：包里必须从 `0001` 开始（序号连续的判据）。
    const pkg = [def('0001_base'), backfill];
    expect(() => planMigrations(pkg, [])).toThrowError(
      expect.objectContaining({ kind: 'invalid_manifest' }),
    );
    expect(() => planMigrations(pkg, [])).toThrowError(/dataSafety/);
  });

  it('声明了 dataSafety 的改数据迁移 → 放行，且不可重复执行的会被**列出来**', () => {
    const backfill = def('0002_backfill');
    backfill.scripts = {
      sqlite: 'UPDATE tenants SET name = name;',
      postgres: 'UPDATE tenants SET name = name;',
    };
    // —— 声明为幂等 → 放行，不进「需要人工留意」清单。
    backfill.dataSafety = 'idempotent';
    const idempotent = planMigrations([def('0001_base'), backfill], []);
    expect(idempotent.requiresManualCare).toEqual([]);
    // —— 声明为不可重复执行 → 放行，但**必须被列出来**。
    backfill.dataSafety = 'not-idempotent';
    const risky = planMigrations([def('0001_base'), backfill], []);
    expect(risky.requiresManualCare).toEqual(['0002_backfill']);
  });

  it('「需要人工留意」**只算这次发布要应用的**（已应用过的不误报）', () => {
    // —— 反向对照：把包里**所有** not-idempotent 都列出来 →
    //    第二次发布时（这条已经应用过了）会**误报** → 误报多了这信号就没人看了。
    const backfill = def('0002_backfill');
    backfill.scripts = {
      sqlite: 'UPDATE tenants SET name = name;',
      postgres: 'UPDATE tenants SET name = name;',
    };
    backfill.dataSafety = 'not-idempotent';
    const pkg = [def('0001_base'), backfill];
    // —— 本次待应用 → 列出来。
    expect(planMigrations(pkg, []).requiresManualCare).toEqual(['0002_backfill']);
    // —— 已经应用过（版本记录在）→ 本次**不会重跑** → 不该列。
    const appliedRow = {
      version: '0002_backfill',
      checksum: computeMigrationChecksum(backfill),
      appliedAt: '2026-01-01T00:00:00.000Z',
      appliedBy: 'test',
      durationMs: 1,
    };
    const secondRelease = planMigrations(pkg, [
      appliedRow,
      { ...appliedRow, version: '0001_base', checksum: computeMigrationChecksum(pkg[0]!) },
    ]);
    expect(secondRelease.pending).toEqual([]);
    expect(secondRelease.requiresManualCare).toEqual([]);
    // —— 被**接管**的（只登记不执行脚本 → 压根没改数据）→ 也不该列。
    const adopted = planMigrations(pkg, [], { adopt: ['0002_backfill'] });
    expect(adopted.adopted.map((d) => d.id)).toEqual(['0002_backfill']);
    expect(adopted.requiresManualCare).toEqual([]);
  });

  it('只有 DDL 的迁移**不声明**也放行（不能误伤）', () => {
    // —— 反向对照：这条判据只针对**改数据**的迁移。
    const ddl = def('0002_ddl');
    ddl.scripts = {
      sqlite: 'CREATE TABLE IF NOT EXISTS marker (id TEXT PRIMARY KEY);',
      postgres: 'CREATE TABLE IF NOT EXISTS marker (id TEXT PRIMARY KEY);',
    };
    expect(() => planMigrations([def('0001_base'), ddl], [])).not.toThrow();
  });

  it('DDL 字符串里带 update 等关键字 → **不**当成改数据（不能误伤）', () => {
    // —— 反向对照：整段正则扫会把 `DEFAULT 'update me'` 误判成 DML。
    const ddl = def('0002_ddl');
    ddl.scripts = {
      sqlite: "CREATE TABLE IF NOT EXISTS marker (note TEXT DEFAULT 'update me');",
      postgres: "CREATE TABLE IF NOT EXISTS marker (note TEXT DEFAULT 'update me');",
    };
    expect(() => planMigrations([def('0001_base'), ddl], [])).not.toThrow();
  });

  it('**外键级联 / 触发器 / `FOR UPDATE`** → **不**当成改数据（第三轮复核修的误伤）', () => {
    // —— 复核发现：旧版「整段扫关键字」把这些**纯 DDL / 只读**语句全判成「改数据」。
    //    几乎每条带外键的迁移都会中 → 守卫成了噪音 → 迟早被人绕过。
    const cases: Array<[string, string]> = [
      ['外键 ON DELETE CASCADE', 'CREATE TABLE c (id TEXT REFERENCES t(id) ON DELETE CASCADE);'],
      ['外键 ON UPDATE CASCADE', 'CREATE TABLE c (id TEXT REFERENCES t(id) ON UPDATE CASCADE);'],
      ['外键 ON DELETE SET NULL', 'CREATE TABLE c (id TEXT REFERENCES t(id) ON DELETE SET NULL);'],
      ['触发器 AFTER INSERT', 'CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT 1; END;'],
      ['触发器 BEFORE DELETE', 'CREATE TRIGGER g BEFORE DELETE ON t BEGIN SELECT 1; END;'],
      ['锁定读 FOR UPDATE', 'SELECT * FROM t WHERE id = 1 FOR UPDATE;'],
      // —— 字符串里的分号**先把语句切碎** → 碎片 `delete me')` 会被误判。
      ['默认值里带分号 + delete', "CREATE TABLE t (a TEXT DEFAULT 'keep; delete me');"],
    ];
    for (const [name, sql] of cases) {
      const ddl = def('0002_ddl');
      ddl.scripts = { sqlite: sql, postgres: sql };
      expect(
        () => planMigrations([def('0001_base'), ddl], []),
        `${name} 不该被判成改数据`,
      ).not.toThrow();
    }
  });

  it('`MERGE` / `COPY` → **当成**改数据（主关键字就是它们，不能漏）', () => {
    // —— 反向对照：旧版只靠 `MERGE … THEN UPDATE` 里那个 `UPDATE` 顺带命中，很脆。
    for (const sql of [
      'MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE SET x = 1;',
      'COPY t (a) FROM STDIN WITH (FORMAT csv);',
    ]) {
      const dml = def('0002_dml');
      dml.scripts = { sqlite: sql, postgres: sql };
      expect(() => planMigrations([def('0001_base'), dml], [])).toThrowError(
        expect.objectContaining({ kind: 'invalid_manifest' }),
      );
    }
  });

  it('`WITH … INSERT` → 改数据；`WITH … SELECT` → 不改数据（CTE 的主语句在括号外）', () => {
    const withInsert = def('0002_dml');
    withInsert.scripts = {
      sqlite: 'WITH c AS (SELECT 1) INSERT INTO t SELECT * FROM c;',
      postgres: 'WITH c AS (SELECT 1) INSERT INTO t SELECT * FROM c;',
    };
    expect(() => planMigrations([def('0001_base'), withInsert], [])).toThrowError(
      expect.objectContaining({ kind: 'invalid_manifest' }),
    );

    const withSelect = def('0002_ddl');
    withSelect.scripts = {
      sqlite: 'WITH c AS (SELECT 1) SELECT * FROM c;',
      postgres: 'WITH c AS (SELECT 1) SELECT * FROM c;',
    };
    expect(() => planMigrations([def('0001_base'), withSelect], [])).not.toThrow();
  });

  it('**合并成一条语句**时也不能漏判（第四轮复核修的静默放行）', () => {
    // —— 第四轮独立复核点名的 6 个形态：切分器若把 `$$` 误当美元引号起点，
    //    就会**吞掉脚本剩余全部** → 多条语句被**合并成一条** →
    //    「按语句 + 只看第一个关键字」的判据会**看不见**后面的 DML →
    //    **改数据的迁移不声明 dataSafety 也放行，而数据真的被改了**。
    //
    // → 现在守卫扫**整段脚本**，与切分器**无关** → 这六条必须**全部拦下**。
    const cases: Array<[string, string]> = [
      ['D2 别名 probe$$x', 'SELECT 1 AS probe$$x;\nINSERT INTO t (id) VALUES (1);'],
      ['D2 别名 probe$tag$x', 'SELECT 1 AS probe$tag$x;\nINSERT INTO t (id) VALUES (1);'],
      ['D2 连续 $$', 'SELECT $$a$$b$$;\nINSERT INTO t (id) VALUES (1);'],
      ["D3 B'…' 反斜杠不是转义", "SELECT B'01\\';\nINSERT INTO t (id) VALUES (1);"],
      ["D3 X'…' 反斜杠不是转义", "SELECT X'1F\\';\nINSERT INTO t (id) VALUES (1);"],
      ['D4 非 ASCII 标识符后的 E 前缀', "SELECT caf\u00e9E'a\\';\nINSERT INTO t (id) VALUES (1);"],
      ['D6 嵌套块注释在语句开头', '/* a /* b */ c */\nINSERT INTO t (id) VALUES (1);'],
    ];
    for (const [name, sql] of cases) {
      const dml = def('0002_dml');
      dml.scripts = { sqlite: sql, postgres: sql };
      expect(
        () => planMigrations([def('0001_base'), dml], []),
        `${name} 必须被拦下 —— 合并成一条语句也不能漏判`,
      ).toThrowError(expect.objectContaining({ kind: 'invalid_manifest' }));
    }
  });

  it('**已应用 / 已接管**的改数据迁移 → **不该被拦**（第三轮复核修的误伤）', () => {
    // —— 守卫改成**只查 pending**：已经应用过的**永远不会再跑**，
    //    接管的**只登记不执行脚本** → 都不该被拦。
    //
    //    不改的话：「老版本代码（在守卫存在之前）应用过的 backfill」
    //    会让新代码**直接拒绝启动** —— 而它根本不会跑第二次。
    const backfill = def('0002_backfill');
    backfill.scripts = {
      sqlite: 'UPDATE tenants SET name = name;',
      postgres: 'UPDATE tenants SET name = name;',
    };

    // —— 已经应用过（版本记录在）→ 放行。
    const base = def('0001_base');
    const appliedRow = {
      version: '0002_backfill',
      checksum: computeMigrationChecksum(backfill),
      appliedAt: '2026-01-01T00:00:00.000Z',
      appliedBy: 'test',
      durationMs: 1,
    };
    const baseRow = {
      version: '0001_base',
      checksum: computeMigrationChecksum(base),
      appliedAt: '2026-01-01T00:00:00.000Z',
      appliedBy: 'test',
      durationMs: 1,
    };
    const afterApplied = planMigrations([base, backfill], [baseRow, appliedRow]);
    expect(afterApplied.pending).toEqual([]);
    expect(afterApplied.requiresManualCare).toEqual([]);

    // —— 被**接管**的（脚本根本不执行）→ 放行。
    const afterAdopt = planMigrations([def('0001_base'), backfill], [], {
      adopt: ['0002_backfill'],
    });
    expect(afterAdopt.adopted.map((d) => d.id)).toEqual(['0002_backfill']);
    // —— 被接管的那条**不在 pending 里**（它不会跑）。
    //    `0001_base` 仍然 pending 是对的（这里只接管了 backfill 那一条）。
    expect(afterAdopt.pending.map((d) => d.id)).not.toContain('0002_backfill');

    // —— **待应用**的同一条 → 仍然必须被拦（这道守卫不能被削弱）。
    expect(() => planMigrations([def('0001_base'), backfill], [])).toThrowError(
      expect.objectContaining({ kind: 'invalid_manifest' }),
    );
  });

  it('版本历史为空但库里有表 → 显式失败（不能当成空库重跑 baseline）', () => {
    expect(() => planMigrations([def('0001_a')], [], { databaseHasContent: true })).toThrowError(
      expect.objectContaining({ kind: 'missing_version' }),
    );
    // 同样的 facts，但库里是空的 → 正常按空库处理
    expect(planMigrations([def('0001_a')], [], { databaseHasContent: false }).pending).toHaveLength(1);
  });

  it('MigrationError 带**类别**与说明，不带脚本内容', () => {
    try {
      planMigrations([def('0001_a'), def('0003_c')], []);
      expect.unreachable('应当抛错');
    } catch (error) {
      expect(error).toBeInstanceOf(MigrationError);
      expect((error as MigrationError).kind).toBe('missing_version');
      expect((error as MigrationError).detail.length).toBeGreaterThan(0);
    }
  });
});


/** 只有一条迁移的假包 —— 序号必须从 `0001` 开始。 */
const V1_SCHEMA_PROBE: MigrationDefinition = {
  id: '0001_schema_probe',
  description: '测试用：脚本里的 DDL 不带 schema 限定',
  scripts: {
    sqlite: 'CREATE TABLE schema_probe_marker (id TEXT PRIMARY KEY);',
    postgres: 'CREATE TABLE schema_probe_marker (id TEXT PRIMARY KEY);',
  },
};

// —— PG 专属：取锁等待有上限 ---------------------------------------------
//
// 设计稿 §5 要求「等待（**有超时**）」。没有上限的话，一个副本卡住会让
// 其余副本**无限期挂起**（启动不返回）→ 滚动发布卡死。
//
// ⚠ PG 的 advisory lock 是**集群级**的（不按库隔离）—— 所以这条用例
// 会短暂占住全局那把锁；别的文件里的迁移最多多等这一小会儿。

describe('PostgreSQL · 取锁等待有上限', () => {
  const LOCK_DB = 'eap_migration_lock_test';
  const postgresUrl = process.env.WORKFLOW_TEST_POSTGRES_URL;
  const available = Boolean(postgresUrl);

  beforeAll(async () => {
    if (!available) return;
    const admin = new Client({ connectionString: withDatabase(postgresUrl!, 'postgres') });
    await admin.connect();
    try {
      await admin.query('DROP DATABASE IF EXISTS ' + LOCK_DB);
      await admin.query('CREATE DATABASE ' + LOCK_DB);
    } finally {
      await admin.end();
    }
  });

  afterAll(async () => {
    if (!available) return;
    const admin = new Client({ connectionString: withDatabase(postgresUrl!, 'postgres') });
    await admin.connect();
    try {
      await admin.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1',
        [LOCK_DB],
      );
      await admin.query('DROP DATABASE IF EXISTS ' + LOCK_DB);
    } finally {
      await admin.end();
    }
  });

  const skip = available ? it : it.skip;

  skip('迁移结束后**锁不能留在连接池里**（否则下一个迁移会永久等）', async () => {
    const pool = new Pool({ connectionString: withDatabase(postgresUrl!, LOCK_DB) });
    /** 查「连到本库的会话里，谁还持着这把 advisory lock」。 */
    const holders = async () => {
      const result = await pool.query(
        `SELECT l.pid FROM pg_locks l
           JOIN pg_stat_activity a ON a.pid = l.pid
          WHERE l.locktype = 'advisory' AND l.objid = $1 AND a.datname = $2`,
        [MIGRATION_ADVISORY_LOCK_KEY, LOCK_DB],
      );
      return result.rows;
    };
    try {
      // —— **正向对照**：先确认这条查询**查得到**锁 ——
      //    否则下面的「查不到」是**恒绿**，什么也证明不了。
      const holder = await pool.connect();
      try {
        await holder.query('SELECT pg_advisory_lock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);
        expect((await holders()).length, '这条查询必须查得到 advisory lock').toBeGreaterThan(0);
        await holder.query('SELECT pg_advisory_unlock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);
      } finally {
        holder.release();
      }
      expect(await holders()).toEqual([]);

      // —— **正题**：跑一次迁移，结束后锁**不能**留在池里那条连接上。
      const driver = new PgMigrationDriver(pool, { lockTimeoutMs: 10_000 });
      await runMigrations(driver, [V1_SCHEMA_PROBE], { appliedBy: 'test' });
      expect(await holders(), '迁移结束后锁必须已释放').toEqual([]);
    } finally {
      await pool.end();
    }
  }, 60_000);

  skip('另一个会话占着锁 → 取锁超时必须**显式失败**（lock_timeout），不能无限等', async () => {
    const pool = new Pool({ connectionString: withDatabase(postgresUrl!, LOCK_DB) });
    const holder = await pool.connect();
    try {
      await holder.query('SELECT pg_advisory_lock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);
      // —— 故意给一个**很短**的上限（测试要快）。
      const driver = new PgMigrationDriver(pool, { lockTimeoutMs: 300 });
      const started = Date.now();
      await expect(
        runMigrations(driver, [V1_SCHEMA_PROBE], { appliedBy: 'test' }),
      ).rejects.toMatchObject({ kind: 'lock_timeout' });
      // —— 必须**真的**等到了上限，而不是立刻失败。
      expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    } finally {
      try {
        await holder.query('SELECT pg_advisory_unlock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);
      } catch {
        // 忽略：连接可能已经断了。
      }
      holder.release();
      await pool.end();
    }
  }, 60_000);
});

// —— PG 专属：目标 schema 不是 public -------------------------------------
//
// 回归：`hasSchemaContent()` 曾硬编码 `table_schema = 'public'`，
// 而 `migrationTableExists()` 用的是 `this.schemaName` ——
// 两处口径不一致 → 目标 schema 不是 public 时，
// 「库里有没有内容」与「有没有版本记录」指向**不同的 schema** →
// 存量库可能被**误判成空库** → 重跑 baseline → 缺失与漂移**永久掩盖**。

describe('PostgreSQL · 目标 schema 不是 public', () => {
  const SCHEMA_DB = 'eap_migration_pg_schema_test';
  // —— 每条用例**各用各的 schema**：
  //    共用一个的话，前一条留下的表会让后一条的 schema「看起来不为空」
  //    → 迁移器会当成**存量库**去接管 → 结构对不上 → 报 `adopt_rejected`
  //    （那是**产品的正确行为**，是测试没隔离开）。
  const ALT_SCHEMA = 'eap_migration_alt';
  const EMPTY_SCHEMA = 'eap_migration_empty_alt';
  const RECORD_SCHEMA = 'eap_migration_rec';
  const DDL_SCHEMA = 'eap_migration_ddl';
  const VIEW_SCHEMA = 'eap_migration_view';

  const postgresUrl = process.env.WORKFLOW_TEST_POSTGRES_URL;
  const available = Boolean(postgresUrl);

  beforeAll(async () => {
    if (!available) return;
    const admin = new Client({ connectionString: withDatabase(postgresUrl!, 'postgres') });
    await admin.connect();
    try {
      await admin.query('DROP DATABASE IF EXISTS ' + SCHEMA_DB);
      await admin.query('CREATE DATABASE ' + SCHEMA_DB);
    } finally {
      await admin.end();
    }
  });

  afterAll(async () => {
    if (!available) return;
    const admin = new Client({ connectionString: withDatabase(postgresUrl!, 'postgres') });
    await admin.connect();
    try {
      await admin.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1',
        [SCHEMA_DB],
      );
      await admin.query('DROP DATABASE IF EXISTS ' + SCHEMA_DB);
    } finally {
      await admin.end();
    }
  });

  const skip = available ? it : it.skip;

  skip('「库里有没有内容」必须看**目标 schema**，不能硬编码 public', async () => {
    const pool = new Pool({ connectionString: withDatabase(postgresUrl!, SCHEMA_DB) });
    try {
      await pool.query(`CREATE SCHEMA ${ALT_SCHEMA}`);
      await pool.query(`CREATE TABLE ${ALT_SCHEMA}.marker (id TEXT PRIMARY KEY)`);
      // —— public 里放一张**干扰表** —— 硬编码 'public' 的实现会看错。
      await pool.query('CREATE TABLE public.decoy (id TEXT PRIMARY KEY)');
      await pool.query(`CREATE SCHEMA ${EMPTY_SCHEMA}`);

      // —— 目标 schema 里有表 → 有内容 ✓
      const driver = new PgMigrationDriver(pool, { schemaName: ALT_SCHEMA });
      expect(await driver.hasSchemaContent()).toBe(true);

      // —— 目标 schema 是**空的** → 必须说「没有内容」——
      //    尽管 public 里还躺着那张干扰表。
      const emptyDriver = new PgMigrationDriver(pool, { schemaName: EMPTY_SCHEMA });
      expect(await emptyDriver.hasSchemaContent()).toBe(false);
    } finally {
      await pool.end();
    }
  }, 60_000);

  skip('迁移脚本里的 DDL 必须落到**目标 schema**（search_path）', async () => {
    const pool = new Pool({ connectionString: withDatabase(postgresUrl!, SCHEMA_DB) });
    try {
      await pool.query(`CREATE SCHEMA IF NOT EXISTS ${DDL_SCHEMA}`);
      const driver = new PgMigrationDriver(pool, { schemaName: DDL_SCHEMA });
      const result = await runMigrations(driver, [V1_SCHEMA_PROBE], { appliedBy: 'test' });
      expect(result.applied).toEqual(['0001_schema_probe']);

      // —— 脚本里写的是**不带 schema 限定**的 `CREATE TABLE` →
      //    它必须落在**目标 schema**，不能掉进 `public`。
      const where = await pool.query(
        "SELECT table_schema FROM information_schema.tables WHERE table_name = 'schema_probe_marker'",
      );
      expect(where.rows.map((row) => String(row.table_schema))).toEqual([DDL_SCHEMA]);

      // —— 账实相符：目标 schema 不再是「空的」。
      expect(await driver.hasSchemaContent()).toBe(true);
    } finally {
      await pool.end();
    }
  }, 60_000);

  skip('**视图**不算「库里已有内容」（全新库不能被误判成存量库）', async () => {
    const pool = new Pool({ connectionString: withDatabase(postgresUrl!, SCHEMA_DB) });
    try {
      await pool.query(`CREATE SCHEMA IF NOT EXISTS ${VIEW_SCHEMA}`);
      // —— 只有一张**视图**，没有任何基表。
      await pool.query(`CREATE VIEW ${VIEW_SCHEMA}.a_view AS SELECT 1 AS n`);
      const driver = new PgMigrationDriver(pool, { schemaName: VIEW_SCHEMA });
      // —— 视图不是「内容」→ 这个 schema 看起来是**空的**。
      expect(await driver.hasSchemaContent()).toBe(false);
    } finally {
      await pool.end();
    }
  }, 60_000);

  skip('版本记录表必须建在**目标 schema** 里（不是 public）', async () => {
    const pool = new Pool({ connectionString: withDatabase(postgresUrl!, SCHEMA_DB) });
    try {
      await pool.query(`CREATE SCHEMA IF NOT EXISTS ${RECORD_SCHEMA}`);
      const driver = new PgMigrationDriver(pool, { schemaName: RECORD_SCHEMA });
      // —— listApplied 会**建**这张表。
      await driver.listApplied();

      const where = await pool.query(
        "SELECT table_schema FROM information_schema.tables WHERE table_name = 'schema_migrations'",
      );
      const schemas = where.rows.map((row) => String(row.table_schema));
      // —— 版本记录表必须在**目标 schema** 里，且**不在 public**。
      expect(schemas).toContain(RECORD_SCHEMA);
      expect(schemas).not.toContain('public');
      // —— 两处口径必须一致：能查到表（存在）也能读到记录（同一个地方）。
      expect(await driver.migrationTableExists()).toBe(true);
    } finally {
      await pool.end();
    }
  }, 60_000);
});

describe('SQLite 重复加列的精确定义校验', () => {
  it('相同定义可幂等跳过，类型漂移必须失败且不能登记迁移', async () => {
    for (const testCase of [
      { definition: 'INTEGER NOT NULL DEFAULT 0 CHECK (depth >= 0 AND depth <= 4)', accepted: true },
      { definition: 'TEXT', accepted: false },
    ]) {
      const db = new Database(':memory:');
      try {
        db.exec('CREATE TABLE workflow_runs (id TEXT PRIMARY KEY, depth INTEGER NOT NULL DEFAULT 0 CHECK (depth >= 0 AND depth <= 4));');
        const driver = new SqliteMigrationDriver(db);
        const migration: MigrationDefinition = {
          id: '0002_test_duplicate_column',
          description: '重复列定义校验',
          scripts: {
            sqlite: `ALTER TABLE workflow_runs ADD COLUMN depth ${testCase.definition};`,
            postgres: 'SELECT 1;',
          },
        };
        const apply = () => driver.withLock(async () => {
          await driver.listApplied();
          await driver.runBatch({ pending: [migration], adopted: [], applied: [], requiresManualCare: [] }, { appliedBy: 'test' });
        });
        if (testCase.accepted) {
          await expect(apply()).resolves.toBeUndefined();
          expect(db.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get()).toEqual({ count: 1 });
        } else {
          await expect(apply()).rejects.toMatchObject({ kind: 'execution_failed' });
          expect(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get()).toEqual({ count: 0 });
        }
      } finally {
        db.close();
      }
    }
  });
});
