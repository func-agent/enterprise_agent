/**
 * **PostgreSQL 侧的迁移 driver**（Batch 1 / B6）。
 *
 * ## 与 SQLite 侧的三处差异
 *
 * 1. **事务粒度**：**逐个迁移**提交 —— 单个迁移失败时只回滚它自己，
 *    也避免长事务撑爆 `statement_timeout`（设计稿 §5）。
 * 2. **锁**：**会话级** `pg_advisory_lock`（不是事务级 —— 见 `driver.ts` 的说明）。
 * 3. **不能进事务的 DDL**：`CREATE INDEX CONCURRENTLY` / `ALTER TYPE` 这类
 *    在事务里会报错，必须**单独执行、单独记录**（设计稿 §5）。
 *
 * ## 「不能进事务」的迁移怎么记
 *
 * 分两段：
 * 1. 能进事务的部分 → 事务里执行并 `COMMIT`；
 * 2. 不能进事务的部分 → **事务外**单独执行；
 * 3. 登记 → **单独一个事务**。
 *
 * ⚠ 若第 2 段失败，迁移**已生效但未登记** → 下次启动会重跑它。
 * 这正是设计稿 §6 说的「手工介入」情形 ——
 * 所以这类迁移的脚本**必须幂等**。
 */
import type { Pool, PoolClient } from 'pg';
import { computeMigrationChecksum } from './checksum.js';
import {
  INSERT_APPLIED_SQL,
  MIGRATION_ADVISORY_LOCK_KEY,
  SCHEMA_MIGRATIONS_DDL,
  splitSqlStatements,
  wrapExecutionError,
  type MigrationDriver,
} from './driver.js';
import type { MigrationPlan } from './plan.js';
import { MigrationError, type AppliedMigrationRow, type MigrationDefinition } from './types.js';

export class PgMigrationDriver implements MigrationDriver {
  readonly dialect = 'postgres' as const;

  constructor(private readonly pool: Pool) {}

  async listApplied(): Promise<AppliedMigrationRow[]> {
    const client = await this.pool.connect();
    try {
      await client.query(SCHEMA_MIGRATIONS_DDL.postgres);
      const result = await client.query(
        'SELECT version, checksum, applied_at, applied_by, duration_ms FROM schema_migrations ORDER BY version',
      );
      return result.rows.map((row) => ({
        version: String(row.version),
        checksum: String(row.checksum),
        appliedAt: new Date(row.applied_at as string | Date).toISOString(),
        appliedBy: String(row.applied_by),
        durationMs: Number(row.duration_ms),
      }));
    } finally {
      client.release();
    }
  }

  async hasSchemaContent(): Promise<boolean> {
    const result = await this.pool.query(
      "SELECT count(*)::int AS total FROM information_schema.tables WHERE table_schema = 'public' AND table_name <> 'schema_migrations'",
    );
    return Number(result.rows[0]?.total ?? 0) > 0;
  }

  async runBatch(plan: MigrationPlan, options: { appliedBy: string }): Promise<void> {
    if (plan.pending.length === 0) return;
    const client = await this.pool.connect();
    let locked = false;
    try {
      // —— 会话级锁：整个批次期间都持有（事务级锁盖不住逐个提交）。
      await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);
      locked = true;
      for (const definition of plan.pending) {
        await this.applyOne(client, definition, options.appliedBy);
      }
    } finally {
      if (locked) {
        try {
          await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);
        } catch {
          // 解锁失败不掩盖主错误 —— 连接归还时锁会随之释放。
        }
      }
      client.release();
    }
  }

  /** 执行一条迁移（逐个事务提交）。 */
  private async applyOne(
    client: PoolClient,
    definition: MigrationDefinition,
    appliedBy: string,
  ): Promise<void> {
    const transactional = splitSqlStatements(definition.scripts.postgres);
    const outside = definition.nonTransactional?.postgres ?? [];
    const started = Date.now();

    if (outside.length === 0) {
      await client.query('BEGIN');
      try {
        for (const statement of transactional) await client.query(statement);
        await this.record(client, definition, appliedBy, Date.now() - started);
        await client.query('COMMIT');
      } catch (error) {
        await this.rollback(client);
        throw wrapExecutionError(definition, error);
      }
      return;
    }

    // —— 两段式：能进事务的先提交，不能进事务的单独执行，最后单独登记。
    await client.query('BEGIN');
    try {
      for (const statement of transactional) await client.query(statement);
      await client.query('COMMIT');
    } catch (error) {
      await this.rollback(client);
      throw wrapExecutionError(definition, error);
    }

    try {
      for (const statement of outside) await client.query(statement);
    } catch (error) {
      throw new MigrationError(
        'execution_failed',
        `迁移 ${definition.id} 的「不能进事务」部分失败：${error instanceof Error ? error.message : String(error)}。` +
          '注意：能进事务的部分**已经提交**，该迁移未登记，下次启动会重跑 —— ' +
          '这类迁移的脚本必须幂等。',
        { cause: error },
      );
    }

    await client.query('BEGIN');
    try {
      await this.record(client, definition, appliedBy, Date.now() - started);
      await client.query('COMMIT');
    } catch (error) {
      await this.rollback(client);
      throw wrapExecutionError(definition, error);
    }
  }

  /** 登记一条已应用的迁移。 */
  private async record(
    client: PoolClient,
    definition: MigrationDefinition,
    appliedBy: string,
    durationMs: number,
  ): Promise<void> {
    await client.query(INSERT_APPLIED_SQL.postgres, [
      definition.id,
      computeMigrationChecksum(definition),
      new Date().toISOString(),
      appliedBy,
      durationMs,
    ]);
  }

  /** 回滚 —— 失败时**不掩盖**原始错误。 */
  private async rollback(client: PoolClient): Promise<void> {
    try {
      await client.query('ROLLBACK');
    } catch {
      // 保留原始错误。
    }
  }
}
