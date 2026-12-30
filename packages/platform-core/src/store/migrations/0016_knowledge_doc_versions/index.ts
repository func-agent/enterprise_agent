import { SQL as sqliteSql } from './sqlite.js';
import { SQL as postgresSql } from './postgres.js';
import type { MigrationDefinition } from '../types.js';

export const DEFINITION: MigrationDefinition = {
  id: '0016_knowledge_doc_versions',
  description: '知识库文档历史版本快照表（knowledge_doc_versions）：覆盖写入留存旧版并支持对比/回滚',
  scripts: {
    sqlite: sqliteSql,
    postgres: postgresSql,
  },
};
