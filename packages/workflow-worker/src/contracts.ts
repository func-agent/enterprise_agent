import type { ApprovalRequest, WorkflowRunRecord, WorkflowStepRunRecord } from '@eap/platform-core';
import type { BranchKind, ConditionContext, WorkflowDefinition } from '@eap/workflow-core/types';

export interface TemporalRunArgs {
  tenantId: string;
  runId: string;
  concurrencyToken?: string;
  /** 嵌套深度：普通运行为 0，循环和子流程逐级递增。 */
  depth?: number;
}

export interface LoopIterationArgs extends TemporalRunArgs {
  nodeId: string;
  index: number;
  definition: WorkflowDefinition;
  input: Record<string, unknown>;
}

export interface SubflowRunArgs extends TemporalRunArgs {
  nodeId: string;
  targetWorkflowId: string;
  version: number;
  input: Record<string, unknown>;
}

export interface TriggeredRunArgs {
  tenantId: string;
  triggerId: string;
  eventId: string;
  input?: Record<string, unknown>;
}

export interface LoadedRun extends TemporalRunArgs {
  run: WorkflowRunRecord;
  definition: WorkflowDefinition;
  steps: WorkflowStepRunRecord[];
}

export interface NodeCallArgs extends TemporalRunArgs {
  nodeId: string;
  resuming?: boolean;
  retry?: boolean;
  /** 其它并行节点已经预留的调用额度，防止并发突破运行级上限。 */
  reservedLlmCalls?: number;
  reservedToolCalls?: number;
}

export interface NodeSuccessResult {
  kind: 'success';
  step: WorkflowStepRunRecord;
  context: ConditionContext;
  branch?: BranchKind;
}

export interface NodeWaitingResult {
  kind: 'waiting_approval';
  step: WorkflowStepRunRecord;
}

export interface NodeFailureResult {
  kind: 'failed';
  step: WorkflowStepRunRecord;
  code: string;
  message: string;
  retryable?: boolean;
  repairable?: boolean;
}

export type NodeActivityResult = NodeSuccessResult | NodeWaitingResult | NodeFailureResult;

export interface ApprovalView {
  status: ApprovalRequest['status'];
  decidedBy?: string;
  /** 审批单自己的处理时限（`dueInMinutes` 换算而来）。 */
  dueAt?: string;
}
