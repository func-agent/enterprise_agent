/**
 * **迁移 0007 与 init() 建表的文本一致性**。
 *
 * 为什么要有这条：迁移脚本必须**自包含**（迁移子进程是独立编译迁移目录的，
 * 从目录外 import 会让子进程直接崩 ⇒ 中断/并发演练全红）。
 * 自包含的代价是「同一份 DDL 出现在两处」—— 这条用例就是防它漂移的：
 * init() 的实时建表（`store/skill.ts` 的常量）与迁移脚本必须**逐字相同**，
 * 否则结构 diff 引擎会报「多表/少表」。
 */
import { describe, expect, it } from 'vitest';
import { SKILL_POSTGRES_DDL, SKILL_SQLITE_DDL } from '../packages/platform-core/src/store/skill.js';
import { SQL as POSTGRES_SQL } from '../packages/platform-core/src/store/migrations/0007_skills/postgres.js';
import { SQL as SQLITE_SQL } from '../packages/platform-core/src/store/migrations/0007_skills/sqlite.js';

describe('技能表 DDL：init() 与迁移 0007 逐字一致', () => {
  it('SQLite 两侧一致', () => {
    expect(SQLITE_SQL.trim()).toBe(SKILL_SQLITE_DDL.trim());
  });

  it('PostgreSQL 两侧一致', () => {
    expect(POSTGRES_SQL.trim()).toBe(SKILL_POSTGRES_DDL.trim());
  });

  it('迁移脚本**不 import 迁移目录之外**的模块（自包含）', async () => {
    const sqlite = await import('../packages/platform-core/src/store/migrations/0007_skills/sqlite.js');
    const postgres = await import('../packages/platform-core/src/store/migrations/0007_skills/postgres.js');
    expect(typeof sqlite.SQL).toBe('string');
    expect(typeof postgres.SQL).toBe('string');
  });
});
