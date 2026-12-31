import { config } from './config.js';
import { createLogger } from './logger.js';

const log = createLogger('platform:cache');

export interface CacheHealth {
  active: 'memory' | 'redis';
  status: 'ok' | 'degraded';
  reason?: string;
}

export interface Cache {
  readonly kind: string;
  init(): Promise<void>;
  close(): Promise<void>;
  health(): CacheHealth;
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown, ttlSeconds?: number): Promise<void>;
  del(key: string): Promise<void>;
  /** 计数型原子操作，用于 QPS 限流等场景 */
  incr(key: string, ttlSeconds?: number): Promise<number>;
}

export interface RedisCacheOptions {
  connectTimeoutMs?: number;
  initTimeoutMs?: number;
  maxConnectRetries?: number;
  /** 测试/自定义注入：替代默认 `redis.createClient`（仍需实现 connect/on/isReady/quit/destroy/get/set/del/incr/eval）。 */
  clientFactory?: () => any;
}

function positive(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

async function settleWithin<T>(operation: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 进程内缓存（单机开发 / 降级） */
export class MemoryCache implements Cache {
  readonly kind = 'memory';
  private store = new Map<string, { value: unknown; expiresAt: number }>();

  constructor(private readonly degradedReason?: string) {}

  async init(): Promise<void> {}

  async close(): Promise<void> {
    this.store.clear();
  }

  health(): CacheHealth {
    return this.degradedReason
      ? { active: 'memory', status: 'degraded', reason: this.degradedReason }
      : { active: 'memory', status: 'ok' };
  }

  async get<T>(key: string): Promise<T | undefined> {
    const hit = this.store.get(key);
    if (!hit) return undefined;
    if (hit.expiresAt && hit.expiresAt < Date.now()) {
      this.store.delete(key);
      return undefined;
    }
    return hit.value as T;
  }

  async set(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
    this.store.set(key, {
      value,
      expiresAt: ttlSeconds ? Date.now() + ttlSeconds * 1000 : 0,
    });
  }

  async del(key: string): Promise<void> {
    this.store.delete(key);
  }

  async incr(key: string, ttlSeconds?: number): Promise<number> {
    const cur = (await this.get<number>(key)) ?? 0;
    const next = cur + 1;
    const hit = this.store.get(key);
    await this.set(key, next, ttlSeconds ?? (hit?.expiresAt ? Math.ceil((hit.expiresAt - Date.now()) / 1000) : undefined));
    return next;
  }
}

/** Redis 缓存；运行期断线时使用进程内缓存，重连后恢复共享缓存。 */
export class RedisCache implements Cache {
  readonly kind = 'redis';
  private client: any = null;
  private readonly fallback = new MemoryCache();
  private readonly optionsFactory?: () => any;
  private readonly connectTimeoutMs: number;
  private readonly initTimeoutMs: number;
  private readonly maxConnectRetries: number;
  private closed = false;

  constructor(private readonly url: string, options: RedisCacheOptions = {}) {
    this.connectTimeoutMs = positive(options.connectTimeoutMs, config.cache.redisConnectTimeoutMs);
    this.initTimeoutMs = positive(options.initTimeoutMs, config.cache.redisInitTimeoutMs);
    this.maxConnectRetries = positive(options.maxConnectRetries, config.cache.redisMaxConnectRetries);
    this.optionsFactory = options.clientFactory;
  }

  async init(): Promise<void> {
    this.closed = false;
    let hasConnected = false;
    let client: any;
    if (this.optionsFactory) {
      client = this.optionsFactory();
    } else {
      const { createClient } = await import('redis');
      client = createClient({
        url: this.url,
        disableOfflineQueue: true,
        socket: {
          connectTimeout: this.connectTimeoutMs,
          reconnectStrategy: (retries: number) => {
            if (this.closed) return false;
            if (!hasConnected && retries >= this.maxConnectRetries) {
              return new Error(`Redis 连接失败，已重试 ${retries} 次`);
            }
            return Math.min(200 * (retries + 1), 2_000);
          },
        },
      });
    }
    client.on('error', (err: unknown) => log.warn('Redis 连接错误', { error: String(err) }));
    client.on('ready', () => {
      if (this.closed) {
        client.destroy();
        return;
      }
      const recovered = hasConnected;
      hasConnected = true;
      void this.fallback.close();
      if (recovered) log.info('Redis 缓存已恢复，进程内降级数据已清理');
    });
    try {
      await settleWithin(
        client.connect(),
        this.initTimeoutMs,
        `Redis 初始化总超时（${this.initTimeoutMs}ms）`,
      );
      this.client = client;
      log.info('Redis 缓存已连接', { url: this.url.replace(/\/\/[^@]*@/, '//***@') });
    } catch (err) {
      client.destroy();
      throw err;
    }
  }

  health(): CacheHealth {
    return this.client?.isReady
      ? { active: 'redis', status: 'ok' }
      : { active: 'memory', status: 'degraded', reason: 'Redis 不可用，当前使用进程内缓存' };
  }

  async close(): Promise<void> {
    this.closed = true;
    const client = this.client;
    this.client = null;
    if (!client) return;
    try {
      await settleWithin(client.quit(), 1_000, 'Redis 关闭超时');
    } catch {
      // 关闭仍须释放 socket 和重连定时器。
    } finally {
      client.destroy();
    }
    await this.fallback.close();
  }

  private async request<T>(operation: (client: any) => Promise<T>, fallback: () => Promise<T>): Promise<T> {
    const client = this.client;
    if (!client?.isReady) return fallback();
    try {
      return await operation(client);
    } catch (error) {
      if (!client.isReady) return fallback();
      throw error;
    }
  }

  async get<T>(key: string): Promise<T | undefined> {
    const raw = await this.request(
      (client) => client.get(key),
      () => this.fallback.get<string>(key),
    );
    if (raw === null || raw === undefined) return undefined;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return undefined;
    }
  }

  async set(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
    const raw = JSON.stringify(value);
    await this.request(
      async (client) => {
        if (ttlSeconds && ttlSeconds > 0) {
          await client.set(key, raw, { EX: ttlSeconds });
        } else {
          await client.set(key, raw);
        }
      },
      () => this.fallback.set(key, raw, ttlSeconds),
    );
  }

  async del(key: string): Promise<void> {
    await this.request(
      (client) => client.del(key),
      () => this.fallback.del(key),
    );
  }

  async incr(key: string, ttlSeconds?: number): Promise<number> {
    return Number(await this.request(
      async (client) => {
        if (!ttlSeconds) return client.incr(key);
        return client.eval(
          `local n = redis.call('INCR', KEYS[1])
           if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
           return n`,
          { keys: [key], arguments: [String(ttlSeconds)] },
        );
      },
      () => this.fallback.incr(key, ttlSeconds),
    ));
  }
}

/** 缓存键命名规范：{层}:{实体}:{标识} */
export const CacheKeys = {
  /** MCP 工具目录（多网关副本共享） */
  toolCatalog: (serverId: string) => `eap:mcp:catalog:${serverId}`,
  /** 会话摘要 */
  session: (sessionId: string) => `eap:session:${sessionId}`,
  /** 虚拟模型定义 */
  virtualModel: (name: string) => `eap:model:${name}`,
  /** 租户配置 */
  tenant: (tenantId: string) => `eap:tenant:${tenantId}`,
  /** 应用级 QPS 滑窗 */
  qps: (appId: string) => `eap:qps:${appId}`,
};
