import { randomUUID } from 'node:crypto';
import { createLogger, type WorkflowRunRecord } from '@eap/platform-core';
import { PLATFORM_LIMIT_CAPS } from '@eap/workflow-core';
import type {
  WorkflowConcurrencyLease,
  WorkflowConcurrencyRequest,
} from '@eap/workflow-core';
import type { RebuildableWorkflowConcurrencyPort } from './service.js';

const log = createLogger('agent:workflow:redis');

export interface RedisWorkflowClient {
  connect(): Promise<void>;
  quit(): Promise<void>;
  destroy(): void;
  on(event: 'error', listener: (error: unknown) => void): void;
  set(key: string, value: string, options: { NX: true; PX: number }): Promise<unknown>;
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
}

interface LeaseMetadata {
  runKey: string;
  tenant: string;
  user: string;
  workflow: string;
  /**
   * 租约持有者令牌。
   *
   * 有令牌 = 有一份活着的持有者（副本进程），释放时必须校验；
   * 无令牌 = 启动重建出来的租约，没有活着的持有者，允许按运行键释放。
   */
  token?: string;
}

const UNLOCK_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0`;

const EXTEND_LOCK_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 0`;

const RELEASE_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then
  redis.call('ZREM', KEYS[2], ARGV[1])
  return 0
end
local decoded, data = pcall(cjson.decode, raw)
if not decoded or type(data) ~= 'table' then
  -- 标记损坏：既无法校验持有者，也无法可靠定位计数键。
  -- 清理标记与索引后返回 -2 —— 不能让脚本抛错，
  -- 否则一次数据损坏会把已经收敛的取消请求变成 500（见 7.5）。
  redis.call('DEL', KEYS[1])
  redis.call('ZREM', KEYS[2], ARGV[1])
  return -2
end
local markerToken = data.token
local callerToken = ARGV[3]
if markerToken then
  if markerToken ~= callerToken then
    return -1
  end
elseif callerToken ~= '' then
  return -1
end
local keys = {
  ARGV[2] .. ':tenant:' .. data.tenant,
  ARGV[2] .. ':user:' .. data.tenant .. ':' .. data.user,
  ARGV[2] .. ':workflow:' .. data.tenant .. ':' .. data.workflow,
}
for _, key in ipairs(keys) do
  local left = redis.call('DECR', key)
  if left <= 0 then
    redis.call('DEL', key)
    redis.call('SREM', KEYS[3], key)
  end
end
redis.call('DEL', KEYS[1])
redis.call('ZREM', KEYS[2], ARGV[1])
return 1`;

const ACQUIRE_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 1 then return -2 end
local now = tonumber(ARGV[7])
local prefix = ARGV[9]
local expired = redis.call('ZRANGEBYSCORE', KEYS[3], 0, now)
for _, oldRunKey in ipairs(expired) do
  local marker = prefix .. ':run:' .. oldRunKey
  local raw = redis.call('GET', marker)
  if raw then
    local decoded, data = pcall(cjson.decode, raw)
    if decoded and type(data) == 'table' then
      local counters = {
        prefix .. ':tenant:' .. data.tenant,
        prefix .. ':user:' .. data.tenant .. ':' .. data.user,
        prefix .. ':workflow:' .. data.tenant .. ':' .. data.workflow,
      }
      for _, key in ipairs(counters) do
        local left = redis.call('DECR', key)
        if left <= 0 then
          redis.call('DEL', key)
          redis.call('SREM', KEYS[4], key)
        end
      end
    end
  end
  redis.call('DEL', marker)
  redis.call('ZREM', KEYS[3], oldRunKey)
end
if redis.call('EXISTS', KEYS[2]) == 1 then return 0 end
if (tonumber(redis.call('GET', KEYS[5]) or '0')) >= tonumber(ARGV[4]) then return -1 end
if (tonumber(redis.call('GET', KEYS[6]) or '0')) >= tonumber(ARGV[5]) then return -1 end
if (tonumber(redis.call('GET', KEYS[7]) or '0')) >= tonumber(ARGV[6]) then return -1 end
redis.call('INCR', KEYS[5])
redis.call('INCR', KEYS[6])
redis.call('INCR', KEYS[7])
redis.call('SADD', KEYS[4], KEYS[5], KEYS[6], KEYS[7])
redis.call('SET', KEYS[2], ARGV[3])
redis.call('ZADD', KEYS[3], ARGV[8], ARGV[1])
return 1`;

const REBUILD_SCRIPT = `
if redis.call('GET', KEYS[3]) ~= ARGV[2] then return -1 end
local prefix = ARGV[1]
local expires = tonumber(ARGV[4])
-- 运行表覆盖的运行键：这些运行的租约要么重建，要么保留在途标记。
local wanted = {}
for index = 5, #ARGV do
  local data = cjson.decode(ARGV[index])
  wanted[data.runKey] = true
end
-- 只清理运行表里已经没有的旧标记。
-- 在途租约的标记必须原样保留（含持有者令牌）：
-- 一旦抹掉令牌，活着的副本释放自己的租约会被判成越权而遭拒，
-- 租户 / 用户 / 工作流计数再也降不下来，额度泄漏到 TTL 过期为止（见 7.5）。
local oldRuns = redis.call('ZRANGE', KEYS[1], 0, -1)
for _, runKey in ipairs(oldRuns) do
  if not wanted[runKey] then
    redis.call('DEL', prefix .. ':run:' .. runKey)
  end
end
local oldCounters = redis.call('SMEMBERS', KEYS[2])
for _, key in ipairs(oldCounters) do redis.call('DEL', key) end
redis.call('DEL', KEYS[1], KEYS[2])
local count = 0
local rebuilt = {}
local seen = {}
for index = 5, #ARGV do
  local data = cjson.decode(ARGV[index])
  local runKey = data.runKey
  -- 同一个运行只算一次：运行表是按状态分页取的，状态迁移的窗口里
  -- 同一个运行可能在两页里各出现一次 → 重复计数 → 额度永久少放行一个。
  if not seen[runKey] then
    seen[runKey] = true
    local marker = prefix .. ':run:' .. runKey
    local raw = redis.call('GET', marker)
      -- 令牌优先用**运行表里持久化的那份**（data.token）：Redis 重启后标记会丢，
      -- 但库里的令牌还在 —— 重建出来的租约必须仍然能被持有者释放。
      -- 运行表本身已过滤（只含真正持有租约的运行），按表重建即可。
      local decoded, old = pcall(cjson.decode, raw)
      if decoded and type(old) == 'table' and old.token then
        data.token = old.token
      end
      -- **没有令牌的运行不占并发额度**：复用父租约的子运行（循环迭代 / 子流程）本就不占；
      -- 租约已释放的运行也不该再占（否则重建会造出谁也释放不了的幽灵租约）。
      if data.token then
      local counters = {
        prefix .. ':tenant:' .. data.tenant,
        prefix .. ':user:' .. data.tenant .. ':' .. data.user,
        prefix .. ':workflow:' .. data.tenant .. ':' .. data.workflow,
      }
      for _, key in ipairs(counters) do
        redis.call('INCR', key)
        redis.call('SADD', KEYS[2], key)
      end
      redis.call('SET', marker, cjson.encode(data))
      redis.call('ZADD', KEYS[1], expires, data.runKey)
      count = count + 1
      table.insert(rebuilt, { runKey = data.runKey, token = data.token })
      end
  end
end
return cjson.encode(rebuilt)`;

export interface RedisWorkflowConcurrencyOptions {
  prefix?: string;
  leaseTtlMs?: number;
  lockMs?: number;
  retryMs?: number;
  now?: () => number;
  /** 单次建连与握手等待上限。 */
  connectTimeoutMs?: number;
  /** 首次连接、握手和有界重试的总预算。 */
  initTimeoutMs?: number;
  /** 连接失败时的重试次数；超过后直接失败，不再无限重连。 */
  maxConnectRetries?: number;
}

/**
 * 建连一个 Redis 客户端（工作流并发租约与跨副本会话互斥共用，各自按需传入/复用）。
 * 连接不通时**快速失败**而不是无限重连。
 */
export async function connectRedisClient(
  url: string,
  options: RedisWorkflowConcurrencyOptions = {},
): Promise<RedisWorkflowClient> {
  const { createClient } = await import('redis');
  const maxRetries = positive(options.maxConnectRetries, 3);
  const client = createClient({
    url,
    socket: {
      connectTimeout: positive(options.connectTimeoutMs, 5_000),
      // 连接不通时**快速失败**而不是无限重连：
      // 无限重连会让 agent-core 的启动永远挂起 —— 既不监听 HTTP，也不走失败退出，
      // 整个进程（包括聊天与会话）被 Redis 可用性绑架且无法被编排系统发现。
      reconnectStrategy: (retries: number) => (
        retries >= maxRetries
          ? new Error(`Redis 连接失败，已重试 ${retries} 次`)
          : Math.min(200 * (retries + 1), 2_000)
      ),
    },
  }) as unknown as RedisWorkflowClient;
  client.on('error', (error) => log.warn('工作流 Redis 连接错误', { error: String(error) }));
  const initTimeoutMs = positive(options.initTimeoutMs, 25_000);
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      client.connect(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`工作流 Redis 初始化总超时（${initTimeoutMs}ms）`)),
          initTimeoutMs,
        );
      }),
    ]);
  } catch (error) {
    client.destroy();
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
  return client;
}

export class RedisWorkflowConcurrencyPort implements RebuildableWorkflowConcurrencyPort {
  private readonly prefix: string;
  private readonly leaseTtlMs: number;
  private readonly lockMs: number;
  private readonly retryMs: number;
  private readonly now: () => number;
  /**
   * 启动重建时继承来的租约令牌：`运行键 → 令牌`。
   *
   * 重建把旧标记原样保留（不抹掉在途持有者的令牌），
   * 接管方因此要记住继承来的令牌 —— 否则它既不能释放自己接管的租约
   * （额度一直被占到 TTL 过期），在途持有者的释放又会被判成越权。
   * 只有**重建继承**的租约才走这张表：普通 acquire 的租约仍必须出示令牌才能释放。
   */
  private readonly inheritedTokens = new Map<string, string>();

  constructor(private readonly client: RedisWorkflowClient, options: RedisWorkflowConcurrencyOptions = {}) {
    this.prefix = options.prefix ?? 'eap:wf:concurrent';
    this.leaseTtlMs = positive(options.leaseTtlMs, PLATFORM_LIMIT_CAPS.timeoutMs + 300_000);
    this.lockMs = positive(options.lockMs, 60_000);
    this.retryMs = positive(options.retryMs, 30_000);
    this.now = options.now ?? Date.now;
    // 租约 TTL 必须长于平台允许的最长运行时限：
    // 过期回收是按 TTL 判定「这条租约还活着吗」，TTL 比运行还短的话，
    // 仍在运行的额度会被提前回收，R5 并发上限就被静默绕过了（见 7.5）。
    if (this.leaseTtlMs <= PLATFORM_LIMIT_CAPS.timeoutMs) {
      throw new Error(
        `工作流租约 TTL（${this.leaseTtlMs}ms）必须大于平台最长运行时限（${PLATFORM_LIMIT_CAPS.timeoutMs}ms）`,
      );
    }
  }

  static async connect(url: string, options: RedisWorkflowConcurrencyOptions = {}): Promise<RedisWorkflowConcurrencyPort> {
    const client = await connectRedisClient(url, options);
    return new RedisWorkflowConcurrencyPort(client, options);
  }

  async acquire(request: WorkflowConcurrencyRequest): Promise<WorkflowConcurrencyLease | undefined> {
    const runKey = `${request.tenantId}:${request.runId}`;
    // 租约令牌：只有持令牌的副本才能释放这条租约，
    // 否则任何副本都能释放别人的运行额度，R5 并发上限会被绕过（见 7.5）。
    const token = randomUUID();
    const metadata: LeaseMetadata = {
      runKey,
      tenant: request.tenantId,
      user: request.userId,
      workflow: request.workflowId,
      token,
    };
    const deadline = this.now() + this.retryMs;
    for (;;) {
      const result = Number(await this.client.eval(ACQUIRE_SCRIPT, {
        keys: [
          `${this.prefix}:rebuild`,
          `${this.prefix}:run:${runKey}`,
          `${this.prefix}:leases`,
          `${this.prefix}:counters`,
          `${this.prefix}:tenant:${request.tenantId}`,
          `${this.prefix}:user:${request.tenantId}:${request.userId}`,
          `${this.prefix}:workflow:${request.tenantId}:${request.workflowId}`,
        ],
        arguments: [
          runKey,
          runKey,
          JSON.stringify(metadata),
          String(request.limits.perTenant),
          String(request.limits.perUser),
          String(request.limits.perWorkflow),
          String(this.now()),
          String(this.now() + this.leaseTtlMs),
          this.prefix,
        ],
      }));
      if (result === 1) {
        let released = false;
        return {
          token,
          release: async () => {
            if (released) return true;
            released = true;
            return this.release(runKey, token);
          },
        };
      }
      if (result !== -2) return undefined;
      if (this.now() >= deadline) throw new Error('等待工作流并发计数重建超时');
      await sleep(50);
    }
  }

  /**
   * 释放租约。
   *
   * `token` 是持有者令牌：**拿不出令牌就不能释放别人的租约**。
   * 启动重建继承来的租约由本实例接管，令牌记在 `inheritedTokens` 里，
   * 按运行键释放时自动带上 —— 接管方必须能把继承来的额度收回去。
   *
   * 脚本返回值：
   * - `1` 释放成功；
   * - `-1` 被拒（标记有令牌但调用方拿不出，或反过来）；
   * - `-2` 标记损坏，已清理但不释放计数。
   * - `0` 标记已不存在（幂等）。
   * 返回 `false` 表示本次未确认额度释放；对账保留下轮重试，普通取消仍按既有终态语义返回。
   */
  async release(runKey: string, token?: string): Promise<boolean> {
    const effective = token ?? this.inheritedTokens.get(runKey);
    const result = Number(await this.client.eval(RELEASE_SCRIPT, {
      keys: [
        `${this.prefix}:run:${runKey}`,
        `${this.prefix}:leases`,
        `${this.prefix}:counters`,
      ],
      arguments: [runKey, this.prefix, effective ?? ''],
    }));
    if (result === 1) {
      this.inheritedTokens.delete(runKey);
      return true;
    }
    if (result === -1) {
      log.warn('工作流租约释放被拒：调用方不是租约持有者', { runKey });
      return false;
    }
    if (result === -2) {
      log.warn('工作流租约标记损坏，已清理但未释放并发计数', { runKey });
      return false;
    }
    return true;
  }

  async rebuild(loadRuns: () => Promise<WorkflowRunRecord[]>): Promise<number> {
    const token = randomUUID();
    const lock = `${this.prefix}:rebuild`;
    const deadline = this.now() + this.retryMs;
    while (!(await this.client.set(lock, token, { NX: true, PX: this.lockMs }))) {
      if (this.now() >= deadline) throw new Error('等待其他实例重建工作流并发计数超时');
      await sleep(50);
    }
    const heartbeat = setInterval(() => {
      void this.client.eval(EXTEND_LOCK_SCRIPT, {
        keys: [lock], arguments: [token, String(this.lockMs)],
      }).catch((error) => log.warn('工作流重建锁续期失败', { error: String(error) }));
    }, Math.max(100, Math.floor(this.lockMs / 3)));
    heartbeat.unref?.();
    try {
      const runs = await loadRuns();
      const entries = runs.map((run) => JSON.stringify({
        runKey: `${run.tenantId}:${run.id}`,
        tenant: run.tenantId,
        user: run.initiatorId,
        workflow: run.workflowId,
        // 令牌来自**运行记录**（不是 Redis 标记）：Redis 重启后标记会丢，
        // 但库里的令牌还在 —— 重建出来的租约必须仍然能被持有者释放。
        token: run.concurrencyToken,
      } satisfies LeaseMetadata));
      const raw = await this.client.eval(REBUILD_SCRIPT, {
        keys: [`${this.prefix}:leases`, `${this.prefix}:counters`, lock],
        arguments: [this.prefix, token, String(this.now()), String(this.now() + this.leaseTtlMs), ...entries],
      });
      // 脚本回传重建后每条租约的**有效令牌**：
      // 继承来的租约保留原持有者的令牌，接管方据此释放自己接管的额度。
      if (String(raw) === '-1') {
        // 脚本第一行就是锁校验：-1 = 重建锁被别的实例接管了（心跳续期失败也会这样）。
        // 这时什么都没重建 —— 必须显式失败，否则上层以为重建成功，
        // 继承来的租约令牌也没更新，别的副本释放自己的租约会被判越权而遭拒。
        throw new Error('工作流租约重建失败：重建锁已被其他实例接管');
      }
      const rebuilt = parseRebuilt(String(raw));
      for (const item of rebuilt) {
        if (item.token) this.inheritedTokens.set(item.runKey, item.token);
      }
      return rebuilt.length;
    } finally {
      clearInterval(heartbeat);
      await this.client.eval(UNLOCK_SCRIPT, { keys: [lock], arguments: [token] });
    }
  }

  async close(): Promise<void> {
    await this.client.quit();
  }
}

function positive(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.max(1, Math.floor(value)) : fallback;
}

/** 解析重建脚本回传的租约清单：`[{ runKey, token? }]`。 */
function parseRebuilt(raw: string): Array<{ runKey: string; token?: string }> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed
        .filter((item): item is { runKey: string; token?: string } => (
          Boolean(item) && typeof item === 'object' && typeof (item as { runKey?: unknown }).runKey === 'string'
        ))
        .map((item) => ({ runKey: item.runKey, token: typeof item.token === 'string' ? item.token : undefined }));
    }
  } catch {
    // 回传格式异常时按「没有继承到令牌」处理：释放会被拒，但不会误删别人的租约。
  }
  return [];
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
