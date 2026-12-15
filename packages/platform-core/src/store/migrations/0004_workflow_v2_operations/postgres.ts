export const SQL = `
ALTER TABLE workflows ADD COLUMN IF NOT EXISTS disabled_at TIMESTAMPTZ;
ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS parent_run_id TEXT;
ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS depth INTEGER NOT NULL DEFAULT 0 CHECK (depth >= 0 AND depth <= 4);
ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS concurrency_token TEXT;
CREATE TABLE IF NOT EXISTS approval_votes (
  approval_id TEXT NOT NULL, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approved','rejected')), comment TEXT, at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (approval_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_approval_votes_tenant_approval ON approval_votes(tenant_id, approval_id);
CREATE TABLE IF NOT EXISTS workflow_triggers (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, workflow_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('schedule','webhook')), enabled BOOLEAN NOT NULL DEFAULT FALSE,
  config_json JSONB NOT NULL, secret_hash TEXT, temporal_schedule_id TEXT,
  created_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS workflow_webhook_receipts (
  tenant_id TEXT NOT NULL, trigger_id TEXT NOT NULL, body_hash TEXT NOT NULL, received_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tenant_id, trigger_id, body_hash)
);
CREATE INDEX IF NOT EXISTS idx_workflow_triggers_tenant_workflow ON workflow_triggers(tenant_id, workflow_id);
`;
