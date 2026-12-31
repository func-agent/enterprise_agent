/**
 * **版本化迁移**（Batch 1 / B6 设计稿 §3）。
 *
 * ## ⚠ 当前状态：**未接线**
 *
 * 本模块提供了迁移器内核与两端执行器，但**没有接进任何启动路径** ——
 * `SqliteMetadataStore.init()` / `PgMetadataStore.init()` 的行为**完全不变**。
 * 存量库接管（adopt）与接线属于 **C7**，且要先过 B6 的评审
 * （路线图原话：「未评审不进入 C7 或工具元数据迁移」）。
 *
 * 把它先做出来并跑通矩阵的理由：设计稿 §10 要求「§9 测试矩阵的 11 个场景
 * 全部有可执行测试」与「§6 的 4 个演练各做一遍」是**进入 C7 的前置**。
 * 没有可执行的迁移器，这两条前置**无法满足** ——
 * 评审只能对着设计稿脑补。
 */
export * from './types.js';
export * from './checksum.js';
export * from './plan.js';
export * from './driver.js';
export * from './sqlite-driver.js';
export * from './pg-driver.js';
export * from './migrate.js';
export * from './schema/index.js';

import { DEFINITION as BASELINE_MIGRATION } from './0001_baseline/index.js';
import { DEFINITION as LIBRARY_SPACE_MIGRATION } from './0002_library_space/index.js';
import { DEFINITION as LIBRARY_TRASH_MIGRATION } from './0003_library_trash/index.js';
import { DEFINITION as WORKFLOW_V2_OPERATIONS_MIGRATION } from './0004_workflow_v2_operations/index.js';
import { DEFINITION as WORKFLOW_TREE_BUDGET_MIGRATION } from './0005_workflow_tree_budget/index.js';
import { DEFINITION as WORKFLOW_BUDGET_SETTLED_MIGRATION } from './0006_workflow_budget_settled/index.js';
import { DEFINITION as SKILLS_MIGRATION } from './0007_skills/index.js';
import { DEFINITION as SKILL_TRIGGERS_MIGRATION } from './0008_skill_triggers/index.js';
import { DEFINITION as KNOWLEDGE_PDF_MIGRATION } from './0009_knowledge_pdf/index.js';
import { DEFINITION as SKILL_APP_STATS_MIGRATION } from './0010_skill_app_and_trigger_stats/index.js';
import { DEFINITION as WORKFLOW_RUN_APP_MIGRATION } from './0011_workflow_run_app_id/index.js';
import { DEFINITION as KNOWLEDGE_CONTEXTUAL_STATUS_MIGRATION } from './0012_knowledge_contextual_status/index.js';
import { DEFINITION as LIBRARY_ACL_AND_VERSIONS_MIGRATION } from './0013_library_acl_and_versions/index.js';
import { DEFINITION as LIBRARY_ITEM_ACL_MIGRATION } from './0014_library_item_acl/index.js';
import { DEFINITION as RUNTIME_SETTINGS_MIGRATION } from './0015_runtime_settings/index.js';
import { DEFINITION as KNOWLEDGE_DOC_VERSIONS_MIGRATION } from './0016_knowledge_doc_versions/index.js';
import { DEFINITION as LIST_QUERY_INDEXES_MIGRATION } from './0017_list_query_indexes/index.js';
import { DEFINITION as LIBRARY_ACTIVE_INDEXES_MIGRATION } from './0018_library_active_indexes/index.js';
import type { MigrationDefinition } from './types.js';

export { BASELINE_MIGRATION, LIBRARY_SPACE_MIGRATION, LIBRARY_TRASH_MIGRATION, WORKFLOW_V2_OPERATIONS_MIGRATION, WORKFLOW_TREE_BUDGET_MIGRATION, WORKFLOW_BUDGET_SETTLED_MIGRATION, SKILLS_MIGRATION, SKILL_TRIGGERS_MIGRATION, KNOWLEDGE_PDF_MIGRATION, SKILL_APP_STATS_MIGRATION, WORKFLOW_RUN_APP_MIGRATION, KNOWLEDGE_CONTEXTUAL_STATUS_MIGRATION, LIBRARY_ACL_AND_VERSIONS_MIGRATION, LIBRARY_ITEM_ACL_MIGRATION, RUNTIME_SETTINGS_MIGRATION, KNOWLEDGE_DOC_VERSIONS_MIGRATION, LIST_QUERY_INDEXES_MIGRATION, LIBRARY_ACTIVE_INDEXES_MIGRATION };

/**
 * 当前发布包里的**全部迁移**（按序号升序）。
 *
 * 新增迁移时**追加**到这里 —— 不要修改已发布的条目。
 */
export const MIGRATIONS: readonly MigrationDefinition[] = [BASELINE_MIGRATION, LIBRARY_SPACE_MIGRATION, LIBRARY_TRASH_MIGRATION, WORKFLOW_V2_OPERATIONS_MIGRATION, WORKFLOW_TREE_BUDGET_MIGRATION, WORKFLOW_BUDGET_SETTLED_MIGRATION, SKILLS_MIGRATION, SKILL_TRIGGERS_MIGRATION, KNOWLEDGE_PDF_MIGRATION, SKILL_APP_STATS_MIGRATION, WORKFLOW_RUN_APP_MIGRATION, KNOWLEDGE_CONTEXTUAL_STATUS_MIGRATION, LIBRARY_ACL_AND_VERSIONS_MIGRATION, LIBRARY_ITEM_ACL_MIGRATION, RUNTIME_SETTINGS_MIGRATION, KNOWLEDGE_DOC_VERSIONS_MIGRATION, LIST_QUERY_INDEXES_MIGRATION, LIBRARY_ACTIVE_INDEXES_MIGRATION];
