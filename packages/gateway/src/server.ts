import express, { type NextFunction, type Request, type Response } from 'express';
import { config, corsMiddleware, createLogger } from '@eap/platform-core';
import { getMaintenanceHealthSummary, refreshMaintenanceOverrides } from './maintenance-status.js';
import { collectMcpJwks } from './jwks.js';
import { authMiddleware } from '@eap/auth-middleware';
import type { AppContext } from './context.js';
import { chatRoutes } from './routes/chat.js';
import { mcpRoutes } from './routes/mcp.js';
import { adminRoutes } from './routes/admin.js';
import { skillRoutes } from './routes/skills.js';
import { appRoutes } from './routes/apps.js';
import { storageRoutes } from './routes/storage.js';
import { authRoutes } from './routes/auth.js';
import { knowledgeRoutes } from './routes/knowledge.js';
import { libraryRoutes } from './routes/library.js';
import { gatewayErrorHandler } from './error-handler.js';
import { ExternalBaselineService, createExternalBaselineMiddleware } from './identity/baseline.js';
import { recordHttpRequest } from './http-metrics.js';
import { KeycloakUserError } from './identity/user-admin.js';

const log = createLogger('gateway:server');

export function createServer(ctx: AppContext) {
  const app = express();
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    next();
  });
  app.use((req, res, next) => {
    const startedAt = Date.now();
    res.on('finish', () => {
      const route = (req.route as { path?: string } | undefined)?.path
        ?? (req.baseUrl ? `${req.baseUrl}` : '');
      recordHttpRequest(req.method, route, res.statusCode, Date.now() - startedAt);
    });
    next();
  });
  app.disable('x-powered-by');
  app.use(corsMiddleware);
  app.use(express.json({ limit: config.security.maxBodyBytes }));

  // 统一访问日志（Authorization 由 logger 自动脱敏）
  app.use((req: Request, res: Response, next: NextFunction) => {
    const started = Date.now();
    res.on('finish', () => {
      log.info('http', {
        method: req.method,
        path: req.path,
        status: res.statusCode,
        ms: Date.now() - started,
        tenant: req.identity?.tenantId,
        user: req.identity?.userId,
      });
    });
    next();
  });

  // 健康检查不鉴权（暴露鉴权模式，便于验收脚本判定令牌来源）
  app.get('/healthz', async (_req, res) => {
    // 多副本一致：反映控制台最新维护开关（10s TTL）；刷新失败不能把存活探针打成 500。
    await refreshMaintenanceOverrides(ctx.store).catch(() => undefined);
    res.json({
      ok: true,
      service: 'agentgateway',
      ts: new Date().toISOString(),
      eap: {
        authMode: config.auth.devMode ? 'dev' : 'oidc',
        issuer: config.auth.issuer.length > 0 ? config.auth.issuer : null,
        cache: {
          configured: config.cache.kind,
          ...ctx.cache.health(),
        },
        // 存储：configured 是运维写的档位（metadata=SQLite / postgres=PG），
        // backend 是**实际**在跑的引擎。两者不一致说明配错了，
        // 必须能一眼看出来，不能只靠启动日志。
        store: {
          configured: config.store.kind,
          backend: ctx.store.kind,
        },
        // 未处理 rejection 的计数：**只给数字，不给错误文本** ——
        // /healthz 是免鉴权的存活探针，错误堆栈不能从这里漏出去。
        // 需要细节的运维走鉴权后的 /metrics 与日志。
        //
        // 刻意用可选链：存活探针**不能因为一个可选观测字段缺失就 500**。
        // 探针 500 = 编排系统判定进程已死并重启它，比它本来要报的问题严重得多。
        unhandledRejections: ctx.rejections?.stats?.() ?? { total: 0, logged: 0, suppressed: 0, lastAt: null },
        // 后台维护（回收站保留期清理 / 孤儿 GC）最近运行摘要：只给数字与模式，不含租户/前缀等配置细节
        maintenance: getMaintenanceHealthSummary(),
      },
    });
  });

  // 就绪探针：与存活探针分开 —— /healthz 恒 200（进程活着，依赖降级只体现在字段里），
  // /readyz 反映依赖：存储不可用 ⇒ 503（摘流量）；缓存降级到进程内 ⇒ 200 但标注 degraded。
  app.get('/readyz', async (_req, res) => {
    let storeOk = true;
    try {
      await ctx.store.listTenants();
    } catch {
      storeOk = false;
    }
    const cache = ctx.cache.health();
    res.status(storeOk ? 200 : 503).json({
      ok: storeOk,
      service: 'agentgateway',
      checks: {
        store: storeOk ? 'ok' : 'unavailable',
        cache: cache.status,
      },
    });
  });

  // 公开的 ES256 公钥集（JWKS）：外部 MCP 可用它校验网关签发的断言；只含公钥，绝不导出 HS256 密钥
  app.get('/.well-known/jwks.json', async (_req, res) => {
    try {
      res.json(await collectMcpJwks());
    } catch {
      res.status(500).json({ error: 'jwks_unavailable' });
    }
  });

  // 其余全部走鉴权中间件（见 4.1 自研鉴权中间件）
  const auth = authMiddleware(ctx.auth);
  app.use(authRoutes(ctx));
  app.use(auth);

  // 外部 IdP 用户首次通过验签时自动建立撤权基线（只建行不撤权），
  // 让对账任务能覆盖「从未被平台改过权限」的外部用户。
  if (config.auth.epochEnabled) {
    const baseline = new ExternalBaselineService({
      getAuthEpoch: (tenantId, userId) => ctx.store.getAuthEpoch(tenantId, userId),
      ensureAuthEpoch: (tenantId, userId, fingerprint) => ctx.store.ensureAuthEpoch(tenantId, userId, fingerprint),
      fetchUser: async (userId) => {
        try {
          const user = await ctx.userAdmin.get(userId);
          return {
            enabled: user.enabled,
            role: user.role,
            tenantId: user.tenantId,
            deptId: user.deptId,
            deptIds: user.deptIds,
            sensitivity: user.sensitivity,
          };
        } catch (err) {
          if (err instanceof KeycloakUserError && err.status === 404) return undefined;
          throw err;
        }
      },
    });
    app.use(createExternalBaselineMiddleware(baseline));
  }

  app.use(chatRoutes(ctx));
  app.use(mcpRoutes(ctx));
  app.use(adminRoutes(ctx));
  app.use(skillRoutes(ctx));
  app.use(appRoutes(ctx));
  app.use(storageRoutes(ctx));
  app.use(knowledgeRoutes(ctx));
  app.use(libraryRoutes(ctx));

  app.use((req: Request, res: Response) => {
    res.status(404).json({ error: 'not_found', path: req.path });
  });

  app.use(gatewayErrorHandler);

  return app;
}
