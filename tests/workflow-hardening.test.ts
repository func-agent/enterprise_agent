/**
 * 阶段 B 复核后的加固回归。
 *
 * 覆盖本轮修掉的几类缺陷：
 * 1. HITL 中断不收口审批单（僵尸待办泄漏）；
 * 2. 进程内并发端口缺少持有者令牌校验（与 Redis 端口不同构）；
 * 3. 并发限额配置的非法环境变量原样暴露；
 * 4. 工作流端口契约缺审批方法时的静默失败；
 * 5. 多部门用户的部门范围口径（工作流白名单 / 网关上下文 / MCP 检索层同源）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HitlManager } from '../packages/agent-core/src/index.js';
import {
  SqliteMetadataStore,
  identityDepartmentIds,
  type Identity,
} from '../packages/platform-core/src/index.js';
import { InMemoryWorkflowConcurrencyPort } from '@eap/workflow-core';

const identity: Identity = {
  tenantId: 't-1', userId: 'u-1', role: 'employee', deptId: 'd-1',
  sensitivity: 'internal', scopes: [], claims: {},
};

describe('HITL 中断收口', () => {
  let store: SqliteMetadataStore;

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
  });

  afterEach(async () => {
    await store.close();
  });

  it('客户端断开时把挂起的审批单收口为 cancelled，不留僵尸待办', async () => {
    const hitl = new HitlManager(store);
    const approval = await hitl.request({
      identity, sessionId: 's-1', traceId: 'trace-1', tool: 'write', args: { a: 1 }, reason: '敏感写操作',
    });
    expect((await store.getApproval(approval.id))?.status).toBe('pending');

    const controller = new AbortController();
    controller.abort();
    await expect(hitl.wait(approval.id, 5_000, controller.signal)).rejects.toThrow(/已取消/);

    // 关键：审批单必须离开 pending —— 否则审批列表里留下一条永远等不到结果的待办
    expect((await store.getApproval(approval.id))?.status).toBe('cancelled');
  });

  it('审批已被别人处理时中断不覆盖既有结论', async () => {
    const hitl = new HitlManager(store);
    const approval = await hitl.request({
      identity, sessionId: 's-1', traceId: 'trace-1', tool: 'write', args: {}, reason: '敏感写操作',
    });
    await store.transitionApproval(approval.id, identity.tenantId, 'pending', {
      status: 'approved', decidedAt: new Date().toISOString(), decidedBy: 'manager-1',
    });
    const controller = new AbortController();
    controller.abort();
    await expect(hitl.wait(approval.id, 5_000, controller.signal)).rejects.toThrow(/已取消/);
    expect((await store.getApproval(approval.id))?.status).toBe('approved');
  });
});

describe('进程内并发端口的持有者语义', () => {
  it('拿不出令牌的释放一律被拒绝，额度不会被提前释放', () => {
    const port = new InMemoryWorkflowConcurrencyPort();
    const limits = { perTenant: 20, perUser: 1, perWorkflow: 5 };
    const lease = port.acquire({
      runId: 'run-1', tenantId: 't-1', userId: 'u-1', workflowId: 'wf-1', limits,
    });
    expect(lease).toBeDefined();
    // 无令牌释放必须被拒绝
    port.release('t-1:run-1');
    expect(port.acquire({
      runId: 'run-2', tenantId: 't-1', userId: 'u-1', workflowId: 'wf-1', limits,
    })).toBeUndefined();
    // 只有持有者本人释放才生效
    lease!.release();
    expect(port.acquire({
      runId: 'run-3', tenantId: 't-1', userId: 'u-1', workflowId: 'wf-1', limits,
    })).toBeDefined();
  });

  it('重建不会丢掉在途租约（额度不会被少算）', async () => {
    const port = new InMemoryWorkflowConcurrencyPort();
    const limits = { perTenant: 20, perUser: 1, perWorkflow: 5 };
    const lease = port.acquire({
      runId: 'run-1', tenantId: 't-1', userId: 'u-1', workflowId: 'wf-1', limits,
    });
    expect(lease).toBeDefined();
    // 运行表里查不到这条运行（先拿租约后写入运行行的窗口）
    expect(await port.rebuild(async () => [])).toBe(0);
    // 在途租约仍然占用额度
    expect(port.acquire({
      runId: 'run-2', tenantId: 't-1', userId: 'u-1', workflowId: 'wf-1', limits,
    })).toBeUndefined();
    lease!.release();
    expect(port.acquire({
      runId: 'run-3', tenantId: 't-1', userId: 'u-1', workflowId: 'wf-1', limits,
    })).toBeDefined();
  });

  it('重建出的租约没有令牌，可以按运行键释放', async () => {
    const port = new InMemoryWorkflowConcurrencyPort();
    const limits = { perTenant: 20, perUser: 1, perWorkflow: 5 };
    await port.rebuild(async () => [{
      id: 'run-1', tenantId: 't-1', workflowId: 'wf-1', workflowVersion: 1, initiatorId: 'u-1',
      identitySnapshot: {}, input: {}, mode: 'published', status: 'queued', definitionChecksum: 'c',
      traceId: 'trace-1', lockVersion: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    } as never]);
    port.release('t-1:run-1');
    expect(port.acquire({
      runId: 'run-2', tenantId: 't-1', userId: 'u-1', workflowId: 'wf-1', limits,
    })).toBeDefined();
  });
});

describe('并发限额配置', () => {
  const keys = [
    'WORKFLOW_CONCURRENCY_PER_TENANT',
    'WORKFLOW_CONCURRENCY_PER_USER',
    'WORKFLOW_CONCURRENCY_PER_WORKFLOW',
  ];

  afterEach(() => {
    for (const key of keys) delete process.env[key];
    vi.resetModules();
  });

  it('非法环境变量回落到缺省值，不把 0 / 负数 / 非数字暴露出去', async () => {
    process.env.WORKFLOW_CONCURRENCY_PER_TENANT = '0';
    process.env.WORKFLOW_CONCURRENCY_PER_USER = '-3';
    process.env.WORKFLOW_CONCURRENCY_PER_WORKFLOW = 'abc';
    vi.resetModules();
    const { config } = await import('../packages/platform-core/src/config.js');
    expect(config.workflow.concurrencyPerTenant).toBe(20);
    expect(config.workflow.concurrencyPerUser).toBe(3);
    expect(config.workflow.concurrencyPerWorkflow).toBe(5);
  });

  it('合法值正常生效，小数向下取整', async () => {
    process.env.WORKFLOW_CONCURRENCY_PER_TENANT = '12.7';
    process.env.WORKFLOW_CONCURRENCY_PER_USER = '4';
    vi.resetModules();
    const { config } = await import('../packages/platform-core/src/config.js');
    expect(config.workflow.concurrencyPerTenant).toBe(12);
    expect(config.workflow.concurrencyPerUser).toBe(4);
  });
});

describe('部门范围口径', () => {
  it('多部门身份取主部门与 dept_ids 的并集', () => {
    expect(identityDepartmentIds({ deptId: 'd-1', claims: { dept_ids: ['d-2', 'd-3'] } }))
      .toEqual(['d-1', 'd-2', 'd-3']);
    expect(identityDepartmentIds({ deptId: 'd-1', claims: { department_ids: ['d-2'] } }))
      .toEqual(['d-1', 'd-2']);
    expect(identityDepartmentIds({ deptId: 'd-1', claims: {} })).toEqual(['d-1']);
  });

  it('非法 claim 不影响主部门', () => {
    expect(identityDepartmentIds({ deptId: 'd-1', claims: { dept_ids: 'd-2' as never } })).toEqual(['d-1']);
  });
});
