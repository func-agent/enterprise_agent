import type { MigrationDefinition } from '../types.js';
import { SQL as POSTGRES_SQL } from './postgres.js';
import { SQL as SQLITE_SQL } from './sqlite.js';

export const DEFINITION: MigrationDefinition = {
  id: '0008_skill_triggers',
  description: '技能触发规则表（关键词 ⇒ 做法卡：带正文 / 只推荐）＋ 会话级常驻做法卡',
  scripts: {
    sqlite: SQLITE_SQL,
    postgres: POSTGRES_SQL,
  },
};
