/**
 * **结构快照与差异的类型**（Batch 1 / B6 设计稿 §4.2 / §4.3）。
 *
 * ## 为什么要有「结构快照」这个概念
 *
 * 存量库接管（adopt）要回答一个问题：
 * **「这个库现在的结构，跟迁移要建出来的结构一样吗？」**
 *
 * 回答它需要两样东西：
 *
 * 1. **期望结构** —— 迁移执行完之后应该是什么样；
 * 2. **实际结构** —— 库里现在是什么样。
 *
 * 两者必须**用同一个引擎采集**才有可比性：
 * SQLite 的 `TEXT` 与 PG 的 `TEXT` 不是一回事，
 * PG 的 `JSONB` 在 SQLite 里根本没有对应物。
 * 所以快照是**按方言**采集的，不做跨引擎归一。
 *
 * ## 快照是**纯数据**，不是句柄
 *
 * `SchemaSnapshot` 只含可 JSON 序列化的普通对象 ——
 * 因为它要进**差异报告**（设计稿 §4.3：机器可读 JSON + 人可读表格）。
 */

/** 一列的结构。 */
export interface ColumnSpec {
  /** 列名。 */
  name: string;
  /** 类型名（**同引擎**采集，不跨引擎归一）。 */
  type: string;
  /** 是否可空。 */
  nullable: boolean;
  /**
   * 默认值（**同引擎**的表达形式）。
   *
   * SQLite 是 DDL 里的字面量文本（`0` / `'[]'`），
   * PG 是引擎重建的表达式（`'[]'::jsonb` / `now()`）——
   * 两边**不互相比较**，只在**同引擎内**比较 ✓。
   *
   * `null` = 没有默认值。
   */
  defaultValue: string | null;
}

/** 一个索引的结构。 */
export interface IndexSpec {
  /** 索引名。 */
  name: string;
  /** 所属表。 */
  table: string;
  /** 是否唯一索引。 */
  unique: boolean;
  /** 索引列与排序方向（设计稿 §4.3 要求含排序方向）。 */
  columns: Array<{ name: string; descending: boolean }>;
}

/** 一张表的结构。 */
export interface TableSpec {
  /** 表名。 */
  name: string;
  /** 列名 → 列结构。 */
  columns: Record<string, ColumnSpec>;
  /**
   * 主键列（**按顺序**）。
   *
   * SQLite 从 `PRAGMA table_info` 的 `pk` 序号还原；
   * PG 从 `key_column_usage` 的 `ordinal_position` 取。
   */
  primaryKey: string[];
  /**
   * UNIQUE 约束 —— 每条是它约束的**列列表（按顺序）**。
   *
   * 按**列列表**而不是约束名比较：
   * SQLite 的 UNIQUE 约束索引名是 `sqlite_autoindex_<表>_<N>`（随结构变），
   * PG 的是 `<表>_<列>_key` —— 名字不可比，列列表可比 ✓。
   */
  uniques: string[][];
}

/** 一个库的结构快照。 */
export interface SchemaSnapshot {
  /** 表名 → 表结构。 */
  tables: Record<string, TableSpec>;
  /** 索引名 → 索引结构。 */
  indexes: Record<string, IndexSpec>;
}

/** 缺一列 / 多一列。 */
export interface ColumnDifference {
  table: string;
  column: string;
}

/** 类型不一致 —— **这一类会导致静默的数据损坏**（设计稿 §4.2）。 */
export interface ColumnTypeDifference {
  table: string;
  column: string;
  expected: string;
  actual: string;
}

/** 可空性不一致。 */
export interface ColumnNullabilityDifference {
  table: string;
  column: string;
  expected: boolean;
  actual: boolean;
}

/** 默认值不一致。 */
export interface ColumnDefaultDifference {
  table: string;
  column: string;
  expected: string | null;
  actual: string | null;
}

/** 主键不一致。 */
export interface PrimaryKeyDifference {
  table: string;
  expected: string[];
  actual: string[];
}

/** UNIQUE 约束不一致。 */
export interface UniqueDifference {
  table: string;
  expected: string[][];
  actual: string[][];
}

/** 缺一个索引 / 多一个索引。 */
export interface IndexDifference {
  table: string;
  index: string;
}

/** 索引定义不一致（列 / 顺序 / 排序方向 / 唯一性）。 */
export interface IndexDefinitionDifference {
  table: string;
  index: string;
  /** 人可读的两边定义。 */
  expected: string;
  actual: string;
}

/**
 * 两份快照的差异。
 *
 * **每一类都要能被机器消费**（设计稿 §4.3）：
 * 「哪张表缺哪列、哪个索引缺失、类型对不上」。
 */
export interface SchemaDiff {
  /** 期望有、实际没有的表。 */
  tablesMissing: string[];
  /** 实际有、期望没有的表。 */
  tablesExtra: string[];
  /** 期望有、实际没有的列。 */
  columnsMissing: ColumnDifference[];
  /** 实际有、期望没有的列。 */
  columnsExtra: ColumnDifference[];
  /** 类型不一致的列。 */
  columnTypeMismatch: ColumnTypeDifference[];
  /** 可空性不一致的列。 */
  columnNullabilityMismatch: ColumnNullabilityDifference[];
  /** 默认值不一致的列。 */
  columnDefaultMismatch: ColumnDefaultDifference[];
  /** 主键不一致的表。 */
  primaryKeyMismatch: PrimaryKeyDifference[];
  /** UNIQUE 约束不一致的表。 */
  uniqueMismatch: UniqueDifference[];
  /** 期望有、实际没有的索引。 */
  indexesMissing: IndexDifference[];
  /** 实际有、期望没有的索引。 */
  indexesExtra: IndexDifference[];
  /** 定义不一致的索引。 */
  indexDefinitionMismatch: IndexDefinitionDifference[];
}

/** 差异的**分类计数**（给人看的一行摘要）。 */
export interface SchemaDiffSummary {
  tablesMissing: number;
  tablesExtra: number;
  columnsMissing: number;
  columnsExtra: number;
  columnTypeMismatch: number;
  columnNullabilityMismatch: number;
  columnDefaultMismatch: number;
  primaryKeyMismatch: number;
  uniqueMismatch: number;
  indexesMissing: number;
  indexesExtra: number;
  indexDefinitionMismatch: number;
  /** 合计。 */
  total: number;
}
