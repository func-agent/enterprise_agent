/**
 * 可选 Redis 分布式解析闸门（多副本共享同时解析名额）。
 * 未配置或 Redis 不可用时降级到进程内 ParseGate（不阻断上传）。
 */
import { createLogger } from '@eap/platform-core';
import { ParseBusyError, ParseGate } from './parse-gate.js';

const log = createLogger('gateway:parse-redis');

interface RedisLike {
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
  quit(): Promise<unknown>;
}

export interface RedisParseGateOptions {
  url: string;
  maxConcurrent: number;
  queueTimeoutMs: number;
  keyPrefix?: string;
  fallback: ParseGate;
  onDegraded?: (reason: string) => void;
}

const RENEW_LUA = `
if redis.call('ZSCORE', KEYS[1], ARGV[1]) then
  redis.call('ZADD', KEYS[1], tonumber(ARGV[2]), ARGV[1])
  redis.call('PEXPIRE', KEYS[1], 60000)
  return 1
end
return 0
`;

const ACQUIRE_LUA = `
local now = tonumber(ARGV[1])
local expiresAt = tonumber(ARGV[2])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if redis.call('ZCARD', KEYS[1]) < tonumber(ARGV[3]) then
  redis.call('ZADD', KEYS[1], expiresAt, ARGV[4])
  redis.call('PEXPIRE', KEYS[1], (expiresAt - now) + 2000)
  return 1
end
return 0
`;

export class RedisParseGate {
  private clientPromise: Promise<RedisLike> | null = null;
  private readonly key: string;
  private readonly leaseMs: number;

  constructor(private readonly options: RedisParseGateOptions) {
    this.key = `${options.keyPrefix ?? 'eap:knowledge:parse'}:active`;
    this.leaseMs = Math.max(5_000, options.queueTimeoutMs + 30_000);
  }

  private connect(): Promise<RedisLike> {
    if (!this.clientPromise) {
      this.clientPromise = (async () => {
        const { createClient } = await import('redis');
        const client = createClient({ url: this.options.url });
        await client.connect();
        return client as unknown as RedisLike;
      })();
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

  async run<T>(task: () => T | Promise<T>, onStarted?: (queuedMs: number) => void, onDegraded?: (reason: string) => void): Promise<T> {
    const startedAt = Date.now();
    const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let acquired = false;
    try {
      const client = await this.connect();
      const deadline = startedAt + this.options.queueTimeoutMs;
      for (;;) {
        const now = Date.now();
        const result = await client.eval(ACQUIRE_LUA, {
          keys: [this.key],
          arguments: [String(now), String(now + this.leaseMs), String(this.options.maxConcurrent), token],
        });
        if (Number(result) === 1) {
          acquired = true;
          break;
        }
        if (Date.now() >= deadline) throw new ParseBusyError('知识库解析排队超时，请稍后重试');
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      onStarted?.(Date.now() - startedAt);
      const renewTimer = setInterval(() => {
        void client.eval(RENEW_LUA, {
          keys: [this.key],
          arguments: [token, String(Date.now() + this.leaseMs)],
        }).catch(() => undefined);
      }, Math.max(1000, Math.floor(this.leaseMs / 3)));
      try {
        return await task();
      } finally {
        clearInterval(renewTimer);
        await client.eval("return redis.call('ZREM', KEYS[1], ARGV[1])", {
          keys: [this.key],
          arguments: [token],
        }).catch(() => undefined);
      }
    } catch (err) {
      if (err instanceof ParseBusyError) throw err;
      // Redis 不可用 / 协议错误：降级进程内闸门（已拿到租约但任务错的情况不重复执行）。
      if (acquired) throw err;
      const reason = err instanceof Error ? err.message : String(err);
      log.warn('Redis 解析闸门不可用，降级进程内闸门', { error: reason });
      this.options.onDegraded?.(reason);
      onDegraded?.(reason);
      return this.options.fallback.run(task, onStarted);
    }
  }
}
