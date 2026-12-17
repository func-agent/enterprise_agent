import { randomUUID } from 'node:crypto';
import type { RedisWorkflowClient } from './workflow/redis-concurrency.js';

export class SessionConflictError extends Error {}

type ReleaseSessionOperation = () => void;

/** 单次运行的租约 TTL（心跳每 1/3 TTL 续一次；进程崩溃后最多阻塞这么久） */
const RUN_LEASE_TTL_MS = 60_000;
const RUN_HEARTBEAT_MS = 20_000;
/** 删除标记 TTL（删除是短操作；崩溃后最多阻塞这么久） */
const DELETING_TTL_MS = 60_000;

const runsKey = (id: string) => `eap:session:runs:${id}`;
const deletingKey = (id: string) => `eap:session:deleting:${id}`;

/** 原子获取运行租约：有删除标记 ⇒ 返回 0（冲突）；否则把本次运行记进 ZSET。 */
const ACQUIRE_RUN_LUA = `
if redis.call('EXISTS', KEYS[2]) == 1 then return 0 end
local now = tonumber(ARGV[2])
redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, now)
redis.call('ZADD', KEYS[1], now + tonumber(ARGV[3]), ARGV[1])
redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[3]) * 2)
return 1`;

const RENEW_RUN_LUA = `
if redis.call('ZSCORE', KEYS[1], ARGV[1]) then
  local now = tonumber(ARGV[2])
  redis.call('ZADD', KEYS[1], now + tonumber(ARGV[3]), ARGV[1])
  redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[3]) * 2)
  return 1
end
return 0`;

const RELEASE_RUN_LUA = `
redis.call('ZREM', KEYS[1], ARGV[1])
if redis.call('ZCARD', KEYS[1]) == 0 then redis.call('DEL', KEYS[1]) end
return 1`;

/** 原子获取删除标记：仍有活运行 ⇒ 0；已有删除标记 ⇒ 2；成功 ⇒ 1。 */
const ACQUIRE_DELETING_LUA = `
local now = tonumber(ARGV[2])
redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, now)
if redis.call('ZCARD', KEYS[1]) > 0 then return 0 end
if redis.call('EXISTS', KEYS[2]) == 1 then return 2 end
redis.call('SET', KEYS[2], ARGV[1], 'PX', ARGV[3])
return 1`;

const RELEASE_DELETING_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0`;

export class SessionLifecycle {
  private readonly running = new Map<string, number>();
  private readonly deleting = new Set<string>();

  /**
   * @param redis 可选 Redis 客户端。传入后运行/删除互斥跨副本生效（agent-core 多副本部署）；
   *              单进程/测试不传时退化为纯进程内互斥。
   */
  constructor(private readonly redis?: RedisWorkflowClient) {}

  /**
   * 跨副本版 acquireRun：本进程检查 + Redis 原子租约 + 心跳续期。
   * 心跳续期期间崩溃，其它副本最多等一个 TTL 后即可重新操作该会话。
   */
  async acquireRunAsync(sessionId: string): Promise<ReleaseSessionOperation> {
    const releaseLocal = this.acquireRun(sessionId);
    if (!this.redis) return releaseLocal;
    const token = randomUUID();
    let acquired: number;
    try {
      acquired = Number(await this.redis.eval(ACQUIRE_RUN_LUA, {
        keys: [runsKey(sessionId), deletingKey(sessionId)],
        arguments: [token, String(Date.now()), String(RUN_LEASE_TTL_MS)],
      }));
    } catch (err) {
      releaseLocal();
      throw err;
    }
    if (acquired !== 1) {
      releaseLocal();
      throw new SessionConflictError('会话正在删除，请稍后重试');
    }
    const heartbeat = setInterval(() => {
      void this.redis!.eval(RENEW_RUN_LUA, {
        keys: [runsKey(sessionId)],
        arguments: [token, String(Date.now()), String(RUN_LEASE_TTL_MS)],
      }).catch(() => undefined);
    }, RUN_HEARTBEAT_MS);
    heartbeat.unref?.();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      clearInterval(heartbeat);
      releaseLocal();
      void this.redis!.eval(RELEASE_RUN_LUA, {
        keys: [runsKey(sessionId)],
        arguments: [token],
      }).catch(() => undefined);
    };
  }

  /** 跨副本版 acquireDeletion：仍有其它副本上的运行 ⇒ 409；设置删除标记。 */
  async acquireDeletionAsync(sessionId: string): Promise<ReleaseSessionOperation> {
    const releaseLocal = this.acquireDeletion(sessionId);
    if (!this.redis) return releaseLocal;
    const token = randomUUID();
    let acquired: number;
    try {
      acquired = Number(await this.redis.eval(ACQUIRE_DELETING_LUA, {
        keys: [runsKey(sessionId), deletingKey(sessionId)],
        arguments: [token, String(Date.now()), String(DELETING_TTL_MS)],
      }));
    } catch (err) {
      releaseLocal();
      throw err;
    }
    if (acquired === 0) {
      releaseLocal();
      throw new SessionConflictError('会话正在运行，请先停止生成后再删除');
    }
    if (acquired !== 1) {
      releaseLocal();
      throw new SessionConflictError('会话正在删除，请稍后重试');
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseLocal();
      void this.redis!.eval(RELEASE_DELETING_LUA, {
        keys: [deletingKey(sessionId)],
        arguments: [token],
      }).catch(() => undefined);
    };
  }

  acquireRun(sessionId: string): ReleaseSessionOperation {
    if (this.deleting.has(sessionId)) {
      throw new SessionConflictError('会话正在删除，请稍后重试');
    }
    this.running.set(sessionId, (this.running.get(sessionId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = this.running.get(sessionId) ?? 0;
      if (count <= 1) this.running.delete(sessionId);
      else this.running.set(sessionId, count - 1);
    };
  }

  acquireDeletion(sessionId: string): ReleaseSessionOperation {
    if (this.running.has(sessionId)) {
      throw new SessionConflictError('会话正在运行，请先停止生成后再删除');
    }
    if (this.deleting.has(sessionId)) {
      throw new SessionConflictError('会话正在删除，请稍后重试');
    }
    this.deleting.add(sessionId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.deleting.delete(sessionId);
    };
  }
}
