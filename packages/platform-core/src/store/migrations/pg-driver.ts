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
 *
 * ## 互斥区 = 会话级 advisory lock
 *
 * 锁**盖住整个批次**（逐个提交的事务锁盖不住）。
 * 持锁期间**所有读写都走同一条连接** ——
 * 这样「读状态 → 决定 → 应用」看到的是**持锁期间**的状态，
 * 不会被另一个副本在同一时刻改掉（场景 9）。
 */
import type { Pool, PoolClient } from 'pg';
import { computeMigrationChecksum } from './checksum.js';
import { MIGRATION_TABLE_NAME } from './schema/sqlite-introspect.js';
import {
  INSERT_APPLIED_SQL,
  MIGRATION_ADVISORY_LOCK_KEY,
  SCHEMA_MIGRATIONS_DDL,
  splitSqlStatements,
  wrapExecutionError,
  type MigrationDriver,
} from './driver.js';
import type { MigrationPlan } from './plan.js';
import {
  buildExpectedPostgresSchema,
  introspectPostgresSchema,
} from './schema/index.js';
import type { SchemaSnapshot } from './schema/types.js';
import { MigrationError, type AppliedMigrationRow, type MigrationDefinition } from './types.js';
import { config } from '../../config.js';

export class PgMigrationDriver implements MigrationDriver {
  readonly dialect = 'postgres' as const;

  /** 持锁期间用的连接（会话级锁必须与操作走同一条连接）。 */
  private activeClient: PoolClient | null = null;

  /**
   * @param pool 连接池。
   * @param options `schemaName` —— 目标结构所在的 schema，默认 `public`。
   *   结构采集要**指名 schema**：影子用的是**临时 schema**，
   *   不指名就会把「表在哪个 schema」也算成差异，那是噪音。
   *   `lockTimeoutMs` —— 取锁等待上限，默认取 `config.store.pgLockTimeoutMs`；
   *   留这个口子是为了**能测**（测试里要一个很短的上限）。
   */
  constructor(
    private readonly pool: Pool,
    private readonly options: { schemaName?: string; lockTimeoutMs?: number } = {},
  ) {}

  /** 目标结构所在的 schema。 */
  private get schemaName(): string {
    return this.options.schemaName ?? 'public';
  }

  /** 取锁等待上限（毫秒）—— 走配置项，不硬编码（AGENTS.md §1.3）。 */
  private get lockTimeoutMs(): number {
    return this.options.lockTimeoutMs ?? config.store.pgLockTimeoutMs;
  }

  /**
   * 把会话的 `search_path` 指到目标 schema（`public` 留作兜底）。
   *
   * 用**标识符引号**而不是拼接字符串 —— schema 名是内部常量，
   * 但仍不该靠「它一定不含引号」这种前提。
   */
  private async setSearchPath(client: PoolClient): Promise<void> {
    const quoted = `"${this.schemaName.replace(/"/g, '""')}"`;
    await client.query(`SET search_path TO ${quoted}, public`);
  }

  /**
   * **带 schema 限定**的 `schema_migrations` 表名。
   *
   * ⚠ 必须限定：`information_schema` 那几处查的是 `this.schemaName`，
   * 而建表 / 读表 / 写表若**不带** schema，就会落在 `search_path` 的第一个 schema
   * （默认 `public`）—— 目标 schema 不是 `public` 时，
   * 「有没有版本记录」与「版本记录在哪」会指向**两个不同的地方**
   * → 每次启动都像「存量库」（`schema_migrations` 永远找不到）
   * → 而接管只对**基线**生效，后续迁移**永远不会被应用**。
   *
   * 标识符用双引号包起来（内嵌双引号再转义）——
   * schema 名是内部常量，但仍不该靠「它一定不含引号」这种前提。
   */
  private get qualifiedMigrationsTable(): string {
    const quoted = `"${this.schemaName.replace(/"/g, '""')}"`;
    return `${quoted}."${MIGRATION_TABLE_NAME}"`;
  }

  async listApplied(): Promise<AppliedMigrationRow[]> {
    const client = this.activeClient ?? (await this.pool.connect());
    try {
      await client.query(
        SCHEMA_MIGRATIONS_DDL.postgres.replace(
          MIGRATION_TABLE_NAME,
          this.qualifiedMigrationsTable,
        ),
      );
      const result = await client.query(
        `SELECT version, checksum, applied_at, applied_by, duration_ms FROM ${this.qualifiedMigrationsTable} ORDER BY version`,
      );
      return result.rows.map((row) => ({
        version: String(row.version),
        checksum: String(row.checksum),
        appliedAt: new Date(row.applied_at as string | Date).toISOString(),
        appliedBy: String(row.applied_by),
        durationMs: Number(row.duration_ms),
      }));
    } finally {
      // 持锁期间借出的连接由 withLock 归还 —— 这里不能提前 release。
      if (!this.activeClient) client.release();
    }
  }

  /**
   * 库里（**目标 schema 里**）有没有表。
   *
   * ⚠ 这里必须用 `this.schemaName`，**不能硬编码 `public`** ——
   * 两处口径不一致的后果：目标 schema 不是 `public` 时，
   * 这里数的是 `public` 的表，而 `migrationTableExists()` 数的是目标 schema 的表 →
   * 「库里有没有内容」与「有没有版本记录」指向**不同的 schema** →
   * 存量库可能被**误判成空库** → 重跑 baseline → 缺失与漂移**永久掩盖**
   * （路线图点名禁止的做法）。
   */
  async hasSchemaContent(): Promise<boolean> {
    const runner = this.activeClient ?? this.pool;
    const result = await runner.query(
      // ⚠ 必须过滤 `table_type = 'BASE TABLE'`：
      //    `information_schema.tables` **包含视图**。只建了一张视图的全新库
      //    会被判成「存量库」→ 走接管 → 结构对不上 → 报 `adopt_rejected`
      //    （诊断误导：明明是全新库）。`schema/pg-introspect.ts` 与 SQLite 侧
      //    （`sqlite_master WHERE type='table'`，不含视图）都是这个口径。
      "SELECT count(*)::int AS total FROM information_schema.tables WHERE table_schema = $1 AND table_name <> $2 AND table_type = 'BASE TABLE'",
      [this.schemaName, MIGRATION_TABLE_NAME],
    );
    return Number(result.rows[0]?.total ?? 0) > 0;
  }

  /**
   * 互斥区 = **会话级** advisory lock。
   *
   * ⚠ 不能用 `pg_advisory_xact_lock`（事务级）——
   * 它在每个迁移 `COMMIT` 之后就释放了，**盖不住整个批次**，
   * 第二个副本会在第一个副本迁到一半时插进来（见 `driver.ts` 的说明）。
   */
  async migrationTableExists(): Promise<boolean> {
    const runner = this.activeClient ?? this.pool;
    const result = await runner.query(
      "SELECT count(*)::int AS total FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2",
      [this.schemaName, MIGRATION_TABLE_NAME],
    );
    return Number(result.rows[0]?.total ?? 0) > 0;
  }

  async introspectSchema(): Promise<SchemaSnapshot> {
    const runner = this.activeClient ?? this.pool;
    return introspectPostgresSchema(runner, this.schemaName);
  }

  async buildExpectedSchema(definitions: readonly MigrationDefinition[]): Promise<SchemaSnapshot> {
    const connectionString = this.pool.options.connectionString;
    if (!connectionString) {
      throw new Error('PgMigrationDriver.buildExpectedSchema 需要连接串（影子库要连到同一个库）');
    }
    return buildExpectedPostgresSchema(definitions, connectionString);
  }

  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    if (this.activeClient) throw new Error('PgMigrationDriver.withLock 不可重入');
    const client = await this.pool.connect();
    let locked = false;
    let destroy = false;
    let searchPathSet = false;
    try {
      // —— **取锁有超时**（设计稿 §5：「等待（有超时）」）。
      //    没有上限的话：一个副本卡住 → 其余副本**无限期挂起**（启动不返回）
      //    → 滚动发布卡死。超时后**显式失败**，调用方可以重试。
      await client.query('SELECT set_config($1, $2, false)', [
        'lock_timeout',
        `${this.lockTimeoutMs}ms`,
      ]);
      try {
        await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);
      } catch (error) {
        // PG 的 `lock_not_available`（SQLSTATE 55P03）—— 等待超时。
        const code = (error as { code?: string }).code;
        if (code === '55P03') {
          throw new MigrationError(
            'lock_timeout',
            `取迁移锁等待超过 ${this.lockTimeoutMs}ms（另一个副本正在迁移？）—— ` +
              '请稍后重试。',
            { cause: error },
          );
        }
        throw error;
      }
      locked = true;
      // —— **把 `search_path` 指到目标 schema**。
      //
      // 迁移脚本里的 DDL 是**不带 schema 限定**的（`CREATE TABLE tenants (...)`），
      // PG 按 `search_path` 的**第一个** schema 落表 → 默认是 `public`。
      // 若目标 schema 不是 `public`，表就会落到 `public`，
      // 而版本记录落在目标 schema → **账实不符**：
      // 目标 schema 看起来是空的（`hasSchemaContent()` 为 false）→
      // 下次启动当成**空库** → 重跑 baseline → `CREATE TABLE IF NOT EXISTS`
      // 因为表已存在而**全部跳过** → 缺失与漂移**永久掩盖**
      // （路线图点名禁止的做法）。
      //
      // 保留 `public` 作为**兜底**（扩展与类型住在那里）。
      await this.setSearchPath(client);
      searchPathSet = true;
      this.activeClient = client;
      return await fn();
    } finally {
      this.activeClient = null;
      // —— **必须还原**：连接要还给池子，`search_path` 是**会话级**设置，
      //    留在连接上会污染下一个用到它的调用方。
      if (searchPathSet) {
        try {
          await client.query('RESET search_path');
        } catch {
          // 还原失败不掩盖主错误 —— 连接归还时该设置随之失效（连接被丢弃）。
        }
      }
      if (locked) {
        try {
          await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);
        } catch {
          // ⚠ **必须销毁这条连接**。
          //
          // 会话级 advisory lock 挂在**会话**上，而 `release()` 只是把连接
          // **还回池** —— 会话还活着，**锁还在**（实测：release 之后
          // `pg_locks` 里持有者仍是 1）。后果有两条：
          //   · 池里那条连接再取一次锁 → 计数 +1，而 unlock 只 -1 → **永久锁死**；
          //   · 别的 session 取锁 → **无限阻塞**（配合没有 `lock_timeout` 更糟）。
          //
          // `release(true)` 销毁连接 → session 结束 → 锁随之释放。
          destroy = true;
        }
      }
      client.release(destroy);
    }
  }

  /** 执行一批迁移（逐个事务提交）。 */
  async runBatch(plan: MigrationPlan, options: { appliedBy: string }): Promise<void> {
    const client = this.activeClient;
    if (!client) {
      throw new Error('PgMigrationDriver.runBatch 必须在 withLock 内调用');
    }
    // —— **接管**：结构已经符合，**只登记版本、不执行脚本**。
    for (const definition of plan.adopted) {
      await client.query('BEGIN');
      try {
        await this.record(client, definition, options.appliedBy, 0);
        await client.query('COMMIT');
      } catch (error) {
        await this.rollback(client);
        throw wrapExecutionError(definition, error);
      }
    }

    if (plan.pending.length === 0) return;

    for (const definition of plan.pending) {
      await this.applyOne(client, definition, options.appliedBy);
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
    await client.query(
      INSERT_APPLIED_SQL.postgres.replace(MIGRATION_TABLE_NAME, this.qualifiedMigrationsTable),
      [
      definition.id,
      computeMigrationChecksum(definition),
      new Date().toISOString(),
      appliedBy,
        durationMs,
      ],
    );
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
