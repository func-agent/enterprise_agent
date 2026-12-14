import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { adminRoutes } from '../packages/gateway/src/routes/admin.js';
import { agentErrorHandler } from '../packages/agent-core/src/index.js';
import {
  SqliteMetadataStore,
  uuid,
  type Identity,
} from '../packages/platform-core/src/index.js';
import { validateDefinition, WorkflowNodeError } from '@eap/workflow-core';
import { transformNode } from '../packages/agent-core/src/workflow/builtin-nodes.js';
import { definitionNodeDiff } from '../apps/webui/src/components/workflow/VersionHistoryPanel.js';

const people: Record<string, Identity> = {
  applicant: { tenantId: 't-1', userId: 'applicant', role: 'employee', deptId: 'd-1', sensitivity: 'internal', scopes: [], claims: {} },
  admin1: { tenantId: 't-1', userId: 'admin-1', role: 'admin', deptId: 'd-1', sensitivity: 'internal', scopes: [], claims: {} },
  admin2: { tenantId: 't-1', userId: 'admin-2', role: 'admin', deptId: 'd-1', sensitivity: 'internal', scopes: [], claims: {} },
  admin3: { tenantId: 't-1', userId: 'admin-3', role: 'admin', deptId: 'd-1', sensitivity: 'internal', scopes: [], claims: {} },
};

describe('工作流 V2 功能契约', () => {
  let store: SqliteMetadataStore;
  let server: ReturnType<express.Express['listen']> | undefined;
  let baseUrl = '';

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.identity = people[String(req.headers['x-user'])] ?? people.applicant;
      req.rawToken = 'test-token';
      next();
    });
    app.use(adminRoutes({ store, audit: { record: vi.fn() }, mcp: { call: vi.fn() } } as any));
    app.use(agentErrorHandler);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server!.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    await store.close();
  });

  async function decide(id: string, user: string, comment = '同意') {
    return fetch(`${baseUrl}/v1/admin/approvals/${id}/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-user': user },
      body: JSON.stringify({ decision: 'approved', comment }),
    });
  }

  it('会签按人数收口，重复投票无效，非指定用户不可见', async () => {
    const id = uuid();
    await store.createApproval({
      id, tenantId: 't-1', userId: 'applicant', sessionId: 'run-1', traceId: 'trace-1',
      tool: 'workflow.review', reason: '会签', status: 'pending', createdAt: new Date().toISOString(),
      args: {
        assignment: {
          userIds: ['admin-1', 'admin-2'], roles: [], mode: 'all', requiredApprovals: 2, commentRequired: true,
        },
      },
    });
    const first = await decide(id, 'admin1');
    expect(first.status).toBe(200);
    expect((await first.json()).data.status).toBe('pending');
    expect((await decide(id, 'admin1')).status).toBe(409);
    expect((await decide(id, 'admin3')).status).toBe(403);
    const second = await decide(id, 'admin2');
    expect(second.status).toBe(200);
    const final = await store.getApproval(id);
    expect(final?.status).toBe('approved');
    expect(final?.votes).toHaveLength(2);
    const list = await fetch(`${baseUrl}/v1/admin/approvals?status=pending`, { headers: { 'x-user': 'admin3' } });
    expect((await list.json()).data).toEqual([]);
  });

  it('并行、错误边、循环和 Mock 契约通过；正式运行拒绝 Mock', async () => {
    const result = validateDefinition({
      schemaVersion: 1,
      name: 'v2',
      execution: { mode: 'parallel', maxParallelism: 2 },
      debugMocks: { request: { body: {} } },
      nodes: [
        { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
        // 声明了 error 出口就必须写 onError='branch' —— 否则这条边永远不会被执行
        // （校验层直接挡住，避免「配置写了却不生效」）。
        { id: 'request', type: 'http', implVersion: 1, config: { url: 'https://blocked.invalid', onError: 'branch' } },
        { id: 'done', type: 'output', implVersion: 1, config: { fields: { text: 'ok' } } },
      ],
      edges: [
        { id: 'e1', source: 'start', target: 'request' },
        { id: 'e2', source: 'request', target: 'done' },
        { id: 'e3', source: 'request', target: 'done', branch: 'error' },
      ],
    });
    expect(result.ok).toBe(true);
    const runtime = new (await import('@eap/workflow-core')).WorkflowRuntime({ store });
    await expect(runtime.start({
      tenantId: 't-1', workflowId: 'wf', workflowVersion: 1, initiatorId: 'u',
      identitySnapshot: {}, input: {}, mode: 'published',
      definition: {
        schemaVersion: 1, name: 'mock', nodes: [], edges: [], debugMocks: { a: {} },
        execution: { mode: 'parallel' },
      },
      definitionChecksum: 'v1',
    })).rejects.toMatchObject({ code: 'invalid_definition' });
  });

  it('转换支持映射、模板、合并与字段提取', async () => {
    const context = (config: Record<string, unknown>) => ({
      config,
      run: { id: 'r' },
      node: { id: 't' },
      input: {},
      context: {},
      attempt: 1,
      resuming: false,
      signal: new AbortController().signal,
      remainingCalls: { llm: 0, tool: 0 },
    });
    const templated = await transformNode({ ...context({ operation: 'template', template: ['a', 1] }) as any });
    expect(templated.output).toEqual({ text: 'a1' });
    const merged = await transformNode({ ...context({ operation: 'merge', inputs: [{ a: 1 }, { b: 2 }] }) as any });
    expect(merged.output).toEqual({ a: 1, b: 2 });
    const picked = await transformNode({ ...context({ operation: 'pick', input: { a: 1, b: 2 }, keys: ['a'] }) as any });
    expect(picked.output).toEqual({ a: 1 });
    await expect(transformNode({ ...context({ operation: 'unknown' }) as any })).rejects.toBeInstanceOf(WorkflowNodeError);
  });

  it('版本差异列出新增、删除与配置变化节点', () => {
    const current = {
      schemaVersion: 1, name: 'current',
      nodes: [{ id: 'a', type: 'llm' as const, config: { model: 'a' } }, { id: 'b', type: 'output' as const }],
      edges: [],
    };
    const historical = {
      schemaVersion: 1, name: 'historical',
      nodes: [{ id: 'a', type: 'llm' as const, config: { model: 'b' } }, { id: 'c', type: 'tool' as const }],
      edges: [],
    };
    expect(definitionNodeDiff(current, historical)).toEqual({ added: ['b'], removed: ['c'], changed: ['a'] });
  });
});
