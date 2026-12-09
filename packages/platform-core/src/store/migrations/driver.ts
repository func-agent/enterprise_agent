/**
 * **迁移执行器（driver）** —— 两端各一份。
 *
 * ## 分工：引擎决定「做什么」，driver 决定「怎么做」
 *
 * - **引擎**（`plan.ts`）：算出要跑哪些、哪些必须显式失败。纯函数，不碰 IO。
 * - **driver**：负责事务边界、锁、方言差异、登记。
 *
 * 分开的理由与 `readiness.ts` 一样：**判定要能被单测穷举**，
 * 而执行要真的连库。
 *
 * ## 两端的**事务粒度不同**（设计稿 §5）
 *
 * | | 事务边界 | 锁 |
 * |---|---|---|
 * | PostgreSQL | **逐个迁移**提交（单个失败只回滚它自己） | **会话级** `pg_advisory_lock` |
 * | SQLite | **整个批次**包在一个 `BEGIN IMMEDIATE` 里 | `BEGIN IMMEDIATE` 本身就是写锁 |
 *
 * ## ⚠ 一处对设计稿的**修正**
 *
 * 设计稿 §5 写的是 PG 用 `pg_advisory_xact_lock`（事务级），
 * 同一张表又写「迁移**逐个事务**提交」。
 * 这两条**互相冲突**：事务级锁在每个迁移 `COMMIT` 之后就释放了，
 * **盖不住整个批次** —— 第二个副本会在第一个副本迁到一半时插进来。
 *
 * → 本实现用**会话级** `pg_advisory_lock`（同一 session 可重入，
 * 需配对 `pg_advisory_unlock`），锁住整个批次。
 * 锁常量沿用 `pg.ts` 里那个（`1163155543`）——
 * 迁移与建表**不该**并发，共用一把锁正合适。
 */
import type { MigrationPlan } from './plan.js';
import { MigrationError, type AppliedMigrationRow, type MigrationDefinition } from './types.js';

/** 迁移用的 advisory lock 常量 —— 与 schema 初始化共用一把锁。 */
export const MIGRATION_ADVISORY_LOCK_KEY = 1163155543;

/** `schema_migrations` 表的 DDL —— **两端类型不同**（SQLite 没有 TIMESTAMPTZ）。 */
export const SCHEMA_MIGRATIONS_DDL = {
  sqlite: `CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  applied_by TEXT NOT NULL,
  duration_ms INTEGER NOT NULL
)`,
  postgres: `CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  checksum TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL,
  applied_by TEXT NOT NULL,
  duration_ms INTEGER NOT NULL
)`,
} as const;

/**
 * 把一段 SQL 拆成**逐条**语句。
 *
 * 与 `pg.ts` 现有做法一致（按 `;` 切）。本仓的 DDL 里**没有**字符串内嵌的
 * 分号 —— 这条前提由 V1 快照的内容本身保证。
 *
 * ⚠ 只处理**简单的**分号切分：不做 SQL 词法分析。
 * 将来若有带分号的字符串字面量的迁移，**这里必须换掉**。
 */
export function splitSqlStatements(sql: string): string[] {
  return sql
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

/** 执行一批迁移的驱动。 */
export interface MigrationDriver {
  /** 方言。 */
  readonly dialect: 'sqlite' | 'postgres';
  /** 读 `schema_migrations`（表不存在时先建）。 */
  listApplied(): Promise<AppliedMigrationRow[]>;
  /**
   * 库里**除了 `schema_migrations` 之外**还有没有表。
   *
   * 用来识别「**版本历史被抹掉了**」——
   * 库里明明有表、`schema_migrations` 却是空的，
   * 说明有人删了记录（或走了「重新 baseline」那条**危险**的路）。
   * 这种库**必须失败**，不能当成空库重跑一遍 baseline
   * （`IF NOT EXISTS` 会把缺失与漂移**永久掩盖**—— 路线图点名禁止的做法）。
   */
  hasSchemaContent(): Promise<boolean>;
  /**
   * 执行一批迁移。
   *
   * 由 driver 自己决定事务边界与锁；**登记必须与迁移原子生效**。
   */
  runBatch(plan: MigrationPlan, options: { appliedBy: string }): Promise<void>;
}

/**
 * 登记一条已应用的迁移 —— **两端占位符不同**。
 *
 * SQLite 用 `?`，PostgreSQL 用 `$1` —— 这是两端唯一的差别，
 * 列顺序与含义完全一致。
 */
export const INSERT_APPLIED_SQL = {
  sqlite:
    'INSERT INTO schema_migrations (version, checksum, applied_at, applied_by, duration_ms) VALUES (?, ?, ?, ?, ?)',
  postgres:
    'INSERT INTO schema_migrations (version, checksum, applied_at, applied_by, duration_ms) VALUES ($1, $2, $3, $4, $5)',
} as const;

/** 把 driver 抛出的原始错误包成 `MigrationError`（带**类别**）。 */
export function wrapExecutionError(definition: MigrationDefinition, error: unknown): MigrationError {
  const detail = error instanceof Error ? error.message : String(error);
  return new MigrationError('execution_failed', `迁移 ${definition.id} 执行失败：${detail}`, { cause: error });
}
