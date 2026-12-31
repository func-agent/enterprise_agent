/**
 * 通用限流（platform-core）+ 网关资料空间/对话/认证路由限流：
 * - 进程内滑窗与 buildRateLimiter 行为、降级指标渲染；
 * - 资料空间写操作 429 + Retry-After；
 * - /v1/chat/completions 与 /v1/embeddings 共享对话限流；
 * - /v1/auth/dev-token 按 IP 限流。
 */
import { afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import {
  buildRateLimiter,
  config,
  SlidingWindowRateLimiter,
  SqliteMetadataStore,
  type Identity,
} from '@eap/platform-core';
import { libraryRoutes } from '../packages/gateway/src/routes/library.js';
import { chatRoutes } from '../packages/gateway/src/routes/chat.js';
import { authRoutes } from '../packages/gateway/src/routes/auth.js';
import { adminRoutes } from '../packages/gateway/src/routes/admin.js';
import { knowledgeRoutes } from '../packages/gateway/src/routes/knowledge.js';
import {
  recordRateLimitDegraded,
  renderRateLimitMetrics,
  resetRateLimitMetrics,
} from '../packages/gateway/src/rate-limit-metrics.js';
import { mutableConfig } from './helpers/mutable-config.js';

const EMPLOYEE: Identity = {
  tenantId: 't-1', userId: 'u-1', role: 'employee', deptId: 'dept-general', scopes: [], sensitivity: 'internal', claims: {},
};

const servers: Array<ReturnType<express.Express['listen']>> = [];

async function listen(app: express.Express): Promise<string> {
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

describe('通用限流器与降级指标', () => {
  it('buildRateLimiter 无 Redis 走进程内滑窗；指标可渲染', async () => {
    const limiter = buildRateLimiter({ limit: 2, keyPrefix: 'test' });
    expect(limiter).toBeInstanceOf(SlidingWindowRateLimiter);
    expect(await limiter.check('k')).toEqual({ allowed: true });
    expect(await limiter.check('k')).toEqual({ allowed: true });
    const denied = await limiter.check('k');
    expect(denied).toMatchObject({ allowed: false });
    const retried = await limiter.check('k');
    expect(Number(retried.retryAfterMs)).toBeGreaterThan(0);
    expect(await limiter.check('other')).toEqual({ allowed: true });

    const off = buildRateLimiter({ limit: 0, keyPrefix: 'off' });
    expect(await off.check('k')).toEqual({ allowed: true });

    resetRateLimitMetrics();
    recordRateLimitDegraded('library');
    const text = renderRateLimitMetrics().join('\n');
    expect(text).toContain('# TYPE eap_rate_limit_degraded_total counter');
    expect(text).toContain('eap_rate_limit_degraded_total{scope="library"} 1');
    expect(text).toContain('eap_rate_limit_degraded_total{scope="chat"} 0');
    resetRateLimitMetrics();
  });
});

describe('资料空间写操作限流', () => {
  it('超过配置阈值返回 429 + Retry-After，创建成功前两次不受影响', async () => {
    const cfg = mutableConfig(config);
    const prevLimit = cfg.rateLimit.libraryWritePerMinute;
    cfg.rateLimit.libraryWritePerMinute = 2;
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    try {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => { req.identity = EMPLOYEE; next(); });
      app.use(libraryRoutes({
        store,
        objects: { put: async () => ({ key: 'k', etag: 'e' }), delete: async () => undefined },
        audit: { record: async () => undefined },
      } as never));
      const baseUrl = await listen(app);
      const create = (name: string) => fetch(`${baseUrl}/v1/library/items`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ space: 'personal', spaceId: 'personal', kind: 'folder', name }),
      });
      expect((await create('限流目录-1')).status).toBe(201);
      expect((await create('限流目录-2')).status).toBe(201);
      const blocked = await create('限流目录-3');
      expect(blocked.status).toBe(429);
      expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(await blocked.json()).toMatchObject({ error: 'library_write_rate_limited' });
    } finally {
      cfg.rateLimit.libraryWritePerMinute = prevLimit;
      await store.close();
    }
  });
});

describe('对话与认证路由限流', () => {
  it('/v1/chat/completions 与 /v1/embeddings 共享对话限流并返回 429', async () => {
    const cfg = mutableConfig(config);
    const prevLimit = cfg.rateLimit.chatPerMinute;
    cfg.rateLimit.chatPerMinute = 1;
    try {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => { req.identity = EMPLOYEE; next(); });
      app.use(chatRoutes({
        mcp: { catalog: async () => [] },
        router: {
          chat: async () => ({
            id: 'chat-1', model: 'smart-model', content: 'ok', toolCalls: [],
            promptTokens: 1, completionTokens: 1, costUsd: 0, provider: 'mock',
            realModel: 'smart-model', traceId: 'trace-1', failover: [],
          }),
          embed: async () => ({ embeddings: [[0.1]], model: 'embedding-model', promptTokens: 2 }),
        },
        guardrails: { maskStructured: (value: unknown) => ({ value }) },
        audit: { record: async () => undefined },
        tracing: { record: async () => undefined },
      } as never));
      const baseUrl = await listen(app);
      const first = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'smart-model', messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(first.status).toBe(200);
      const blocked = await fetch(`${baseUrl}/v1/embeddings`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ input: 'hi' }),
      });
      expect(blocked.status).toBe(429);
      expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(await blocked.json()).toMatchObject({
        error: { type: 'rate_limit_error', code: 'chat_rate_limited' },
      });
    } finally {
      cfg.rateLimit.chatPerMinute = prevLimit;
    }
  });

  it('/v1/auth/dev-token 超过阈值返回 429 + Retry-After', async () => {
    const cfg = mutableConfig(config);
    const prevMode = cfg.auth.devMode;
    const prevLimit = cfg.rateLimit.authTokenPerMinute;
    cfg.auth.devMode = true;
    cfg.rateLimit.authTokenPerMinute = 1;
    try {
      const app = express();
      app.use(express.json());
      app.use(authRoutes());
      const baseUrl = await listen(app);
      const issue = () => fetch(`${baseUrl}/v1/auth/dev-token`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ role: 'employee' }),
      });
      expect((await issue()).status).toBe(200);
      const blocked = await issue();
      expect(blocked.status).toBe(429);
      expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(await blocked.json()).toMatchObject({ error: 'dev_token_rate_limited' });
    } finally {
      cfg.auth.devMode = prevMode;
      cfg.rateLimit.authTokenPerMinute = prevLimit;
    }
  });
});

describe('导出与检索重接口限流', () => {
  it('导出接口超阈值返回 429 + Retry-After（Trace CSV）', async () => {
    const cfg = mutableConfig(config);
    const prevLimit = cfg.rateLimit.exportPerMinute;
    cfg.rateLimit.exportPerMinute = 1;
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    try {
      const app = express();
      app.use(express.json());
      const admin: Identity = {
        tenantId: 't-1', userId: 'u-admin', role: 'platform-admin', deptId: 'dept-general',
        scopes: [], sensitivity: 'confidential', claims: {},
      };
      app.use((req, _res, next) => { req.identity = admin; next(); });
      app.use(adminRoutes({
        store,
        policy: { evaluate: () => ({ allowed: true, matched: [] }) },
        audit: { record: async () => undefined },
      } as never));
      const baseUrl = await listen(app);
      expect((await fetch(`${baseUrl}/v1/admin/traces/export`)).status).toBe(200);
      const blocked = await fetch(`${baseUrl}/v1/admin/approvals/export`);
      expect(blocked.status).toBe(429);
      expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(await blocked.json()).toMatchObject({ error: 'export_rate_limited' });
    } finally {
      cfg.rateLimit.exportPerMinute = prevLimit;
      await store.close();
    }
  });

  it('知识库检索超阈值返回 429 + Retry-After', async () => {
    const cfg = mutableConfig(config);
    const prevLimit = cfg.rateLimit.knowledgeSearchPerMinute;
    cfg.rateLimit.knowledgeSearchPerMinute = 1;
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    try {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => { req.identity = EMPLOYEE; next(); });
      app.use(knowledgeRoutes({
        store,
        cache: { incr: async () => 1 },
        mcp: {
          call: async () => ({
            ok: true,
            content: '',
            structured: { engine: 'local-bm25', count: 0, hits: [] },
          }),
        },
        audit: { record: async () => undefined },
        objects: { put: async () => undefined, get: async () => undefined, delete: async () => undefined },
        guardrails: { maskStructured: (value: unknown) => ({ value }) },
      } as never));
      const baseUrl = await listen(app);
      const search = () => fetch(`${baseUrl}/v1/knowledge/search`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '年假' }),
      });
      expect((await search()).status).toBe(200);
      const blocked = await search();
      expect(blocked.status).toBe(429);
      expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(await blocked.json()).toMatchObject({ error: 'knowledge_search_rate_limited' });
    } finally {
      cfg.rateLimit.knowledgeSearchPerMinute = prevLimit;
      await store.close();
    }
  });
});
