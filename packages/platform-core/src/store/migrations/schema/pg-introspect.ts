/**
 * **PostgreSQL 侧的结构采集**（Batch 1 / B6 设计稿 §4.2 的「只读 schema diff」）。
 *
 * ## 只读
 *
 * 这里只跑 `SELECT`（查 `information_schema` 与系统目录），**不写任何东西** ——
 * 「只读 diff」是设计稿 §4.2 的硬要求。
 *
 * ## 为什么要指定 `schemaName`
 *
 * 影子库（生成期望结构）与目标库**可能在不同的 schema** 里 ——
 * 影子用**临时 schema**，目标在 `public`。
 * 不指定 schema 就会把「表在哪个 schema」也算成差异，那是**噪音**。
 *
 * ## 索引方向怎么取
 *
 * `pg_index.indoption` 的**第 0 位**表示 DESC（`indoption[ord-1] & 1`）。
 * `indoption` 与 `indkey` 都是 **0 基**的 `int2vector`，
 * 而 `unnest(...) WITH ORDINALITY` 的 `ord` 是 **1 基** —— 换算时别搞反。
 *
 * ## 为什么排除主键索引
 *
 * PG 的主键索引（`tenants_pkey`）是**系统生成的名字**；
 * SQLite 侧对应的是 `sqlite_autoindex_*`（没有可比的定义）。
 * 两侧都排除，比较才对称。
 */
import type { Pool, PoolClient } from 'pg';
import type { ColumnSpec, IndexSpec, SchemaSnapshot, TableSpec } from './types.js';
import { MIGRATION_TABLE_NAME } from './sqlite-introspect.js';

/** 能跑查询的东西（Pool 或 PoolClient 都行）。 */
export type QueryRunner = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/** 采集一个 PG schema 的结构。 */
export async function introspectPostgresSchema(
  runner: QueryRunner,
  schemaName: string,
): Promise<SchemaSnapshot> {
  const tables: Record<string, TableSpec> = {};
  const indexes: Record<string, IndexSpec> = {};

  const tableResult = await runner.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name",
    [schemaName],
  );
  const columnResult = await runner.query(
    'SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = $1 ORDER BY table_name, ordinal_position',
    [schemaName],
  );

  // 主键 / UNIQUE 约束：`table_constraints` 给约束类型，
  // `key_column_usage` 给**被约束的列**（`ordinal_position` 是它在约束里的次序）。
  const constraintResult = await runner.query(
    `SELECT tc.table_name, tc.constraint_type, kcu.column_name, kcu.ordinal_position
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON kcu.constraint_name = tc.constraint_name
        AND kcu.constraint_schema = tc.constraint_schema
      WHERE tc.table_schema = $1
        AND tc.constraint_type IN ('PRIMARY KEY', 'UNIQUE')
      ORDER BY tc.table_name, tc.constraint_name, kcu.ordinal_position`,
    [schemaName],
  );

  const columnsByTable = new Map<string, Record<string, ColumnSpec>>();
  for (const row of columnResult.rows) {
    const tableName = String(row.table_name);
    if (tableName === MIGRATION_TABLE_NAME) continue;
    let columns = columnsByTable.get(tableName);
    if (!columns) {
      columns = {};
      columnsByTable.set(tableName, columns);
    }
    columns[String(row.column_name)] = {
      name: String(row.column_name),
      type: String(row.data_type).trim().toLowerCase(),
      nullable: String(row.is_nullable).toUpperCase() === 'YES',
      // PG 的 `column_default` 是**引擎重建的表达式**（`'[]'::jsonb` / `now()`）——
      // 只在**同引擎内**比较，不跨引擎归一 ✓。
      defaultValue: row.column_default === null ? null : String(row.column_default),
    };
  }

  // 主键 / UNIQUE：按约束分组（约束**名字**不可比，列列表可比）。
  const primaryKeys = new Map<string, string[]>();
  const uniques = new Map<string, string[][]>();
  const uniqueColumns = new Map<string, string[]>();
  for (const row of constraintResult.rows) {
    const tableName = String(row.table_name);
    if (tableName === MIGRATION_TABLE_NAME) continue;
    const constraintName = `${tableName}::${String(row.constraint_name ?? '')}`;
    const columnName = String(row.column_name);
    if (String(row.constraint_type) === 'PRIMARY KEY') {
      const list = primaryKeys.get(tableName) ?? [];
      list.push(columnName);
      primaryKeys.set(tableName, list);
      continue;
    }
    const list = uniqueColumns.get(constraintName) ?? [];
    list.push(columnName);
    uniqueColumns.set(constraintName, list);
  }
  for (const [constraintName, columnsOfConstraint] of uniqueColumns) {
    const tableName = constraintName.split('::')[0]!;
    const list = uniques.get(tableName) ?? [];
    list.push(columnsOfConstraint);
    uniques.set(tableName, list);
  }

  for (const row of tableResult.rows) {
    const tableName = String(row.table_name);
    if (tableName === MIGRATION_TABLE_NAME) continue;
    tables[tableName] = {
      name: tableName,
      columns: columnsByTable.get(tableName) ?? {},
      primaryKey: primaryKeys.get(tableName) ?? [],
      uniques: uniques.get(tableName) ?? [],
    };
  }

  const indexResult = await runner.query(
    `SELECT i.relname AS index_name,
            t.relname AS table_name,
            ix.indisunique AS is_unique,
            a.attname AS column_name,
            k.ord AS ordinal,
            (ix.indoption[k.ord - 1] & 1) = 1 AS descending
       FROM pg_index ix
       JOIN pg_class i ON i.oid = ix.indexrelid
       JOIN pg_class t ON t.oid = ix.indrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
       JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord) ON TRUE
       JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
      WHERE n.nspname = $1
        AND NOT ix.indisprimary
        AND k.ord <= ix.indnkeyatts
      ORDER BY i.relname, k.ord`,
    [schemaName],
  );

  const columnsByIndex = new Map<string, IndexSpec>();
  for (const row of indexResult.rows) {
    const indexName = String(row.index_name);
    const tableName = String(row.table_name);
    if (tableName === MIGRATION_TABLE_NAME) continue;
    let spec = columnsByIndex.get(indexName);
    if (!spec) {
      spec = { name: indexName, table: tableName, unique: row.is_unique === true, columns: [] };
      columnsByIndex.set(indexName, spec);
    }
    spec.columns.push({
      name: String(row.column_name),
      descending: row.descending === true,
    });
  }
  for (const [indexName, spec] of columnsByIndex) indexes[indexName] = spec;

  return { tables, indexes };
}
