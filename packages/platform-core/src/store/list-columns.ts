/**
 * 列表查询显式列投影（与各 `map*Row` 字段一一对应；双端同构）。
 *
 * 原则：列表查询禁止 `SELECT *`，避免加列后隐式搬运大字段/引发映射漂移。
 */
export const SESSION_SELECT_COLUMNS =
  'id, tenant_id, user_id, title, created_at, updated_at, app_id, skill_ids';

export const MESSAGE_SELECT_COLUMNS =
  'id, session_id, role, content, created_at, tool_calls, tool_call_id, trace_id';

export const WORKFLOW_SELECT_COLUMNS =
  'id, tenant_id, owner_id, dept_id, name, description, visibility, current_draft_version, latest_published_version, source_template_id, source_template_version, source_checksum, created_at, updated_at, deleted_at, disabled_at';

export const WORKFLOW_TEMPLATE_SELECT_COLUMNS =
  'id, scope, tenant_id, name, description, status, current_draft_version, latest_published_version, created_by, created_at, updated_at, deleted_at';

export const SKILL_SELECT_COLUMNS =
  'id, skill_id, tenant_id, scope, name, description, version, status, body_md, allowed_tools, app_ids, sensitivity, created_by, created_at, updated_at, published_at, published_by';

export const SKILL_TRIGGER_SELECT_COLUMNS =
  'id, tenant_id, skill_id, keywords, mode, enabled, created_by, created_at, updated_at, hit_count, last_hit_at';

export const KNOWLEDGE_DOC_SELECT_COLUMNS =
  'id, tenant_id, dept_id, title, content, sensitivity, owner_id, updated_at, source_type, source_name, source_mime, source_size, source_sha256, source_object_key, page_count, parse_quality, parse_version, chunk_count, doc_version, effective_date, contextual_status, contextual_error, contextual_updated_at';
