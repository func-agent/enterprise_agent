import { SQL as sqliteSql } from './sqlite.js';
import { SQL as postgresSql } from './postgres.js';
import type { MigrationDefinition } from '../types.js';

export const DEFINITION: MigrationDefinition = {
  id: '0014_library_item_acl',
  description: '资料空间目录级 ACL（library_item_members）：按文件夹向下继承的成员角色',
  scripts: {
    sqlite: sqliteSql,
    postgres: postgresSql,
  },
};
