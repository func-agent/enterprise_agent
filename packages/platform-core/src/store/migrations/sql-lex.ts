/**
 * **SQL 词法**（PostgreSQL 语义）—— **切分器**与 **DML 识别**共用。
 *
 * ## 为什么单独一个模块（2026-12-09 第十四批 · 第四轮独立复核）
 *
 * 第四轮复核查出一条**静默失效**（详见设计稿 §10.9）：
 * 切分器把 PG 词法里**不是**美元引号的 `$` 序列当成美元引号起点 →
 * 未闭合时**吞掉脚本剩余全部内容** → 多条语句被**合并成一条** →
 * 而 DML 守卫只看每条的**第一个关键字** → 合并段之后的
 * `INSERT` / `UPDATE` / `DELETE` **完全不可见** →
 * **改数据的迁移不声明 `dataSafety` 也放行，数据真的被改了**。
 *
 * 根因不只是「切分器写错了」，还有**两套词法各写各的**
 * （切分器一套、剥注释一套）→ 必然漂移。
 * → **一处实现，两处共用**。
 *
 * ## 规则出处（**PG 官方文档**，且逐条用真 PG 验过）
 *
 * | 规则 | 出处 |
 * |---|---|
 * 标识符首字符：字母（**含带音标字母与非拉丁字母**）或下划线 | PG 文档 §4.1.1 |
 * 美元引号的 tag 遵循**未加引号标识符**规则 | PG 文档 §4.1.2.4 |
 * 跟在**关键字或标识符**后面的 `$$` 会被并入前面的标识符（必须用空白隔开） | PG 文档 §4.1.2.4 |
 * **只有** `E'…'`（与 `U&'…'`）里反斜杠是转义；`B'…'` / `X'…'` **不是** | PG 文档 §4.1.2.2 / §4.1.2.5 |
 * `''` / `""` 是**双写转义**（不是结束） | PG 文档 §4.1.2.1 |
 * 块注释**可嵌套** | PG 文档 §4.1.5 |
 */

/** 标识符**首**字符：字母（含带音标字母与非拉丁字母）或下划线。 */
export function isIdentifierStart(ch: string): boolean {
  return ch === '_' || /[\p{L}\p{Nl}]/u.test(ch);
}

/** 标识符**后续**字符：首字符 + 数字 + `$`。 */
export function isIdentifierPart(ch: string): boolean {
  return isIdentifierStart(ch) || /[\p{Nd}$]/u.test(ch);
}

/**
 * `index` 处是不是**美元引号的起始标记**（`$$` 或 `$tag$`）；不是则返回 `null`。
 *
 * ## 两条 PG 规则（少了任何一条都会与 PG 分歧）
 *
 * 1. **tag 遵循未加引号标识符规则** → 首字符是字母/下划线（**Unicode 感知**），
 *    后续可含数字与 `$`；
 * 2. **跟在标识符后面的 `$$` 会被并入那个标识符** → 所以
 *    **前一个字符是标识符字符时，`$$` 不是美元引号的起点**
 *    （PG 文档 §4.1.2.4：`SELECT 1 AS probe$$x` 里 `probe$$x` 是**一个标识符**）。
 *
 * ⚠ 规则 2 取「前一个字符不是标识符字符」这个**保守**判据：
 * PG 的精确规则是「跟在**关键字或标识符**后面」——
 * 数字前面（`1$$x$$`）PG 确实当美元引号，但那种写法 PG 自己会报**语法错误**，
 * 属于**响亮失败**；反过来若误判成美元引号起点，**未闭合时会吞掉脚本剩余全部**
 * ——那是**静默合并**。所以宁可取保守的一边。
 */
export function matchDollarTag(sql: string, index: number): string | null {
  const previous = index > 0 ? sql[index - 1] ?? '' : '';
  if (previous !== '' && isIdentifierPart(previous)) return null;

  const match = /^\$(?<tag>[\p{L}\p{Nl}_][\p{L}\p{Nl}\p{Nd}_$]*)?\$/u.exec(sql.slice(index));
  return match ? match[0] : null;
}

/**
 * 这个引号**前面**是不是带**前缀**、且该前缀**认反斜杠转义**。
 *
 * - `E'…'`（`e'…'` 同理）→ **反斜杠是转义**（PG 文档 §4.1.2.2）；
 * - `U&'…'` → 也是反斜杠转义；
 * - `B'…'` / `X'…'` → **不是**（位串只允许 `0/1`、十六进制位，反斜杠无转义含义，
 *   PG 文档 §4.1.2.5）；普通 `'…'` → 也不是（只认 `''` 双写）。
 *
 * ⚠ 前缀字母的**前一个字符**必须不是标识符字符 ——
 * `caféE'…'` 里 `caféE` 是**一个标识符**，`'…'` 是普通字符串。
 */
export function hasBackslashEscapes(sql: string, index: number): boolean {
  let i = index - 1;
  // —— `U&'…'`
  if (i >= 1 && sql[i] === '&' && (sql[i - 1] === 'U' || sql[i - 1] === 'u')) {
    return i - 2 < 0 || !isIdentifierPart(sql[i - 2] ?? ' ');
  }
  // —— `E'…'`
  if (i >= 0 && (sql[i] === 'E' || sql[i] === 'e')) {
    return i === 0 || !isIdentifierPart(sql[i - 1] ?? ' ');
  }
  return false;
}

/**
 * 从 `index`（**开引号**本身）扫到**配对引号之后**，返回结束位置。
 *
 * 没闭合 → 吞到结尾（由**数据库**报错 —— 响亮地失败，不静默）。
 */
export function scanQuoted(sql: string, index: number): number {
  const quote = sql[index];
  if (quote !== "'" && quote !== '"') return index + 1;
  const backslash = quote === "'" && hasBackslashEscapes(sql, index);
  let i = index + 1;
  while (i < sql.length) {
    const ch = sql[i] as string;
    if (backslash && ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quote) {
      // —— `''` / `""` 是**双写转义**（不是结束）。
      if (sql[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return sql.length;
}

/** 从 `index`（`--` 本身）扫到**行尾**（不含换行），返回结束位置。 */
export function scanLineComment(sql: string, index: number): number {
  const end = sql.indexOf('\n', index);
  return end === -1 ? sql.length : end;
}

/**
 * 从 `index`（`/*` 本身）扫到**配对的** `*` `/`，返回结束位置。
 *
 * ⚠ PG 的块注释**可嵌套**（PG 文档 §4.1.5）→ 必须**计数**，不能找第一个 `*` `/`。
 */
export function scanBlockComment(sql: string, index: number): number {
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
      if (depth === 0) return scan;
      continue;
    }
    scan += 1;
  }
  return sql.length;
}

/**
 * 找出下一个「有意义的东西」的起点，**跳过**注释、字符串字面量与美元引号体。
 *
 * @param index 从这里开始找。
 * @returns 下一个有意义字符的位置；到结尾返回 `sql.length`。
 */
export function skipNoise(sql: string, index: number): number {
  let i = index;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === '-' && sql[i + 1] === '-') {
      i = scanLineComment(sql, i);
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      i = scanBlockComment(sql, i);
      continue;
    }
    if (ch === "'" || ch === '"') {
      i = scanQuoted(sql, i);
      continue;
    }
    if (ch === '$') {
      const tag = matchDollarTag(sql, i);
      if (tag !== null) {
        const closing = sql.indexOf(tag, i + tag.length);
        i = closing === -1 ? sql.length : closing + tag.length;
        continue;
      }
    }
    return i;
  }
  return sql.length;
}

/**
 * 去掉**注释**与**字符串字面量**，留下「代码」。
 *
 * ⚠ **美元引号体保留原样** —— 它是**代码**，里面可能有 DML
 * （`DO $$ BEGIN UPDATE t SET x=1; END $$`）。
 *
 * ⚠ 字符串字面量替换成 `''`（而不是删掉）—— 免得两段代码**粘在一起**
 * 变成另一个关键字的上下文。
 */
export function stripSqlNoise(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i] as string;
    if (ch === '-' && sql[i + 1] === '-') {
      const stop = scanLineComment(sql, i);
      out += ' ';
      i = stop;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      const stop = scanBlockComment(sql, i);
      out += ' ';
      i = stop;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const stop = scanQuoted(sql, i);
      out += ch === "'" ? "''" : '""';
      i = stop;
      continue;
    }
    if (ch === '$') {
      const tag = matchDollarTag(sql, i);
      if (tag !== null) {
        const closing = sql.indexOf(tag, i + tag.length);
        const stop = closing === -1 ? sql.length : closing + tag.length;
        out += sql.slice(i, stop);
        i = stop;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}
