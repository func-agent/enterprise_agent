import { Context } from '@temporalio/activity';
import {
  WorkflowRuntime,
  WorkflowRuntimeError,
  resolveLimits,
  restoreProgress,
  type WorkflowConcurrencyPort,
  type WorkflowDefinition,
} from '@eap/workflow-core';
import {
  createWorkflowNodeHandlers,
  WorkflowTokenExchanger,
  recordWorkflowAudit,
  resolveWorkflowResourceScope,
  workflowChecksum,
  workflowIdentityFromSnapshot,
  workflowActor,
  type GatewayClient,
  type WorkflowApprovalPort,
  type WorkflowExecutionContext,
} from '@eap/agent-core';
import { findUncertainWriteInChain } from '@eap/agent-core';
import {
  approvalAssignmentOf,
  type ApprovalRequest,
  type MetadataStore,
  type WorkflowRunRecord,
  type WorkflowStepRunRecord,
} from '@eap/platform-core';
import { findSourceChildRun } from './source-child.js';
import type {
  ApprovalView,
  LoadedRun,
  LoopIterationArgs,
  SubflowRunArgs,
  TriggeredRunArgs,
  NodeActivityResult,
  NodeCallArgs,
  TemporalRunArgs,
} from './contracts.js';

export interface ActivityDependencies {
  store: MetadataStore;
  gateway: GatewayClient;
  hitl: WorkflowApprovalPort;
  concurrency: WorkflowConcurrencyPort;
  nodeTimeoutMs?: number;
  maxRepairs?: number;
  runtime?: WorkflowRuntime;
  executionContextForRun?: (run: WorkflowRunRecord) => Promise<WorkflowExecutionContext>;
  /** 直接调用 Activity 的契约测试可注入上下文；生产由 Temporal 提供。 */
  activityContext?: {
    cancellationSignal: AbortSignal;
    heartbeat(details: unknown): void;
  };
}

/**
 * 父运行没有 expiresAt 时（本次落库之前创建的运行），按
 * 「父创建时间 + 父定义运行上限」算父的真实截止。
 *
 * 不能让子运行拿到比父更晚的期限 —— 父期限会形同失效。
 */
function parentDeadlineFallback(parent: WorkflowRunRecord, definition: WorkflowDefinition): string {
  const limit = resolveLimits(definition.limits).timeoutMs;
  const created = Date.parse(parent.createdAt);
  const deadline = (Number.isFinite(created) ? created : Date.now()) + limit;
  return new Date(deadline).toISOString();
}

export function createWorkflowActivities(deps: ActivityDependencies) {
  const runtime = deps.runtime ?? new WorkflowRuntime({
    store: deps.store,
    handlers: createWorkflowNodeHandlers(deps.gateway, deps.hitl, deps.store),
    concurrency: deps.concurrency,
    maxRepairs: deps.maxRepairs,
    nodeTimeoutMs: deps.nodeTimeoutMs,
  });
  const tokens = new WorkflowTokenExchanger();

  const load = async (args: TemporalRunArgs): Promise<LoadedRun> => {
    const run = await deps.store.getWorkflowRun(args.tenantId, args.runId);
    if (!run) throw new WorkflowRuntimeError('run_not_found', '运行不存在');
    const definition = await runtime.definitionForTemporalRun(run);
    const steps = await deps.store.listWorkflowStepRuns(args.tenantId, args.runId, { limit: 200 });
    return { ...args, run, definition, steps };
  };

  const execute = async (args: NodeCallArgs): Promise<NodeActivityResult> => {
    const loaded = await load(args);
    if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(loaded.run.status)) {
      return {
        kind: 'failed',
        step: loaded.steps.find((step) => step.nodeId === args.nodeId)!,
        code: loaded.run.errorCode ?? 'run_already_terminal',
        message: loaded.run.errorMessage ?? '运行已进入终态',
      };
    }
    const run = await runtime.beginTemporalRun(args.tenantId, args.runId);
    if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(run.status)) {
      return {
        kind: 'failed',
        step: loaded.steps.find((step) => step.nodeId === args.nodeId)!,
        code: run.errorCode ?? 'run_already_terminal',
        message: run.errorMessage ?? '运行已进入终态',
      };
    }
    const node = loaded.definition.nodes.find((item) => item.id === args.nodeId);
    const storedStep = loaded.steps.find((step) => step.nodeId === args.nodeId);
    if (!node || !storedStep) throw new WorkflowRuntimeError('step_not_found', `节点 ${args.nodeId} 没有运行记录`);
    let step = storedStep;
    if (args.retry) {
      if (step.sideEffectUnknown) {
        return {
          kind: 'failed', step, code: 'side_effect_unknown', message: '写操作结果不明，禁止自动重试',
        };
      }
      if (step.status !== 'running') {
        return {
          kind: 'failed', step, code: 'invalid_step_state', message: `节点不能从 ${step.status} 重试`,
        };
      }
      step = {
        ...step,
        status: 'pending',
        attempt: step.attempt + 1,
        transientRetries: (step.transientRetries ?? 0) + 1,
      };
    } else if (args.resuming && step.status !== 'waiting_approval') {
      return {
        kind: 'failed', step, code: 'invalid_step_state', message: `节点不能从 ${step.status} 恢复审批`,
      };
    } else if (!args.resuming && step.status !== 'pending') {
      return {
        kind: 'failed', step, code: 'invalid_step_state', message: `节点不能从 ${step.status} 启动`,
      };
    }
    const steps = new Map(loaded.steps.map((item) => [item.nodeId, item]));
    steps.set(step.nodeId, step);
    const context = {
      input: run.input as Record<string, unknown>,
      nodes: Object.fromEntries(loaded.steps
        .filter((item) => item.status === 'succeeded' && item.output !== undefined)
        .map((item) => [item.nodeId, { output: item.output as Record<string, unknown> }])),
    };
    const limits = resolveLimits(loaded.definition.limits);
    const deadline = run.expiresAt ? Date.parse(run.expiresAt) : Date.parse(run.createdAt) + limits.timeoutMs;
    if (!Number.isFinite(deadline)) throw new WorkflowRuntimeError('invalid_run_state', '运行截止时间非法');
    const controller = new AbortController();
    const cancellation = deps.activityContext?.cancellationSignal ?? Context.current().cancellationSignal;
    const abort = () => controller.abort(cancellation.reason);
    cancellation.addEventListener('abort', abort);
    // 取消可能发生在 activity 任务已派发、函数尚未开始之间 ——
    // 已中止的 AbortSignal 不会再触发监听器，必须当场检查，否则取消后仍会把节点跑完
    // （对 HTTP 写节点就是取消后仍然发出外部写请求）。
    if (cancellation.aborted) abort();
    const heartbeat = setInterval(() => {
      if (deps.activityContext) deps.activityContext.heartbeat({ nodeId: args.nodeId, attempt: step.attempt });
      else Context.current().heartbeat({ nodeId: args.nodeId, attempt: step.attempt });
    }, 5000);
    heartbeat.unref?.();
    try {
      const executionContext = deps.executionContextForRun
        ? await deps.executionContextForRun(run)
        : await tokens.forRun(run);
      const outcome = await runtime.executeNodeForActivity({
        run,
        node,
        step,
        steps,
        definition: loaded.definition,
        context,
        limits,
        progress: (() => {
          const progress = restoreProgress([...steps.values()]);
          progress.llmCalls += args.reservedLlmCalls ?? 0;
          progress.toolCalls += args.reservedToolCalls ?? 0;
          return progress;
        })(),
        deadline,
        controller,
        resuming: args.resuming === true,
        executionContext,
        deferFailurePersistence: true,
      });
      if (outcome.kind === 'waiting_approval') await runtime.waitTemporalRun(args.tenantId, args.runId);
      // 恢复路径：只要**已经没有步骤在等审批**了，运行就该从 waiting_approval 回到 running。
      // 不能只看「本次恢复成功」—— 恢复后的节点失败（例如审批被驳回后处理器抛错）时，
      // 运行会一直对外呈现 waiting_approval，尽管已经没有任何待审批的东西。
      if (args.resuming) {
        const latestSteps = await deps.store.listWorkflowStepRuns(args.tenantId, args.runId, { limit: 200 });
        if (!latestSteps.some((item) => item.status === 'waiting_approval')) {
          await runtime.beginTemporalRun(args.tenantId, args.runId, true);
        }
      }
      return outcome;
    } finally {
      clearInterval(heartbeat);
      cancellation.removeEventListener('abort', abort);
    }
  };

  return {
    load,
    execute,
    async createTriggeredRun(args: TriggeredRunArgs): Promise<TemporalRunArgs> {
      try {
        const trigger = await deps.store.getWorkflowTrigger(args.tenantId, args.triggerId);
        if (!trigger || !trigger.enabled) throw new WorkflowRuntimeError('trigger_disabled', '触发器不存在或已停用');
        const workflow = await deps.store.getWorkflow(args.tenantId, trigger.workflowId);
        if (!workflow || workflow.disabledAt) throw new WorkflowRuntimeError('workflow_disabled', '工作流不存在或已停用');
        const version = workflow.latestPublishedVersion;
        if (!version) throw new WorkflowRuntimeError('workflow_not_published', '触发器只能启动已发布工作流');
        const record = await deps.store.getWorkflowVersion(args.tenantId, workflow.id, version);
        if (!record || record.status !== 'published') throw new WorkflowRuntimeError('workflow_not_published', '工作流发布版本不可读');
        const snapshot = trigger.config.identitySnapshot;
        if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
          throw new WorkflowRuntimeError('trigger_identity_missing', '触发器缺少创建者身份快照');
        }
        const identity = workflowIdentityFromSnapshot(args.tenantId, trigger.createdBy, snapshot as Record<string, unknown>);
        const execution = await tokens.forIdentity(identity);
        const resources = await resolveWorkflowResourceScope(deps.store, deps.gateway, execution.identity, execution.accessToken);
        const triggerAppId = typeof trigger.config.appId === 'string' ? trigger.config.appId.trim() : '';
        let concurrencyToken: string | undefined;
        const run = await runtime.start({
          tenantId: args.tenantId,
          workflowId: workflow.id,
          workflowVersion: version,
          initiatorId: trigger.createdBy,
          ...(triggerAppId ? { appId: triggerAppId } : {}),
          identitySnapshot: snapshot as Record<string, unknown>,
          input: (args.input ?? trigger.config.input ?? {}) as Record<string, unknown>,
          mode: 'published',
          definition: record.definition as WorkflowDefinition,
          definitionChecksum: workflowChecksum(record.definition as WorkflowDefinition),
          idempotencyKey: `trigger:${trigger.id}:${args.eventId}`,
          resources,
          onLease: (lease) => { concurrencyToken = lease.token; },
        });
        return { tenantId: args.tenantId, runId: run.id, concurrencyToken };
      } catch (error) {
        if (args.eventId !== 'scheduled') {
          try {
            await deps.store.releaseWebhookReceipt(args.tenantId, args.triggerId, args.eventId);
          } catch (releaseError) {
            throw new WorkflowRuntimeError(
              'trigger_receipt_release_failed',
              `触发运行失败且 Webhook 回执撤回失败：${String(releaseError)}；原始错误：${String(error)}`,
            );
          }
        }
        throw error;
      }
    },
    async createLoopIteration(args: LoopIterationArgs): Promise<TemporalRunArgs> {
      const parent = await deps.store.getWorkflowRun(args.tenantId, args.runId);
      if (!parent) throw new WorkflowRuntimeError('run_not_found', '父运行不存在');
      const identity = workflowIdentityFromSnapshot(parent.tenantId, parent.initiatorId, parent.identitySnapshot);
      const execution = await tokens.forIdentity(identity);
      const resources = await resolveWorkflowResourceScope(deps.store, deps.gateway, execution.identity, execution.accessToken);
      let concurrencyToken: string | undefined;
      const depth = (parent.depth ?? 0) + 1;
      const run = await runtime.start({
        tenantId: parent.tenantId,
        workflowId: parent.workflowId,
        workflowVersion: parent.workflowVersion,
        initiatorId: parent.initiatorId,
        ...(parent.appId ? { appId: parent.appId } : {}),
        identitySnapshot: parent.identitySnapshot,
        input: args.input,
        mode: 'debug',
        definition: args.definition,
        definitionChecksum: workflowChecksum(args.definition),
        idempotencyKey: `loop:${parent.id}:${args.nodeId}:${args.index}`,
        // 父运行是恢复出来的 ⇒ 本次迭代要接着**源父运行的同一轮迭代**跑，
        // 否则源迭代里已成功的写会被重放（幂等键带 parent.id，新父 id 变了）。
        recoveredFrom: await findSourceChildRun(
          deps.store, parent.tenantId, parent.recoveredFrom,
          `loop:${parent.recoveredFrom}:${args.nodeId}:${args.index}`,
        ),
        resources,
        parentRunId: parent.id,
        depth,
        // 父运行的 expiresAt 为空（本次落库之前创建的运行）时，按
        // 「父创建时间 + 父定义运行上限」回落 —— 不能让子运行拿到比父更晚的期限，
        // 否则父期限形同失效。
        expiresAt: parent.expiresAt ?? parentDeadlineFallback(parent, await runtime.definitionForTemporalRun(parent)),
        reuseParentLease: true,
        onLease: (lease) => { concurrencyToken = lease.token; },
      });
      return { tenantId: parent.tenantId, runId: run.id, concurrencyToken, depth };
    },
    async createSubflowRun(args: SubflowRunArgs): Promise<TemporalRunArgs> {
      const parent = await deps.store.getWorkflowRun(args.tenantId, args.runId);
      if (!parent) throw new WorkflowRuntimeError('run_not_found', '父运行不存在');
      const depth = (parent.depth ?? 0) + 1;
      if (depth > 4) throw new WorkflowRuntimeError('subflow_depth_exceeded', '子流程嵌套最多允许 4 层');
      const visited = new Set<string>();
      let cursor: WorkflowRunRecord | undefined = parent;
      while (cursor) {
        if (cursor.workflowId === args.targetWorkflowId) {
          throw new WorkflowRuntimeError('subflow_recursive', '子流程不允许直接或间接递归调用');
        }
        visited.add(cursor.id);
        cursor = cursor.parentRunId
          ? await deps.store.getWorkflowRun(args.tenantId, cursor.parentRunId)
          : undefined;
        if (cursor && visited.has(cursor.id)) {
          throw new WorkflowRuntimeError('subflow_recursive', '子流程父链存在循环');
        }
      }
      const identity = workflowIdentityFromSnapshot(parent.tenantId, parent.initiatorId, parent.identitySnapshot);
      const execution = await tokens.forIdentity(identity);
      const actor = workflowActor(execution.identity);
      const target = await deps.store.getWorkflow(args.tenantId, args.targetWorkflowId, actor);
      if (!target) throw new WorkflowRuntimeError('subflow_not_found', '子流程目标不存在或当前身份不可见');
      if (target.disabledAt) throw new WorkflowRuntimeError('workflow_disabled', '子流程目标已停用');
      const record = await deps.store.getWorkflowVersion(args.tenantId, args.targetWorkflowId, args.version, actor);
      if (!record || record.status !== 'published') {
        throw new WorkflowRuntimeError('subflow_not_published', '子流程必须使用固定的已发布版本');
      }
      const resources = await resolveWorkflowResourceScope(deps.store, deps.gateway, execution.identity, execution.accessToken);
      let concurrencyToken: string | undefined;
      const run = await runtime.start({
        tenantId: parent.tenantId,
        workflowId: args.targetWorkflowId,
        workflowVersion: args.version,
        initiatorId: parent.initiatorId,
        ...(parent.appId ? { appId: parent.appId } : {}),
        identitySnapshot: parent.identitySnapshot,
        input: args.input,
        mode: 'published',
        definition: record.definition as WorkflowDefinition,
        definitionChecksum: workflowChecksum(record.definition as WorkflowDefinition),
        idempotencyKey: `subflow:${parent.id}:${args.nodeId}:${args.targetWorkflowId}:${args.version}`,
        // 同上：接上源父运行里的那一次子流程，避免重放子流程里已成功的写。
        recoveredFrom: await findSourceChildRun(
          deps.store, parent.tenantId, parent.recoveredFrom,
          `subflow:${parent.recoveredFrom}:${args.nodeId}:${args.targetWorkflowId}:${args.version}`,
        ),
        resources,
        parentRunId: parent.id,
        depth,
        // 父运行的 expiresAt 为空（本次落库之前创建的运行）时，按
        // 「父创建时间 + 父定义运行上限」回落 —— 不能让子运行拿到比父更晚的期限，
        // 否则父期限形同失效。
        expiresAt: parent.expiresAt ?? parentDeadlineFallback(parent, await runtime.definitionForTemporalRun(parent)),
        // 同上：子流程复用父运行的租约额度。
        reuseParentLease: true,
        onLease: (lease) => { concurrencyToken = lease.token; },
      });
      return { tenantId: parent.tenantId, runId: run.id, concurrencyToken, depth };
    },
    async completeCompositeStep(args: NodeCallArgs & { output: Record<string, unknown> }): Promise<WorkflowStepRunRecord> {
      return runtime.completeTemporalStep(args.tenantId, args.runId, args.nodeId, args.output);
    },
    async restoreRecoveredSteps(args: TemporalRunArgs & { sourceRunId: string }): Promise<WorkflowStepRunRecord[]> {
      const [source, target] = await Promise.all([
        deps.store.getWorkflowRun(args.tenantId, args.sourceRunId),
        deps.store.getWorkflowRun(args.tenantId, args.runId),
      ]);
      if (!source || !target || target.recoveredFrom !== args.sourceRunId) {
        throw new WorkflowRuntimeError('recovery_source_invalid', '恢复来源与当前运行不匹配');
      }
      if (!['failed', 'interrupted'].includes(source.status)) {
        throw new WorkflowRuntimeError('invalid_run_state', '只有失败或中断运行可以按检查点恢复');
      }
      if (source.workflowId !== target.workflowId || source.workflowVersion !== target.workflowVersion
        || source.definitionChecksum !== target.definitionChecksum) {
        throw new WorkflowRuntimeError('recovery_definition_mismatch', '恢复必须沿用同一工作流版本与定义');
      }
      // 「结果不明」的写操作**禁止**按检查点恢复：
      // 源运行里那一步是 failed + sideEffectUnknown（写请求已发出、结果未知），
      // 它不会被下面的恢复循环带回新运行 → 新运行里这一步仍是 pending →
      // 工作流会**再执行一次**这个写操作 → 外部系统被二次写入。
      //
      // 必须**沿运行链**查（父运行 + 循环迭代 + 子流程）：结果不明的写可能发生在
      // 循环体 / 子流程里 —— 父运行只记一条 loop_failed，只看它自己会漏判。
      const unknown = await findUncertainWriteInChain(deps.store, args.tenantId, args.sourceRunId);
      if (unknown) {
        throw new WorkflowRuntimeError(
          'side_effect_unknown',
          `源运行节点 ${unknown.nodeId} 存在结果不明的写操作，禁止按检查点恢复（避免重复执行外部写入）`,
        );
      }
      const steps = await deps.store.listWorkflowStepRuns(args.tenantId, args.sourceRunId, { limit: 200 });
      const now = new Date().toISOString();
      for (const step of steps.filter((item) => item.status === 'succeeded' || item.status === 'skipped')) {
        const restored = {
          ...step,
          id: `${args.runId}:${step.nodeId}`,
          runId: args.runId,
          attempt: 1,
          createdAt: now,
          updatedAt: now,
        };
        if (!await deps.store.upsertWorkflowStepRun(args.tenantId, restored)) {
          throw new WorkflowRuntimeError('step_persistence_failed', `无法恢复节点 ${step.nodeId} 的检查点`);
        }
      }
      return steps;
    },
    async getApproval(args: TemporalRunArgs & { approvalId: string }): Promise<ApprovalView> {
      const approval: ApprovalRequest | undefined = await deps.store.getApproval(args.approvalId);
      if (!approval || approval.tenantId !== args.tenantId || approval.sessionId !== args.runId) {
        throw new WorkflowRuntimeError('approval_binding_mismatch', '审批单与运行不匹配');
      }
      const assignment = approvalAssignmentOf(approval);
      return { status: approval.status, decidedBy: approval.decidedBy, dueAt: assignment?.dueAt };
    },
    async begin(args: TemporalRunArgs): Promise<WorkflowRunRecord> {
      return runtime.beginTemporalRun(args.tenantId, args.runId);
    },
    async skip(args: NodeCallArgs): Promise<WorkflowStepRunRecord> {
      return runtime.skipTemporalStep(args.tenantId, args.runId, args.nodeId);
    },
    async failStep(args: NodeCallArgs & { code: string; message: string }): Promise<WorkflowStepRunRecord> {
      return runtime.failTemporalStep(args.tenantId, args.runId, args.nodeId, args.code, args.message);
    },
    async finish(args: TemporalRunArgs & {
      target: 'succeeded' | 'failed';
      code?: string;
      message?: string;
    }): Promise<WorkflowRunRecord> {
      const finished = await runtime.finishTemporalRun(args.tenantId, args.runId, args.target, args);
      if (args.target === 'failed') {
        await recordWorkflowAudit(
          deps.store,
          workflowIdentityFromSnapshot(finished.tenantId, finished.initiatorId, finished.identitySnapshot),
          'workflow.run.failed',
          { workflowId: finished.workflowId, runId: finished.id, code: args.code, message: args.message },
          { traceId: finished.traceId, sessionId: finished.id },
        );
      }
      return finished;
    },
  };
}

export type WorkflowActivities = ReturnType<typeof createWorkflowActivities>;
