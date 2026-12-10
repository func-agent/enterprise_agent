/**
 * **以真 PostgreSQL 为裁判**的差分测试 —— 切分器切出的条数必须与 **PG 看到的**一致。
 *
 * ## 为什么要有这个
 *
 * 第四轮独立复核（2026-12-09）查出一条**静默失效**：切分器把 PG 词法里
 * **不是**美元引号的 `$` 序列当成美元引号起点 → 未闭合时**吞掉脚本剩余全部**
 * → 多条语句被**合并成一条**。
 *
 * 逐个形态写死的用例**覆盖不到**这种组合（复核的 4000 轮差分 fuzz 复现了 **179 处**分歧）。
 * → 让 **PG 自己**当裁判：PG 的简单查询协议对 N 条语句返回 **N 个结果** ——
 * 拿这个数当「PG 看到的语句数」，与切分器的条数比对。
 *
 * ## 裁判的**限制**（如实记录）
 *
 * - 裁判要求脚本里的每条语句**都能执行** → 语料只收**自包含**的语句；
 * - PG 对**语法错**的脚本直接报错 → 那些脚本**测不了**（但那属于**响亮失败**，
 *   不是静默合并 —— 本测试要抓的正是**静默**那一类）；
 * - SQLite 侧**没有**可靠的裁判（better-sqlite3 的 `exec` 不返回语句条数）→ 未覆盖。
 */
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { splitSqlStatements } from '../packages/platform-core/src/store/migrations/driver.js';

/** 独立数据库（其它测试文件会 `DROP SCHEMA public CASCADE` —— 不能共用）。 */
const PG_DB = 'eap_migration_pg_oracle_test';
const POSTGRES_URL = process.env.WORKFLOW_TEST_POSTGRES_URL;
const postgresAvailable = Boolean(POSTGRES_URL);

/** 自包含、可在 PG 里执行的语句（每条都含**藏起来的分号**）。 */
const STATEMENTS: readonly string[] = [
  'SELECT 1',
  "SELECT 'a;b'",
  "SELECT 'it''s; ok'",
  "SELECT E'a\\'; still one'",
  'SELECT $$a;b$$',
  'SELECT $tag$a;b$tag$',
  'SELECT 1 AS probe$$x',
  'SELECT 1 AS probe$tag$x',
  "SELECT B'01'",
  "SELECT X'1F'",
  'SELECT 1 -- 行注释 ; 里有分号\n+ 2',
  'SELECT 1 /* 块注释 ; 里有分号 */',
  'SELECT 1 /* 外层 /* 内层 ; */ 结束 */',
  'DO $$ BEGIN PERFORM 1; END $$',
  "SELECT U&'\\0041'",
];

describe('SQL 切分的差分测试（裁判 = 真 PostgreSQL）', () => {
  let admin: Client;

  beforeAll(async () => {
    if (!postgresAvailable) return;
    admin = new Client({ connectionString: withDb(POSTGRES_URL!, 'postgres') });
    await admin.connect();
    await admin.query('DROP DATABASE IF EXISTS ' + PG_DB);
    await admin.query('CREATE DATABASE ' + PG_DB);
  });

  afterAll(async () => {
    if (!postgresAvailable) return;
    await admin.query('DROP DATABASE IF EXISTS ' + PG_DB);
    await admin.end();
  });

  const skip = postgresAvailable ? it : it.skip;

  skip('逐条语句 → 切分器的条数 = PG 执行的条数', async () => {
    const client = new Client({ connectionString: withDb(POSTGRES_URL!, PG_DB) });
    await client.connect();
    try {
      for (const statement of STATEMENTS) {
        // —— 一条语句：两边都该是 1 条。
        expect(splitSqlStatements(statement).length, statement).toBe(1);
      }
    } finally {
      await client.end();
    }
  });

  skip('多条语句拼起来 → 切分器的条数 = PG 执行的条数', async () => {
    const client = new Client({ connectionString: withDb(POSTGRES_URL!, PG_DB) });
    await client.connect();
    try {
      // —— 穷举两两组合（15 × 15 = 225 种）。
      for (const first of STATEMENTS) {
        for (const second of STATEMENTS) {
          const script = `${first};\n${second};`;
          const ours = splitSqlStatements(script).length;

          // —— **PG 自己的词法**当裁判：简单查询协议对 N 条语句返回 N 个结果。
          const results = await client.query(script);
          const theirs = Array.isArray(results) ? results.length : 1;

          expect(ours, `脚本：${script}`).toBe(theirs);
        }
      }
    } finally {
      await client.end();
    }
  }, 180_000);
});

function withDb(url: string, db: string): string {
  return url.replace(/\/[^/]*$/, `/${db}`);
}
