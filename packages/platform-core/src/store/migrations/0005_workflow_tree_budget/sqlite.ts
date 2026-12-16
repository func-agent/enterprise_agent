export const SQL = `
CREATE TABLE IF NOT EXISTS workflow_run_budgets (
  tenant_id TEXT NOT NULL, root_run_id TEXT NOT NULL,
  steps INTEGER NOT NULL DEFAULT 0 CHECK (steps >= 0),
  llm_calls INTEGER NOT NULL DEFAULT 0 CHECK (llm_calls >= 0),
  tool_calls INTEGER NOT NULL DEFAULT 0 CHECK (tool_calls >= 0),
  PRIMARY KEY (tenant_id, root_run_id)
);
CREATE TABLE IF NOT EXISTS workflow_budget_reservations (
  tenant_id TEXT NOT NULL, root_run_id TEXT NOT NULL, run_id TEXT NOT NULL, node_id TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  steps INTEGER NOT NULL CHECK (steps >= 0),
  llm_calls INTEGER NOT NULL CHECK (llm_calls >= 0),
  tool_calls INTEGER NOT NULL CHECK (tool_calls >= 0),
  PRIMARY KEY (tenant_id, run_id, node_id, attempt)
);
CREATE INDEX IF NOT EXISTS idx_workflow_budget_reservations_root
  ON workflow_budget_reservations(tenant_id, root_run_id);
`;
