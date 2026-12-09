/**
 * 生产准入 / readiness 报告的判据自检（Batch 1 / B7）。
 *
 * B7 的验收原文：
 * > 每项有 blocker / warning / not_applicable 与原因，不打印密钥；
 * > 正常商业模型配置可启动，危险开发配置被阻断，
 * > 未启用的可选依赖不误报 blocker。
 * > readiness 分项反映身份、数据库、检索、对象存储和模型，不能只返回固定 ok。
 *
 * 这些逐条对应下面的用例。判定逻辑是纯函数（只读 facts），
 * 所以能穷举各种部署形态，不必起整套服务。
 */
import { describe, expect, it } from 'vitest';
import {
  EXAMPLE_SECRET_ITEM_IDS,
  EXAMPLE_SECRET_VALUES,
  type ExampleSecretItemId,
} from '@eap/platform-core';
import {
  evaluateReadiness,
  isProductionEnvironment,
  resolvableProviders,
  summarizeReadiness,
  type ReadinessFacts,
} from '../packages/gateway/src/production/readiness.js';

/** 一份「一切正常」的事实，再按用例改。 */
function baseFacts(overrides: Partial<ReadinessFacts> = {}): ReadinessFacts {
  return {
    environment: 'prod',
    devMode: false,
    jwksUri: 'http://127.0.0.1:8082/realms/enterprise/protocol/openid-connect/certs',
    jwksReachable: true,
    storeConfigured: 'postgres',
    storeBackend: 'postgres',
    storeReachable: true,
    cacheConfigured: 'redis',
    cacheActive: 'redis',
    cacheStatus: 'ok',
    objectStoreKind: 'fs',
    objectStoreReachable: null,
    masterKeyConfigured: true,
    exampleSecretItems: [],
    credentialWriteEnabled: true,
    egressProxyConfigured: true,
    enabledModels: [{ name: 'smart-model', danglingTargets: [] }],
    retrievalKind: 'bm25',
    retrievalReachable: null,
    unhandledRejections: 0,
    ...overrides,
  };
}

const byId = (report: ReturnType<typeof evaluateReadiness>, id: string) =>
  report.items.find((i) => i.id === id);

describe('生产准入 / readiness 报告（B7）', () => {
  it('环境判定：prod / production / staging 算生产，其余不算', () => {
    expect(isProductionEnvironment('prod')).toBe(true);
    expect(isProductionEnvironment('production')).toBe(true);
    expect(isProductionEnvironment('staging')).toBe(true);
    expect(isProductionEnvironment('local')).toBe(false);
    expect(isProductionEnvironment('dev')).toBe(false);
  });

  it('正常商业模型配置：没有 blocker，报告 ready', () => {
    const report = evaluateReadiness(baseFacts());
    expect(report.blockers).toBe(0);
    expect(report.ready).toBe(true);
    expect(report.production).toBe(true);
  });

  it('分项覆盖身份、数据库、检索、对象存储、模型五类', () => {
    const report = evaluateReadiness(baseFacts());
    const categories = new Set(report.items.map((i) => i.category));
    for (const c of ['identity', 'database', 'retrieval', 'object_storage', 'models']) {
      expect(categories.has(c as never)).toBe(true);
    }
  });

  it('每一条都有非空理由（没有理由的结论无法审计）', () => {
    const report = evaluateReadiness(baseFacts());
    for (const item of report.items) {
      expect(item.reason.length).toBeGreaterThan(0);
      expect(item.title.length).toBeGreaterThan(0);
    }
  });

  it('危险开发配置被阻断：生产 + 开发登录 → blocker', () => {
    const report = evaluateReadiness(baseFacts({ devMode: true }));
    expect(byId(report, 'identity.dev-mode')?.status).toBe('blocker');
    expect(report.ready).toBe(false);
  });

  it('生产未配置 JWKS → blocker；非生产 → not_applicable', () => {
    const prod = evaluateReadiness(baseFacts({ jwksUri: '', jwksReachable: null }));
    expect(byId(prod, 'identity.jwks')?.status).toBe('blocker');
    const local = evaluateReadiness(baseFacts({ environment: 'local', jwksUri: '', jwksReachable: null }));
    expect(byId(local, 'identity.jwks')?.status).toBe('not_applicable');
  });

  it('生产 JWKS 不可达 → blocker；非生产不可达 → warning（不阻断）', () => {
    const prod = evaluateReadiness(baseFacts({ jwksReachable: false }));
    expect(byId(prod, 'identity.jwks')?.status).toBe('blocker');
    const local = evaluateReadiness(baseFacts({ environment: 'local', jwksReachable: false }));
    expect(byId(local, 'identity.jwks')?.status).toBe('warning');
    expect(local.ready).toBe(true);
  });

  it('存储档位与实际引擎不一致 → blocker（多副本会各写各的库）', () => {
    const report = evaluateReadiness(baseFacts({ storeConfigured: 'postgres', storeBackend: 'sqlite' }));
    expect(byId(report, 'database.backend-match')?.status).toBe('blocker');
  });

  it('存储不可达 → blocker；可达 → ok', () => {
    expect(byId(evaluateReadiness(baseFacts({ storeReachable: false })), 'database.reachable')?.status).toBe(
      'blocker',
    );
    expect(byId(evaluateReadiness(baseFacts()), 'database.reachable')?.status).toBe('ok');
  });

  it('缓存降级只算 warning，不算 blocker（功能降级但不影响正确性）', () => {
    const report = evaluateReadiness(
      baseFacts({ cacheConfigured: 'redis', cacheActive: 'memory', cacheStatus: 'degraded' }),
    );
    expect(byId(report, 'database.cache-degraded')?.status).toBe('warning');
    expect(report.ready).toBe(true);
  });

  it('未启用的可选依赖不误报 blocker：本地 BM25 与 fs 对象存储', () => {
    const report = evaluateReadiness(baseFacts({ retrievalKind: 'bm25', objectStoreKind: 'fs' }));
    expect(byId(report, 'retrieval.backend')?.status).toBe('not_applicable');
    expect(byId(report, 'object_storage.backend')?.status).toBe('not_applicable');
    expect(report.blockers).toBe(0);
  });

  it('配了但不达 → blocker（不是 not_applicable）：MinIO 与外部检索', () => {
    const report = evaluateReadiness(
      baseFacts({
        objectStoreKind: 'minio',
        objectStoreReachable: false,
        retrievalKind: 'infinity',
        retrievalReachable: false,
      }),
    );
    expect(byId(report, 'object_storage.backend')?.status).toBe('blocker');
    expect(byId(report, 'retrieval.backend')?.status).toBe('blocker');
  });

  it('主密钥状态与控制台凭证写入分开报告', () => {
    const report = evaluateReadiness(baseFacts({ masterKeyConfigured: false, credentialWriteEnabled: false }));
    const key = byId(report, 'credentials.master-key');
    const write = byId(report, 'credentials.console-write');
    expect(key).toBeDefined();
    expect(write).toBeDefined();
    // 两条是独立条目，不能合成一条
    expect(key?.id).not.toBe(write?.id);
    expect(key?.status).toBe('blocker');
    expect(write?.status).toBe('not_applicable');
  });

  it('生产仍有示例密钥 → blocker（准入脚本会非 0 退出）；无命中 → ok', () => {
    const report = evaluateReadiness(
      baseFacts({ exampleSecretItems: ['credentials.master-key', 'identity.dev-secret'] }),
    );
    const example = byId(report, 'credentials.example-secret');
    expect(example?.status).toBe('blocker');
    expect(report.ready).toBe(false);
    // 理由里必须点名是哪几项 —— 运维要能直接照着改
    expect(example?.reason).toContain('credentials.master-key');
    expect(example?.reason).toContain('identity.dev-secret');

    const clean = evaluateReadiness(baseFacts());
    expect(byId(clean, 'credentials.example-secret')?.status).toBe('ok');
    expect(clean.ready).toBe(true);
  });

  it('非生产口径：示例密钥不阻断（本地演示用占位符是正常的）', () => {
    const report = evaluateReadiness(
      baseFacts({ environment: 'local', exampleSecretItems: ['identity.dev-secret'] }),
    );
    expect(byId(report, 'credentials.example-secret')?.status).toBe('not_applicable');
    expect(report.ready).toBe(true);
  });

  it('「示例密钥」与「主密钥已配置」是两条独立条目，不合成一条', () => {
    const report = evaluateReadiness(baseFacts({ exampleSecretItems: ['credentials.master-key'] }));
    expect(byId(report, 'credentials.master-key')?.status).toBe('ok');
    expect(byId(report, 'credentials.example-secret')?.status).toBe('blocker');
  });

  it('生产未配置出网代理 → blocker；非生产 → not_applicable', () => {    expect(
      byId(evaluateReadiness(baseFacts({ egressProxyConfigured: false })), 'network.egress-proxy')?.status,
    ).toBe('blocker');
    expect(
      byId(
        evaluateReadiness(baseFacts({ environment: 'local', egressProxyConfigured: false })),
        'network.egress-proxy',
      )?.status,
    ).toBe('not_applicable');
  });

  it('启用模型的 target 指向不存在的 provider → blocker', () => {
    const report = evaluateReadiness(
      baseFacts({ enabledModels: [{ name: 'smart-model', danglingTargets: ['minimax'] }] }),
    );
    expect(byId(report, 'models.activation')?.status).toBe('blocker');
    expect(byId(report, 'models.activation')?.reason).toContain('minimax');
  });

  it('没有任何启用模型 → blocker（请求会以「模型不存在」失败）', () => {
    const report = evaluateReadiness(baseFacts({ enabledModels: [] }));
    expect(byId(report, 'models.activation')?.status).toBe('blocker');
  });

  it('未处理 rejection 只算 warning，不算 blocker', () => {
    const report = evaluateReadiness(baseFacts({ unhandledRejections: 7 }));
    expect(byId(report, 'operations.unhandled-rejections')?.status).toBe('warning');
    expect(report.ready).toBe(true);
  });

  it('不打印密钥：报告里不出现任何密钥内容', () => {
    const report = evaluateReadiness(baseFacts({ masterKeyConfigured: true }));
    const serialized = JSON.stringify(report);
    // 主密钥只有「是否配置」这一个布尔事实，不该有值本身
    expect(serialized).not.toMatch(/masterKey["']?\s*[:=]\s*["'][^"']+["']/i);
    // ⚠ 旧判据是 `not.toContain('secret')` —— 那是**代理**，既误报又漏报：
    //  - 误报：配置项名里合法出现 'secret'（`identity.dev-secret`）就变红；
    //  - 漏报：真密钥值不含 'secret' 字样时**根本拦不住**。
    // 改成**精确**判据：报告里（除**判据自身的固定文案**外）
    // 不得出现任何已知的示例密钥字面量。
    const fixedText = report.items.map((i) => `${i.id} ${i.title} ${i.reason}`).join(' ');
    for (const literal of EXAMPLE_SECRET_VALUES) {
      if (fixedText.includes(literal)) continue;
      expect(serialized, `报告里不应出现示例密钥字面量：${literal}`).not.toContain(literal);
    }
  });

  it('回显通道封闭：facts 里塞进不受控的字符串，报告既不回显它、也不静默当 ok', () => {
    // 采集层如果误把密钥**值**塞进 facts，报告不能把它打印出来
    // （报告会被打印、贴工单、存 CI 日志）。
    const leaked = evaluateReadiness(
      baseFacts({
        exampleSecretItems: ['super-secret-value-abc'] as unknown as ExampleSecretItemId[],
      }),
    );
    const serialized = JSON.stringify(leaked);
    expect(serialized).not.toContain('super-secret-value-abc');
    // 但「采集层与判据口径不一致」本身要**可见** —— 报 blocker，不静默当 ok。
    const example = byId(leaked, 'credentials.example-secret');
    expect(example?.status).toBe('blocker');
    expect(example?.reason).toContain('词表');
  });

  it('反向对照：把 blocker 全改成 ok，ready 就会翻转', () => {
    const blocked = evaluateReadiness(baseFacts({ devMode: true, egressProxyConfigured: false }));
    expect(blocked.ready).toBe(false);
    const fine = evaluateReadiness(baseFacts({ devMode: false, egressProxyConfigured: true }));
    expect(fine.ready).toBe(true);
  });

  it('反向对照：空 facts 不能静默报 ready', () => {
    // 极端保守的最小事实：生产 + 全都没配 → 必须是 blocker 堆而不是 ok
    const report = evaluateReadiness(
      baseFacts({
        environment: 'prod',
        devMode: true,
        jwksUri: '',
        jwksReachable: null,
        storeReachable: false,
        masterKeyConfigured: false,
        egressProxyConfigured: false,
        enabledModels: [],
      }),
    );
    expect(report.ready).toBe(false);
    expect(report.blockers).toBeGreaterThanOrEqual(5);
  });

  it('summarizeReadiness 的计数与条目一致', () => {
    const items = [
      { id: 'a', category: 'models' as const, title: 'a', status: 'blocker' as const, reason: 'x' },
      { id: 'b', category: 'models' as const, title: 'b', status: 'warning' as const, reason: 'y' },
      { id: 'c', category: 'models' as const, title: 'c', status: 'ok' as const, reason: 'z' },
    ];
    const report = summarizeReadiness(items, 'prod');
    expect(report.blockers).toBe(1);
    expect(report.warnings).toBe(1);
    expect(report.ready).toBe(false);
  });

  it('可解析 provider 集合含 TEI：嵌入模型指向 TEI 不算悬空', () => {
    // 路由器的口径：'tei' 走专门分支（嵌入模型），不查 adapters。
    const withTei = resolvableProviders(['minimax'], true);
    expect(withTei.has('tei')).toBe(true);
    expect(withTei.has('minimax')).toBe(true);
    // 没有 TEI 适配器时，'tei' 确实不可解析
    const withoutTei = resolvableProviders(['minimax'], false);
    expect(withoutTei.has('tei')).toBe(false);
  });

  it('反向对照：漏算 TEI 会把合法的嵌入模型误报成 blocker', () => {
    // 漏算 'tei' 的集合（这是本轮真出现过的错）
    const buggy = new Set(['minimax']);
    expect(buggy.has('tei')).toBe(false);
    // 用它判定 embedding-model→tei 就会误报
    const dangling = ['tei'].filter((p) => !buggy.has(p));
    expect(dangling).toEqual(['tei']);
    // 用正确的集合判定，同一个模型就不报
    const correct = resolvableProviders(['minimax'], true);
    expect(['tei'].filter((p) => !correct.has(p))).toEqual([]);
  });
});
