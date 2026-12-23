import type { MigrationDefinition } from '../types.js';
import { SQL as POSTGRES_SQL } from './postgres.js';
import { SQL as SQLITE_SQL } from './sqlite.js';

export const DEFINITION: MigrationDefinition = {
  id: '0010_skill_app_and_trigger_stats',
  description: '技能应用级绑定（skills.app_ids）+ 触发规则命中统计（hit_count / last_hit_at）',
  scripts: {
    sqlite: SQLITE_SQL,
    postgres: POSTGRES_SQL,
  },
};
