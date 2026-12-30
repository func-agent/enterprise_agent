/**
 * 列表查询索引（迁移 0017）：审批 / 审计 / Trace / 资料空间的过滤 + 排序覆盖索引。
 * 与 `migrations/0017_list_query_indexes/{sqlite,postgres}.ts` 保持逐字一致（parity 测试守卫）。
 */
export const LIST_INDEXES_SQLITE_DDL = `
CREATE INDEX IF NOT EXISTS idx_approvals_tenant_status_created ON approvals(tenant_id, status, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_approvals_status_created ON approvals(status, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_approval_votes_approval ON approval_votes(approval_id, at, user_id);
CREATE INDEX IF NOT EXISTS idx_audit_tenant_ts_id ON audit_events(tenant_id, ts DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_tenant_kind_ts ON audit_events(tenant_id, kind, ts DESC);
CREATE INDEX IF NOT EXISTS idx_audit_tenant_status_ts ON audit_events(tenant_id, status, ts DESC);
CREATE INDEX IF NOT EXISTS idx_audit_ts_id ON audit_events(ts DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_traces_tenant_ts ON traces(tenant_id, ts DESC);
CREATE INDEX IF NOT EXISTS idx_traces_ts ON traces(ts DESC);
CREATE INDEX IF NOT EXISTS idx_library_list_order ON library_items(tenant_id, deleted_at, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_library_folders ON library_items(tenant_id, deleted_at, kind, name);
`;
export const LIST_INDEXES_POSTGRES_DDL = LIST_INDEXES_SQLITE_DDL;
