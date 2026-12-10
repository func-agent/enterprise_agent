/**
 * **门控契约文档的守卫**（Batch 2 / C2）。
 *
 * `docs/gating-contract.md` 是「哪些门控在哪些路径上必须存在」的权威表格。
 * 这类文档最常见的失效方式不是写错，而是**写完就烂掉**：
 * 表格里说某条门控有测试，过几个月那个测试被删了 / 改名了，文档还在；
 * 或者新增了一条路径，忘了在矩阵里加一行 —— **空格子没人看**。
 *
 * 所以这里把文档变成**可机检**的：
 *
 * 1. 矩阵**没有空格子**；
 * 2. 每格的状态词在约定集合内（必须 / 不适用 / 弱 / 会话可选 / 外部自管 / 当前缺口）；
 * 3. 每条「**必须**」的门控**都引用了测试文件，且该文件真实存在**；
 * 4. 文档里出现的**每一个** `tests/*.test.ts` 路径都真实存在；
 * 5. 矩阵的行列数与表头一致（不多不少）。
 *
 * 判据自检：**正反成对** —— 既扫真实文档，又用构造出来的矩阵证明
 * 「空格子」「引用不存在的测试」「状态词写错」都会被抓住。
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const DOC_PATH = 'docs/gating-contract.md';

/** 矩阵所在小节的标题前缀。 */
const MATRIX_SECTION = '## 2. 门控矩阵';

/** 允许的状态词。`不适用` 与 `当前缺口` 是一等公民（路线图原文）。 */
const ALLOWED_STATUS = ['必须', '不适用', '弱', '会话可选', '外部自管', '当前缺口'];
const EXPECTED_MATRIX_PATHS = ['工作流节点执行', '工具调用读', '工具调用写', '知识检索', '出站调用'];

const repo = (rel: string) => fileURLToPath(new URL(`../${rel}`, import.meta.url));

interface MatrixCell {
  /** 行（执行路径）。 */
  path: string;
  /** 列（门控类别）。 */
  category: string;
  /** 状态词。 */
  status: string;
  /** 格子里引用的测试文件。 */
  tests: string[];
  /** 格子原文（出错时给上下文）。 */
  raw: string;
}

/** 取矩阵小节的原文。 */
function matrixSection(markdown: string): string {
  const start = markdown.indexOf(MATRIX_SECTION);
  if (start < 0) return '';
  const rest = markdown.slice(start + MATRIX_SECTION.length);
  const end = rest.search(/\n##\s/);
  return end < 0 ? rest : rest.slice(0, end);
}

/** 解析矩阵小节里的表格。 */
function parseMatrix(markdown: string): { header: string[]; cells: MatrixCell[] } {
  const section = matrixSection(markdown);
  const rows = section
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('|') && line.endsWith('|'));
  if (rows.length < 3) return { header: [], cells: [] };
  const splitRow = (row: string) =>
    row
      .slice(1, -1)
      .split('|')
      .map((cell) => cell.trim());
  const header = splitRow(rows[0]!);
  const body = rows.slice(2).filter((row) => !/^\|[\s|:-]+$/.test(row));
  const cells: MatrixCell[] = [];
  for (const row of body) {
    const parts = splitRow(row);
    const path = parts[0] ?? '';
    for (let i = 1; i < parts.length; i++) {
      const raw = parts[i] ?? '';
      const status = (raw.split('·')[0] ?? '').trim();
      // 含 `*` 的 glob 不是具体文件引用，不计入「必须」格子的测试证据。
      const tests = [...raw.matchAll(/`(tests\/[^`]*?\.test\.ts)`/g)]
        .map((m) => m[1]!)
        .filter((file) => !file.includes('*'));
      cells.push({ path, category: header[i] ?? `列${i}`, status, tests, raw });
    }
  }
  return { header, cells };
}

function findPathProblems(cells: MatrixCell[]): string[] {
  const actual = [...new Set(cells.map((cell) => cell.path))];
  return [
    ...EXPECTED_MATRIX_PATHS.filter((path) => !actual.includes(path)).map((path) => `缺少路径：${path}`),
    ...actual.filter((path) => !EXPECTED_MATRIX_PATHS.includes(path)).map((path) => `未知路径：${path}`),
  ];
}

/** 空格子（既没有状态词也没有内容）。 */
function findEmptyCells(cells: MatrixCell[]): string[] {
  return cells
    .filter((cell) => cell.raw.trim() === '' || cell.status === '')
    .map((cell) => `${cell.path} × ${cell.category}`);
}

/** 状态词不在约定集合内的格子。 */
function findBadStatus(cells: MatrixCell[]): string[] {
  return cells
    .filter((cell) => cell.raw.trim() !== '' && !ALLOWED_STATUS.includes(cell.status))
    .map((cell) => `${cell.path} × ${cell.category} → "${cell.status}"`);
}

/** 「必须」却没有引用测试的格子。 */
function findMissingTestReference(cells: MatrixCell[]): string[] {
  return cells
    .filter((cell) => cell.status === '必须' && cell.tests.length === 0)
    .map((cell) => `${cell.path} × ${cell.category}`);
}

/** 引用了不存在的测试文件。 */
function findNonexistentTests(cells: MatrixCell[]): string[] {
  const missing: string[] = [];
  for (const cell of cells) {
    for (const file of cell.tests) {
      if (!existsSync(repo(file))) missing.push(`${cell.path} × ${cell.category} → ${file}`);
    }
  }
  return missing;
}

/**
 * 文档里引用但磁盘上没有的测试文件（不限矩阵，含全文）。
 *
 * **含 `*` 的 glob 不算文件引用** —— `tests/*.test.ts` 是散文里的通配写法，
 * 不是「某个具体文件」的引用，拿它去查磁盘必然失败。
 * 具体路径（不含 `*`）才必须真实存在。
 */
function findDanglingTestPaths(markdown: string): string[] {
  const missing = new Set<string>();
  for (const m of markdown.matchAll(/`(tests\/[^`]*?\.test\.ts)`/g)) {
    if (m[1]!.includes('*')) continue;
    if (!existsSync(repo(m[1]!))) missing.add(m[1]!);
  }
  return [...missing];
}

describe('门控契约文档（C2）', () => {
  const markdown = readFileSync(repo(DOC_PATH), 'utf8');
  const { header, cells } = parseMatrix(markdown);

  it('矩阵小节存在，且行列数与表头一致', () => {
    expect(matrixSection(markdown)).not.toBe('');
    expect(header.length).toBeGreaterThan(2);
    expect(cells.length).toBeGreaterThan(0);
    // 每行的格子数必须等于表头列数 —— 少一列就是「新增了门控类别但忘了补格子」。
    const perRow = new Map<string, number>();
    for (const cell of cells) perRow.set(cell.path, (perRow.get(cell.path) ?? 0) + 1);
    for (const [path, count] of perRow) {
      expect(`${path}:${count}`).toBe(`${path}:${header.length - 1}`);
    }
  });

  it('矩阵路径恰好是约定的五条，不能用门控内容冒充路径名', () => {
    expect(findPathProblems(cells)).toEqual([]);
  });

  it('反向对照：缺路径或用门控内容冒充路径名都会被抓住', () => {
    const synthetic = [
      '## 2. 门控矩阵',
      '',
      '| 路径 | 工具权限 |',
      '| --- | --- |',
      '| 工作流节点执行 | 必须 · 测试 `tests/policy.test.ts` |',
      '| 必须 · 实现 `packages/gateway/src/policy/engine.ts` · 测试 `tests/policy.test.ts` | 不适用 · 原因 |',
    ].join('\n');
    const { cells: fake } = parseMatrix(synthetic);
    expect(findPathProblems(fake)).toEqual([
      '缺少路径：工具调用读',
      '缺少路径：工具调用写',
      '缺少路径：知识检索',
      '缺少路径：出站调用',
      '未知路径：必须 · 实现 `packages/gateway/src/policy/engine.ts` · 测试 `tests/policy.test.ts`',
    ]);
  });

  it('矩阵里没有空格子', () => {
    expect(findEmptyCells(cells)).toEqual([]);
  });

  it('每格的状态词都在约定集合内', () => {
    expect(findBadStatus(cells)).toEqual([]);
  });

  it('每条「必须」的门控都引用了测试文件，且该文件真实存在', () => {
    expect(findMissingTestReference(cells)).toEqual([]);
    expect(findNonexistentTests(cells)).toEqual([]);
  });

  it('文档里引用的每一个测试文件都真实存在', () => {
    expect(findDanglingTestPaths(markdown)).toEqual([]);
  });

  it('反向对照：空格子 / 错状态词 / 引用不存在的测试都必须被抓到', () => {
    const synthetic = [
      '## 2. 门控矩阵',
      '',
      '| 路径 | 工具权限 |',
      '| --- | --- |',
      '| 工作流节点执行 | 必须 · 测试 `tests/policy.test.ts` |',
      '| 工具调用写 |  |',
      '| 知识检索 | 大概要管 |',
      '| 出站调用 | 必须 · 测试 `tests/does-not-exist.test.ts` |',
    ].join('\n');
    const { cells: fake } = parseMatrix(synthetic);
    expect(findEmptyCells(fake)).toEqual(['工具调用写 × 工具权限']);
    expect(findBadStatus(fake)).toEqual(['知识检索 × 工具权限 → "大概要管"']);
    expect(findMissingTestReference(fake)).toEqual([]);
    expect(findNonexistentTests(fake)).toEqual(['出站调用 × 工具权限 → tests/does-not-exist.test.ts']);
  });

  it('反向对照：glob 写法不算文件引用（否则散文里的通配写法会被误判）', () => {
    const synthetic = '引用 `tests/*.test.ts` 这种通配写法不算引用具体文件';
    expect(findDanglingTestPaths(synthetic)).toEqual([]);
    expect(findDanglingTestPaths('引用 `tests/not-here.test.ts`')).toEqual(['tests/not-here.test.ts']);
  });

  it('反向对照：把「必须」改成不带测试的写法必须被抓到', () => {
    const synthetic = [
      '## 2. 门控矩阵',
      '',
      '| 路径 | 工具权限 |',
      '| --- | --- |',
      '| 工作流节点执行 | 必须 · 实现 `packages/gateway/src/policy/engine.ts` |',
    ].join('\n');
    const { cells: fake } = parseMatrix(synthetic);
    expect(findMissingTestReference(fake)).toEqual(['工作流节点执行 × 工具权限']);
  });
});
