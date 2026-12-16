export interface WorkflowTreeLimits {
  maxSteps: number;
  maxLlmCalls: number;
  maxToolCalls: number;
}

export interface WorkflowBudgetReservationRequest {
  tenantId: string;
  rootRunId: string;
  runId: string;
  nodeId: string;
  attempt: number;
  steps: number;
  llmCalls: number;
  toolCalls: number;
  limits: WorkflowTreeLimits;
}

export type WorkflowBudgetReservationResult =
  | { ok: true; remaining: { steps: number; llm: number; tool: number } }
  | { ok: false; code: string; message: string };

export interface WorkflowBudgetSettlement {
  tenantId: string;
  rootRunId: string;
  runId: string;
  nodeId: string;
  attempt: number;
  steps: number;
  llmCalls: number;
  toolCalls: number;
}

export interface WorkflowBudgetStore {
  reserveWorkflowBudget(request: WorkflowBudgetReservationRequest): Promise<WorkflowBudgetReservationResult>;
  settleWorkflowBudget(request: WorkflowBudgetSettlement): Promise<void>;
  /** 读某个根运行的额度计数（不存在 = 还没有预留过）。 */
  getWorkflowBudget(tenantId: string, rootRunId: string): Promise<{
    steps: number; llmCalls: number; toolCalls: number;
  } | undefined>;
  /**
   * 回收某个根运行的额度行（根运行进入终态时调用）。
   *
   * 不回收的话，这张表会随运行数单调增长 —— 额度计数已经没有意义了，
   * 留着只是白占空间。
   */
  deleteWorkflowBudget(tenantId: string, rootRunId: string): Promise<void>;
}

export function invalidWorkflowBudgetAmounts(
  request: Pick<WorkflowBudgetReservationRequest, 'steps' | 'llmCalls' | 'toolCalls' | 'attempt'> & { limits?: WorkflowTreeLimits },
): string | undefined {
  for (const [field, value] of Object.entries({
    attempt: request.attempt,
    steps: request.steps,
    llmCalls: request.llmCalls,
    toolCalls: request.toolCalls,
  })) {
    if (!Number.isSafeInteger(value) || value < 0 || (field === 'attempt' && value === 0)) return `${field} 必须是非负安全整数`;
  }
  if (request.limits) {
    for (const value of Object.values(request.limits)) {
      if (!Number.isSafeInteger(value) || value <= 0) return '运行树额度必须是正整数';
    }
  }
  return undefined;
}

export const SQLITE_WORKFLOW_BUDGET_SCHEMA = `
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
  settled INTEGER NOT NULL DEFAULT 0 CHECK (settled IN (0,1)),
  PRIMARY KEY (tenant_id, run_id, node_id, attempt)
);
CREATE INDEX IF NOT EXISTS idx_workflow_budget_reservations_root
  ON workflow_budget_reservations(tenant_id, root_run_id);
`;

export const PG_WORKFLOW_BUDGET_SCHEMA = `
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
  settled INTEGER NOT NULL DEFAULT 0 CHECK (settled IN (0,1)),
  PRIMARY KEY (tenant_id, run_id, node_id, attempt)
);
CREATE INDEX IF NOT EXISTS idx_workflow_budget_reservations_root
  ON workflow_budget_reservations(tenant_id, root_run_id);
`;
