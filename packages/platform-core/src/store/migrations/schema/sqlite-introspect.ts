/**
 * **SQLite 侧的结构采集**（Batch 1 / B6 设计稿 §4.2 的「只读 schema diff」）。
 *
 * ## 只读
 *
 * 这里只跑 `SELECT` 与 `PRAGMA`（读元数据），**不写任何东西** ——
 * 「只读 diff」是设计稿 §4.2 的硬要求：
 * 结构不符时**不自动修补**，只出报告。
 *
 * ## 为什么排除了两类索引
 *
 * - `sqlite_autoindex_*` —— SQLite 为 `UNIQUE` / `PRIMARY KEY` 自动建的索引，
 *   `sqlite_master.sql` 为 `NULL`，**没有可比的定义**；
 * - 主键索引 —— PG 侧对应的是 `pg_index.indisprimary`，两侧都排除才对称。
 *
 * ## 为什么类型**不做归一**
 *
 * SQLite 的类型是**声明类型**（affinity 规则由引擎自己定）。
 * 影子库与目标库**都是 SQLite**，声明类型逐字相同即可比对 ——
 * 跨引擎归一反而会引入「TEXT 与 VARCHAR 算不算一样」这类无解的争论。
 */
import type { Database } from 'better-sqlite3';
import type { ColumnSpec, IndexSpec, SchemaSnapshot, TableSpec } from './types.js';

/** 迁移记账表 —— **不算**用户结构。 */
export const MIGRATION_TABLE_NAME = 'schema_migrations';

/** 给标识符加引号（表名来自库，不能直接拼进 PRAGMA）。 */
function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** 采集一个 SQLite 库的结构。 */
export function introspectSqliteSchema(db: Database): SchemaSnapshot {
  const tables: Record<string, TableSpec> = {};
  const indexes: Record<string, IndexSpec> = {};

  const tableRows = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as Array<{ name: string }>;

  for (const row of tableRows) {
    const tableName = row.name;
    if (tableName === MIGRATION_TABLE_NAME) continue;
    const columns: Record<string, ColumnSpec> = {};
    const columnRows = db.prepare(`PRAGMA table_info(${quoteIdent(tableName)})`).all() as Array<{
      name: string;
      type: string;
      notnull: number;
    }>;
    for (const column of columnRows) {
      columns[column.name] = {
        name: column.name,
        type: String(column.type ?? '').trim().toUpperCase(),
        nullable: Number(column.notnull) === 0,
      };
    }
    tables[tableName] = { name: tableName, columns };
  }

  const indexRows = db
    .prepare(
      "SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name",
    )
    .all() as Array<{ name: string; tbl_name: string }>;

  for (const row of indexRows) {
    const indexName = row.name;
    const tableName = row.tbl_name;
    if (tableName === MIGRATION_TABLE_NAME) continue;
    const listRows = db.prepare(`PRAGMA index_list(${quoteIdent(tableName)})`).all() as Array<{
      name: string;
      unique: number;
    }>;
    const listEntry = listRows.find((entry) => entry.name === indexName);
    if (!listEntry) continue;
    // `index_xinfo` 里 key=0 的是辅助行（rowid）列，不是索引列。
    const infoRows = db
      .prepare(`PRAGMA index_xinfo(${quoteIdent(indexName)})`)
      .all() as Array<{ name: string | null; desc: number; key: number }>;
    const columns = infoRows
      .filter((info) => info.key === 1 && info.name !== null)
      .map((info) => ({ name: String(info.name), descending: Number(info.desc) === 1 }));
    indexes[indexName] = {
      name: indexName,
      table: tableName,
      unique: Number(listEntry.unique) === 1,
      columns,
    };
  }

  return { tables, indexes };
}
