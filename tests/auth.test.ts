/**
 * 鉴权中间件测试 —— Keycloak JWT 校验与身份上下文注入（见 4.1 / 7.1）。
 */
import { describe, expect, it, afterEach } from 'vitest';
import { SignJWT } from 'jose';
import express from 'express';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { AuthService } from '../packages/auth-middleware/src/index.js';
import { config, identityFromClaims, identityIsRestricted, parseExternalIdps, signDevToken } from '@eap/platform-core';
import { authRoutes } from '../packages/gateway/src/routes/auth.js';
import { mutableConfig } from './helpers/mutable-config.js';

/** 可变视图：运行时仍是同一个 config 对象，只放开类型层的 readonly。 */
const cfg = mutableConfig(config);

const service = new AuthService();

describe('开发态令牌', () => {
  it('签发并校验，注入完整身份上下文', async () => {
    const token = await signDevToken({
      sub: 'u-42',
      tenant_id: 't-east',
      role: 'manager',
      dept_id: 'dept-east',
      sensitivity: 'internal',
      scopes: ['chat'],
    });
    const identity = await service.verify(token);
    expect(identity.userId).toBe('u-42');
    expect(identity.tenantId).toBe('t-east');
    expect(identity.role).toBe('manager');
    expect(identity.deptId).toBe('dept-east');
    expect(identity.sensitivity).toBe('internal');
    expect(identity.scopes).toContain('chat');
  });

  it('错误密钥签发的令牌被拒绝', async () => {
    const wrong = await new SignJWT({ tenant_id: 't', role: 'employee', dept_id: 'd' })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject('u-1')
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode('wrong-secret-entirely'));
    await expect(service.verify(wrong)).rejects.toThrow();
  });

  it('过期令牌被拒绝', async () => {
    const expired = await new SignJWT({ tenant_id: 't', role: 'employee', dept_id: 'd' })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject('u-1')
      .setIssuedAt(Math.floor(Date.now() / 1000) - 7200)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 3600)
      .sign(new TextEncoder().encode(config.auth.devSecret));
    await expect(service.verify(expired)).rejects.toThrow();
  });
});

describe('身份映射', () => {
  it('从 Keycloak 风格 claims 构造身份', () => {
    const identity = identityFromClaims('sub-1', {
      tenant_id: 't-1',
      role: 'admin',
      dept_id: 'dept-1',
      sensitivity: 'confidential',
      scopes: ['a', 'b'],
    });
    expect(identity.userId).toBe('sub-1');
    expect(identity.tenantId).toBe('t-1');
    expect(identity.role).toBe('admin');
    expect(identity.deptId).toBe('dept-1');
    expect(identity.sensitivity).toBe('confidential');
  });

  it('缺失租户时回落到默认租户', () => {
    const identity = identityFromClaims('sub-2', {});
    expect(identity.tenantId).toBe(config.auth.defaultTenantId);
    expect(identity.role).toBe('employee');
  });
});

describe('Keycloak realm 角色映射', () => {
  async function verifyWith(claims: Record<string, unknown>) {
    const token = await new SignJWT(claims)
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject('kc-user')
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(config.auth.devSecret));
    return service.verify(token);
  }

  it('realm_access 中优先取高权限平台角色', async () => {
    const identity = await verifyWith({
      realm_access: { roles: ['employee', 'platform-admin'] },
    });
    expect(identity.role).toBe('platform-admin');
  });

  it('只有 Keycloak 内置角色时降级为 employee，不得放行内置角色', async () => {
    const identity = await verifyWith({
      realm_access: { roles: ['offline_access', 'uma_authorization'] },
    });
    expect(identity.role).toBe('employee');
  });

  it('非法 role 声明被拒绝并降级为 employee', async () => {
    const identity = await verifyWith({ role: 'superuser' });
    expect(identity.role).toBe('employee');
  });

  it('realm 角色并入 scopes，但排除 Keycloak 内置角色', async () => {
    const identity = await verifyWith({
      realm_access: { roles: ['employee', 'approver', 'offline_access', 'uma_authorization'] },
    });
    expect(identity.scopes).toContain('approver');
    expect(identity.scopes).toContain('employee');
    expect(identity.scopes).not.toContain('offline_access');
    expect(identity.scopes).not.toContain('uma_authorization');
  });

  it('自定义 role 属性不能覆盖已分配的 realm role', async () => {
    const identity = await verifyWith({
      role: 'platform-admin',
      realm_access: { roles: ['employee'] },
    });
    expect(identity.role).toBe('employee');
  });

  it('没有平台 realm role 的本地/服务身份保留 role claim 兼容', async () => {
    const identity = await verifyWith({
      role: 'manager',
      realm_access: { roles: ['offline_access'] },
    });
    expect(identity.role).toBe('manager');
  });

  it('空串属性（Keycloak 映射器无属性时下发）按缺失处理', async () => {
    const identity = await verifyWith({
      role: '',
      tenant_id: '',
      dept_id: '',
      sensitivity: '',
    });
    expect(identity.role).toBe('employee');
    expect(identity.tenantId).toBe(config.auth.defaultTenantId);
    // ⚠ Batch 2 / C6：部门**不再兜底** `dept-general`。
    //
    // 原来的兜底是 P0-2 的根因：未映射的外部用户全落进 `dept-general`，
    // 而它同时是**写入兜底部门** —— 会持续积累文档，
    // 读侧也会让所有人都看到那一整个部门的文档。
    // 现在缺属性就记成缺属性（`missingAttributes`），该身份进入**受限状态**。
    expect(identity.deptId).not.toBe('dept-general');
    expect(identity.deptId).toBe('');
    expect(identity.sensitivity).toBe('internal');
    expect(identity.missingAttributes).toEqual(['dept_id', 'sensitivity']);
  });
});

describe('服务间静态凭证', () => {
  const originalTokens = config.auth.serviceTokens;

  afterEach(() => {
    cfg.auth.serviceTokens = originalTokens;
  });

  it('未配置时不接受任何静态凭证', () => {
    cfg.auth.serviceTokens = [];
    const svc = new AuthService();
    expect(svc.verifyServiceToken('anything')).toBeUndefined();
  });

  it('命中时返回服务身份，且角色受限于平台内置角色', () => {
    cfg.auth.serviceTokens = ['tok-abc123:manager:t-x:dept-y:confidential'];
    const svc = new AuthService();
    const identity = svc.verifyServiceToken('tok-abc123');
    expect(identity?.role).toBe('manager');
    expect(identity?.tenantId).toBe('t-x');
    expect(identity?.deptId).toBe('dept-y');
    expect(identity?.sensitivity).toBe('confidential');
    expect(identity?.scopes).toContain('service-account');
    // 凭证本身不得出现在身份里，避免进日志/审计
    expect(JSON.stringify(identity)).not.toContain('tok-abc123');
  });

  it('非法角色降级为 employee，不能提权', () => {
    cfg.auth.serviceTokens = ['tok-xyz:superuser'];
    const svc = new AuthService();
    const identity = svc.verifyServiceToken('tok-xyz');
    expect(identity?.role).toBe('employee');
    expect(identity?.tenantId).toBe(config.auth.defaultTenantId);
  });

  it('显式配置非法密级时服务身份进入受限状态，不按 internal 放行', () => {
    cfg.auth.serviceTokens = ['tok-invalid:employee:t-x:dept-y:INTERNAL'];
    const identity = new AuthService().verifyServiceToken('tok-invalid');
    expect(identity?.sensitivity).toBe('internal');
    expect(identity?.missingAttributes).toEqual(['sensitivity']);
    expect(identityIsRestricted(identity!)).toBe(true);
  });

  it('未带规格时使用默认身份', () => {
    cfg.auth.serviceTokens = ['tok-plain'];
    const svc = new AuthService();
    const identity = svc.verifyServiceToken('tok-plain');
    expect(identity?.role).toBe('employee');
    expect(identity?.deptId).toBe('dept-general');
    expect(identity?.sensitivity).toBe('internal');
  });
});

describe('主体标识回退（user_id 不得塌缩）', () => {
  /**
   * sub 是 OIDC 标准主体标识；若 IdP 未下发 sub 而只给用户名，
   * 所有用户会塌缩成同一个 user_id='unknown'，审计日志与审批单将无法区分操作者。
   */
  it('JWT 含 sub 时 userId 取 sub', async () => {
    const token = await signDevToken({
      sub: 'uuid-abc', tenant_id: 't-default', role: 'employee', dept_id: 'dept-general', sensitivity: 'internal',
    });
    const identity = await service.verify(token);
    expect(identity.userId).toBe('uuid-abc');
  });

  it('缺 sub 时回退到 preferred_username', async () => {
    const token = await new SignJWT({
      preferred_username: 'eap-demo',
      tenant_id: 't-default',
      role: 'employee',
      dept_id: 'dept-finance',
      sensitivity: 'internal',
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(config.auth.devSecret));
    const identity = await service.verify(token);
    expect(identity.userId).toBe('eap-demo');
  });

  it('sub 为空串时同样回退（Keycloak 会下发空串）', async () => {
    const token = await new SignJWT({
      sub: '',
      preferred_username: 'eap-ops',
      tenant_id: 't-default',
      role: 'employee',
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(config.auth.devSecret));
    const identity = await service.verify(token);
    expect(identity.userId).toBe('eap-ops');
  });
});

describe('外部 IdP 登录快捷入口配置（AUTH_EXTERNAL_IDPS）', () => {
  it('解析 alias=显示名 列表：空白/非法 alias/重复项忽略，无显示名回落 alias', () => {
    expect(parseExternalIdps(undefined)).toEqual([]);
    expect(parseExternalIdps('')).toEqual([]);
    expect(parseExternalIdps('feishu=飞书, dingtalk=钉钉')).toEqual([
      { alias: 'feishu', label: '飞书' },
      { alias: 'dingtalk', label: '钉钉' },
    ]);
    expect(parseExternalIdps('wecom')).toEqual([{ alias: 'wecom', label: 'wecom' }]);
    expect(parseExternalIdps('ok=正常, bad alias=非法, dup=一, dup=二, x=   , =无别名')).toEqual([
      { alias: 'ok', label: '正常' },
      { alias: 'dup', label: '一' },
      { alias: 'x', label: 'x' },
    ]);
  });

  it('GET /v1/auth/config 下发 externalIdps（未配置为空数组）', async () => {
    const original = cfg.auth.externalIdps;
    cfg.auth.externalIdps = [];
    const app = express();
    app.use(express.json());
    app.use(authRoutes());
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const empty = await (await fetch(`${base}/v1/auth/config`)).json() as { externalIdps: unknown[] };
      expect(empty.externalIdps).toEqual([]);
      cfg.auth.externalIdps = [{ alias: 'feishu', label: '飞书' }];
      const configured = await (await fetch(`${base}/v1/auth/config`)).json() as { externalIdps: unknown[] };
      expect(configured.externalIdps).toEqual([{ alias: 'feishu', label: '飞书' }]);
    } finally {
      cfg.auth.externalIdps = original;
      server.close();
    }
  });

  it('runtime_settings 覆盖优先于环境变量；空数组表示关闭；损坏值回退环境变量', async () => {
    const original = cfg.auth.externalIdps;
    cfg.auth.externalIdps = [{ alias: 'env-idp', label: '环境身份源' }];
    let stored: string | undefined = JSON.stringify([
      { alias: 'wecom', label: '企业微信' },
      { alias: 'feishu', label: '飞书' },
    ]);
    const store = { getRuntimeSetting: async (key: string) => (key === 'auth.external_idps' ? stored : undefined) };
    const app = express();
    app.use(express.json());
    app.use(authRoutes({ store } as never));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const managed = await (await fetch(`${base}/v1/auth/config`)).json() as { externalIdps: unknown[] };
      expect(managed.externalIdps).toEqual([
        { alias: 'wecom', label: '企业微信' },
        { alias: 'feishu', label: '飞书' },
      ]);
      stored = '[]';
      const disabled = await (await fetch(`${base}/v1/auth/config`)).json() as { externalIdps: unknown[] };
      expect(disabled.externalIdps).toEqual([]);
      stored = '{broken';
      const fallback = await (await fetch(`${base}/v1/auth/config`)).json() as { externalIdps: unknown[] };
      expect(fallback.externalIdps).toEqual([{ alias: 'env-idp', label: '环境身份源' }]);
      stored = undefined;
      const envOnly = await (await fetch(`${base}/v1/auth/config`)).json() as { externalIdps: unknown[] };
      expect(envOnly.externalIdps).toEqual([{ alias: 'env-idp', label: '环境身份源' }]);
    } finally {
      cfg.auth.externalIdps = original;
      server.close();
    }
  });
});
