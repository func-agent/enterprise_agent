/**
 * OIDC 身份映射单测 —— 前端 `apps/webui/src/oidc.ts` 的 claim 解析口径。
 *
 * 口径必须与 `packages/auth-middleware/src/index.ts` 的 toIdentity 一致，
 * 否则控制台展示的身份会与网关实际判定的身份对不上（审计与权限判定以网关为准）。
 */
import { describe, expect, it } from 'vitest';
import { identityFromClaims, oidcAuthorizationParams } from '../apps/webui/src/oidc';
import { identityMissingAttributes, isIdentityRestricted } from '../apps/webui/src/permissions';

describe('OIDC claim → 平台身份', () => {
  it('优先取 sub 作为 user_id（稳定主体标识）', () => {
    const identity = identityFromClaims({
      sub: 'uuid-123',
      preferred_username: 'eap-demo',
    });
    expect(identity.user_id).toBe('uuid-123');
  });

  it('展示用登录名取 preferred_username', () => {
    const identity = identityFromClaims({ sub: 'uuid-123', preferred_username: 'eap-demo' });
    expect(identity.username).toBe('eap-demo');
  });

  it('sub 缺失时回退到 preferred_username（不得塌缩成 unknown）', () => {
    const identity = identityFromClaims({ preferred_username: 'eap-ops' });
    expect(identity.user_id).toBe('eap-ops');
    expect(identity.username).toBe('eap-ops');
  });

  it('sub 与 preferred_username 都缺失时回退到 oid', () => {
    const identity = identityFromClaims({ oid: 'ad-77' });
    expect(identity.user_id).toBe('ad-77');
  });

  it('完全无主体标识时降级为 unknown', () => {
    expect(identityFromClaims({}).user_id).toBe('unknown');
  });

  it('自定义 role 属性不能覆盖已分配的 realm role', () => {
    const identity = identityFromClaims({
      sub: 'u1', role: 'platform-admin', realm_access: { roles: ['employee'] },
    });
    expect(identity.role).toBe('employee');
  });

  it('role claim 非法时按 realm_access.roles 命中平台角色', () => {
    const identity = identityFromClaims({
      sub: 'u1',
      role: 'offline_access',
      realm_access: { roles: ['employee', 'admin'] },
    });
    expect(identity.role).toBe('admin');
  });

  it('role claim 与 realm 角色都无平台角色时降级为 employee', () => {
    const identity = identityFromClaims({
      sub: 'u1',
      realm_access: { roles: ['offline_access', 'uma_authorization'] },
    });
    expect(identity.role).toBe('employee');
  });

  it('租户 / 部门 / 密级来自 eap-context 映射的 claim', () => {
    const identity = identityFromClaims({
      sub: 'u1',
      tenant_id: 't-default',
      dept_id: 'dept-finance',
      sensitivity: 'confidential',
    });
    expect(identity.tenant_id).toBe('t-default');
    expect(identity.dept_id).toBe('dept-finance');
    expect(identity.sensitivity).toBe('confidential');
  });

  it('空串 claim 按缺失处理（Keycloak 属性映射器会下发空串）', () => {
    const identity = identityFromClaims({
      sub: 'u1',
      tenant_id: '',
      dept_id: '',
      sensitivity: '',
    });
    expect(identity.tenant_id).toBe('t-default');
    // ⚠ Batch 2 / C6：部门不再兜底 `dept-general`（那是 P0-2 的根因）。
    expect(identity.dept_id).not.toBe('dept-general');
    expect(identity.dept_id).toBe('');
    expect(identity.sensitivity).toBe('internal');
  });

  it('多部门 claims 与主部门合并，供工作流归属选择使用', () => {
    const identity = identityFromClaims({
      sub: 'u1', dept_id: 'd-1', dept_ids: ['d-2'], department_ids: ['d-2', 'd-3'],
    });
    expect(identity.dept_ids).toEqual(['d-1', 'd-2', 'd-3']);
  });

  it('空白部门与非法密级在前端同样进入受限状态', () => {
    const identity = identityFromClaims({
      sub: 'u1', tenant_id: 't-1', dept_id: '   ', sensitivity: 'INTERNAL',
    });
    expect(identity.dept_id).toBe('');
    expect(identity.missing_attributes).toEqual(['dept_id', 'sensitivity']);
  });

  it('多租户缺 tenant_id 时不显示默认租户', () => {
    const identity = identityFromClaims(
      { sub: 'u1', dept_id: 'd-1', sensitivity: 'internal' },
      { singleTenantMode: false, defaultTenantId: 't-default' },
    );
    expect(identity.tenant_id).toBe('');
    expect(identity.missing_attributes).toContain('tenant_id');
  });

  it('单租户模式使用服务端下发的默认租户而不是硬编码 t-default', () => {
    const identity = identityFromClaims(
      { sub: 'u1', dept_id: 'd-1', sensitivity: 'internal' },
      { singleTenantMode: true, defaultTenantId: 't-custom' },
    );
    expect(identity.tenant_id).toBe('t-custom');
    expect(identity.missing_attributes).toEqual([]);
  });

  it('旧本地身份缺少受限标记时，仍从实际字段恢复完整提示', () => {
    const stored = {
      tenant_id: '', dept_id: '  ', sensitivity: 'INTERNAL', missing_attributes: [],
    };
    expect(identityMissingAttributes(stored)).toEqual(['tenant_id', 'dept_id', 'sensitivity']);
    expect(isIdentityRestricted(stored)).toBe(true);
    expect(identityMissingAttributes({
      tenant_id: 't-1', dept_id: 'd-1', sensitivity: 'internal', missing_attributes: [],
    })).toEqual([]);
  });
});

describe('OIDC 授权参数与外部 IdP hint', () => {
  const baseInput = {
    redirectUri: 'http://127.0.0.1:5173/auth/callback',
    state: 'state-1',
    nonce: 'nonce-1',
    codeChallenge: 'challenge-1',
  };
  const cfg = { clientId: 'eap-webui', scope: 'openid profile email' };

  it('默认不带 kc_idp_hint，保留 PKCE / state / nonce 参数', () => {
    const params = oidcAuthorizationParams(cfg, baseInput);
    expect(params.get('client_id')).toBe('eap-webui');
    expect(params.get('redirect_uri')).toBe('http://127.0.0.1:5173/auth/callback');
    expect(params.get('response_type')).toBe('code');
    expect(params.get('code_challenge')).toBe('challenge-1');
    expect(params.get('code_challenge_method')).toBe('S256');
    expect(params.get('state')).toBe('state-1');
    expect(params.get('nonce')).toBe('nonce-1');
    expect(params.has('kc_idp_hint')).toBe(false);
  });

  it('合法 alias 追加 kc_idp_hint；非法 alias 被忽略', () => {
    const hinted = oidcAuthorizationParams(cfg, { ...baseInput, idpHint: 'feishu' });
    expect(hinted.get('kc_idp_hint')).toBe('feishu');
    for (const invalid of ['bad alias', 'a&b=c', '../x', 'x'.repeat(65), '']) {
      const params = oidcAuthorizationParams(cfg, { ...baseInput, idpHint: invalid });
      expect(params.has('kc_idp_hint'), `不应接受非法 alias: ${invalid}`).toBe(false);
    }
  });
});
