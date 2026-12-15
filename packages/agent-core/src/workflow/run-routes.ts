import { Router, type Request, type Response } from 'express';
import { requireIdentity } from '@eap/auth-middleware';
import {
  asyncHandler,
  approvalVotesOf,
  canAccessAssignedApproval,
  formatWorkflowCursor,
  type Identity,
  type MetadataStore,
  type WorkflowRunAvailability,
  type WorkflowRunRecord,
  type WorkflowRunStatus,
  normalizeTimestamp,
} from '@eap/platform-core';
import type { WorkflowEventBroker } from './events.js';
import {
  WorkflowHttpError,
  listOptions,
  workflowMutationGuard,
  recordWorkflowAudit,
  requireObject,
} from './http.js';
import { WorkflowService, workflowActor } from './service.js';

interface RunRouteOptions {
  store: MetadataStore;
  service: WorkflowService;
  events: WorkflowEventBroker;
}

const RUN_STATUSES = new Set<WorkflowRunStatus>([
  'queued', 'running', 'waiting_approval', 'succeeded', 'failed', 'cancelled', 'interrupted',
]);
const RUN_AVAILABILITY = new Set<WorkflowRunAvailability>(['active', 'unavailable']);

async function getRun(store: MetadataStore, identity: Identity, id: string): Promise<WorkflowRunRecord> {
  const run = await store.getWorkflowRun(identity.tenantId, id, workflowActor(identity));
  if (!run) throw new WorkflowHttpError(404, 'run_not_found', '运行不存在');
  return run;
}

function optionalTime(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim() || !Number.isFinite(Date.parse(value))) {
    throw new WorkflowHttpError(400, 'invalid_request', `${field} 必须是合法 ISO 时间`);
  }
  return normalizeTimestamp(value);
}

export function runRoutes(options: RunRouteOptions): Router {
  const { store, service, events } = options;
  const router = Router();
  router.use(workflowMutationGuard);

  router.get('/', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const page = listOptions(req.query);
    const status = req.query.status;
    if (status !== undefined && (typeof status !== 'string' || !RUN_STATUSES.has(status as WorkflowRunStatus))) {
      throw new WorkflowHttpError(400, 'invalid_run_status', '运行状态过滤值非法');
    }
    const workflowId = req.query.workflowId;
    if (workflowId !== undefined && typeof workflowId !== 'string') {
      throw new WorkflowHttpError(400, 'invalid_request', 'workflowId 必须是字符串');
    }
    const workflowAvailability = req.query.workflowAvailability;
    if (workflowAvailability !== undefined && (
      typeof workflowAvailability !== 'string'
      || !RUN_AVAILABILITY.has(workflowAvailability as WorkflowRunAvailability)
    )) {
      throw new WorkflowHttpError(400, 'invalid_run_availability', 'workflowAvailability 只能是 active 或 unavailable');
    }
    const initiatorId = req.query.initiatorId;
    if (initiatorId !== undefined && typeof initiatorId !== 'string') {
      throw new WorkflowHttpError(400, 'invalid_request', 'initiatorId 必须是字符串');
    }
    const from = optionalTime(req.query.from, 'from');
    const to = optionalTime(req.query.to, 'to');
    const errorCode = req.query.errorCode;
    if (errorCode !== undefined && typeof errorCode !== 'string') {
      throw new WorkflowHttpError(400, 'invalid_request', 'errorCode 必须是字符串');
    }
    const data = await store.listWorkflowRuns({
      tenantId: identity.tenantId,
      actor: workflowActor(identity),
      workflowId,
      initiatorId,
      status: status as WorkflowRunStatus | undefined,
      workflowAvailability: workflowAvailability as WorkflowRunAvailability | undefined,
      from,
      to,
      errorCode,
      ...page,
    });
    const last = data.at(-1);
    res.json({
      data,
      nextCursor: data.length === page.limit && last ? formatWorkflowCursor(last.createdAt, last.id) : undefined,
    });
  }));

  router.get('/metrics', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const workflowId = typeof req.query.workflowId === 'string' ? req.query.workflowId : undefined;
    const runs = await store.listWorkflowRuns({
      tenantId: identity.tenantId,
      actor: workflowActor(identity),
      workflowId,
      limit: 50,
    });
    const statusCounts: Record<string, number> = {};
    const errorCounts: Record<string, number> = {};
    let durationTotal = 0;
    let durationCount = 0;
    let costUsd = 0;
    // 只汇总当前指标窗口的 trace，避免最近 1000 条审计把老运行的成本截成 0。
    const costByTrace = await store.sumAuditCostsByTrace(identity.tenantId, runs.map((run) => run.traceId));
    for (const run of runs) {
      statusCounts[run.status] = (statusCounts[run.status] ?? 0) + 1;
      if (run.errorCode) errorCounts[run.errorCode] = (errorCounts[run.errorCode] ?? 0) + 1;
      if (run.startedAt && run.endedAt) {
        durationTotal += Math.max(0, Date.parse(run.endedAt) - Date.parse(run.startedAt));
        durationCount += 1;
      }
      costUsd += costByTrace[run.traceId] ?? 0;
    }
    const terminal = (statusCounts.succeeded ?? 0) + (statusCounts.failed ?? 0)
      + (statusCounts.cancelled ?? 0) + (statusCounts.interrupted ?? 0);
    res.json({ data: {
      window: runs.length,
      statusCounts,
      successRate: terminal > 0 ? (statusCounts.succeeded ?? 0) / terminal : 0,
      averageDurationMs: durationCount > 0 ? Math.round(durationTotal / durationCount) : 0,
      waitingApprovals: statusCounts.waiting_approval ?? 0,
      errorCounts,
      costUsd: Number(costUsd.toFixed(8)),
    } });
  }));

  router.get('/:id', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    res.json({ data: await getRun(store, identity, String(req.params.id)) });
  }));

  router.get('/:id/steps', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const run = await getRun(store, identity, String(req.params.id));
    const page = listOptions(req.query);
    const data = await store.listWorkflowStepRuns(run.tenantId, run.id, {
      actor: workflowActor(identity),
      ...page,
    });
    const last = data.at(-1);
    res.json({
      data,
      nextCursor: data.length === page.limit && last ? formatWorkflowCursor(last.createdAt, last.nodeId) : undefined,
    });
  }));

  router.get('/:id/events', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const run = await getRun(store, identity, String(req.params.id));
    let closeSubscription: (() => void) | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const cleanup = () => {
      closeSubscription?.();
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = undefined;
    };
    closeSubscription = events.subscribe(run, (event) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`);
      // 终态（done）与错误（error）都要收尾：错误事件之后连接继续挂着没有意义，
      // 客户端重连即可拿到最新快照（首帧就是快照，断了也不丢历史）。
      if (event.type === 'done' || event.type === 'error') {
        cleanup();
        res.end();
      }
    });
    if (!closeSubscription) {
      throw new WorkflowHttpError(429, 'too_many_event_subscribers', '同一运行最多允许 5 个事件订阅');
    }
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    res.on('close', cleanup);
    heartbeat = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) res.write(': ping\n\n');
    }, 15_000);
    heartbeat.unref?.();
  }));

  router.post('/:id/cancel', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const run = await service.cancel(identity.tenantId, String(req.params.id), identity);
    await recordWorkflowAudit(store, identity, 'workflow.run.cancel', {
      workflowId: run.workflowId, runId: run.id, actorId: identity.userId,
    }, { traceId: run.traceId, sessionId: run.id });
    res.json({ data: run });
  }));

  router.post('/:id/resume', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const run = await service.resume(identity.tenantId, String(req.params.id), identity, req.rawToken!);
    await recordWorkflowAudit(store, identity, 'workflow.run.resume', {
      workflowId: run.workflowId, runId: run.id, status: run.status, actorId: identity.userId,
    }, { traceId: run.traceId, sessionId: run.id });
    res.status(202).json({ data: run });
  }));

  /**
   * 人工恢复被中断的运行。
   *
   * 中断是终态、不重开（见 8.3 安全恢复）：这里做的是**重放** —— 以原发起人身份
   * 新建一条运行，用原运行的定义、输入与版本再跑一次。
   * 旧运行保持终态留痕，新运行记下 `recoveredFrom`。
   */
  /**
   * 审批已决 → **通知** worker 立刻续跑。
   *
   * 没有它，worker 只能靠轮询发现决定（间隔最长 30 秒），审批人点了「批准」
   * 之后运行还要等一会儿才动。这里由网关在**记票成功后**调用，
   * 让 Temporal 工作流立刻醒来。
   *
   * 授权：调用者必须是这张审批单**指派**的审批人，且已经记票（会签未收口时也允许唤醒）。
   * 请求显式携带 approvalId，支持并行运行同时等待多张审批单；绑定不符就拒绝。
   */
  router.post('/:id/approval-decided', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const runId = String(req.params.id);
    // 唤醒授权来自审批指派与记票，不要求审批人同时拥有私有工作流查看权。
    // 这里只做内部绑定校验，响应不返回运行或步骤内容。
    const run = await store.getWorkflowRun(identity.tenantId, runId);
    if (!run) throw new WorkflowHttpError(404, 'run_not_found', '运行不存在');
    if (!['running', 'waiting_approval'].includes(run.status)) {
      throw new WorkflowHttpError(409, 'run_not_waiting', `运行状态为 ${run.status}，无需唤醒`);
    }
    const body = requireObject(req.body ?? {});
    const approvalId = typeof body.approvalId === 'string' ? body.approvalId.trim() : '';
    if (!approvalId) throw new WorkflowHttpError(400, 'invalid_request', 'approvalId 必须是非空字符串');
    const steps = await store.listWorkflowStepRuns(identity.tenantId, runId, { limit: 200 });
    const waiting = steps.filter((step) => step.status === 'waiting_approval' && step.approvalId === approvalId);
    if (waiting.length !== 1) {
      throw new WorkflowHttpError(409, 'invalid_step_state', '指定审批单不属于当前运行的待审批节点');
    }
    const approval = await store.getApproval(approvalId);
    if (!approval || approval.tenantId !== identity.tenantId) {
      throw new WorkflowHttpError(404, 'approval_not_found', '审批单不存在');
    }
    if (approval.sessionId !== run.id || approval.traceId !== run.traceId) {
      throw new WorkflowHttpError(409, 'approval_binding_mismatch', '审批单与运行或根 Trace 不一致');
    }
    if (!canAccessAssignedApproval(identity, approval)) {
      throw new WorkflowHttpError(403, 'approval_not_assigned', '当前用户不在该审批的处理范围内');
    }
    const voted = approvalVotesOf(approval).some((vote) => vote.userId === identity.userId);
    if (approval.status === 'pending' && !voted) {
      throw new WorkflowHttpError(409, 'approval_decision_required', '当前用户尚未对该审批记票，不能发送决定唤醒');
    }
    const notified = await service.notifyApprovalDecided(identity.tenantId, runId);
    res.status(202).json({ data: { runId, approvalId, notified } });
  }));

  router.post('/:id/recover', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const body = requireObject(req.body ?? {});
    const confirmExternalState = body.confirmExternalState === true;
    const result = await service.replayInterruptedRun(
      identity.tenantId, String(req.params.id), identity, req.rawToken!,
      { confirmExternalState },
    );
    await recordWorkflowAudit(store, identity, 'workflow.run.recover', {
      workflowId: result.run.workflowId, runId: result.run.id, sourceRunId: result.source.id,
      confirmedExternalState: confirmExternalState, actorId: identity.userId,
    }, { traceId: result.run.traceId, sessionId: result.run.id });
    res.status(202).json({ data: result.run });
  }));

  return router;
}
