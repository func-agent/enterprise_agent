import { SQL as sqliteSql } from './sqlite.js';
import { SQL as postgresSql } from './postgres.js';
import type { MigrationDefinition } from '../types.js';

export const DEFINITION: MigrationDefinition = {
  id: '0018_library_active_indexes',
  description: '资料空间未删除列表部分索引（排序 + 文件夹），使 IS NULL 过滤也能走索引顺序',
  scripts: {
    sqlite: sqliteSql,
    postgres: postgresSql,
  },
};
