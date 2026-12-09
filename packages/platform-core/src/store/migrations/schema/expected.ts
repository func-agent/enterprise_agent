/**
 * **期望结构**（Batch 1 / B6 设计稿 §4.2 的第 1 步：「只读 schema diff」）。
 *
 * ## 核心做法：**用影子库生成期望结构，而不是解析 SQL**
 *
 * 「迁移执行完之后应该是什么样」有两个来源：
 *
 * | 做法 | 评价 |
 * |---|---|
 * | **解析**迁移脚本里的 `CREATE TABLE` / `CREATE INDEX` | 要写一个 SQL 解析器；解析不出来时**很容易**被当成「结构一致」—— 那是最危险的一种静默 |
 * | **把迁移跑到一个空的影子库上，再读回它的结构** | 期望结构由**引擎自己**产生；解析不出来这件事根本不存在 |
 *
 * → 本实现用**影子库**。
 *
 * ## 为什么影子库要和目标库**同引擎**
 *
 * SQLite 的 `TEXT` 与 PG 的 `TEXT` 不是一回事，PG 的 `JSONB` 在 SQLite 里没有对应物。
 * 影子库与目标库同引擎 → 两边都是引擎归一过的类型，**逐字可比**。
 *
 * ## 影子库放在哪
 *
 * - **SQLite**：内存库（`:memory:`）—— 建完即弃，不落盘。
 * - **PostgreSQL**：**临时 schema**（不是临时 database）——
 *   临时 database 要 `CREATE DATABASE` / `DROP DATABASE`，慢且要额外权限；
 *   临时 schema 便宜得多。
 *
 * ## ⚠ 为什么影子**不走**迁移器的 `runMigrations()`
 *
 * `runMigrations()` 会取**会话级 advisory lock**（`1163155543`）。
 * advisory lock 是**按库**的 —— 影子 schema 与目标库在**同一个库**里，
 * 于是影子会与目标**抢同一把锁** → **自死锁**。
 *
 * → 影子直接**执行脚本**，不登记版本、不取锁。
 * 影子要的只是「DDL 执行后的结构」，不需要迁移记账。
 */
import { randomBytes } from 'node:crypto';
import Database from 'better-sqlite3';
import { Client } from 'pg';
import type { MigrationDefinition } from '../types.js';
import { introspectPostgresSchema } from './pg-introspect.js';
import { introspectSqliteSchema } from './sqlite-introspect.js';
import type { SchemaSnapshot } from './types.js';

/** 给标识符加引号（schema 名是自己生成的，但仍走同一条路径）。 */
function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * 生成 SQLite 的期望结构。
 *
 * @param definitions 要应用的迁移（按序）。
 * @returns 执行完这些迁移之后的结构。
 */
export function buildExpectedSqliteSchema(
  definitions: readonly MigrationDefinition[],
): SchemaSnapshot {
  const db = new Database(':memory:');
  try {
    for (const definition of definitions) {
      db.exec(definition.scripts.sqlite);
      for (const statement of definition.nonTransactional?.sqlite ?? []) db.exec(statement);
    }
    return introspectSqliteSchema(db);
  } finally {
    db.close();
  }
}

/**
 * 生成 PostgreSQL 的期望结构。
 *
 * @param definitions 要应用的迁移（按序）。
 * @param connectionString 目标库连接串 —— 影子 schema 建在**同一个库**里。
 * @returns 执行完这些迁移之后的结构。
 */
export async function buildExpectedPostgresSchema(
  definitions: readonly MigrationDefinition[],
  connectionString: string,
): Promise<SchemaSnapshot> {
  const schemaName = `adopt_expected_${randomBytes(6).toString('hex')}`;
  const admin = new Client({ connectionString });
  await admin.connect();
  let shadow: Client | undefined;
  try {
    await admin.query(`CREATE SCHEMA ${quoteIdent(schemaName)}`);
    // 影子连接把 search_path 指到影子 schema —— 脚本里的建表语句会落在这里。
    shadow = new Client({ connectionString, options: `-c search_path=${schemaName}` });
    await shadow.connect();
    for (const definition of definitions) {
      await shadow.query(definition.scripts.postgres);
      for (const statement of definition.nonTransactional?.postgres ?? []) {
        await shadow.query(statement);
      }
    }
    return await introspectPostgresSchema(shadow, schemaName);
  } finally {
    if (shadow) await shadow.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${quoteIdent(schemaName)} CASCADE`);
    await admin.end();
  }
}
