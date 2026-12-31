/**
 * Redis 共享能力故障恢复与可观测性：
 * - RedisCache 断线降级进程内，重连（ready）后清理降级数据并恢复共享读写；
 * - Redis 上传限流连接失败后自动降级，Redis 恢复后下一次请求重新走共享限流；
 * - BM25 检索共享缓存命中/失效/降级计数与 MCP Hub `/metrics` 暴露；
 * - 网关限流降级计数指标暴露。
 */
import { describe, expect, it } from 'vitest';
import { MemoryCache } from '../packages/platform-core/src/cache.js';
import { SqliteMetadataStore } from '../packages/platform-core/src/index.js';
import { RedisCache } from '../packages/platform-core/src/cache.js';
import {
  RedisSlidingWindowRateLimiter,
  SlidingWindowRateLimiter,
} from '../packages/platform-core/src/rate-limit.js';
import { UploadRateLimiter } from '../packages/gateway/src/knowledge/upload-rate-limit.js';
import { RedisUploadRateLimiter } from '../packages/gateway/src/knowledge/upload-rate-limit-redis.js';
import {
  recordKnowledgeRateLimitDegraded,
  renderKnowledgeParseMetrics,
  resetKnowledgeParseMetrics,
} from '../packages/gateway/src/knowledge/parse-metrics.js';
import { createKnowledgeTools } from '../packages/mcp-hub/src/servers/knowledge.js';
import {
  renderSearchCacheMetrics,
  resetSearchCacheMetrics,
} from '../packages/mcp-hub/src/search-cache-metrics.js';
import { startMcpHttpServer } from '../packages/mcp-hub/src/server-base.js';

class FakeRedisClient {
  isReady = false;
  readonly store = new Map<string, string>();
  private readonly handlers = new Map<string, Array<(...args: unknown[]) => void>>();

  on(event: string, cb: (...args: unknown[]) => void): this {
    const list = this.handlers.get(event) ?? [];
    list.push(cb);
    this.handlers.set(event, list);
    return this;
  }

  private emit(event: string, ...args: unknown[]): void {
    for (const cb of this.handlers.get(event) ?? []) cb(...args);
  }

  async connect(): Promise<void> {
    this.isReady = true;
    this.emit('ready');
  }

  async quit(): Promise<void> {
    this.isReady = false;
  }

  destroy(): void {
    this.isReady = false;
  }

  drop(): void {
    this.isReady = false;
    this.emit('error', new Error('connection lost'));
  }

  recover(): void {
    this.isReady = true;
    this.emit('ready');
  }

  async get(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<string> {
    this.store.set(key, value);
    return 'OK';
  }

  async del(key: string): Promise<number> {
    return this.store.delete(key) ? 1 : 0;
  }

  async incr(key: string): Promise<number> {
    const next = Number(this.store.get(key) ?? 0) + 1;
    this.store.set(key, String(next));
    return next;
  }

  async eval(): Promise<unknown> {
    return 1;
  }
}

describe('Redis 共享能力故障恢复', () => {
  it('RedisCache 断线降级进程内，重连后清理降级数据并恢复 Redis 读写', async () => {
    const fake = new FakeRedisClient();
    const cache = new RedisCache('redis://fake', { clientFactory: () => fake });
    await cache.init();
    expect(cache.health().active).toBe('redis');
    await cache.set('k', 'v1');
    expect(fake.store.get('k')).toBe('"v1"');

    fake.drop();
    expect(cache.health()).toMatchObject({ active: 'memory', status: 'degraded' });
    await cache.set('k', 'written-while-down');
    expect(await cache.get('k')).toBe('written-while-down'); // 进程内降级可读
    expect(fake.store.get('k')).toBe('"v1"'); // 未覆盖 Redis 共享值

    fake.recover();
    expect(cache.health().active).toBe('redis');
    expect(await cache.get('k')).toBe('v1'); // 重连后读共享值，降级数据已清理
    await cache.set('k2', 'v2');
    expect(fake.store.get('k2')).toBe('"v2"');
    await cache.close();
  });

  it('Redis 上传限流：连接失败走降级，恢复后自动重新使用共享限流且不重复重连', async () => {
    let attempts = 0;
    let evalCalls = 0;
    let degraded = 0;
    const limiter = new RedisUploadRateLimiter({
      url: 'redis://fake',
      limit: 1,
      windowMs: 60_000,
      fallback: new UploadRateLimiter(1, 60_000),
      onDegraded: () => { degraded += 1; },
      clientFactory: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('connect refused');
        return {
          eval: async () => {
            evalCalls += 1;
            return evalCalls === 1 ? [1, 0] : [0, 750];
          },
          quit: async () => undefined,
        };
      },
    });
    expect((await limiter.check('k1')).allowed).toBe(true); // 降级进程内
    expect(degraded).toBe(1);
    expect((await limiter.check('k2')).allowed).toBe(true); // 重试连接成功 → Redis 允许
    expect(evalCalls).toBe(1);
    expect(await limiter.check('k3')).toEqual({ allowed: false, retryAfterMs: 750 });
    expect(evalCalls).toBe(2);
    expect(attempts).toBe(2); // 连接成功后复用同一客户端
    await limiter.close();
  });

  it('Redis 限流运行期断连：释放旧客户端，下一次请求自动重连并恢复共享限流', async () => {
    let attempts = 0;
    let degraded = 0;
    const destroyed: number[] = [];
    const limiter = new RedisSlidingWindowRateLimiter({
      url: 'redis://fake',
      limit: 1,
      fallback: new SlidingWindowRateLimiter(1),
      onDegraded: () => { degraded += 1; },
      clientFactory: async () => {
        attempts += 1;
        const id = attempts;
        if (id === 1) {
          return {
            eval: async () => { throw new Error('socket closed'); },
            quit: async () => undefined,
            destroy: () => { destroyed.push(1); },
          };
        }
        return {
          eval: async () => [1, 0],
          quit: async () => undefined,
          destroy: () => { destroyed.push(2); },
        };
      },
    });
    expect((await limiter.check('a')).allowed).toBe(true); // 运行期断连 → 降级
    expect(degraded).toBe(1);
    expect(destroyed).toEqual([1]); // 旧客户端已释放
    expect((await limiter.check('b')).allowed).toBe(true); // 重连成功 → 共享限流
    expect(attempts).toBe(2);
    await limiter.close();
  });

  it('真实 Redis 多实例并发限流：两实例并发 20 请求只放行窗口上限 5 个', async () => {
    const url = process.env.WORKFLOW_TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
    const keyPrefix = `eap:test:concurrent:${Date.now()}:${Math.random().toString(36).slice(2)}`;
    const a = new RedisSlidingWindowRateLimiter({
      url, limit: 5, keyPrefix, fallback: new SlidingWindowRateLimiter(99),
    });
    const b = new RedisSlidingWindowRateLimiter({
      url, limit: 5, keyPrefix, fallback: new SlidingWindowRateLimiter(99),
    });
    try {
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, index) => (index % 2 === 0 ? a : b).check('same-key')),
      );
      const allowed = results.filter((item) => item.allowed);
      const denied = results.filter((item) => !item.allowed);
      expect(allowed).toHaveLength(5);
      expect(denied).toHaveLength(15);
      expect(denied.every((item) => Number(item.retryAfterMs) > 0)).toBe(true);
    } finally {
      await a.close();
      await b.close();
    }
  });
});

describe('共享缓存与限流降级指标', () => {
  it('BM25 共享缓存命中/失效/降级计数与 MCP Hub /metrics 暴露', async () => {
    resetSearchCacheMetrics();
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    const cache = new MemoryCache();
    await cache.init();
    try {
      const ctx = { tenant_id: 't-1', user_id: 'u-1', role: 'employee', dept_id: 'dept-general', sensitivity: 'internal' as const };
      await store.upsertKnowledgeDoc({
        id: 'd1', tenantId: 't-1', deptId: 'dept-general', sensitivity: 'internal', title: '员工年假管理制度',
        content: '入职满 1 年可享受 5 天带薪年假。', ownerId: 'owner', updatedAt: new Date().toISOString(),
      });
      const tools = createKnowledgeTools(store, { cache });
      const search = tools.find((t) => t.name === 'knowledge.search')!;
      const del = tools.find((t) => t.name === 'knowledge.delete_document')!;
      await search.handler({ __ctx: ctx, query: '年假', topK: 5 }); // miss
      await search.handler({ __ctx: ctx, query: '年假', topK: 5 }); // local hit
      await del.handler({ __ctx: ctx, id: 'd1' }); // invalidation
      let text = renderSearchCacheMetrics().join('\n');
      expect(text).toContain('eap_knowledge_search_cache_misses_total 1');
      expect(text).toContain('eap_knowledge_search_cache_hits_total{layer="local"} 1');
      expect(text).toContain('eap_knowledge_search_cache_invalidations_total 1');

      // 共享缓存读写抛错 → 降级计数增加且检索仍可用（重新写入文档以走到本地计算路径）
      await store.upsertKnowledgeDoc({
        id: 'd1', tenantId: 't-1', deptId: 'dept-general', sensitivity: 'internal', title: '员工年假管理制度',
        content: '入职满 1 年可享受 5 天带薪年假。', ownerId: 'owner', updatedAt: new Date().toISOString(),
      });
      const broken = createKnowledgeTools(store, {
        cache: {
          get: async () => { throw new Error('redis down'); },
          set: async () => { throw new Error('redis down'); },
          incr: async () => { throw new Error('redis down'); },
        },
      });
      const brokenSearch = broken.find((t) => t.name === 'knowledge.search')!;
      await brokenSearch.handler({ __ctx: ctx, query: '年假', topK: 5 });
      text = renderSearchCacheMetrics().join('\n');
      expect(text).toContain('eap_knowledge_search_cache_degraded_total 3');
      expect(text).toContain('eap_knowledge_search_cache_misses_total 2');
    } finally {
      await cache.close();
      await store.close();
    }

    const handle = await startMcpHttpServer({
      name: 'metrics-test', version: '1.0.0', port: 0, host: '127.0.0.1', tools: [],
    });
    try {
      const port = (handle.address() as { port: number }).port;
      const res = await fetch(`http://127.0.0.1:${port}/metrics`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/plain');
      const body = await res.text();
      expect(body).toContain('# TYPE eap_knowledge_search_cache_hits_total counter');
      expect(body).toContain('eap_knowledge_search_cache_hits_total{layer="shared"}');
      expect(body).toContain('eap_knowledge_search_cache_invalidations_total');
    } finally {
      await new Promise<void>((resolve) => handle.close(() => resolve()));
    }
  });

  it('网关 /metrics 暴露限流降级计数', () => {
    resetKnowledgeParseMetrics();
    recordKnowledgeRateLimitDegraded();
    const text = renderKnowledgeParseMetrics().join('\n');
    expect(text).toContain('# TYPE eap_knowledge_rate_limit_degraded_total counter');
    expect(text).toContain('eap_knowledge_rate_limit_degraded_total 1');
    resetKnowledgeParseMetrics();
  });
});
