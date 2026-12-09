/**
 * **结构 diff**（Batch 1 / B6 设计稿 §4.2 / §4.3）—— **纯函数**。
 *
 * ## 它回答什么
 *
 * > 「这个库现在的结构，跟迁移要建出来的结构一样吗？」
 *
 * ## 为什么**只比**、**不补**
 *
 * 设计稿 §4.2 的核心论证：`IF NOT EXISTS` 会把「缺一列」「多一列」「类型不对」
 * 「缺一个索引」全部变成「不报错」—— 而这四种情况的**正确处置完全不同**：
 *
 * - 缺列 → 要补；
 * - 多列 → 要确认无害；
 * - **类型不对 → 可能要数据转换**（不转就是**静默的数据损坏**）；
 * - 缺索引 → 影响性能。
 *
 * 所以本模块只**如实报告**，**绝不自动修补**。
 *
 * ## 为什么是**纯函数**
 *
 * 与 `plan.ts` 同一个理由：**判定要能被单测穷举**。
 * 采集结构要碰 IO（两端各一份），但「比对」这一步必须能离线穷举 ——
 * 缺列、多列、类型错、可空性错、索引缺、索引定义错…… 逐条构造太容易漏。
 */
import type {
  ColumnDifference,
  ColumnNullabilityDifference,
  ColumnTypeDifference,
  IndexDefinitionDifference,
  IndexDifference,
  IndexSpec,
  SchemaDiff,
  SchemaDiffSummary,
  SchemaSnapshot,
} from './types.js';

/** 把索引结构渲染成一行可读文本（用于差异报告）。 */
export function describeIndex(spec: IndexSpec): string {
  const columns = spec.columns
    .map((column) => `${column.name}${column.descending ? ' DESC' : ''}`)
    .join(', ');
  return `${spec.table}(${columns})${spec.unique ? ' UNIQUE' : ''}`;
}

/**
 * 比对两份结构快照。
 *
 * **比较的是「同名表的同名列」** —— 表本身缺失时不报列的差异
 * （表都没有了，再逐列报一遍是噪音）。
 *
 * @param expected 期望结构（迁移执行后应该是什么样）。
 * @param actual 实际结构（库里现在是什么样）。
 * @returns 差异（**空数组 = 完全一致**）。
 */
export function diffSchemas(expected: SchemaSnapshot, actual: SchemaSnapshot): SchemaDiff {
  const diff: SchemaDiff = {
    tablesMissing: [],
    tablesExtra: [],
    columnsMissing: [],
    columnsExtra: [],
    columnTypeMismatch: [],
    columnNullabilityMismatch: [],
    columnDefaultMismatch: [],
    primaryKeyMismatch: [],
    uniqueMismatch: [],
    indexesMissing: [],
    indexesExtra: [],
    indexDefinitionMismatch: [],
  };

  for (const tableName of Object.keys(expected.tables)) {
    if (!(tableName in actual.tables)) diff.tablesMissing.push(tableName);
  }
  for (const tableName of Object.keys(actual.tables)) {
    if (!(tableName in expected.tables)) diff.tablesExtra.push(tableName);
  }

  for (const [tableName, expectedTable] of Object.entries(expected.tables)) {
    const actualTable = actual.tables[tableName];
    if (!actualTable) continue;

    for (const [columnName, expectedColumn] of Object.entries(expectedTable.columns)) {
      const actualColumn = actualTable.columns[columnName];
      if (!actualColumn) {
        diff.columnsMissing.push({ table: tableName, column: columnName });
        continue;
      }
      if (expectedColumn.type !== actualColumn.type) {
        diff.columnTypeMismatch.push({
          table: tableName,
          column: columnName,
          expected: expectedColumn.type,
          actual: actualColumn.type,
        });
      }
      if (expectedColumn.nullable !== actualColumn.nullable) {
        diff.columnNullabilityMismatch.push({
          table: tableName,
          column: columnName,
          expected: expectedColumn.nullable,
          actual: actualColumn.nullable,
        });
      }
      if (expectedColumn.defaultValue !== actualColumn.defaultValue) {
        diff.columnDefaultMismatch.push({
          table: tableName,
          column: columnName,
          expected: expectedColumn.defaultValue,
          actual: actualColumn.defaultValue,
        });
      }
    }

    for (const columnName of Object.keys(actualTable.columns)) {
      if (!(columnName in expectedTable.columns)) {
        diff.columnsExtra.push({ table: tableName, column: columnName });
      }
    }

    // —— 主键：按**列列表**比较（名字不可比，顺序可比）。
    if (expectedTable.primaryKey.join(',') !== actualTable.primaryKey.join(',')) {
      diff.primaryKeyMismatch.push({
        table: tableName,
        expected: expectedTable.primaryKey,
        actual: actualTable.primaryKey,
      });
    }

    // —— UNIQUE：按**列列表集合**比较（约束名不可比 —— SQLite 是
    //    `sqlite_autoindex_<表>_<N>`，PG 是 `<表>_<列>_key`）。
    const expectedUniques = expectedTable.uniques.map((columns) => columns.join(',')).sort();
    const actualUniques = actualTable.uniques.map((columns) => columns.join(',')).sort();
    if (expectedUniques.join('|') !== actualUniques.join('|')) {
      diff.uniqueMismatch.push({
        table: tableName,
        expected: expectedTable.uniques,
        actual: actualTable.uniques,
      });
    }
  }

  for (const [indexName, expectedIndex] of Object.entries(expected.indexes)) {
    const actualIndex = actual.indexes[indexName];
    if (!actualIndex) {
      diff.indexesMissing.push({ table: expectedIndex.table, index: indexName });
      continue;
    }
    const expectedText = describeIndex(expectedIndex);
    const actualText = describeIndex(actualIndex);
    if (expectedText !== actualText) {
      diff.indexDefinitionMismatch.push({
        table: expectedIndex.table,
        index: indexName,
        expected: expectedText,
        actual: actualText,
      });
    }
  }
  for (const [indexName, actualIndex] of Object.entries(actual.indexes)) {
    if (!(indexName in expected.indexes)) {
      diff.indexesExtra.push({ table: actualIndex.table, index: indexName });
    }
  }

  return diff;
}

/** 差异是否**完全为空**（= 结构完全符合）。 */
export function isEmptyDiff(diff: SchemaDiff): boolean {
  return summarizeDiff(diff).total === 0;
}

/** 差异的分类计数。 */
export function summarizeDiff(diff: SchemaDiff): SchemaDiffSummary {
  const summary: SchemaDiffSummary = {
    tablesMissing: diff.tablesMissing.length,
    tablesExtra: diff.tablesExtra.length,
    columnsMissing: diff.columnsMissing.length,
    columnsExtra: diff.columnsExtra.length,
    columnTypeMismatch: diff.columnTypeMismatch.length,
    columnNullabilityMismatch: diff.columnNullabilityMismatch.length,
    columnDefaultMismatch: diff.columnDefaultMismatch.length,
    primaryKeyMismatch: diff.primaryKeyMismatch.length,
    uniqueMismatch: diff.uniqueMismatch.length,
    indexesMissing: diff.indexesMissing.length,
    indexesExtra: diff.indexesExtra.length,
    indexDefinitionMismatch: diff.indexDefinitionMismatch.length,
    total: 0,
  };
  summary.total =
    summary.tablesMissing +
    summary.tablesExtra +
    summary.columnsMissing +
    summary.columnsExtra +
    summary.columnTypeMismatch +
    summary.columnNullabilityMismatch +
    summary.columnDefaultMismatch +
    summary.primaryKeyMismatch +
    summary.uniqueMismatch +
    summary.indexesMissing +
    summary.indexesExtra +
    summary.indexDefinitionMismatch;
  return summary;
}

/** 差异报告里各小节的**标题**（顺序固定，便于逐条比对）。 */
const REPORT_SECTIONS: ReadonlyArray<{
  key: keyof SchemaDiffSummary;
  title: string;
  lines: (diff: SchemaDiff) => string[];
}> = [
  { key: 'tablesMissing', title: '缺失的表', lines: (d) => d.tablesMissing.map((t) => `  表 ${t}`) },
  { key: 'tablesExtra', title: '多余的表', lines: (d) => d.tablesExtra.map((t) => `  表 ${t}`) },
  {
    key: 'columnsMissing',
    title: '缺失的列',
    lines: (d) => d.columnsMissing.map((c) => `  表 ${c.table} 的列 ${c.column}`),
  },
  {
    key: 'columnsExtra',
    title: '多余的列',
    lines: (d) => d.columnsExtra.map((c) => `  表 ${c.table} 的列 ${c.column}`),
  },
  {
    key: 'columnTypeMismatch',
    title: '类型不一致的列（可能造成静默的数据损坏）',
    lines: (d) =>
      d.columnTypeMismatch.map((c) => `  表 ${c.table} 的列 ${c.column}：期望 ${c.expected}，实际 ${c.actual}`),
  },
  {
    key: 'columnNullabilityMismatch',
    title: '可空性不一致的列',
    lines: (d) =>
      d.columnNullabilityMismatch.map(
        (c) => `  表 ${c.table} 的列 ${c.column}：期望 ${c.expected ? '可空' : '非空'}，实际 ${c.actual ? '可空' : '非空'}`,
      ),
  },
  {
    key: 'columnDefaultMismatch',
    title: '默认值不一致的列',
    lines: (d) =>
      d.columnDefaultMismatch.map(
        (c) =>
          `  表 ${c.table} 的列 ${c.column}：期望 ${
            c.expected === null ? '（无默认值）' : c.expected
          }，实际 ${c.actual === null ? '（无默认值）' : c.actual}`,
      ),
  },
  {
    key: 'primaryKeyMismatch',
    title: '主键不一致的表',
    lines: (d) =>
      d.primaryKeyMismatch.map(
        (t) => `  表 ${t.table}：期望 (${t.expected.join(', ')})，实际 (${t.actual.join(', ')})`,
      ),
  },
  {
    key: 'uniqueMismatch',
    title: 'UNIQUE 约束不一致的表',
    lines: (d) =>
      d.uniqueMismatch.map(
        (t) =>
          `  表 ${t.table}：期望 [${t.expected
            .map((columns) => `(${columns.join(', ')})`)
            .join(', ')}]，实际 [${t.actual
            .map((columns) => `(${columns.join(', ')})`)
            .join(', ')}]`,
      ),
  },
  {
    key: 'indexesMissing',
    title: '缺失的索引',
    lines: (d) => d.indexesMissing.map((i) => `  表 ${i.table} 的索引 ${i.index}`),
  },
  {
    key: 'indexesExtra',
    title: '多余的索引',
    lines: (d) => d.indexesExtra.map((i) => `  表 ${i.table} 的索引 ${i.index}`),
  },
  {
    key: 'indexDefinitionMismatch',
    title: '定义不一致的索引',
    lines: (d) =>
      d.indexDefinitionMismatch.map(
        (i) => `  表 ${i.table} 的索引 ${i.index}：期望 ${i.expected}，实际 ${i.actual}`,
      ),
  },
];

/**
 * 把差异渲染成**人可读**的报告（设计稿 §4.3 要求「JSON + 人可读表格」两样都有）。
 *
 * 空差异返回一句话（而不是一张空表）—— 报告被贴进工单时，
 * 「无差异」比一张空表更不容易被误读。
 */
export function formatDiffReport(diff: SchemaDiff): string {
  const summary = summarizeDiff(diff);
  if (summary.total === 0) return '结构完全符合：没有任何差异。';

  const lines: string[] = [`结构差异报告（共 ${summary.total} 处）：`];
  for (const section of REPORT_SECTIONS) {
    const count = summary[section.key];
    if (count === 0) continue;
    lines.push(`${section.title}（${count}）：`);
    lines.push(...section.lines(diff));
  }
  lines.push('');
  lines.push(
    '这些差异**不会**被自动修补 —— 缺列要补、多列要确认无害、类型不对可能要数据转换、' +
      '缺索引影响性能，四者的处置完全不同。请据此新增一条显式的修补迁移，或重建库。',
  );
  return lines.join('\n');
}
