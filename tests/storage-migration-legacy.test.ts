/**
 * **旧库升级演练**（Batch 1 / B6 · 设计稿 §10 的「旧库升级演练」）。
 *
 * ## 要补的是什么
 *
 * 前几批把 adopt 的**机制**做出来了（只读 schema diff → 完全符合才登记 → 不符合就出报告），
 * 也把它在**手工造的漂移库**上验过（缺列 / 多列 / 类型漂移 / 缺索引 / 默认值 / 主键 / UNIQUE）。
 *
 * 但有一个环节**从来没验过**：
 *
 * > **一个「真正的存量库」到底能不能被接管？**
 *
 * 手工造的漂移库证明的是「diff 抓得住漂移」，
 * 证明**不了**「不漂移的真库会被放行」——
 * 而后者才是接管的**前提**：
 * 如果连 `init()` 自己造出来的库都会被判成「不一致」，
 * 那么每个存量库都会拿到一份**误拒**报告，接管功能等于不存在。
 *
 * ## 为什么这个演练可以本地做（而不是等外部条件）
 *
 * 存量库的**结构**就是现有 `init()` 跑完之后的结构：
 *
 * - `SQLITE_METADATA_SCHEMA` / `PG_METADATA_SCHEMA`（建表 + 索引）；
 * - 加上 14 处（SQLite）/ 13 处（PG）的 `ALTER TABLE ... ADD COLUMN` 补列
 *   —— 那是给**更老的库**用的修复。
 *
 * V1 baseline 正是由前两个常量生成的（`scripts/gen-migration-baseline.mjs`），
 * 所以「存量库的结构」是**可复现**的 → 不需要脱敏副本也能演练。
 *
 * ⚠ **本文件覆盖不到的部分**（如实记录）：
 *
 * - **真实生产库**可能有本仓 DDL **从未产生过**的漂移
 *   （历史版本的手改、别的系统写的表、极端数据形态）→ 那要**脱敏旧库副本**，
 *   仍是外部条件；
 * - **数据层面**的迁移（旧数据怎么变成新结构）→ 本文件只演练**结构接管**，
 *   数据回填属 C7 接线；
 * - **真实备份 + 恢复**演练 → 仍需外部条件。
 *
 * ## 判据自检：**正反成对**
 *
 * - **正**：真库 → 零差异 → **能**接管；
 * - **反**：老库（少一列）→ 补列修复后 → 仍**能**接管；
 *   而**没**补列的老库 → **必须**被拒（出报告，不自动改）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, Pool } from 'pg';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SqliteMetadataStore } from '../packages/platform-core/src/store/metadata.js';
import { PgMetadataStore } from '../packages/platform-core/src/store/pg.js';
import { SqliteMigrationDriver } from '../packages/platform-core/src/store/migrations/sqlite-driver.js';
import { PgMigrationDriver } from '../packages/platform-core/src/store/migrations/pg-driver.js';
import { runMigrations } from '../packages/platform-core/src/store/migrations/migrate.js';
import { DEFINITION as BASELINE_MIGRATION } from '../packages/platform-core/src/store/migrations/0001_baseline/index.js';
import { MIGRATIONS } from '../packages/platform-core/src/store/migrations/index.js';
import {
  buildExpectedPostgresSchema,
  buildExpectedSqliteSchema,
} from '../packages/platform-core/src/store/migrations/schema/expected.js';
import { diffSchemas, formatDiffReport, isEmptyDiff } from '../packages/platform-core/src/store/migrations/schema/diff.js';
import { introspectPostgresSchema } from '../packages/platform-core/src/store/migrations/schema/pg-introspect.js';
import { introspectSqliteSchema } from '../packages/platform-core/src/store/migrations/schema/sqlite-introspect.js';
import type { MigrationError } from '../packages/platform-core/src/store/migrations/types.js';

/** 结构演练用**独立数据库**（vitest 并行跑文件，共用会互相 DROP DATABASE）。 */
const LEGACY_SHARD = process.env.EAP_LEGACY_SHARD ?? '';
const LEGACY_DB = `eap_migration_legacy_test${LEGACY_SHARD ? `_${LEGACY_SHARD}` : ''}`;
const LEGACY_SHARD_CASES: Record<string, number[]> = { a: [1, 2, 3], b: [4, 5] };

function withDatabase(url: string, db: string): string {
  return url.replace(/\/[^/]*$/, `/${db}`);
}

const POSTGRES_URL = process.env.WORKFLOW_TEST_POSTGRES_URL;
const postgresAvailable = Boolean(POSTGRES_URL);

/** 一条种子数据 —— 用来证明接管**不丢数据**。 */
const SEED_TENANT = {
  id: 'legacy-tenant-1',
  name: '老租户',
  models: '[]',
  tools: '[]',
  knowledge_bases: '[]',
};

describe('旧库升级演练 · SQLite（真实 init() 造的库）', () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'eap-legacy-'));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** 用**现有的 init() 路径**造一个库（这才是「存量库」的真实形状）。 */
  async function buildLegacyDb(file: string): Promise<void> {
    const store = new SqliteMetadataStore(file);
    await store.init();
    await store.close();
  }

  it('现有 init() 造出来的库，结构与当前迁移清单 **零差异**', async () => {
    const file = join(dir, 'legacy.db');
    await buildLegacyDb(file);

    const db = new Database(file);
    try {
      const diff = diffSchemas(
        buildExpectedSqliteSchema(MIGRATIONS),
        introspectSqliteSchema(db),
      );
      expect(
        isEmptyDiff(diff),
        '当前迁移清单与真实 init() 造出来的库必须完全一致，否则每个存量库都会被误拒：\n' +
          formatDiffReport(diff),
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it('这样的库**能**被接管：只登记不执行脚本，数据不丢', async () => {
    const file = join(dir, 'adopt.db');
    await buildLegacyDb(file);

    const db = new Database(file);
    try {
      // —— 先放一条数据（存量库不是空壳）。
      db.prepare(
        'INSERT INTO tenants (id,name,models,tools,knowledge_bases) VALUES (?,?,?,?,?)',
      ).run(
        SEED_TENANT.id,
        SEED_TENANT.name,
        SEED_TENANT.models,
        SEED_TENANT.tools,
        SEED_TENANT.knowledge_bases,
      );

      const before = introspectSqliteSchema(db);
      const result = await runMigrations(new SqliteMigrationDriver(db), MIGRATIONS, {
        appliedBy: 'legacy-drill',
      });

      // —— **接管**而不是**执行**：脚本没跑。
      expect(result.adopted).toEqual(['0001_baseline', '0002_library_space', '0003_library_trash', '0004_workflow_v2_operations', '0005_workflow_tree_budget', '0006_workflow_budget_settled', '0007_skills', '0008_skill_triggers', '0009_knowledge_pdf', '0010_skill_app_and_trigger_stats', '0011_workflow_run_app_id', '0012_knowledge_contextual_status', '0013_library_acl_and_versions', '0014_library_item_acl', '0015_runtime_settings', '0016_knowledge_doc_versions', '0017_list_query_indexes', '0018_library_active_indexes']);
      expect(result.applied).toEqual(['0001_baseline', '0002_library_space', '0003_library_trash', '0004_workflow_v2_operations', '0005_workflow_tree_budget', '0006_workflow_budget_settled', '0007_skills', '0008_skill_triggers', '0009_knowledge_pdf', '0010_skill_app_and_trigger_stats', '0011_workflow_run_app_id', '0012_knowledge_contextual_status', '0013_library_acl_and_versions', '0014_library_item_acl', '0015_runtime_settings', '0016_knowledge_doc_versions', '0017_list_query_indexes', '0018_library_active_indexes']);

      // —— 脚本没跑 ⇒ **结构一点没变**（只多了一张版本记录表）。
      const after = introspectSqliteSchema(db);
      expect(Object.keys(after.tables)).toEqual(Object.keys(before.tables));
      for (const [name, table] of Object.entries(before.tables)) {
        expect(after.tables[name]?.columns, `表 ${name} 的列不应被改动`).toEqual(table.columns);
      }

      // —— 数据不丢。
      const row = db.prepare('SELECT name FROM tenants WHERE id = ?').get(SEED_TENANT.id) as
        | { name: string }
        | undefined;
      expect(row?.name).toBe(SEED_TENANT.name);
    } finally {
      db.close();
    }
  });

  it('接管之后再跑一次是**幂等**的（不报错、不重复登记）', async () => {
    const file = join(dir, 'idempotent.db');
    await buildLegacyDb(file);

    const db = new Database(file);
    try {
      const driver = new SqliteMigrationDriver(db);
      await runMigrations(driver, MIGRATIONS, { appliedBy: 'legacy-drill' });
      const second = await runMigrations(driver, MIGRATIONS, { appliedBy: 'legacy-drill' });

      expect(second.adopted).toEqual([]);
      expect(second.alreadyApplied).toEqual(['0001_baseline', '0002_library_space', '0003_library_trash', '0004_workflow_v2_operations', '0005_workflow_tree_budget', '0006_workflow_budget_settled', '0007_skills', '0008_skill_triggers', '0009_knowledge_pdf', '0010_skill_app_and_trigger_stats', '0011_workflow_run_app_id', '0012_knowledge_contextual_status', '0013_library_acl_and_versions', '0014_library_item_acl', '0015_runtime_settings', '0016_knowledge_doc_versions', '0017_list_query_indexes', '0018_library_active_indexes']);

      const rows = db.prepare('SELECT count(*) AS total FROM schema_migrations').get() as {
        total: number;
      };
      expect(Number(rows.total)).toBe(18);
    } finally {
      db.close();
    }
  });

  it('**老库**（少一列）经 init() 补列修复后，仍**能**被接管', async () => {
    const file = join(dir, 'old.db');
    await buildLegacyDb(file);

    // —— 造一个「更老的库」：把一列删掉，模拟历史版本没有这列。
    {
      const db = new Database(file);
      try {
        db.exec('ALTER TABLE workflow_runs DROP COLUMN missing_refs');
      } finally {
        db.close();
      }
    }

    // —— 老库启动时会被 init() 的补列逻辑修好（这正是 `addColumnIfMissing` 的用途）。
    await buildLegacyDb(file);

    const db = new Database(file);
    try {
      const diff = diffSchemas(
        buildExpectedSqliteSchema(MIGRATIONS),
        introspectSqliteSchema(db),
      );
      expect(
        isEmptyDiff(diff),
        '补列修好的老库必须与基线一致：\n' + formatDiffReport(diff),
      ).toBe(true);

      const result = await runMigrations(new SqliteMigrationDriver(db), MIGRATIONS, {
        appliedBy: 'legacy-drill',
      });
      expect(result.adopted).toEqual(['0001_baseline', '0002_library_space', '0003_library_trash', '0004_workflow_v2_operations', '0005_workflow_tree_budget', '0006_workflow_budget_settled', '0007_skills', '0008_skill_triggers', '0009_knowledge_pdf', '0010_skill_app_and_trigger_stats', '0011_workflow_run_app_id', '0012_knowledge_contextual_status', '0013_library_acl_and_versions', '0014_library_item_acl', '0015_runtime_settings', '0016_knowledge_doc_versions', '0017_list_query_indexes', '0018_library_active_indexes']);
    } finally {
      db.close();
    }
  });

  it('**反向对照**：V1 快照一旦与真实 DDL 漂移，diff **必须**报出来', async () => {
    const file = join(dir, 'drift.db');
    await buildLegacyDb(file);

    // —— 模拟「V1 冻结快照与今天的 DDL 已经对不上」：
    //    把基线里的一列去掉，再拿它当期望结构去比。
    const tampered = {
      ...BASELINE_MIGRATION,
      scripts: {
        ...BASELINE_MIGRATION.scripts,
        sqlite: BASELINE_MIGRATION.scripts.sqlite.replace('  missing_refs TEXT,\n', ''),
      },
    };
    expect(tampered.scripts.sqlite).not.toBe(BASELINE_MIGRATION.scripts.sqlite);

    const db = new Database(file);
    try {
      const diff = diffSchemas(
        buildExpectedSqliteSchema([tampered]),
        introspectSqliteSchema(db),
      );
      // —— 差的那一列必须**被指名**，不能只说「有差异」。
      //    方向：期望结构（被篡改的 V1）里**没有**这一列，实际结构里有 → 「多列」。
      expect(diff.columnsExtra).toEqual(
        expect.arrayContaining([{ table: 'workflow_runs', column: 'missing_refs' }]),
      );
    } finally {
      db.close();
    }
  });

  it('**反向对照**：没补列的老库**必须**被拒 —— 出报告，不自动改', async () => {
    const file = join(dir, 'not-repaired.db');
    await buildLegacyDb(file);

    const db = new Database(file);
    try {
      // —— 删列之后**不**跑 init() 的补列 → 库里真的缺一列。
      db.exec('ALTER TABLE workflow_runs DROP COLUMN missing_refs');

      let caught: unknown;
      try {
        await runMigrations(new SqliteMigrationDriver(db), MIGRATIONS, {
          appliedBy: 'legacy-drill',
        });
      } catch (error) {
        caught = error;
      }
      expect(caught, '缺列的库必须被拒，不能被接管').toBeDefined();
      const failure = caught as MigrationError;
      expect(failure.kind).toBe('adopt_rejected');
      // —— 报告要**指名**缺的是哪一列。
      expect(failure.detail).toContain('missing_refs');
      expect(failure.detail).toContain('workflow_runs');
    } finally {
      db.close();
    }
  });
});

describe('旧库升级演练 · PostgreSQL（真实 init() 造的库）', () => {
  beforeAll(async () => {
    if (!postgresAvailable) return;
    const admin = new Client({ connectionString: withDatabase(POSTGRES_URL!, 'postgres') });
    await admin.connect();
    try {
      await admin.query('DROP DATABASE IF EXISTS ' + LEGACY_DB);
      await admin.query('CREATE DATABASE ' + LEGACY_DB);
    } finally {
      await admin.end();
    }
    // 真实 PG 建库 + 并发跑全量时会抢连接：hook 显式放宽（默认 20s 偶发不够）。
  }, 60_000);

  afterAll(async () => {
    if (!postgresAvailable) return;
    const admin = new Client({ connectionString: withDatabase(POSTGRES_URL!, 'postgres') });
    await admin.connect();
    try {
      await admin.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1',
        [LEGACY_DB],
      );
      await admin.query('DROP DATABASE IF EXISTS ' + LEGACY_DB);
    } finally {
      await admin.end();
    }
  }, 60_000);

  /**
   * 每条用例之间**重置**这个库。
   *
   * 必须重置：上一条用例的「接管」会留下 `schema_migrations` 表，
   * 下一条用例再跑就不是「存量库」了（`schema_migrations` 在 → 走「记录被抹掉」那条路）。
   */
  beforeEach(async () => {
    if (!postgresAvailable) return;
    const pool = new Pool({ connectionString: withDatabase(POSTGRES_URL!, LEGACY_DB) });
    try {
      await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
      await pool.query('CREATE SCHEMA public');
    } finally {
      await pool.end();
    }
  }, 60_000);

  let pgCaseNo = 0;
  const skip = (name: string, fn: () => Promise<void>, timeout?: number): void => {
    pgCaseNo += 1;
    const enabled = postgresAvailable
      && (!LEGACY_SHARD || (LEGACY_SHARD_CASES[LEGACY_SHARD] ?? []).includes(pgCaseNo));
    const testFn = enabled ? it : it.skip;
    testFn(name, fn, timeout);
  };

  skip('现有 init() 造出来的库，结构与当前迁移清单 **零差异**', async () => {
    const url = withDatabase(POSTGRES_URL!, LEGACY_DB);
    const store = new PgMetadataStore(url);
    try {
      await store.init();
    } finally {
      await store.close();
    }

    const pool = new Pool({ connectionString: url });
    try {
      const diff = diffSchemas(
        await buildExpectedPostgresSchema(MIGRATIONS, url),
        await introspectPostgresSchema(pool, 'public'),
      );
      expect(
        isEmptyDiff(diff),
        '当前迁移清单与真实 init() 造出来的库必须完全一致，否则每个存量库都会被误拒：\n' +
          formatDiffReport(diff),
      ).toBe(true);
    } finally {
      await pool.end();
    }
  }, 300_000);

  skip('这样的库**能**被接管：只登记不执行脚本，数据不丢', async () => {
    const url = withDatabase(POSTGRES_URL!, LEGACY_DB);
    const store = new PgMetadataStore(url);
    try {
      await store.init();
    } finally {
      await store.close();
    }

    const pool = new Pool({ connectionString: url });
    try {
      await pool.query(
        'INSERT INTO tenants (id,name,models,tools,knowledge_bases) VALUES ($1,$2,$3,$4,$5)',
        [
          SEED_TENANT.id,
          SEED_TENANT.name,
          SEED_TENANT.models,
          SEED_TENANT.tools,
          SEED_TENANT.knowledge_bases,
        ],
      );

      const before = await introspectPostgresSchema(pool, 'public');
      const result = await runMigrations(new PgMigrationDriver(pool), MIGRATIONS, {
        appliedBy: 'legacy-drill',
      });

      expect(result.adopted).toEqual(['0001_baseline', '0002_library_space', '0003_library_trash', '0004_workflow_v2_operations', '0005_workflow_tree_budget', '0006_workflow_budget_settled', '0007_skills', '0008_skill_triggers', '0009_knowledge_pdf', '0010_skill_app_and_trigger_stats', '0011_workflow_run_app_id', '0012_knowledge_contextual_status', '0013_library_acl_and_versions', '0014_library_item_acl', '0015_runtime_settings', '0016_knowledge_doc_versions', '0017_list_query_indexes', '0018_library_active_indexes']);
      expect(result.applied).toEqual(['0001_baseline', '0002_library_space', '0003_library_trash', '0004_workflow_v2_operations', '0005_workflow_tree_budget', '0006_workflow_budget_settled', '0007_skills', '0008_skill_triggers', '0009_knowledge_pdf', '0010_skill_app_and_trigger_stats', '0011_workflow_run_app_id', '0012_knowledge_contextual_status', '0013_library_acl_and_versions', '0014_library_item_acl', '0015_runtime_settings', '0016_knowledge_doc_versions', '0017_list_query_indexes', '0018_library_active_indexes']);

      const after = await introspectPostgresSchema(pool, 'public');
      expect(Object.keys(after.tables)).toEqual(Object.keys(before.tables));
      for (const [name, table] of Object.entries(before.tables)) {
        expect(after.tables[name]?.columns, `表 ${name} 的列不应被改动`).toEqual(table.columns);
      }

      const row = await pool.query('SELECT name FROM tenants WHERE id = $1', [SEED_TENANT.id]);
      expect(row.rows[0]?.name).toBe(SEED_TENANT.name);
    } finally {
      await pool.end();
    }
  }, 300_000);

  skip('接管之后再跑一次是**幂等**的（不报错、不重复登记）', async () => {
    const url = withDatabase(POSTGRES_URL!, LEGACY_DB);
    const store = new PgMetadataStore(url);
    try {
      await store.init();
    } finally {
      await store.close();
    }

    const pool = new Pool({ connectionString: url });
    try {
      const driver = new PgMigrationDriver(pool);
      await runMigrations(driver, MIGRATIONS, { appliedBy: 'legacy-drill' });
      const second = await runMigrations(driver, MIGRATIONS, { appliedBy: 'legacy-drill' });

      expect(second.adopted).toEqual([]);
      expect(second.alreadyApplied).toEqual(['0001_baseline', '0002_library_space', '0003_library_trash', '0004_workflow_v2_operations', '0005_workflow_tree_budget', '0006_workflow_budget_settled', '0007_skills', '0008_skill_triggers', '0009_knowledge_pdf', '0010_skill_app_and_trigger_stats', '0011_workflow_run_app_id', '0012_knowledge_contextual_status', '0013_library_acl_and_versions', '0014_library_item_acl', '0015_runtime_settings', '0016_knowledge_doc_versions', '0017_list_query_indexes', '0018_library_active_indexes']);

      const rows = await pool.query('SELECT count(*)::int AS total FROM schema_migrations');
      expect(Number(rows.rows[0]?.total)).toBe(18);
    } finally {
      await pool.end();
    }
  }, 300_000);

  skip('**老库**（少一列）经 init() 补列修复后，仍**能**被接管', async () => {
    const url = withDatabase(POSTGRES_URL!, LEGACY_DB);
    const store = new PgMetadataStore(url);
    try {
      await store.init();
    } finally {
      await store.close();
    }

    // —— 造一个「更老的库」：把一列删掉，模拟历史版本没有这列。
    {
      const pool = new Pool({ connectionString: url });
      try {
        await pool.query('ALTER TABLE workflow_runs DROP COLUMN missing_refs');
      } finally {
        await pool.end();
      }
    }

    // —— 老库启动时会被 init() 的补列逻辑修好。
    const repair = new PgMetadataStore(url);
    try {
      await repair.init();
    } finally {
      await repair.close();
    }

    const pool = new Pool({ connectionString: url });
    try {
      const diff = diffSchemas(
        await buildExpectedPostgresSchema(MIGRATIONS, url),
        await introspectPostgresSchema(pool, 'public'),
      );
      expect(
        isEmptyDiff(diff),
        '补列修好的老库必须与基线一致：\n' + formatDiffReport(diff),
      ).toBe(true);

      const result = await runMigrations(new PgMigrationDriver(pool), MIGRATIONS, {
        appliedBy: 'legacy-drill',
      });
      expect(result.adopted).toEqual(['0001_baseline', '0002_library_space', '0003_library_trash', '0004_workflow_v2_operations', '0005_workflow_tree_budget', '0006_workflow_budget_settled', '0007_skills', '0008_skill_triggers', '0009_knowledge_pdf', '0010_skill_app_and_trigger_stats', '0011_workflow_run_app_id', '0012_knowledge_contextual_status', '0013_library_acl_and_versions', '0014_library_item_acl', '0015_runtime_settings', '0016_knowledge_doc_versions', '0017_list_query_indexes', '0018_library_active_indexes']);
    } finally {
      await pool.end();
    }
  }, 300_000);

  skip('**反向对照**：缺列的老库**必须**被拒 —— 出报告，不自动改', async () => {
    const url = withDatabase(POSTGRES_URL!, LEGACY_DB);
    const store = new PgMetadataStore(url);
    try {
      await store.init();
    } finally {
      await store.close();
    }

    const pool = new Pool({ connectionString: url });
    try {
      await pool.query('ALTER TABLE workflow_runs DROP COLUMN missing_refs');

      let caught: unknown;
      try {
        await runMigrations(new PgMigrationDriver(pool), MIGRATIONS, {
          appliedBy: 'legacy-drill',
        });
      } catch (error) {
        caught = error;
      }
      expect(caught, '缺列的库必须被拒，不能被接管').toBeDefined();
      const failure = caught as MigrationError;
      expect(failure.kind).toBe('adopt_rejected');
      expect(failure.detail).toContain('missing_refs');
      expect(failure.detail).toContain('workflow_runs');
    } finally {
      await pool.end();
    }
  }, 300_000);
});
