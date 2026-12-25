/**
 * 三级预算与配额测试（见 4.3 预算与配额三级体系）。
 */
import { describe, expect, it, beforeEach } from 'vitest';
import { SqliteMetadataStore, config, monthKey, type Identity } from '@eap/platform-core';
import { BudgetService } from '../packages/gateway/src/llm/budget.js';

const identity: Identity = {
  tenantId: 't-test',
  userId: 'u-1',
  role: 'employee',
  deptId: 'dept-general',
  sensitivity: 'internal',
  scopes: [],
  claims: {},
};

async function freshStore(): Promise<SqliteMetadataStore> {
  const store = new SqliteMetadataStore(':memory:');
  await store.init();
  await store.upsertTenant({
    id: 't-test',
    name: '测试租户',
    models: [],
    tools: [],
    knowledgeBases: [],
    monthlyBudgetUsd: 0,
    monthlyTokenBudget: 0,
    enabled: true,
  });
  return store;
}

describe('预算三级体系', () => {
  let store: SqliteMetadataStore;
  let budget: BudgetService;

  beforeEach(async () => {
    store = await freshStore();
    budget = new BudgetService(store);
  });

  it('初始状态放行', async () => {
    const d = await budget.check(identity);
    expect(d.allowed).toBe(true);
    expect(d.action).toBe('none');
  });

  it('记账同时写入平台/租户/应用三级', async () => {
    await budget.record(identity, 'app-1', 'MiniMax-M3.1-Flash', 100, 50, 0.01);
    const month = monthKey();
    const platform = await store.getUsage('platform', 'eap-main', month);
    const tenant = await store.getUsage('tenant', 't-test', month);
    const app = await store.getUsage('app', 'app-1', month);
    expect(platform.costUsd).toBeCloseTo(0.01);
    expect(tenant.costUsd).toBeCloseTo(0.01);
    expect(app.costUsd).toBeCloseTo(0.01);
    expect(platform.requests).toBe(1);
  });

  it('租户超限熔断', async () => {
    await store.upsertTenant({
      id: 't-test',
      name: '测试租户',
      models: [],
      tools: [],
      knowledgeBases: [],
      monthlyBudgetUsd: 0.01,
      monthlyTokenBudget: 0,
      enabled: true,
    });
    await budget.record(identity, undefined, 'MiniMax-M3.1-Flash', 0, 0, 0.05);

    const d = await budget.check(identity);
    expect(d.allowed).toBe(false);
    expect(d.scope).toBe('tenant');
    expect(d.action).toBe('circuit_break');
    expect(d.reason).toContain('租户');
  });

  it('租户 Token 预算同样触发熔断', async () => {
    await store.upsertTenant({
      id: 't-test',
      name: '测试租户',
      models: [],
      tools: [],
      knowledgeBases: [],
      monthlyBudgetUsd: 0,
      monthlyTokenBudget: 100,
      enabled: true,
    });
    await budget.record(identity, undefined, 'MiniMax-M3.1-Flash', 200, 0, 0);
    const d = await budget.check(identity);
    expect(d.allowed).toBe(false);
    expect(d.scope).toBe('tenant');
  });

  it('平台级超限只告警不熔断', async () => {
    // 直接把平台用量推到超限
    await store.addUsage({
      scope: 'platform',
      scopeId: 'eap-main',
      month: monthKey(),
      promptTokens: 0,
      completionTokens: 0,
      costUsd: 10_000_000,
      requests: 1,
    });
    const d = await budget.check(identity);
    expect(d.allowed).toBe(true);
    expect(d.action).toBe('alert');
    expect(d.scope).toBe('platform');
  });

  it('应用级单请求 Token 上限触发限流', async () => {
    await store.upsertApplication({
      id: 'app-1',
      tenantId: 't-test',
      name: '测试应用',
      qpsLimit: 100,
      perRequestTokenLimit: 1000,
      monthlyBudgetUsd: 10,
      enabled: true,
    });
    const d = await budget.check(identity, 'app-1', 5000);
    expect(d.allowed).toBe(false);
    expect(d.scope).toBe('app');
    expect(d.action).toBe('throttle');
  });

  it('应用级 QPS 超限触发限流', async () => {
    await store.upsertApplication({
      id: 'app-qps',
      tenantId: 't-test',
      name: '限流应用',
      qpsLimit: 2,
      perRequestTokenLimit: 0,
      monthlyBudgetUsd: 10,
      enabled: true,
    });
    expect((await budget.check(identity, 'app-qps')).allowed).toBe(true);
    expect((await budget.check(identity, 'app-qps')).allowed).toBe(true);
    const third = await budget.check(identity, 'app-qps');
    expect(third.allowed).toBe(false);
    expect(third.reason).toContain('QPS');
  });

  it('禁用租户和未知应用默认拒绝', async () => {
    const tenant = await store.getTenant('t-test');
    await store.upsertTenant({ ...tenant!, enabled: false });
    expect((await budget.check(identity)).allowed).toBe(false);
    await store.upsertTenant({ ...tenant!, enabled: true });
    const unknownApp = await budget.check(identity, 'missing-app');
    expect(unknownApp.allowed).toBe(false);
    expect(unknownApp.scope).toBe('app');
  });

  it('平台告警不会跳过租户硬熔断', async () => {
    const tenant = await store.getTenant('t-test');
    await store.upsertTenant({ ...tenant!, monthlyBudgetUsd: 0.01 });
    await store.addUsage({ scope: 'platform', scopeId: 'eap-main', month: monthKey(), promptTokens: 0, completionTokens: 0, costUsd: 10_000, requests: 1 });
    await store.addUsage({ scope: 'tenant', scopeId: 't-test', month: monthKey(), promptTokens: 0, completionTokens: 0, costUsd: 1, requests: 1 });
    const decision = await budget.check(identity);
    expect(decision.allowed).toBe(false);
    expect(decision.scope).toBe('tenant');
  });

  it('应用月度预算硬上限生效', async () => {
    await store.upsertApplication({ id: 'app-budget', tenantId: 't-test', name: '预算应用', qpsLimit: 0, perRequestTokenLimit: 0, monthlyBudgetUsd: 0.01, enabled: true });
    await store.addUsage({ scope: 'app', scopeId: 'app-budget', month: monthKey(), promptTokens: 0, completionTokens: 0, costUsd: 0.02, requests: 1 });
    const decision = await budget.check(identity, 'app-budget');
    expect(decision.allowed).toBe(false);
    expect(decision.scope).toBe('app');
  });

  it('预算决策带可公开拒绝码：预算熔断 budget_exceeded / 限流 quota_exceeded / 应用不可用 app_unavailable', async () => {
    await store.upsertTenant({
      id: 't-test', name: '测试租户', models: [], tools: [], knowledgeBases: [],
      monthlyBudgetUsd: 0.01, monthlyTokenBudget: 0, enabled: true,
    });
    await budget.record(identity, undefined, 'MiniMax-M3.1-Flash', 0, 0, 0.05);
    expect(await budget.check(identity)).toMatchObject({ allowed: false, code: 'budget_exceeded', scope: 'tenant' });

    await store.upsertTenant({
      id: 't-test', name: '测试租户', models: [], tools: [], knowledgeBases: [],
      monthlyBudgetUsd: 1000, monthlyTokenBudget: 0, enabled: true,
    });
    const missing = await budget.check(identity, 'missing-app');
    expect(missing).toMatchObject({ allowed: false, code: 'app_unavailable', scope: 'app' });
    await store.upsertApplication({
      id: 'app-codes', tenantId: 't-test', name: '限额应用',
      qpsLimit: 0, perRequestTokenLimit: 100, monthlyBudgetUsd: 10, enabled: true,
    });
    const tooManyTokens = await budget.check(identity, 'app-codes', 500);
    expect(tooManyTokens).toMatchObject({ allowed: false, code: 'quota_exceeded', action: 'throttle' });
    await store.upsertApplication({
      id: 'app-codes', tenantId: 't-test', name: '限额应用',
      qpsLimit: 0, perRequestTokenLimit: 0, monthlyBudgetUsd: 0.01, enabled: true,
    });
    await store.addUsage({ scope: 'app', scopeId: 'app-codes', month: monthKey(), promptTokens: 0, completionTokens: 0, costUsd: 0.02, requests: 1 });
    const overBudget = await budget.check(identity, 'app-codes', 10);
    expect(overBudget).toMatchObject({ allowed: false, code: 'budget_exceeded', action: 'circuit_break' });
  });

  it('预算看板汇总应用级用量（成本/Token/请求数/使用率）', async () => {
    await store.upsertApplication({
      id: 'app-usage', tenantId: 't-test', name: '用量应用',
      qpsLimit: 20, perRequestTokenLimit: 32000, monthlyBudgetUsd: 10, enabled: true,
    });
    await store.upsertApplication({
      id: 'app-idle', tenantId: 't-test', name: '未用应用',
      qpsLimit: 20, perRequestTokenLimit: 32000, monthlyBudgetUsd: 0, enabled: true,
    });
    await budget.record(identity, 'app-usage', 'MiniMax-M3.1-Flash', 1000, 500, 2.5);
    const summary = await budget.summary();
    const row = summary.apps.find((app) => app.appId === 'app-usage');
    expect(row).toMatchObject({
      tenantId: 't-test', appId: 'app-usage', name: '用量应用', enabled: true,
      budgetUsd: 10, usedUsd: 2.5, usedTokens: 1500, requests: 1,
    });
    expect(row?.ratio).toBeCloseTo(0.25);
    expect(summary.apps.find((app) => app.appId === 'app-idle')).toMatchObject({
      usedUsd: 0, usedTokens: 0, requests: 0, ratio: 0,
    });
    // 按租户过滤时只返回该租户应用
    expect((await budget.summary('other-tenant')).apps).toEqual([]);
  });

  it('预算看板汇总租户用量', async () => {
    await store.upsertTenant({
      id: 't-test',
      name: '测试租户',
      models: [],
      tools: [],
      knowledgeBases: [],
      monthlyBudgetUsd: 100,
      monthlyTokenBudget: 0,
      enabled: true,
    });
    await budget.record(identity, undefined, 'MiniMax-M3.1-Flash', 1000, 500, 1.5);
    const summary = await budget.summary();
    expect(summary.month).toBe(monthKey());
    const row = summary.tenants.find((t) => t.tenantId === 't-test');
    expect(row?.usedUsd).toBeCloseTo(1.5);
    expect(row?.ratio).toBeCloseTo(0.015);
  });

  it('预算预警阈值到达时告警但不阻断（此前该阈值只写在配置里、无人读取）', async () => {
    const tenant = await store.getTenant('t-test');
    await store.upsertTenant({ ...tenant!, monthlyBudgetUsd: 10 });
    await store.addUsage({ scope: 'tenant', scopeId: 't-test', month: monthKey(), promptTokens: 0, completionTokens: 0, costUsd: 8, requests: 1 });

    const original = config.budget.alertRatio;
    try {
      // @ts-expect-error 测试内临时改配置：预警阈值必须是运行时可调的死配置之外的东西
      config.budget.alertRatio = 0.5;
      const decision = await budget.check(identity);
      expect(decision.allowed).toBe(true);
      expect(decision.action).toBe('alert');
      expect(decision.reason).toContain('预警阈值');
    } finally {
      // @ts-expect-error 恢复原值
      config.budget.alertRatio = original;
    }
  });

  it('未达预警阈值时保持放行且不产生告警', async () => {
    const tenant = await store.getTenant('t-test');
    await store.upsertTenant({ ...tenant!, monthlyBudgetUsd: 10 });
    await store.addUsage({ scope: 'tenant', scopeId: 't-test', month: monthKey(), promptTokens: 0, completionTokens: 0, costUsd: 1, requests: 1 });
    const decision = await budget.check(identity);
    expect(decision.action).toBe('none');
  });

  it('不传 app_id 时仍有默认 QPS 兜底，不会成为不限速的旁路', async () => {
    const limit = config.llm.defaultQpsLimit;
    expect(limit).toBeGreaterThan(0);
    let last: Awaited<ReturnType<BudgetService['check']>> | undefined;
    for (let i = 0; i <= limit; i += 1) {
      last = await budget.check(identity);
    }
    expect(last?.allowed).toBe(false);
    expect(last?.reason).toContain('QPS');
  });

  it('应用级成本维度预检：本次预估成本超过剩余预算直接拒绝', async () => {
    await store.upsertApplication({
      id: 'app-cost', tenantId: 't-test', name: '成本应用',
      qpsLimit: 0, perRequestTokenLimit: 0, monthlyBudgetUsd: 1, enabled: true,
    });
    await store.addUsage({ scope: 'app', scopeId: 'app-cost', month: monthKey(), promptTokens: 0, completionTokens: 0, costUsd: 0.9, requests: 1 });
    // 预估成本 0.5 > 剩余 0.1
    const decision = await budget.check(identity, 'app-cost', 100, 0.5);
    expect(decision.allowed).toBe(false);
    expect(decision.scope).toBe('app');
    expect(decision.reason).toContain('预估成本');
  });

  it('记账可追加而不重复计请求数：重试与故障转移的消耗要全记', async () => {
    await budget.record(identity, 'app-1', 'MiniMax-M3.1-Flash', 100, 50, 0.01);
    await budget.record(identity, 'app-1', 'MiniMax-M3.1-Flash', 100, 50, 0.01, { requests: 0 });
    const usage = await store.getUsage('tenant', 't-test', monthKey());
    expect(usage.promptTokens).toBe(200);
    expect(usage.completionTokens).toBe(100);
    expect(usage.costUsd).toBeCloseTo(0.02);
    expect(usage.requests).toBe(1);
  });
});
