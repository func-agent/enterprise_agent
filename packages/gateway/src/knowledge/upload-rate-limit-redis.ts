/**
 * 可选 Redis 分布式上传/写限流（多副本共享同一滑动窗口）。
 *
 * 未配置 Redis 或运行期不可用时降级到进程内 UploadRateLimiter（不阻断请求）。
 * 用 ZSET 存时间戳成员，Lua 原子清理过期成员并判定窗口内数量。
 */
import { createLogger } from '@eap/platform-core';
import type { KnowledgeRateLimiter, UploadRateLimitResult } from './upload-rate-limit.js';

const log = createLogger('gateway:rate-limit-redis');

interface RedisLike {
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
  quit(): Promise<unknown>;
  destroy?(): void;
}

export interface RedisUploadRateLimiterOptions {
  url: string;
  limit: number;
  windowMs?: number;
  keyPrefix?: string;
  fallback: KnowledgeRateLimiter;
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

export class RedisUploadRateLimiter implements KnowledgeRateLimiter {
  private clientPromise: Promise<RedisLike> | null = null;
  private readonly windowMs: number;
  private readonly keyPrefix: string;
  private readonly connectTimeoutMs: number;

  constructor(private readonly options: RedisUploadRateLimiterOptions) {
    this.windowMs = Math.max(1, Math.trunc(options.windowMs ?? 60_000));
    this.keyPrefix = options.keyPrefix ?? 'eap:knowledge:rate-limit';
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

  async close(): Promise<void> {
    const promise = this.clientPromise;
    this.clientPromise = null;
    if (!promise) return;
    try {
      const client = await promise;
      await client.quit().catch(() => undefined);
    } catch {
      /* ignore */
    }
  }

  async check(key: string): Promise<UploadRateLimitResult> {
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
      const reason = err instanceof Error ? err.message : String(err);
      log.warn('Redis 上传限流不可用，降级进程内限流', { error: reason });
      this.options.onDegraded?.(reason);
      return await this.options.fallback.check(key);
    }
  }
}
