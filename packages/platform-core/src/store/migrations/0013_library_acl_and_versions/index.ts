import { SQL as sqliteSql } from './sqlite.js';
import { SQL as postgresSql } from './postgres.js';
import type { MigrationDefinition } from '../types.js';

export const DEFINITION: MigrationDefinition = {
  id: '0013_library_acl_and_versions',
  description: '团队空间成员级 ACL（library_space_members）+ 文件版本历史（library_item_versions 与 library_items.version）',
  scripts: {
    sqlite: sqliteSql,
    postgres: postgresSql,
  },
};
