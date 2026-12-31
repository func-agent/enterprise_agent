/**
 * 通用滑动窗口限流（进程内 + 可选 Redis 分布式）。
 *
 * 进程内版用于单机或 Redis 不可用时的降级；Redis 版用 ZSET + Lua 原子清理过期成员并判定窗口内数量。
 * 未配置 Redis 或运行期不可用时自动降级到进程内，不阻断业务请求（调用方可通过 onDegraded 计指标）。
 */
import { createLogger } from './logger.js';

const log = createLogger('platform:rate-limit');

export interface RateLimitResult {
  allowed: boolean;
  retryAfterMs?: number;
}

export interface RateLimiter {
  check(key: string): RateLimitResult | Promise<RateLimitResult>;
}

/** 进程内滑动窗口限流器（单机 / Redis 降级路径）。 */
export class SlidingWindowRateLimiter implements RateLimiter {
  private readonly hits = new Map<string, number[]>();
  constructor(
    private readonly limit: number,
    private readonly windowMs = 60_000,
    private readonly now: () => number = () => Date.now(),
  ) {}

  check(key: string): RateLimitResult {
    if (this.limit <= 0) return { allowed: true };
    const now = this.now();
    const cutoff = now - this.windowMs;
    const existing = (this.hits.get(key) ?? []).filter((t) => t > cutoff);
    if (existing.length >= this.limit) {
      this.hits.set(key, existing);
      return { allowed: false, retryAfterMs: Math.max(0, existing[0]! + this.windowMs - now) };
    }
    existing.push(now);
    this.hits.set(key, existing);
    if (this.hits.size > 5000) {
      const oldest = this.hits.keys().next().value;
      if (oldest !== undefined) this.hits.delete(oldest);
    }
    return { allowed: true };
  }
}

interface RedisLike {
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
  quit(): Promise<unknown>;
  destroy?(): void;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface RedisRateLimiterOptions {
  url: string;
  limit: number;
  windowMs?: number;
  keyPrefix?: string;
  fallback: RateLimiter;
  onDegraded?: (reason: string) => void;
  connectTimeoutMs?: number;
  /** 测试注入用：默认动态加载 redis 客户端 */
  clientFactory?: () => Promise<RedisLike>;
}

const SLIDING_WINDOW_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]
redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)
local count = redis.call('ZCARD', key)
if count >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local retry = window
  if oldest[2] then
    retry = tonumber(oldest[2]) + window - now
    if retry < 0 then retry = 0 end
  end
  return {0, retry}
end
redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, window + 1000)
return {1, 0}
`;

export class RedisSlidingWindowRateLimiter implements RateLimiter {
  private clientPromise: Promise<RedisLike> | null = null;
  private readonly windowMs: number;
  private readonly keyPrefix: string;
  private readonly connectTimeoutMs: number;

  constructor(private readonly options: RedisRateLimiterOptions) {
    this.windowMs = Math.max(1, Math.trunc(options.windowMs ?? 60_000));
    this.keyPrefix = options.keyPrefix ?? 'eap:rate-limit';
    this.connectTimeoutMs = Math.max(100, Math.trunc(options.connectTimeoutMs ?? 1_000));
  }

  private connect(): Promise<RedisLike> {
    if (!this.clientPromise) {
      this.clientPromise = (async () => {
        if (this.options.clientFactory) return this.options.clientFactory();
        const { createClient } = await import('redis');
        const client = createClient({
          url: this.options.url,
          disableOfflineQueue: true,
          socket: {
            connectTimeout: this.connectTimeoutMs,
            reconnectStrategy: false,
          },
        });
        // node-redis 的 socket 断开/重连失败会 emit 'error'；没有监听器会直接以未捕获 error 事件崩溃进程。
        client.on('error', (error: unknown) => {
          log.warn('Redis 限流连接错误', {
            error: error instanceof Error ? error.message : String(error),
          });
        });
        try {
          await client.connect();
        } catch (err) {
          client.destroy();
          throw err;
        }
        return client as unknown as RedisLike;
      })().catch((err) => {
        // 失败的连接不缓存，后续请求可重试（期间走降级路径）。
        this.clientPromise = null;
        throw err;
      });
    }
    return this.clientPromise;
  }

  /** 丢弃当前客户端：下次 check 重新连接（连接失败或运行期断开后调用）。 */
  private resetClient(): void {
    const promise = this.clientPromise;
    this.clientPromise = null;
    if (!promise) return;
    void promise
      .then((client) => {
        if (typeof client.destroy === 'function') client.destroy();
        else void client.quit().catch(() => undefined);
      })
      .catch(() => undefined);
  }

  async close(): Promise<void> {
    const promise = this.clientPromise;
    this.clientPromise = null;
    if (!promise) return;
    try {
      const client = await promise;
      if (typeof client.destroy === 'function') client.destroy();
      else await client.quit().catch(() => undefined);
    } catch {
      /* ignore */
    }
  }

  async check(key: string): Promise<RateLimitResult> {
    if (this.options.limit <= 0) return { allowed: true };
    try {
      const client = await this.connect();
      const now = Date.now();
      const member = `${now}-${Math.random().toString(36).slice(2)}`;
      const raw = await client.eval(SLIDING_WINDOW_LUA, {
        keys: [`${this.keyPrefix}:${key}`],
        arguments: [String(now), String(this.windowMs), String(this.options.limit), member],
      });
      const parts = Array.isArray(raw) ? raw : [raw];
      const allowed = Number(parts[0]) === 1;
      return allowed
        ? { allowed: true }
        : { allowed: false, retryAfterMs: Math.max(0, Number(parts[1]) || this.windowMs) };
    } catch (err) {
      // 连接失败由 connect() 自己清空缓存；运行期断开（eval 抛错）在这里释放旧客户端，
      // 这样 Redis 恢复后下一次请求会重新建连并自动切回共享限流。
      this.resetClient();
      const reason = err instanceof Error ? err.message : String(err);
      log.warn('Redis 限流不可用，降级进程内限流', { error: reason });
      this.options.onDegraded?.(reason);
      return await this.options.fallback.check(key);
    }
  }
}

/** 按配置构造限流器：配置了 Redis 就用共享限流（带降级），否则用进程内。 */
export function buildRateLimiter(options: {
  limit: number;
  redisUrl?: string;
  keyPrefix: string;
  windowMs?: number;
  onDegraded?: (reason: string) => void;
}): RateLimiter {
  const fallback = new SlidingWindowRateLimiter(options.limit, options.windowMs ?? 60_000);
  if (!options.redisUrl) return fallback;
  return new RedisSlidingWindowRateLimiter({
    url: options.redisUrl,
    limit: options.limit,
    windowMs: options.windowMs,
    keyPrefix: options.keyPrefix,
    fallback,
    onDegraded: options.onDegraded,
  });
}
