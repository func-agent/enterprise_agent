import { SQL as sqliteSql } from './sqlite.js';
import { SQL as postgresSql } from './postgres.js';
import type { MigrationDefinition } from '../types.js';

export const DEFINITION: MigrationDefinition = {
  id: '0015_runtime_settings',
  description: '平台级运行时设置（runtime_settings）：控制台维护开关持久化',
  scripts: {
    sqlite: sqliteSql,
    postgres: postgresSql,
  },
};
