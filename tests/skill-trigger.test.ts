/**
 * 技能**触发规则**与**会话常驻做法卡**的契约测试。
 *
 * 三件事必须成立：
 *  ① 关键词匹配是纯函数、可预测（`matchSkillTriggers`）；
 *  ② 迁移 0008 的 DDL 与 `init()` 建表**逐字一致**（自包含 + 一致性）；
 *  ③ 会话能记住**常驻做法卡**（`sessions.skill_ids`）并读回来。
 */
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  matchSkillTriggers,
  SqliteMetadataStore,
  SKILL_TRIGGER_POSTGRES_DDL,
  SKILL_TRIGGER_SQLITE_DDL,
  type SkillTriggerRecord,
} from '@eap/platform-core';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const trigger = (overrides: Partial<SkillTriggerRecord> = {}): SkillTriggerRecord => ({
  id: 'trg-1',
  tenantId: 't-1',
  skillId: 'hr-leave-calculator',
  keywords: ['年假', '休假'],
  mode: 'body',
  enabled: true,
  createdBy: 'admin',
  createdAt: '2026-12-20T00:00:00.000Z',
  updatedAt: '2026-12-20T00:00:00.000Z',
  ...overrides,
});

describe('技能触发规则：关键词匹配', () => {
  it('命中任一关键词即触发（大小写不敏感的子串）', () => {
    const matched = matchSkillTriggers([trigger()], '我今年有多少天年假？');
    expect(matched.body).toEqual(['hr-leave-calculator']);
    expect(matched.recommend).toEqual([]);
  });

  it('不命中就不触发', () => {
    const matched = matchSkillTriggers([trigger()], '报销单怎么填');
    expect(matched.body).toEqual([]);
    expect(matched.recommend).toEqual([]);
  });

  it('两种模式分流：body 直接带正文，recommend 只推荐', () => {
    const matched = matchSkillTriggers(
      [
        trigger({ id: 'trg-1', skillId: 'skill-a', mode: 'body' }),
        trigger({ id: 'trg-2', skillId: 'skill-b', mode: 'recommend' }),
      ],
      '年假怎么算',
    );
    expect(matched.body).toEqual(['skill-a']);
    expect(matched.recommend).toEqual(['skill-b']);
  });

  it('空关键词的规则**不触发**（避免一条空规则把整租户的做法卡都带进来）', () => {
    const matched = matchSkillTriggers([trigger({ keywords: [] })], '年假怎么算');
    expect(matched.body).toEqual([]);
  });

  it('停用的规则不触发；同一技能去重', () => {
    const matched = matchSkillTriggers(
      [
        trigger({ id: 'trg-1', enabled: false }),
        trigger({ id: 'trg-2', skillId: 'skill-a', mode: 'body' }),
        trigger({ id: 'trg-3', skillId: 'skill-a', mode: 'body' }),
      ],
      '年假怎么算',
    );
    expect(matched.body).toEqual(['skill-a']);
  });
});

describe('迁移 0008：触发表与 init() 建表逐字一致', () => {
  it('SQLite 两侧一致', async () => {
    const sqlite = await readFile(
      resolve(ROOT, 'packages/platform-core/src/store/migrations/0008_skill_triggers/sqlite.ts'),
      'utf8',
    );
    expect(sqlite).toContain(SKILL_TRIGGER_SQLITE_DDL.trim());
  });

  it('PostgreSQL 两侧一致', async () => {
    const postgres = await readFile(
      resolve(ROOT, 'packages/platform-core/src/store/migrations/0008_skill_triggers/postgres.ts'),
      'utf8',
    );
    expect(postgres).toContain(SKILL_TRIGGER_POSTGRES_DDL.trim());
  });

  it('迁移脚本**不 import 迁移目录之外**的模块（自包含）', async () => {
    for (const name of ['sqlite.ts', 'postgres.ts', 'index.ts']) {
      const source = await readFile(
        resolve(ROOT, 'packages/platform-core/src/store/migrations/0008_skill_triggers', name),
        'utf8',
      );
      expect(source).not.toMatch(/from '\.\.\/\.\.\//);
      expect(source).not.toMatch(/from '@eap\//);
    }
  });
});

describe('存储层：触发规则与会话常驻做法卡', () => {
  it('触发规则可写可读可删（SQLite）', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    await store.upsertSkillTrigger(trigger());
    const list = await store.listSkillTriggers({ tenantId: 't-1' });
    expect(list).toHaveLength(1);
    expect(list[0].keywords).toEqual(['年假', '休假']);
    expect(list[0].mode).toBe('body');
    expect(await store.deleteSkillTrigger('trg-1')).toBe(true);
    expect(await store.listSkillTriggers({ tenantId: 't-1' })).toHaveLength(0);
    await store.close();
  });

  it('会话能记住常驻做法卡并读回来', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    await store.createSession({
      id: 's-1', tenantId: 't-1', userId: 'u-1', title: '制度问答',
      createdAt: '2026-12-20T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z',
      skillIds: ['skill-a'],
    });
    expect((await store.getSession('s-1'))?.skillIds).toEqual(['skill-a']);
    await store.updateSession('s-1', { skillIds: ['skill-a', 'skill-b'] });
    expect((await store.getSession('s-1'))?.skillIds).toEqual(['skill-a', 'skill-b']);
    const list = await store.listSessions('t-1', 'u-1');
    expect(list[0].skillIds).toEqual(['skill-a', 'skill-b']);
    await store.close();
  });
});
