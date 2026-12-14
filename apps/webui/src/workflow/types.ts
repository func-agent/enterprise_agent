/**
 * 工作流前端类型 —— 与服务端契约一一对应（见 docs/workflow-v1-design.md 第 5、6、9 节）。
 *
 * 这里只放**结构类型**：DAG 定义是服务端执行的唯一依据，
 * 前端画布只是它的一种视图，保存时必须原样回传定义结构。
 *
 * 节点类型与分支标记直接 re-export 服务端 `packages/workflow-core/src/types.ts`：
 * 这两个联合类型以前在前端各抄一份，服务端加一个节点类型后前端不会跟着变，
 * 画布上就画得出服务端跑不通的节点。走 `@eap/workflow-core/*` 别名（见 vite.config.ts），
 * 取的是**源码**而不是包入口 —— 入口会连带拉进 import 了 node:crypto 的 concurrency.ts。
 */
export type { BranchKind, WorkflowNodeType } from '@eap/workflow-core/types';
import type { BranchKind, WorkflowNodeType } from '@eap/workflow-core/types';

/** 受限引用 —— 只允许指向 `input.*` 与上游节点的已声明输出字段。 */
export interface RefValue {
  $ref: string;
}

/** 可含引用的配置片段：字面量或引用。 */
export type TemplatedValue = unknown;

/** JSON Schema 最小子集。 */
export interface JsonSchema {
  type?: 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array';
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  enum?: unknown[];
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  items?: JsonSchema;
  additionalProperties?: boolean;
}

/** 节点位置 —— 仅用于展示，不参与执行语义。 */
export interface NodePosition {
  x: number;
  y: number;
}

export interface WorkflowNode {
  id: string;
  type: WorkflowNodeType;
  implVersion?: number;
  name?: string;
  position?: NodePosition;
  config?: Record<string, TemplatedValue>;
  inputSchema?: JsonSchema;
  outputSchema?: JsonSchema;
  requiredRefs?: string[];
}

export interface WorkflowEdge {
  id: string;
  source: string;
  target: string;
  branch?: BranchKind;
}

export interface WorkflowLimits {
  maxSteps: number;
  maxLlmCalls: number;
  maxToolCalls: number;
  timeoutMs: number;
  approvalTimeoutMs: number;
}

export interface WorkflowDefinition {
  schemaVersion: number;
  name: string;
  description?: string;
  inputSchema?: JsonSchema;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  limits?: Partial<WorkflowLimits>;
  execution?: {
    mode?: 'sequential' | 'parallel';
    maxParallelism?: number;
  };
  debugMocks?: Record<string, Record<string, unknown>>;
}

export type WorkflowVisibility = 'private' | 'department' | 'tenant';
export type WorkflowVersionStatus = 'draft' | 'in_review' | 'published' | 'rejected';
export type WorkflowRunMode = 'debug' | 'published';
export type WorkflowRunStatus =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | 'waiting_approval';

export type WorkflowStepStatus =
  | 'pending'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'skipped'
  | 'waiting_approval';

export interface WorkflowSummary {
  id: string;
  tenantId: string;
  ownerId: string;
  deptId?: string;
  name: string;
  description?: string;
  visibility: WorkflowVisibility;
  currentDraftVersion?: number;
  latestPublishedVersion?: number;
  /** 装自模板的工作流会记住模板 id 与版本（见 12.2）。 */
  sourceTemplateId?: string;
  sourceTemplateVersion?: number;
  /** 安装时所用模板版本的校验和 —— 与模板最新版本不一致即代表有新版本（见 12.3）。 */
  sourceChecksum?: string;
  createdAt: string;
  updatedAt: string;
  disabledAt?: string;
}

/**
 * 待审队列条目 —— 当前草稿版本处于「审核中」的工作流。
 *
 * 队列是管理员专属的（见设计文档 10.1）：它会暴露他人草稿的存在与作者。
 */
export interface WorkflowReviewQueueItem {
  workflowId: string;
  name: string;
  ownerId: string;
  /** 待审的草稿版本号。 */
  version: number;
  /** 版本作者。 */
  createdBy: string;
  /** 版本最后修改人。 */
  lastModifiedBy?: string;
  /** 送审时间。 */
  submittedAt: string;
  /**
   * 当前管理员能不能审这一条 —— 作者与最后修改人都不能自审。
   *
   * 服务端在审核接口上还会再拒一次，这里只是让界面别给出点不动的按钮。
   */
  canDecide: boolean;
}

export interface WorkflowVersion {
  workflowId: string;
  version: number;
  definition: WorkflowDefinition;
  checksum: string;
  status: WorkflowVersionStatus;
  createdBy: string;
  createdAt: string;
  lastModifiedBy?: string;
  reviewedBy?: string;
  reviewedAt?: string;
  reviewComment?: string;
  publishedBy?: string;
  publishedAt?: string;
}

export interface WorkflowRun {
  id: string;
  tenantId: string;
  workflowId: string;
  workflowVersion: number;
  initiatorId: string;
  input: unknown;
  mode: WorkflowRunMode;
  status: WorkflowRunStatus;
  /** 调试运行启动时固化的定义；草稿后续修改不影响历史运行。 */
  definitionSnapshot?: WorkflowDefinition;
  definitionChecksum: string;
  traceId: string;
  errorCode?: string;
  errorMessage?: string;
  missingRefs?: string[];
  /** 本次运行重放自哪条被中断的运行（人工恢复）。 */
  recoveredFrom?: string;
  parentRunId?: string;
  depth?: number;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  updatedAt: string;
}

export interface WorkflowStepRun {
  id: string;
  runId: string;
  nodeId: string;
  attempt: number;
  status: WorkflowStepStatus;
  input?: unknown;
  output?: unknown;
  errorCode?: string;
  errorMessage?: string;
  approvalId?: string;
  sideEffectUnknown: boolean;
  missingRefs?: string[];
  startedAt?: string;
  endedAt?: string;
  createdAt: string;
  updatedAt: string;
}

/** 资源白名单逐类别校验结果。 */
export type ResourceCheckStatus = 'performed' | 'skipped' | 'not_required';

/** 模板作用域 —— V1 只有平台模板与租户模板，不开放第三方市场（见 12.4）。 */
export type WorkflowTemplateScope = 'platform' | 'tenant';

/** 模板资源槽位类别 —— 与资源白名单分类一一对应。 */
export type WorkflowTemplateSlotKind = 'model' | 'knowledge' | 'tool';

/**
 * 模板资源槽位。
 *
 * 模板里不含租户物理资源：模型、知识范围与工具都变成槽位，
 * 安装时由调用者绑定成自己有权使用的资源（见 12.1、12.2）。
 */
export interface WorkflowTemplateSlot {
  name: string;
  kind: WorkflowTemplateSlotKind;
  label: string;
  /** 引用该槽位的节点。 */
  nodeIds: string[];
}

/** 模板条目 —— 目录列表用。 */
export interface WorkflowTemplateSummary {
  id: string;
  scope: WorkflowTemplateScope;
  tenantId?: string;
  name: string;
  description?: string;
  status: 'draft' | 'published';
  currentDraftVersion?: number;
  latestPublishedVersion?: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** 模板版本 —— 含资源槽位，安装界面要靠它渲染绑定表单。 */
export interface WorkflowTemplateVersion {
  templateId: string;
  version: number;
  checksum: string;
  status: 'draft' | 'published';
  createdBy: string;
  createdAt: string;
  publishedBy?: string;
  publishedAt?: string;
  resourceSlots: WorkflowTemplateSlot[];
}

/** 模板详情 —— 模板条目 + 版本列表。 */
export interface WorkflowTemplateDetail extends WorkflowTemplateSummary {
  versions: WorkflowTemplateVersion[];
}

/** 一次资源绑定 —— 把槽位指向调用者有权使用的真实资源。 */
export interface WorkflowTemplateBinding {
  slot: string;
  value: string;
}

export interface ResourceCheck {
  models: ResourceCheckStatus;
  tools: ResourceCheckStatus;
  knowledgeScopes: ResourceCheckStatus;
}

/** 定义校验问题 —— 与服务端 `ValidationIssue` 同构。 */
export interface ValidationIssue {
  code: string;
  message: string;
  nodeId?: string;
  path?: string;
}

export interface DefinitionValidation {
  ok: boolean;
  issues: ValidationIssue[];
  resourceCheck?: ResourceCheck;
}

/** 运行事件流帧（见 docs/api.md 2.4）。 */
export interface WorkflowRunEvent {
  type: 'snapshot' | 'run_status' | 'step_status' | 'approval_pending' | 'approval_decided' | 'error' | 'done';
  data: Record<string, unknown>;
}

export interface WorkflowRunMetrics {
  window: number;
  statusCounts: Record<string, number>;
  successRate: number;
  averageDurationMs: number;
  waitingApprovals: number;
  errorCounts: Record<string, number>;
  costUsd: number;
}
