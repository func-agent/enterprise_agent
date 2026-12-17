/**
 * 平台整体排查（docs/platform-audit-2026-12-16.md）的回归用例。
 *
 * 每条用例对应审计文档里的一条问题，判据是「修复前会失败、修复后通过」：
 *   - A-1  MCP 身份断言：JSON-RPC 批量数组不能绕过
 *   - A-3  策略引擎：deny 规则条件求值失败必须 fail-closed；写入前校验表达式
 *   - C-4  CEL 解析嵌套深度有上限
 *   - B-1  traces 列表 limit 归一（负数不再等于「不限制」，非数字不 500）
 *   - B-6  证据引用只认**本轮**签发的 ID（历史里的旧 ID 不能复用）
 *   - B-7  取消信号已中止时 activity 不得继续执行节点
 *   - C-2  按 id 取知识文档（租户隔离）
 *   - C-3  出网直连分支不跟随重定向
 *   - A-2/C-7  Helm 渲染出的清单带生产口径环境变量与 worker 安全上下文
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MCP_ASSERTION_PARAM,
  MCP_INTERNAL_ASSERTION_AUDIENCE,
  SqliteMetadataStore,
  storeReplayGuard,
  signMcpAssertion,
  type EvidenceRecord,
  type Identity,
  type KnowledgeDoc,
  type TraceRecord,
  config,
} from '../packages/platform-core/src/index.js';
import { startMcpHttpServer } from '../packages/mcp-hub/src/server-base.js';
import { PolicyEngine, type Policy } from '../packages/gateway/src/policy/engine.js';
import { CelEngine } from '../packages/gateway/src/policy/cel.js';
import { egressFetch } from '../packages/gateway/src/llm/egress.js';
import { verifyAnswerCitations } from '../packages/agent-core/src/evidence.js';
import { HitlManager } from '../packages/agent-core/src/index.js';
import { InMemoryWorkflowConcurrencyPort, WorkflowRuntime, type WorkflowDefinition } from '@eap/workflow-core';
import { createWorkflowActivities } from '../packages/workflow-worker/src/activities.js';
import { mutableConfig } from './helpers/mutable-config.js';

const cfg = mutableConfig(config);

const identity: Identity = {
  tenantId: 't-1',
  userId: 'u-1',
  role: 'employee',
  deptId: 'd-1',
  sensitivity: 'internal',
  scopes: [],
  claims: {},
};

// ── A-1：MCP 身份断言可被批量数组绕过 ─────────────────────────────

describe('A-1 内部 MCP：JSON-RPC 批量数组不能绕过身份断言', () => {
  const SECRET = 'internal-shared-secret-0123456789abcdef';
  const AUDIENCE = MCP_INTERNAL_ASSERTION_AUDIENCE;
  const FORGED_CTX = { tenant_id: 't-victim', user_id: 'u-victim', role: 'admin', dept_id: 'dept-secret' };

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
    close = undefined;
    await store.close();
  });

  async function startServer(): Promise<void> {
    const handle = await startMcpHttpServer({
      name: 'audit-test',
      version: '1.0.0',
      port: 0,
      host: '127.0.0.1',
      tools: [
        {
          name: 'echo',
          description: '回显参数',
          handler: (args: Record<string, unknown>) => {
            received.push(args);
            return { content: [{ type: 'text', text: JSON.stringify(args) }] };
          },
        },
      ],
      assertion: { secret: SECRET, audience: AUDIENCE, replayGuard: storeReplayGuard(store) },
    });
    close = async () => new Promise<void>((resolve) => handle.close(() => resolve()));
    url = `http://127.0.0.1:${(handle.address() as AddressInfo).port}/mcp`;
  }

  const post = (body: unknown) =>
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify(body),
    });

  it('单条无断言 → 401；批量 [tools/call] 同样 401 且工具未执行', async () => {
    await startServer();
    const call = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'echo', arguments: { query: 'hi', __ctx: FORGED_CTX } },
    };

    const single = await post(call);
    expect(single.status).toBe(401);

    const batch = await post([call]);
    expect(batch.status).toBe(401);
    expect(received).toHaveLength(0);
  });

  it('批量路径带合法断言 → 成功，且工具看到的身份来自断言（伪造明文被覆盖）', async () => {
    await startServer();
    const assertion = await signMcpAssertion(
      {
        tenantId: identity.tenantId,
        userId: identity.userId,
        role: identity.role,
        deptId: identity.deptId,
        deptIds: [identity.deptId],
        sensitivity: identity.sensitivity,
        missingAttributes: [],
      },
      { audience: AUDIENCE, secret: SECRET, ttlSeconds: 60 },
    );
    const call = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'echo',
        arguments: { query: 'hi', __ctx: FORGED_CTX, [MCP_ASSERTION_PARAM]: assertion },
      },
    };

    const res = await post([call]);
    expect(res.status).toBe(200);
    expect(received).toHaveLength(1);
    const ctx = (received[0]!.__ctx ?? received[0]!.ctx) as Record<string, unknown>;
    expect(ctx.tenant_id).toBe(identity.tenantId);
    expect(ctx.role).toBe(identity.role);
    expect(ctx.dept_id).toBe(identity.deptId);
    expect(received[0]![MCP_ASSERTION_PARAM]).toBeUndefined();
  });
});

// ── A-3 / C-4：策略 deny fail-closed 与 CEL 深度 ───────────────────

describe('A-3 策略引擎：deny 规则条件求值失败必须 fail-closed', () => {
  const brokenDeny: Policy = {
    id: 'broken-deny',
    effect: 'deny',
    enabled: true,
    action: { service: 'llm', operation: 'chat' },
    condition: 'principal.role ==', // 语法不完整 → 无法编译
  };

  it('条件无法编译的 deny 仍按命中拒绝（以前按「不命中」静默放行）', () => {
    const engine = new PolicyEngine();
    const d = engine.evaluate({ identity, service: 'llm', operation: 'chat', model: 'smart-model' }, [brokenDeny]);
    expect(d.allowed).toBe(false);
    expect(d.effect).toBe('deny');
    expect(d.matched).toContain('broken-deny');
    expect(d.reason).toContain('条件求值失败');
  });

  it('写入前校验：validate() 能指出无法编译的策略条件', () => {
    const engine = new PolicyEngine();
    const issues = engine.validate([brokenDeny]);
    expect(issues).toHaveLength(1);
    expect(issues[0]!.id).toBe('broken-deny');
  });

  it('allow 策略条件求值失败仍按不命中（不误放行）', () => {
    const brokenAllow: Policy = { ...brokenDeny, id: 'broken-allow', effect: 'allow' };
    const engine = new PolicyEngine();
    const strict = cfg.policy.defaultDecision;
    cfg.policy.defaultDecision = 'enforce';
    try {
      const d = engine.evaluate({ identity, service: 'llm', operation: 'chat' }, [brokenAllow]);
      expect(d.allowed).toBe(false);
      expect(d.effect).toBe('default');
    } finally {
      cfg.policy.defaultDecision = strict;
    }
  });
});

describe('C-4 CEL 解析嵌套深度有上限', () => {
  it('深层嵌套表达式被拒，而不是打爆调用栈', () => {
    const cel = new CelEngine();
    const expr = '('.repeat(200) + 'true' + ')'.repeat(200);
    expect(() => cel.compile(expr)).toThrow(/嵌套过深/);
  });

  it('正常深度的表达式仍可编译', () => {
    const cel = new CelEngine();
    expect(() => cel.compile("principal.role == 'employee'")).not.toThrow();
  });
});

// ── B-1：traces 列表 limit 归一 ────────────────────────────────────

describe('B-1 traces 列表 limit 归一', () => {
  let store: SqliteMetadataStore;

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
    const trace: TraceRecord = {
      traceId: 'tr-1',
      tenantId: 't-1',
      userId: 'u-1',
      name: 'llm',
      ts: '2026-12-16T00:00:00.000Z',
      promptTokens: 1,
      completionTokens: 1,
      costUsd: 0,
      metadata: {},
    };
    await store.appendTrace(trace);
  });

  afterEach(async () => {
    await store.close();
  });

  it('limit=-1 归一为 0 条（SQLite 负数 LIMIT 原本等于不限制 → 整表导出）', async () => {
    expect(await store.listTraces({ tenantId: 't-1', limit: -1 })).toHaveLength(0);
  });

  it('limit=NaN / 小数不抛错（以前 SQLite datatype mismatch → 500）', async () => {
    await expect(store.listTraces({ tenantId: 't-1', limit: Number.NaN })).resolves.toHaveLength(1);
    await expect(store.listTraces({ tenantId: 't-1', limit: 1.5 })).resolves.toHaveLength(1);
  });

  it('正常 limit 仍按条数截断', async () => {
    expect(await store.listTraces({ tenantId: 't-1', limit: 1 })).toHaveLength(1);
  });
});

// ── B-6：证据只认本轮签发 ─────────────────────────────────────────

describe('B-6 证据引用只认本轮签发的 ID', () => {
  let store: SqliteMetadataStore;
  const doc: KnowledgeDoc = {
    id: 'doc-1',
    tenantId: identity.tenantId,
    deptId: identity.deptId,
    title: '员工手册',
    content: '年假规则',
    sensitivity: 'internal',
    ownerId: identity.userId,
    updatedAt: '2026-12-16T00:00:00.000Z',
  };
  const record: EvidenceRecord = {
    id: 'ev-old-1',
    tenantId: identity.tenantId,
    userId: identity.userId,
    sessionId: 's-1',
    docId: 'doc-1',
    docTitle: '员工手册',
    contentHash: 'hash-1',
    snippet: '年假规则',
    knowledgeVersion: doc.updatedAt,
    scope: `${identity.tenantId}|${identity.deptId}|internal`,
    createdAt: '2026-12-16T00:00:00.000Z',
  };
  const answer = '年假 5 天。\n\n依据 evidence:ev-old-1';

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
    await store.upsertKnowledgeDoc(doc);
    await store.createEvidence(record);
  });

  afterEach(async () => {
    await store.close();
  });

  it('同会话旧 ID 不在本轮集合里 → 判无效（以前会判「引用有效」）', async () => {
    const v = await verifyAnswerCitations({
      answer,
      store,
      identity,
      sessionId: 's-1',
      allowedEvidenceIds: new Set<string>(),
    });
    expect(v.citations[0]!.valid).toBe(false);
    expect(v.citations[0]!.reason).toBe('not_issued_this_turn');
  });

  it('本轮签发过的 ID → 引用有效', async () => {
    const v = await verifyAnswerCitations({
      answer,
      store,
      identity,
      sessionId: 's-1',
      allowedEvidenceIds: new Set(['ev-old-1']),
    });
    expect(v.citations[0]!.valid).toBe(true);
  });
});

// ── B-7：取消信号已中止时 activity 不得执行节点 ────────────────────

describe('B-7 activity 取消信号已中止时不执行节点', () => {
  let store: SqliteMetadataStore;

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
    await store.upsertTenant({
      id: identity.tenantId,
      name: '测试租户',
      models: ['smart-model'],
      tools: [],
      knowledgeBases: [],
      monthlyBudgetUsd: 0,
      monthlyTokenBudget: 0,
      enabled: true,
    });
    await store.upsertWorkflow({
      id: 'wf-1',
      tenantId: identity.tenantId,
      ownerId: identity.userId,
      name: '取消竞态',
      visibility: 'private',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  });

  afterEach(async () => {
    await store.close();
  });

  it('已中止的 cancellationSignal ⇒ 节点判 run_cancelled，模型调用一次都没发生', async () => {
    const definition: WorkflowDefinition = {
      schemaVersion: 1,
      name: '取消竞态',
      nodes: [
        { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
        { id: 'call', type: 'llm', implVersion: 1, config: { model: 'smart-model', userPrompt: '回答' } },
        { id: 'done', type: 'output', implVersion: 1, config: { fields: {} } },
      ],
      edges: [
        { id: 'e-1', source: 'start', target: 'call' },
        { id: 'e-2', source: 'call', target: 'done' },
      ],
    };
    const runtime = new WorkflowRuntime({ store });
    const chat = vi.fn().mockResolvedValue({ content: '不该被调用', toolCalls: [] });
    const runner = createWorkflowActivities({
      store,
      runtime,
      gateway: { listTools: vi.fn().mockResolvedValue([]), chat } as never,
      hitl: new HitlManager(store),
      concurrency: new InMemoryWorkflowConcurrencyPort(),
      executionContextForRun: async () => ({ identity, accessToken: 'test-token' }),
      activityContext: { cancellationSignal: AbortSignal.abort(), heartbeat: () => undefined },
    } as never);

    const run = await runtime.start({
      tenantId: identity.tenantId,
      workflowId: 'wf-1',
      workflowVersion: 1,
      initiatorId: identity.userId,
      identitySnapshot: { role: identity.role, deptId: identity.deptId, sensitivity: identity.sensitivity, scopes: [] },
      input: {},
      mode: 'debug',
      definition,
      definitionChecksum: 'v1',
      resources: { models: ['smart-model'], tools: [], knowledgeScopes: [] },
    });
    const args = { tenantId: run.tenantId, runId: run.id };
    await runner.begin(args);
    const outcome = await runner.execute({ ...args, nodeId: 'call' });

    expect(outcome.kind).toBe('failed');
    expect((outcome as { code?: string }).code).toBe('run_cancelled');
    expect(chat).not.toHaveBeenCalled();
  });
});

// ── C-2：按 id 取知识文档 ─────────────────────────────────────────

describe('C-2 按 id 取知识文档（租户隔离）', () => {
  let store: SqliteMetadataStore;

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
    await store.upsertKnowledgeDoc({
      id: 'doc-1',
      tenantId: 't-1',
      deptId: 'd-1',
      title: '员工手册',
      content: '正文',
      sensitivity: 'internal',
      ownerId: 'u-1',
      updatedAt: '2026-12-16T00:00:00.000Z',
    });
  });

  afterEach(async () => {
    await store.close();
  });

  it('同租户按 id 命中；别的租户取不到', async () => {
    const hit = await store.getKnowledgeDoc('t-1', 'doc-1');
    expect(hit?.title).toBe('员工手册');
    expect(await store.getKnowledgeDoc('t-2', 'doc-1')).toBeUndefined();
    expect(await store.getKnowledgeDoc('t-1', 'doc-missing')).toBeUndefined();
  });
});

// ── C-3：出网直连不跟随重定向 ─────────────────────────────────────

describe('C-3 出网直连分支不跟随重定向', () => {
  const servers: Server[] = [];
  const prevProxy = () => config.gateway.egressProxyUrl;

  const listen = (handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<number> =>
    new Promise((resolve) => {
      const server = createServer(handler);
      servers.push(server);
      server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
    });

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('302 原样返回，重定向目标未被访问', async () => {
    let targetHits = 0;
    const targetPort = await listen((_req, res) => {
      targetHits += 1;
      res.writeHead(200);
      res.end('internal-secret');
    });
    const originPort = await listen((_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${targetPort}/secret` });
      res.end();
    });

    const before = prevProxy();
    cfg.gateway.egressProxyUrl = '';
    try {
      const res = await egressFetch(`http://127.0.0.1:${originPort}/start`);
      expect(res.status).toBe(302);
      expect(targetHits).toBe(0);
    } finally {
      cfg.gateway.egressProxyUrl = before;
    }
  });
});

// ── A-2 / C-7：Helm 渲染产物带生产口径与 worker 安全上下文 ─────────

describe('A-2 / C-7 Helm 渲染产物', () => {
  const hasHelm = (() => {
    try {
      execFileSync('helm', ['version'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  })();

  it.skipIf(!hasHelm)('应用容器带 EAP_ENVIRONMENT=production 与断言密钥文件，worker 有安全上下文', () => {
    const rendered = execFileSync('helm', ['template', 'eap', 'deploy/helm'], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    // EAP_ENVIRONMENT：gateway / agent-core / mcp-hub / worker 四处
    expect(rendered).toMatch(/name: EAP_ENVIRONMENT\s+value: "production"/);
    expect((rendered.match(/name: EAP_ENVIRONMENT/g) ?? []).length).toBeGreaterThanOrEqual(4);
    // 内部 MCP 断言密钥文件路径
    expect((rendered.match(/name: MCP_INTERNAL_ASSERTION_KEYS_FILE/g) ?? []).length).toBeGreaterThanOrEqual(4);
    // worker Deployment 有 Pod 级与容器级 securityContext
    const workerDoc = rendered
      .split('\n---\n')
      .find((doc) => doc.includes('name: workflow-worker'));
    expect(workerDoc).toBeDefined();
    expect(workerDoc).toMatch(/runAsNonRoot:\s*true/);
    // 就绪探针指向 /readyz（依赖可用性）
    expect((rendered.match(/path: \/readyz/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });
});
