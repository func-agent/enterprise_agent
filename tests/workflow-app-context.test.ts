/**
 * **工作流运行的应用上下文（`workflow_runs.app_id`，迁移 0011）回归**。
 *
 * 为什么要有：节点提示按 `execution.appId` 过滤技能（`nodes.ts` 的 `skillVisibleForApp`），
 * 但此前执行上下文永远没有 `appId` —— 应用级绑定的技能在工作流里永远不可见。
 * 这条用例守住三件事：
 *   ① 迁移 0011 自包含且与两端 `init()` 补列一致；
 *   ② 运行记录持久化 `appId`（SQLite 读写往返 + 无 appId 时为 undefined）；
 *   ③ `WorkflowTokenExchanger.forRun` 把运行上的 `appId` 带进执行上下文。
 */
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  SqliteMetadataStore,
  uuid,
  type WorkflowRecord,
  type WorkflowRunRecord,
} from '@eap/platform-core';
import { WorkflowTokenExchanger } from '../packages/agent-core/src/workflow/token-exchange.js';
import { WorkflowRuntime } from '@eap/workflow-core';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NOW = '2026-12-24T00:00:00.000Z';

function workflowRecord(id: string, tenantId = 't-1'): WorkflowRecord {
  return {
    id,
    tenantId,
    ownerId: 'u-owner',
    name: '应用上下文测试',
    description: 'workflow appId',
    visibility: 'private',
    currentDraftVersion: 1,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function runRecord(id: string, workflowId: string, appId?: string): WorkflowRunRecord {
  return {
    id,
    tenantId: 't-1',
    workflowId,
    workflowVersion: 1,
    initiatorId: 'u-owner',
    ...(appId ? { appId } : {}),
    identitySnapshot: { tenantId: 't-1', role: 'employee', deptId: 'dept-general', sensitivity: 'internal' },
    input: {},
    mode: 'debug',
    status: 'queued',
    definitionSnapshot: { schemaVersion: 1, name: 'x', nodes: [], edges: [] },
    definitionChecksum: 'ck',
    traceId: 'trace-1',
    lockVersion: 0,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

const SIMPLE_DEFINITION = {
  schemaVersion: 1,
  name: '应用上下文测试',
  nodes: [
    { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
    { id: 'done', type: 'output', implVersion: 1, config: { fields: { reply: 'ok' } } },
  ],
  edges: [{ id: 'e1', source: 'start', target: 'done' }],
};

describe('迁移 0011（workflow_runs.app_id）', () => {
  it('两端 SQL 一致，且与 init() 的补列逐字对得上（含自包含）', async () => {
    const sqlite = await import('../packages/platform-core/src/store/migrations/0011_workflow_run_app_id/sqlite.js');
    const postgres = await import('../packages/platform-core/src/store/migrations/0011_workflow_run_app_id/postgres.js');
    expect(sqlite.SQL.replace(/ADD COLUMN IF NOT EXISTS/i, 'ADD COLUMN').replace(/\s+/g, ' ').trim())
      .toBe('ALTER TABLE workflow_runs ADD COLUMN app_id TEXT;');
    expect(postgres.SQL.replace(/\s+/g, ' ').trim()).toBe('ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS app_id TEXT;');
    const metadata = await readFile(resolve(ROOT, 'packages/platform-core/src/store/metadata.ts'), 'utf8');
    const pg = await readFile(resolve(ROOT, 'packages/platform-core/src/store/pg.ts'), 'utf8');
    expect(metadata).toContain("this.addColumnIfMissing('workflow_runs', 'app_id', 'TEXT')");
    expect(pg).toContain("await addColumn('workflow_runs', 'app_id', 'TEXT')");
    for (const name of ['sqlite.ts', 'postgres.ts', 'index.ts']) {
      const source = await readFile(resolve(ROOT, 'packages/platform-core/src/store/migrations/0011_workflow_run_app_id', name), 'utf8');
      expect(source).not.toMatch(/from '\.\.\/\.\.\//);
      expect(source).not.toMatch(/from '@eap\//);
    }
  });
});

describe('workflow_runs.app_id 存取与运行上下文', () => {
  it('SQLite：insert 带 appId 的运行并按原值读回；未传时为 undefined', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    const wfId = `wf-${uuid()}`;
    expect(await store.upsertWorkflow(workflowRecord(wfId))).toBe(true);
    const withApp = runRecord(`run-${uuid()}`, wfId, 'app-finance');
    const withoutApp = runRecord(`run-${uuid()}`, wfId);
    expect(await store.insertWorkflowRun(withApp)).toBe(true);
    expect(await store.insertWorkflowRun(withoutApp)).toBe(true);
    expect((await store.getWorkflowRun('t-1', withApp.id))?.appId).toBe('app-finance');
    expect((await store.getWorkflowRun('t-1', withoutApp.id))?.appId).toBeUndefined();
    await store.close();
  });

  it('WorkflowRuntime.start 接受 appId 并落到运行记录；非法 appId 被拒', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    const wfId = `wf-${uuid()}`;
    await store.upsertWorkflow(workflowRecord(wfId));
    const runtime = new WorkflowRuntime({ store });
    const base = {
      tenantId: 't-1',
      workflowId: wfId,
      workflowVersion: 1,
      initiatorId: 'u-owner',
      identitySnapshot: { tenantId: 't-1', role: 'employee', deptId: 'dept-general', sensitivity: 'internal' },
      input: {},
      mode: 'debug' as const,
      definition: SIMPLE_DEFINITION as never,
      definitionChecksum: 'ck',
    };
    // 非法 appId：空白 / 超长 → invalid_run_request
    await expect(runtime.start({ ...base, appId: '   ' })).rejects.toMatchObject({ code: 'invalid_run_request' });
    await expect(runtime.start({ ...base, appId: 'x'.repeat(65) })).rejects.toMatchObject({ code: 'invalid_run_request' });
    const run = await runtime.start({ ...base, appId: ' app-hr ' });
    expect(run.appId).toBe('app-hr');
    expect((await store.getWorkflowRun('t-1', run.id))?.appId).toBe('app-hr');
    await store.close();
  });

  it('WorkflowTokenExchanger.forRun 把运行上的 appId 带进执行上下文', async () => {
    const payload = Buffer.from(JSON.stringify({
      dept_id: 'dept-general', sensitivity: 'internal', tenant_id: 't-1', role: 'employee',
    })).toString('base64url');
    const fakeToken = `e30.${payload}.sig`;
    const exchanger = Object.create(WorkflowTokenExchanger.prototype) as WorkflowTokenExchanger;
    (exchanger as unknown as { exchange: (identity: unknown) => Promise<string> }).exchange = async () => fakeToken;
    const run = runRecord('run-ctx', 'wf-1', 'app-finance');
    const context = await exchanger.forRun(run);
    expect(context.appId).toBe('app-finance');
    const plain = await exchanger.forRun(runRecord('run-ctx-2', 'wf-1'));
    expect(plain.appId).toBeUndefined();
  });
});


describe('工作流触发器可观测性与手动触发', () => {
  it('列表合并 schedule 下次/最近触发；POST /:id/trigger 走 fireTriggerNow；停用 409', async () => {
    const express = (await import('express')).default;
    const { workflowTriggerRoutes } = await import('../packages/agent-core/src/workflow/trigger-routes.js');
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    const wfId = `wf-${uuid()}`;
    await store.upsertWorkflow({ ...workflowRecord(wfId), ownerId: 'u-owner' });
    const now = '2026-12-24T00:00:00.000Z';
    const trigger = {
      id: 'trg-1', tenantId: 't-1', workflowId: wfId, kind: 'schedule' as const, enabled: true,
      config: { cron: '0 9 * * *', timezone: 'UTC', identitySnapshot: { tenantId: 't-1', role: 'employee', deptId: 'dept-general', sensitivity: 'internal' } },
      temporalScheduleId: 'eap-trigger-trg-1', createdBy: 'u-owner', createdAt: now, updatedAt: now,
    };
    await store.upsertWorkflowTrigger(trigger);
    const calls: Array<{ op: string; id?: string; input?: unknown }> = [];
    const service = {
      syncTrigger: async () => undefined,
      removeTrigger: async () => undefined,
      triggerScheduleInfo: async (record: { id: string }) => {
        calls.push({ op: 'info', id: record.id });
        return { nextRunAt: '2026-12-25T09:00:00.000Z', lastTriggeredAt: '2026-12-24T09:00:00.000Z' };
      },
      fireTriggerNow: async (record: { id: string }, input?: Record<string, unknown>) => {
        calls.push({ op: 'fire', id: record.id, input });
        return 'manual-event-1';
      },
    };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const user = String(req.headers['x-test-user'] ?? 'owner');
      (req as unknown as { identity: unknown }).identity = user === 'owner'
        ? { tenantId: 't-1', userId: 'u-owner', role: 'employee', deptId: 'dept-general', sensitivity: 'internal', scopes: [], claims: {} }
        : { tenantId: 't-1', userId: 'u-other', role: 'employee', deptId: 'dept-general', sensitivity: 'internal', scopes: [], claims: {} };
      next();
    });
    app.use('/api/workflow-triggers', workflowTriggerRoutes({ store, service: service as never }));
    app.use((err: { status?: number; code?: string; message?: string }, _req: unknown, res: { status: (code: number) => { json: (body: unknown) => void } }, _next: unknown) => {
      res.status(err.status ?? 500).json({ error: err.code ?? 'error', message: err.message ?? '' });
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const call = (path: string, init: RequestInit = {}): Promise<Response> =>
      fetch(`${base}${path}`, { ...init, headers: { 'content-type': 'application/json', ...(init.headers ?? {}) } });
    try {
      // 属主看得到触发器，并带出 nextRunAt / lastTriggeredAt
      const list = (await (await call('/api/workflow-triggers?workflowId=' + wfId)).json()) as {
        data: Array<{ id: string; nextRunAt?: string; lastTriggeredAt?: string }>;
      };
      expect(list.data[0]).toMatchObject({
        id: 'trg-1', nextRunAt: '2026-12-25T09:00:00.000Z', lastTriggeredAt: '2026-12-24T09:00:00.000Z',
      });
      // 非属主看不到
      const other = (await (await call('/api/workflow-triggers?workflowId=' + wfId, { headers: { 'x-test-user': 'other' } })).json()) as { data: unknown[] };
      expect(other.data).toEqual([]);

      // 手动触发：传入 input 原样交给 service
      const fired = await call('/api/workflow-triggers/trg-1/trigger', {
        method: 'POST',
        body: JSON.stringify({ input: { hello: '世界' } }),
      });
      expect(fired.status).toBe(202);
      expect(((await fired.json()) as { data: { fired: boolean; eventId: string } }).data).toMatchObject({ fired: true, eventId: 'manual-event-1' });
      expect(calls.find((item) => item.op === 'fire')).toMatchObject({ id: 'trg-1', input: { hello: '世界' } });

      // 停用后拒绝手动触发（409 trigger_disabled）
      await store.upsertWorkflowTrigger({ ...trigger, enabled: false });
      const rejected = await call('/api/workflow-triggers/trg-1/trigger', { method: 'POST', body: '{}' });
      expect(rejected.status).toBe(409);
      expect(((await rejected.json()) as { error: string }).error).toBe('trigger_disabled');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await store.close();
    }
  });
});
