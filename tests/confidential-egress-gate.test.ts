/**
 * **「涉密内容不出网」不可被开关绕过**（门控契约 §3 第 8 条）。
 *
 * ## 这条缺口是什么
 *
 * 护栏那层有一道「涉密内容禁止出网」的判定，但它**可以关掉**
 * （`GUARDRAILS_BLOCK_CONFIDENTIAL_EGRESS`）。
 *
 * 以前路由层的兜底**只按 `identity.sensitivity` 判**（「这个人的身份是不是涉密」）——
 * **管不到「文本被判为涉密」这一路**：一个**声明为 internal**、但**文本里含机密标记**
 * 的请求，护栏那层关掉之后就能**发往商业 API**。
 *
 * ⇒ 开关**不是**「能不能保护」的开关，而是「**怎么反应**」的开关：
 * 开着 = 护栏**直接拦截**；关掉 = 护栏不拦，但路由**改走本地目标**。
 * **保护本身不可关。**
 *
 * ## 判据
 *
 * - 开关**开** + 文本含机密标记 + 有外部目标 → **被拒**（现状不变）；
 * - 开关**关** + 文本含机密标记 + **有本地目标** → **只走本地目标**（**不出网**）；
 * - 开关**关** + 文本含机密标记 + **无本地目标** → **被拒**（不静默出网）；
 * - 开关**关** + **普通文本** → 照常走外部目标（**无回归**）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteMetadataStore, config, type Identity, type VirtualModel } from '@eap/platform-core';
import { LlmRouter } from '../packages/gateway/src/llm/router.js';
import { GuardrailService } from '../packages/gateway/src/guardrails/index.js';
import { ProviderError } from '../packages/gateway/src/llm/providers.js';
import { PolicyEngine } from '../packages/gateway/src/policy/engine.js';
import { mutableConfig } from './helpers/mutable-config.js';

/**
 * 改动的是**被测模块用的那一份** config。
 *
 * ⚠ `config` 从**源码路径**导入与从**包入口**（dist）导入是**两个不同的对象**
 * —— 护栏服务用的是**包入口**那一份 ⇒ 必须改这一份，
 * 否则断言不会生效（见 `tests/helpers/mutable-config.ts` 的说明）。
 */
const cfg = mutableConfig(config);

/** 一个**声明为 internal**、但**文本含机密标记**的身份。 */
const identity: Identity = {
  tenantId: 't-1',
  userId: 'u-1',
  role: 'employee',
  deptId: 'dept-general',
  sensitivity: 'internal',
  scopes: [],
  claims: {},
};

/** 含机密标记的文本（`机密` 是护栏的判定标记之一）。 */
const CONFIDENTIAL_TEXT = '这是机密内容，不该出网。';
/** 普通文本。 */
const PLAIN_TEXT = '今天天气不错。';

function model(targets: VirtualModel['targets']): VirtualModel {
  return {
    name: 'vm-egress',
    description: '出网门控测试',
    scenarios: ['测试'],
    enabled: true,
    targets,
  };
}

/** 一个模型：有外部目标 + 有本地目标。 */
const MODEL_WITH_LOCAL = model([
  { provider: 'minimax', model: 'MiniMax-M3.1-Flash', role: 'primary' },
  // —— 本地**对话** provider（`tei` 在本仓是嵌入专用，不能做对话目标）。
  { provider: 'local', model: 'Qwen2.5-7B-Instruct', role: 'fallback' },
]);
/** 一个模型：**只有**外部目标。 */
const MODEL_EXTERNAL_ONLY = model([
  { provider: 'minimax', model: 'MiniMax-M3.1-Flash', role: 'primary' },
]);

describe('涉密内容不出网：开关**关掉**也不能绕过（§3 第 8 条）', () => {
  let store: SqliteMetadataStore;
  let originalSwitch: boolean;

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
    await store.upsertTenant({
      id: 't-1',
      name: '租户',
      models: [],
      tools: [],
      knowledgeBases: [],
      monthlyBudgetUsd: 0,
      monthlyTokenBudget: 0,
      enabled: true,
    });
    originalSwitch = cfg.guardrails.blockConfidentialEgress;
  });

  afterEach(async () => {
    cfg.guardrails.blockConfidentialEgress = originalSwitch;
    await store.close();
  });

  /** 造一个只记「哪个 provider 被调用了」的路由。 */
  async function routerWith(
    vm: VirtualModel,
    calls: string[],
    policy: unknown = { evaluate: () => ({ allowed: true, matched: [] }) },
  ) {
    await store.upsertVirtualModel(vm);
    const adapter = (name: string) => ({
      name,
      protocol: 'openai',
      chat: async (input: { model: string }) => {
        calls.push(`${name}:${input.model}`);
        return { content: 'ok', toolCalls: [], promptTokens: 1, completionTokens: 1 };
      },
    });
    return new LlmRouter(
      {
        get: (name: string) => adapter(name),
        egressOf: (name: string) => name === 'local' ? 'local' : 'external',
        getTei: () => ({
          name: 'tei',
          embed: async () => [[0.1]],
        }),
      } as never,
      { check: async () => ({ allowed: true, action: 'none' }), record: async () => undefined } as never,
      policy as never,
      // —— 用**真的**护栏服务：`classifyText`（文本级密级判定）就住在那里 ——
      //    用假的会把这个测试变成「测我自己的假实现」。
      new GuardrailService() as never,
      { record: async () => undefined } as never,
      store,
    );
  }

  it('开关**开** + 文本含机密标记 + 有外部目标 → **被拒**（现状不变）', async () => {
    cfg.guardrails.blockConfidentialEgress = true;
    const calls: string[] = [];
    const router = await routerWith(MODEL_WITH_LOCAL, calls);

    await expect(
      router.chat({ model: 'vm-egress', messages: [{ role: 'user', content: CONFIDENTIAL_TEXT }] }, identity),
    ).rejects.toThrow(/涉密|机密/);

    // —— 商业 API **一次都没被调用**。
    expect(calls.filter((c) => c.startsWith('minimax'))).toEqual([]);
  });

  it('开关**关** + 文本含机密标记 + **有本地目标** → **只走本地目标**（不出网）', async () => {
    cfg.guardrails.blockConfidentialEgress = false;
    const calls: string[] = [];
    const router = await routerWith(MODEL_WITH_LOCAL, calls);

    const result = await router.chat(
      { model: 'vm-egress', messages: [{ role: 'user', content: CONFIDENTIAL_TEXT }] },
      identity,
    );

    expect(result.content).toBe('ok');
    // —— 商业 API **一次都没被调用** —— 涉密文本**没有出网**。
    expect(calls.filter((c) => c.startsWith('minimax'))).toEqual([]);
    // —— 它走的是**本地**目标。
    expect(calls.filter((c) => c.startsWith('local')).length).toBeGreaterThan(0);
  });

  it('开关**关** + 文本含机密标记 + **无本地目标** → **被拒**（不静默出网）', async () => {
    cfg.guardrails.blockConfidentialEgress = false;
    const calls: string[] = [];
    const router = await routerWith(MODEL_EXTERNAL_ONLY, calls);

    await expect(
      router.chat({ model: 'vm-egress', messages: [{ role: 'user', content: CONFIDENTIAL_TEXT }] }, identity),
    ).rejects.toThrow(/涉密|机密/);

    // —— 商业 API **一次都没被调用**。
    expect(calls.filter((c) => c.startsWith('minimax'))).toEqual([]);
  });

  it('开关**关** + 机密标记在**第二条**消息里 → 同样**不出网**（不是只看第一条）', async () => {
    cfg.guardrails.blockConfidentialEgress = false;
    const calls: string[] = [];
    const router = await routerWith(MODEL_WITH_LOCAL, calls);

    const result = await router.chat(
      {
        model: 'vm-egress',
        messages: [
          { role: 'user', content: PLAIN_TEXT },
          { role: 'user', content: CONFIDENTIAL_TEXT },
        ],
      },
      identity,
    );

    expect(result.content).toBe('ok');
    // —— 商业 API **一次都没被调用** —— 任一条消息含机密内容就不出网。
    expect(calls.filter((c) => c.startsWith('minimax'))).toEqual([]);
  });

  it('开关**关** + **普通文本** → 照常走外部目标（**无回归**）', async () => {
    cfg.guardrails.blockConfidentialEgress = false;
    const calls: string[] = [];
    const router = await routerWith(MODEL_WITH_LOCAL, calls);

    const result = await router.chat(
      { model: 'vm-egress', messages: [{ role: 'user', content: PLAIN_TEXT }] },
      identity,
    );

    expect(result.content).toBe('ok');
    // —— 外部目标**照常**被调用（没有把普通文本也拦成只走本地）。
    expect(calls.filter((c) => c.startsWith('minimax')).length).toBeGreaterThan(0);
  });

  it('开关**开** + **普通文本** + 只有外部目标 → 放行（正向对照）', async () => {
    cfg.guardrails.blockConfidentialEgress = true;
    const calls: string[] = [];
    const router = await routerWith(MODEL_EXTERNAL_ONLY, calls);

    const result = await router.chat(
      { model: 'vm-egress', messages: [{ role: 'user', content: PLAIN_TEXT }] },
      identity,
    );

    expect(result.content).toBe('ok');
    expect(calls.filter((c) => c.startsWith('minimax')).length).toBeGreaterThan(0);
  });

  it('涉密**身份**（不是文本）→ 路由层**本来就**只保留本地目标（兜底一直在）', async () => {
    cfg.guardrails.blockConfidentialEgress = false;
    const calls: string[] = [];
    const router = await routerWith(MODEL_WITH_LOCAL, calls);

    // —— 涉密身份 + **普通文本** + 有本地目标 → 改走本地（**不出网**）。
    const result = await router.chat(
      { model: 'vm-egress', messages: [{ role: 'user', content: PLAIN_TEXT }] },
      { ...identity, sensitivity: 'confidential' },
    );

    expect(result.content).toBe('ok');
    expect(calls.filter((c) => c.startsWith('minimax'))).toEqual([]);
    expect(calls.filter((c) => c.startsWith('local')).length).toBeGreaterThan(0);
  });

  it('涉密**身份** + **无本地目标** → 被拒（连兜底也没有，就不放行）', async () => {
    cfg.guardrails.blockConfidentialEgress = false;
    const calls: string[] = [];
    const router = await routerWith(MODEL_EXTERNAL_ONLY, calls);

    await expect(
      router.chat(
        { model: 'vm-egress', messages: [{ role: 'user', content: PLAIN_TEXT }] },
        { ...identity, sensitivity: 'confidential' },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'confidential_egress_denied' });

    expect(calls.filter((c) => c.startsWith('minimax'))).toEqual([]);
  });

  it('真实策略拒绝（deny-confidential-egress）带稳定错误码 confidential_egress_denied', async () => {
    cfg.guardrails.blockConfidentialEgress = false;
    const calls: string[] = [];
    const router = await routerWith(MODEL_EXTERNAL_ONLY, calls, new PolicyEngine());

    await expect(
      router.chat(
        { model: 'vm-egress', messages: [{ role: 'user', content: PLAIN_TEXT }] },
        { ...identity, sensitivity: 'confidential' },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'confidential_egress_denied' });
    expect(calls).toEqual([]);
  });
});
