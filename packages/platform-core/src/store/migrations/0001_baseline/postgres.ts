/**
 * V1 baseline 的 **postgres** 脚本 —— **冻结快照，勿改**。
 *
 * 由 `scripts/gen-migration-baseline.mjs` 从活 DDL 生成一次。
 * 已发布的迁移不可修改：改脚本 = 改历史 = 已应用的库会报 checksum 不一致。
 * 需要改结构请**新增** `0002_xxx`。
 */
export const SQL = `

CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, models JSONB NOT NULL DEFAULT '[]',
  tools JSONB NOT NULL DEFAULT '[]', knowledge_bases JSONB NOT NULL DEFAULT '[]',
  monthly_budget_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  monthly_token_budget DOUBLE PRECISION NOT NULL DEFAULT 0,
  enabled BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE TABLE IF NOT EXISTS applications (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL,
  qps_limit INTEGER NOT NULL DEFAULT 10, per_request_token_limit INTEGER NOT NULL DEFAULT 8000,
  monthly_budget_usd DOUBLE PRECISION NOT NULL DEFAULT 0, enabled BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE TABLE IF NOT EXISTS virtual_models (
  name TEXT PRIMARY KEY, description TEXT NOT NULL, targets JSONB NOT NULL DEFAULT '[]',
  scenarios JSONB NOT NULL DEFAULT '[]', enabled BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE TABLE IF NOT EXISTS provider_credentials (
  provider TEXT PRIMARY KEY, secret_cipher TEXT NOT NULL, source TEXT NOT NULL,
  updated_at TEXT NOT NULL, updated_by TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS provider_definitions (
  name TEXT PRIMARY KEY, base_url TEXT NOT NULL, protocol TEXT NOT NULL,
  auth_mode TEXT NOT NULL, accounts JSONB NOT NULL DEFAULT '["default"]', enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_by TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, title TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  app_id TEXT
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), tool_calls JSONB, tool_call_id TEXT, trace_id TEXT
);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, session_id TEXT NOT NULL,
  trace_id TEXT NOT NULL, tool TEXT NOT NULL, args JSONB NOT NULL DEFAULT '{}', reason TEXT NOT NULL,
  status TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at TIMESTAMPTZ, decided_by TEXT
);
CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY, ts TIMESTAMPTZ NOT NULL DEFAULT now(), kind TEXT NOT NULL,
  tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT, dept_id TEXT, app_id TEXT,
  session_id TEXT, trace_id TEXT NOT NULL, model TEXT, provider TEXT, tool TEXT, server_id TEXT,
  prompt_tokens INTEGER, completion_tokens INTEGER, cost_usd DOUBLE PRECISION,
  status TEXT NOT NULL, reason TEXT, detail JSONB
);
CREATE TABLE IF NOT EXISTS traces (
  trace_id TEXT PRIMARY KEY, session_id TEXT, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
  name TEXT NOT NULL, ts TIMESTAMPTZ NOT NULL DEFAULT now(), input JSONB, output JSONB,
  prompt_tokens INTEGER NOT NULL DEFAULT 0, completion_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0, model TEXT, metadata JSONB DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS usage (
  scope TEXT NOT NULL, scope_id TEXT NOT NULL, month TEXT NOT NULL,
  prompt_tokens BIGINT NOT NULL DEFAULT 0, completion_tokens BIGINT NOT NULL DEFAULT 0,
  cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0, requests BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, scope_id, month)
);
CREATE TABLE IF NOT EXISTS knowledge_docs (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, dept_id TEXT NOT NULL, title TEXT NOT NULL,
  content TEXT NOT NULL, sensitivity TEXT NOT NULL, owner_id TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_audit_tenant_ts ON audit_events(tenant_id, ts DESC);
CREATE INDEX IF NOT EXISTS idx_audit_trace ON audit_events(trace_id);
CREATE INDEX IF NOT EXISTS idx_msg_session ON messages(session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(tenant_id, user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_docs_tenant ON knowledge_docs(tenant_id);
-- 撤权 epoch（Batch 2 / C5）：权威源。epoch 单调递增，revoked_at 只前移不后退。
CREATE TABLE IF NOT EXISTS auth_epochs (
  tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
  epoch INTEGER NOT NULL DEFAULT 1,
  revoked_at BIGINT NOT NULL DEFAULT 0,
  fingerprint TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, user_id)
);
-- 知识检索证据链（Batch 2 / C1）：服务端签发的证据记录。
-- 只存元数据与片段摘要，**不存完整正文**。
CREATE TABLE IF NOT EXISTS evidence_records (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
  session_id TEXT, run_id TEXT, tool_call_id TEXT,
  doc_id TEXT NOT NULL, doc_title TEXT, doc_sensitivity TEXT,
  content_hash TEXT NOT NULL, snippet TEXT, knowledge_version TEXT,
  scope TEXT NOT NULL,
  empty_result BOOLEAN, tool_error BOOLEAN,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_evidence_session ON evidence_records(tenant_id, session_id);
CREATE INDEX IF NOT EXISTS idx_evidence_doc ON evidence_records(doc_id);
-- MCP 身份断言的防重放（Batch 2 / C4）：记录已用过的 jti。
-- 只存 jti 与过期时刻，**不存断言内容**（断言里有身份信息）。
CREATE TABLE IF NOT EXISTS mcp_assertion_jti (
  audience TEXT NOT NULL,
  jti TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (audience, jti)
);
CREATE INDEX IF NOT EXISTS idx_mcp_jti_expires ON mcp_assertion_jti(expires_at);

CREATE TABLE IF NOT EXISTS workflows (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner_id TEXT NOT NULL, dept_id TEXT, name TEXT NOT NULL,
  description TEXT, visibility TEXT NOT NULL CHECK (visibility IN ('private','department','tenant')),
  current_draft_version INTEGER, latest_published_version INTEGER,
  source_template_id TEXT, source_template_version INTEGER, source_checksum TEXT,
  created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL, deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS workflow_versions (
  workflow_id TEXT NOT NULL, version INTEGER NOT NULL CHECK (version > 0), tenant_id TEXT NOT NULL,
  definition_json JSONB NOT NULL, checksum TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft','in_review','published','rejected')),
  created_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL, last_modified_by TEXT,
  submitted_at TIMESTAMPTZ,
  reviewed_by TEXT, reviewed_at TIMESTAMPTZ,
  review_comment TEXT, published_by TEXT, published_at TIMESTAMPTZ,
  PRIMARY KEY (workflow_id, version)
);
CREATE TABLE IF NOT EXISTS workflow_runs (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, workflow_id TEXT NOT NULL, workflow_version INTEGER NOT NULL,
  initiator_id TEXT NOT NULL, identity_snapshot JSONB NOT NULL, input_json JSONB NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('debug','published')),
  status TEXT NOT NULL CHECK (status IN ('queued','running','waiting_approval','succeeded','failed','cancelled','interrupted')),
  definition_snapshot JSONB, definition_checksum TEXT NOT NULL, trace_id TEXT NOT NULL,
  idempotency_key TEXT, lock_version INTEGER NOT NULL DEFAULT 0 CHECK (lock_version >= 0),
  error_code TEXT, error_message TEXT, created_at TIMESTAMPTZ NOT NULL, started_at TIMESTAMPTZ,
  ended_at TIMESTAMPTZ, updated_at TIMESTAMPTZ NOT NULL, expires_at TIMESTAMPTZ,
  missing_refs JSONB,
  recovered_from TEXT,
  CHECK ((mode = 'debug' AND definition_snapshot IS NOT NULL) OR
         (mode = 'published' AND definition_snapshot IS NULL))
);
CREATE TABLE IF NOT EXISTS workflow_step_runs (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, node_id TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  transient_retries INTEGER CHECK (transient_retries >= 0),
  repair_attempts INTEGER CHECK (repair_attempts >= 0),
  status TEXT NOT NULL CHECK (status IN ('pending','running','waiting_approval','succeeded','failed','skipped')),
  input_json JSONB, output_json JSONB, error_code TEXT, error_message TEXT,
  approval_id TEXT, idempotency_key TEXT, side_effect_unknown BOOLEAN NOT NULL DEFAULT FALSE,
  llm_calls INTEGER NOT NULL DEFAULT 0 CHECK (llm_calls >= 0),
  tool_calls INTEGER NOT NULL DEFAULT 0 CHECK (tool_calls >= 0),
  missing_refs JSONB,
  started_at TIMESTAMPTZ, ended_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL,
  UNIQUE (run_id, node_id)
);
CREATE TABLE IF NOT EXISTS workflow_templates (
  id TEXT PRIMARY KEY, scope TEXT NOT NULL CHECK (scope IN ('platform','tenant')), tenant_id TEXT,
  name TEXT NOT NULL, description TEXT, status TEXT NOT NULL CHECK (status IN ('draft','published')),
  current_draft_version INTEGER, latest_published_version INTEGER, created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL, deleted_at TIMESTAMPTZ,
  CHECK ((scope = 'platform' AND tenant_id IS NULL) OR (scope = 'tenant' AND tenant_id IS NOT NULL))
);
CREATE TABLE IF NOT EXISTS workflow_template_versions (
  template_id TEXT NOT NULL, version INTEGER NOT NULL CHECK (version > 0),
  definition_json JSONB NOT NULL, resource_slots JSONB NOT NULL DEFAULT '[]', checksum TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft','published')), created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL, published_by TEXT, published_at TIMESTAMPTZ,
  PRIMARY KEY (template_id, version)
);
CREATE INDEX IF NOT EXISTS idx_workflows_tenant_owner_updated ON workflows(tenant_id, owner_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_workflow_versions_tenant_workflow ON workflow_versions(tenant_id, workflow_id);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_tenant_initiator_created ON workflow_runs(tenant_id, initiator_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_workflow ON workflow_runs(tenant_id, workflow_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_run_idempotency
  ON workflow_runs(tenant_id, workflow_id, initiator_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_workflow_steps_run_created ON workflow_step_runs(run_id, created_at);
CREATE INDEX IF NOT EXISTS idx_workflow_templates_scope_tenant_updated ON workflow_templates(scope, tenant_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_workflow_template_versions_template ON workflow_template_versions(template_id, version);


`;
