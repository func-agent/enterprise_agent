/**
 * 策略引擎测试 —— 租户级 allow/deny 模型与工具（见 4.3 Cedar/CEL 策略）。
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_POLICIES, PolicyEngine, type Policy } from '../packages/gateway/src/policy/engine.js';
import { config, type Identity } from '@eap/platform-core';
import { mutableConfig } from './helpers/mutable-config.js';

/** 可变视图：运行时仍是同一个 config 对象，只放开类型层的 readonly。 */
const cfg = mutableConfig(config);

function identity(over: Partial<Identity> = {}): Identity {
  return {
    tenantId: 't-default',
    userId: 'u-1',
    role: 'employee',
    deptId: 'dept-general',
    sensitivity: 'internal',
    scopes: [],
    claims: {},
    ...over,
  };
}

describe('策略引擎默认策略', () => {
  const engine = new PolicyEngine();

  it('内部普通数据调用 LLM → 放行', () => {
    const d = engine.evaluate({ identity: identity(), service: 'llm', operation: 'chat', model: 'smart-model' });
    expect(d.allowed).toBe(true);
    expect(d.matched).toContain('allow-default-llm');
  });

  it('涉密数据调用 LLM → 拒绝（强制本地闭环）', () => {
    const d = engine.evaluate({
      identity: identity({ sensitivity: 'confidential' }),
      service: 'llm',
      operation: 'chat',
      model: 'smart-model',
    });
    expect(d.allowed).toBe(false);
    expect(d.effect).toBe('deny');
    expect(d.matched).toContain('deny-confidential-egress');
  });

  it('涉密数据调用本地推理（TEI）→ 放行（数据不出域，见 8.1）', () => {
    const d = engine.evaluate({
      identity: identity({ sensitivity: 'confidential' }),
      service: 'llm',
      operation: 'embed',
      model: 'embedding-model',
      egress: 'local',
    });
    expect(d.allowed).toBe(true);
    expect(d.matched).toContain('allow-default-llm');
    expect(d.matched).not.toContain('deny-confidential-egress');
  });

  it('涉密数据显式声明商业出网 → 拒绝', () => {
    const d = engine.evaluate({
      identity: identity({ sensitivity: 'confidential' }),
      service: 'llm',
      operation: 'chat',
      model: 'smart-model',
      egress: 'external',
    });
    expect(d.allowed).toBe(false);
    expect(d.matched).toContain('deny-confidential-egress');
  });

  it('普通数据走商业出网 → 放行', () => {
    const d = engine.evaluate({
      identity: identity({ sensitivity: 'internal' }),
      service: 'llm',
      operation: 'chat',
      model: 'smart-model',
      egress: 'external',
    });
    expect(d.allowed).toBe(true);
    expect(d.matched).toContain('allow-default-llm');
  });

  it('工具调用默认放行', () => {
    const d = engine.evaluate({
      identity: identity(),
      service: 'tool',
      operation: 'call',
      tool: 'knowledge.search',
      server: 'knowledge',
    });
    expect(d.allowed).toBe(true);
  });

  it('非管理员访问 admin 服务 → 默认拒绝', () => {
    const d = engine.evaluate({ identity: identity(), service: 'admin', operation: 'upsert' });
    expect(d.allowed).toBe(false);
    expect(d.effect).toBe('default');
  });

  it('管理员访问 admin 服务 → 放行', () => {
    const d = engine.evaluate({ identity: identity({ role: 'admin' }), service: 'admin', operation: 'upsert' });
    expect(d.allowed).toBe(true);
    expect(d.matched).toContain('allow-default-admin');
  });
});

describe('自定义策略', () => {
  it('显式 deny 优先于 allow', () => {
    const engine = new PolicyEngine();
    engine.replaceAll([
      { id: 'allow-all', effect: 'allow', action: { service: 'llm' }, enabled: true },
      {
        id: 'deny-expensive',
        effect: 'deny',
        action: { service: 'llm' },
        resource: { model: 'reasoning-model' },
        enabled: true,
      },
    ] as Policy[]);

    const allowed = engine.evaluate({
      identity: identity(),
      service: 'llm',
      operation: 'chat',
      model: 'smart-model',
    });
    expect(allowed.allowed).toBe(true);

    const denied = engine.evaluate({
      identity: identity(),
      service: 'llm',
      operation: 'chat',
      model: 'reasoning-model',
    });
    expect(denied.allowed).toBe(false);
    expect(denied.matched).toContain('deny-expensive');
  });

  it('按租户匹配', () => {
    const engine = new PolicyEngine();
    engine.replaceAll([
      {
        id: 'deny-other-tenant',
        effect: 'deny',
        principal: { tenant: 't-other' },
        action: { service: 'llm' },
        enabled: true,
      },
      { id: 'allow-llm', effect: 'allow', action: { service: 'llm' }, enabled: true },
    ] as Policy[]);

    const d = engine.evaluate({
      identity: identity({ tenantId: 't-other' }),
      service: 'llm',
      operation: 'chat',
    });
    expect(d.allowed).toBe(false);
  });

  it('按角色匹配', () => {
    const engine = new PolicyEngine();
    engine.replaceAll([
      {
        id: 'deny-employee',
        effect: 'deny',
        principal: { roles: ['employee'] },
        action: { service: 'tool' },
        enabled: true,
      },
    ] as Policy[]);
    const d = engine.evaluate({ identity: identity(), service: 'tool', operation: 'call' });
    expect(d.allowed).toBe(false);
  });

  it('条件表达式生效', () => {
    const engine = new PolicyEngine();
    engine.replaceAll([
      { id: 'allow-tool', effect: 'allow', action: { service: 'tool' }, enabled: true },
      {
        id: 'deny-write-tools',
        effect: 'deny',
        action: { service: 'tool' },
        condition: "request.tool.startsWith('business.write')",
        enabled: true,
      },
    ] as Policy[]);

    const denied = engine.evaluate({
      identity: identity(),
      service: 'tool',
      operation: 'call',
      tool: 'business.write.submit_expense',
    });
    expect(denied.allowed).toBe(false);

    const allowed = engine.evaluate({
      identity: identity(),
      service: 'tool',
      operation: 'call',
      tool: 'knowledge.search',
    });
    expect(allowed.allowed).toBe(true);
  });

  it('禁用的策略不参与匹配', () => {
    const engine = new PolicyEngine();
    engine.replaceAll([
      { id: 'deny-off', effect: 'deny', action: { service: 'llm' }, enabled: false },
    ] as Policy[]);
    const d = engine.evaluate({ identity: identity(), service: 'llm', operation: 'chat' });
    expect(d.allowed).toBe(false); // enforce 模式无 allow 命中 → 默认拒绝
    expect(d.effect).toBe('default');
  });
});

describe('策略持久化（重启后不丢）', () => {
  let dir: string;
  let file: string;
  let original: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eap-policy-'));
    file = join(dir, 'policies.json');
    original = config.policy.policyFile;
    cfg.policy.policyFile = file;
  });

  afterEach(() => {
    cfg.policy.policyFile = original;
    rmSync(dir, { recursive: true, force: true });
  });

  const readFilePolicies = (): Policy[] =>
    JSON.parse(readFileSync(file, 'utf8')).policies as Policy[];

  it('被改过的内置策略要写进文件，重启后仍然生效', () => {
    const engine = new PolicyEngine();
    const current = engine.list().map((p) => ({ ...p }));
    // 运营把「写类工具必须人工确认」这条内置策略启用 —— 之前这里重启就丢
    current.find((p) => p.id === 'deny-write-tools-without-approval')!.enabled = true;
    engine.replaceAll(current);

    const persisted = readFilePolicies();
    expect(persisted.some((p) => p.id === 'deny-write-tools-without-approval' && p.enabled)).toBe(true);

    const reloaded = new PolicyEngine();
    expect(reloaded.list().find((p) => p.id === 'deny-write-tools-without-approval')?.enabled).toBe(true);
  });

  it('未改动的内置策略不写进文件（升级代码时跟着代码走）', () => {
    const engine = new PolicyEngine();
    engine.replaceAll(engine.list().map((p) => ({ ...p })));
    const persisted = readFilePolicies();
    expect(persisted.some((p) => p.id === 'allow-default-llm')).toBe(false);
    expect(persisted.length).toBe(0);
  });

  it('自定义策略照常持久化并能在重启后加载', () => {
    const engine = new PolicyEngine();
    engine.replaceAll([
      { id: 'deny-custom', effect: 'deny', action: { service: 'llm' }, enabled: true },
    ] as Policy[]);

    const reloaded = new PolicyEngine();
    const d = reloaded.evaluate({ identity: identity(), service: 'llm', operation: 'chat' });
    expect(d.allowed).toBe(false);
    expect(d.matched).toContain('deny-custom');
  });

  it('策略文件里缺失的内置策略按默认补齐', () => {
    writeFileSync(file, JSON.stringify({ policies: [] }), 'utf8');
    const reloaded = new PolicyEngine();
    expect(reloaded.list().some((p) => p.id === 'allow-default-admin')).toBe(true);
  });

  it('写盘失败时保留当前运行时策略，不先切换到未持久化的新策略', () => {
    cfg.policy.policyFile = join(dir, 'missing', 'policies.json');
    const engine = new PolicyEngine();
    const before = engine.list();
    expect(() => engine.replaceAll([])).toThrow('策略持久化失败');
    expect(engine.list()).toEqual(before);
    expect(engine.list()).toHaveLength(DEFAULT_POLICIES.length);
  });

  it('显式删除的内置策略通过删除标记持久化，重启后不会复活', () => {
    const engine = new PolicyEngine();
    engine.replaceAll(engine.list().filter((p) => p.id !== 'deny-confidential-egress'));
    const persisted = JSON.parse(readFileSync(file, 'utf8')) as { deletedBuiltinIds?: string[] };
    expect(persisted.deletedBuiltinIds).toContain('deny-confidential-egress');
    const reloaded = new PolicyEngine();
    expect(reloaded.list().some((p) => p.id === 'deny-confidential-egress')).toBe(false);
  });

  it('显式传入 deletedBuiltinIds 时按它记账，不必再靠差集推导', () => {
    const engine = new PolicyEngine();
    const keep = engine.list().filter((p) => p.id !== 'deny-write-tools-without-approval');
    engine.replaceAll(keep, ['deny-write-tools-without-approval']);
    const persisted = JSON.parse(readFileSync(file, 'utf8')) as { deletedBuiltinIds?: string[] };
    expect(persisted.deletedBuiltinIds).toEqual(['deny-write-tools-without-approval']);
    const reloaded = new PolicyEngine();
    expect(reloaded.list().some((p) => p.id === 'deny-write-tools-without-approval')).toBe(false);
    expect(reloaded.list().some((p) => p.id === 'deny-confidential-egress')).toBe(true);
  });
});
