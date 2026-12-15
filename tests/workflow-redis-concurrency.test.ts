import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createClient } from 'redis';
import { RedisWorkflowConcurrencyPort } from '../packages/agent-core/src/workflow/redis-concurrency.js';
import type { WorkflowConcurrencyRequest } from '@eap/workflow-core';
import type { WorkflowRunRecord } from '../packages/platform-core/src/index.js';

const url = process.env.WORKFLOW_TEST_REDIS_URL;
const suite = url ? describe : describe.skip;

function request(runId: string, overrides: Partial<WorkflowConcurrencyRequest['limits']> = {}): WorkflowConcurrencyRequest {
  return {
    runId,
    tenantId: 't-1',
    userId: 'u-1',
    workflowId: 'wf-1',
    limits: { perTenant: 20, perUser: 3, perWorkflow: 5, ...overrides },
  };
}

/**
 * 重建清单里的一条运行。
 *
 * `concurrencyToken` = 「它真的持有租约」的凭据（存在运行记录里）：
 * 并发重建只给**有令牌**的运行计数 —— 复用父租约的子运行不占额度，
 * 租约已释放的运行也不该再占（否则重建会造出谁也释放不了的幽灵租约）。
 */
function run(runId: string, options: { holdsLease?: boolean } = {}): WorkflowRunRecord {
  const now = new Date().toISOString();
  return {
    id: runId, tenantId: 't-1', workflowId: 'wf-1', workflowVersion: 1, initiatorId: 'u-1',
    identitySnapshot: {}, input: {}, mode: 'published', status: 'queued', definitionChecksum: 'checksum',
    traceId: `trace-${runId}`, lockVersion: 0, createdAt: now, updatedAt: now,
    concurrencyToken: options.holdsLease === false ? undefined : `token-${runId}`,
  };
}

suite('B 阶段 Redis 并发端口（真实 Redis）', () => {
  let client: ReturnType<typeof createClient>;
  let prefix: string;
  let port: RedisWorkflowConcurrencyPort;

  beforeEach(async () => {
    client = createClient({ url });
    await client.connect();
    prefix = `eap:wf:test:${randomUUID()}`;
    port = new RedisWorkflowConcurrencyPort(client as any, { prefix, retryMs: 1000 });
  });

  afterEach(async () => {
    const keys: string[] = [];
    for await (const item of client.scanIterator({ MATCH: `${prefix}:*`, COUNT: 100 })) {
      if (Array.isArray(item)) keys.push(...item);
      else keys.push(String(item));
    }
    if (keys.length) await client.del(keys);
    await client.quit();
  });

  it('原子执行用户并发上限、重复运行去重和幂等释放', async () => {
    const leases = await Promise.all(Array.from({ length: 8 }, (_, index) => port.acquire(request(`run-${index}`))));
    expect(leases.filter(Boolean)).toHaveLength(3);
    expect(await port.acquire(request('run-0'))).toBeUndefined();
    await leases[0]!.release();
    await leases[0]!.release();
    expect(await port.acquire(request('run-after-release'))).toBeDefined();
    expect(await port.acquire(request('run-over-limit'))).toBeUndefined();
  });

  it('按运行表重建计数，清理陈旧租约且不接受超上限的新运行', async () => {
    const stale = await port.acquire(request('stale-run'));
    expect(stale).toBeDefined();
    expect(await port.rebuild(async () => [run('active-1'), run('active-2')])).toBe(2);
    // 没有令牌的运行（复用父租约的子运行 / 租约已释放）不占并发额度。
    expect(await port.rebuild(async () => [
      run('active-1'), run('active-2'), run('no-token', { holdsLease: false }),
    ])).toBe(2);
    await stale!.release();
    expect(await port.acquire(request('active-1'))).toBeUndefined();
    expect(await port.acquire(request('new-run', { perUser: 2 }))).toBeUndefined();
    await port.release('t-1:active-1');
    expect(await port.acquire(request('new-run', { perUser: 2 }))).toBeDefined();
  });

  it('重建持锁扫描期间新运行等待，完成后可以继续获取', async () => {
    let scanStarted!: () => void;
    let finishScan!: () => void;
    const started = new Promise<void>((resolve) => { scanStarted = resolve; });
    const hold = new Promise<void>((resolve) => { finishScan = resolve; });
    const rebuilding = port.rebuild(async () => {
      scanStarted();
      await hold;
      return [];
    });
    await started;
    let acquired = false;
    const acquiring = port.acquire(request('blocked-during-rebuild')).then((lease) => {
      acquired = true;
      return lease;
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(acquired).toBe(false);
    finishScan();
    expect(await rebuilding).toBe(0);
    const lease = await acquiring;
    expect(lease).toBeDefined();
    await lease!.release();
  });

  it('过期租约在下一次获取时原子回收，迟到的释放不会误删新租约', async () => {
    const first = await port.acquire(request('expired-run', { perUser: 1 }));
    expect(first).toBeDefined();
    // 把租约的过期时间改到过去，模拟「持有者进程已经消失」
    await client.zAdd(`${prefix}:leases`, { score: Date.now() - 1000, value: 't-1:expired-run' });
    const second = await port.acquire(request('active-run', { perUser: 1 }));
    expect(second).toBeDefined();
    await first!.release();
    expect(await port.acquire(request('still-over-limit', { perUser: 1 }))).toBeUndefined();
    await second!.release();
    expect(await port.acquire(request('after-active-release', { perUser: 1 }))).toBeDefined();
  });

  it('没有持有者令牌的释放一律被拒绝，额度不会被提前释放', async () => {
    const lease = await port.acquire(request('owned-run', { perUser: 1 }));
    expect(lease).toBeDefined();
    // 拿不出令牌的按键释放必须被拒绝：否则任何副本都能释放别人的额度
    await port.release('t-1:owned-run');
    expect(await port.acquire(request('after-steal', { perUser: 1 }))).toBeUndefined();
    // 令牌不匹配同样被拒绝
    await port.release('t-1:owned-run', 'wrong-token');
    expect(await port.acquire(request('after-wrong-token', { perUser: 1 }))).toBeUndefined();
    // 只有持有者本人释放才生效
    await lease!.release();
    expect(await port.acquire(request('after-owner-release', { perUser: 1 }))).toBeDefined();
  });

  it('租约 TTL 必须长于平台最长运行时限，否则启动即失败', () => {
    expect(() => new RedisWorkflowConcurrencyPort(client as any, { prefix, leaseTtlMs: 1000 }))
      .toThrow(/必须大于平台最长运行时限/);
  });

  it('跨副本重建保留在途租约的持有者令牌，持有者仍能释放自己的额度', async () => {
    const lease = await port.acquire(request('kept-run', { perUser: 1 }));
    expect(lease).toBeDefined();
    // 另一个副本启动重建：运行表里有这条运行
    const other = new RedisWorkflowConcurrencyPort(client as any, { prefix, retryMs: 1000 });
    expect(await other.rebuild(async () => [run('kept-run')])).toBe(1);
    // 关键：重建不能抹掉在途租约的令牌 ——
    // 否则持有者释放自己的租约会被判成越权，租户额度再也降不下来。
    await lease!.release();
    expect(await port.acquire(request('after-rebuild-release', { perUser: 1 }))).toBeDefined();
  });

  it('重建方能释放继承来的租约，重启后额度不会被一直占着', async () => {
    await port.acquire(request('inherited-run', { perUser: 1 }));
    // 模拟进程重启：接管方按运行表重建，继承这条运行的租约
    const other = new RedisWorkflowConcurrencyPort(client as any, { prefix, retryMs: 1000 });
    expect(await other.rebuild(async () => [run('inherited-run')])).toBe(1);
    // 接管方没有原持有者的令牌，但它是这次重建的接手人 ——
    // 必须能把继承来的租约释放掉，否则重启后额度一直被占着（TTL 之前一直误报超限）。
    await other.release('t-1:inherited-run');
    expect(await port.acquire(request('after-inherited-release', { perUser: 1 }))).toBeDefined();
  });

  it('重建后没有持有者的租约仍可按运行键释放', async () => {
    expect(await port.rebuild(async () => [run('orphan-run')])).toBe(1);
    // 重建出的租约没有令牌：没有活着的持有者，允许按运行键释放
    await port.release('t-1:orphan-run');
    expect(await port.acquire(request('after-orphan-release', { perUser: 1 }))).toBeDefined();
  });

  it('租约标记损坏时释放不抛错，取消请求不会被数据损坏变成 500', async () => {
    await client.set(`${prefix}:run:t-1:broken-run`, 'not-json');
    await expect(port.release('t-1:broken-run')).resolves.toBe(false);
    // 损坏标记被清理，不会一直卡在释放路径上
    expect(await client.get(`${prefix}:run:t-1:broken-run`)).toBeNull();
  });

  it('过期租约标记损坏时获取租约不会失败', async () => {
    await client.set(`${prefix}:run:t-1:corrupt-expired`, 'not-json');
    await client.zAdd(`${prefix}:leases`, { score: Date.now() - 1000, value: 't-1:corrupt-expired' });
    const lease = await port.acquire(request('fresh-run'));
    expect(lease).toBeDefined();
    await lease!.release();
  });
});
