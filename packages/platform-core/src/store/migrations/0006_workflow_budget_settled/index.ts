import type { MigrationDefinition } from '../types.js';
import { SQL as POSTGRES_SQL } from './postgres.js';
import { SQL as SQLITE_SQL } from './sqlite.js';

export const DEFINITION: MigrationDefinition = {
  id: '0006_workflow_budget_settled',
  description: '额度预留行增加结算标记 —— 结算后保留行，重复结算与重复预留都幂等',
  scripts: {
    sqlite: SQLITE_SQL,
    postgres: POSTGRES_SQL,
  },
};
