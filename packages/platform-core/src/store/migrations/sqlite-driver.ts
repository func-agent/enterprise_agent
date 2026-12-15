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
import { MIGRATION_TABLE_NAME } from './schema/sqlite-introspect.js';
import {
  INSERT_APPLIED_SQL,
  SCHEMA_MIGRATIONS_DDL,
  splitSqlStatements,
  wrapExecutionError,
  type MigrationDriver,
} from './driver.js';
import type { MigrationPlan } from './plan.js';
import { buildExpectedSqliteSchema, introspectSqliteSchema } from './schema/index.js';
import type { SchemaSnapshot } from './schema/types.js';
import { MigrationError, type AppliedMigrationRow, type MigrationDefinition } from './types.js';
import { config } from '../../config.js';

/**
 * 等锁的超时（毫秒）—— 设计稿 §5：显式设置，别让第二个副本立刻失败。
 *
 * 走**配置项**（`config.store.sqliteBusyTimeoutMs`），不硬编码（AGENTS.md §1.3）。
 */

export class SqliteMigrationDriver implements MigrationDriver {
  readonly dialect = 'sqlite' as const;

  /** 等写锁的超时（毫秒）—— 走配置项，不硬编码（AGENTS.md §1.3）。 */
  private get busyTimeoutMs(): number {
    return config.store.sqliteBusyTimeoutMs;
  }

  /** 当前是否**持有**互斥区 —— `runBatch` 必须在互斥区内调用。 */
  private inLock = false;

  constructor(private readonly db: Database) {
    this.ensureWalMode();
  }

  /**
   * 确保数据库文件处于 WAL 模式（设计稿 §5：迁移期间读仍可用）。
   *
   * ## 为什么放在**构造时**而不是「每次加锁时」
   *
   * 改 `journal_mode` 要拿**独占锁**。放在 `withLock` 里的话，
   * 第二个副本会在第一个副本**已经进了事务**时去改模式 → 直接 `SQLITE_BUSY`
   * （实测：两个副本并发启动时偶发失败）。
   *
   * 放在构造时与 `SqliteMetadataStore` 的做法一致（连接打开时设一次）。
   *
   * ## 为什么失败**可以忽略**
   *
   * `journal_mode` 是**数据库文件**的属性，不是连接的属性 ——
   * 别的连接设成功了这个连接也会跟着用 WAL；
   * 这次没设上，文件就留在原来的模式，**所有连接一致**，正确性不受影响。
   */
  private ensureWalMode(): void {
    this.db.pragma(`busy_timeout = ${this.busyTimeoutMs}`);
    try {
      const mode = String(this.db.pragma('journal_mode', { simple: true })).toLowerCase();
      if (mode === 'wal') return;
      this.db.pragma('journal_mode = WAL');
    } catch {
      // 设不成 WAL 不影响正确性（见上）。**不能**因此让整个迁移失败。
    }
  }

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
  async migrationTableExists(): Promise<boolean> {
    const row = this.db
      .prepare("SELECT count(*) AS total FROM sqlite_master WHERE type='table' AND name = ?")
      .get(MIGRATION_TABLE_NAME) as { total: number };
    return Number(row.total) > 0;
  }

  async introspectSchema(): Promise<SchemaSnapshot> {
    return introspectSqliteSchema(this.db);
  }

  async buildExpectedSchema(definitions: readonly MigrationDefinition[]): Promise<SchemaSnapshot> {
    return buildExpectedSqliteSchema(definitions);
  }

  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    if (this.inLock) throw new Error('SqliteMigrationDriver.withLock 不可重入');
    // busy_timeout 在构造时已设过；这里再设一次是**幂等**的，
    // 且保证「万一有人在构造之后改了它」也能兜住（设计稿 §5）。
    this.db.pragma(`busy_timeout = ${this.busyTimeoutMs}`);

    this.inLock = true;
    try {
      // —— `BEGIN IMMEDIATE` 也在 try 里：
      //    取不到写锁（`SQLITE_BUSY` 超过 `busy_timeout`）时，
      //    抛出去的必须是**带 kind 的 MigrationError** ——
      //    裸的 `SqliteError` 会让按 `error.kind` 分派的调用方拿到 `undefined`。
      try {
        this.db.exec('BEGIN IMMEDIATE');
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === 'SQLITE_BUSY') {
          throw new MigrationError(
            'lock_timeout',
            `取 SQLite 写锁等待超过 ${this.busyTimeoutMs}ms（另一个副本正在迁移？）—— 请稍后重试。`,
            { cause: error },
          );
        }
        throw error;
      }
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

  /**
   * 只有目标列的真实定义与迁移一致时才把重复加列视为幂等。
   * 无法解析或存在引号的复杂定义一律保留原错误，避免把结构漂移登记成成功。
   */
  private execIdempotent(statement: string): void {
    try {
      this.db.exec(statement);
    } catch (error) {
      const text = String((error as { message?: string })?.message ?? error);
      if (!/duplicate column name/i.test(text)) throw error;
      const match = statement.match(
        /^\s*ALTER\s+TABLE\s+"?([A-Za-z_][A-Za-z0-9_]*)"?\s+ADD\s+(?:COLUMN\s+)?"?([A-Za-z_][A-Za-z0-9_]*)"?\s+([\s\S]+?);?\s*$/i,
      );
      if (!match) throw error;
      const [, table, column, rawDefinition] = match;
      const definition = rawDefinition.trim().replace(/;$/, '');
      if (/['"]/.test(definition)) throw error;
      const quotedTable = `"${table.replace(/"/g, '""')}"`;
      const columns = this.db.prepare(`PRAGMA table_info(${quotedTable})`).all() as Array<{ name: string; type: string }>;
      const actual = columns.find((item) => item.name === column);
      const tableRow = this.db.prepare(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name=?",
      ).get(table) as { sql: string } | undefined;
      const normalize = (value: string) => value.replace(/\s+/g, '');
      const declaredType = definition.split(/\s+/, 1)[0]?.toUpperCase();
      if (!actual || actual.type.trim().toUpperCase() !== declaredType || !tableRow
        || !normalize(tableRow.sql).includes(normalize(definition))) {
        throw error;
      }
    }
  }

  async runBatch(plan: MigrationPlan, options: { appliedBy: string }): Promise<void> {
    if (!this.inLock) {
      throw new Error('SqliteMigrationDriver.runBatch 必须在 withLock 内调用');
    }
    // —— **接管**：结构已经符合，**只登记版本、不执行脚本**。
    //    那些 DDL 已经在库里了，再跑一遍 `CREATE TABLE IF NOT EXISTS` 虽无害，
    //    但 `ALTER TABLE` 之类就可能**改坏**已有的数据。
    for (const definition of plan.adopted) {
      this.db
        .prepare(INSERT_APPLIED_SQL.sqlite)
        .run(
          definition.id,
          computeMigrationChecksum(definition),
          new Date().toISOString(),
          options.appliedBy,
          0,
        );
    }

    if (plan.pending.length === 0) return;

    for (const definition of plan.pending) {
      const migrationStarted = Date.now();
      try {
        for (const statement of splitSqlStatements(definition.scripts.sqlite)) {
          this.execIdempotent(statement);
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
