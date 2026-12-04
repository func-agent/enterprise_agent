import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { GatewayClient } from '../packages/agent-core/src/gateway-client.js';
import { AuditService } from '../packages/gateway/src/audit/service.js';
import { chatRoutes } from '../packages/gateway/src/routes/chat.js';
import {
  parseWorkflowAuditContext,
  workflowContextFromHeaders,
} from '../packages/gateway/src/routes/workflow-context.js';
import { SqliteMetadataStore, type Identity } from '../packages/platform-core/src/index.js';

const identity: Identity = {
  tenantId: 't-1', userId: 'u-1', role: 'employee', deptId: 'd-1',
  sensitivity: 'internal', scopes: [], claims: {},
};

describe('B 阶段网关工作流审计上下文', () => {
  let store: SqliteMetadataStore;

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
  });

  afterEach(async () => {
    await store.close();
  });

  it('接受完整的 run/node 标识并拒绝缺失、换行和数组输入', () => {
    expect(workflowContextFromHeaders({
      'x-eap-workflow-id': 'wf-1',
      'x-eap-workflow-run': 'run:1',
      'x-eap-workflow-node': 'node.1',
    })).toEqual({ workflowId: 'wf-1', runId: 'run:1', nodeId: 'node.1' });
    expect(parseWorkflowAuditContext({})).toBeUndefined();
    expect(() => parseWorkflowAuditContext({ workflowId: 'wf-1', runId: 'run-1' })).toThrow(TypeError);
    expect(() => parseWorkflowAuditContext({ workflowId: 'wf-1', runId: 'run-1\nforged', nodeId: 'n-1' })).toThrow(TypeError);
    expect(() => parseWorkflowAuditContext({ workflowId: ['wf-1'], runId: 'run-1', nodeId: 'n-1' })).toThrow(TypeError);
  });

  it('Chat 只在服务端租户目录内应用请求的工具子集', async () => {
    const catalog = ['read', 'write'].map((name) => ({
      name, description: name, serverId: 'mcp', inputSchema: { type: 'object' as const },
      requiresConfirmation: name === 'write', readOnly: name === 'read', sensitivity: 'internal' as const,
    }));
    const routed: string[][] = [];
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.identity = identity; next(); });
    app.use(chatRoutes({
      mcp: { catalog: async () => catalog },
      router: {
        chat: async (request: { tools?: typeof catalog }) => {
          routed.push((request.tools ?? []).map((tool) => tool.name));
          return {
            id: 'chat-1', model: 'smart-model', content: 'ok', toolCalls: [],
            promptTokens: 1, completionTokens: 1, costUsd: 0, provider: 'mock',
            realModel: 'smart-model', traceId: 'trace-1', failover: [],
          };
        },
      },
      guardrails: { maskStructured: (value: unknown) => ({ value }) },
      audit: { record: async () => undefined },
      tracing: { record: async () => undefined },
    } as never));
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`;
    try {
      const call = (tools: unknown) => fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'smart-model', messages: [{ role: 'user', content: 'hi' }], tools }),
      });
      const selected = await call([
        { type: 'function', function: { name: 'read', parameters: { type: 'object' } } },
        { type: 'function', function: { name: 'not-in-catalog' } },
      ]);
      expect(selected.status).toBe(200);
      expect(routed.at(-1)).toEqual(['read']);
      expect((await call([])).status).toBe(200);
      expect(routed.at(-1)).toEqual([]);
      const malformed = await call('read');
      expect(malformed.status).toBe(400);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('LLM/工具审计 detail 写入三个关联字段，业务 detail 不能覆盖它们', async () => {
    const objects = { put: vi.fn().mockResolvedValue(undefined) };
    const audit = new AuditService(store, objects as any);
    await audit.record({
      kind: 'tool', identity, traceId: 'trace-1', status: 'ok',
      workflow: { workflowId: 'wf-1', runId: 'run-1', nodeId: 'node-1' },
      detail: { runId: 'spoofed', operation: 'read' },
    });
    const events = await store.listAudit({ tenantId: 't-1' });
    expect(events).toHaveLength(1);
    expect(events[0].detail).toEqual({
      workflowId: 'wf-1', runId: 'run-1', nodeId: 'node-1', operation: 'read',
    });
  });

  it('真实 HTTP 请求把上下文写入 Chat header 与 MCP body', async () => {
    const requests: Array<{ path?: string; headers: unknown; body: any }> = [];
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        requests.push({ path: req.url, headers: req.headers, body: JSON.parse(raw) });
        res.writeHead(200, { 'content-type': 'application/json' });
        if (req.url === '/v1/chat/completions') {
          res.end(JSON.stringify({
            choices: [{ message: { content: 'ok' } }],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
            eap: { trace_id: 'trace-1' },
          }));
        } else {
          res.end(JSON.stringify({ ok: true, content: 'done', trace_id: 'trace-1' }));
        }
      });
    });
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    try {
      const client = new GatewayClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      const workflow = { workflowId: 'wf-1', runId: 'run-1', nodeId: 'node-1' };
      await client.chat('token-1', {
        model: 'smart-model', messages: [{ role: 'user', content: 'hi' }],
        sessionId: 'run-1', workflow,
      });
      await client.callTool('token-1', {
        serverId: 'mcp', tool: 'read', args: {}, traceId: 'trace-1', sessionId: 'run-1', workflow,
      });
      expect(requests[0].headers).toMatchObject({
        'x-eap-workflow-id': 'wf-1', 'x-eap-workflow-run': 'run-1', 'x-eap-workflow-node': 'node-1',
      });
      expect(requests[1].body).toMatchObject({
        workflow_id: 'wf-1', workflow_run_id: 'run-1', workflow_node_id: 'node-1',
        trace_id: 'trace-1', session_id: 'run-1',
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('模型工具参数非法时明确失败，不静默替换为空对象', async () => {
    let argumentsJson = '{"question":';
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: {
          content: '', tool_calls: [{ id: 'call-1', function: { name: 'read', arguments: argumentsJson } }],
        } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }));
    });
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    try {
      const client = new GatewayClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      const input = { model: 'smart-model', messages: [{ role: 'user', content: 'hi' }] };
      for (const invalid of ['{"question":', '[]', '"text"']) {
        argumentsJson = invalid;
        await expect(client.chat('token-1', input)).rejects.toMatchObject({
          name: 'GatewayRequestError', status: 502, code: 'invalid_tool_arguments',
        });
      }
      argumentsJson = '';
      await expect(client.chat('token-1', input)).resolves.toMatchObject({
        toolCalls: [{ arguments: {} }],
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('MCP 返回非治理 401 响应时抛出带状态的 GatewayRequestError', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
    });
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    try {
      const client = new GatewayClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      await expect(client.callTool('expired-token', {
        serverId: 'mcp', tool: 'write', args: {}, traceId: 'trace-1', sessionId: 'run-1',
      })).rejects.toMatchObject({ name: 'GatewayRequestError', status: 401 });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
