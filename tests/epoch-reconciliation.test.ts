/**
 * **撤权对账的契约测试**（Batch 2 / C5 阶段二）。
 *
 * 对账要证明三件事：
 *
 * 1. **外部改动被发现**：Keycloak 里的授权状态变了 → 撤权。
 * 2. **没有外部改动就不撤权**：状态没变 → 一次都不撤（否则每次对账都把用户踢下线）。
 * 3. **查不到 ≠ 变了**：Keycloak 不可达 → 不撤权；但已有 Keycloak 基线的用户
 *    随后返回 404，说明账号已被删除，必须撤权。没有基线的开发主体仍不能凭 404 撤权。
 *
 * 另外还要证明：建基线时**不撤权**（没有基线就无从判断后来有没有被改过）。
 *
 * 判据自检：**正反成对**。
 */
import { describe, expect, it } from 'vitest';
import { AUTHORIZATION_DELETED_FINGERPRINT, authorizationFingerprint } from '@eap/platform-core';
import { EpochReconciler } from '../packages/gateway/src/identity/reconciliation.js';

interface FakeUser {
  enabled: boolean;
  role: string;
  tenantId: string;
  deptId: string;
  deptIds?: string[];
  sensitivity: string;
}

/** 一个可编程的对账环境。 */
function makeEnv(options: { users?: Record<string, FakeUser>; rows?: { tenantId: string; userId: string; fingerprint?: string }[] } = {}) {
  const users = options.users ?? {};
  const rows = options.rows ?? [];
  const calls = { ensured: [] as string[], bumped: [] as string[], fingerprints: [] as string[], invalidated: [] as string[] };
  let fetchFails = false;

  const reconciler = new EpochReconciler({
    listEpochRows: async () => rows.map((row) => ({ ...row })),
    ensureEpoch: async (tenantId, userId, fingerprint) => { calls.ensured.push(`${tenantId}/${userId}:${fingerprint}`); },
    bumpEpoch: async (tenantId, userId) => { calls.bumped.push(`${tenantId}/${userId}`); },
    setFingerprint: async (tenantId, userId, fingerprint) => { calls.fingerprints.push(`${tenantId}/${userId}:${fingerprint}`); },
    invalidate: (tenantId, userId) => { calls.invalidated.push(`${tenantId}/${userId}`); },
    fetchUser: async (userId) => {
      if (fetchFails) throw new Error('Keycloak 不可达');
      return users[userId];
    },
  });

  return {
    reconciler,
    calls,
    users,
    rows,
    setFetchFails(v: boolean) { fetchFails = v; },
  };
}

const baseUser: FakeUser = {
  enabled: true,
  role: 'employee',
  tenantId: 't-1',
  deptId: 'dept-general',
  sensitivity: 'internal',
};

describe('撤权对账', () => {
  it('授权状态被外部改动 → 撤权并记下新基线', async () => {
    const env = makeEnv({
      users: { 'u-1': { ...baseUser, role: 'manager' } },
      rows: [{ tenantId: 't-1', userId: 'u-1', fingerprint: authorizationFingerprint(baseUser) }],
    });

    const result = await env.reconciler.reconcileOnce();
    expect(result.revoked).toBe(1);
    expect(result.checked).toBe(1);
    expect(env.calls.bumped).toEqual(['t-1/u-1']);
    expect(env.calls.invalidated).toEqual(['t-1/u-1']);
    expect(env.calls.fingerprints).toHaveLength(1);
    // 新基线必须等于 Keycloak 里的当前状态
    expect(env.calls.fingerprints[0]).toBe(`t-1/u-1:${authorizationFingerprint({ ...baseUser, role: 'manager' })}`);
  });

  it('状态没变 → 一次都不撤', async () => {
    const env = makeEnv({
      users: { 'u-1': { ...baseUser } },
      rows: [{ tenantId: 't-1', userId: 'u-1', fingerprint: authorizationFingerprint(baseUser) }],
    });

    const result = await env.reconciler.reconcileOnce();
    expect(result.revoked).toBe(0);
    expect(result.seeded).toBe(0);
    expect(result.skipped).toBe(0);
    expect(env.calls.bumped).toEqual([]);
    expect(env.calls.fingerprints).toEqual([]);
  });

  it('跨租户后旧、新记录都保存当前指纹，不会在下一轮重复撤权', async () => {
    const current = { ...baseUser, tenantId: 't-2' };
    const fingerprint = authorizationFingerprint(current);
    const env = makeEnv({
      users: { 'u-1': current },
      rows: [
        { tenantId: 't-1', userId: 'u-1', fingerprint },
        { tenantId: 't-2', userId: 'u-1', fingerprint },
      ],
    });
    const result = await env.reconciler.reconcileOnce();
    expect(result.checked).toBe(2);
    expect(result.revoked).toBe(0);
    expect(env.calls.bumped).toEqual([]);
  });

  it('停用（enabled 变 false）也算状态变化', async () => {
    const env = makeEnv({
      users: { 'u-1': { ...baseUser, enabled: false } },
      rows: [{ tenantId: 't-1', userId: 'u-1', fingerprint: authorizationFingerprint(baseUser) }],
    });
    const result = await env.reconciler.reconcileOnce();
    expect(result.revoked).toBe(1);
  });

  it('没有基线 → 只建基线，不撤权', async () => {
    const env = makeEnv({
      users: { 'u-1': { ...baseUser } },
      rows: [{ tenantId: 't-1', userId: 'u-1' }],
    });
    const result = await env.reconciler.reconcileOnce();
    expect(result.seeded).toBe(1);
    expect(result.revoked).toBe(0);
    expect(env.calls.bumped).toEqual([]);
    expect(env.calls.ensured).toEqual([`t-1/u-1:${authorizationFingerprint(baseUser)}`]);
  });

  it('Keycloak 不可达 → 不撤权（查不到不等于变了）', async () => {
    const env = makeEnv({
      users: { 'u-1': { ...baseUser } },
      rows: [{ tenantId: 't-1', userId: 'u-1', fingerprint: authorizationFingerprint(baseUser) }],
    });
    env.setFetchFails(true);
    const result = await env.reconciler.reconcileOnce();
    expect(result.revoked).toBe(0);
    expect(result.skipped).toBe(1);
    expect(env.calls.bumped).toEqual([]);
  });

  it('已有基线的用户被直接删除 → 撤权并写入删除标记', async () => {
    const env = makeEnv({
      users: {},
      rows: [{ tenantId: 't-1', userId: 'u-1', fingerprint: authorizationFingerprint(baseUser) }],
    });
    const result = await env.reconciler.reconcileOnce();
    expect(result.revoked).toBe(1);
    expect(env.calls.bumped).toEqual(['t-1/u-1']);
    expect(env.calls.invalidated).toEqual(['t-1/u-1']);
    expect(env.calls.fingerprints).toEqual([`t-1/u-1:${AUTHORIZATION_DELETED_FINGERPRINT}`]);
  });

  it('已写删除墓碑的账号不会在每轮对账中反复撤权', async () => {
    const env = makeEnv({
      users: {},
      rows: [{ tenantId: 't-1', userId: 'u-1', fingerprint: AUTHORIZATION_DELETED_FINGERPRINT }],
    });
    const result = await env.reconciler.reconcileOnce();
    expect(result.revoked).toBe(0);
    expect(result.skipped).toBe(1);
    expect(env.calls.bumped).toEqual([]);
  });

  it('没有基线的开发主体查不到 → 不撤权', async () => {
    const env = makeEnv({ users: {}, rows: [{ tenantId: 't-1', userId: 'dev-user' }] });
    const result = await env.reconciler.reconcileOnce();
    expect(result.revoked).toBe(0);
    expect(result.skipped).toBe(1);
    expect(env.calls.bumped).toEqual([]);
  });

  it('兼任部门被缩减也触发撤权', async () => {
    const previous = { ...baseUser, deptIds: ['dept-east', 'dept-west'] };
    const current = { ...baseUser, deptIds: ['dept-east'] };
    const env = makeEnv({
      users: { 'u-1': current },
      rows: [{ tenantId: 't-1', userId: 'u-1', fingerprint: authorizationFingerprint(previous) }],
    });
    const result = await env.reconciler.reconcileOnce();
    expect(result.revoked).toBe(1);
    expect(env.calls.fingerprints).toEqual([`t-1/u-1:${authorizationFingerprint(current)}`]);
  });

  it('多个用户里只有变化的那个被撤权', async () => {
    const env = makeEnv({
      users: {
        'u-1': { ...baseUser },
        'u-2': { ...baseUser, sensitivity: 'confidential' },
      },
      rows: [
        { tenantId: 't-1', userId: 'u-1', fingerprint: authorizationFingerprint(baseUser) },
        { tenantId: 't-1', userId: 'u-2', fingerprint: authorizationFingerprint(baseUser) },
      ],
    });
    const result = await env.reconciler.reconcileOnce();
    expect(result.checked).toBe(2);
    expect(result.revoked).toBe(1);
    expect(env.calls.bumped).toEqual(['t-1/u-2']);
  });

  it('周期对账：间隔 ≤ 0 不启用', async () => {
    const env = makeEnv({});
    env.reconciler.start(0);
    env.reconciler.stop();
    // 不启用时不该有任何对账动作
    expect(env.calls.bumped).toEqual([]);
  });
});
