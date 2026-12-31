/**
 * Agent 服务入口（对应 3.1 的 AgentScope Service —— 多租户注册 / 会话管理 / 分布式协调）。
 *
 * 对外提供 Chat、会话、工具目录与工作流接口；所有模型与工具调用经 agentgateway。
 */
import express, { type NextFunction, type Request, type Response } from 'express';
import {
  assertEgressProxyConfigured,
  asyncHandler,
  config,
  corsMiddleware,
  createLogger,
  buildRateLimiter,
  createMetadataStore,
  epochSourceFromStore,
  type MetadataStore,
  uuid,
} from '@eap/platform-core';
import { authMiddleware, requireIdentity, AuthService, ExternalBaselineService, createExternalBaselineMiddleware, fetchKeycloakUserForBaseline } from '@eap/auth-middleware';
import { GatewayClient, GatewayRequestError, publicErrorText } from './gateway-client.js';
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
import { connectRedisClient, RedisWorkflowConcurrencyPort, type RedisWorkflowClient } from './workflow/redis-concurrency.js';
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
  if (config.cache.kind !== 'redis') {
    throw new Error('Temporal 工作流要求 CACHE_KIND=redis，不能在 API 与 Worker 之间使用进程内租约');
  }
  // 工作流并发租约与会话互斥共用同一个 Redis 客户端（跨副本一致）
  const redisClient: RedisWorkflowClient = await connectRedisClient(config.cache.redisUrl, {
    connectTimeoutMs: config.cache.redisConnectTimeoutMs,
    initTimeoutMs: config.cache.redisInitTimeoutMs,
    maxConnectRetries: config.cache.redisMaxConnectRetries,
  });
  const lifecycle = new SessionLifecycle(redisClient);
  const workflowConcurrency = new RedisWorkflowConcurrencyPort(redisClient);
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
  });
  await workflows.initialize();
  // 对账：把库里的投影和 Temporal 里的执行真相对齐。
  // 没有它，「Temporal 里已结束、库里还是 running」的运行会**永久**占着并发租约
  // （TTL 30 天）—— 用户额度被锁一个月，审批单也永远 pending。
  // —— 会话消息留存：只截断**送进模型**的历史窗口，存储侧此前**永久保留**。
  //    长期不活跃的会话，其消息按保留期清理（会话本身保留）。
  const messageRetentionTimer = setInterval(() => {
    void store.purgeExpiredSessionMessages(Date.now())
      .then((removed) => {
        if (removed) log.info('已清理过期会话消息', { removed });
      })
      .catch((err) => log.warn('会话消息清理失败（本轮跳过，下轮重试）', { error: String(err) }));
  }, 24 * 60 * 60 * 1000);
  messageRetentionTimer.unref?.();

  const reconciler = new WorkflowReconciler({
    store,
    temporal: {
      state: (runId) => workflows.workflowState(runId),
    },
    settleRun: (run, reason) => workflows.settleReconciledRun(run, reason),
    intervalMs: config.workflow.reconcileIntervalMs,
    staleMs: config.workflow.reconcileStaleMs,
    maxPerRound: config.workflow.reconcileMaxPerRound,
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

  // 就绪探针：存储不可用 ⇒ 503（此前只有恒 200 的 /healthz，依赖挂了仍判就绪）
  app.get('/readyz', async (_req, res) => {
    let storeOk = true;
    try {
      await store.listTenants();
    } catch {
      storeOk = false;
    }
    res.status(storeOk ? 200 : 503).json({
      ok: storeOk,
      service: 'agent-core',
      checks: { store: storeOk ? 'ok' : 'unavailable' },
    });
  });

  app.use(authMiddleware(auth));

  if (config.auth.epochEnabled) {
    const baseline = new ExternalBaselineService({
      getAuthEpoch: (tenantId, userId) => store.getAuthEpoch(tenantId, userId),
      ensureAuthEpoch: (tenantId, userId, fingerprint) => store.ensureAuthEpoch(tenantId, userId, fingerprint),
      fetchUser: (userId) => fetchKeycloakUserForBaseline(userId),
    });
    app.use(createExternalBaselineMiddleware(baseline));
  }

  /** 工具目录 */
  app.get('/api/tools', asyncHandler(async (req: Request, res: Response) => {
    try {
      const specs = await runtime.loadTools(req.rawToken!);
      res.json({ data: specs, count: specs.length });
    } catch (err: any) {
      log.warn('拉取工具目录失败', { error: String(err?.message ?? err) });
      res.status(500).json({
        error: err instanceof GatewayRequestError ? publicErrorText(err) : '拉取工具目录失败',
      });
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
      try {
        await store.createSession({
          id: sessionId,
          tenantId: identity.tenantId,
          userId: identity.userId,
          title: message.slice(0, 40),
          createdAt: now,
          updatedAt: now,
          appId: body.appId,
        });
      } catch (err) {
        // 极少数情况（并发提交同一 id）会撞主键：若该会话已存在且属于本人，继续用；
        // 否则原样抛出，不把存储层的 SQL 错误文本回给客户端。
        const existing = await store.getSession(sessionId);
        if (!existing || !hasSessionAccess(existing, identity)) throw err;
      }
    }

    let releaseRun: () => void;
    try {
      releaseRun = await lifecycle.acquireRunAsync(sessionId);
    } catch (err) {
      if (err instanceof SessionConflictError) {
        res.status(409).json({ error: err.message, session_id: sessionId });
        return;
      }
      throw err;
    }

    // 客户端断开 ⇒ 立刻停止 ReAct 循环，避免关页面后仍跑满迭代、照常消耗额度
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableFinished) controller.abort();
    };
    res.on('close', onClose);

    try {
      // 每次对话加载本次运行专属的工具快照，避免并发会话互相覆盖。
      const tools = await runtime.loadTools(req.rawToken!);
      // 技能目录：只列名称与描述；正文由模型按需 skill.read 或用户 @ 带上。
      const skills = await runtime.loadSkillCatalog(req.rawToken!, body.appId);

      const result = await runtime.run({
        identity,
        token: req.rawToken!,
        sessionId,
        message,
        appId: body.appId,
        model: body.model,
        tools,
        signal: controller.signal,
        skillCatalogPrompt: skills.prompt,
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
      log.error('对话失败', {
        sessionId,
        error: String(err?.stack ?? err),
        ...(err instanceof GatewayRequestError ? { responseBody: err.responseBody } : {}),
      });
      if (!res.headersSent && !res.writableEnded) {
        // 网关错误只回固定文案（内部拓扑/凭据状态不回给终端用户）；其它错误保持原有语义
        res.status(500).json({
          error: err instanceof GatewayRequestError ? publicErrorText(err) : (err?.message ?? '对话失败'),
          session_id: sessionId,
        });
      }
    } finally {
      res.off('close', onClose);
      releaseRun();
    }
  }));

  /** AG-UI 标准事件流（控制台流式对话） */
  const aguiChatLimiter = buildRateLimiter({
    limit: config.rateLimit.chatPerMinute,
    redisUrl: config.rateLimit.redisUrl,
    keyPrefix: 'eap:chat:rate-limit',
  });
  app.post('/ag-ui', asyncHandler(createAguiHandler({ runtime, store, lifecycle, rateLimiter: aguiChatLimiter })));

  /** 未捕获异常兜底 —— 异步路由的 rejected promise 必须有出口 */
  app.use(agentErrorHandler);

  // 出网唯一出口守卫（与网关同口径）：生产形态漏配 EGRESS_PROXY_URL 就拒绝启动 ——
  // 工作流的 http 节点也要出网，绕过代理就等于绕过唯一出口。
  assertEgressProxyConfigured();
  const server = app.listen(config.agent.port, config.agent.host, () => {
    log.info('agent-core 已启动', {
      url: `http://${config.agent.host}:${config.agent.port}`,
      gateway: config.gateway.openaiBaseUrl,
    });
  });

  const shutdown = async () => {
    try {
      // 先停接新连接并排空在途请求（含 AG-UI 流式对话），最多等 10 秒
      await drainServer(server, 10_000);
      reconciler.stop();
      workflowEvents.close();
      await workflows.close();
      await store.close();
    } catch (err) {
      log.error('关停过程出错，强制退出', { error: String(err) });
    } finally {
      process.exit(0);
    }
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  // 进程级兜底：漏网的 rejection 记日志后继续服务，
  // 避免一次偶发异常把整个 agent-core（含工作流 API）带下线。
  process.on('unhandledRejection', (reason) => {
    log.error('未处理的 Promise rejection', { error: String(reason), stack: reason instanceof Error ? reason.stack : undefined });
  });
}

/** 停止接收新连接并等待在途请求排空，超时后强制放行（关停链必须有上界）。 */
async function drainServer(server: import('node:http').Server, timeoutMs: number): Promise<void> {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      log.warn('关停排空超时，强制关闭连接');
      resolve();
    }, timeoutMs);
    timer.unref?.();
    server.close(() => {
      clearTimeout(timer);
      resolve();
    });
    server.closeIdleConnections?.();
  });
}

main().catch((err) => {
  log.error('agent-core 启动失败', { error: String(err?.stack ?? err) });
  process.exit(1);
});
