import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * **Markdown 表格结构门禁** —— 守住 `AGENTS.md` 的「文档表格单元格内**不得出现 `|`**」。
 *
 * ── 为什么需要这道门禁（2026-12-09 实测发现）─────────────────────────────────────
 *
 * GFM（GitHub 渲染）规定：表格行里**超出表头列数**的单元格会被**直接丢弃**。
 * 而 `|` 在 Markdown 里是单元格分隔符 —— 哪怕它写在**行内代码**里也一样会切分单元格
 * （要写字面量 `|` 必须写成 `\|`）。
 *
 * 于是这一条约定一旦破掉，后果不是「表格看起来歪了」，而是
 * **某一整列的内容在渲染时消失**。实测抓到 4 处：
 *
 * - `docs/guards.md` 的 `npm audit --omit=dev` 行 —— 单元格里的 `||` 把「已知盲区」
 *   与「判据自检」两列**整体挤掉**，判据自检内容在 GitHub 上**看不见**；
 * - `docs/guards.md` 的 `tests/example-secret.test.ts`（B7）、
 *   `tests/unhandled-rejections.test.ts`（B4）—— 多写了一列「落点」，
 *   而表头只有 4 列 → 「判据自检」那一列**被丢弃**；
 * - `docs/access.md` 的 RAGFlow SSO 登出行 —— `eap_sso_logout=keycloak|password`
 *   里的裸 `|` 把最后一列切掉。
 *
 * 三处都在 `docs/guards.md` 里 —— 也就是说，**门禁登记表自己的「判据自检」列曾经整列渲染不出来**，
 * 而仓库里**没有任何门禁**在管这件事（`AGENTS.md` 写了约定，但约定没有守卫）。
 * 这正是 G-7「判据自检普遍缺失」的一个具体实例。
 *
 * ── 本门禁抓不到什么（三个盲区，写在这里留档）────────────────────────────────────
 *
 * 1. **只看列数，不看语义** —— 一张「四列的表头 + 四列的行」但**内容对错了位置**
 *    （比如把「已知盲区」写进「判据自检」列）**抓不到**。
 *    本门禁只保证「没有内容被渲染器吞掉」，不保证「内容放对了列」。
 * 2. **不校验表头与分隔行** —— GFM 的分隔行（`|---|---|`）若列数与表头不符，
 *    整张表**不会**被渲染成表格（会退化成段落）。本门禁把分隔行当作普通行参与列数比对，
 *    所以这种情形**会被列数不一致报出来**，但报出的措辞是「列数不一致」而不是「这不是一张表」。
 * 3. **CI 的文件集是本地的子集** —— `docs/` 下有 6 份**刻意不入库**的对比调研文档
 *    （见 `AGENTS.md` 的提交纪律）。它们在本地会被扫到、在 CI 里不存在。
 *    这个差异的方向是「**本地更严**」，**不会造成假绿**；本门禁不依赖 git 索引，
 *    因此在**没有 `.git` 的环境**（打包、容器里跑测试）同样能工作。
 */
const repo = (rel: string) => fileURLToPath(new URL(`../${rel}`, import.meta.url));

/** 一处表格结构问题。 */
interface TableViolation {
  /** 出问题的文件（相对仓库根）。 */
  file: string;
  /** 出问题的行号（**从 1 开始**，指源码行）。 */
  line: number;
  /** 面向人的说明。 */
  detail: string;
  /** 该行的实际单元格数。 */
  actual: number;
  /** 表头的单元格数。 */
  expected: number;
}

/**
 * 把一行表格切成单元格。
 *
 * **只按未转义的 `|` 切分** —— `\|` 是字面量竖线，不切。
 * （踩过的坑：第一版按所有 `|` 切，把 `docs/guards.md` 里 CEL 那行
 * 的 `\|\|` 误判成多列，报了个不存在的错。）
 */
export function splitTableCells(line: string): string[] {
  let body = line.trim();
  if (body.startsWith('|')) body = body.slice(1);
  if (body.endsWith('|') && !body.endsWith('\\|')) body = body.slice(0, -1);
  const cells: string[] = [];
  let current = '';
  for (let index = 0; index < body.length; index++) {
    if (body[index] === '\\' && body[index + 1] === '|') {
      current += '|';
      index += 1;
      continue;
    }
    if (body[index] === '|') {
      cells.push(current);
      current = '';
      continue;
    }
    current += body[index];
  }
  cells.push(current);
  return cells;
}

/**
 * 扫一份 markdown，找出**列数与表头不一致**的表格行。
 *
 * **围栏代码块（``` 里的内容）不算表格** —— 文档里贴 markdown 示例是常事，
 * 那里面的 `|` 是示例文本，不是表格。
 */
export function scanMarkdownTables(file: string, content: string): TableViolation[] {
  const violations: TableViolation[] = [];
  const lines = content.split('\n');
  let inFence = false;
  let block: string[] = [];
  let blockStart = 0;

  const flush = (): void => {
    if (block.length >= 2) {
      const expected = splitTableCells(block[0]).length;
      for (let index = 1; index < block.length; index++) {
        const actual = splitTableCells(block[index]).length;
        if (actual !== expected) {
          violations.push({
            file,
            line: blockStart + index + 1,
            detail:
              `表格行的单元格数 ${actual} 与表头 ${expected} 不一致 —— ` +
              'GFM 会**丢弃**多出来的单元格，那一列的内容在渲染时**整列消失**。' +
              '单元格里的字面量竖线要写成 `\\|`。',
            actual,
            expected,
          });
        }
      }
    }
    block = [];
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (/^\s*```/.test(line)) {
      flush();
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (line.trim().startsWith('|')) {
      if (block.length === 0) blockStart = index;
      block.push(line);
      continue;
    }
    flush();
  }
  flush();
  return violations;
}

/** 被扫描的文档：仓库根的两个入口文档 + `docs/` 下的全部 markdown。 */
async function listScannedDocs(): Promise<string[]> {
  const docs = await readdir(repo('docs'));
  const files = docs.filter((name) => name.endsWith('.md')).map((name) => `docs/${name}`);
  for (const root of ['AGENTS.md', 'README.md']) {
    try {
      await readFile(repo(root), 'utf8');
      files.push(root);
    } catch {
      // 文件不存在就跳过 —— 不让门禁因为「少一个可选文件」而红。
    }
  }
  return files.sort();
}

describe('Markdown 表格结构门禁', () => {
  it('docs/ 与根入口文档里的表格列数必须与表头一致', async () => {
    const files = await listScannedDocs();
    expect(files.length).toBeGreaterThan(10);
    const violations: TableViolation[] = [];
    for (const file of files) {
      const content = await readFile(repo(file), 'utf8');
      violations.push(...scanMarkdownTables(file, content));
    }
    expect(
      violations.map((v) => `${v.file}:${v.line} ${v.detail}`),
      '文档表格的列数必须与表头一致 —— 多出来的单元格会被渲染器整列丢弃',
    ).toEqual([]);
  });
});

describe('Markdown 表格门禁的判据自检', () => {
  it('能抓住列数比表头多的一行（裸竖线的真实形态）', () => {
    const source = [
      '| 文件 | 覆盖什么 | 已知盲区 | 判据自检 |',
      '| --- | --- | --- | --- |',
      '| `a.test.ts` | 覆盖 | 盲区 | ✅ 自检 |',
      '| `b.test.ts` | 覆盖 | 盲区 | ✅ 自检 | 落点：多写了一列 |',
    ].join('\n');
    const violations = scanMarkdownTables('synthetic.md', source);
    expect(violations).toHaveLength(1);
    expect(violations[0].line).toBe(4);
    expect(violations[0].actual).toBe(5);
    expect(violations[0].expected).toBe(4);
  });

  it('能抓住单元格里的裸竖线（GFM 连行内代码里的竖线也会切分单元格）', () => {
    const source = [
      '| 键 | 取值 |',
      '| --- | --- |',
      '| `eap_sso_logout` | `keycloak|password` |',
    ].join('\n');
    const violations = scanMarkdownTables('synthetic.md', source);
    expect(violations).toHaveLength(1);
    expect(violations[0].actual).toBe(3);
    expect(violations[0].expected).toBe(2);
  });

  it('不误伤：列数一致的表、转义的竖线、围栏代码块里的示例表', () => {
    const source = [
      '| 文件 | 取值 |',
      '| --- | --- |',
      '| `a` | `keycloak\\|password` |',
      '',
      '```markdown',
      '| 文件 | 取值 |',
      '| --- | --- |',
      '| `b` | `keycloak|password` |',
      '```',
    ].join('\n');
    expect(scanMarkdownTables('synthetic.md', source)).toEqual([]);
  });

  it('行号要指对（报错要能让人直接定位到那一行）', () => {
    const source = ['段落一', '段落二', '', '| a | b |', '| --- | --- |', '| 1 | 2 | 3 |'].join('\n');
    const violations = scanMarkdownTables('synthetic.md', source);
    expect(violations).toHaveLength(1);
    expect(violations[0].line).toBe(6);
  });
});
