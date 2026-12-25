import type {
  WorkflowRunRecord,
  WorkflowRunStatus,
  WorkflowRunTransitionPatch,
  WorkflowStepRunRecord,
  WorkflowStore,
  WorkflowBudgetReservationRequest,
} from '@eap/platform-core';
import { evaluateCondition } from './condition.js';
import {
  InMemoryWorkflowConcurrencyPort,
  resolveConcurrencyLimits,
  type WorkflowConcurrencyLease,
  type WorkflowConcurrencyLimits,
  type WorkflowConcurrencyPort,
} from './concurrency.js';
import { DEFAULT_NODE_TIMEOUT_MS, MAX_NODE_TIMEOUT_MS, STRUCTURE_LIMITS, resolveLimits } from './limits.js';
import { resolveRef } from './refs.js';
import { validateValue } from './schema.js';
import { assertRunTransition, assertStepTransition, canTransitionRun } from './state.js';
import type {
  BranchKind,
  ConditionContext,
  ConditionExpr,
  ValidationContext,
  WorkflowDefinition,
  WorkflowLimits,
  WorkflowNode,
  WorkflowNodeType,
  WorkflowResourceScope,
} from './types.js';
import { getEffectiveOutputSchema, validateDefinition } from './validate.js';

import { WorkflowNodeError } from './errors.js';
import { normalizeMissingRefs, resolveTemplate } from './template.js';
export { WorkflowNodeError, type WorkflowNodeErrorOptions, type WorkflowSideEffect } from './errors.js';

export class WorkflowRuntimeError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options: { cause?: unknown } = {}) {
    super(message, { cause: options.cause });
    this.name = 'WorkflowRuntimeError';
    this.code = code;
  }
}

export interface WorkflowNodeExecutionContext {
  run: WorkflowRunRecord;
  node: WorkflowNode;
  /** 已解析引用后的配置；缺失的可选对象字段会被省略，不会补成 null。 */
  config: Record<string, unknown>;
  input: Record<string, unknown>;
  context: ConditionContext;
  attempt: number;
  /** 从 waiting_approval 恢复时为 true，attempt 不增加。 */
  resuming: boolean;
  signal: AbortSignal;
  /** Agent 等复合节点在调用前必须遵守的剩余额度。 */
  remainingCalls: { llm: number; tool: number };
  /** 部署宿主注入的本次执行上下文；只在线传递，不写入运行记录。 */
  executionContext?: unknown;
  /** 等待审批前持久化的审批单 ID，恢复时原样绑定。 */
  approvalId?: string;
  /**
   * 上一次输出未通过 schema 校验的原因（修复回路）。
   *
   * 处理器据此把校验错误带回模型再问一次，而不是让整条运行直接判死。
   * 只有第一次校验失败时才有值；`undefined` 表示这是首次尝试。
   */
  repairHint?: string;
}

export interface WorkflowNodeSuccess {
  kind: 'success';
  output: Record<string, unknown>;
  /** 复合节点的内部实际调用次数；普通 LLM/工具节点由运行时自动计数。 */
  llmCalls?: number;
  toolCalls?: number;
}

export interface WorkflowNodeWaiting {
  kind: 'waiting_approval';
  approvalId: string;
  /** 本次挂起前已经发生的复合节点内部调用次数。 */
  llmCalls?: number;
  toolCalls?: number;
}

export type WorkflowNodeExecutionResult = WorkflowNodeSuccess | WorkflowNodeWaiting;

export type WorkflowNodeHandler = (
  context: WorkflowNodeExecutionContext,
) => Promise<WorkflowNodeExecutionResult> | WorkflowNodeExecutionResult;

export interface WorkflowRuntimeOptions {
  store: WorkflowStore;
  /** 键为 `${node.type}:${node.implVersion ?? 1}`；input 和 condition 由领域层直接执行。 */
  handlers?: Readonly<Record<string, WorkflowNodeHandler>>;
  now?: () => number;
  createRunId?: () => string;
  createTraceId?: () => string;
  /** 结构化输出校验失败后的修复次数，0–2，默认 1（再问模型一次）。 */
  maxRepairs?: number;
  nodeTimeoutMs?: number;
  /** 缺省为单进程计数器；生产宿主可注入带启动重建能力的 Redis 实现。 */
  concurrency?: WorkflowConcurrencyPort;
  concurrencyLimits?: Partial<WorkflowConcurrencyLimits>;
}

export interface WorkflowStartRequest {
  tenantId: string;
  workflowId: string;
  workflowVersion: number;
  initiatorId: string;
  /** 应用上下文（可选；透传到执行上下文用于技能应用级绑定过滤）。 */
  appId?: string;
  identitySnapshot: Record<string, unknown>;
  input: Record<string, unknown>;
  mode: 'debug' | 'published';
  definition: WorkflowDefinition;
  definitionChecksum: string;
  idempotencyKey?: string;
  /** 本次运行的恢复来源；旧运行保持终态，成功节点作为检查点复用。 */
  recoveredFrom?: string;
  parentRunId?: string;
  depth?: number;
  resources?: WorkflowResourceScope;
  platformLimits?: Partial<WorkflowLimits>;
  expiresAt?: string;
  /** Temporal 启动参数可以携带租约令牌；同一令牌也持久化到运行记录供跨副本释放。 */
  onLease?: (lease: WorkflowConcurrencyLease, run: WorkflowRunRecord) => void;
  /**
   * 复用父运行的并发租约（循环迭代 / 子流程用）。
   *
   * 每次迭代都单独申请租约的话，同一发起人的并发额度会被迭代次数吃光：
   * `perUser` 默认只有 3 —— 父运行占 1，第三次迭代直接 `too_many_running_runs`，
   * 也就是说**通过校验的循环配置跑不起来**。迭代不是独立的顶层运行，
   * 不该各占一份额度。
   */
  reuseParentLease?: boolean;
}

export interface RunProgress {
  steps: number;
  llmCalls: number;
  toolCalls: number;
}

export function restoreProgress(steps: WorkflowStepRunRecord[]): RunProgress {
  return steps.reduce<RunProgress>((progress, step) => {
    if (step.status !== 'pending' && step.status !== 'skipped') progress.steps += 1;
    progress.llmCalls += step.llmCalls ?? 0;
    progress.toolCalls += step.toolCalls ?? 0;
    return progress;
  }, { steps: 0, llmCalls: 0, toolCalls: 0 });
}

function persistentState(
  run: WorkflowRunRecord,
  steps: Iterable<WorkflowStepRunRecord>,
): Record<string, unknown> {
  return {
    input: run.input,
    identitySnapshot: run.identitySnapshot,
    definitionSnapshot: run.definitionSnapshot,
    steps: [...steps].map((step) => ({ nodeId: step.nodeId, input: step.input, output: step.output })),
  };
}

export interface NodeSuccessOutcome {
  kind: 'success';
  step: WorkflowStepRunRecord;
  context: ConditionContext;
  branch?: BranchKind;
}

export interface NodeWaitingOutcome {
  kind: 'waiting_approval';
  step: WorkflowStepRunRecord;
}

interface NodeFailureOutcome {
  kind: 'failed';
  step: WorkflowStepRunRecord;
  code: string;
  message: string;
  /** 单次 Activity 失败后由 Temporal 决定是否重试或走 error 边。 */
  retryable?: boolean;
  repairable?: boolean;
}

export type NodeOutcome = NodeSuccessOutcome | NodeWaitingOutcome | NodeFailureOutcome;

const RETRYABLE_NODE_TYPES = new Set<WorkflowNodeType>(['llm', 'knowledge', 'tool', 'agent', 'http']);

/**
 * 允许「输出不合规 → 带校验错误再问一次」修复回路的节点类型。
 *
 * 只有把模型输出转成结构化数据的节点才有意义：它们的输出要过 schema 校验，
 * 而模型少给一个字段、把数字填成 null 这类偏差，重新采样一次通常就能纠正。
 */
const REPAIRABLE_NODE_TYPES = new Set<WorkflowNodeType>(['llm', 'agent']);
const textEncoder = new TextEncoder();

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 运行的终态集合 —— 进入后不可再转换。 */
const TERMINAL_RUN_STATUSES: readonly WorkflowRunStatus[] = ['succeeded', 'failed', 'cancelled', 'interrupted'];

function isTerminalRunStatus(status: WorkflowRunStatus): boolean {
  return TERMINAL_RUN_STATUSES.includes(status);
}

/** 是否为「运行已被其他执行者推进」类的转换冲突。 */
function isTransitionConflict(error: unknown): boolean {
  return error instanceof WorkflowRuntimeError && error.code === 'run_transition_conflict';
}

function safeMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 2000);
}

function iso(timestamp: number): string {
  return new Date(timestamp).toISOString();
}

interface TreeBudgetAllocation extends Omit<WorkflowBudgetReservationRequest, 'limits'> {
  remaining: { steps: number; llm: number; tool: number };
  settled: boolean;
}

/**
 * 收口挂起中的审批单：等待超时 → expired，运行取消 / 中断 → cancelled。
 *
 * 迁移只在审批单仍是 pending 时生效；返回 false 表示审批单已被别人处理
 * （或已被收口），这是**正常结果**而不是失败 —— 运行状态本身才是权威结论。
 *
 * 这里必须直接调用端口方法（不做 cast、不用可选调用）：
 * 端口一旦缺实现就会在编译期报错，而不是在运行期静默跳过 ——
 * 静默跳过会让审批单永远停在 pending，审批列表里堆满无法处理的僵尸待办（见 8.1）。
 *
 * 注：本包不得引入 platform-core 的运行时依赖（见 tests/workflow-package.test.ts），
 * 因此这里无法打日志；迁移失败的事实由调用方的运行状态体现。
 */
async function closePendingApproval(
  store: WorkflowStore,
  approvalId: string,
  tenantId: string,
  status: 'expired' | 'cancelled',
  decidedAt: string,
): Promise<void> {
  await store.transitionApproval(approvalId, tenantId, 'pending', { status, decidedAt });
}

function canonicalJson(value: unknown): string | undefined {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (typeof value === 'bigint') throw new TypeError('BigInt 不是 JSON 值');
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item) ?? 'null').join(',')}]`;
  if (typeof value === 'object') {
    const entries: string[] = [];
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const encoded = canonicalJson((value as Record<string, unknown>)[key]);
      if (encoded !== undefined) entries.push(`${JSON.stringify(key)}:${encoded}`);
    }
    return `{${entries.join(',')}}`;
  }
  return undefined;
}

function jsonBytes(value: unknown, field: string): number {
  let serialized: string | undefined;
  try {
    serialized = canonicalJson(value);
  } catch (error) {
    throw new WorkflowRuntimeError('invalid_json', `${field} 必须是可序列化的 JSON 值`, { cause: error });
  }
  if (serialized === undefined) {
    throw new WorkflowRuntimeError('invalid_json', `${field} 必须是可序列化的 JSON 值`);
  }
  return textEncoder.encode(serialized).length;
}

function assertPayloadLimit(value: unknown, field: string, limit: number, code: string): void {
  if (jsonBytes(value, field) > limit) {
    throw new WorkflowRuntimeError(code, `${field} 超过大小上限 ${limit} 字节`);
  }
}

function assertUsableDefinition(
  definition: WorkflowDefinition,
  input: Record<string, unknown>,
  context: ValidationContext,
): void {
  const result = validateDefinition(definition, context);
  if (!result.ok) {
    const detail = result.issues.slice(0, 3).map((issue) => `${issue.code}: ${issue.message}`).join('；');
    throw new WorkflowRuntimeError('invalid_definition', detail || '工作流定义不合法');
  }
  const skipped = Object.entries(result.resourceCheck)
    .filter(([, status]) => status === 'skipped')
    .map(([resource]) => resource);
  if (skipped.length > 0) {
    throw new WorkflowRuntimeError(
      'resource_check_required',
      `以下资源必须按当前运行者重新校验：${skipped.join(', ')}`,
    );
  }
  const inputErrors = validateValue(input, definition.inputSchema, '$.input');
  if (inputErrors.length > 0) {
    throw new WorkflowRuntimeError('invalid_input', inputErrors.join('；'));
  }
  assertPayloadLimit(input, '运行输入', STRUCTURE_LIMITS.maxNodePayloadBytes, 'input_too_large');
  assertPayloadLimit(input, '运行输入', STRUCTURE_LIMITS.maxRunStateBytes, 'state_limit_exceeded');
}



/**
 * 找出「声明为必填、却没能解析出来」的引用。
 *
 * 缺省语义是「引用不到就丢字段」（R3），这对读操作无害；
 * 但写工具的关键参数被丢掉后仍照常调用外部系统，会写出错误数据。
 * 作者用 `requiredRefs` 显式声明哪些引用不能缺，这里负责在运行期把它拦下来。
 */
function findMissingRequiredRefs(node: WorkflowNode, missingRefs: readonly string[]): string[] {
  const required = node.requiredRefs;
  if (!required || required.length === 0) return [];
  const missing = new Set(missingRefs);
  return required.filter((ref) => missing.has(ref));
}

function mayWrite(node: WorkflowNode): boolean {
  if (node.type === 'tool' || node.type === 'agent') return true;
  if (node.type !== 'http') return false;
  const config = isRecord(node.config) ? node.config : {};
  return String(config.method ?? 'GET').toUpperCase() !== 'GET';
}

/** 循环节点的最大迭代次数（与运行期口径一致，见 workflow-worker 的 runLoop）。 */
const LOOP_MAX_ITERATIONS = 100;
/** 循环节点未声明 maxIterations 时的默认值（与运行期一致）。 */
const LOOP_DEFAULT_ITERATIONS = 20;
/** 树能容纳的运行数量上限（防止嵌套循环把树级步骤额度撑到无穷）。 */
const TREE_RUN_CAPACITY_CAP = 1000;

/**
 * 定义的**展开系数**：这棵定义最多能展开出多少个子运行。
 *
 * 循环节点的每次迭代都是**独立运行**（各自有自己的 maxSteps），
 * 所以树级步骤额度不能直接照搬单运行的 maxSteps ——
 * 否则「每轮 50 步」会被压成「整棵树 50 步」，
 * 20 条目 × 3 步的循环跑到第 17 轮就被拦（实测）。
 *
 * 口径：定义里所有循环节点的**实际可能迭代数**之积（**递归**含循环体里的循环）。
 * 「实际可能迭代数」= min(maxIterations, items.length)：
 * items 是字面量数组时按它算（`items: []` ⇒ 不展开 ⇒ 系数 0），
 * items 是模板（运行时才知道）时按 maxIterations 算。
 */
function definitionExpansion(definition: WorkflowDefinition, depth = 0): number {
  if (depth > 4) return 0;
  let factor = 1;
  for (const node of definition.nodes) {
    if (node.type !== 'loop') continue;
    const config = isRecord(node.config) ? node.config : {};
    const maxIterations = typeof config.maxIterations === 'number' && Number.isInteger(config.maxIterations)
      ? Math.max(1, Math.min(LOOP_MAX_ITERATIONS, config.maxIterations))
      : LOOP_DEFAULT_ITERATIONS;
    const iterations = Array.isArray(config.items)
      ? Math.min(maxIterations, config.items.length)
      : maxIterations;
    const body = isRecord(config.body) ? config.body as unknown as WorkflowDefinition : undefined;
    factor *= iterations * (body ? definitionExpansion(body, depth + 1) : 1);
  }
  return factor;
}

function abortReason(node: WorkflowNode, signal: AbortSignal): WorkflowNodeError {
  const reason = signal.reason;
  const code = reason instanceof WorkflowRuntimeError && reason.code === 'run_interrupted'
    ? 'run_interrupted'
    : 'run_cancelled';
  const write = mayWrite(node);
  return new WorkflowNodeError(code, code === 'run_interrupted' ? '运行已中断' : '运行已取消', {
    sideEffect: write ? 'write' : ['llm', 'knowledge', 'http'].includes(node.type) ? 'read' : 'none',
    requestSent: write,
    retryable: false,
    cause: reason,
  });
}

function timeoutReason(node: WorkflowNode): WorkflowNodeError {
  const write = mayWrite(node);
  return new WorkflowNodeError('node_timeout', `节点 ${node.id} 执行超时`, {
    sideEffect: write ? 'write' : ['llm', 'knowledge', 'http'].includes(node.type) ? 'read' : 'none',
    requestSent: write,
    // 超时是**运行时自己合成**的错误，不是处理器显式声明的可重试错误。
    // 处理器可能仍在执行（只是没返回），重放等于重复发起同一次外部调用，
    // 与 7.4「只有处理器显式抛出 retryable=true 且 sideEffect=read 才重试」的口径冲突。
    retryable: false,
  });
}

async function invokeWithTimeout(
  node: WorkflowNode,
  parentSignal: AbortSignal,
  timeoutMs: number,
  handler: (signal: AbortSignal) => Promise<WorkflowNodeExecutionResult> | WorkflowNodeExecutionResult,
): Promise<WorkflowNodeExecutionResult> {
  if (parentSignal.aborted) throw abortReason(node, parentSignal);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const forwardAbort = () => controller.abort(abortReason(node, parentSignal));
  parentSignal.addEventListener('abort', forwardAbort, { once: true });
  const aborted = new Promise<never>((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
  });
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = timeoutReason(node);
      controller.abort(error);
      reject(error);
    }, Math.max(1, timeoutMs));
  });
  try {
    return await Promise.race([Promise.resolve().then(() => handler(controller.signal)), aborted, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    parentSignal.removeEventListener('abort', forwardAbort);
  }
}

function normalizeNodeError(error: unknown, node: WorkflowNode): WorkflowNodeError {
  if (error instanceof WorkflowNodeError) return error;
  if (error instanceof WorkflowRuntimeError) {
    return new WorkflowNodeError(error.code, error.message, { sideEffect: 'none', requestSent: false, cause: error });
  }
  const write = mayWrite(node);
  return new WorkflowNodeError('node_execution_failed', safeMessage(error), {
    sideEffect: write ? 'write' : ['llm', 'knowledge', 'http'].includes(node.type) ? 'read' : 'none',
    requestSent: write || node.type === 'http',
    retryable: false,
    cause: error,
  });
}

function normalizeUsage(value: number | undefined, field: string): number {
  if (value === undefined) return 0;
  if (!Number.isInteger(value) || value < 0) {
    throw new WorkflowNodeError('invalid_node_result', `${field} 必须是非负整数`, {
      sideEffect: 'none', requestSent: false,
    });
  }
  return value;
}

/** 祖先链缓存的条目上限（防止长跑进程里无限增长）。 */
const TREE_CHAIN_CACHE_MAX = 512;

export class WorkflowRuntime {
  private readonly store: WorkflowStore;
  private readonly handlers: Readonly<Record<string, WorkflowNodeHandler>>;
  private readonly now: () => number;
  private readonly createRunId: () => string;
  private readonly createTraceId: () => string;
  private readonly maxRepairs: number;
  private readonly nodeTimeoutMs: number;
  private readonly concurrency: WorkflowConcurrencyPort;
  private readonly concurrencyLimits: WorkflowConcurrencyLimits;
  private readonly leases = new Map<string, WorkflowConcurrencyLease>();
  /**
   * 祖先链解析缓存（runId → 根运行 / 合并限额 / 树容量）。
   *
   * 父链与定义快照都是运行创建时定下、**不可变**的 ⇒ 算一次就够。
   * 不缓存的话，每个节点执行都要重走一遍父链（几次运行行读取 + 祖先定义 JSON 解析）。
   */
  private readonly treeChainCache = new Map<string, {
    rootId: string;
    limits: ReturnType<typeof resolveLimits>;
    capacity: number;
  }>();
  /** 复用父租约的运行（循环迭代 / 子流程）：结束时不释放额度。 */
  private readonly reusedLeaseKeys = new Set<string>();
  private readonly starting = new Map<string, Promise<WorkflowRunRecord>>();

  constructor(options: WorkflowRuntimeOptions) {
    this.store = options.store;
    this.handlers = options.handlers ?? {};
    this.now = options.now ?? Date.now;
    this.createRunId = options.createRunId ?? (() => globalThis.crypto.randomUUID());
    this.createTraceId = options.createTraceId ?? (() => globalThis.crypto.randomUUID());
    // 结构化输出的修复回路：默认允许一次「带校验错误再问模型」。
    const maxRepairs = typeof options.maxRepairs === 'number' && Number.isFinite(options.maxRepairs)
      ? options.maxRepairs
      : 1;
    const nodeTimeoutMs = typeof options.nodeTimeoutMs === 'number' && Number.isFinite(options.nodeTimeoutMs) && options.nodeTimeoutMs > 0
      ? options.nodeTimeoutMs
      : DEFAULT_NODE_TIMEOUT_MS;
    this.maxRepairs = Math.max(0, Math.min(2, Math.floor(maxRepairs)));
    this.nodeTimeoutMs = Math.max(1, Math.min(MAX_NODE_TIMEOUT_MS, Math.floor(nodeTimeoutMs)));
    this.concurrency = options.concurrency ?? new InMemoryWorkflowConcurrencyPort();
    this.concurrencyLimits = resolveConcurrencyLimits(options.concurrencyLimits);
  }

  async start(request: WorkflowStartRequest): Promise<WorkflowRunRecord> {
    if (!request.idempotencyKey) return this.startInternal(request);
    const key = JSON.stringify([request.tenantId, request.workflowId, request.initiatorId, request.idempotencyKey]);
    const existing = this.starting.get(key);
    if (existing) {
      // 并发同键：共享同一次初始化，但**仍要比对定义与输入是否一致**。
      // 否则并发同键不同输入的调用方会拿到用别人输入构造的运行，却以为是自己提交的。
      let shared: WorkflowRunRecord;
      try {
        shared = await existing;
      } catch {
        // 共享初始化失败**不等于本请求也失败**：先发起的那次可能在启动阶段就失败
        // （定义不合法、资源白名单不足等），而本请求完全合法。
        // 把别人的失败继承到自己头上会让合法请求被静默丢弃、运行数变成 0，
        // 因此这里回退到自己的初始化路径，由自己的校验与幂等判定决定结果。
        // 直接调 startInternal 而不是 start：否则会再次命中同一个共享 promise 而无限递归。
        return this.startInternal(request);
      }
      return this.matchIdempotentRun(shared, request, canonicalJson(request.input) ?? '');
    }
    const operation = this.startInternal(request);
    this.starting.set(key, operation);
    try {
      return await operation;
    } finally {
      this.starting.delete(key);
    }
  }

  private async startInternal(request: WorkflowStartRequest): Promise<WorkflowRunRecord> {
    // 禁令要**递归**看：loop 的 body 是一张子图，body.debugMocks 同样能让
    // 迭代节点跳过真实处理器、直接吐伪造输出（且不消耗任何额度）。
    // 只看顶层的话，正式发布的工作流把 Mock 塞进循环体就能绕过这道闸门。
    if (request.mode === 'published' && hasDebugMocks(request.definition)) {
      throw new WorkflowRuntimeError('invalid_definition', '正式发布与运行不得携带 Mock 输出');
    }
    if (!request.tenantId || !request.workflowId || !request.initiatorId || !request.definitionChecksum) {
      throw new WorkflowRuntimeError('invalid_run_request', '租户、工作流、发起人及定义校验和不能为空');
    }
    if (!Number.isInteger(request.workflowVersion) || request.workflowVersion <= 0) {
      throw new WorkflowRuntimeError('invalid_run_request', 'workflowVersion 必须是正整数');
    }
    if (request.depth !== undefined && (!Number.isInteger(request.depth) || request.depth < 0 || request.depth > 4)) {
      throw new WorkflowRuntimeError('invalid_run_request', '子流程嵌套深度必须在 0–4 之间');
    }
    if (!isRecord(request.input)) {
      throw new WorkflowRuntimeError('invalid_input', '运行输入必须是对象');
    }
    if (request.appId !== undefined) {
      if (typeof request.appId !== 'string' || !request.appId.trim() || request.appId.trim().length > 64) {
        throw new WorkflowRuntimeError('invalid_run_request', 'appId 必须为 1–64 字符的非空字符串');
      }
    }
    assertUsableDefinition(request.definition, request.input, {
      resources: request.resources,
      platformLimits: request.platformLimits,
    });
    jsonBytes(request.identitySnapshot, '身份快照');
    const inputJson = canonicalJson(request.input);

    if (request.idempotencyKey) {
      const existing = await this.store.getWorkflowRunByIdempotencyKey(
        request.tenantId,
        request.workflowId,
        request.initiatorId,
        request.idempotencyKey,
      );
      if (existing) return this.matchIdempotentRun(existing, request, inputJson!);
    }

    const createdAtMs = this.now();
    const parentDeadline = request.expiresAt === undefined ? Number.POSITIVE_INFINITY : Date.parse(request.expiresAt);
    if (Number.isNaN(parentDeadline)) {
      throw new WorkflowRuntimeError('invalid_run_request', 'expiresAt 必须是合法 ISO 时间');
    }
    const ownDeadline = createdAtMs + resolveLimits(request.definition.limits, request.platformLimits).timeoutMs;
    const timestamp = iso(createdAtMs);
    const expiresAt = iso(Math.min(parentDeadline, ownDeadline));
    const run: WorkflowRunRecord = {
      id: this.createRunId(),
      tenantId: request.tenantId,
      workflowId: request.workflowId,
      workflowVersion: request.workflowVersion,
      initiatorId: request.initiatorId,
      appId: request.appId?.trim(),
      identitySnapshot: request.identitySnapshot,
      input: request.input,
      mode: request.mode,
      status: 'queued',
      definitionSnapshot: request.mode === 'debug' ? request.definition : undefined,
      definitionChecksum: request.definitionChecksum,
      traceId: this.createTraceId(),
      idempotencyKey: request.idempotencyKey,
      recoveredFrom: request.recoveredFrom,
      parentRunId: request.parentRunId,
      depth: request.depth ?? 0,
      lockVersion: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
      expiresAt,
    };
    const pendingSteps: WorkflowStepRunRecord[] = request.definition.nodes.map((node) => ({
      id: `${run.id}:${node.id}`,
      runId: run.id,
      nodeId: node.id,
      attempt: 1,
      transientRetries: 0,
      repairAttempts: 0,
      status: 'pending',
      sideEffectUnknown: false,
      createdAt: timestamp,
      updatedAt: timestamp,
    }));
    assertPayloadLimit(
      persistentState(run, pendingSteps),
      '运行状态',
      STRUCTURE_LIMITS.maxRunStateBytes,
      'state_limit_exceeded',
    );
    const leaseKey = `${run.tenantId}:${run.id}`;
    // —— 顺序：**先落运行行，再抢租约** ——
    //
    // 以前是「先抢租约、后落运行行」，中间那个窗口里：
    //   · 并发重建按运行表重建租约时，这条运行还不在表里 → 它的租约被当成
    //     「陈旧标记」清掉 → 计数偏低 → 并发上限被突破，而且**永久**少放行一个；
    //   · 对账按运行表找孤儿时同理，这条运行会「凭空消失」。
    // 先落行就没有这个窗口：运行在表里、租约还没拿到时，重建按「持有租约」过滤
    // 本来就会跳过它（它还没租约），拿到租约后两边一致。
    let inserted: boolean;
    try {
      inserted = await this.store.insertWorkflowRun(run);
    } catch (error) {
      throw error;
    }
    if (!inserted) {
      if (request.idempotencyKey) {
        const existing = await this.store.getWorkflowRunByIdempotencyKey(
          request.tenantId, request.workflowId, request.initiatorId, request.idempotencyKey,
        );
        if (existing) return this.matchIdempotentRun(existing, request, inputJson!);
      }
      throw new WorkflowRuntimeError('run_already_exists', '运行 ID 或幂等键已存在');
    }
    // 复用父租约的子运行（循环迭代 / 子流程）：不额外占并发额度，也不负责释放。
    const lease = request.reuseParentLease ? undefined : await this.concurrency.acquire({
      runId: run.id,
      tenantId: run.tenantId,
      userId: run.initiatorId,
      workflowId: run.workflowId,
      limits: this.concurrencyLimits,
    });
    if (!lease && !request.reuseParentLease) {
      // 额度不够：刚落的运行行不能留在 queued（那是给对账看的僵尸）→ 直接收成 failed。
      await this.store.transitionWorkflowRun(run.tenantId, run.id, 'queued', 0, {
        status: 'failed', errorCode: 'too_many_running_runs',
        errorMessage: '租户、用户或工作流的并发运行数已达上限',
        endedAt: iso(this.now()), updatedAt: iso(this.now()),
      }).catch(() => undefined);
      throw new WorkflowRuntimeError('too_many_running_runs', '租户、用户或工作流的并发运行数已达上限');
    }
    if (lease) this.leases.set(leaseKey, lease);
    else if (request.reuseParentLease) this.reusedLeaseKeys.add(leaseKey);
    if (lease) request.onLease?.(lease, run);
    if (inserted && lease) {
      // 租约令牌落库：**别的副本**（取消、对账收尾、Worker 侧）要靠它释放这次租约。
      // 落库失败时必须收口运行并释放本地租约，否则 API 报错后会留下 queued 僵尸和 30 天额度占用。
      try {
        if (!await this.store.setWorkflowRunConcurrencyToken(run.tenantId, run.id, lease.token)) {
          throw new WorkflowRuntimeError('lease_token_persistence_failed', '运行租约令牌未能持久化');
        }
      } catch (error) {
        try {
          await this.store.transitionWorkflowRun(run.tenantId, run.id, 'queued', 0, {
            status: 'failed', errorCode: 'lease_token_persistence_failed', errorMessage: safeMessage(error),
            endedAt: iso(this.now()), updatedAt: iso(this.now()),
          });
        } finally {
          await this.releaseLease(leaseKey);
        }
        throw error;
      }
    }
    try {
      for (const step of pendingSteps) {
        if (!await this.store.upsertWorkflowStepRun(request.tenantId, step)) {
          throw new WorkflowRuntimeError('step_persistence_failed', `无法创建节点 ${step.nodeId} 的 pending 记录`);
        }
      }
    } catch (error) {
      try {
        await this.store.transitionWorkflowRun(run.tenantId, run.id, 'queued', 0, {
          status: 'failed', errorCode: 'step_persistence_failed', errorMessage: safeMessage(error),
          endedAt: iso(this.now()), updatedAt: iso(this.now()),
        });
      } finally {
        await this.releaseLease(leaseKey);
      }
      throw error;
    }
    return lease ? { ...run, concurrencyToken: lease.token } : run;
  }

  async cancel(tenantId: string, runId: string): Promise<WorkflowRunRecord> {
    return this.stop(tenantId, runId, 'cancelled');
  }

  async interrupt(
    tenantId: string,
    runId: string,
    reason?: { code: string; message: string },
  ): Promise<WorkflowRunRecord> {
    return this.stop(tenantId, runId, 'interrupted', reason);
  }

  /**
   * 后台推进在**真正进入节点执行之前**失败（资源目录不可达、网关不可用、身份失效等）。
   *
   * 这时运行还停在 `queued`：没有节点被触发，也没有任何外部副作用发生，
   * 但 `start()` 已经占用了并发租约 —— 不把运行收敛到终态，额度就会被一直占着，
   * 运行也会永久卡在 `queued`（客户端只能看到「排队中」，永远等不到结果）。
   * 因此这里把运行置为 `failed` 并释放租约，与运行其余失败路径保持同口径。
   */
  async failBeforeExecution(
    tenantId: string,
    runId: string,
    code: string,
    message: string,
  ): Promise<WorkflowRunRecord> {
    const run = await this.store.getWorkflowRun(tenantId, runId);
    if (!run) throw new WorkflowRuntimeError('run_not_found', '运行不存在');
    return this.settleFailure(run, code, message);
  }

  private async releaseLease(key: string): Promise<void> {
    if (this.reusedLeaseKeys.delete(key)) return;
    const lease = this.leases.get(key);
    this.leases.delete(key);
    if (lease) {
      const released = await lease.release();
      // 租约没了，库里那份「持有者令牌」也要清 —— 否则并发重建会按运行表
      // 把它当成还在持租约，重新造出一个谁也释放不了的幽灵租约（额度锁到 TTL）。
      //
      // 但**释放被拒时不能清**：清了就再也没有持有者令牌，
      // 这条租约谁也放不掉 ⇒ 额度锁到 TTL（30 天）。
      if (released !== false) await this.clearPersistedLeaseToken(key);
      return;
    }
    // 租约不在本进程：**用运行记录里持久化的令牌释放**。
    // 多副本部署下取消、对账收尾都落在别的副本上，没有令牌就释放不掉 ——
    // Redis 端口按令牌校验，没有令牌一律拒绝（等于没释放），额度一直被占到 TTL（30 天）。
    const token = await this.persistedLeaseToken(key);
    const released = await this.concurrency.release?.(key, token);
    if (released === false) {
      // 释放被拒（端口侧会 WARN）：保留持有者令牌，等待后续重试。
      return;
    }
    await this.clearPersistedLeaseToken(key);
  }

  /** 清掉运行记录里的租约令牌（租约已释放，运行可能还没落终态）。 */
  private async clearPersistedLeaseToken(key: string): Promise<void> {
    const separator = key.indexOf(':');
    if (separator <= 0) return;
    const tenantId = key.slice(0, separator);
    const runId = key.slice(separator + 1);
    await this.store.setWorkflowRunConcurrencyToken(tenantId, runId, undefined).catch(() => undefined);
  }

  /** 从运行记录里取持久化的租约令牌（键是 `tenantId:runId`）。 */
  private async persistedLeaseToken(key: string): Promise<string | undefined> {
    const separator = key.indexOf(':');
    if (separator <= 0) return undefined;
    const tenantId = key.slice(0, separator);
    const runId = key.slice(separator + 1);
    const run = await this.store.getWorkflowRun(tenantId, runId).catch(() => undefined);
    return run?.concurrencyToken;
  }

  private matchIdempotentRun(
    existing: WorkflowRunRecord,
    request: WorkflowStartRequest,
    inputJson: string,
  ): WorkflowRunRecord {
    let existingInput: string | undefined;
    try {
      existingInput = canonicalJson(existing.input);
    } catch {
      existingInput = undefined;
    }
    if (
      existing.mode !== request.mode ||
      existing.workflowVersion !== request.workflowVersion ||
      existing.definitionChecksum !== request.definitionChecksum ||
      (existing.recoveredFrom ?? '') !== (request.recoveredFrom ?? '') ||
      existingInput !== inputJson
    ) {
      throw new WorkflowRuntimeError('idempotency_conflict', '相同幂等键不能复用于不同定义、版本、模式、恢复来源或输入');
    }
    return existing;
  }

  private async transition(
    run: WorkflowRunRecord,
    status: WorkflowRunRecord['status'],
    patch: Omit<WorkflowRunTransitionPatch, 'status' | 'updatedAt'> & { updatedAt?: string } = {},
  ): Promise<WorkflowRunRecord> {
    assertRunTransition(run.status, status);
    const updated = await this.store.transitionWorkflowRun(
      run.tenantId,
      run.id,
      run.status,
      run.lockVersion,
      { ...patch, status, updatedAt: patch.updatedAt ?? iso(this.now()) },
    );
    if (!updated) {
      throw new WorkflowRuntimeError('run_transition_conflict', '运行已被其他执行者更新，请重新读取后再操作');
    }
    return updated;
  }

  /**
   * 推进运行到终态；与取消方并发时以数据库中的最终状态为准。
   *
   * `cancel()` 与执行器收敛会同时推进同一个运行：先写入的一方决定终态，
   * 后写入的一方必须拿到「最终运行记录」，而不是抛转换冲突让调用方无从判断结果。
   */
  private async transitionToTerminal(
    run: WorkflowRunRecord,
    target: WorkflowRunStatus,
    patch: Omit<WorkflowRunTransitionPatch, 'status' | 'updatedAt'> & { updatedAt?: string } = {},
  ): Promise<WorkflowRunRecord> {
    try {
      return await this.transition(run, target, patch);
    } catch (error) {
      if (!isTransitionConflict(error)) throw error;
      const latest = await this.store.getWorkflowRun(run.tenantId, run.id);
      if (latest && isTerminalRunStatus(latest.status)) return latest;
      throw error;
    }
  }

  /**
   * 汇总本次运行所有步骤的缺失引用。
   *
   * 写入运行终态时调用，让「运行结束后结果是否缺字段」有据可查；
   * 没有缺失时返回 undefined，不写库。
   */
  private async collectMissingRefs(tenantId: string, runId: string): Promise<string[] | undefined> {
    const steps = await this.store.listWorkflowStepRuns(tenantId, runId, { limit: STRUCTURE_LIMITS.maxNodes });
    const refs = new Set<string>();
    for (const step of steps) {
      for (const ref of step.missingRefs ?? []) refs.add(ref);
    }
    return refs.size > 0 ? [...refs].sort() : undefined;
  }

  private async definitionForRun(run: WorkflowRunRecord): Promise<WorkflowDefinition> {
    if (run.mode === 'debug') {
      if (!run.definitionSnapshot) {
        throw new WorkflowRuntimeError('missing_definition', '调试运行缺少定义快照');
      }
      return run.definitionSnapshot as WorkflowDefinition;
    }
    const version = await this.store.getWorkflowVersion(run.tenantId, run.workflowId, run.workflowVersion);
    if (!version || version.status !== 'published') {
      throw new WorkflowRuntimeError('missing_definition', '正式运行找不到对应的已发布版本');
    }
    if (version.checksum !== run.definitionChecksum) {
      throw new WorkflowRuntimeError('definition_checksum_mismatch', '运行定义校验和与已发布版本不一致');
    }
    return version.definition as WorkflowDefinition;
  }

  private async reserveTreeBudget(
    run: WorkflowRunRecord,
    definition: WorkflowDefinition,
    nodeId: string,
    attempt: number,
    usage: { steps: number; llmCalls: number; toolCalls: number },
    ownLimits: ReturnType<typeof resolveLimits>,
  ): Promise<TreeBudgetAllocation> {
    // 祖先链（根运行 / 合并限额 / 树容量）可以缓存：
    // 父链与定义快照都是**运行创建时定下、不可变**的 ⇒ 算一次就够。
    // 每个节点都重走一遍链 = 每个节点多几次运行行读取 + 祖先定义 JSON 解析。
    const cached = this.treeChainCache.get(run.id);
    let rootId: string;
    let limits: ReturnType<typeof resolveLimits>;
    let capacity: number;
    if (cached) {
      rootId = cached.rootId;
      limits = cached.limits;
      capacity = cached.capacity;
    } else {
      let root = run;
      limits = ownLimits;
      // 树能容纳多少个运行：链上每个运行的「1 + 展开系数」之积
      // （+1 是这一层自己；展开系数是它能开出的子运行数）。
      capacity = 1 + definitionExpansion(definition);
      const visited = new Set<string>();
      while (root.parentRunId) {
        if (visited.has(root.id)) throw new WorkflowRuntimeError('invalid_run_state', '运行父链存在循环');
        visited.add(root.id);
        const parent = await this.store.getWorkflowRun(run.tenantId, root.parentRunId);
        if (!parent) throw new WorkflowRuntimeError('invalid_run_state', '运行父链不完整');
        const parentDefinition = await this.definitionForRun(parent);
        const parentLimits = resolveLimits(parentDefinition.limits);
        capacity *= 1 + definitionExpansion(parentDefinition);
        limits = {
          ...limits,
          maxSteps: Math.min(limits.maxSteps, parentLimits.maxSteps),
          maxLlmCalls: Math.min(limits.maxLlmCalls, parentLimits.maxLlmCalls),
          maxToolCalls: Math.min(limits.maxToolCalls, parentLimits.maxToolCalls),
        };
        root = parent;
      }
      rootId = root.id;
      capacity = Math.min(TREE_RUN_CAPACITY_CAP, Math.max(1, capacity));
      if (this.treeChainCache.size >= TREE_CHAIN_CACHE_MAX) {
        const oldest = this.treeChainCache.keys().next().value;
        if (oldest) this.treeChainCache.delete(oldest);
      }
      this.treeChainCache.set(run.id, { rootId, limits, capacity });
    }
    // 树级**步骤**额度按树容量放宽：循环的每次迭代都是独立运行（各自 maxSteps），
    // 直接用单运行的 maxSteps 会把「每轮 50 步」压成「整棵树 50 步」——
    // 20 条目 × 3 步的循环跑到第 17 轮就被拦（实测）。
    //
    // 外部副作用额度（模型 / 工具调用）**不**放宽：那是整棵树共享的一份硬预算，
    // 正是「两轮循环只能发一次外部调用」这条语义的落点。
    const treeLimits = { ...limits, maxSteps: limits.maxSteps * capacity };
    const reserved = await this.store.reserveWorkflowBudget({
      tenantId: run.tenantId,
      rootRunId: rootId,
      runId: run.id,
      nodeId,
      attempt,
      ...usage,
      limits: treeLimits,
    });
    if (!reserved.ok) {
      throw new WorkflowNodeError(reserved.code, reserved.message, {
        sideEffect: 'none', requestSent: false, retryable: false,
      });
    }
    return {
      tenantId: run.tenantId,
      rootRunId: rootId,
      runId: run.id,
      nodeId,
      attempt,
      ...usage,
      remaining: reserved.remaining,
      settled: false,
    };
  }

  private async settleTreeBudget(
    allocation: TreeBudgetAllocation | undefined,
    usage: { steps: number; llmCalls: number; toolCalls: number },
  ): Promise<void> {
    if (!allocation || allocation.settled) return;
    await this.store.settleWorkflowBudget({
      tenantId: allocation.tenantId,
      rootRunId: allocation.rootRunId,
      runId: allocation.runId,
      nodeId: allocation.nodeId,
      attempt: allocation.attempt,
      ...usage,
    });
    allocation.settled = true;
  }

  private conditionBranch(node: WorkflowNode, context: ConditionContext): BranchKind {
    const expression = isRecord(node.config) ? node.config.condition : undefined;
    const evaluation = evaluateCondition(expression as ConditionExpr | undefined, context);
    if (evaluation.issues.length > 0) {
      throw new WorkflowRuntimeError(
        'condition_evaluation',
        evaluation.issues.map((issue) => `${issue.code}: ${issue.message}`).join('；'),
      );
    }
    return evaluation.value ? 'true' : 'false';
  }

  /**
   * 人工审核节点的分支出口。
   *
   * - 定义里没有任何带分支标记的出边 → 线性流程，按普通节点处理（返回 undefined）。
   * - 有分支标记 → `output.approved` 必须显式给出布尔值：
   *   false 走 `rejected`，true 走 `approved`；缺少对应分支时直接失败，
   *   **不能**默认按通过处理，更不能静默跳过下游继续执行写工具。
   */
  private approvalBranch(definition: WorkflowDefinition, node: WorkflowNode, output: unknown): BranchKind | undefined {
    const labelled = definition.edges.filter((edge) => edge.source === node.id && edge.branch !== undefined);
    if (labelled.length === 0) return undefined;
    const approved = isRecord(output) ? output.approved : undefined;
    if (typeof approved !== 'boolean') {
      throw new WorkflowNodeError(
        'invalid_node_result',
        `审核节点 ${node.id} 必须返回布尔型的 output.approved`,
        { sideEffect: 'none', requestSent: false, retryable: false },
      );
    }
    const branch: BranchKind = approved ? 'approved' : 'rejected';
    if (!labelled.some((edge) => edge.branch === branch)) {
      throw new WorkflowNodeError(
        'approval_branch_missing',
        `审核节点 ${node.id} 缺少 ${branch} 分支`,
        { sideEffect: 'none', requestSent: false, retryable: false },
      );
    }
    return branch;
  }

  private async persistStep(tenantId: string, step: WorkflowStepRunRecord): Promise<void> {
    if (!await this.store.upsertWorkflowStepRun(tenantId, step)) {
      throw new WorkflowRuntimeError('step_persistence_failed', `无法持久化节点 ${step.nodeId} 的状态`);
    }
  }

  private async persistExecutionStep(
    run: WorkflowRunRecord,
    steps: Map<string, WorkflowStepRunRecord>,
    step: WorkflowStepRunRecord,
  ): Promise<void> {
    const next = new Map(steps);
    next.set(step.nodeId, step);
    assertPayloadLimit(
      persistentState(run, next.values()),
      '运行状态',
      STRUCTURE_LIMITS.maxRunStateBytes,
      'state_limit_exceeded',
    );
    await this.persistStep(run.tenantId, step);
    steps.set(step.nodeId, step);
  }

  private async executeNode(args: {
    run: WorkflowRunRecord;
    node: WorkflowNode;
    step: WorkflowStepRunRecord;
    steps: Map<string, WorkflowStepRunRecord>;
    definition: WorkflowDefinition;
    context: ConditionContext;
    limits: ReturnType<typeof resolveLimits>;
    progress: RunProgress;
    deadline: number;
    controller: AbortController;
    resuming: boolean;
    executionContext?: unknown;
    /** Temporal 还要重试时，临时失败不落 failed；最终失败由 failTemporalStep 收口。 */
    deferFailurePersistence?: boolean;
  }): Promise<NodeOutcome> {
    const { run, node, definition, context, limits, progress, deadline, controller, resuming } = args;
    let step = args.step;
    const finishFailure = async (
      code: string,
      message: string,
      sideEffectUnknown = step.sideEffectUnknown,
    ): Promise<NodeFailureOutcome> => {
      if (args.deferFailurePersistence && !sideEffectUnknown) {
        step = {
          ...step,
          status: 'running',
          errorCode: code,
          errorMessage: message,
          updatedAt: iso(this.now()),
        };
        await this.persistExecutionStep(run, args.steps, step);
        return { kind: 'failed', step, code, message };
      }
      assertStepTransition(step.status, 'failed');
      step = {
        ...step,
        status: 'failed',
        errorCode: code,
        errorMessage: message,
        sideEffectUnknown,
        endedAt: iso(this.now()),
        updatedAt: iso(this.now()),
      };
      await this.persistExecutionStep(run, args.steps, step);
      return { kind: 'failed', step, code, message };
    };
    if (step.sideEffectUnknown) {
      return finishFailure('side_effect_unknown', '写操作结果不明，禁止自动重放');
    }
    if (step.status !== 'pending' && !(resuming && step.status === 'waiting_approval')) {
      throw new WorkflowRuntimeError('invalid_step_state', `节点 ${node.id} 不能从 ${step.status} 启动`);
    }
    assertStepTransition(step.status, 'running');
    step = {
      ...step,
      status: 'running',
      startedAt: step.startedAt ?? iso(this.now()),
      endedAt: undefined,
      errorCode: undefined,
      errorMessage: undefined,
      updatedAt: iso(this.now()),
    };
    await this.persistExecutionStep(run, args.steps, step);

    if (controller.signal.aborted) {
      const error = abortReason(node, controller.signal);
      return finishFailure(error.code, error.message);
    }
    if (this.now() >= deadline) return finishFailure('run_timeout', '运行总时限已耗尽');
    if (resuming && step.startedAt && this.now() - Date.parse(step.startedAt) >= limits.approvalTimeoutMs) {
      return finishFailure('approval_timeout', '审批等待时限已耗尽');
    }
    // 修复回路的上下文：上一轮输出没通过 schema 校验时，把校验错误带给模型再问一次。
    let repairHint: string | undefined;
    // 两类额度分别恢复；旧记录无法区分历史尝试类型，保守把既有尝试都计为普通重试。
    let transientRetries = step.transientRetries ?? Math.max(0, step.attempt - 1);
    let repairAttempts = step.repairAttempts ?? 0;
    if (resuming && progress.steps > limits.maxSteps) {
      return finishFailure('step_limit_exceeded', `运行步骤数超过上限 ${limits.maxSteps}`);
    }
    if (!resuming) {
      if (progress.steps >= limits.maxSteps) {
        return finishFailure('step_limit_exceeded', `运行步骤数超过上限 ${limits.maxSteps}`);
      }
      progress.steps += 1;
    }
    // 本次尝试预留的额度类型：处理器返回 waiting_approval 时要退回，
    // 因为那一次只是去申请审批，并没有真正执行外部动作。
    let reservedCall: 'llm' | 'tool' | undefined;

    while (true) {
      if (controller.signal.aborted) {
        const error = abortReason(node, controller.signal);
        return finishFailure(error.code, error.message);
      }
      if (this.now() >= deadline) return finishFailure('run_timeout', '运行总时限已耗尽');
      reservedCall = undefined;
      // 处理器是否已经被调用过 / 是否已经返回结果：
      // 调用过说明外部副作用可能已经发生；返回过说明写操作很可能已经落地，
      // 后续的结果校验失败必须按「结果不确定」留痕。
      // 这两个标志**按 attempt 计**（声明在重试循环内）：
      // 上一轮尝试调用过处理器，不代表本轮也调用过 ——
      // 额度在预留阶段就被拦下时本轮根本没有发生外部调用，
      // 不能把上一轮的证据当成这一轮的写副作用（见 7.4「没有发生调用，就不该计费」）。
      let handlerInvoked = false;
      let handlerCompleted = false;
      let allocation: TreeBudgetAllocation | undefined;
      let observedUsage: { steps: number; llmCalls: number; toolCalls: number } | undefined;
      try {
        let result: WorkflowNodeExecutionResult;
        let branch: BranchKind | undefined;
        if (node.type === 'input' || node.type === 'condition') {
          allocation = await this.reserveTreeBudget(run, args.definition, node.id, step.attempt, {
            steps: resuming ? 0 : 1, llmCalls: 0, toolCalls: 0,
          }, limits);
        }
        if (node.type === 'input') {
          result = { kind: 'success', output: run.input as Record<string, unknown> };
        } else if (node.type === 'condition') {
          branch = this.conditionBranch(node, context);
          result = { kind: 'success', output: {} };
        } else {
          let config: Record<string, unknown>;
          // 恢复路径沿用挂起前持久化的配置与缺失引用，不重新解析。
          let missingRefs = step.missingRefs;
          if (resuming) {
            if (!isRecord(step.input)) {
              throw new WorkflowNodeError('invalid_step_state', '审批恢复缺少挂起前持久化的节点输入', {
                sideEffect: 'none', requestSent: false,
              });
            }
            config = step.input;
          } else {
            const resolved = resolveTemplate(node.config ?? {}, context);
            const value = resolved.missing ? {} : resolved.value;
            if (!isRecord(value)) {
              throw new WorkflowNodeError('invalid_input', '节点配置解析结果必须是对象', {
                sideEffect: 'none', requestSent: false,
              });
            }
            config = value;
            missingRefs = normalizeMissingRefs(resolved.missingRefs);
            if (missingRefs.length > 0) {
              // 缺失引用先落库：后续校验失败时，运行结束后仍能判断缺了哪些字段。
              step = { ...step, missingRefs, updatedAt: iso(this.now()) };
              await this.persistExecutionStep(run, args.steps, step);
            }
            // 必填引用缺失：直接失败，不再继续调用下游。
            // 缺字段本身不总是致命的，但对作者显式声明为「不能缺」的引用，
            // 继续执行意味着拿着残缺参数去调外部系统 —— 那比失败更糟。
            const missingRequired = findMissingRequiredRefs(node, missingRefs);
            if (missingRequired.length > 0) {
              throw new WorkflowNodeError(
                'missing_required_ref',
                `节点 ${node.id} 的必填引用无法解析：${missingRequired.join('、')}`,
                { sideEffect: 'none', requestSent: false, retryable: false },
              );
            }
          }
          const inputErrors = validateValue(config, node.inputSchema, `$.nodes.${node.id}.input`);
          if (inputErrors.length > 0) {
            const missing = inputErrors.some((error) => error.includes('缺少必填字段'));
            throw new WorkflowNodeError(missing ? 'missing_input' : 'invalid_input', inputErrors.join('；'), {
              sideEffect: 'none', requestSent: false, retryable: false,
            });
          }
          assertPayloadLimit(config, `节点 ${node.id} 输入`, STRUCTURE_LIMITS.maxNodePayloadBytes, 'input_too_large');
          const configured: WorkflowStepRunRecord = {
            ...step,
            input: config,
            // 缺失引用必须留痕，否则运行结束后无从判断结果是否缺字段。
            missingRefs: missingRefs && missingRefs.length > 0 ? missingRefs : undefined,
            updatedAt: iso(this.now()),
          };
          await this.persistExecutionStep(run, args.steps, configured);
          step = configured;
          // 额度预留：调用处理器之前先占位，超限就不再发起外部调用。
          // 处理器查找放在额度预留之前：**没有处理器就没有调用，不该占额度**。
          const handler = this.handlers[`${node.type}:${node.implVersion ?? 1}`];
          if (!handler) {
            throw new WorkflowNodeError('missing_node_handler', `未注册 ${node.type}:${node.implVersion ?? 1} 节点处理器`, {
              sideEffect: 'none', requestSent: false,
            });
          }
          const maxIterations = typeof config.maxIterations === 'number' && Number.isInteger(config.maxIterations)
            ? Math.max(1, config.maxIterations)
            : 5;
          allocation = await this.reserveTreeBudget(run, args.definition, node.id, step.attempt, {
            steps: resuming ? 0 : 1,
            llmCalls: node.type === 'llm' ? 1 : node.type === 'agent' ? maxIterations : 0,
            toolCalls: node.type === 'tool' || node.type === 'knowledge' ? 1 : node.type === 'agent' ? maxIterations : 0,
          }, limits);
          // **每次调用都占额度，恢复执行同样要占** —— 否则反复 resume 可以无限超发外部调用。
          if (node.type === 'llm') {
            if (progress.llmCalls >= limits.maxLlmCalls) {
              throw new WorkflowNodeError('llm_call_limit_exceeded', `LLM 调用次数超过上限 ${limits.maxLlmCalls}`, {
                sideEffect: 'none', requestSent: false,
              });
            }
            progress.llmCalls += 1;
            step.llmCalls = (step.llmCalls ?? 0) + 1;
            reservedCall = 'llm';
          }
          if (node.type === 'tool' || node.type === 'knowledge') {
            if (progress.toolCalls >= limits.maxToolCalls) {
              throw new WorkflowNodeError('tool_call_limit_exceeded', `工具调用次数超过上限 ${limits.maxToolCalls}`, {
                sideEffect: 'none', requestSent: false,
              });
            }
            progress.toolCalls += 1;
            step.toolCalls = (step.toolCalls ?? 0) + 1;
            reservedCall = 'tool';
          }
          if (reservedCall) {
            step.updatedAt = iso(this.now());
            await this.persistExecutionStep(run, args.steps, step);
          }
          // 节点级超时优先于平台默认值，两者再与运行剩余时限取小：
          // 单节点不能跑超过整个运行的剩余时间，也不能超过平台硬上限。
          const configuredTimeout = typeof config.timeoutMs === 'number'
            && Number.isFinite(config.timeoutMs)
            && config.timeoutMs > 0
            ? Math.min(Math.floor(config.timeoutMs), MAX_NODE_TIMEOUT_MS)
            : this.nodeTimeoutMs;
          const timeoutMs = Math.min(configuredTimeout, Math.max(1, deadline - this.now()));
          handlerInvoked = true;
          // 每次尝试重新计数：只有处理器真的返回了结果，才算「结果已到手」。
          handlerCompleted = false;
          result = await invokeWithTimeout(node, controller.signal, timeoutMs, (signal) => handler({
            run,
            node,
            config,
            input: run.input as Record<string, unknown>,
            context,
            attempt: step.attempt,
            resuming,
            signal,
            remainingCalls: {
              llm: Math.min(Math.max(0, limits.maxLlmCalls - progress.llmCalls), allocation!.remaining.llm),
              tool: Math.min(Math.max(0, limits.maxToolCalls - progress.toolCalls), allocation!.remaining.tool),
            },
            executionContext: args.executionContext,
            approvalId: step.approvalId,
            repairHint,
          }));
          // 处理器已经返回：外部写操作可能已经落地，后续任何失败都要按「结果不明」留痕。
          handlerCompleted = true;
        }
        if (!result || (result.kind !== 'success' && result.kind !== 'waiting_approval')) {
          throw new WorkflowNodeError('invalid_node_result', '节点处理器返回了未知结果', {
            sideEffect: 'none', requestSent: false,
          });
        }
        if (node.type === 'approval' && result.kind === 'success') {
          // 审核节点按通过/驳回选边；缺少对应分支时直接失败，不静默跳过下游。
          branch = this.approvalBranch(definition, node, result.output);
        }
        const additionalLlmCalls = normalizeUsage(result.llmCalls, 'llmCalls');
        const additionalToolCalls = normalizeUsage(result.toolCalls, 'toolCalls');
        progress.llmCalls += additionalLlmCalls;
        progress.toolCalls += additionalToolCalls;
        step.llmCalls = (step.llmCalls ?? 0) + additionalLlmCalls;
        step.toolCalls = (step.toolCalls ?? 0) + additionalToolCalls;
        observedUsage = {
          steps: resuming ? 0 : 1,
          llmCalls: result.kind === 'waiting_approval' ? 0 : additionalLlmCalls + (reservedCall === 'llm' ? 1 : 0),
          toolCalls: result.kind === 'waiting_approval' ? 0 : additionalToolCalls + (reservedCall === 'tool' ? 1 : 0),
        };
        if (progress.llmCalls > limits.maxLlmCalls) {
          throw new WorkflowNodeError('llm_call_limit_exceeded', `LLM 调用次数超过上限 ${limits.maxLlmCalls}`, {
            sideEffect: 'none', requestSent: false,
          });
        }
        if (progress.toolCalls > limits.maxToolCalls) {
          throw new WorkflowNodeError('tool_call_limit_exceeded', `工具调用次数超过上限 ${limits.maxToolCalls}`, {
            sideEffect: 'none', requestSent: false,
          });
        }
        if (result.kind === 'waiting_approval') {
          if (!result.approvalId) {
            throw new WorkflowNodeError('invalid_node_result', '等待审批结果必须包含 approvalId', {
              sideEffect: 'none', requestSent: false,
            });
          }
          // 这次调用只是去申请审批，没有完成外部动作：退回预留额度。
          // 额度与副作用用**同一口径**：既然没有外部动作，就不该留下「结果不明」的痕迹。
          if (reservedCall === 'llm') {
            progress.llmCalls = Math.max(0, progress.llmCalls - 1);
            step.llmCalls = Math.max(0, (step.llmCalls ?? 1) - 1);
          } else if (reservedCall === 'tool') {
            progress.toolCalls = Math.max(0, progress.toolCalls - 1);
            step.toolCalls = Math.max(0, (step.toolCalls ?? 1) - 1);
          }
          await this.settleTreeBudget(allocation, observedUsage);
          if (resuming) {
            // 审批只能消费一次：恢复执行后不允许再次挂起，
            // 否则同一节点可以被反复 resume，无限次调用处理器而不受额度约束。
            // 处理器这次同样没有完成外部动作 → 不留 `side_effect_unknown`，
            // 不能凭空造出一次「需要人工核查外部系统」的责任。
            return finishFailure('repeated_approval', `节点 ${node.id} 在恢复后不能再次等待审批`);
          }
          assertStepTransition(step.status, 'waiting_approval');
          step = { ...step, status: 'waiting_approval', approvalId: result.approvalId, updatedAt: iso(this.now()) };
          await this.persistExecutionStep(run, args.steps, step);
          return { kind: 'waiting_approval', step };
        }
        await this.settleTreeBudget(allocation, observedUsage);
        if (!isRecord(result.output)) {
          throw new WorkflowNodeError('invalid_output', '节点输出必须是对象', {
            sideEffect: 'none', requestSent: false,
          });
        }
        assertPayloadLimit(result.output, `节点 ${node.id} 输出`, STRUCTURE_LIMITS.maxNodePayloadBytes, 'output_too_large');
        const outputErrors = validateValue(
          result.output,
          getEffectiveOutputSchema(node, definition),
          `$.nodes.${node.id}.output`,
        );
        if (outputErrors.length > 0) {
          // 结构化输出不合规：把校验错误带回模型再问一次（修复回路）。
          // 模型少给一个字段、把金额填成 null 这类偏差，重新采样一次通常就能纠正；
          // 直接判死等于让整条运行白跑，已消耗的额度也全部作废。
          const repairable = REPAIRABLE_NODE_TYPES.has(node.type)
            && repairAttempts < this.maxRepairs
            && !step.sideEffectUnknown;
          if (repairable) repairHint = outputErrors.join('；');
          throw new WorkflowNodeError('invalid_output', outputErrors.join('；'), {
            sideEffect: 'none', requestSent: false,
            retryable: repairable,
          });
        }
        const nextContext: ConditionContext = {
          input: context.input,
          nodes: { ...context.nodes, [node.id]: { output: result.output } },
        };
        assertPayloadLimit(nextContext, '运行状态', STRUCTURE_LIMITS.maxRunStateBytes, 'state_limit_exceeded');
        if (controller.signal.aborted) throw abortReason(node, controller.signal);
        assertStepTransition(step.status, 'succeeded');
        const completed: WorkflowStepRunRecord = {
          ...step,
          status: 'succeeded',
          output: result.output,
          errorCode: undefined,
          errorMessage: undefined,
          endedAt: iso(this.now()),
          updatedAt: iso(this.now()),
        };
        await this.persistExecutionStep(run, args.steps, completed);
        step = completed;
        return { kind: 'success', step, context: nextContext, branch };
      } catch (rawError) {
        const error = normalizeNodeError(rawError, node);
        // 复合节点抛错时没有 success 结果可携带用量，错误对象必须带回已发生的调用，
        // 否则 Agent 中途失败会留下 llmCalls/toolCalls=0，后续额度统计失真。
        const failedLlmCalls = normalizeUsage(error.llmCalls, 'llmCalls');
        const failedToolCalls = normalizeUsage(error.toolCalls, 'toolCalls');
        progress.llmCalls += failedLlmCalls;
        progress.toolCalls += failedToolCalls;
        step.llmCalls = (step.llmCalls ?? 0) + failedLlmCalls;
        step.toolCalls = (step.toolCalls ?? 0) + failedToolCalls;
        await this.settleTreeBudget(allocation, observedUsage ?? {
          steps: resuming ? 0 : 1,
          llmCalls: failedLlmCalls + (reservedCall === 'llm' ? 1 : 0),
          toolCalls: failedToolCalls + (reservedCall === 'tool' ? 1 : 0),
        });
        // 已经调用过处理器的写节点，即使失败原因是「返回值不合法」，
        // 外部写操作也可能已经落地 —— 必须留 `side_effect_unknown`，
        // 否则恢复逻辑会误以为这次写是干净的可重放（见 8.3 安全恢复）。
        // 副作用判定以处理器显式声明为准，而不是只看节点类型：
        // - 处理器已返回但结果校验失败 → 写操作可能已经落地，结果不明；
        // - 处理器声明 sideEffect=write 且请求已发出 → 结果不明；
        // - 处理器未完成且明确 requestSent=false（如 401 执行前拒绝）→ 没有外部副作用；
        // - 处理器声明 sideEffect=none 但未排除已发请求 → 保守按结果不明处理；
        // - 处理器声明 sideEffect=read（只读工具）→ 明确没有写副作用，可按只读错误重试。
        const sideEffectUnknown = step.sideEffectUnknown
          || (error.sideEffect === 'write' && error.requestSent)
          || (handlerInvoked && mayWrite(node) && (
            handlerCompleted || (error.sideEffect === 'none' && error.requestSent)
          ));
        const repairRetry = error.code === 'invalid_output'
          && error.retryable
          && repairAttempts < this.maxRepairs
          && !sideEffectUnknown;
        if (!repairRetry) {
          const failed = await finishFailure(error.code, error.message, sideEffectUnknown);
          return {
            ...failed,
            retryable: RETRYABLE_NODE_TYPES.has(node.type) && error.retryable
              && error.sideEffect === 'read' && !sideEffectUnknown,
            repairable: error.code === 'invalid_output' && error.retryable && !sideEffectUnknown,
          };
        }
        repairAttempts += 1;
        step = {
          ...step,
          attempt: step.attempt + 1,
          transientRetries,
          repairAttempts,
          status: 'running',
          startedAt: iso(this.now()),
          errorCode: error.code,
          errorMessage: error.message,
          updatedAt: iso(this.now()),
        };
        await this.persistExecutionStep(run, args.steps, step);
      }
    }
  }

  /** Temporal Activity 的单节点入口；整图调度与普通重试由 Temporal Workflow 决定。 */
  async executeNodeForActivity(args: {
    run: WorkflowRunRecord;
    node: WorkflowNode;
    step: WorkflowStepRunRecord;
    steps: Map<string, WorkflowStepRunRecord>;
    definition: WorkflowDefinition;
    context: ConditionContext;
    limits: ReturnType<typeof resolveLimits>;
    progress: RunProgress;
    deadline: number;
    controller: AbortController;
    resuming: boolean;
    executionContext?: unknown;
    deferFailurePersistence?: boolean;
  }): Promise<NodeOutcome> {
    return this.executeNode(args);
  }

  async definitionForTemporalRun(run: WorkflowRunRecord): Promise<WorkflowDefinition> {
    return this.definitionForRun(run);
  }

  async waitTemporalRun(tenantId: string, runId: string): Promise<WorkflowRunRecord> {
    const run = await this.store.getWorkflowRun(tenantId, runId);
    if (!run) throw new WorkflowRuntimeError('run_not_found', '运行不存在');
    if (run.status !== 'running') return run;
    const updated = await this.store.transitionWorkflowRun(tenantId, runId, 'running', run.lockVersion, {
      status: 'waiting_approval', updatedAt: iso(this.now()),
    });
    if (updated) return updated;
    // 并行分支同时挂起审批：两个 Activity 可能都读到 running + 同一个 lockVersion，
    // 只有一个 CAS 能成功，另一个不该把整个运行判失败 —— 重读看看是不是
    // 已经被兄弟分支推进到 waiting_approval 了（与 beginTemporalRun 同口径）。
    const latest = await this.store.getWorkflowRun(tenantId, runId);
    if (latest?.status === 'waiting_approval') return latest;
    throw new WorkflowRuntimeError('run_transition_conflict', '运行已被其他执行者推进');
  }

  async beginTemporalRun(tenantId: string, runId: string, leaveWaitingApproval = false): Promise<WorkflowRunRecord> {
    const run = await this.store.getWorkflowRun(tenantId, runId);
    if (!run) throw new WorkflowRuntimeError('run_not_found', '运行不存在');
    if (run.status === 'queued' || (leaveWaitingApproval && run.status === 'waiting_approval')) {
      const updated = await this.store.transitionWorkflowRun(tenantId, runId, run.status, run.lockVersion, {
        status: 'running', startedAt: run.startedAt ?? iso(this.now()), updatedAt: iso(this.now()),
      });
      if (updated) return updated;
      const latest = await this.store.getWorkflowRun(tenantId, runId);
      if (latest?.status === 'running') return latest;
      throw new WorkflowRuntimeError('run_transition_conflict', '运行已被其他执行者推进');
    }
    return run;
  }

  async failTemporalStep(
    tenantId: string,
    runId: string,
    nodeId: string,
    code: string,
    message: string,
  ): Promise<WorkflowStepRunRecord> {
    const step = await this.store.getWorkflowStepRun(tenantId, runId, nodeId);
    if (!step) throw new WorkflowRuntimeError('step_not_found', `节点 ${nodeId} 没有运行记录`);
    let failed = step;
    if (step.status !== 'failed') {
      assertStepTransition(step.status, 'failed');
      failed = {
        ...step, status: 'failed' as const, errorCode: code, errorMessage: message,
        endedAt: iso(this.now()), updatedAt: iso(this.now()),
      };
      await this.persistStep(tenantId, failed);
    }
    if (step.approvalId) {
      const approvalStatus = code === 'approval_timeout' || code === 'run_timeout' ? 'expired' : 'cancelled';
      await closePendingApproval(this.store, step.approvalId, tenantId, approvalStatus, iso(this.now()));
    }
    return failed;
  }

  async completeTemporalStep(
    tenantId: string,
    runId: string,
    nodeId: string,
    output: Record<string, unknown>,
  ): Promise<WorkflowStepRunRecord> {
    const run = await this.store.getWorkflowRun(tenantId, runId);
    if (!run) throw new WorkflowRuntimeError('run_not_found', '运行不存在');
    const definition = await this.definitionForRun(run);
    const node = definition.nodes.find((item) => item.id === nodeId);
    if (!node) throw new WorkflowRuntimeError('step_not_found', `节点 ${nodeId} 不在工作流定义中`);
    let step = await this.store.getWorkflowStepRun(tenantId, runId, nodeId);
    if (!step) throw new WorkflowRuntimeError('step_not_found', `节点 ${nodeId} 没有运行记录`);
    if (step.status === 'succeeded') return step;
    const now = iso(this.now());
    let allocation: TreeBudgetAllocation | undefined;
    if (step.status === 'pending') {
      allocation = await this.reserveTreeBudget(run, definition, nodeId, step.attempt, {
        steps: 1, llmCalls: 0, toolCalls: 0,
      }, resolveLimits(definition.limits));
      step = { ...step, status: 'running', startedAt: step.startedAt ?? now, updatedAt: now };
      const steps = new Map((await this.store.listWorkflowStepRuns(tenantId, runId, { limit: STRUCTURE_LIMITS.maxNodes }))
        .map((item) => [item.nodeId, item]));
      await this.persistExecutionStep(run, steps, step);
      await this.settleTreeBudget(allocation, { steps: 1, llmCalls: 0, toolCalls: 0 });
    }
    assertStepTransition(step.status, 'succeeded');
    if (!isRecord(output)) throw new WorkflowRuntimeError('invalid_output', `节点 ${nodeId} 输出必须是对象`);
    assertPayloadLimit(output, `节点 ${nodeId} 输出`, STRUCTURE_LIMITS.maxNodePayloadBytes, 'output_too_large');
    const outputErrors = validateValue(output, getEffectiveOutputSchema(node, definition), `$.nodes.${nodeId}.output`);
    if (outputErrors.length > 0) throw new WorkflowRuntimeError('invalid_output', outputErrors.join('；'));
    const completed = { ...step, status: 'succeeded' as const, output, endedAt: now, updatedAt: now };
    const steps = new Map((await this.store.listWorkflowStepRuns(tenantId, runId, { limit: STRUCTURE_LIMITS.maxNodes }))
      .map((item) => [item.nodeId, item]));
    await this.persistExecutionStep(run, steps, completed);
    return completed;
  }

  async skipTemporalStep(tenantId: string, runId: string, nodeId: string): Promise<WorkflowStepRunRecord> {
    const step = await this.store.getWorkflowStepRun(tenantId, runId, nodeId);
    if (!step) throw new WorkflowRuntimeError('step_not_found', `节点 ${nodeId} 没有运行记录`);
    if (step.status === 'skipped') return step;
    assertStepTransition(step.status, 'skipped');
    const skipped = {
      ...step, status: 'skipped' as const, endedAt: iso(this.now()), updatedAt: iso(this.now()),
    };
    await this.persistStep(tenantId, skipped);
    return skipped;
  }

  async finishTemporalRun(
    tenantId: string,
    runId: string,
    target: 'succeeded' | 'failed',
    options: { code?: string; message?: string; concurrencyToken?: string } = {},
  ): Promise<WorkflowRunRecord> {
    let run = await this.store.getWorkflowRun(tenantId, runId);
    if (!run) throw new WorkflowRuntimeError('run_not_found', '运行不存在');
    const effectiveTarget = target === 'failed' && options.code === 'run_interrupted'
      ? 'interrupted'
      : target === 'failed' && options.code === 'run_cancelled' ? 'cancelled' : target;
    const key = `${tenantId}:${runId}`;
    try {
      if (!isTerminalRunStatus(run.status)) {
        if (run.status === 'waiting_approval' && effectiveTarget === 'succeeded') run = await this.beginTemporalRun(tenantId, runId, true);
        if (!canTransitionRun(run.status, effectiveTarget)) {
          throw new WorkflowRuntimeError('run_transition_conflict', `无法从 ${run.status} 转换为 ${effectiveTarget}`);
        }
        run = await this.transitionToTerminal(run, effectiveTarget, {
          errorCode: options.code,
          errorMessage: options.message,
          endedAt: iso(this.now()),
          missingRefs: await this.collectMissingRefs(tenantId, runId),
        });
      }
      if (target === 'failed') {
        await this.closeTerminalSteps(run, options.code ?? 'run_failed', options.message ?? '运行失败');
      }
      // 根运行进入终态 ⇒ 整棵树结束 ⇒ **回收额度行**。
      // 不回收的话 workflow_run_budgets 会随运行数单调增长（计数已无意义，只是白占空间）。
      if (!run.parentRunId) {
        await this.store.deleteWorkflowBudget?.(tenantId, run.id).catch(() => undefined);
      }
      return run;
    } finally {
      // 复用父租约的运行（循环迭代 / 子流程）不释放额度 ——
      // 否则会**误释放父运行的租约**（同一个 key 语义），或拿不到令牌释放失败。
      if (!this.reusedLeaseKeys.delete(key)) {
        const lease = this.leases.get(key);
        if (lease) await this.releaseLease(key);
        else {
          const token = options.concurrencyToken ?? await this.persistedLeaseToken(key);
          const released = await this.concurrency.release?.(key, token);
          // 释放被拒 ⇒ 租约还在（或者令牌对不上）：
          // **不能**清掉运行记录里的持有者令牌 —— 清了就再也放不掉这条租约，
          // 额度会一直锁到租约 TTL（30 天）。端口侧会 WARN，这里保持静默。
          if (released !== false) await this.clearPersistedLeaseToken(key);
        }
      }
    }
  }

  private async settleFailure(
    run: WorkflowRunRecord,
    code: string,
    message: string,
  ): Promise<WorkflowRunRecord> {
    const latest = await this.store.getWorkflowRun(run.tenantId, run.id);
    if (!latest) throw new WorkflowRuntimeError('run_not_found', '运行不存在');
    const key = `${run.tenantId}:${run.id}`;
    if (isTerminalRunStatus(latest.status)) {
      await this.releaseLease(key);
      return latest;
    }
    const target = code === 'run_cancelled' ? 'cancelled' : code === 'run_interrupted' ? 'interrupted' : 'failed';
    if (!canTransitionRun(latest.status, target)) {
      throw new WorkflowRuntimeError('run_transition_conflict', `无法从 ${latest.status} 转换为 ${target}`);
    }
    const updated = await this.transitionToTerminal(latest, target, {
      errorCode: code,
      errorMessage: message,
      endedAt: iso(this.now()),
      missingRefs: await this.collectMissingRefs(run.tenantId, run.id),
    });
    await this.releaseLease(key);
    return updated;
  }

  private async stop(
    tenantId: string,
    runId: string,
    target: 'cancelled' | 'interrupted',
    reason?: { code: string; message: string },
  ): Promise<WorkflowRunRecord> {
    const code = reason?.code ?? (target === 'cancelled' ? 'run_cancelled' : 'run_interrupted');
    const message = reason?.message ?? (target === 'cancelled' ? '运行已取消' : '运行已中断');
    const key = `${tenantId}:${runId}`;
    const run = await this.store.getWorkflowRun(tenantId, runId);
    if (!run) throw new WorkflowRuntimeError('run_not_found', '运行不存在');
    let finalRun = run;
    if (!isTerminalRunStatus(run.status)) {
      // 与执行器收敛并发时：先写入的一方决定终态，
      // 后写入的一方拿到数据库里的最终运行记录，而不是抛转换冲突。
      finalRun = await this.transitionToTerminal(run, target, {
        errorCode: code,
        errorMessage: message,
        endedAt: iso(this.now()),
        missingRefs: await this.collectMissingRefs(tenantId, runId),
      });
    }
    try {
      // 即使运行已经是终态也要继续收口：进程可能恰好死在「运行落库」与
      // 「步骤 / 审批落库」之间，重试取消必须能清理这部分遗留状态。
      await this.closeTerminalSteps(finalRun, code, message);
      return finalRun;
    } finally {
      await this.releaseLease(key);
    }
  }

  private async closeTerminalSteps(
    run: WorkflowRunRecord,
    fallbackCode: string,
    fallbackMessage: string,
  ): Promise<void> {
    const definition = await this.definitionForRun(run).catch(() => undefined);
    const steps = await this.store.listWorkflowStepRuns(run.tenantId, run.id, {
      limit: STRUCTURE_LIMITS.maxNodes,
    });
    const code = run.errorCode ?? fallbackCode;
    const message = run.errorMessage ?? fallbackMessage;
    const approvalStatus = code === 'approval_timeout' || code === 'run_timeout' ? 'expired' : 'cancelled';
    for (const step of steps) {
      if (step.status === 'running' || step.status === 'waiting_approval') {
        assertStepTransition(step.status, 'failed');
        const node = definition?.nodes.find((item) => item.id === step.nodeId);
        await this.persistStep(run.tenantId, {
          ...step,
          status: 'failed',
          errorCode: code,
          errorMessage: message,
          sideEffectUnknown: step.sideEffectUnknown
            || (step.status === 'running' && node !== undefined && mayWrite(node)),
          endedAt: iso(this.now()),
          updatedAt: iso(this.now()),
        });
      }
      // 崩溃可能发生在步骤已置 failed、审批尚未收口的两次写入之间。
      // 审批是否可收口只看它自身是否仍为 pending，不能依赖步骤仍处于等待态。
      if (step.approvalId) {
        await closePendingApproval(this.store, step.approvalId, run.tenantId, approvalStatus, iso(this.now()));
      }
    }
  }
}

/**
 * 定义里（**含 loop 的 body 子图**）是否藏了 Mock 输出。
 *
 * 递归的理由见调用点：循环体是独立子图，它带的 Mock 一样能顶掉真实执行。
 */
function hasDebugMocks(definition: unknown, depth = 0): boolean {
  // 深度上限：与定义校验的嵌套上限同口径。
  // 不设上限的话，层层嵌套的 body 会先把调用栈打爆（RangeError → 500），
  // 而不是给出「嵌套过深」的校验错误。
  if (depth > 8) return false;
  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) return false;
  const record = definition as { debugMocks?: unknown; nodes?: unknown };
  if (record.debugMocks !== undefined) return true;
  if (!Array.isArray(record.nodes)) return false;
  return record.nodes.some((node) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
    const config = (node as { config?: unknown }).config;
    if (!config || typeof config !== 'object' || Array.isArray(config)) return false;
    const body = (config as { body?: unknown }).body;
    return body !== undefined && hasDebugMocks(body, depth + 1);
  });
}
