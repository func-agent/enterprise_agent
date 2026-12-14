import { Router, type Request, type Response } from 'express';
import { requireIdentity } from '@eap/auth-middleware';
import {
  asyncHandler,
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
    // 成本按 traceId 汇总：**一次**审计查询搞定，而不是每个运行查一次
    // （原来 50 个运行 = 50 次查询，打开一次指标页就把库打满）。
    const auditEvents = await store.listAudit({ tenantId: identity.tenantId, limit: 1000 });
    const costByTrace = new Map<string, number>();
    for (const event of auditEvents) {
      if (!event.traceId) continue;
      costByTrace.set(event.traceId, (costByTrace.get(event.traceId) ?? 0) + (event.costUsd ?? 0));
    }
    for (const run of runs) {
      statusCounts[run.status] = (statusCounts[run.status] ?? 0) + 1;
      if (run.errorCode) errorCounts[run.errorCode] = (errorCounts[run.errorCode] ?? 0) + 1;
      if (run.startedAt && run.endedAt) {
        durationTotal += Math.max(0, Date.parse(run.endedAt) - Date.parse(run.startedAt));
        durationCount += 1;
      }
      costUsd += costByTrace.get(run.traceId) ?? 0;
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
