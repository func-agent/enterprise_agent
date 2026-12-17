/**
 * 平台整体排查第二轮（docs/platform-audit-round2-2026-12-17.md）的回归用例：
 *  - R2-1 策略落对象存储 + 跨副本同步 + 写失败不静默
 *  - R2-2 nginx / ingress 上传体积上限与 16MB 资料上传对齐
 *  - R2-3 mcp-hub 转发调用者身份断言，网关校验并归因到真实租户
 *  - R2-4 knowledge.search 的 topK 上下界归一
 *  - R2-5 SQL 沙箱用户级频率限制
 *  - R2-6 会话互斥跨副本（Redis 租约）
 *  - R2-10 mcp-hub 回调网关错误脱敏
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import {
  FsObjectStore,
  GATEWAY_ACTOR_ASSERTION_AUDIENCE,
  config,
  signMcpAssertion,
  verifyMcpAssertion,
  type McpAssertionIdentity,
  type ObjectStore,
} from '@eap/platform-core';
import {
  DEFAULT_POLICIES,
  POLICY_OBJECT_KEY,
  PolicyEngine,
  type Policy,
} from '../packages/gateway/src/policy/engine.js';
import {
  identityFromActorAssertion,
  resolveRequestIdentity,
} from '../packages/gateway/src/routes/chat.js';
import { callGateway, GatewayCallError } from '../packages/mcp-hub/src/gateway-client.js';
import { createKnowledgeTools } from '../packages/mcp-hub/src/servers/knowledge.js';
import {
  SANDBOX_LIMITS,
  resetSandboxLimitsForTest,
  runReadOnlySql,
} from '../packages/mcp-hub/src/sandbox.js';
import { SessionConflictError, SessionLifecycle } from '../packages/agent-core/src/session-lifecycle.js';
import type { RedisWorkflowClient } from '../packages/agent-core/src/workflow/redis-concurrency.js';
import { mutableConfig } from './helpers/mutable-config.js';

const cfg = mutableConfig(config);

const actor: McpAssertionIdentity = {
  tenantId: 't-actor',
  userId: 'u-actor',
  role: 'manager',
  deptId: 'dept-a',
  deptIds: ['dept-a', 'dept-b'],
  sensitivity: 'internal',
  missingAttributes: [],
};

const actorCtx = {
  tenant_id: actor.tenantId,
  user_id: actor.userId,
  role: actor.role,
  dept_id: actor.deptId,
  dept_ids: actor.deptIds,
  sensitivity: actor.sensitivity,
  missing_attributes: [],
};

// ── R2-1：策略持久化与跨副本同步 ─────────────────────────────────

describe('R2-1 策略落对象存储、跨副本同步', () => {
  let root: string;
  let objects: FsObjectStore;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'eap-policy-store-'));
    objects = new FsObjectStore(join(root, 'objects'));
    await objects.init();
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const custom: Policy = {
    id: 'custom-deny-chat',
    effect: 'deny',
    enabled: true,
    action: { service: 'llm', operation: 'chat' },
    condition: "principal.role == 'employee'",
  };

  it('写对象存储后再切内存；另一个副本 syncFromStore 后拿到新策略；重启后也能恢复', async () => {
    const replicaA = new PolicyEngine();
    const replicaB = new PolicyEngine();
    await replicaA.loadFromStore(objects);
    await replicaB.loadFromStore(objects);

    await replicaA.replaceAndPersist([...DEFAULT_POLICIES, custom], [], objects);
    expect(replicaA.list().some((p) => p.id === 'custom-deny-chat')).toBe(true);
    // 另一个副本此刻还是旧策略
    expect(replicaB.list().some((p) => p.id === 'custom-deny-chat')).toBe(false);

    const changed = await replicaB.syncFromStore(objects);
    expect(changed).toBe(true);
    expect(replicaB.list().some((p) => p.id === 'custom-deny-chat')).toBe(true);
    // 再次同步无变化
    expect(await replicaB.syncFromStore(objects)).toBe(false);

    // 模拟重启后的新副本
    const replicaC = new PolicyEngine();
    await replicaC.loadFromStore(objects);
    expect(replicaC.list().some((p) => p.id === 'custom-deny-chat')).toBe(true);
  });

  it('对象存储写失败时抛错且不改内存策略（不再静默「看起来生效」）', async () => {
    const engine = new PolicyEngine();
    const before = engine.list().length;
    const broken = { ...objects, put: async () => { throw new Error('minio down'); } } as unknown as ObjectStore;
    await expect(engine.replaceAndPersist([...DEFAULT_POLICIES, custom], [], broken)).rejects.toThrow('minio down');
    expect(engine.list().length).toBe(before);
    expect(engine.list().some((p) => p.id === 'custom-deny-chat')).toBe(false);
  });

  it('对象存储里有策略文档', async () => {
    const engine = new PolicyEngine();
    await engine.replaceAndPersist([...DEFAULT_POLICIES, custom], [], objects);
    expect(await objects.exists(POLICY_OBJECT_KEY)).toBe(true);
    expect((await objects.get(POLICY_OBJECT_KEY)).toString('utf8')).toContain('custom-deny-chat');
  });
});

// ── R2-2：nginx / ingress 上传体积上限 ────────────────────────────

describe('R2-2 上传体积上限与资料上传对齐', () => {
  it('compose 与 Helm 的 webui nginx 都设了 client_max_body_size，ingress 设了 proxy-body-size', () => {
    const composeNginx = readFileSync('deploy/compose/nginx/webui.conf', 'utf8');
    expect(composeNginx).toMatch(/client_max_body_size\s+20m;/);

    const helmConfigMap = readFileSync('deploy/helm/templates/configmap.yaml', 'utf8');
    expect(helmConfigMap).toMatch(/client_max_body_size\s+20m;/);

    const ingress = readFileSync('deploy/helm/templates/ingress.yaml', 'utf8');
    expect(ingress).toContain('nginx.ingress.kubernetes.io/proxy-body-size');
  });
});

// ── R2-3：调用者身份转发与网关校验 ────────────────────────────────

describe('R2-3 调用者身份转发（actor 断言）', () => {
  const SECRET = 'internal-actor-secret-0123456789abcdef';
  let dir: string;
  let keysFile: string;
  let prevKeysFile: string;
  let prevEnv: string | undefined;
  let prevBaseUrl: string;
  let server: ReturnType<typeof createServer> | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eap-actor-'));
    keysFile = join(dir, 'keys.json');
    writeFileSync(keysFile, JSON.stringify({ 'eap-internal-mcp': SECRET }), { mode: 0o600 });
    prevKeysFile = cfg.mcp.internalAssertionKeysFile;
    cfg.mcp.internalAssertionKeysFile = keysFile;
    prevEnv = process.env.EAP_ENVIRONMENT;
    process.env.EAP_ENVIRONMENT = 'local';
    prevBaseUrl = cfg.gateway.openaiBaseUrl;
  });

  afterEach(() => {
    cfg.mcp.internalAssertionKeysFile = prevKeysFile;
    cfg.gateway.openaiBaseUrl = prevBaseUrl;
    if (prevEnv === undefined) delete process.env.EAP_ENVIRONMENT;
    else process.env.EAP_ENVIRONMENT = prevEnv;
    server?.close();
    server = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  const fakeCtx = () => ({ store: { claimMcpAssertionJti: async () => true } }) as never;

  it('带合法 actor 断言 ⇒ 网关采用断言里的租户/角色；断言 audience 不符 ⇒ 401', async () => {
    const token = await signMcpAssertion(actor, {
      audience: GATEWAY_ACTOR_ASSERTION_AUDIENCE,
      secret: SECRET,
      ttlSeconds: 60,
    });
    const tokenIdentity = { tenantId: 't-service', userId: 'svc', role: 'employee', deptId: 'dept-general', scopes: [], sensitivity: 'internal', claims: {} };
    const req = {
      identity: tokenIdentity,
      headers: { 'x-eap-actor-assertion': token },
    } as never;
    const ok = await resolveRequestIdentity(req, fakeCtx());
    expect('identity' in ok).toBe(true);
    if ('identity' in ok) {
      expect(ok.identity.tenantId).toBe('t-actor');
      expect(ok.identity.userId).toBe('u-actor');
      expect(ok.identity.deptId).toBe('dept-a');
      expect(ok.identity.role).toBe('manager');
    }

    // 用别的 audience 签的断言（发给 MCP Server 的那种）不能拿来冒充 actor
    const wrongAudience = await signMcpAssertion(actor, {
      audience: 'eap-internal-mcp',
      secret: SECRET,
      ttlSeconds: 60,
    });
    const denied = await resolveRequestIdentity(
      { identity: tokenIdentity, headers: { 'x-eap-actor-assertion': wrongAudience } } as never,
      fakeCtx(),
    );
    expect('error' in denied && denied.error.status).toBe(401);
  });

  it('明文 actor 头：非生产接受，生产拒绝', async () => {
    const claims = Buffer.from(JSON.stringify(actor), 'utf8').toString('base64url');
    const tokenIdentity = { tenantId: 't-service', userId: 'svc', role: 'employee', deptId: 'dept-general', scopes: [], sensitivity: 'internal', claims: {} };
    const local = await resolveRequestIdentity(
      { identity: tokenIdentity, headers: { 'x-eap-actor-claims': claims } } as never,
      fakeCtx(),
    );
    expect('identity' in local && local.identity.tenantId).toBe('t-actor');

    process.env.EAP_ENVIRONMENT = 'production';
    const prod = await resolveRequestIdentity(
      { identity: tokenIdentity, headers: { 'x-eap-actor-claims': claims } } as never,
      fakeCtx(),
    );
    expect('error' in prod && prod.error.status).toBe(401);
  });

  it('mcp-hub callGateway 会带 x-eap-actor-assertion；失败时只回固定文案、细节在 detail', async () => {
    let seenHeader = '';
    let failNext = false;
    const port = await new Promise<number>((resolve) => {
      server = createServer((req, res) => {
        seenHeader = String(req.headers['x-eap-actor-assertion'] ?? '');
        req.resume();
        req.on('end', () => {
          if (failNext) {
            res.writeHead(500, { 'content-type': 'text/plain' });
            res.end('internal-secret-host 10.0.0.5 exploded');
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: {} }));
        });
      });
      server.listen(0, '127.0.0.1', () => resolve((server!.address() as AddressInfo).port));
    });
    cfg.gateway.openaiBaseUrl = `http://127.0.0.1:${port}/v1`;

    const result = await callGateway({ user: 'hi', actor });
    expect(result.content).toBe('ok');
    expect(seenHeader).not.toBe('');
    const verified = await verifyMcpAssertion(seenHeader, {
      audience: GATEWAY_ACTOR_ASSERTION_AUDIENCE,
      secrets: [SECRET],
    });
    expect(verified.tenantId).toBe('t-actor');

    failNext = true;
    let caught: unknown;
    try {
      await callGateway({ user: 'hi', actor });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(GatewayCallError);
    const err = caught as GatewayCallError;
    expect(err.message).not.toContain('10.0.0.5');
    expect(err.detail).toContain('10.0.0.5');
  });

  it('identityFromActorAssertion 保留多部门范围', () => {
    const id = identityFromActorAssertion(actor);
    expect(id.claims.dept_ids).toEqual(['dept-a', 'dept-b']);
    expect(id.missingAttributes).toEqual([]);
  });
});

// ── R2-4：knowledge topK 上下界 ───────────────────────────────────

describe('R2-4 knowledge.search 的 topK 上下界归一', () => {
  const docs = Array.from({ length: 30 }, (_, i) => ({
    id: `doc-${i}`,
    tenantId: actor.tenantId,
    deptId: actor.deptId,
    title: `制度 ${i}`,
    content: '制度 年假 规则',
    sensitivity: 'internal' as const,
    ownerId: actor.userId,
    updatedAt: '2026-12-17T00:00:00.000Z',
  }));
  const fakeStore = {
    listKnowledgeDocs: async () => docs,
  } as never;

  it('topK=-1 被归一为 1 条；topK=100 被截到 20 条；非数字回落 5 条', async () => {
    const tool = createKnowledgeTools(fakeStore).find((t) => t.name === 'knowledge.search')!;
    const run = async (topK: unknown) => {
      const res = await tool.handler({ query: '制度', topK, __ctx: actorCtx } as never);
      const structured = (res as { structuredContent?: { hits?: unknown[] } }).structuredContent;
      return structured?.hits?.length ?? 0;
    };
    expect(await run(-1)).toBe(1);
    expect(await run(100)).toBe(20);
    expect(await run(Number.NaN)).toBe(5);
  });
});

// ── R2-5：SQL 沙箱限流 ────────────────────────────────────────────

describe('R2-5 SQL 沙箱用户级频率限制', () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eap-sandbox-'));
    dbPath = join(dir, 'chatbi.db');
    const db = new Database(dbPath);
    db.exec('CREATE TABLE t (id INTEGER); INSERT INTO t VALUES (1);');
    db.close();
    resetSandboxLimitsForTest();
  });

  afterEach(() => {
    resetSandboxLimitsForTest();
    rmSync(dir, { recursive: true, force: true });
  });

  it('同一用户超过每分钟上限被拒；另一个用户不受影响', async () => {
    const prev = SANDBOX_LIMITS.maxPerUserPerMinute;
    SANDBOX_LIMITS.maxPerUserPerMinute = 2;
    try {
      expect((await runReadOnlySql(dbPath, 'SELECT * FROM t', 3000, 10, 't1:u1')).ok).toBe(true);
      expect((await runReadOnlySql(dbPath, 'SELECT * FROM t', 3000, 10, 't1:u1')).ok).toBe(true);
      const third = await runReadOnlySql(dbPath, 'SELECT * FROM t', 3000, 10, 't1:u1');
      expect(third.ok).toBe(false);
      expect(third.error).toContain('频繁');
      // 另一个用户仍可查询
      expect((await runReadOnlySql(dbPath, 'SELECT * FROM t', 3000, 10, 't1:u2')).ok).toBe(true);
    } finally {
      SANDBOX_LIMITS.maxPerUserPerMinute = prev;
    }
  });
});

// ── R2-6：跨副本会话互斥 ──────────────────────────────────────────

class FakeRedis implements RedisWorkflowClient {
  private zsets = new Map<string, Map<string, number>>();
  private strings = new Map<string, string>();
  private timers = new Map<string, NodeJS.Timeout>();

  on(): void { /* noop */ }
  async connect(): Promise<void> { /* noop */ }
  async quit(): Promise<void> { /* noop */ }
  destroy(): void { /* noop */ }
  async set(key: string, value: string, options: { NX: true; PX: number }): Promise<string | null> {
    if (options.NX && (this.strings.has(key) || this.zsets.has(key))) return null;
    this.strings.set(key, value);
    return 'OK';
  }
  async eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown> {
    const { keys, arguments: args } = options;
    const now = Number(args[1] ?? Date.now());
    if (script.includes("'ZSCORE'")) {
      const z = this.zsets.get(keys[0]!);
      if (!z || !z.has(args[0]!)) return 0;
      z.set(args[0]!, now + Number(args[2]));
      return 1;
    }
    if (script.includes("'SET'")) {
      const z = this.zsets.get(keys[0]!) ?? new Map();
      for (const [m, exp] of [...z]) if (exp <= now) z.delete(m);
      if (z.size > 0) return 0;
      if (this.strings.has(keys[1]!)) return 2;
      this.strings.set(keys[1]!, args[0]!);
      return 1;
    }
    if (script.includes("'ZREM'")) {
      const z = this.zsets.get(keys[0]!);
      z?.delete(args[0]!);
      if (z && z.size === 0) this.zsets.delete(keys[0]!);
      return 1;
    }
    if (script.includes("'GET', KEYS[1]")) {
      if (this.strings.get(keys[0]!) === args[0]) {
        this.strings.delete(keys[0]!);
        return 1;
      }
      return 0;
    }
    // acquire run
    const z = this.zsets.get(keys[0]!) ?? new Map();
    for (const [m, exp] of [...z]) if (exp <= now) z.delete(m);
    if (this.strings.has(keys[1]!)) return 0;
    z.set(args[0]!, now + Number(args[2]));
    this.zsets.set(keys[0]!, z);
    void this.timers;
    return 1;
  }
}

describe('R2-6 会话互斥跨副本（Redis 租约）', () => {
  it('副本 A 在跑 ⇒ 副本 B 不能删；副本 B 在删 ⇒ 副本 A 不能开跑', async () => {
    const redis = new FakeRedis();
    const replicaA = new SessionLifecycle(redis);
    const replicaB = new SessionLifecycle(redis);

    const releaseRun = await replicaA.acquireRunAsync('s-1');
    await expect(replicaB.acquireDeletionAsync('s-1')).rejects.toBeInstanceOf(SessionConflictError);
    await expect(replicaB.acquireDeletionAsync('s-1')).rejects.toThrow('会话正在运行');
    releaseRun();
    await new Promise((r) => setTimeout(r, 10));

    const releaseDeletion = await replicaB.acquireDeletionAsync('s-1');
    await expect(replicaA.acquireRunAsync('s-1')).rejects.toThrow('会话正在删除');
    releaseDeletion();
    await new Promise((r) => setTimeout(r, 10));

    const again = await replicaA.acquireRunAsync('s-1');
    again();
  });

  it('未传 Redis 时保持进程内语义（既有行为不变）', async () => {
    const local = new SessionLifecycle();
    const release = await local.acquireRunAsync('s-2');
    expect(() => local.acquireDeletion('s-2')).toThrow('会话正在运行');
    release();
    expect(() => local.acquireDeletion('s-2')).not.toThrow();
  });
});
