/**
 * **撤权 epoch 的契约测试**（Batch 2 / C5 阶段一）。
 *
 * 要证明的四件事：
 *
 * 1. **判定逻辑**（纯函数）：撤权后旧令牌必须被拒，且判定取保守侧。
 * 2. **存储契约**：epoch 必须**原子递增**、撤权时间只前移不后退、指纹可单独写。
 *    SQLite 与 PostgreSQL **两端同构**（同一份契约跑两遍）。
 * 3. **中间件集成**：`AuthService.verify()` 是唯一验签入口 ——
 *    撤权判定必须在这里生效（网关、Agent Core、SSE 新连接都经过它），
 *    且**取不到权威源时 fail-closed**。
 * 4. **平台侧改权触发撤权**：禁用 / 改角色 / 改密之后，旧令牌必须立刻失效。
 *
 * 判据自检：**正反成对** —— 每条判据既断言「该放行时放行」，
 * 也断言「该拒绝时拒绝」。
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SignJWT } from 'jose';
import { Client } from 'pg';
import {
  authorizationFingerprint,
  config,
  epochSourceFromStore,
  evaluateEpoch,
  PgMetadataStore,
  SqliteMetadataStore,
  type AuthEpochState,
  type MetadataStore,
} from '../packages/platform-core/src/index.js';
import { AuthService } from '../packages/auth-middleware/src/index.js';
import { KeycloakUserService, revokeUserAuthorization } from '../packages/gateway/src/identity/user-admin.js';
import { ExternalBaselineService, createExternalBaselineMiddleware, type BaselineUserState } from '@eap/auth-middleware';

// —— 1. 判定逻辑（纯函数）——

describe('撤权判定逻辑', () => {
  it('从未撤权过的用户直接放行', () => {
    expect(evaluateEpoch({ issuedAt: 1000 }, undefined).ok).toBe(true);
  });

  it('撤权时间之前签发的令牌被拒', () => {
    const decision = evaluateEpoch({ issuedAt: 1000 }, { epoch: 1, revokedAt: 2_000_000 });
    expect(decision.ok).toBe(false);
    expect(decision.reason).toBe('issued_before_revocation');
  });

  it('撤权之后签发的令牌放行', () => {
    const decision = evaluateEpoch({ issuedAt: 3000 }, { epoch: 1, revokedAt: 2_000_000 });
    expect(decision.ok).toBe(true);
  });

  it('与撤权同一秒签发的令牌也判为已撤权（保守侧）', () => {
    // 秒级精度：iat=2 秒 → 2000ms；撤权发生在 2000ms 那一刻 → 判为已撤权。
    const decision = evaluateEpoch({ issuedAt: 2 }, { epoch: 1, revokedAt: 2_000 });
    expect(decision.ok).toBe(false);
    expect(decision.reason).toBe('issued_before_revocation');
  });

  it('令牌自带 epoch 低于当前 epoch 时被拒', () => {
    const decision = evaluateEpoch({ issuedAt: 9_000, tokenEpoch: 2 }, { epoch: 3, revokedAt: 1_000 });
    expect(decision.ok).toBe(false);
    expect(decision.reason).toBe('stale_epoch');
  });

  it('令牌自带 epoch 不低于当前 epoch 时不因此被拒', () => {
    const decision = evaluateEpoch({ issuedAt: 9_000, tokenEpoch: 3 }, { epoch: 3, revokedAt: 1_000 });
    expect(decision.ok).toBe(true);
  });

  it('没有签发时间的令牌被拒（fail-closed，不得当成旧令牌放行）', () => {
    const decision = evaluateEpoch({}, { epoch: 1, revokedAt: 2_000_000 });
    expect(decision.ok).toBe(false);
    expect(decision.reason).toBe('missing_issued_at');
  });

  it('epoch 为 0（老数据 / 未启用）时不阻断', () => {
    expect(evaluateEpoch({ issuedAt: 1 }, { epoch: 0, revokedAt: 9_999_999 }).ok).toBe(true);
  });
});

describe('授权状态指纹', () => {
  it('同样的状态算出同样的指纹', () => {
    const a = authorizationFingerprint({ enabled: true, role: 'manager', tenantId: 't-1', deptId: 'd-1', sensitivity: 'internal' });
    const b = authorizationFingerprint({ enabled: true, role: 'manager', tenantId: 't-1', deptId: 'd-1', sensitivity: 'internal' });
    expect(a).toBe(b);
  });

  it('兼任部门集合变化会改指纹，仅调整顺序不会误撤权', () => {
    const base = { enabled: true, role: 'manager', tenantId: 't-1', deptId: 'd-1', sensitivity: 'internal' };
    const original = authorizationFingerprint({ ...base, deptIds: ['d-2', 'd-3'] });
    expect(authorizationFingerprint({ ...base, deptIds: ['d-2'] })).not.toBe(original);
    expect(authorizationFingerprint({ ...base, deptIds: ['d-3', 'd-2'] })).toBe(original);
    expect(authorizationFingerprint({ ...base, deptIds: [] })).toBe(authorizationFingerprint(base));
  });

  it('任一授权字段变化都会改指纹', () => {
    const base = { enabled: true, role: 'manager', tenantId: 't-1', deptId: 'd-1', sensitivity: 'internal' };
    const baseFp = authorizationFingerprint(base);
    for (const patch of [
      { enabled: false },
      { role: 'employee' },
      { tenantId: 't-2' },
      { deptId: 'd-2' },
      { sensitivity: 'confidential' },
    ]) {
      expect(authorizationFingerprint({ ...base, ...patch })).not.toBe(baseFp);
    }
  });

  it('停用与启用必须区分开', () => {
    expect(authorizationFingerprint({ enabled: false })).not.toBe(authorizationFingerprint({ enabled: true }));
  });
});

// —— 2. 存储契约（两端同构）——

interface Backend {
  name: string;
  available: boolean;
  /** 整个套件只跑一次（建库等重活）。 */
  prepare?: () => Promise<void>;
  create: () => Promise<MetadataStore>;
  cleanup?: () => Promise<void>;
}

/** 把连接串里的库名换掉（测试库里不共用同一个库）。 */
function withDatabase(url: string, db: string): string {
  return url.replace(/\/[^/]*$/, `/${db}`);
}

/**
 * 撤权契约用的**独立数据库**。
 *
 * 为什么不用 `WORKFLOW_TEST_POSTGRES_URL` 那个库：
 * `tests/workflow-store.test.ts` 会在每个用例前 DROP 工作流表，
 * 而 vitest **并行跑测试文件** —— 同一个库上并行建表/删表会互相踩
 * （实测报 `relation "workflows" does not exist`）。
 * 与其去改别人测试的隔离策略，不如自己用一个独立库：**互不干扰**。
 */
const EPOCH_DB = 'eap_epoch_test';

const tempDirs: string[] = [];

const backends: Backend[] = [
  {
    name: 'SQLite',
    available: true,
    create: async () => {
      const dir = mkdtempSync(join(tmpdir(), 'eap-epoch-'));
      tempDirs.push(dir);
      const store = new SqliteMetadataStore(join(dir, 'platform.db'));
      await store.init();
      return store;
    },
    cleanup: async () => {
      for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    },
  },
  {
    name: 'PostgreSQL',
    available: Boolean(process.env.WORKFLOW_TEST_POSTGRES_URL),
    prepare: async () => {
      const url = process.env.WORKFLOW_TEST_POSTGRES_URL!;
      const admin = new Client({ connectionString: withDatabase(url, 'postgres') });
      await admin.connect();
      try {
        await admin.query('DROP DATABASE IF EXISTS ' + EPOCH_DB);
        await admin.query('CREATE DATABASE ' + EPOCH_DB);
      } finally {
        await admin.end();
      }
    },
    create: async () => {
      const url = withDatabase(process.env.WORKFLOW_TEST_POSTGRES_URL!, EPOCH_DB);
      const store = new PgMetadataStore(url);
      await store.init();
      // 独立库在整套件里共用 → 每个用例前清空，保证用例之间互不影响。
      const cleaner = new Client({ connectionString: url });
      await cleaner.connect();
      try {
        await cleaner.query('TRUNCATE auth_epochs');
      } finally {
        await cleaner.end();
      }
      return store;
    },
    cleanup: async () => {
      const url = process.env.WORKFLOW_TEST_POSTGRES_URL!;
      const admin = new Client({ connectionString: withDatabase(url, 'postgres') });
      await admin.connect();
      try {
        // 先踢掉残留连接，否则 DROP DATABASE 会失败。
        await admin.query(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1',
          [EPOCH_DB],
        );
        await admin.query('DROP DATABASE IF EXISTS ' + EPOCH_DB);
      } finally {
        await admin.end();
      }
    },
  },
];

for (const backend of backends) {
  const suite = backend.available ? describe : describe.skip;
  suite(`${backend.name} 撤权存储契约`, () => {
    let store: MetadataStore;

    beforeAll(async () => {
      await backend.prepare?.();
    });

    beforeEach(async () => {
      store = await backend.create();
      await store.init();
    });

    afterEach(async () => {
      await store.close();
    });

    afterAll(async () => {
      await backend.cleanup?.();
    });

    it('从未撤权过的用户查不到记录', async () => {
      expect(await store.getAuthEpoch('t-1', 'u-1')).toBeUndefined();
    });

    it('撤权后 epoch 递增、撤权时间落库', async () => {
      const first = await store.bumpAuthEpoch('t-1', 'u-1');
      expect(first.epoch).toBe(1);
      expect(first.revokedAt).toBeGreaterThan(0);
      const second = await store.bumpAuthEpoch('t-1', 'u-1');
      expect(second.epoch).toBe(2);
      expect(second.revokedAt).toBeGreaterThanOrEqual(first.revokedAt);
      const read = await store.getAuthEpoch('t-1', 'u-1');
      expect(read?.epoch).toBe(2);
    });

    it('并发撤权不能丢递增', async () => {
      await Promise.all(Array.from({ length: 8 }, () => store.bumpAuthEpoch('t-1', 'u-concurrent')));
      const record = await store.getAuthEpoch('t-1', 'u-concurrent');
      expect(record?.epoch).toBe(8);
    });

    it('不同租户的同一用户互不影响', async () => {
      await store.bumpAuthEpoch('t-1', 'u-1');
      await store.bumpAuthEpoch('t-2', 'u-1');
      expect((await store.getAuthEpoch('t-1', 'u-1'))?.epoch).toBe(1);
      expect((await store.getAuthEpoch('t-2', 'u-1'))?.epoch).toBe(1);
    });

    it('指纹可以单独写入，且不改变 epoch', async () => {
      const before = await store.bumpAuthEpoch('t-1', 'u-1');
      await store.setAuthEpochFingerprint('t-1', 'u-1', 'fp-1');
      const after = await store.getAuthEpoch('t-1', 'u-1');
      expect(after?.fingerprint).toBe('fp-1');
      // 写指纹是「观察」，不是「撤权」—— epoch 不能因此变化。
      expect(after?.epoch).toBe(before.epoch);
    });

    it('列出所有有撤权记录的用户', async () => {
      await store.bumpAuthEpoch('t-1', 'u-a');
      await store.bumpAuthEpoch('t-1', 'u-b');
      const all = await store.listAuthEpochs();
      const mine = all.filter((item) => item.tenantId === 't-1' && ['u-a', 'u-b'].includes(item.userId));
      expect(mine).toHaveLength(2);
    });
  });
}

// —— 3. 中间件集成 ——

describe('鉴权中间件的撤权判定', () => {
  const tenantId = 't-epoch';
  const userId = 'u-epoch';

  /** 一个可编程的权威源。 */
  function makeSource() {
    const state = new Map<string, AuthEpochState | undefined>();
    const reads: string[] = [];
    let fail = false;
    return {
      reads,
      setFail(v: boolean) { fail = v; },
      state,
      source: {
        async current(tenant: string, user: string): Promise<AuthEpochState | undefined> {
          reads.push(`${tenant}/${user}`);
          if (fail) throw new Error('权威源不可用');
          return state.get(`${tenant}/${user}`);
        },
      },
    };
  }

  async function token(issuedAt: number, extra: Record<string, unknown> = {}) {
    return new SignJWT({ tenant_id: tenantId, role: 'employee', dept_id: 'dept-general', sensitivity: 'internal', ...extra })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(userId)
      .setIssuedAt(issuedAt)
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(config.auth.devSecret));
  }

  it('撤权后旧令牌被拒，新令牌放行', async () => {
    const h = makeSource();
    const service = new AuthService({ epochSource: h.source });
    const old = await token(1_000);
    await expect(service.verify(old)).resolves.toBeTruthy();

    h.state.set(`${tenantId}/${userId}`, { epoch: 1, revokedAt: 2_000_000 });
    // 平台自己改权限时会失效本地缓存（invalidateEpoch）→ 旧令牌（签发于 1000s）立刻被拒。
    service.invalidateEpoch(tenantId, userId);
    await expect(service.verify(old)).rejects.toThrow(/撤权/);
    // 新令牌（签发于 3000s）→ 放行
    await expect(service.verify(await token(3_000))).resolves.toBeTruthy();
  });

  it('未失效本地缓存时，旧令牌在 TTL 内仍然可用 —— 这就是真实的传播窗口', async () => {
    // 别的副本不知道发生了撤权，只能等缓存 TTL 到期。
    // **不许写「立即全平台生效」** —— 窗口由 AUTH_EPOCH_CACHE_TTL 决定。
    const h = makeSource();
    const service = new AuthService({ epochSource: h.source });
    const old = await token(1_000);
    await expect(service.verify(old)).resolves.toBeTruthy();

    h.state.set(`${tenantId}/${userId}`, { epoch: 1, revokedAt: 2_000_000 });
    // 没有 invalidateEpoch → 缓存命中 → 旧令牌仍可用。
    await expect(service.verify(old)).resolves.toBeTruthy();
    // 失效之后立刻被拒。
    service.invalidateEpoch(tenantId, userId);
    await expect(service.verify(old)).rejects.toThrow(/撤权/);
  });

  it('权威源不可用时 fail-closed（不得当成没撤过权放行）', async () => {
    const h = makeSource();
    const service = new AuthService({ epochSource: h.source });
    h.setFail(true);
    await expect(service.verify(await token(3_000))).rejects.toThrow(/fail-closed/);
  });

  it('没有签发时间的令牌被拒', async () => {
    const h = makeSource();
    const service = new AuthService({ epochSource: h.source });
    const noIat = await new SignJWT({ tenant_id: tenantId, role: 'employee' })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(userId)
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(config.auth.devSecret));
    h.state.set(`${tenantId}/${userId}`, { epoch: 1, revokedAt: Date.now() });
    await expect(service.verify(noIat)).rejects.toThrow(/撤权/);
  });

  it('缓存期内不重复读权威源，本地失效后立刻重读', async () => {
    const h = makeSource();
    const service = new AuthService({ epochSource: h.source });
    await service.verify(await token(3_000));
    await service.verify(await token(3_000));
    expect(h.reads).toHaveLength(1); // 第二��读命中缓存

    // 权威源变了，但缓存还没到期 → 仍然放行（这就是传播窗口）。
    h.state.set(`${tenantId}/${userId}`, { epoch: 1, revokedAt: Date.now() });
    await expect(service.verify(await token(3_000))).resolves.toBeTruthy();

    // 本副本自己改的权限 → 立刻失效缓存 → 旧令牌马上被拒。
    service.invalidateEpoch(tenantId, userId);
    await expect(service.verify(await token(3_000))).rejects.toThrow(/撤权/);
  });

  it('服务间静态凭证不受用户撤权影响', async () => {
    const h = makeSource();
    const service = new AuthService({ epochSource: h.source });
    h.state.set(`${tenantId}/${userId}`, { epoch: 9, revokedAt: Date.now() });
    // 服务身份不是用户会话 —— 它走的是 verifyServiceToken，不经过 verify。
    expect(service.verifyServiceToken('whatever')).toBeUndefined();
  });

  it('从存储适配出来的数据源能读到撤权状态', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    await store.bumpAuthEpoch('t-epoch', 'u-epoch');
    const source = epochSourceFromStore(store);
    const state = await source.current('t-epoch', 'u-epoch');
    expect(state?.epoch).toBe(1);
    expect(state?.revokedAt).toBeGreaterThan(0);
    expect(await source.current('t-epoch', 'nobody')).toBeUndefined();
    await store.close();
  });
});

// —— 4. 平台侧改权 → 撤权 ——

describe('平台侧改权触发撤权', () => {
  /** 一个会记调用的用户服务替身。 */
  function makeKeycloak() {
    let realmRoles = [{ id: 'role-employee', name: 'employee' }];
    const calls = { logout: 0, delete: 0 };
    const raw = {
      id: 'user-1', username: 'zhangsan', email: 'zhangsan@example.com', firstName: '三', lastName: '张', enabled: true,
      attributes: { role: ['employee'], tenant_id: ['t-1'], dept_id: ['dept-general'], dept_ids: ['dept-east', 'dept-west'], sensitivity: ['internal'] },
    };
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const rawBody = init?.body ? String(init.body) : '';
      const body = rawBody.startsWith('{') || rawBody.startsWith('[') ? JSON.parse(rawBody) : undefined;
      if (url.includes('/protocol/openid-connect/token')) return Response.json({ access_token: 'token', expires_in: 300 });
      if (url.includes('/users/user-1/logout')) { calls.logout++; return new Response(null, { status: 204 }); }
      if (url.endsWith('/users/user-1/reset-password')) return new Response(null, { status: 204 });
      if (url.endsWith('/users/user-1') && method === 'DELETE') { calls.delete++; return new Response(null, { status: 204 }); }
      if (url.endsWith('/users/user-1/role-mappings/realm')) {
        if (method === 'GET') return Response.json(realmRoles);
        if (method === 'POST') realmRoles.push(...body);
        if (method === 'DELETE') {
          const removed = new Set(body.map((role: { id: string }) => role.id));
          realmRoles = realmRoles.filter((role) => !removed.has(role.id));
        }
        return new Response(null, { status: 204 });
      }
      if (url.endsWith('/roles/manager')) return Response.json({ id: 'role-manager', name: 'manager' });
      if (url.includes('/users?username=zhangsan')) return Response.json([raw]);
      if (url.endsWith('/users/user-1') && method === 'PUT') { Object.assign(raw, body); return new Response(null, { status: 204 }); }
      if (url.endsWith('/users/user-1')) return Response.json(raw);
      throw new Error(`未处理的请求 ${method} ${url}`);
    };
    return { raw, calls, fetchImpl: fetchImpl as typeof fetch };
  }

  it('改角色 / 停用 / 改密之后都会触发撤权回调', async () => {
    const { raw, fetchImpl } = makeKeycloak();
    const changed: string[] = [];
    const service = new KeycloakUserService({
      baseUrl: 'http://keycloak', realm: 'enterprise', clientId: 'eap-gateway', clientSecret: 'secret',
      fetchImpl,
      onAuthorizationChanged: async (change) => {
        const user = change.current!;
        changed.push(`${user.id}:${user.role}:${user.enabled}`);
      },
    });

    await service.update('user-1', {
      email: 'zhangsan@example.com', firstName: '三', lastName: '张', role: 'manager', tenantId: 't-1', deptId: 'dept-finance', sensitivity: 'internal',
    });
    await service.setEnabled('user-1', false);
    await service.resetPassword('user-1');

    expect(changed).toHaveLength(3);
    expect(changed[0]).toContain(':manager:true');
    expect(changed[1]).toContain(':manager:false');
    expect(changed[2]).toContain(':manager:false');
    expect(raw.attributes.dept_id).toEqual(['dept-finance']);
  });

  it('跨租户改权同时撤销旧租户令牌，并建立新租户撤权基线', async () => {
    const { fetchImpl } = makeKeycloak();
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    try {
      const auth = new AuthService({ epochSource: epochSourceFromStore(store) });
      const issuedAt = Math.floor(Date.now() / 1000) - 5;
      const old = await new SignJWT({ tenant_id: 't-1', role: 'employee', dept_id: 'dept-general', sensitivity: 'internal' })
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setSubject('user-1')
        .setIssuedAt(issuedAt).setExpirationTime('1h').sign(new TextEncoder().encode(config.auth.devSecret));
      await expect(auth.verify(old)).resolves.toBeTruthy();
      const service = new KeycloakUserService({
        baseUrl: 'http://keycloak', realm: 'enterprise', clientId: 'eap-gateway', clientSecret: 'secret', fetchImpl,
        onAuthorizationChanged: async (change) => revokeUserAuthorization(store, auth, change),
      });

      const updated = await service.update('user-1', {
        email: 'zhangsan@example.com', firstName: '三', lastName: '张', role: 'employee',
        tenantId: 't-2', deptId: 'dept-general', sensitivity: 'internal',
      });
      expect(updated.user.deptIds).toEqual(['dept-east', 'dept-west']);

      await expect(auth.verify(old)).rejects.toThrow(/撤权/);
      expect((await store.getAuthEpoch('t-1', 'user-1'))?.epoch).toBe(1);
      expect((await store.getAuthEpoch('t-2', 'user-1'))?.epoch).toBe(1);
      const fresh = await new SignJWT({ tenant_id: 't-2', role: 'employee', dept_id: 'dept-general', sensitivity: 'internal' })
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setSubject('user-1')
        .setIssuedAt(issuedAt + 10).setExpirationTime('1h').sign(new TextEncoder().encode(config.auth.devSecret));
      await expect(auth.verify(fresh)).resolves.toBeTruthy();
    } finally {
      await store.close();
    }
  });

  it('删除用户注销会话并撤销旧令牌，不能依赖重新登录', async () => {
    const { fetchImpl, calls } = makeKeycloak();
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    try {
      const auth = new AuthService({ epochSource: epochSourceFromStore(store) });
      const old = await new SignJWT({ tenant_id: 't-1', role: 'employee', dept_id: 'dept-general', sensitivity: 'internal' })
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setSubject('user-1')
        .setIssuedAt(Math.floor(Date.now() / 1000) - 5).setExpirationTime('1h')
        .sign(new TextEncoder().encode(config.auth.devSecret));
      await expect(auth.verify(old)).resolves.toBeTruthy();
      const service = new KeycloakUserService({
        baseUrl: 'http://keycloak', realm: 'enterprise', clientId: 'eap-gateway', clientSecret: 'secret', fetchImpl,
        onAuthorizationChanged: async (change) => revokeUserAuthorization(store, auth, change),
      });

      await service.remove('user-1');

      expect(calls).toEqual({ logout: 1, delete: 1 });
      await expect(auth.verify(old)).rejects.toThrow(/撤权/);
      expect((await store.getAuthEpoch('t-1', 'user-1'))?.epoch).toBe(1);
    } finally {
      await store.close();
    }
  });

  it('删除后的撤权写入失败必须显式报错，不能伪报完整成功', async () => {
    const { fetchImpl, calls } = makeKeycloak();
    const service = new KeycloakUserService({
      baseUrl: 'http://keycloak', realm: 'enterprise', clientId: 'eap-gateway', clientSecret: 'secret', fetchImpl,
      onAuthorizationChanged: async () => { throw new Error('撤权存储不可用'); },
    });

    await expect(service.remove('user-1')).rejects.toMatchObject({
      status: 502,
      code: 'user_delete_revocation_incomplete',
    });
    expect(calls).toEqual({ logout: 1, delete: 1 });
  });

  it('撤权助手：递增 epoch、写指纹、让本地缓存失效', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    const invalidated: string[] = [];
    const auth = { invalidateEpoch: (t: string, u: string) => invalidated.push(`${t}/${u}`) };

    const user = {
      id: 'u-9', username: 'u9', email: 'u9@example.com', firstName: '九', lastName: '王',
      enabled: false, role: 'employee', tenantId: 't-9', deptId: 'dept-general', deptIds: [], sensitivity: 'internal', serviceAccount: false,
    };
    await revokeUserAuthorization(store, auth, { previous: user, current: user });

    const record = await store.getAuthEpoch('t-9', 'u-9');
    expect(record?.epoch).toBe(1);
    expect(record?.revokedAt).toBeGreaterThan(0);
    expect(record?.fingerprint).toBe(authorizationFingerprint({
      enabled: false, role: 'employee', tenantId: 't-9', deptId: 'dept-general', sensitivity: 'internal',
    }));
    expect(invalidated).toEqual(['t-9/u-9']);
    await store.close();
  });

  it('端到端：平台改权限后，用户手里的旧令牌立刻失效', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    const service = new AuthService({ epochSource: epochSourceFromStore(store) });
    const userId = `u-${randomUUID()}`;
    const issuedAt = Math.floor(Date.now() / 1000);
    const old = await new SignJWT({ tenant_id: 't-e2e', role: 'employee', dept_id: 'dept-general', sensitivity: 'internal' })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(userId)
      .setIssuedAt(issuedAt)
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(config.auth.devSecret));

    await expect(service.verify(old)).resolves.toBeTruthy();

    // 平台把这个用户降权 → 撤权。
    const user = {
      id: userId, username: 'u', email: 'u@example.com', firstName: '一', lastName: '王',
      enabled: true, role: 'employee', tenantId: 't-e2e', deptId: 'dept-general', deptIds: [], sensitivity: 'internal', serviceAccount: false,
    };
    await revokeUserAuthorization(store, service, { previous: user, current: user });

    await expect(service.verify(old)).rejects.toThrow(/撤权/);
    await store.close();
  });
});

describe('外部用户自动建立撤权基线（C6 阶段 C 前置）', () => {
  const identity = {
    tenantId: 't-ext', userId: 'u-ext', role: 'employee', deptId: 'dept-a',
    scopes: [], sensitivity: 'internal' as const, claims: {},
  };
  const userState: BaselineUserState = {
    enabled: true, role: 'employee', tenantId: 't-ext', deptId: 'dept-a', deptIds: ['dept-a', 'dept-b'], sensitivity: 'internal',
  };

  it('没有基线且 Keycloak 用户存在时建立与对账同口径的指纹基线', async () => {
    const rows = new Map<string, string>();
    let fetches = 0;
    const service = new ExternalBaselineService({
      getAuthEpoch: async (tenantId, userId) => (rows.has(`${tenantId}/${userId}`) ? { epoch: 1 } : undefined),
      ensureAuthEpoch: async (tenantId, userId, fingerprint) => { rows.set(`${tenantId}/${userId}`, fingerprint); },
      fetchUser: async () => { fetches += 1; return userState; },
    }, { ttlMs: 60_000 });
    await expect(service.ensure(identity)).resolves.toBe(true);
    expect(rows.get('t-ext/u-ext')).toBe(authorizationFingerprint(userState));
    // 进程内缓存命中，不重复打 Keycloak。
    await expect(service.ensure(identity)).resolves.toBe(false);
    expect(fetches).toBe(1);
  });

  it('已有基线 / 受限身份 / 服务账号 / 404 主体都不新建基线且不抛错', async () => {
    const ensured: string[] = [];
    const service = new ExternalBaselineService({
      getAuthEpoch: async () => ({ epoch: 3 }),
      ensureAuthEpoch: async (_t, _u, fingerprint) => { ensured.push(fingerprint); },
      fetchUser: async () => userState,
    });
    await expect(service.ensure(identity)).resolves.toBe(false);

    const missing = new ExternalBaselineService({
      getAuthEpoch: async () => undefined,
      ensureAuthEpoch: async (_t, _u, fingerprint) => { ensured.push(fingerprint); },
      fetchUser: async () => userState,
    });
    await expect(missing.ensure({ ...identity, missingAttributes: ['dept_id'] })).resolves.toBe(false);
    await expect(missing.ensure({ ...identity, claims: { service_account: true } })).resolves.toBe(false);
    const notFound = new ExternalBaselineService({
      getAuthEpoch: async () => undefined,
      ensureAuthEpoch: async (_t, _u, fingerprint) => { ensured.push(fingerprint); },
      fetchUser: async () => undefined,
    });
    await expect(notFound.ensure(identity)).resolves.toBe(false);
    expect(ensured).toEqual([]);
  });

  it('Keycloak 读取失败只记日志不阻断请求（返回 false）', async () => {
    const ensured: string[] = [];
    const service = new ExternalBaselineService({
      getAuthEpoch: async () => undefined,
      ensureAuthEpoch: async (_t, _u, fingerprint) => { ensured.push(fingerprint); },
      fetchUser: async () => { throw new Error('keycloak down'); },
    });
    await expect(service.ensure(identity)).resolves.toBe(false);
    expect(ensured).toEqual([]);
  });
});

describe('外部基线鉴权后中间件', () => {
  it('无身份直接放行；有身份等待 ensure 完成后调用 next（失败也不阻断）', async () => {
    const calls: string[] = [];
    const service = new ExternalBaselineService({
      getAuthEpoch: async () => undefined,
      ensureAuthEpoch: async () => { calls.push('ensure'); },
      fetchUser: async () => ({
        enabled: true, role: 'employee', tenantId: 't-ext', deptId: 'dept-a', deptIds: ['dept-a'], sensitivity: 'internal',
      }),
    });
    const middleware = createExternalBaselineMiddleware(service);
    await new Promise<void>((resolve) => {
      middleware({}, undefined, (err) => { calls.push(err ? 'next-error' : 'next-ok'); resolve(); });
    });
    await new Promise<void>((resolve) => {
      middleware({
        identity: { tenantId: 't-ext', userId: 'u-mw', role: 'employee', deptId: 'dept-a', scopes: [], sensitivity: 'internal', claims: {} },
      }, undefined, (err) => { calls.push(err ? 'next-error' : 'next-id'); resolve(); });
    });
    expect(calls).toEqual(['next-ok', 'ensure', 'next-id']);
  });
});
