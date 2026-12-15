/**
 * Agent 服务入口（对应 3.1 的 AgentScope Service —— 多租户注册 / 会话管理 / 分布式协调）。
 *
 * 对外提供 Chat、会话、工具目录与工作流接口；所有模型与工具调用经 agentgateway。
 */
import express, { type Request, type Response } from 'express';
import {
  assertEgressProxyConfigured,
  asyncHandler,
  config,
  corsMiddleware,
  createLogger,
  createMetadataStore,
  epochSourceFromStore,
  type MetadataStore,
  uuid,
} from '@eap/platform-core';
import { authMiddleware, requireIdentity, AuthService } from '@eap/auth-middleware';
import { GatewayClient } from './gateway-client.js';
import { Toolkit } from './toolkit.js';
import { HitlManager } from './hitl.js';
import { AgentRuntime } from './runtime.js';
import { createAguiHandler } from './agui.js';
import { hasSessionAccess } from './session-auth.js';
import { sessionRoutes } from './session-routes.js';
import { SessionConflictError, SessionLifecycle } from './session-lifecycle.js';
import { agentErrorHandler } from './error-handler.js';
import { TemporalWorkflowService } from './workflow/temporal-service.js';
import { WorkflowReconciler } from './workflow/reconciler.js';
import { RedisWorkflowConcurrencyPort } from './workflow/redis-concurrency.js';
import { workflowRoutes, workflowRunRoutes } from './workflow/routes.js';
import { workflowTemplateRoutes } from './workflow/template-routes.js';
import { runRoutes } from './workflow/run-routes.js';
import { WorkflowEventBroker } from './workflow/events.js';
import { workflowTriggerRoutes, workflowWebhookRoutes } from './workflow/trigger-routes.js';

const log = createLogger('agent:main');

async function main() {
  // 走平台统一的工厂：配了 PG 却没给连接串时**启动直接失败**，不静默回落 SQLite。
  const store: MetadataStore = createMetadataStore();
  await store.init();
  log.info('Agent 元数据存储就绪', { store: store.kind });

  const gateway = new GatewayClient(config.gateway.apiRoot);
  const toolkit = new Toolkit();
  const hitl = new HitlManager(store);
  const runtime = new AgentRuntime(gateway, toolkit, hitl, store, {
    maxIterations: config.agent.maxIterations,
    maxHistoryMessages: config.agent.maxHistoryMessages,
    maxHistoryChars: config.agent.maxHistoryChars,
    maxToolResultChars: config.agent.maxToolResultChars,
    approvalTimeoutMs: config.agent.approvalTimeoutMs,
    defaultModel: config.agent.defaultModel,
  });

  // 撤权判定接上同一份权威源（平台库）—— 网关与 Agent Core 必须用同一个口径，
  // 否则「网关拒了、Agent 没拒」就会留下旁路。
  const auth = new AuthService({ epochSource: epochSourceFromStore(store) });
  const lifecycle = new SessionLifecycle();
  const workflowConcurrency = config.cache.kind === 'redis'
    ? await RedisWorkflowConcurrencyPort.connect(config.cache.redisUrl, {
        connectTimeoutMs: config.cache.redisConnectTimeoutMs,
        initTimeoutMs: config.cache.redisInitTimeoutMs,
        maxConnectRetries: config.cache.redisMaxConnectRetries,
      })
    : undefined;
  if (config.cache.kind !== 'redis') {
    throw new Error('Temporal 工作流要求 CACHE_KIND=redis，不能在 API 与 Worker 之间使用进程内租约');
  }
  const workflows = new TemporalWorkflowService({
    store,
    gateway,
    hitl,
    concurrency: workflowConcurrency,
    concurrencyLimits: {
      perTenant: config.workflow.concurrencyPerTenant,
      perUser: config.workflow.concurrencyPerUser,
      perWorkflow: config.workflow.concurrencyPerWorkflow,
    },
    waitingApprovalWarnMs: config.workflow.waitingApprovalWarnMs,
    nodeTimeoutMs: config.workflow.nodeTimeoutMs,
    maxRetries: config.workflow.maxRetries,
    retryDelayMs: config.workflow.retryDelayMs,
    maxRepairs: config.workflow.maxRepairs,
  });
  await workflows.initialize();
  // 对账：把库里的投影和 Temporal 里的执行真相对齐。
  // 没有它，「Temporal 里已结束、库里还是 running」的运行会**永久**占着并发租约
  // （TTL 30 天）—— 用户额度被锁一个月，审批单也永远 pending。
  const reconciler = new WorkflowReconciler({
    store,
    temporal: {
      isAlive: async (runId) => (await workflows.workflowState(runId)) !== 'missing',
      isClosed: async (runId) => (await workflows.workflowState(runId)) === 'closed',
    },
    releaseLease: (run) => workflows.releaseRunLease(run),
    intervalMs: config.workflow.reconcileIntervalMs,
    staleMs: config.workflow.reconcileStaleMs,
  });
  reconciler.start();
  const workflowEvents = new WorkflowEventBroker(store);
  const app = express();
  app.disable('x-powered-by');
  app.use(corsMiddleware);
  app.use('/api/workflow-hooks', express.raw({ type: 'application/json', limit: '64kb' }), workflowWebhookRoutes({
    store, service: workflows,
  }));
  app.use(express.json({ limit: config.security.maxBodyBytes }));

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true, service: 'agent-core', ts: new Date().toISOString() });
  });

  app.use(authMiddleware(auth));

  /** 工具目录 */
  app.get('/api/tools', asyncHandler(async (req: Request, res: Response) => {
    try {
      const specs = await runtime.loadTools(req.rawToken!);
      res.json({ data: specs, count: specs.length });
    } catch (err: any) {
      res.status(500).json({ error: err?.message ?? '拉取工具目录失败' });
    }
  }));

  /** 工作流定义、版本、调试与正式运行 */
  app.use('/api/workflows', workflowRoutes({ store, service: workflows }));
  app.use('/api/workflows', workflowRunRoutes({ store, service: workflows }));
  app.use('/api/workflow-runs', runRoutes({ store, service: workflows, events: workflowEvents }));
  /** 模板市场 —— 平台 / 租户模板的浏览、发布与安装 */
  app.use('/api/workflow-templates', workflowTemplateRoutes({ store, service: workflows }));
  app.use('/api/workflow-triggers', workflowTriggerRoutes({ store, service: workflows }));

  /** 会话列表、历史与删除 */
  app.use('/api/sessions', sessionRoutes(store, lifecycle));

  /** 对话 —— ReAct 循环 */
  app.post('/api/chat', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const body = req.body ?? {};
    const message = String(body.message ?? '').trim();
    if (!message) {
      res.status(400).json({ error: 'message 不能为空' });
      return;
    }

    // 会话：不存在则创建
    let sessionId = body.sessionId ? String(body.sessionId) : '';
    if (sessionId) {
      const session = await store.getSession(sessionId);
      if (!session || !hasSessionAccess(session, identity)) {
        res.status(404).json({ error: '会话不存在' });
        return;
      }
    } else {
      sessionId = uuid();
      const now = new Date().toISOString();
      await store.createSession({
        id: sessionId,
        tenantId: identity.tenantId,
        userId: identity.userId,
        title: message.slice(0, 40),
        createdAt: now,
        updatedAt: now,
        appId: body.appId,
      });
    }

    let releaseRun: () => void;
    try {
      releaseRun = lifecycle.acquireRun(sessionId);
    } catch (err) {
      if (err instanceof SessionConflictError) {
        res.status(409).json({ error: err.message, session_id: sessionId });
        return;
      }
      throw err;
    }

    try {
      // 每次对话加载本次运行专属的工具快照，避免并发会话互相覆盖。
      const tools = await runtime.loadTools(req.rawToken!);

      const result = await runtime.run({
        identity,
        token: req.rawToken!,
        sessionId,
        message,
        appId: body.appId,
        model: body.model,
        tools,
      });

      await store.updateSession(sessionId, { updatedAt: new Date().toISOString() });
      res.json({
        session_id: sessionId,
        content: result.content,
        iterations: result.iterations,
        tool_calls: result.toolCalls,
        trace_id: result.traceId,
      });
    } catch (err: any) {
      log.error('对话失败', { sessionId, error: String(err?.stack ?? err) });
      res.status(500).json({ error: err?.message ?? '对话失败', session_id: sessionId });
    } finally {
      releaseRun();
    }
  }));

  /** AG-UI 标准事件流（控制台流式对话） */
  app.post('/ag-ui', asyncHandler(createAguiHandler({ runtime, store, lifecycle })));

  /** 未捕获异常兜底 —— 异步路由的 rejected promise 必须有出口 */
  app.use(agentErrorHandler);

  // 出网唯一出口守卫（与网关同口径）：生产形态漏配 EGRESS_PROXY_URL 就拒绝启动 ——
  // 工作流的 http 节点也要出网，绕过代理就等于绕过唯一出口。
  assertEgressProxyConfigured();
  app.listen(config.agent.port, config.agent.host, () => {
    log.info('agent-core 已启动', {
      url: `http://${config.agent.host}:${config.agent.port}`,
      gateway: config.gateway.openaiBaseUrl,
    });
  });

  const shutdown = async () => {
    workflowEvents.close();
    await workflows.close();
    await store.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  log.error('agent-core 启动失败', { error: String(err?.stack ?? err) });
  process.exit(1);
});
