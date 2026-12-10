/**
 * **SQL 语句切分**的契约测试（纯逻辑，不碰库）。
 *
 * ## 这条切分器为什么存在
 *
 * 两端 driver **执行**迁移脚本时走的就是 `splitSqlStatements()`。
 * 朴素切分（`sql.split(';')`）会把**引号里的分号**也当成语句分隔符 →
 * 带触发器函数 / 带分号字符串的迁移**根本写不了**（2026-12-09 第十三批换掉）。
 *
 * 失败方向是**响亮**的（`execution_failed` → 版本记录**不登记** → 事务回滚），
 * **不是静默损坏** —— 但「写不了」本身也是能力缺失。
 */
import { describe, expect, it } from 'vitest';
import { splitSqlStatements } from '../packages/platform-core/src/store/migrations/driver.js';
import { SQL as POSTGRES_SQL } from '../packages/platform-core/src/store/migrations/0001_baseline/postgres.js';
import { SQL as SQLITE_SQL } from '../packages/platform-core/src/store/migrations/0001_baseline/sqlite.js';

describe('SQL 语句切分（认引号）', () => {
  it('普通 DDL → 按 `;` 切开', () => {
    expect(splitSqlStatements('CREATE TABLE t (a TEXT);\nCREATE INDEX i ON t(a);')).toEqual([
      'CREATE TABLE t (a TEXT)',
      'CREATE INDEX i ON t(a)',
    ]);
  });

  it('**字符串里带分号** → 不切（1 段）', () => {
    // —— 朴素切分会切成 2 段，两段都是语法不完整的。
    expect(splitSqlStatements("CREATE TABLE t (a TEXT DEFAULT 'x;y');")).toEqual([
      "CREATE TABLE t (a TEXT DEFAULT 'x;y')",
    ]);
  });

  it('`E\'…\'` 里**反斜杠转义**的引号 → 不切', () => {
    // —— `E'it\'s; fine'` 里的 `\'` 不是结束引号。
    expect(splitSqlStatements("INSERT INTO t VALUES (E'it\\'s; fine');")).toEqual([
      "INSERT INTO t VALUES (E'it\\'s; fine')",
    ]);
  });

  it('**美元引号**函数体 → 不切（里面的分号不算）', () => {
    const sql =
      'CREATE FUNCTION f() RETURNS void AS $$ BEGIN UPDATE t SET x=1; END $$ LANGUAGE plpgsql;';
    expect(splitSqlStatements(sql)).toEqual([sql.replace(/;$/, '')]);
  });

  it('**带 tag**的美元引号 → 不切', () => {
    const sql = 'CREATE FUNCTION f() AS $body$ BEGIN UPDATE t SET x=1; END $body$ LANGUAGE plpgsql;';
    expect(splitSqlStatements(sql)).toEqual([sql.replace(/;$/, '')]);
  });

  it('`DO $$ … $$` 块 → 不切', () => {
    expect(splitSqlStatements('DO $$ BEGIN UPDATE t SET x=1; END $$;')).toEqual([
      'DO $$ BEGIN UPDATE t SET x=1; END $$',
    ]);
  });

  it('**行注释**里的分号 → 不切（注释整体留在原语句里）', () => {
    expect(splitSqlStatements('CREATE TABLE t (a TEXT); -- delete; drop')).toEqual([
      'CREATE TABLE t (a TEXT)',
      '-- delete; drop',
    ]);
  });

  it('**块注释**里的分号 → 不切', () => {
    expect(splitSqlStatements('CREATE TABLE t (a TEXT); /* UPDATE; DELETE */')).toEqual([
      'CREATE TABLE t (a TEXT)',
      '/* UPDATE; DELETE */',
    ]);
  });

  it('**嵌套**块注释 → 不切', () => {
    expect(splitSqlStatements('CREATE TABLE t (a TEXT); /* a /* b; */ c */')).toEqual([
      'CREATE TABLE t (a TEXT)',
      '/* a /* b; */ c */',
    ]);
  });

  it('**双引号标识符**里带分号 → 不切', () => {
    expect(splitSqlStatements('CREATE TABLE "a;b" (x TEXT);')).toEqual([
      'CREATE TABLE "a;b" (x TEXT)',
    ]);
  });

  it('**占位符** `$1` 不被当成美元引号', () => {
    expect(splitSqlStatements('SELECT $1;')).toEqual(['SELECT $1']);
  });

  it('`U&\'…\'` → 不切', () => {
    expect(splitSqlStatements("SELECT U&'\\0041;B';")).toEqual(["SELECT U&'\\0041;B'"]);
  });

  it('**没闭合**的引号 → 吞到结尾（1 段），执行时由数据库报错', () => {
    // —— 刻意**不猜**：宁可当成一条语句，让数据库**响亮地**拒绝。
    expect(splitSqlStatements("SELECT 'abc")).toEqual(["SELECT 'abc"]);
  });

  it('切出来的语句**原样保留**（注释、引号内容都不动）—— 它们要被执行', () => {
    const sql = "CREATE TABLE t (note TEXT DEFAULT 'a;b'); -- 备注";
    const [first, second] = splitSqlStatements(sql);
    expect(first).toBe("CREATE TABLE t (note TEXT DEFAULT 'a;b')");
    expect(second).toBe('-- 备注');
  });

  it('**空脚本 / 只有分号** → 空数组', () => {
    expect(splitSqlStatements('')).toEqual([]);
    expect(splitSqlStatements(';;;\n  ;')).toEqual([]);
  });
});

/**
 * 去掉语句**开头**的注释（`-- …` 与 `/* … *`），看剩下的是什么。
 *
 * V1 脚本里每张表前面都有一段说明注释 —— 注释会**跟着它后面那条语句**
 * （这跟切分器换之前的行为**一致**）。
 */
function withoutLeadingComments(statement: string): string {
  let rest = statement.trimStart();
  for (;;) {
    if (rest.startsWith('--')) {
      const end = rest.indexOf('\n');
      if (end === -1) return '';
      rest = rest.slice(end + 1).trimStart();
      continue;
    }
    if (rest.startsWith('/*')) {
      const end = rest.indexOf('*/');
      if (end === -1) return '';
      rest = rest.slice(end + 2).trimStart();
      continue;
    }
    return rest;
  }
}

/**
 * **性质测试（生成器）**：随机生成「里面藏了分号」的脚本，
 * 断言切分器切出来的**就是**生成的那些语句。
 *
 * ## 为什么要有这个
 *
 * 逐个形态写死用例，只能覆盖**想到的**形态。
 * 而切分器是**解析器** —— 本仓的规矩是「解析不出来时很容易被当成『结构一致』，
 * 那是最危险的一种静默」。所以要让它**被随机地戳**。
 *
 * ## 为什么用**确定性** PRNG
 *
 * 不用 `Math.random` —— 测试必须**可复现**：CI 上红一次要能**原样复现**。
 */
describe('SQL 语句切分的**性质测试**（生成器 · 确定性随机）', () => {
  /** xorshift32 —— 确定性、可复现。 */
  function makeRng(seed: number): () => number {
    let state = seed >>> 0 || 1;
    return () => {
      state ^= state << 13;
      state >>>= 0;
      state ^= state >>> 17;
      state ^= state << 5;
      state >>>= 0;
      return state / 0x1_0000_0000;
    };
  }

  it('随机生成的脚本 → 切出来的**就是**生成的那些语句（200 轮）', () => {
    const rng = makeRng(20261209);

    /** 一个「里面藏着分号」的片段。 */
    const fragments: Array<() => string> = [
      () => 'CREATE TABLE t (id TEXT)',
      () => "INSERT INTO t VALUES ('a;b')",
      () => "INSERT INTO t VALUES ('it''s; ok')",
      () => "SELECT E'a\\'; b'",
      () => 'SELECT "col;name" FROM t',
      () => 'DO $$ BEGIN UPDATE t SET x=1; END $$',
      () => 'CREATE FUNCTION f() AS $body$ BEGIN SELECT 1; END $body$',
      () => '/* 注释 ; 里有分号 */ SELECT 1',
      () => '/* 外层 /* 内层 ; */ 结束 */ SELECT 2',
      () => "SELECT '普通字符串'",
      // —— 第四轮独立复核点名的三类形态（**PG 自己的词法**）：
      //    ① `$` 在**标识符**里（PG：跟在前面的标识符后面 → 并入标识符）
      () => 'SELECT 1 AS probe$$x',
      () => 'SELECT 1 AS probe$tag$x',
      //    ② 非 ASCII 的**美元引号 tag**（PG 认：tag 遵循未加引号标识符规则）
      () => 'SELECT $caf\u00e9$a;b$caf\u00e9$',
      //    ③ `B'…'` / `X'…'` —— **反斜杠不是转义**（只允许 `0/1` / 十六进制位）
      () => "SELECT B'01\\'",
      () => "SELECT X'1F\\'",
      //    ④ 非 ASCII 标识符后面的 `E'` —— `caf\u00e9E` 是**一个标识符**，
      //       所以那个 `E` **不是**前缀 → 那是普通字符串（反斜杠也不转义）
      () => "SELECT caf\u00e9E'a\\'",
    ];

    for (let round = 0; round < 200; round += 1) {
      const statements: string[] = [];
      const count = 1 + Math.floor(rng() * 4);
      for (let i = 0; i < count; i += 1) {
        // —— 每条语句 = 可选的行注释 + 1~3 个片段。
        const parts: string[] = [];
        if (rng() < 0.3) parts.push(`-- 第 ${round} 轮第 ${i} 条的说明\n`);
        const fragmentCount = 1 + Math.floor(rng() * 3);
        for (let j = 0; j < fragmentCount; j += 1) {
          parts.push(fragments[Math.floor(rng() * fragments.length)]!());
        }
        statements.push(parts.join(' '));
      }

      // —— 边界：**未闭合的引号**（只在最后一条语句末尾）——
      //    切分器应当**吞到结尾**当成一条语句（由数据库报错），而不是乱切。
      if (rng() < 0.15) {
        statements[statements.length - 1] = `${statements[statements.length - 1]} '未闭合`;
      }

      const script = statements.map((statement) => statement.trim()).join(';\n');

      expect(splitSqlStatements(script), `第 ${round} 轮切错了`).toEqual(
        statements.map((statement) => statement.trim()),
      );
    }
  });
});

describe('V1 baseline 的切分**没有回归**（冻结快照）', () => {
  it('sqlite 脚本切出来的每一条（去掉开头的注释后）都以 `CREATE` 开头', () => {
    const statements = splitSqlStatements(SQLITE_SQL);
    expect(statements.length).toBeGreaterThan(0);
    for (const statement of statements) {
      expect(
        withoutLeadingComments(statement).startsWith('CREATE'),
        `不该切出碎片：${statement.slice(0, 60)}`,
      ).toBe(true);
    }
  });

  it('postgres 脚本切出来的每一条（去掉开头的注释后）都以 `CREATE` 开头', () => {
    const statements = splitSqlStatements(POSTGRES_SQL);
    expect(statements.length).toBeGreaterThan(0);
    for (const statement of statements) {
      expect(
        withoutLeadingComments(statement).startsWith('CREATE'),
        `不该切出碎片：${statement.slice(0, 60)}`,
      ).toBe(true);
    }
  });

  it('两端切出来的**条数相同**（同一个结构，两端同构）', () => {
    expect(splitSqlStatements(SQLITE_SQL).length).toBe(splitSqlStatements(POSTGRES_SQL).length);
  });
});

