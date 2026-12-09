/**
 * **SQLite 侧的迁移 driver**（Batch 1 / B6）。
 *
 * ## 与 PostgreSQL 侧的三处差异（不是风格差异，是语义差异）
 *
 * 1. **事务粒度**：SQLite **整个批次**包在一个 `BEGIN IMMEDIATE` 里；
 *    PG 逐个迁移提交。
 * 2. **锁**：`BEGIN IMMEDIATE` 本身就取得写锁（不需要额外的锁表）。
 * 3. **`busy_timeout`**：**原实现没有设置** → 第二个副本会立刻
 *    `database is locked` 而不是等待。设计稿 §5 点名要补。
 *
 * ## 为什么 SQLite 用「整批一个事务」
 *
 * SQLite 的 DDL 在事务里是原子的（与 PG 不同，PG 里 `CREATE INDEX CONCURRENTLY`
 * 这类 DDL 不能进事务）。整批一个事务意味着：**要么全成，要么全不成** ——
 * 中断后不会停在半途（设计稿 §6 的第三行）。
 *
 * ## 互斥区 = 那个批次事务
 *
 * SQLite 侧**没有**独立的锁：`BEGIN IMMEDIATE` 取的就是写锁。
 * 所以 `withLock` 负责开事务、跑回调、提交（失败回滚），
 * `runBatch` 只负责「在事务里执行语句并登记」。
 *
 * **为什么状态读取必须在事务里**（场景 9）：
 * SQLite 是**延迟**拿锁的 —— 若先读状态再开事务，两个进程会读到同一份
 * 「还没应用」的状态，然后第二个进程在升级到写锁时撞 SQLITE_BUSY。
 * 先 `BEGIN IMMEDIATE`（直接取写锁）再读，读到的状态就是**持锁期间**的状态。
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

  /** 当前是否**持有**互斥区 —— `runBatch` 必须在互斥区内调用。 */
  private inLock = false;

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

  /**
   * 互斥区 = **整个批次一个事务**。
   *
   * `BEGIN IMMEDIATE` 立刻取写锁 —— 不等第一次写语句才取
   * （延迟升级写锁在有别的连接持锁时会直接报 SQLITE_BUSY，
   * 而不是等待 —— 这正是 `busy_timeout` 救不回来的那种）。
   */
  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    if (this.inLock) throw new Error('SqliteMigrationDriver.withLock 不可重入');
    // 显式设置 busy_timeout：没有它，第二个副本会**立刻**报 database is locked
    // 而不是等待第一个副本迁完（设计稿 §5）。
    this.db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
    // WAL：迁移期间读仍可用（设计稿 §5）。内存库会保持 memory 模式，无妨。
    this.db.pragma('journal_mode = WAL');

    this.db.exec('BEGIN IMMEDIATE');
    this.inLock = true;
    try {
      const result = await fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // 回滚也失败时保留原始错误 —— 那才是根因。
      }
      throw error;
    } finally {
      this.inLock = false;
    }
  }

  async runBatch(plan: MigrationPlan, options: { appliedBy: string }): Promise<void> {
    if (!this.inLock) {
      throw new Error('SqliteMigrationDriver.runBatch 必须在 withLock 内调用');
    }
    if (plan.pending.length === 0) return;

    for (const definition of plan.pending) {
      const migrationStarted = Date.now();
      try {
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
      } catch (error) {
        // ⚠ 用**真正失败的那条**迁移来标注错误 ——
        // 原实现写死 `plan.pending[0]`，第二个迁移失败时报的却是第一个的 ID，
        // 运维会照着错误的方向排查。
        throw wrapExecutionError(definition, error);
      }
    }
  }
}
