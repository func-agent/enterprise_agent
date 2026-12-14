import type { MigrationDefinition } from '../types.js';
import { SQL as POSTGRES_SQL } from './postgres.js';
import { SQL as SQLITE_SQL } from './sqlite.js';

export const DEFINITION: MigrationDefinition = {
  id: '0004_workflow_v2_operations',
  description: 'Temporal 触发器、Webhook 防重放与工作流停用控制',
  scripts: {
    sqlite: SQLITE_SQL,
    postgres: POSTGRES_SQL,
  },
};
