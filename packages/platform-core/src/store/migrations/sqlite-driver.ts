/**
 * **SQLite 侧的迁移 driver**（Batch 1 / B6）。
 *
 * ## 与 PostgreSQL 侧的三处差异（不是风格差异，是语义差异）
 *
 * 1. **事务粒度**：SQLite **整个批次**包在一个 `BEGIN IMMEDIATE` 里；
 *    PG 逐个迁移提交。
 * 2. **锁**：`BEGIN IMMEDIATE` 本身就取得写锁（不需要额外的锁表）。
 * 3. **`busy_timeout`**：**当前实现没有设置** → 第二个副本会立刻
 *    `database is locked` 而不是等待。设计稿 §5 点名要补。
 *
 * ## 为什么 SQLite 用「整批一个事务」
 *
 * SQLite 的 DDL 在事务里是原子的（与 PG 不同，PG 里 `CREATE INDEX CONCURRENTLY`
 * 这类 DDL 不能进事务）。整批一个事务意味着：**要么全成，要么全不成** ——
 * 中断后不会停在半途（设计稿 §6 的第三行）。
 */
import type { Database } from 'better-sqlite3';
import { computeMigrationChecksum } from './checksum.js';
import {
  INSERT_APPLIED_SQL,
  SCHEMA_MIGRATIONS_DDL,
  splitSqlStatements,
  wrapExecutionError,
  type MigrationDriver,
} from './driver.js';
import type { MigrationPlan } from './plan.js';
import type { AppliedMigrationRow } from './types.js';

/** 等锁的超时（毫秒）—— 设计稿 §5：显式设置，别让第二个副本立刻失败。 */
const BUSY_TIMEOUT_MS = 5_000;

export class SqliteMigrationDriver implements MigrationDriver {
  readonly dialect = 'sqlite' as const;

  constructor(private readonly db: Database) {}

  async listApplied(): Promise<AppliedMigrationRow[]> {
    this.db.exec(SCHEMA_MIGRATIONS_DDL.sqlite);
    const rows = this.db
      .prepare(
        'SELECT version, checksum, applied_at, applied_by, duration_ms FROM schema_migrations ORDER BY version',
      )
      .all() as Array<{
      version: string;
      checksum: string;
      applied_at: string;
      applied_by: string;
      duration_ms: number;
    }>;
    return rows.map((row) => ({
      version: row.version,
      checksum: row.checksum,
      appliedAt: row.applied_at,
      appliedBy: row.applied_by,
      durationMs: row.duration_ms,
    }));
  }

  async hasSchemaContent(): Promise<boolean> {
    const row = this.db
      .prepare(
        "SELECT count(*) AS total FROM sqlite_master WHERE type='table' AND name NOT IN ('schema_migrations', 'sqlite_sequence')",
      )
      .get() as { total: number };
    return Number(row.total) > 0;
  }

  async runBatch(plan: MigrationPlan, options: { appliedBy: string }): Promise<void> {
    if (plan.pending.length === 0) return;

    // —— 显式设置 busy_timeout：没有它，第二个副本会**立刻**报 database is locked
    //    而不是等待第一个副本迁完（设计稿 §5）。
    this.db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
    // —— WAL：迁移期间读仍可用（设计稿 §5）。内存库会保持 memory 模式，无妨。
    this.db.pragma('journal_mode = WAL');

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const definition of plan.pending) {
        const migrationStarted = Date.now();
        for (const statement of splitSqlStatements(definition.scripts.sqlite)) {
          this.db.exec(statement);
        }
        // SQLite 的 DDL 可以在事务里，所以「不能进事务的语句」在这里也照样在事务内执行。
        for (const statement of definition.nonTransactional?.sqlite ?? []) {
          this.db.exec(statement);
        }
        this.db
          .prepare(INSERT_APPLIED_SQL.sqlite)
          .run(
            definition.id,
            computeMigrationChecksum(definition),
            new Date().toISOString(),
            options.appliedBy,
            Date.now() - migrationStarted,
          );
      }
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // 回滚也失败时保留原始错误 —— 那才是根因。
      }
      throw error instanceof Error && 'kind' in error
        ? (error as { kind: string })
        : wrapExecutionError(plan.pending[0], error);
    }
  }
}
