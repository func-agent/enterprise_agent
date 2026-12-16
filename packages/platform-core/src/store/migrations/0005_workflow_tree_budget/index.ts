import type { MigrationDefinition } from '../types.js';
import { SQL as POSTGRES_SQL } from './postgres.js';
import { SQL as SQLITE_SQL } from './sqlite.js';

export const DEFINITION: MigrationDefinition = {
  id: '0005_workflow_tree_budget',
  description: '循环与子流程共享根运行的步骤、模型和工具调用额度',
  scripts: {
    sqlite: SQLITE_SQL,
    postgres: POSTGRES_SQL,
  },
};
