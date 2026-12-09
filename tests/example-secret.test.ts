/**
 * **示例密钥检测的契约测试**（Batch 1 / B7 遗留项）。
 *
 * ## 要证明什么
 *
 * B7 的生产准入清单里有一条「**示例密钥不得使用**」，
 * 但这条此前**没有判据** ——
 * 主密钥只判「是否配置」，**不判「配的是不是示例值」**：
 * 运维把 `.env.example` 里的占位符原样复制到生产配置里，
 * 平台毫无反应 —— 就绪报告全绿，密钥却是公开的。
 *
 * C3 之后这尤其危险：主密钥是**加密控制台凭证**的那把钥匙，
 * 拿公开值当主密钥 = 凭证密文等于明文。
 *
 * ## 判据自检：**正反成对**
 *
 * 每条判据既断言「**该判示例值时判了**」，
 * 也断言「**不该误判时不误判**」——
 * B7 明令禁止「误报 blocker」，只测正例的判据是危险的。
 *
 * ## 铁律
 *
 * 判据只吐**布尔值**，就绪报告只吐**项名** ——
 * 任何一处漏出密钥内容，这条判据就是在制造新的侧信道。
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EXAMPLE_SECRET_ITEM_IDS,
  EXAMPLE_SECRET_MARKERS,
  EXAMPLE_SECRET_VALUES,
  isExampleSecret,
  urlPassword,
} from '../packages/platform-core/src/example-secrets.js';

describe('示例密钥判定：正例（本仓真实出现过的 + 常见占位符）', () => {
  it('本仓自己的两个默认示例值 → 判为示例值', () => {
    // 这两个是**代码里的默认值**（AUTH_DEV_SECRET / KEYCLOAK_USER_ADMIN_CLIENT_SECRET），
    // 「忘了改」就会变成「生产在用公开值」—— 这正是这条判据要拦的。
    expect(isExampleSecret('dev-only-insecure-secret-change-me')).toBe(true);
    expect(isExampleSecret('eap-gateway-local-secret-2026')).toBe(true);
  });

  it('常见占位符 → 判为示例值', () => {
    for (const value of [
      'change-me',
      'change-me-in-production',
      'changeme',
      'change_me',
      'replace-me',
      'placeholder',
      'your-secret',
      'your-secret-here',
      'example-secret',
      'example',
      'secret',
      'password',
      'admin',
      'default',
      'demo',
      'test',
      'dummy',
      'insecure',
      'minioadmin',
      'qwerty',
      '123456',
    ]) {
      expect(isExampleSecret(value), `应判为示例值：${value}`).toBe(true);
    }
  });

  it('整串包含占位符标记词 → 判为示例值（大小写不敏感）', () => {
    expect(isExampleSecret('my-super-change-me-key')).toBe(true);
    expect(isExampleSecret('prod-CHANGE-ME-2026')).toBe(true);
    expect(isExampleSecret('Please-Placeholder-Key')).toBe(true);
    expect(isExampleSecret('team-your-secret-value')).toBe(true);
  });

  it('整串是同一个字符的重复 → 判为示例值', () => {
    expect(isExampleSecret('xxxxxxxx')).toBe(true);
    expect(isExampleSecret('00000000')).toBe(true);
  });
});

describe('示例密钥判定：反例（不能误报 —— B7 明令禁止误报 blocker）', () => {
  it('随机密钥 → 不判为示例值', () => {
    for (let i = 0; i < 20; i++) {
      const secret = randomBytes(24).toString('base64url');
      expect(isExampleSecret(secret), `不应误判：${secret}`).toBe(false);
    }
  });

  it('看起来像示例、但其实是真实密钥 → 不判为示例值', () => {
    // 含 "example" 但**不是**占位符 —— 标记词是短语，不是单个单词。
    expect(isExampleSecret('example-corp-secret-2026')).toBe(false);
    expect(isExampleSecret('Acme-Example-Credentials-2026')).toBe(false);
  });

  it('空串 / 纯空白 → **不**判为示例值（那是「没配」，是另一条判据的事）', () => {
    expect(isExampleSecret('')).toBe(false);
    expect(isExampleSecret('   ')).toBe(false);
    expect(isExampleSecret('\n\t')).toBe(false);
  });

  it('短但真实的密钥 → 不判为示例值（长度是形态判据的事）', () => {
    expect(isExampleSecret('kR7xQ2mVp9LdZ4sT')).toBe(false);
    expect(isExampleSecret('aB3')).toBe(false);
  });

  it('标记词表与示例值表不重叠成矛盾（同一项在两张表里都出现是允许的）', () => {
    // 两张表都只做「命中即示例」，不要求互斥 ——
    // 这里只验一张硬事实：标记词**不得为空串**（否则任何值都命中）。
    for (const marker of EXAMPLE_SECRET_MARKERS) {
      expect(marker.length).toBeGreaterThan(0);
      expect(marker.trim()).toBe(marker);
    }
    for (const value of EXAMPLE_SECRET_VALUES) {
      expect(value.length).toBeGreaterThan(0);
      expect(value.trim()).toBe(value);
    }
  });
});

describe('连接串里的密码提取', () => {
  it('能取出密码', () => {
    expect(urlPassword('redis://:change-me@127.0.0.1:6379')).toBe('change-me');
    expect(urlPassword('redis://user:s3cr3t@127.0.0.1:6379')).toBe('s3cr3t');
  });

  it('没有密码 / 解析不了 → 空串（交给别的判据管）', () => {
    expect(urlPassword('redis://127.0.0.1:6379')).toBe('');
    expect(urlPassword('')).toBe('');
    expect(urlPassword('not a url')).toBe('');
  });
});

describe('采集层：把「哪些凭证是示例值」报上来', () => {
  const envKeys = [
    'AUTH_DEV_SECRET',
    'KEYCLOAK_SERVICE_CLIENT_SECRET',
    'KEYCLOAK_USER_ADMIN_CLIENT_SECRET',
    'AUTH_SERVICE_TOKENS',
    'REDIS_URL',
    'MINIO_SECRET_KEY',
    'LANGFUSE_SECRET_KEY',
  ];

  afterEach(() => {
    for (const key of envKeys) delete process.env[key];
    vi.resetModules();
  });

  /** 用一组环境变量跑一次采集。 */
  async function collect(env: Record<string, string>, masterKeyIsExample = false) {
    for (const [key, value] of Object.entries(env)) process.env[key] = value;
    vi.resetModules();
    const { collectExampleSecretItems } = await import(
      '../packages/gateway/src/production/collect.js'
    );
    return collectExampleSecretItems({ masterKey: { isExample: masterKeyIsExample } } as never);
  }

  it('每一类凭证都能被认出来', async () => {
    const items = await collect({
      AUTH_DEV_SECRET: 'change-me-in-production',
      KEYCLOAK_SERVICE_CLIENT_SECRET: 'changeme',
      KEYCLOAK_USER_ADMIN_CLIENT_SECRET: 'placeholder',
      AUTH_SERVICE_TOKENS: 'change-me-component:employee:t-default:dept-general:internal',
      REDIS_URL: 'redis://:change-me@127.0.0.1:6379',
      MINIO_SECRET_KEY: 'minioadmin',
      LANGFUSE_SECRET_KEY: 'your-secret',
    });
    expect(items).toContain('identity.dev-secret');
    expect(items).toContain('identity.keycloak-service-secret');
    expect(items).toContain('identity.keycloak-user-admin-secret');
    expect(items).toContain('identity.service-tokens');
    expect(items).toContain('cache.redis-password');
    expect(items).toContain('object-store.minio-secret');
    expect(items).toContain('observability.langfuse-secret');
  });

  it('主密钥的示例值由装配点报上来', async () => {
    expect(await collect({}, true)).toContain('credentials.master-key');
    expect(await collect({}, false)).not.toContain('credentials.master-key');
  });

  it('真实密钥 → 一项都不报', async () => {
    const items = await collect({
      AUTH_DEV_SECRET: randomBytes(24).toString('base64url'),
      KEYCLOAK_SERVICE_CLIENT_SECRET: randomBytes(24).toString('base64url'),
      KEYCLOAK_USER_ADMIN_CLIENT_SECRET: randomBytes(24).toString('base64url'),
      AUTH_SERVICE_TOKENS: `${randomBytes(24).toString('base64url')}:employee:t-default:dept-general:internal`,
      REDIS_URL: 'redis://:kR7xQ2mVp9LdZ4sT@127.0.0.1:6379',
      MINIO_SECRET_KEY: randomBytes(24).toString('base64url'),
      LANGFUSE_SECRET_KEY: randomBytes(24).toString('base64url'),
    });
    expect(items).toEqual([]);
  });

  it('服务间静态凭证：只看**令牌本身**（第一段），后半段的角色 / 部门不算', async () => {
    // `change-me` 在第二段（部门）不算 —— 令牌本身是干净的。
    const items = await collect({
      AUTH_SERVICE_TOKENS: 'kR7xQ2mVp9LdZ4sT:employee:change-me:dept-general:internal',
    });
    expect(items).not.toContain('identity.service-tokens');
  });

  it('采集结果里**只有项名**，不含任何密钥值', async () => {
    const items = await collect({
      AUTH_DEV_SECRET: 'change-me-in-production',
      REDIS_URL: 'redis://:change-me@127.0.0.1:6379',
    });
    const serialized = JSON.stringify(items);
    expect(serialized).not.toContain('change-me-in-production');
    // 只出现词表里的项名
    for (const item of items) {
      expect(EXAMPLE_SECRET_ITEM_IDS).toContain(item);
    }
  });
});

describe('主密钥的「是不是示例值」事实位', () => {
  const envKeys = ['EAP_CREDENTIAL_MASTER_KEY', 'EAP_CREDENTIAL_MASTER_KEY_FILE'];
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const key of envKeys) delete process.env[key];
    vi.resetModules();
  });

  it('示例值主密钥 → isExample = true，但**状态仍是 ok**（不改启动行为）', async () => {
    process.env.EAP_CREDENTIAL_MASTER_KEY = 'change-me-in-production-0123456789abcdef';
    vi.resetModules();
    const { resolveMasterKey } = await import('../packages/gateway/src/llm/master-key.js');
    const state = resolveMasterKey();
    expect(state.isExample).toBe(true);
    // ⚠ 形态合格 → 状态照旧是 ok：
    // 「示例值」是**取值**问题，拦在生产准入门禁，不在启动期。
    expect(state.status).toBe('ok');
  });

  it('真实主密钥 → isExample = false', async () => {
    process.env.EAP_CREDENTIAL_MASTER_KEY = randomBytes(32).toString('base64url');
    vi.resetModules();
    const { resolveMasterKey } = await import('../packages/gateway/src/llm/master-key.js');
    const state = resolveMasterKey();
    expect(state.isExample).toBe(false);
    expect(state.status).toBe('ok');
  });

  it('主密钥**文件**来源也判（两条来源口径一致）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eap-example-secret-'));
    tempDirs.push(dir);
    const file = join(dir, 'master.key');
    writeFileSync(file, 'placeholder-master-key-0123456789abcd', { mode: 0o600 });
    chmodSync(file, 0o600);
    process.env.EAP_CREDENTIAL_MASTER_KEY_FILE = file;
    vi.resetModules();
    const { resolveMasterKey } = await import('../packages/gateway/src/llm/master-key.js');
    expect(resolveMasterKey().isExample).toBe(true);
  });

  it('没配主密钥 → 不判为示例值（那是 missing，不是 example）', async () => {
    vi.resetModules();
    const { resolveMasterKey } = await import('../packages/gateway/src/llm/master-key.js');
    const state = resolveMasterKey();
    expect(state.status).toBe('missing');
    expect(state.isExample).toBeFalsy();
  });

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
});
