/**
 * **存量库接管的结构 diff**（Batch 1 / B6 设计稿 §4.2 / §4.3 · §9 场景 3 / 4）。
 *
 * ## 要证明什么
 *
 * > 「只读 schema diff → 生成差异报告 → **不自动改**」
 * > —— 设计稿 §4.2 的三步 adopt 流程，第 1 步与第 3 步。
 *
 * 场景 3（历史缺列库）与场景 4（结构漂移库）是**本设计的核心**：
 * 它们对应「存量库接管」，也是「不得直接把现有 DDL 改名为 V1」的根本原因 ——
 * 改名会让场景 3 变成「什么都不做」（因为 DDL 都是 `IF NOT EXISTS`），
 * 存量库的缺失与漂移会被**永久掩盖**。
 *
 * ## 判据自检：**正反成对**
 *
 * - **纯 diff 引擎**：每一类差异都单独构造一条（缺表 / 多表 / 缺列 / 多列 /
 *   类型不一致 / 可空性不一致 / 缺索引 / 多索引 / 索引定义不一致），
 *   逐条断言**报告指出的正是那一处** —— 只断言「有差异」会漏掉「指错了」。
 * - **真实库**：刚迁移完的库必须**零差异**（这是 diff 的正确性前提：
 *   期望结构与实际结构不能有系统性偏差，否则每个存量库都会被误判）；
 *   制造了缺失 / 漂移的库必须**精确**报出那一处。
 *
 * ## 只读保证
 *
 * diff 跑完之后，**库的结构必须一点没变** —— 这是「不自动改」的字面含义。
 * 断言方式：diff 前后的快照**完全相等**。
 */
import { Client, Pool } from 'pg';
import Database from 'better-sqlite3';
import type { Database as SqliteDatabase } from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildExpectedPostgresSchema,
  buildExpectedSqliteSchema,
} from '../packages/platform-core/src/store/migrations/schema/expected.js';
import { diffSchemas, formatDiffReport, isEmptyDiff, summarizeDiff } from '../packages/platform-core/src/store/migrations/schema/diff.js';
import { introspectPostgresSchema } from '../packages/platform-core/src/store/migrations/schema/pg-introspect.js';
import { introspectSqliteSchema } from '../packages/platform-core/src/store/migrations/schema/sqlite-introspect.js';
import type { SchemaSnapshot } from '../packages/platform-core/src/store/migrations/schema/types.js';
import { PgMigrationDriver } from '../packages/platform-core/src/store/migrations/pg-driver.js';
import { SqliteMigrationDriver } from '../packages/platform-core/src/store/migrations/sqlite-driver.js';
import { runMigrations } from '../packages/platform-core/src/store/migrations/migrate.js';
import { DEFINITION as BASELINE_MIGRATION } from '../packages/platform-core/src/store/migrations/0001_baseline/index.js';
import type { MigrationError } from '../packages/platform-core/src/store/migrations/types.js';

/** 结构 diff 用**独立数据库**（vitest 并行跑文件，共用会互相 DROP SCHEMA）。 */
const SCHEMA_DB = 'eap_migration_schema_test';

function withDatabase(url: string, db: string): string {
  return url.replace(/\/[^/]*$/, `/${db}`);
}

const POSTGRES_URL = process.env.WORKFLOW_TEST_POSTGRES_URL;
const postgresAvailable = Boolean(POSTGRES_URL);

/** 造一份最小快照（给纯 diff 引擎的用例用）。 */
function snapshot(tables: SchemaSnapshot['tables'], indexes: SchemaSnapshot['indexes'] = {}): SchemaSnapshot {
  return { tables, indexes };
}

/**
 * 一张只有 `id` 列的表（给纯 diff 引擎的用例用）。
 *
 * `defaultValue` / `primaryKey` / `uniques` 是**必填**的 ——
 * 没有「可选项」意味着「忘了比对」不可能被静默跳过 ✓。
 */
function table(
  name: string,
  extra: Record<string, { name: string; type: string; nullable: boolean; defaultValue?: string | null }> = {},
) {
  const columns: Record<string, { name: string; type: string; nullable: boolean; defaultValue: string | null }> = {
    id: { name: 'id', type: 'TEXT', nullable: false, defaultValue: null },
  };
  for (const [columnName, column] of Object.entries(extra)) {
    columns[columnName] = {
      name: column.name,
      type: column.type,
      nullable: column.nullable,
      defaultValue: column.defaultValue ?? null,
    };
  }
  return {
    name,
    columns,
    primaryKey: ['id'],
    uniques: [],
  };
}

describe('结构 diff 引擎（纯函数）', () => {
  it('完全一致 → 没有差异', () => {
    const a = snapshot({ t: table('t') });
    const diff = diffSchemas(a, a);
    expect(isEmptyDiff(diff)).toBe(true);
    expect(summarizeDiff(diff).total).toBe(0);
    expect(formatDiffReport(diff)).toContain('没有任何差异');
  });

  it('缺表 / 多表：逐类指出', () => {
    const diff = diffSchemas(snapshot({ t: table('t') }), snapshot({ u: table('u') }));
    expect(diff.tablesMissing).toEqual(['t']);
    expect(diff.tablesExtra).toEqual(['u']);
    expect(isEmptyDiff(diff)).toBe(false);
  });

  it('缺列 / 多列：逐类指出', () => {
    const diff = diffSchemas(
      snapshot({ t: table('t', { note: { name: 'note', type: 'TEXT', nullable: true } }) }),
      snapshot({
        t: {
          name: 't',
          columns: { id: { name: 'id', type: 'TEXT', nullable: false, defaultValue: null } },
          primaryKey: ['id'],
          uniques: [],
        },
      }),
    );
    expect(diff.columnsMissing).toEqual([{ table: 't', column: 'note' }]);
    expect(diff.columnsExtra).toEqual([]);
  });

  it('类型不一致 —— 会被**单独**报出来（静默数据损坏的那一类）', () => {
    const diff = diffSchemas(
      snapshot({ t: table('t', { note: { name: 'note', type: 'TEXT', nullable: true } }) }),
      snapshot({ t: table('t', { note: { name: 'note', type: 'INTEGER', nullable: true } }) }),
    );
    expect(diff.columnTypeMismatch).toEqual([
      { table: 't', column: 'note', expected: 'TEXT', actual: 'INTEGER' },
    ]);
    // 类型不一致**不能**顺带报成别的类别 —— 否则报告会把人引向错误的处置。
    expect(diff.columnsMissing).toEqual([]);
    expect(diff.columnsExtra).toEqual([]);
  });

  it('可空性不一致：单独报出来', () => {
    const diff = diffSchemas(
      snapshot({ t: table('t', { note: { name: 'note', type: 'TEXT', nullable: false } }) }),
      snapshot({ t: table('t', { note: { name: 'note', type: 'TEXT', nullable: true } }) }),
    );
    expect(diff.columnNullabilityMismatch).toEqual([
      { table: 't', column: 'note', expected: false, actual: true },
    ]);
  });

  it('缺索引 / 多索引 / 索引定义不一致（含排序方向）：逐类指出', () => {
    const index = (name: string, columns: Array<{ name: string; descending: boolean }>, unique = false) => ({
      name,
      table: 't',
      unique,
      columns,
    });
    const diff = diffSchemas(
      snapshot({ t: table('t') }, { idx_a: index('idx_a', [{ name: 'a', descending: false }]) }),
      snapshot({ t: table('t') }, { idx_b: index('idx_b', [{ name: 'b', descending: false }]) }),
    );
    expect(diff.indexesMissing).toEqual([{ table: 't', index: 'idx_a' }]);
    expect(diff.indexesExtra).toEqual([{ table: 't', index: 'idx_b' }]);
    expect(diff.indexDefinitionMismatch).toEqual([]);
  });

  it('默认值不一致：单独报出来（默认值变了 → 写入行为变了）', () => {
    const diff = diffSchemas(
      snapshot({ t: table('t', { note: { name: 'note', type: 'TEXT', nullable: true, defaultValue: '0' } }) }),
      snapshot({ t: table('t', { note: { name: 'note', type: 'TEXT', nullable: true, defaultValue: '7' } }) }),
    );
    expect(diff.columnDefaultMismatch).toEqual([
      { table: 't', column: 'note', expected: '0', actual: '7' },
    ]);
    // 不能顺带报成别的类别。
    expect(diff.columnTypeMismatch).toEqual([]);
  });

  it('主键不一致：按**列列表**比较（名字不可比，顺序可比）', () => {
    const withPk = (columns: string[]) => ({
      name: 't',
      columns: { id: { name: 'id', type: 'TEXT', nullable: false, defaultValue: null } },
      primaryKey: columns,
      uniques: [],
    });
    const diff = diffSchemas(
      snapshot({ t: withPk(['id']) }),
      snapshot({ t: withPk(['id', 'tenant_id']) }),
    );
    expect(diff.primaryKeyMismatch).toHaveLength(1);
    expect(diff.primaryKeyMismatch[0]!.table).toBe('t');
    expect(diff.primaryKeyMismatch[0]!.expected).toEqual(['id']);
    expect(diff.primaryKeyMismatch[0]!.actual).toEqual(['id', 'tenant_id']);
  });

  it('UNIQUE 约束不一致：按**列列表集合**比较（约束名不可比）', () => {
    const withUniques = (uniques: string[][]) => ({
      name: 't',
      columns: { id: { name: 'id', type: 'TEXT', nullable: false, defaultValue: null } },
      primaryKey: ['id'],
      uniques,
    });
    const diff = diffSchemas(
      snapshot({ t: withUniques([['a', 'b']]) }),
      snapshot({ t: withUniques([['a']]) }),
    );
    expect(diff.uniqueMismatch).toHaveLength(1);
    expect(diff.uniqueMismatch[0]!.expected).toEqual([['a', 'b']]);
    expect(diff.uniqueMismatch[0]!.actual).toEqual([['a']]);
  });

  it('索引的**排序方向**不同也算定义不一致', () => {
    const index = (descending: boolean) => ({
      name: 'idx_a',
      table: 't',
      unique: false,
      columns: [{ name: 'a', descending }],
    });
    const diff = diffSchemas(
      snapshot({ t: table('t') }, { idx_a: index(false) }),
      snapshot({ t: table('t') }, { idx_a: index(true) }),
    );
    expect(diff.indexDefinitionMismatch).toHaveLength(1);
    expect(diff.indexDefinitionMismatch[0]!.expected).toContain('a');
    expect(diff.indexDefinitionMismatch[0]!.actual).toContain('DESC');
  });

  it('报告要**逐项**列出，且写明「不会自动修补」', () => {
    const diff = diffSchemas(
      snapshot({ t: table('t', { note: { name: 'note', type: 'TEXT', nullable: true } }) }),
      snapshot({ t: table('t', { note: { name: 'note', type: 'INTEGER', nullable: true } }) }),
    );
    const report = formatDiffReport(diff);
    expect(report).toContain('类型不一致的列');
    expect(report).toContain('note');
    expect(report).toContain('TEXT');
    expect(report).toContain('INTEGER');
    expect(report).toContain('不会');
  });
});

describe('结构 diff · SQLite（真实库）', () => {
  /** 建一个刚迁移完的库。 */
  function freshDb(): SqliteDatabase {
    const db = new Database(':memory:');
    return db;
  }

  it('刚迁移完的库 → 与期望结构**零差异**', async () => {
    const db = freshDb();
    try {
      await runMigrations(new SqliteMigrationDriver(db), [BASELINE_MIGRATION], { appliedBy: 'test' });
      const actual = introspectSqliteSchema(db);
      const expected = buildExpectedSqliteSchema([BASELINE_MIGRATION]);
      const diff = diffSchemas(expected, actual);
      expect(
        summarizeDiff(diff),
        '期望结构与刚建出来的库必须完全一致，否则每个存量库都会被误判',
      ).toEqual({
        tablesMissing: 0,
        tablesExtra: 0,
        columnsMissing: 0,
        columnsExtra: 0,
        columnTypeMismatch: 0,
        columnNullabilityMismatch: 0,
        columnDefaultMismatch: 0,
        primaryKeyMismatch: 0,
        uniqueMismatch: 0,
        indexesMissing: 0,
        indexesExtra: 0,
        indexDefinitionMismatch: 0,
        total: 0,
      });
    } finally {
      db.close();
    }
  });

  it('场景 3（历史缺列库）：精确报出缺了哪一列，且**不自动改**', async () => {
    const db = freshDb();
    try {
      await runMigrations(new SqliteMigrationDriver(db), [BASELINE_MIGRATION], { appliedBy: 'test' });
      // 制造一个「老库」：少了 sessions.app_id 这一列。
      db.exec('ALTER TABLE sessions DROP COLUMN app_id');

      const actual = introspectSqliteSchema(db);
      const expected = buildExpectedSqliteSchema([BASELINE_MIGRATION]);
      const diff = diffSchemas(expected, actual);

      expect(diff.columnsMissing).toEqual([{ table: 'sessions', column: 'app_id' }]);
      expect(diff.tablesMissing).toEqual([]);
      expect(isEmptyDiff(diff)).toBe(false);

      // —— **不自动改**：diff 跑完之后，库的结构一点没变。
      const after = introspectSqliteSchema(db);
      expect(after.tables.sessions!.columns.app_id).toBeUndefined();
      expect(diffSchemas(expected, after)).toEqual(diff);
    } finally {
      db.close();
    }
  });

  it('场景 4 补充：默认值 / 主键 / UNIQUE 漂移也要报出来', async () => {
    const drift = (from: string, to: string) => ({
      ...BASELINE_MIGRATION,
      scripts: {
        ...BASELINE_MIGRATION.scripts,
        sqlite: BASELINE_MIGRATION.scripts.sqlite.replace(from, to),
      },
    });

    // —— 默认值漂移。
    {
      const db = freshDb();
      try {
        await runMigrations(
          new SqliteMigrationDriver(db),
          [drift('side_effect_unknown INTEGER NOT NULL DEFAULT 0', 'side_effect_unknown INTEGER NOT NULL DEFAULT 7')],
          { appliedBy: 'test' },
        );
        const diff = diffSchemas(
          buildExpectedSqliteSchema([BASELINE_MIGRATION]),
          introspectSqliteSchema(db),
        );
        expect(diff.columnDefaultMismatch).toEqual([
          {
            table: 'workflow_step_runs',
            column: 'side_effect_unknown',
            expected: '0',
            actual: '7',
          },
        ]);
      } finally {
        db.close();
      }
    }

    // —— 主键漂移。
    {
      const db = freshDb();
      try {
        await runMigrations(
          new SqliteMigrationDriver(db),
          [drift('CREATE TABLE IF NOT EXISTS tenants (\n  id TEXT PRIMARY KEY,', 'CREATE TABLE IF NOT EXISTS tenants (\n  id TEXT,')],
          { appliedBy: 'test' },
        );
        const diff = diffSchemas(
          buildExpectedSqliteSchema([BASELINE_MIGRATION]),
          introspectSqliteSchema(db),
        );
        expect(diff.primaryKeyMismatch).toHaveLength(1);
        expect(diff.primaryKeyMismatch[0]!.table).toBe('tenants');
      } finally {
        db.close();
      }
    }

    // —— UNIQUE 约束漂移（去掉那条 UNIQUE，换成 CHECK —— CHECK 本轮不比对）。
    {
      const db = freshDb();
      try {
        await runMigrations(
          new SqliteMigrationDriver(db),
          [drift('UNIQUE (run_id, node_id)', 'CHECK (run_id IS NOT NULL)')],
          { appliedBy: 'test' },
        );
        const diff = diffSchemas(
          buildExpectedSqliteSchema([BASELINE_MIGRATION]),
          introspectSqliteSchema(db),
        );
        expect(diff.uniqueMismatch).toHaveLength(1);
        expect(diff.uniqueMismatch[0]!.table).toBe('workflow_step_runs');
      } finally {
        db.close();
      }
    }
  });

  it('场景 4（结构漂移库）：多一列、类型不一样，都要报出来', async () => {
    const db = freshDb();
    try {
      // 用一份**声明类型不同**的脚本建库 —— 模拟「老 DDL 与基线不一致」。
      const drifted = {
        ...BASELINE_MIGRATION,
        scripts: {
          ...BASELINE_MIGRATION.scripts,
          sqlite: BASELINE_MIGRATION.scripts.sqlite.replace(
            'scenarios TEXT NOT NULL',
            'scenarios VARCHAR(32) NOT NULL',
          ),
        },
      };
      await runMigrations(new SqliteMigrationDriver(db), [drifted], { appliedBy: 'test' });
      // 再加一列 —— 模拟「多了一列」。
      db.exec('ALTER TABLE sessions ADD COLUMN extra_col TEXT');

      const actual = introspectSqliteSchema(db);
      const expected = buildExpectedSqliteSchema([BASELINE_MIGRATION]);
      const diff = diffSchemas(expected, actual);

      expect(diff.columnTypeMismatch).toEqual([
        { table: 'virtual_models', column: 'scenarios', expected: 'TEXT', actual: 'VARCHAR(32)' },
      ]);
      expect(diff.columnsExtra).toEqual([{ table: 'sessions', column: 'extra_col' }]);
      expect(isEmptyDiff(diff)).toBe(false);
    } finally {
      db.close();
    }
  });
});

describe('结构 diff · PostgreSQL（真实库）', () => {
  beforeAll(async () => {
    if (!postgresAvailable) return;
    const admin = new Client({ connectionString: withDatabase(POSTGRES_URL!, 'postgres') });
    await admin.connect();
    try {
      await admin.query('DROP DATABASE IF EXISTS ' + SCHEMA_DB);
      await admin.query('CREATE DATABASE ' + SCHEMA_DB);
    } finally {
      await admin.end();
    }
  });

  afterAll(async () => {
    if (!postgresAvailable) return;
    const admin = new Client({ connectionString: withDatabase(POSTGRES_URL!, 'postgres') });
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

  const skip = postgresAvailable ? it : it.skip;

  skip('刚迁移完的库 → 与期望结构**零差异**', async () => {
    const pool = new Pool({ connectionString: withDatabase(POSTGRES_URL!, SCHEMA_DB) });
    try {
      await runMigrations(new PgMigrationDriver(pool), [BASELINE_MIGRATION], { appliedBy: 'test' });
      const actual = await introspectPostgresSchema(pool, 'public');
      const expected = await buildExpectedPostgresSchema(
        [BASELINE_MIGRATION],
        withDatabase(POSTGRES_URL!, SCHEMA_DB),
      );
      const diff = diffSchemas(expected, actual);
      expect(
        summarizeDiff(diff),
        '期望结构与刚建出来的库必须完全一致，否则每个存量库都会被误判',
      ).toEqual({
        tablesMissing: 0,
        tablesExtra: 0,
        columnsMissing: 0,
        columnsExtra: 0,
        columnTypeMismatch: 0,
        columnNullabilityMismatch: 0,
        columnDefaultMismatch: 0,
        primaryKeyMismatch: 0,
        uniqueMismatch: 0,
        indexesMissing: 0,
        indexesExtra: 0,
        indexDefinitionMismatch: 0,
        total: 0,
      });
    } finally {
      await pool.end();
    }
  }, 180_000);

  skip('场景 3 / 4：缺列、多列、类型漂移、索引漂移都要报出来，且**不自动改**', async () => {
    const pool = new Pool({ connectionString: withDatabase(POSTGRES_URL!, SCHEMA_DB) });
    try {
      await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
      await pool.query('CREATE SCHEMA public');
      await runMigrations(new PgMigrationDriver(pool), [BASELINE_MIGRATION], { appliedBy: 'test' });

      // —— 制造一个「老库 + 漂移」：
      await pool.query('ALTER TABLE sessions DROP COLUMN app_id'); // 缺列
      await pool.query('ALTER TABLE sessions ADD COLUMN extra_col TEXT'); // 多列
      await pool.query('ALTER TABLE sessions ALTER COLUMN title TYPE VARCHAR(64) USING title::varchar(64)'); // 类型漂移
      await pool.query('DROP INDEX idx_sessions_user'); // 缺索引

      const actual = await introspectPostgresSchema(pool, 'public');
      const expected = await buildExpectedPostgresSchema(
        [BASELINE_MIGRATION],
        withDatabase(POSTGRES_URL!, SCHEMA_DB),
      );
      const diff = diffSchemas(expected, actual);

      expect(diff.columnsMissing).toEqual([{ table: 'sessions', column: 'app_id' }]);
      expect(diff.columnsExtra).toEqual([{ table: 'sessions', column: 'extra_col' }]);
      expect(diff.columnTypeMismatch).toEqual([
        { table: 'sessions', column: 'title', expected: 'text', actual: 'character varying' },
      ]);
      expect(diff.indexesMissing).toEqual([{ table: 'sessions', index: 'idx_sessions_user' }]);
      expect(isEmptyDiff(diff)).toBe(false);

      // —— **不自动改**：diff 跑完之后，库的结构一点没变。
      const after = await introspectPostgresSchema(pool, 'public');
      expect(diffSchemas(expected, after)).toEqual(diff);
    } finally {
      await pool.end();
    }
  }, 180_000);
});

describe('存量库接管（adopt）· SQLite', () => {
  it('结构完全符合基线的存量库 → **只登记不执行脚本**', async () => {
    const db = new Database(':memory:');
    try {
      // —— 造一个「存量库」：直接跑 V1 的脚本建表，**没有** schema_migrations 表。
      db.exec(BASELINE_MIGRATION.scripts.sqlite);
      const before = introspectSqliteSchema(db);
      expect(
        db
          .prepare("SELECT count(*) AS total FROM sqlite_master WHERE type='table' AND name='schema_migrations'")
          .get(),
        '存量库本来就不该有 schema_migrations 表',
      ).toEqual({ total: 0 });

      const result = await runMigrations(new SqliteMigrationDriver(db), [BASELINE_MIGRATION], {
        appliedBy: 'adopt',
      });

      // —— 接管的迁移**只登记**，脚本没被执行。
      expect(result.adopted).toEqual([BASELINE_MIGRATION.id]);
      expect(result.applied).toEqual([BASELINE_MIGRATION.id]);
      const recorded = db
        .prepare('SELECT version, applied_by FROM schema_migrations ORDER BY version')
        .all() as Array<{ version: string; applied_by: string }>;
      expect(recorded).toEqual([{ version: BASELINE_MIGRATION.id, applied_by: 'adopt' }]);

      // —— 结构**一点没变**（脚本没被执行，也没有多出任何东西）。
      const after = introspectSqliteSchema(db);
      expect(after.tables).toEqual(before.tables);
      expect(after.indexes).toEqual(before.indexes);
    } finally {
      db.close();
    }
  }, 60_000);

  it('场景 3（历史缺列库）→ **拒绝**并出差异报告，且**不自动改**', async () => {
    const db = new Database(':memory:');
    try {
      // —— 造一个「历史缺列库」：少一列。
      db.exec(
        BASELINE_MIGRATION.scripts.sqlite.replace(', app_id TEXT', ''),
      );
      const before = introspectSqliteSchema(db);

      let caught: unknown;
      try {
        await runMigrations(new SqliteMigrationDriver(db), [BASELINE_MIGRATION], { appliedBy: 'adopt' });
      } catch (error) {
        caught = error;
      }
      expect(caught, '缺列的存量库必须被拒绝').toBeDefined();
      const failure = caught as MigrationError;
      expect(failure.kind).toBe('adopt_rejected');
      // —— 报告要**指名**缺的是哪一列。
      expect(failure.detail).toContain('缺失的列');
      expect(failure.detail).toContain('app_id');
      expect(failure.detail).toContain('sessions');

      // —— **不自动改**：结构一点没变。
      const after = introspectSqliteSchema(db);
      expect(after.tables).toEqual(before.tables);
      expect(after.tables.sessions!.columns.app_id).toBeUndefined();
      // —— 而且**没有**被登记（不能「登记成已迁移」）。
      //    注意：adopt 是在事务里判定的，失败会**回滚** ——
      //    连 `schema_migrations` 表的创建也一并撤掉，所以要先问表在不在。
      const tableExists = db
        .prepare("SELECT count(*) AS total FROM sqlite_master WHERE type='table' AND name='schema_migrations'")
        .get() as { total: number };
      const recorded =
        Number(tableExists.total) > 0
          ? (db.prepare('SELECT count(*) AS total FROM schema_migrations').get() as { total: number })
          : { total: 0 };
      expect(Number(recorded.total)).toBe(0);
    } finally {
      db.close();
    }
  }, 60_000);

  it('场景 4（结构漂移库）→ **拒绝**并指出漂移的那一处', async () => {
    const db = new Database(':memory:');
    try {
      db.exec(BASELINE_MIGRATION.scripts.sqlite);
      db.exec('ALTER TABLE sessions ADD COLUMN extra_col TEXT'); // 多一列

      let caught: unknown;
      try {
        await runMigrations(new SqliteMigrationDriver(db), [BASELINE_MIGRATION], { appliedBy: 'adopt' });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeDefined();
      const failure = caught as MigrationError;
      expect(failure.kind).toBe('adopt_rejected');
      expect(failure.detail).toContain('多余的列');
      expect(failure.detail).toContain('extra_col');
    } finally {
      db.close();
    }
  }, 60_000);

  it('「记录被抹掉」**不是**存量库 → 仍然显式失败（`missing_version`，不是 `adopt_rejected`）', async () => {
    const db = new Database(':memory:');
    try {
      await runMigrations(new SqliteMigrationDriver(db), [BASELINE_MIGRATION], { appliedBy: 'test' });
      // —— 记录被抹掉，但**表还在** —— 这是异常，不是存量库。
      db.exec('DELETE FROM schema_migrations');

      let caught: unknown;
      try {
        await runMigrations(new SqliteMigrationDriver(db), [BASELINE_MIGRATION], { appliedBy: 'test' });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeDefined();
      expect((caught as MigrationError).kind).toBe('missing_version');
    } finally {
      db.close();
    }
  }, 60_000);

  it('空库**不是**存量库 → 走正常的 baseline（不接管）', async () => {
    const db = new Database(':memory:');
    try {
      const result = await runMigrations(new SqliteMigrationDriver(db), [BASELINE_MIGRATION], {
        appliedBy: 'test',
      });
      expect(result.adopted).toEqual([]);
      expect(result.applied).toEqual([BASELINE_MIGRATION.id]);
    } finally {
      db.close();
    }
  }, 60_000);
});

describe('存量库接管（adopt）· PostgreSQL', () => {
  beforeAll(async () => {
    if (!postgresAvailable) return;
    const admin = new Client({ connectionString: withDatabase(POSTGRES_URL!, 'postgres') });
    await admin.connect();
    try {
      await admin.query('DROP DATABASE IF EXISTS ' + SCHEMA_DB);
      await admin.query('CREATE DATABASE ' + SCHEMA_DB);
    } finally {
      await admin.end();
    }
  });

  afterAll(async () => {
    if (!postgresAvailable) return;
    const admin = new Client({ connectionString: withDatabase(POSTGRES_URL!, 'postgres') });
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

  const skip = postgresAvailable ? it : it.skip;

  skip('结构完全符合基线的存量库 → **只登记不执行脚本**', async () => {
    const pool = new Pool({ connectionString: withDatabase(POSTGRES_URL!, SCHEMA_DB) });
    try {
      await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
      await pool.query('CREATE SCHEMA public');
      // —— 造一个「存量库」：直接跑 V1 的脚本建表，**没有** schema_migrations 表。
      await pool.query(BASELINE_MIGRATION.scripts.postgres);
      const before = await introspectPostgresSchema(pool, 'public');

      const result = await runMigrations(new PgMigrationDriver(pool), [BASELINE_MIGRATION], {
        appliedBy: 'adopt',
      });

      expect(result.adopted).toEqual([BASELINE_MIGRATION.id]);
      const recorded = await pool.query(
        'SELECT version, applied_by FROM schema_migrations ORDER BY version',
      );
      expect(recorded.rows.map((row) => ({ version: row.version, applied_by: row.applied_by }))).toEqual([
        { version: BASELINE_MIGRATION.id, applied_by: 'adopt' },
      ]);

      const after = await introspectPostgresSchema(pool, 'public');
      expect(after.tables).toEqual(before.tables);
      expect(after.indexes).toEqual(before.indexes);
    } finally {
      await pool.end();
    }
  }, 180_000);

  skip('场景 3 / 4 补充：默认值 / UNIQUE 漂移也要报出来', async () => {
    const pool = new Pool({ connectionString: withDatabase(POSTGRES_URL!, SCHEMA_DB) });
    try {
      await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
      await pool.query('CREATE SCHEMA public');
      await runMigrations(new PgMigrationDriver(pool), [BASELINE_MIGRATION], { appliedBy: 'test' });

      // —— 默认值漂移。
      //    用 `llm_calls`（BIGINT）而不是 `side_effect_unknown` ——
      //    后者在 PG 侧是 BOOLEAN，`SET DEFAULT 7` 会被 PG 拒掉（类型不符）。
      await pool.query(
        'ALTER TABLE workflow_step_runs ALTER COLUMN llm_calls SET DEFAULT 7',
      );
      // —— UNIQUE 约束漂移（约束名从目录里查，不写死 —— PG 的命名规则不必依赖）。
      const uniques = await pool.query(
        "SELECT constraint_name FROM information_schema.table_constraints WHERE table_schema = 'public' AND table_name = 'workflow_step_runs' AND constraint_type = 'UNIQUE'",
      );
      expect(uniques.rows.length).toBeGreaterThan(0);
      for (const row of uniques.rows) {
        await pool.query(`ALTER TABLE workflow_step_runs DROP CONSTRAINT "${row.constraint_name}"`);
      }

      const diff = diffSchemas(
        await buildExpectedPostgresSchema(
          [BASELINE_MIGRATION],
          withDatabase(POSTGRES_URL!, SCHEMA_DB),
        ),
        await introspectPostgresSchema(pool, 'public'),
      );
      // PG 的 `column_default` 是**引擎重建的表达式**（`'0'::bigint`）——
      // 所以这里断言「包含 0 / 7」，不写死整串 ✓。
      expect(diff.columnDefaultMismatch).toHaveLength(1);
      expect(diff.columnDefaultMismatch[0]!.table).toBe('workflow_step_runs');
      expect(diff.columnDefaultMismatch[0]!.column).toBe('llm_calls');
      expect(diff.columnDefaultMismatch[0]!.expected).toContain('0');
      expect(diff.columnDefaultMismatch[0]!.actual).toContain('7');
      expect(diff.uniqueMismatch).toHaveLength(1);
      expect(diff.uniqueMismatch[0]!.table).toBe('workflow_step_runs');
    } finally {
      await pool.end();
    }
  }, 180_000);

  skip('场景 3 / 4：缺列 / 多列 / 类型漂移 → **拒绝**并出报告，且**不自动改**', async () => {
    const pool = new Pool({ connectionString: withDatabase(POSTGRES_URL!, SCHEMA_DB) });
    try {
      await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
      await pool.query('CREATE SCHEMA public');
      await pool.query(BASELINE_MIGRATION.scripts.postgres);
      await pool.query('ALTER TABLE sessions DROP COLUMN app_id');
      await pool.query('ALTER TABLE sessions ADD COLUMN extra_col TEXT');
      const before = await introspectPostgresSchema(pool, 'public');

      let caught: unknown;
      try {
        await runMigrations(new PgMigrationDriver(pool), [BASELINE_MIGRATION], { appliedBy: 'adopt' });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeDefined();
      const failure = caught as MigrationError;
      expect(failure.kind).toBe('adopt_rejected');
      expect(failure.detail).toContain('app_id');
      expect(failure.detail).toContain('extra_col');

      const after = await introspectPostgresSchema(pool, 'public');
      expect(after.tables).toEqual(before.tables);
    } finally {
      await pool.end();
    }
  }, 180_000);
});
