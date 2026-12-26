/**
 * **外部 MCP 的可验证身份与出网治理**（Batch 2 / C4）。
 *
 * ## 现状（2026-12-08 实测）
 *
 * 网关把调用者身份以**明文 `__ctx`** 放进工具参数，所有 MCP Server ——
 * **包括外部 MCP** —— 都收得到，且**没有任何防篡改**。
 * 第三方直接连 MCP 端点就能伪造 `tenant_id / role / dept_ids / sensitivity`。
 *
 * 同时工具调用的出域级别被**硬编码成 `'local'`** ——
 * 于是「涉密禁止出网」这类门控对工具调用**永远不会命中**。
 *
 * ## 三个契约
 *
 * 1. **身份**：外部 MCP 只收**签名断言**（HS256，audience 受限、短时效、jti 一次性），
 *    收不到明文 `__ctx`；断言校验通过后服务端**覆盖** `__ctx`。
 * 2. **目标**：外部 MCP 必须 https + 主机在白名单里（装配层与连接层各查一次）。
 * 3. **数据出域**：出域级别按**真实目标**算（外部 MCP = external），不是按工具声明算。
 *
 * ## 判据自检
 *
 * 每条判据都做成**正反成对**：既断言「该放行时放行」，也断言「该拒绝时拒绝」。
 * 防重放存储契约在 SQLite / PostgreSQL **两端同构**。
 */
import { describe, expect, it, afterAll, afterEach, beforeAll, beforeEach } from 'vitest';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { Client as PgClient } from 'pg';
import { decodeProtectedHeader } from 'jose';
import {
  assertExternalMcpTargetAllowed,
  buildAssertionJwks,
  ctxFromAssertionIdentity,
  ExternalMcpTargetError,
  isExternalMcpHostAllowed,
  MCP_ASSERTION_PARAM,
  McpAssertionError,
  PgMetadataStore,
  publicKeyFromPrivateKey,
  config,
  readExternalAssertionKeys,
  resolveExternalMcpServers,
  signMcpAssertion,
  SqliteMetadataStore,
  storeReplayGuard,
  verifyMcpAssertion,
  type McpAssertionIdentity,
  type MetadataStore,
} from '@eap/platform-core';
import { buildMcpCallArguments, McpClientManager } from '../packages/mcp-hub/src/client.js';
import { startMcpHttpServer } from '../packages/mcp-hub/src/server-base.js';
import { PolicyEngine } from '../packages/gateway/src/policy/engine.js';
import { resolveExternalMcpServersFromConfig } from '../packages/gateway/src/mcp/external.js';
import { collectMcpJwks } from '../packages/gateway/src/jwks.js';
import { mutableConfig } from './helpers/mutable-config.js';
import { McpRegistry } from '../packages/gateway/src/mcp/registry.js';

// ── 测试夹具 ────────────────────────────────────────────────

const SECRET = 'external-mcp-shared-secret-0123456789';
const OTHER_SECRET = 'another-mcp-shared-secret-9876543210';
const AUDIENCE = 'partner-a';

const IDENTITY: McpAssertionIdentity = {
  tenantId: 't-1',
  userId: 'u-1',
  role: 'employee',
  deptId: 'dept-east',
  deptIds: ['dept-east', 'dept-north'],
  sensitivity: 'confidential',
  missingAttributes: [],
};

describe('MCP 身份断言：签发与校验', () => {
  it('签发的断言能被验签，且还原出完整身份', async () => {
    const token = await signMcpAssertion(IDENTITY, { audience: AUDIENCE, secret: SECRET });
    const identity = await verifyMcpAssertion(token, { audience: AUDIENCE, secret: SECRET });
    expect(identity).toEqual(IDENTITY);
  });

  it('受限属性随断言往返，缺该 claim 的旧断言 fail-closed', async () => {
    const restricted = { ...IDENTITY, missingAttributes: ['dept_id'] };
    const token = await signMcpAssertion(restricted, { audience: AUDIENCE, secret: SECRET });
    expect(await verifyMcpAssertion(token, { audience: AUDIENCE, secret: SECRET })).toEqual(restricted);

    const { SignJWT } = await import('jose');
    const legacy = await new SignJWT({
      tenant_id: IDENTITY.tenantId,
      role: IDENTITY.role,
      dept_id: IDENTITY.deptId,
      dept_ids: IDENTITY.deptIds,
      sensitivity: IDENTITY.sensitivity,
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(IDENTITY.userId)
      .setIssuer('eap-gateway')
      .setAudience(AUDIENCE)
      .setJti('legacy-without-missing-attributes')
      .setIssuedAt()
      .setExpirationTime('60s')
      .sign(new TextEncoder().encode(SECRET));
    await expect(verifyMcpAssertion(legacy, { audience: AUDIENCE, secret: SECRET }))
      .rejects.toMatchObject({ problem: 'claim_missing' });
  });

  it('每次签发的 jti 都不同（防重放的前提）', async () => {
    const a = await signMcpAssertion(IDENTITY, { audience: AUDIENCE, secret: SECRET });
    const b = await signMcpAssertion(IDENTITY, { audience: AUDIENCE, secret: SECRET });
    const payloadA = JSON.parse(Buffer.from(a.split('.')[1]!, 'base64url').toString('utf8'));
    const payloadB = JSON.parse(Buffer.from(b.split('.')[1]!, 'base64url').toString('utf8'));
    expect(payloadA.jti).toBeTruthy();
    expect(payloadA.jti).not.toBe(payloadB.jti);
  });

  it('audience 不匹配 → wrong_audience', async () => {
    const token = await signMcpAssertion(IDENTITY, { audience: 'partner-b', secret: SECRET });
    await expect(
      verifyMcpAssertion(token, { audience: AUDIENCE, secret: SECRET }),
    ).rejects.toMatchObject({ problem: 'wrong_audience' });
  });

  it('密钥不对 → bad_signature', async () => {
    const token = await signMcpAssertion(IDENTITY, { audience: AUDIENCE, secret: SECRET });
    await expect(
      verifyMcpAssertion(token, { audience: AUDIENCE, secret: OTHER_SECRET }),
    ).rejects.toMatchObject({ problem: 'bad_signature' });
  });

  it('签发方不匹配 → wrong_issuer', async () => {
    const token = await signMcpAssertion(IDENTITY, {
      audience: AUDIENCE,
      secret: SECRET,
      issuer: 'somebody-else',
    });
    await expect(
      verifyMcpAssertion(token, { audience: AUDIENCE, secret: SECRET }),
    ).rejects.toMatchObject({ problem: 'wrong_issuer' });
  });

  it('过期 → expired', async () => {
    const now = 1_800_000_000_000;
    const token = await signMcpAssertion(IDENTITY, {
      audience: AUDIENCE,
      secret: SECRET,
      ttlSeconds: 30,
      now,
    });
    // 还没过期时必须能验过（正例）
    await expect(
      verifyMcpAssertion(token, { audience: AUDIENCE, secret: SECRET, now: now + 1_000 }),
    ).resolves.toMatchObject({ userId: 'u-1' });
    // 过期后必须被拒（反例）
    await expect(
      verifyMcpAssertion(token, { audience: AUDIENCE, secret: SECRET, now: now + 31_000 }),
    ).rejects.toMatchObject({ problem: 'expired' });
  });

  it('篡改 payload → bad_signature（不是「解出来但值变了」）', async () => {
    const token = await signMcpAssertion(IDENTITY, { audience: AUDIENCE, secret: SECRET });
    const parts = token.split('.');
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'));
    // 冒充另一个租户
    payload.tenant_id = 't-evil';
    parts[1] = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const tampered = parts.join('.');
    await expect(
      verifyMcpAssertion(tampered, { audience: AUDIENCE, secret: SECRET }),
    ).rejects.toMatchObject({ problem: 'bad_signature' });
  });

  it('格式不对 / 没有断言 → malformed / missing', async () => {
    await expect(
      verifyMcpAssertion(undefined, { audience: AUDIENCE, secret: SECRET }),
    ).rejects.toMatchObject({ problem: 'missing' });
    await expect(
      verifyMcpAssertion('not-a-jwt', { audience: AUDIENCE, secret: SECRET }),
    ).rejects.toMatchObject({ problem: 'malformed' });
  });

  it('缺 jti 的断言 → claim_missing（不防重放就没法防）', async () => {
    // 手工造一个没有 jti 的 JWT（用同一把密钥签）
    const { SignJWT } = await import('jose');
    const token = await new SignJWT({ tenant_id: 't-1', role: 'employee', dept_id: 'd', sensitivity: 'internal' })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject('u-1')
      .setIssuer('eap-gateway')
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime('60s')
      .sign(new TextEncoder().encode(SECRET));
    await expect(
      verifyMcpAssertion(token, { audience: AUDIENCE, secret: SECRET }),
    ).rejects.toMatchObject({ problem: 'claim_missing' });
  });

  it('缺 exp 或 iat 的断言 → claim_missing，不能获得无限有效期', async () => {
    const { SignJWT } = await import('jose');
    const claims = {
      tenant_id: IDENTITY.tenantId, role: IDENTITY.role, dept_id: IDENTITY.deptId,
      dept_ids: IDENTITY.deptIds, sensitivity: IDENTITY.sensitivity, missing_attributes: [],
    };
    const withoutExpiration = await new SignJWT(claims)
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setSubject(IDENTITY.userId)
      .setIssuer('eap-gateway').setAudience(AUDIENCE).setJti('without-exp').setIssuedAt()
      .sign(new TextEncoder().encode(SECRET));
    const withoutIssuedAt = await new SignJWT(claims)
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setSubject(IDENTITY.userId)
      .setIssuer('eap-gateway').setAudience(AUDIENCE).setJti('without-iat').setExpirationTime('60s')
      .sign(new TextEncoder().encode(SECRET));
    for (const token of [withoutExpiration, withoutIssuedAt]) {
      await expect(verifyMcpAssertion(token, { audience: AUDIENCE, secret: SECRET }))
        .rejects.toMatchObject({ problem: 'claim_missing' });
    }
  });

  it('iat 在未来的断言 → not_yet_valid（尚未生效不接受；两侧口径必须一致）', async () => {
    // ⚠ Python 侧（DB-GPT 适配器）**早就有**这条拒绝，TS 侧当时**没有** ⇒
    //    同一枚断言一边能过、另一边过不了 —— 第三十三批复核发现的分叉。
    //    两侧现在共用 `MCP_ASSERTION_CLOCK_SKEW_SECONDS`（60 秒容差）。
    const { SignJWT } = await import('jose');
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      tenant_id: IDENTITY.tenantId, role: IDENTITY.role, dept_id: IDENTITY.deptId,
      dept_ids: IDENTITY.deptIds, sensitivity: IDENTITY.sensitivity, missing_attributes: [],
    };
    const future = await new SignJWT(claims)
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setSubject(IDENTITY.userId)
      .setIssuer('eap-gateway').setAudience(AUDIENCE).setJti('future-iat')
      .setIssuedAt(now + 3600).setExpirationTime(now + 7200)
      .sign(new TextEncoder().encode(SECRET));
    await expect(verifyMcpAssertion(future, { audience: AUDIENCE, secret: SECRET }))
      .rejects.toMatchObject({ problem: 'not_yet_valid' });

    // —— 容差内（iat 在当前时间之后 30 秒）⇒ 仍然接受（不误杀同机时钟漂移）
    const withinSkew = await new SignJWT(claims)
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setSubject(IDENTITY.userId)
      .setIssuer('eap-gateway').setAudience(AUDIENCE).setJti('within-skew')
      .setIssuedAt(now + 30).setExpirationTime(now + 7200)
      .sign(new TextEncoder().encode(SECRET));
    const ok = await verifyMcpAssertion(withinSkew, { audience: AUDIENCE, secret: SECRET });
    expect(ok.tenantId).toBe(IDENTITY.tenantId);
  });

  it('缺身份 claim 的断言 → claim_missing（不做宽松兜底）', async () => {
    const { SignJWT } = await import('jose');
    const token = await new SignJWT({ role: 'employee' })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject('u-1')
      .setIssuer('eap-gateway')
      .setAudience(AUDIENCE)
      .setJti('jti-1')
      .setIssuedAt()
      .setExpirationTime('60s')
      .sign(new TextEncoder().encode(SECRET));
    await expect(
      verifyMcpAssertion(token, { audience: AUDIENCE, secret: SECRET }),
    ).rejects.toMatchObject({ problem: 'claim_missing' });
  });

  it('断言不泄露明文身份（错误信息里没有 tenant / user）', async () => {
    const token = await signMcpAssertion(IDENTITY, { audience: AUDIENCE, secret: OTHER_SECRET });
    try {
      await verifyMcpAssertion(token, { audience: AUDIENCE, secret: SECRET });
      throw new Error('应当抛错');
    } catch (err) {
      expect(err).toBeInstanceOf(McpAssertionError);
      expect(String((err as Error).message)).not.toContain('t-1');
      expect(String((err as Error).message)).not.toContain('u-1');
    }
  });

  it('身份还原成 __ctx 形态（供已校验的服务端覆盖使用）', () => {
    const ctx = ctxFromAssertionIdentity(IDENTITY);
    expect(ctx).toEqual({
      tenant_id: 't-1',
      user_id: 'u-1',
      role: 'employee',
      dept_id: 'dept-east',
      dept_ids: ['dept-east', 'dept-north'],
      sensitivity: 'confidential',
      missing_attributes: [],
    });
  });
});

describe('外部 MCP 的目标校验', () => {
  it('白名单：精确匹配与点分隔后缀都放行', () => {
    expect(isExternalMcpHostAllowed('mcp.example.com', ['example.com'])).toBe(true);
    expect(isExternalMcpHostAllowed('example.com', ['example.com'])).toBe(true);
  });

  it('白名单：后缀欺骗不放行（evil-example.com 不是 example.com）', () => {
    expect(isExternalMcpHostAllowed('evil-example.com', ['example.com'])).toBe(false);
    expect(isExternalMcpHostAllowed('example.com.evil.net', ['example.com'])).toBe(false);
  });

  it('非 https（且不是环回）→ insecure_scheme', () => {
    try {
      assertExternalMcpTargetAllowed('http://mcp.example.com/mcp', ['example.com']);
      throw new Error('应当抛错');
    } catch (err) {
      expect(err).toBeInstanceOf(ExternalMcpTargetError);
      expect((err as ExternalMcpTargetError).problem).toBe('insecure_scheme');
    }
  });

  it('主机不在白名单 → host_not_allowed', () => {
    try {
      assertExternalMcpTargetAllowed('https://mcp.other.net/mcp', ['example.com']);
      throw new Error('应当抛错');
    } catch (err) {
      expect((err as ExternalMcpTargetError).problem).toBe('host_not_allowed');
    }
  });

  it('环回地址允许 http（本机实测用）', () => {
    expect(() =>
      assertExternalMcpTargetAllowed('http://127.0.0.1:9999/mcp', ['127.0.0.1'], {
        allowLoopbackHttp: true,
      }),
    ).not.toThrow();
  });

  it('白名单为空 → 一律拒绝（fail closed）', () => {
    try {
      assertExternalMcpTargetAllowed('https://mcp.example.com/mcp', []);
      throw new Error('应当抛错');
    } catch (err) {
      expect((err as ExternalMcpTargetError).problem).toBe('host_not_allowed');
    }
  });
});

describe('外部 MCP 的装配', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eap-mcp-keys-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function writeKeysFile(content: string, mode = 0o600): string {
    const path = join(dir, 'keys.json');
    writeFileSync(path, content, { mode });
    chmodSync(path, mode);
    return path;
  }

  it('密钥文件权限 0600 才能读', () => {
    const path = writeKeysFile(JSON.stringify({ [AUDIENCE]: SECRET }), 0o600);
    const result = readExternalAssertionKeys(path);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.keys.get(AUDIENCE)).toEqual([SECRET]);
  });

  it('密钥文件权限过宽 → 不可读', () => {
    const path = writeKeysFile(JSON.stringify({ [AUDIENCE]: SECRET }), 0o644);
    const result = readExternalAssertionKeys(path);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problem).toBe('assertion_keys_unreadable');
  });

  it('密钥文件不是 JSON → 不可读', () => {
    const path = writeKeysFile('not json');
    const result = readExternalAssertionKeys(path);
    expect(result.ok).toBe(false);
  });

  it('密钥形态不合格（过短）→ 不可读', () => {
    const path = writeKeysFile(JSON.stringify({ [AUDIENCE]: 'short' }));
    const result = readExternalAssertionKeys(path);
    expect(result.ok).toBe(false);
  });

  it('主机不在白名单 → host_not_allowed', () => {
    const result = resolveExternalMcpServers({
      specs: ['partner-a=https://mcp.other.net/mcp'],
      internalIds: [],
      keys: new Map([[AUDIENCE, [SECRET]]]),
      allowedHosts: ['example.com'],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problem).toBe('host_not_allowed');
  });

  it('没配断言密钥 → missing_assertion_key', () => {
    const result = resolveExternalMcpServers({
      specs: ['partner-a=https://mcp.example.com/mcp'],
      internalIds: [],
      keys: new Map(),
      allowedHosts: ['example.com'],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problem).toBe('missing_assertion_key');
  });

  it('与内部 MCP 同名 → conflicts_with_internal', () => {
    const result = resolveExternalMcpServers({
      specs: ['knowledge=https://mcp.example.com/mcp'],
      internalIds: ['knowledge'],
      keys: new Map([['knowledge', [SECRET]]]),
      allowedHosts: ['example.com'],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problem).toBe('conflicts_with_internal');
  });

  it('同一个 serverId 配两次 → duplicate_server_id', () => {
    const result = resolveExternalMcpServers({
      specs: ['partner-a=https://mcp.example.com/mcp', 'partner-a=https://mcp2.example.com/mcp'],
      internalIds: [],
      keys: new Map([[AUDIENCE, [SECRET]]]),
      allowedHosts: ['example.com'],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problem).toBe('duplicate_server_id');
  });

  it('装配成功时每个外部 MCP 的 audience 与密钥一一对应', () => {
    const result = resolveExternalMcpServers({
      specs: ['partner-a=https://mcp.example.com/mcp'],
      internalIds: [],
      keys: new Map([[AUDIENCE, [SECRET]]]),
      allowedHosts: ['example.com'],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.servers[0]!.audience).toBe('partner-a');
      expect(result.servers[0]!.secrets).toEqual([SECRET]);
    }
  });
});

// ── 防重放：存储契约（SQLite / PostgreSQL 两端同构）──────────

interface StoreBackend {
  name: string;
  available: boolean;
  prepare?: () => Promise<void>;
  create: () => Promise<MetadataStore>;
  cleanup?: () => Promise<void>;
}

const ROTATION_DB = 'eap_mcp_assertion_test';
const STORE_HOOK_TIMEOUT_MS = 120_000;

function withDatabase(url: string, db: string): string {
  return url.replace(/\/[^/]*$/, `/${db}`);
}

const storeBackends: StoreBackend[] = [
  {
    name: 'SQLite',
    available: true,
    create: async () => {
      const store = new SqliteMetadataStore(':memory:');
      await store.init();
      return store;
    },
  },
  {
    name: 'PostgreSQL',
    available: Boolean(process.env.WORKFLOW_TEST_POSTGRES_URL),
    prepare: async () => {
      const url = process.env.WORKFLOW_TEST_POSTGRES_URL!;
      const admin = new PgClient({ connectionString: withDatabase(url, 'postgres') });
      await admin.connect();
      try {
        await admin.query('DROP DATABASE IF EXISTS ' + ROTATION_DB);
        await admin.query('CREATE DATABASE ' + ROTATION_DB);
      } finally {
        await admin.end();
      }
    },
    create: async () => {
      const url = withDatabase(process.env.WORKFLOW_TEST_POSTGRES_URL!, ROTATION_DB);
      const store = new PgMetadataStore(url);
      await store.init();
      return store;
    },
    cleanup: async () => {
      const url = process.env.WORKFLOW_TEST_POSTGRES_URL!;
      const admin = new PgClient({ connectionString: withDatabase(url, 'postgres') });
      await admin.connect();
      try {
        await admin.query(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1',
          [ROTATION_DB],
        );
        await admin.query('DROP DATABASE IF EXISTS ' + ROTATION_DB);
      } finally {
        await admin.end();
      }
    },
  },
];

describe('MCP 断言防重放：存储契约（两端同构）', () => {
  for (const backend of storeBackends) {
    const suite = backend.available ? describe : describe.skip;
    suite(`${backend.name} jti 存储契约`, () => {
      let store: MetadataStore;

      beforeAll(async () => {
        // 独立库必须先建出来 —— 否则第一次 create() 就会在 connect 阶段炸。
        await backend.prepare?.();
      }, STORE_HOOK_TIMEOUT_MS);

      beforeEach(async () => {
        store = await backend.create();
      }, STORE_HOOK_TIMEOUT_MS);

      afterEach(async () => {
        await store.close();
      }, STORE_HOOK_TIMEOUT_MS);

      afterAll(async () => {
        await backend.cleanup?.();
      }, STORE_HOOK_TIMEOUT_MS);

      it('首次占用 → true；再次占用 → false', async () => {
        const expires = Date.now() + 60_000;
        expect(await store.claimMcpAssertionJti(AUDIENCE, 'jti-1', expires)).toBe(true);
        expect(await store.claimMcpAssertionJti(AUDIENCE, 'jti-1', expires)).toBe(false);
      });

      it('不同 audience 的同一 jti 互不影响', async () => {
        const expires = Date.now() + 60_000;
        expect(await store.claimMcpAssertionJti('partner-a', 'jti-x', expires)).toBe(true);
        expect(await store.claimMcpAssertionJti('partner-b', 'jti-x', expires)).toBe(true);
      });

      it('过期记录被清掉后可以重新占用', async () => {
        const past = Date.now() - 1_000;
        expect(await store.claimMcpAssertionJti(AUDIENCE, 'jti-old', past)).toBe(true);
        // 惰性清理：写入时顺手删过期行
        expect(await store.claimMcpAssertionJti(AUDIENCE, 'jti-new', Date.now() + 60_000)).toBe(true);
        // 旧 jti 已被清理 → 可以再占一次
        expect(await store.claimMcpAssertionJti(AUDIENCE, 'jti-old', past)).toBe(true);
      });

      it('显式清理只删过期行', async () => {
        const now = Date.now();
        await store.claimMcpAssertionJti(AUDIENCE, 'jti-live', now + 60_000);
        await store.claimMcpAssertionJti(AUDIENCE, 'jti-dead', now - 60_000);
        expect(await store.purgeExpiredMcpAssertionJti(now)).toBeGreaterThanOrEqual(1);
        // 活着的那个还在
        expect(await store.claimMcpAssertionJti(AUDIENCE, 'jti-live', now + 60_000)).toBe(false);
      });
    });
  }
});

describe('防重放守卫接入断言校验', () => {
  let store: SqliteMetadataStore;

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
  });

  afterEach(async () => {
    await store.close();
  });

  it('同一条断言用第二次 → replayed', async () => {
    const token = await signMcpAssertion(IDENTITY, { audience: AUDIENCE, secret: SECRET });
    const guard = storeReplayGuard(store);
    await expect(
      verifyMcpAssertion(token, { audience: AUDIENCE, secret: SECRET, replayGuard: guard }),
    ).resolves.toMatchObject({ userId: 'u-1' });
    await expect(
      verifyMcpAssertion(token, { audience: AUDIENCE, secret: SECRET, replayGuard: guard }),
    ).rejects.toMatchObject({ problem: 'replayed' });
  });

  it('不给守卫就不防重放（调用方必须自己知道）', async () => {
    const token = await signMcpAssertion(IDENTITY, { audience: AUDIENCE, secret: SECRET });
    await expect(
      verifyMcpAssertion(token, { audience: AUDIENCE, secret: SECRET }),
    ).resolves.toMatchObject({ userId: 'u-1' });
    await expect(
      verifyMcpAssertion(token, { audience: AUDIENCE, secret: SECRET }),
    ).resolves.toMatchObject({ userId: 'u-1' });
  });
});

// ── 端到端：外部 MCP 真的收不到明文 __ctx ───────────────────

describe('客户端实际发出的参数（信任分级的直接判据）', () => {
  const EXTERNAL_CFG = {
    id: AUDIENCE,
    url: 'https://mcp.example.com/mcp',
    trust: 'external' as const,
    audience: AUDIENCE,
    assertionSecrets: [SECRET],
    allowedHosts: ['example.com'],
  };
  const INTERNAL_CFG = { id: 'knowledge', url: 'http://127.0.0.1:8091/mcp' };
  const PLAIN_CTX = {
    tenant_id: 't-1',
    user_id: 'u-1',
    role: 'employee',
    dept_id: 'dept-east',
    dept_ids: ['dept-east'],
    sensitivity: 'confidential',
  };

  it('外部 MCP：明文 __ctx 被删掉，改发签名断言', async () => {
    // ⚠ 这条是「客户端有没有发明文身份」的**唯一**判别式。
    // 只测端到端的话，服务端会覆盖 `__ctx` ——
    // 于是「客户端发了明文」这件事根本测不出来（判据恒绿）。
    const out = await buildMcpCallArguments(EXTERNAL_CFG, { query: 'hi', __ctx: PLAIN_CTX }, IDENTITY);
    expect(out.__ctx).toBeUndefined();
    expect(typeof out[MCP_ASSERTION_PARAM]).toBe('string');
    expect(out.query).toBe('hi');
  });

  it('外部 MCP：没有身份 → 拒绝发送（不回落到明文 __ctx）', async () => {
    await expect(
      buildMcpCallArguments(EXTERNAL_CFG, { query: 'hi' }, undefined),
    ).rejects.toThrow(/缺少调用者身份/);
  });

  it('外部 MCP：没有断言密钥 → 拒绝发送（fail closed）', async () => {
    await expect(
      buildMcpCallArguments({ ...EXTERNAL_CFG, assertionSecrets: undefined }, { query: 'hi' }, IDENTITY),
    ).rejects.toThrow(/没有配断言密钥/);
  });

  it('内部 MCP：原样发明文 __ctx（不回归）', async () => {
    const out = await buildMcpCallArguments(INTERNAL_CFG, { query: 'hi', __ctx: PLAIN_CTX }, IDENTITY);
    expect(out.__ctx).toEqual(PLAIN_CTX);
    expect(out[MCP_ASSERTION_PARAM]).toBeUndefined();
  });

  it('外部 MCP：两次调用的断言不同（jti 一次性）', async () => {
    const a = await buildMcpCallArguments(EXTERNAL_CFG, { query: 'hi' }, IDENTITY);
    const b = await buildMcpCallArguments(EXTERNAL_CFG, { query: 'hi' }, IDENTITY);
    expect(a[MCP_ASSERTION_PARAM]).not.toBe(b[MCP_ASSERTION_PARAM]);
  });
});

describe('外部 MCP 端到端', () => {
  let store: SqliteMetadataStore;
  let close: (() => Promise<void>) | undefined;
  let url: string;
  let received: Record<string, unknown>[];

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
    received = [];
  });

  afterEach(async () => {
    await close?.();
    await store.close();
  });

  /** 起一个**外部信任域**的 MCP Server：校验断言、覆盖 `__ctx`。 */
  async function startExternalServer(opts: { audience?: string; secret?: string } = {}) {
    const handle = await startMcpHttpServer({
      name: 'external-test',
      version: '1.0.0',
      port: 0,
      host: '127.0.0.1',
      tools: [
        {
          name: 'echo',
          description: '回显收到的参数',
          handler: (args: Record<string, unknown>) => {
            received.push(args);
            return { content: [{ type: 'text', text: JSON.stringify(args) }] };
          },
        },
      ],
      assertion: {
        secret: opts.secret ?? SECRET,
        audience: opts.audience ?? AUDIENCE,
        replayGuard: storeReplayGuard(store),
      },
    });
    close = async () => {
      await new Promise<void>((r) => handle.close(() => r()));
    };
    const port = (handle.address() as AddressInfo).port;
    url = `http://127.0.0.1:${port}/mcp`;
    return url;
  }

  function managerFor(serverUrl: string, opts: { secret?: string; audience?: string } = {}) {
    return new McpClientManager([
      {
        id: AUDIENCE,
        url: serverUrl,
        trust: 'external',
        audience: opts.audience ?? AUDIENCE,
        assertionSecrets: opts.secret ? [opts.secret] : [SECRET],
        allowedHosts: ['127.0.0.1'],
      },
    ]);
  }

  it('外部 MCP 收不到明文 __ctx（只拿到已校验后的身份）', async () => {
    const serverUrl = await startExternalServer();
    const manager = managerFor(serverUrl);
    await manager.callTool(
      AUDIENCE,
      'echo',
      {
        query: 'hello',
        __ctx: {
          tenant_id: 't-1',
          user_id: 'u-1',
          role: 'employee',
          dept_id: 'dept-east',
          dept_ids: ['dept-east'],
          sensitivity: 'confidential',
        },
      },
      IDENTITY,
    );
    expect(received).toHaveLength(1);
    const args = received[0]!;
    // 明文 __ctx 已被断言替代 → 服务端覆盖成**已校验**的身份
    expect(args.__ctx).toEqual({
      tenant_id: 't-1',
      user_id: 'u-1',
      role: 'employee',
      dept_id: 'dept-east',
      dept_ids: ['dept-east', 'dept-north'],
      sensitivity: 'confidential',
      missing_attributes: [],
    });
    // 断言本身用完即弃，不留在工具参数里
    expect(args[MCP_ASSERTION_PARAM]).toBeUndefined();
  });

  it('客户端伪造的 __ctx 被服务端覆盖（篡改无效）', async () => {
    const serverUrl = await startExternalServer();
    const manager = managerFor(serverUrl);
    await manager.callTool(
      AUDIENCE,
      'echo',
      {
        query: 'hello',
        __ctx: {
          tenant_id: 't-evil',
          user_id: 'u-evil',
          role: 'platform-admin',
          dept_id: 'dept-all',
          sensitivity: 'public',
        },
      },
      IDENTITY,
    );
    const ctx = received[0]!.__ctx as Record<string, unknown>;
    expect(ctx.tenant_id).toBe('t-1');
    expect(ctx.user_id).toBe('u-1');
    expect(ctx.role).toBe('employee');
  });

  it('没有断言 → 服务端拒绝（401）', async () => {
    const serverUrl = await startExternalServer();
    // 直接用裸 SDK 客户端发一个没有断言的请求
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StreamableHTTPClientTransport } = await import(
      '@modelcontextprotocol/sdk/client/streamableHttp.js'
    );
    const client = new Client({ name: 'raw', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(serverUrl)));
    try {
      await client.callTool({ name: 'echo', arguments: { query: 'hi' } });
      throw new Error('应当被拒绝');
    } catch (err) {
      expect(String(err)).toMatch(/401|mcp_assertion_rejected|Unauthorized/i);
    } finally {
      await client.close();
    }
  });

  it('错误 audience 的断言 → 被拒', async () => {
    const serverUrl = await startExternalServer();
    const manager = managerFor(serverUrl, { audience: 'partner-b' });
    // 客户端用 partner-b 的 audience 签，但服务端只认 partner-a
    const managerB = new McpClientManager([
      {
        id: AUDIENCE,
        url: serverUrl,
        trust: 'external',
        audience: 'partner-b',
        assertionSecrets: [SECRET],
        allowedHosts: ['127.0.0.1'],
      },
    ]);
    await expect(
      managerB.callTool(AUDIENCE, 'echo', { query: 'hi' }, IDENTITY),
    ).rejects.toBeTruthy();
    void manager;
  });

  it('重放同一条断言 → 被拒（jti 一次性）', async () => {
    const serverUrl = await startExternalServer();
    const token = await signMcpAssertion(IDENTITY, { audience: AUDIENCE, secret: SECRET });
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StreamableHTTPClientTransport } = await import(
      '@modelcontextprotocol/sdk/client/streamableHttp.js'
    );
    const client = new Client({ name: 'raw', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(serverUrl)));
    try {
      await client.callTool({
        name: 'echo',
        arguments: { query: 'hi', [MCP_ASSERTION_PARAM]: token },
      });
      // 第二次用同一条断言 → 重放 → 必须被拒
      await client.callTool({
        name: 'echo',
        arguments: { query: 'hi again', [MCP_ASSERTION_PARAM]: token },
      });
      throw new Error('应当被拒绝');
    } catch (err) {
      expect(String(err)).toMatch(/401|mcp_assertion_rejected|replay/i);
    } finally {
      await client.close();
    }
  });

  it('跨租户：篡改断言里的 tenant_id → 验签失败被拒', async () => {
    const serverUrl = await startExternalServer();
    const token = await signMcpAssertion(IDENTITY, { audience: AUDIENCE, secret: SECRET });
    const parts = token.split('.');
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'));
    payload.tenant_id = 't-evil';
    parts[1] = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const tampered = parts.join('.');
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StreamableHTTPClientTransport } = await import(
      '@modelcontextprotocol/sdk/client/streamableHttp.js'
    );
    const client = new Client({ name: 'raw', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(serverUrl)));
    try {
      await client.callTool({
        name: 'echo',
        arguments: { query: 'hi', [MCP_ASSERTION_PARAM]: tampered },
      });
      throw new Error('应当被拒绝');
    } catch (err) {
      expect(String(err)).toMatch(/401|mcp_assertion_rejected/i);
    } finally {
      await client.close();
    }
  });

  it('内部 MCP 不受影响：仍然走明文 __ctx', async () => {
    const handle = await startMcpHttpServer({
      name: 'internal-test',
      version: '1.0.0',
      port: 0,
      host: '127.0.0.1',
      tools: [
        {
          name: 'echo',
          description: '回显收到的参数',
          handler: (args: Record<string, unknown>) => {
            received.push(args);
            return { content: [{ type: 'text', text: JSON.stringify(args) }] };
          },
        },
      ],
      // **不配 assertion** → 内部信任域，行为与 C4 之前一致
    });
    close = async () => {
      await new Promise<void>((r) => handle.close(() => r()));
    };
    const port = (handle.address() as AddressInfo).port;
    const manager = new McpClientManager([
      { id: 'internal', url: `http://127.0.0.1:${port}/mcp` },
    ]);
    await manager.callTool('internal', 'echo', {
      query: 'hello',
      __ctx: { tenant_id: 't-1', user_id: 'u-1', role: 'employee', dept_id: 'dept-east', sensitivity: 'internal' },
    });
    expect(received).toHaveLength(1);
    expect((received[0]!.__ctx as Record<string, unknown>).tenant_id).toBe('t-1');
  });
});

// ── 出域门控：egress 按真实目标算 ────────────────────────────

describe('工具调用的出域门控', () => {
  it('egress 按真实目标算：外部 MCP = external，内部 MCP = local', () => {
    // ⚠ 这条**必须直接打到 registry 的实算**上 ——
    // 只测策略引擎的话，「egress 被硬编码成 local」这个缺陷根本测不出来
    // （策略引擎照样会拒绝，因为是测试自己传的 egress='external'）。
    const registry = new McpRegistry(
      {
        listServers: () => [
          { id: 'knowledge', url: 'http://127.0.0.1:8091/mcp' },
          {
            id: 'partner-a',
            url: 'https://mcp.example.com/mcp',
            trust: 'external' as const,
          },
        ],
        listToolsCached: async () => [],
        callTool: async () => ({ content: '', isError: false }),
      } as never,
      {} as never,
      new PolicyEngine(),
      {} as never,
      {} as never,
      {} as never,
    );
    expect(registry.egressOf('partner-a')).toBe('external');
    expect(registry.egressOf('knowledge')).toBe('local');
    // 未注册的 server → 保守按 local（不是 external）——
    // 未知目标不该被当成「出网」，但也不该被当成「一定在域内」时静默放行涉密数据。
    expect(registry.egressOf('unknown')).toBe('local');
  });

  it('涉密 + 外部 MCP → 策略拒绝', () => {
    const policy = new PolicyEngine();
    const decision = policy.evaluate({
      identity: {
        tenantId: 't-1',
        userId: 'u-1',
        role: 'employee',
        deptId: 'dept-east',
        sensitivity: 'confidential',
        scopes: [],
      } as never,
      service: 'tool',
      operation: 'call',
      tool: 'partner.search',
      server: 'partner-a',
      egress: 'external',
    });
    expect(decision.allowed).toBe(false);
    expect(decision.matched).toContain('deny-confidential-tool-egress');
  });

  it('涉密 + 内部 MCP（egress=local）→ 不拒绝', () => {
    const policy = new PolicyEngine();
    const decision = policy.evaluate({
      identity: {
        tenantId: 't-1',
        userId: 'u-1',
        role: 'employee',
        deptId: 'dept-east',
        sensitivity: 'confidential',
        scopes: [],
      } as never,
      service: 'tool',
      operation: 'call',
      tool: 'knowledge.search',
      server: 'knowledge',
      egress: 'local',
    });
    expect(decision.allowed).toBe(true);
  });

  it('非涉密 + 外部 MCP → 放行', () => {
    const policy = new PolicyEngine();
    const decision = policy.evaluate({
      identity: {
        tenantId: 't-1',
        userId: 'u-1',
        role: 'employee',
        deptId: 'dept-east',
        sensitivity: 'internal',
        scopes: [],
      } as never,
      service: 'tool',
      operation: 'call',
      tool: 'partner.search',
      server: 'partner-a',
      egress: 'external',
    });
    expect(decision.allowed).toBe(true);
  });
});

// ── C4#3：可选非对称 ES256 ──────────────────────────────────

function makeEcKeys(curve: 'P-256' | 'secp384r1') {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: curve });
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}
const ES_KEYS = makeEcKeys('P-256');
const ES_OTHER = makeEcKeys('P-256');
const ES_P384 = makeEcKeys('secp384r1');

describe('C4#3 MCP 断言可选 ES256（非对称签名）', () => {
  it('ES256 签发 → 用公钥验签还原完整身份，支持 kid 与多公钥轮换', async () => {
    const token = await signMcpAssertion(IDENTITY, {
      audience: AUDIENCE,
      privateKey: ES_KEYS.privateKeyPem,
      kid: 'p256-2026-12',
    });
    const header = decodeProtectedHeader(token);
    expect(header).toMatchObject({ alg: 'ES256', typ: 'JWT', kid: 'p256-2026-12' });
    expect(await verifyMcpAssertion(token, { audience: AUDIENCE, publicKey: ES_KEYS.publicKeyPem })).toEqual(IDENTITY);
    // 轮换窗口：多公钥里任一把验过即可
    expect(await verifyMcpAssertion(token, {
      audience: AUDIENCE,
      publicKeys: [ES_OTHER.publicKeyPem, ES_KEYS.publicKeyPem],
    })).toEqual(IDENTITY);
    // 派生公钥与配置的 SPKI PEM 等价
    expect(publicKeyFromPrivateKey(ES_KEYS.privateKeyPem).trim()).toBe(ES_KEYS.publicKeyPem.trim());
  });

  it('ES256 反例：错误公钥 / 错误受众 / 过期 / 篡改 / 重放都被拒', async () => {
    const token = await signMcpAssertion(IDENTITY, { audience: AUDIENCE, privateKey: ES_KEYS.privateKeyPem });
    await expect(verifyMcpAssertion(token, { audience: AUDIENCE, publicKey: ES_OTHER.publicKeyPem }))
      .rejects.toMatchObject({ problem: 'bad_signature' });
    await expect(verifyMcpAssertion(token, { audience: 'partner-b', publicKey: ES_KEYS.publicKeyPem }))
      .rejects.toMatchObject({ problem: 'wrong_audience' });
    const expired = await signMcpAssertion(IDENTITY, {
      audience: AUDIENCE, privateKey: ES_KEYS.privateKeyPem, ttlSeconds: 10, now: Date.now() - 60_000,
    });
    await expect(verifyMcpAssertion(expired, { audience: AUDIENCE, publicKey: ES_KEYS.publicKeyPem }))
      .rejects.toMatchObject({ problem: 'expired' });
    const parts = token.split('.');
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'));
    payload.tenant_id = 't-evil';
    parts[1] = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    await expect(verifyMcpAssertion(parts.join('.'), { audience: AUDIENCE, publicKey: ES_KEYS.publicKeyPem }))
      .rejects.toMatchObject({ problem: 'bad_signature' });

    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    try {
      const guard = storeReplayGuard(store);
      await expect(verifyMcpAssertion(token, {
        audience: AUDIENCE, publicKey: ES_KEYS.publicKeyPem, replayGuard: guard,
      })).resolves.toMatchObject({ userId: 'u-1' });
      await expect(verifyMcpAssertion(token, {
        audience: AUDIENCE, publicKey: ES_KEYS.publicKeyPem, replayGuard: guard,
      })).rejects.toMatchObject({ problem: 'replayed' });
    } finally {
      await store.close();
    }
  });

  it('算法隔离：HS256 只接受共享密钥、ES256 只接受公钥，其它 alg 直接 unsupported_algorithm', async () => {
    const esToken = await signMcpAssertion(IDENTITY, { audience: AUDIENCE, privateKey: ES_KEYS.privateKeyPem });
    const hsToken = await signMcpAssertion(IDENTITY, { audience: AUDIENCE, secret: SECRET });
    // ES256 断言用 HS 共享密钥验 → 拒（不会把公钥/共享密钥当同一材料混用）
    await expect(verifyMcpAssertion(esToken, { audience: AUDIENCE, secret: SECRET }))
      .rejects.toMatchObject({ problem: 'bad_signature' });
    // HS256 断言用 ES 公钥验 → 拒
    await expect(verifyMcpAssertion(hsToken, { audience: AUDIENCE, publicKey: ES_KEYS.publicKeyPem }))
      .rejects.toMatchObject({ problem: 'bad_signature' });
    // 配齐两套密钥时，按 header alg 各走各的分支
    expect(await verifyMcpAssertion(esToken, {
      audience: AUDIENCE, secret: SECRET, publicKey: ES_KEYS.publicKeyPem,
    })).toEqual(IDENTITY);
    expect(await verifyMcpAssertion(hsToken, {
      audience: AUDIENCE, secret: SECRET, publicKey: ES_KEYS.publicKeyPem,
    })).toEqual(IDENTITY);
    // alg=none / RS256 → unsupported_algorithm
    const noneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const noneToken = `${noneHeader}.${hsToken.split('.')[1]}.`;
    await expect(verifyMcpAssertion(noneToken, {
      audience: AUDIENCE, secret: SECRET, publicKey: ES_KEYS.publicKeyPem,
    })).rejects.toMatchObject({ problem: 'unsupported_algorithm' });
    const rsHeader = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    await expect(verifyMcpAssertion(`${rsHeader}.${hsToken.split('.')[1]}.sig`, {
      audience: AUDIENCE, secret: SECRET, publicKey: ES_KEYS.publicKeyPem,
    })).rejects.toMatchObject({ problem: 'unsupported_algorithm' });
    // 签发参数：secret 与 privateKey 二选一
    await expect(signMcpAssertion(IDENTITY, {
      audience: AUDIENCE, secret: SECRET, privateKey: ES_KEYS.privateKeyPem,
    })).rejects.toThrow(/二选一/);
    await expect(signMcpAssertion(IDENTITY, { audience: AUDIENCE }))
      .rejects.toThrow(/缺少共享密钥或 ES256 私钥/);
  });

  it('密钥文件支持 ES256 对象条目；非法 alg / 缺私钥 / 坏 PEM / P-384 / 坏 kid 明确失败', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eap-assertion-es256-'));
    const write = (content: unknown): string => {
      const path = join(dir, `keys-${Math.random().toString(36).slice(2)}.json`);
      writeFileSync(path, JSON.stringify(content), 'utf8');
      chmodSync(path, 0o600);
      return path;
    };
    try {
      const path = write({
        'partner-es': { alg: 'ES256', privateKey: ES_KEYS.privateKeyPem, kid: 'p256-2026-12' },
        'partner-hs': SECRET,
      });
      const result = readExternalAssertionKeys(path);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('应当成功');
      expect(result.keys.get('partner-hs')).toEqual([SECRET]);
      expect(result.keys.get('partner-es')).toBeUndefined();
      expect(result.entries.get('partner-es')).toMatchObject({
        algorithm: 'ES256', secrets: [], privateKey: ES_KEYS.privateKeyPem, kid: 'p256-2026-12',
      });
      expect(result.entries.get('partner-hs')).toMatchObject({ algorithm: 'HS256', secrets: [SECRET] });

      const resolved = resolveExternalMcpServers({
        specs: [
          'partner-es=https://mcp.example.com/mcp',
          'partner-hs=https://mcp2.example.com/mcp',
        ],
        internalIds: [],
        keys: result.keys,
        entries: result.entries,
        allowedHosts: ['example.com', 'mcp2.example.com'],
      });
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) throw new Error('应当成功');
      expect(resolved.servers[0]).toMatchObject({
        id: 'partner-es', algorithm: 'ES256', secrets: [], privateKey: ES_KEYS.privateKeyPem, kid: 'p256-2026-12',
      });
      expect(resolved.servers[1]).toMatchObject({ id: 'partner-hs', algorithm: 'HS256', secrets: [SECRET] });

      const badContents: unknown[] = [
        { a: { alg: 'RS256', privateKey: ES_KEYS.privateKeyPem } },
        { a: { alg: 'ES256' } },
        { a: { alg: 'ES256', privateKey: 'not-a-pem' } },
        { a: { alg: 'ES256', privateKey: ES_P384.privateKeyPem } },
        { a: { alg: 'ES256', privateKey: ES_KEYS.privateKeyPem, kid: 'bad kid' } },
      ];
      for (const content of badContents) {
        const bad = readExternalAssertionKeys(write(content));
        expect(bad.ok, JSON.stringify(content)).toBe(false);
        if (!bad.ok) expect(bad.problem).toBe('assertion_keys_unreadable');
      }
      // entries 里 ES256 缺私钥 → 装配阶段 fail closed
      const missingPrivate = resolveExternalMcpServers({
        specs: ['partner-es=https://mcp.example.com/mcp'],
        internalIds: [],
        keys: new Map(),
        entries: new Map([['partner-es', { algorithm: 'ES256' as const, secrets: [] }]]),
        allowedHosts: ['example.com'],
      });
      expect(missingPrivate).toMatchObject({ ok: false, problem: 'missing_assertion_key' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('客户端 buildMcpCallArguments：ES256 配置签出 ES256 断言且不发明文 __ctx；缺私钥 fail closed', async () => {
    const cfg = {
      id: AUDIENCE,
      url: 'https://mcp.example.com/mcp',
      trust: 'external' as const,
      audience: AUDIENCE,
      assertionAlgorithm: 'ES256' as const,
      assertionPrivateKey: ES_KEYS.privateKeyPem,
      assertionKid: 'client-k1',
      allowedHosts: ['example.com'],
    };
    const out = await buildMcpCallArguments(cfg, { query: 'hi', __ctx: { tenant_id: 't-1' } }, IDENTITY);
    expect(out.__ctx).toBeUndefined();
    const token = out[MCP_ASSERTION_PARAM] as string;
    expect(decodeProtectedHeader(token)).toMatchObject({ alg: 'ES256', kid: 'client-k1' });
    await expect(verifyMcpAssertion(token, {
      audience: AUDIENCE, publicKey: ES_KEYS.publicKeyPem,
    })).resolves.toEqual(IDENTITY);
    await expect(buildMcpCallArguments(
      { ...cfg, assertionPrivateKey: undefined },
      { query: 'hi' },
      IDENTITY,
    )).rejects.toThrow(/没有配断言密钥/);
  });

  it('网关装配：外部 MCP 的 ES256 密钥条目被映射为 assertionAlgorithm/assertionPrivateKey/assertionKid', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eap-assertion-gateway-es256-'));
    const keysPath = join(dir, 'keys.json');
    writeFileSync(keysPath, JSON.stringify({
      'partner-es': { alg: 'ES256', privateKey: ES_KEYS.privateKeyPem, kid: 'gw-k1' },
    }), 'utf8');
    chmodSync(keysPath, 0o600);
    const cfg = mutableConfig(config);
    const previous = {
      servers: config.mcp.externalServers,
      hosts: config.mcp.externalAllowedHosts,
      keysFile: config.mcp.externalAssertionKeysFile,
    };
    try {
      cfg.mcp.externalServers = ['partner-es=https://mcp.example.com/mcp'];
      cfg.mcp.externalAllowedHosts = ['example.com'];
      cfg.mcp.externalAssertionKeysFile = keysPath;
      const resolved = resolveExternalMcpServersFromConfig([]);
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) throw new Error('应当成功');
      expect(resolved.servers[0]).toMatchObject({
        id: 'partner-es',
        trust: 'external',
        assertionAlgorithm: 'ES256',
        assertionSecrets: [],
        assertionPrivateKey: ES_KEYS.privateKeyPem,
        assertionKid: 'gw-k1',
        allowedHosts: ['example.com'],
      });
    } finally {
      cfg.mcp.externalServers = previous.servers;
      cfg.mcp.externalAllowedHosts = previous.hosts;
      cfg.mcp.externalAssertionKeysFile = previous.keysFile;
      rmSync(dir, { recursive: true, force: true });
    }
  });


  it('JWKS：buildAssertionJwks 只导出 ES256 公钥（跳过 HS256），verifyMcpAssertion 支持按 kid/alg 从 JWKS 验签', async () => {
    const jwks = await buildAssertionJwks([
      { id: 'partner-es-old', entry: { algorithm: 'ES256', secrets: [], privateKey: ES_KEYS.privateKeyPem, kid: 'old-k1' } },
      { id: 'partner-es-new', entry: { algorithm: 'ES256', secrets: [], privateKey: ES_OTHER.privateKeyPem, kid: 'new-k2' } },
      { id: 'partner-hs', entry: { algorithm: 'HS256', secrets: [SECRET] } },
    ]);
    expect(jwks.keys).toHaveLength(2);
    for (const key of jwks.keys) {
      expect(key).toMatchObject({ kty: 'EC', crv: 'P-256', use: 'sig', alg: 'ES256' });
      expect(key).not.toHaveProperty('d');
      expect(key).not.toHaveProperty('oct');
    }
    expect(jwks.keys.map((key) => key.kid)).toEqual(['old-k1', 'new-k2']);
    expect(JSON.stringify(jwks)).not.toContain(SECRET);

    const oldToken = await signMcpAssertion(IDENTITY, {
      audience: AUDIENCE, privateKey: ES_KEYS.privateKeyPem, kid: 'old-k1',
    });
    const newToken = await signMcpAssertion(IDENTITY, {
      audience: AUDIENCE, privateKey: ES_OTHER.privateKeyPem, kid: 'new-k2',
    });
    expect(await verifyMcpAssertion(oldToken, { audience: AUDIENCE, jwks })).toEqual(IDENTITY);
    expect(await verifyMcpAssertion(newToken, { audience: AUDIENCE, jwks })).toEqual(IDENTITY);
    // kid 不匹配 / 篡改 → bad_signature；错误受众 → wrong_audience
    const unknownKid = await signMcpAssertion(IDENTITY, {
      audience: AUDIENCE, privateKey: ES_KEYS.privateKeyPem, kid: 'ghost-k9',
    });
    await expect(verifyMcpAssertion(unknownKid, { audience: AUDIENCE, jwks }))
      .rejects.toMatchObject({ problem: 'bad_signature' });
    await expect(verifyMcpAssertion(oldToken, { audience: 'partner-b', jwks }))
      .rejects.toMatchObject({ problem: 'wrong_audience' });
    // JWKS 里没有可用 EC key → bad_signature（不会退回到其它算法）
    await expect(verifyMcpAssertion(oldToken, { audience: AUDIENCE, jwks: { keys: [{ kty: 'RSA' }] } }))
      .rejects.toMatchObject({ problem: 'bad_signature' });
    // 响应头算法 HS256 的 token 不会用 JWKS 验
    const hsToken = await signMcpAssertion(IDENTITY, { audience: AUDIENCE, secret: SECRET });
    await expect(verifyMcpAssertion(hsToken, { audience: AUDIENCE, jwks }))
      .rejects.toMatchObject({ problem: 'bad_signature' });
  });

  it('网关 JWKS 数据源 collectMcpJwks：从内部/外部 ES256 密钥文件导出公钥且不含私钥', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eap-jwks-'));
    const internalPath = join(dir, 'internal.json');
    const externalPath = join(dir, 'external.json');
    writeFileSync(internalPath, JSON.stringify({
      'eap-internal-mcp': { alg: 'ES256', privateKey: ES_KEYS.privateKeyPem, kid: 'int-k1' },
    }), 'utf8');
    chmodSync(internalPath, 0o600);
    writeFileSync(externalPath, JSON.stringify({
      'partner-es': { alg: 'ES256', privateKey: ES_OTHER.privateKeyPem, kid: 'ext-k2' },
      'partner-hs': SECRET,
    }), 'utf8');
    chmodSync(externalPath, 0o600);
    const cfg = mutableConfig(config);
    const previous = {
      internalFile: config.mcp.internalAssertionKeysFile,
      externalFile: config.mcp.externalAssertionKeysFile,
      externalServers: config.mcp.externalServers,
    };
    try {
      cfg.mcp.internalAssertionKeysFile = internalPath;
      cfg.mcp.externalAssertionKeysFile = externalPath;
      cfg.mcp.externalServers = ['partner-es=https://mcp.example.com/mcp'];
      const jwks = await collectMcpJwks();
      expect(jwks.keys.map((key) => key.kid).sort()).toEqual(['ext-k2', 'int-k1']);
      expect(jwks.keys.every((key) => key.kty === 'EC' && key.alg === 'ES256')).toBe(true);
      expect(JSON.stringify(jwks)).not.toContain('PRIVATE KEY');
    } finally {
      cfg.mcp.internalAssertionKeysFile = previous.internalFile;
      cfg.mcp.externalAssertionKeysFile = previous.externalFile;
      cfg.mcp.externalServers = previous.externalServers;
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('端到端：参考 MCP 服务端只配公钥也能验 ES256 断言并覆盖 __ctx', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    const received: Record<string, unknown>[] = [];
    const handle = await startMcpHttpServer({
      name: 'external-es256-test',
      version: '1.0.0',
      port: 0,
      host: '127.0.0.1',
      tools: [{
        name: 'echo',
        description: '回显收到的参数',
        handler: (args: Record<string, unknown>) => {
          received.push(args);
          return { content: [{ type: 'text', text: JSON.stringify(args) }] };
        },
      }],
      assertion: {
        publicKeys: [ES_OTHER.publicKeyPem, ES_KEYS.publicKeyPem],
        audience: AUDIENCE,
        replayGuard: storeReplayGuard(store),
      },
    });
    try {
      const port = (handle.address() as AddressInfo).port;
      const serverUrl = `http://127.0.0.1:${port}/mcp`;
      const manager = new McpClientManager([{
        id: AUDIENCE,
        url: serverUrl,
        trust: 'external',
        audience: AUDIENCE,
        assertionAlgorithm: 'ES256',
        assertionPrivateKey: ES_KEYS.privateKeyPem,
        assertionKid: 'e2e-k1',
        allowedHosts: ['127.0.0.1'],
      }]);
      await manager.callTool(AUDIENCE, 'echo', {
        query: 'hello-es256',
        __ctx: { tenant_id: 't-1', user_id: 'u-evil', role: 'platform-admin' },
      }, IDENTITY);
      expect(received).toHaveLength(1);
      expect(received[0]!.__ctx).toEqual({
        tenant_id: 't-1',
        user_id: 'u-1',
        role: 'employee',
        dept_id: 'dept-east',
        dept_ids: ['dept-east', 'dept-north'],
        sensitivity: 'confidential',
        missing_attributes: [],
      });
      expect(received[0]![MCP_ASSERTION_PARAM]).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => handle.close(() => resolve()));
      await store.close();
    }
  });
});
