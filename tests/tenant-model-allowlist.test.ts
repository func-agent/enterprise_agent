/**
 * **租户模型白名单**（门控契约 §3 第 1 条）。
 *
 * ## 这条缺口是什么
 *
 * 矩阵里「工作流节点执行 × 路由意图」那一格的**模型白名单**那半边
 * **没有直接断言** —— 守卫在代码里（`packages/gateway/src/llm/router.ts`
 * 的租户模型白名单判定），但**没测过**。
 *
 * 按门控契约的规矩：「没测到就等于没有契约」——
 * 守卫哪天被改坏、或者被某个重构顺手挪掉，**没有任何一条用例会红**。
 *
 * ## 判据
 *
 * - 模型**不在**租户白名单 → **403 拒绝**（核心判据）；
 * - 模型**在**白名单里 → 放行（正向对照，证明不是「一律拒绝」）；
 * - 白名单**为空** → **不限制**（租户没配白名单 = 没设限，这是既有语义）；
 * - 租户被停用 → 同样拒绝（顺带把「租户本身」这道门也钉住）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteMetadataStore } from '@eap/platform-core';
import type { Identity, Tenant, VirtualModel } from '@eap/platform-core';
import { LlmRouter } from '../packages/gateway/src/llm/router.js';

const identity: Identity = {
  tenantId: 't-allow',
  userId: 'u-1',
  role: 'employee',
  deptId: 'dept-general',
  sensitivity: 'internal',
  scopes: [],
  claims: {},
};

function tenant(over: Partial<Tenant> = {}): Tenant {
  return {
    id: 't-allow',
    name: '白名单租户',
    models: [],
    tools: [],
    knowledgeBases: [],
    monthlyBudgetUsd: 0,
    monthlyTokenBudget: 0,
    enabled: true,
    ...over,
  };
}

function model(name: string): VirtualModel {
  return {
    name,
    description: '白名单测试',
    scenarios: ['测试'],
    enabled: true,
    targets: [{ provider: 'minimax', model: 'upstream-a', account: 'default', role: 'primary' }],
  };
}

/** 造一个只记调用的假 Provider —— 它**不该**被调用（被白名单拒掉时）。 */
function spyProvider(calls: string[]): {
  get: (name: string) => unknown;
  getTei: () => unknown;
  egressOf: (name: string) => 'local' | 'external';
} {
  return {
    egressOf: (name) => name === 'tei' ? 'local' : 'external',
    get: () => ({
      name: 'minimax',
      protocol: 'openai',
      chat: async (input: { model: string }) => {
        calls.push(input.model);
        return { content: 'ok', toolCalls: [], promptTokens: 1, completionTokens: 1 };
      },
    }),
    // —— TEI（内网嵌入服务）——`embed` 路径用它。
    getTei: () => ({
      name: 'tei',
      embed: async (texts: string[]) => {
        calls.push(`tei:${texts.length}`);
        return texts.map(() => [0.1, 0.2, 0.3]);
      },
    }),
  };
}

/** 嵌入型模型（**只有** TEI 目标 —— 与对话目标不能混用）。 */
function embedModel(name: string): VirtualModel {
  return {
    name,
    description: '嵌入白名单测试',
    scenarios: ['测试'],
    enabled: true,
    targets: [{ provider: 'tei', model: 'bge-m3', role: 'primary' }],
  };
}

describe('租户模型白名单（§3 第 1 条）', () => {
  let store: SqliteMetadataStore;

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
  });

  afterEach(async () => {
    await store.close();
  });

  function router(calls: string[]): LlmRouter {
    return new LlmRouter(
      spyProvider(calls) as never,
      { check: async () => ({ allowed: true, action: 'none' }), record: async () => undefined } as never,
      { evaluate: () => ({ allowed: true, matched: [] }) } as never,
      {
        apply: ({ text }: { text: string }) => ({ text, blocked: false, piiHits: [] }),
        maskOutput: (text: string) => ({ text }),
      } as never,
      { record: async () => undefined } as never,
      store,
    );
  }

  it('模型**不在**租户白名单 → **拒绝**（且**一个请求都没发出去**）', async () => {
    await store.upsertTenant(tenant({ models: ['allowed-model'] }));
    await store.upsertVirtualModel(model('other-model'));
    const calls: string[] = [];

    await expect(
      router(calls).chat({ model: 'other-model', messages: [{ role: 'user', content: 'hi' }] }, identity),
    ).rejects.toThrow(/租户模型白名单拒绝/);

    // —— 白名单这道门在**发出请求之前**就拦住了 —— 上游 Provider **一次都没被调用**。
    expect(calls).toEqual([]);
  });

  it('模型**在**租户白名单里 → **放行**（正向对照）', async () => {
    await store.upsertTenant(tenant({ models: ['allowed-model'] }));
    await store.upsertVirtualModel(model('allowed-model'));
    const calls: string[] = [];

    const result = await router(calls).chat(
      { model: 'allowed-model', messages: [{ role: 'user', content: 'hi' }] },
      identity,
    );

    expect(result.content).toBe('ok');
    expect(calls).toEqual(['upstream-a']);
  });

  it('租户**没配**白名单（空数组）→ **不限制**（既有语义：空 = 没设限）', async () => {
    await store.upsertTenant(tenant({ models: [] }));
    await store.upsertVirtualModel(model('any-model'));
    const calls: string[] = [];

    const result = await router(calls).chat(
      { model: 'any-model', messages: [{ role: 'user', content: 'hi' }] },
      identity,
    );

    expect(result.content).toBe('ok');
    expect(calls).toEqual(['upstream-a']);
  });

  it('租户**本身**被停用 → 拒绝（白名单那半边之外，顺带把租户门钉住）', async () => {
    await store.upsertTenant(tenant({ models: ['allowed-model'], enabled: false }));
    await store.upsertVirtualModel(model('allowed-model'));
    const calls: string[] = [];

    await expect(
      router(calls).chat({ model: 'allowed-model', messages: [{ role: 'user', content: 'hi' }] }, identity),
    ).rejects.toThrow(/租户 .* 不存在或已禁用/);

    expect(calls).toEqual([]);
  });

  it('虚拟模型**不存在** → 拒绝（白名单判定的**前一道**门）', async () => {
    await store.upsertTenant(tenant({ models: ['allowed-model'] }));
    const calls: string[] = [];

    await expect(
      router(calls).chat({ model: 'never-created', messages: [{ role: 'user', content: 'hi' }] }, identity),
    ).rejects.toThrow(/虚拟模型 .* 不存在或已禁用/);

    expect(calls).toEqual([]);
  });

  // —— 同一道守卫在**两处**实现（`chat` 与 `embed`）——
  //    「两份各写各的」正是最容易漂移的地方，所以**两处都要钉**。
  it('**嵌入路径**（`embed`）同样受白名单约束：不在名单里 → 拒绝，TEI 一次都没被调用', async () => {
    await store.upsertTenant(tenant({ models: ['allowed-embed'] }));
    await store.upsertVirtualModel(embedModel('other-embed'));
    const calls: string[] = [];

    await expect(router(calls).embed({ model: 'other-embed', input: 'hello' }, identity)).rejects.toThrow(
      /租户模型白名单拒绝/,
    );

    expect(calls).toEqual([]);
  });

  it('**嵌入路径**（`embed`）在名单里 → 放行（正向对照）', async () => {
    await store.upsertTenant(tenant({ models: ['allowed-embed'] }));
    await store.upsertVirtualModel(embedModel('allowed-embed'));
    const calls: string[] = [];

    const result = await router(calls).embed({ model: 'allowed-embed', input: 'hello' }, identity);

    expect(result.dimensions).toBe(3);
    expect(calls).toEqual(['tei:1']);
  });
});
