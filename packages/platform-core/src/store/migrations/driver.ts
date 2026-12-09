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
import type { SchemaSnapshot } from './schema/types.js';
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
 * ## 为什么不能只按 `;` 切（2026-12-09 第十三批）
 *
 * 朴素切分（`sql.split(';')`）会把**引号里的分号**也当成语句分隔符：
 *
 * | 脚本 | 朴素切分的结果 |
 * |---|---|
 * | `CREATE TABLE t (a TEXT DEFAULT 'x;y');` | 切成 2 段，两段都是**语法不完整**的 |
 * | `CREATE FUNCTION f() … AS $$ BEGIN … ; … END $$;` | 切成 3 段，三段都不完整 |
 * | `DO $$ BEGIN UPDATE t SET x=1; END $$;` | 切成 2 段，都不完整 |
 *
 * 后果是**响亮**的（`execution_failed` → 版本记录**不登记** → 事务回滚），
 * **不是静默损坏** —— 但它会让**带触发器函数 / 带分号字符串**的迁移**根本写不了**。
 *
 * ## 现在怎么切
 *
 * 认得这几种「里面可以藏分号」的地方：
 *
 * - **单引号字符串** `'…'`（`''` 转义）；带 `E` / `e` / `B` / `b` / `X` / `x` / `U&` 前缀时
 *   **反斜杠也是转义**（`E'it\'s'`）；
 * - **双引号标识符** `"…"`（`""` 转义）；
 * - **美元引号** `$tag$…$tag$` / `$$…$$`（PG 专有；tag 必须以字母或下划线开头）；
 * - **行注释** `-- …` 与**块注释** `/* … *`（PG 的块注释**可嵌套**）。
 *
 * 切出来的语句**原样保留**（注释、引号内容都不动）—— 它们要被**执行**。
 *
 * ⚠ 仍然**不是**完整的 SQL 词法分析器：不做 `?` 占位符 / 运算符的区分，
 * 也不处理 MySQL 的 `#` 注释与反引号 —— **本仓只支持 SQLite 与 PostgreSQL**。
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let index = 0;

  const flush = (): void => {
    const trimmed = current.trim();
    if (trimmed.length > 0) statements.push(trimmed);
    current = '';
  };

  while (index < sql.length) {
    const ch = sql[index] as string;
    const next = sql[index + 1];

    // —— 行注释 `-- …`（吃到行尾；行尾本身留给下一轮）。
    if (ch === '-' && next === '-') {
      const end = sql.indexOf('\n', index);
      const stop = end === -1 ? sql.length : end;
      current += sql.slice(index, stop);
      index = stop;
      continue;
    }

    // —— 块注释 `/* … *`（**PG 允许嵌套**）。
    if (ch === '/' && next === '*') {
      let depth = 0;
      let scan = index;
      while (scan < sql.length) {
        if (sql[scan] === '/' && sql[scan + 1] === '*') {
          depth += 1;
          scan += 2;
          continue;
        }
        if (sql[scan] === '*' && sql[scan + 1] === '/') {
          depth -= 1;
          scan += 2;
          if (depth === 0) break;
          continue;
        }
        scan += 1;
      }
      const stop = Math.min(scan, sql.length);
      current += sql.slice(index, stop);
      index = stop;
      continue;
    }

    // —— 引号字符串 / 引号标识符。
    if (ch === "'" || ch === '"') {
      const stop = scanQuoted(sql, index, ch, ch === "'" && hasEscapePrefix(sql, index));
      current += sql.slice(index, stop);
      index = stop;
      continue;
    }

    // —— 美元引号 `$tag$ … $tag$`（PG 专有）。
    if (ch === '$') {
      const tag = matchDollarTag(sql, index);
      if (tag !== null) {
        const closing = sql.indexOf(tag, index + tag.length);
        const stop = closing === -1 ? sql.length : closing + tag.length;
        current += sql.slice(index, stop);
        index = stop;
        continue;
      }
    }

    // —— 语句分隔符。
    if (ch === ';') {
      flush();
      index += 1;
      continue;
    }

    current += ch;
    index += 1;
  }
  flush();
  return statements;
}

/**
 * 从 `index` 处的引号开始，扫到**配对的**那个引号之后，返回结束位置。
 *
 * @param backslashEscapes `E'…'` 这类带前缀的字符串里，**反斜杠也是转义**。
 */
function scanQuoted(
  sql: string,
  index: number,
  quote: string,
  backslashEscapes: boolean,
): number {
  let i = index + 1;
  while (i < sql.length) {
    const ch = sql[i];
    if (backslashEscapes && ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quote) {
      // —— `''` 是**转义**（不是结束）。
      if (sql[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  // —— 没闭合：吞到结尾。执行时会让数据库报错 —— **响亮地失败**，不静默。
  return sql.length;
}

/**
 * 这个引号**前面**是不是 `E` / `B` / `X` / `U&` 这类前缀。
 *
 * 带前缀时（`E'…'`）字符串里可以用**反斜杠转义**引号（`E'it\'s'`）——
 * 不认这个就会在 `\'` 处**提前结束**，把后面的内容当语句切开。
 */
function hasEscapePrefix(sql: string, index: number): boolean {
  let i = index - 1;
  // —— `U&'…'`
  if (i >= 1 && sql[i] === '&' && (sql[i - 1] === 'U' || sql[i - 1] === 'u')) {
    if (i - 2 < 0 || !/[A-Za-z0-9_$]/.test(sql[i - 2] ?? ' ')) return true;
    return false;
  }
  // —— `E'…'` / `B'…'` / `X'…'`
  if (i >= 0 && 'EeBbXx'.includes(sql[i] ?? '')) {
    if (i === 0 || !/[A-Za-z0-9_$]/.test(sql[i - 1] ?? ' ')) return true;
  }
  return false;
}

/**
 * `index` 处是不是**美元引号的起始标记**（`$$` 或 `$tag$`）。
 *
 * ⚠ tag 必须以**字母或下划线**开头 → `$1`（占位符）、`$1$` 都不会被误认。
 */
function matchDollarTag(sql: string, index: number): string | null {
  const match = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(index));
  return match ? match[0] : null;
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
   * `schema_migrations` 表**是否存在**。
   *
   * ## 为什么必须单独问一句
   *
   * 「库里没有版本记录」有两种**完全不同**的成因：
   *
   * | 成因 | 表存在吗 | 正确处置 |
   * |---|---|---|
   * | **存量库**：从来没被本系统迁移过（表压根没建） | ❌ 不存在 | 走 **adopt**：只读 diff → 符合才登记 |
   * | **记录被抹掉**：迁移过，但记录被删了 | ✅ 存在（空的） | ❌ **显式失败** —— 那是异常，不是存量库 |
   *
   * 不区分这两者，就会把「记录被抹掉」当成「存量库」而**悄悄接管** ——
   * 正好是这一节要消灭的那种静默。
   *
   * ⚠ 必须在 `listApplied()` **之前**问 ——
   * `listApplied()` 会**建表**（表不存在时先建），问晚了就永远是「存在」。
   */
  migrationTableExists(): Promise<boolean>;
  /**
   * 读出当前库的结构（**只读**）。
   *
   * 只跑 `SELECT` 与 `PRAGMA` —— 「只读 diff」是设计稿 §4.2 的硬要求：
   * 结构不符时**不自动修补**，只出报告。
   */
  introspectSchema(): Promise<SchemaSnapshot>;
  /**
   * 在一个**空的影子**上执行这些迁移，返回影子执行完之后的结构。
   *
   * ## 为什么用影子库而不是解析 SQL
   *
   * 「迁移执行完之后应该是什么样」若靠**解析** `CREATE TABLE` 得到，
   * 就要写一个 SQL 解析器；解析不出来时很容易被当成「结构一致」——
   * 那是最危险的一种静默。影子库让**引擎自己**说出答案。
   *
   * 影子用完即弃，**不得**碰目标库。
   */
  buildExpectedSchema(definitions: readonly MigrationDefinition[]): Promise<SchemaSnapshot>;
  /**
   * 在**互斥区**内执行回调。
   *
   * ## 为什么必须有它（场景 9 —— 多副本并发启动）
   *
   * 迁移的顺序是「**读状态 → 决定要跑什么 → 应用**」。
   * 如果**读状态**发生在**取锁之前**，两个副本会各自读到**同一份过期状态**，
   * 都认为「这些迁移还没跑」，于是**都去应用** ——
   * 第二个副本写 `schema_migrations` 时撞上**主键冲突**，
   * 迁移以错误告终，平台**拒绝启动**。
   * （这不是理论上的：实测会报
   * `duplicate key value violates unique constraint "pg_type_typname_nsp_index"` ——
   * 两个副本同时建同一张表，连 PG 的系统目录都撞了。）
   *
   * → **状态读取必须在锁内**。这条是本接口存在的**唯一理由**。
   *
   * ## 两端的互斥区**不是同一种东西**（这是方言差异，不是风格差异）
   *
   * | | 互斥区 | 事务 |
   * |---|---|---|
   * | SQLite | `BEGIN IMMEDIATE`（**它本身就是写锁**） | 整个批次一个事务 |
   * | PostgreSQL | **会话级** `pg_advisory_lock` | **逐个迁移**提交 |
   *
   * SQLite 侧：互斥区**就是**那个批次事务 —— 取锁即取写锁，
   * 批次内所有 DDL 与登记一起提交或一起回滚。
   * PostgreSQL 侧：互斥区是 advisory lock（盖住**整个批次**），
   * 而每个迁移**各自**一个事务（单个失败只回滚它自己）。
   */
  withLock<T>(fn: () => Promise<T>): Promise<T>;
  /**
   * 执行一批迁移。
   *
   * **必须在 `withLock` 内调用** —— 事务与锁的边界由 driver 自己决定，
   * 但「读状态 → 决定 → 应用」这三步必须在同一个互斥区里。
   * 登记必须与迁移**原子生效**。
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
