/**
 * **迁移 0009（知识库 PDF）与 init() 建表的文本一致性**。
 *
 * 为什么必须有：迁移脚本必须**自包含**（迁移子进程独立编译迁移目录，从目录外
 * import 会让子进程直接崩）。自包含的代价是「同一份 DDL 出现在两处」——
 * 这条用例守住它不漂移：
 *   ① 迁移里的 `CREATE TABLE / CREATE INDEX` 与 `store/knowledge-pdf.ts` 的常量**逐条一致**；
 *   ② 迁移里的 `ALTER TABLE … ADD COLUMN` 与 `init()` 的补列（metadata.ts / pg.ts）**逐条一致**；
 *   ③ 迁移目录内的文件不 import 目录外的模块。
 */
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  KNOWLEDGE_PDF_POSTGRES_DDL,
  KNOWLEDGE_PDF_SQLITE_DDL,
  KNOWLEDGE_VERSIONS_POSTGRES_DDL,
  KNOWLEDGE_VERSIONS_SQLITE_DDL,
} from '../packages/platform-core/src/store/knowledge-pdf.js';
import { SQL as POSTGRES_SQL } from '../packages/platform-core/src/store/migrations/0009_knowledge_pdf/postgres.js';
import { SQL as SQLITE_SQL } from '../packages/platform-core/src/store/migrations/0009_knowledge_pdf/sqlite.js';
import { SQL as VERSIONS_SQLITE_SQL } from '../packages/platform-core/src/store/migrations/0016_knowledge_doc_versions/sqlite.js';
import { SQL as VERSIONS_POSTGRES_SQL } from '../packages/platform-core/src/store/migrations/0016_knowledge_doc_versions/postgres.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const statements = (sql: string): string[] =>
  sql
    .split(';')
    .map((item) => item.replace(/\s+/g, ' ').trim())
    .filter((item) => item.length > 0);

const createStatements = (sql: string): string[] =>
  statements(sql).filter((item) => /^CREATE (TABLE|INDEX)/i.test(item));

const alterStatements = (sql: string): { table: string; column: string; type: string }[] =>
  statements(sql)
    .filter((item) => /^ALTER TABLE/i.test(item))
    .map((item) => {
      const m = /^ALTER TABLE\s+(\w+)\s+ADD COLUMN(?:\s+IF NOT EXISTS)?\s+(\w+)\s+(.+)$/i.exec(item);
      if (!m) throw new Error(`无法解析的 ALTER TABLE：${item}`);
      return { table: m[1]!, column: m[2]!, type: m[3]!.trim() };
    });

describe('迁移 0009（知识库 PDF）与 init() 建表逐条一致', () => {
  it('建表 / 建索引语句：迁移与 store 常量一致（SQLite）', () => {
    expect(createStatements(SQLITE_SQL)).toEqual(createStatements(KNOWLEDGE_PDF_SQLITE_DDL));
  });

  it('建表 / 建索引语句：迁移与 store 常量一致（PostgreSQL）', () => {
    expect(createStatements(POSTGRES_SQL)).toEqual(createStatements(KNOWLEDGE_PDF_POSTGRES_DDL));
  });

  it('补列语句：迁移与 init() 的 addColumn 一致（两端）', async () => {
    const metadata = await readFile(resolve(ROOT, 'packages/platform-core/src/store/metadata.ts'), 'utf8');
    const pg = await readFile(resolve(ROOT, 'packages/platform-core/src/store/pg.ts'), 'utf8');
    const sqliteAlters = alterStatements(SQLITE_SQL);
    const pgAlters = alterStatements(POSTGRES_SQL);
    expect(sqliteAlters.length).toBeGreaterThan(0);
    expect(pgAlters.map((c) => `${c.table}.${c.column}`)).toEqual(sqliteAlters.map((c) => `${c.table}.${c.column}`));
    // 类型字符串可能用单引号或双引号（值里含单引号时只能用双引号），两种都认。
    const quoted = (value: string): string[] => [`'${value}'`, `"${value}"`];
    for (const col of sqliteAlters) {
      const forms = quoted(col.type).map(
        (type) => `this.addColumnIfMissing('${col.table}', '${col.column}', ${type})`,
      );
      expect(forms.some((line) => metadata.includes(line))).toBe(true);
    }
    for (const col of pgAlters) {
      const forms = quoted(col.type).map(
        (type) => `await addColumn('${col.table}', '${col.column}', ${type})`,
      );
      expect(forms.some((line) => pg.includes(line))).toBe(true);
    }
  });

  it('迁移目录内的文件不 import 迁移目录之外的模块（自包含）', async () => {
    for (const name of ['sqlite.ts', 'postgres.ts', 'index.ts']) {
      const source = await readFile(resolve(ROOT, 'packages/platform-core/src/store/migrations/0009_knowledge_pdf', name), 'utf8');
      expect(source).not.toMatch(/from '\.\.\/\.\.\//);
      expect(source).not.toMatch(/from '@eap\//);
    }
  });
});

describe('迁移 0016（知识库版本快照）与 store 常量逐条一致', () => {
  it('建表/建索引语句一致（SQLite / PostgreSQL）', () => {
    expect(createStatements(VERSIONS_SQLITE_SQL)).toEqual(createStatements(KNOWLEDGE_VERSIONS_SQLITE_DDL));
    expect(createStatements(VERSIONS_POSTGRES_SQL)).toEqual(createStatements(KNOWLEDGE_VERSIONS_POSTGRES_DDL));
  });

  it('迁移 0016 文件自包含（不 import 目录外模块）', async () => {
    for (const name of ['sqlite.ts', 'postgres.ts', 'index.ts']) {
      const source = await readFile(
        resolve(ROOT, 'packages/platform-core/src/store/migrations/0016_knowledge_doc_versions', name),
        'utf8',
      );
      expect(source).not.toMatch(/from '\.\.\/\.\.\//);
      expect(source).not.toMatch(/from '@eap\//);
    }
  });
});
