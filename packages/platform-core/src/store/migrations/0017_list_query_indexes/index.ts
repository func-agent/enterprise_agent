import { SQL as sqliteSql } from './sqlite.js';
import { SQL as postgresSql } from './postgres.js';
import type { MigrationDefinition } from '../types.js';

export const DEFINITION: MigrationDefinition = {
  id: '0017_list_query_indexes',
  description: '列表查询覆盖索引：审批 / 审计 / Trace / 资料空间（过滤 + 排序 + 游标）',
  scripts: {
    sqlite: sqliteSql,
    postgres: postgresSql,
  },
};
