/**
 * 阶段 D 第三步：模板市场。
 *
 * 覆盖三层：
 * 1. 槽位抽取与绑定（领域逻辑）；
 * 2. 模板的跨租户边界 —— 平台模板是唯一的跨租户载体，里面不能带租户资源；
 * 3. 安装语义 —— 装到新草稿、升级只生成新草稿、绑定不全一律拒。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import {
  HitlManager,
  WorkflowEventBroker,
  TemporalWorkflowService,
  agentErrorHandler,
  extractTemplateDefinition,
  runRoutes,
  workflowRoutes,
  workflowRunRoutes,
  workflowTemplateRoutes,
  type WorkflowGatewayPort,
} from '../packages/agent-core/src/index.js';
import { SqliteMetadataStore, type Identity, type ToolSpec } from '../packages/platform-core/src/index.js';
import { validateDefinition, type WorkflowDefinition } from '@eap/workflow-core';
import { nodeConfig } from './helpers/node-config.js';

import { createTemporalClientStub } from './helpers/linear-workflow.js';

const users: Record<string, Identity> = {
  owner: { tenantId: 't-1', userId: 'u-owner', role: 'employee', deptId: 'd-1', sensitivity: 'internal', scopes: [], claims: {} },
  other: { tenantId: 't-1', userId: 'u-other', role: 'employee', deptId: 'd-1', sensitivity: 'internal', scopes: [], claims: {} },
  admin: { tenantId: 't-1', userId: 'u-admin', role: 'admin', deptId: 'd-1', sensitivity: 'internal', scopes: [], claims: {} },
  platform: { tenantId: 't-1', userId: 'u-platform', role: 'platform-admin', deptId: 'd-1', sensitivity: 'internal', scopes: [], claims: {} },
  // 另一个租户：租户模板不能被它枚举或安装。
  outsider: { tenantId: 't-2', userId: 'u-outsider', role: 'admin', deptId: 'd-9', sensitivity: 'internal', scopes: [], claims: {} },
};

function tool(name: string, confirmation = false): ToolSpec {
  return {
    name, description: name, inputSchema: { type: 'object' }, serverId: 'mcp',
    requiresConfirmation: confirmation, sensitivity: 'internal',
  };
}

/** 一个同时用到模型、知识与工具的定义 —— 三类资源都要被抽成槽位。 */
function richDefinition(): WorkflowDefinition {
  return {
    schemaVersion: 1,
    name: '带资源的流程',
    inputSchema: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] },
    nodes: [
      { id: 'start', type: 'input', implVersion: 1, config: { fields: ['question'] } },
      {
        id: 'kb', type: 'knowledge', implVersion: 1,
        config: { query: { $ref: 'input.question' }, topK: 3, knowledgeScope: 'd-1' },
      },
      {
        id: 'ask', type: 'llm', implVersion: 1,
        config: { model: 'smart-model', userPrompt: [{ $ref: 'nodes.kb.output.text' }], maxOutputTokens: 64 },
      },
      {
        id: 'act', type: 'agent', implVersion: 1,
        config: { model: 'smart-model', instruction: '查资料并汇报', maxIterations: 3, allowedTools: ['mcp/read'] },
      },
      {
        id: 'write', type: 'tool', implVersion: 1,
        config: { serverId: 'mcp', tool: 'write', args: { question: { $ref: 'input.question' } } },
      },
      {
        id: 'done', type: 'output', implVersion: 1,
        config: { fields: { text: { $ref: 'nodes.write.output.content' } } },
      },
    ],
    edges: [
      { id: 'e1', source: 'start', target: 'kb' },
      { id: 'e2', source: 'kb', target: 'ask' },
      { id: 'e3', source: 'ask', target: 'act' },
      { id: 'e4', source: 'act', target: 'write' },
      { id: 'e5', source: 'write', target: 'done' },
    ],
  };
}

describe('D-3 模板市场', () => {
  let store: SqliteMetadataStore;
  let service: TemporalWorkflowService;
  let events: WorkflowEventBroker;
  let server: ReturnType<express.Express['listen']>;
  let baseUrl: string;

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
    for (const tenant of [
      { id: 't-1', name: '租户一', models: ['smart-model'], tools: [], knowledgeBases: ['hr', 'd-1'], monthlyBudgetUsd: 100, monthlyTokenBudget: 100000, enabled: true },
      { id: 't-2', name: '租户二', models: [], tools: [], knowledgeBases: [], monthlyBudgetUsd: 100, monthlyTokenBudget: 100000, enabled: true },
    ]) {
      await store.upsertTenant(tenant);
    }
    await store.upsertVirtualModel({
      name: 'smart-model', description: '测试模型', targets: [], scenarios: [], enabled: true,
    });
    const gateway = {
      chat: vi.fn().mockResolvedValue({ content: 'ok', toolCalls: [], promptTokens: 1, completionTokens: 1, traceId: 't' }),
      callTool: vi.fn().mockResolvedValue({ ok: true, content: '已写入', traceId: 't', httpStatus: 200 }),
      listTools: vi.fn().mockResolvedValue([tool('read'), tool('write')]),
    };
    service = new TemporalWorkflowService({
      store,
      gateway: gateway as unknown as WorkflowGatewayPort as any,
      hitl: new HitlManager(store),
      client: createTemporalClientStub(),
    });
    events = new WorkflowEventBroker(store, { intervalMs: 20 });
    const app = express();
    app.use(express.json({ limit: '8mb' }));
    app.use((req, _res, next) => {
      const user = String(req.headers['x-test-user'] ?? 'owner');
      req.identity = users[user] ?? users.owner;
      req.rawToken = `token-${user}`;
      next();
    });
    app.use('/api/workflows', workflowRoutes({ store, service }));
    app.use('/api/workflows', workflowRunRoutes({ store, service }));
    app.use('/api/workflow-runs', runRoutes({ store, service, events }));
    app.use('/api/workflow-templates', workflowTemplateRoutes({ store, service }));
    app.use(agentErrorHandler);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    events.close();
    await service.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await store.close();
  });

  async function api(path: string, method = 'GET', user = 'owner', body?: unknown): Promise<Response> {
    return fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'x-test-user': user,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  /** 建流程 → 送审 → 管理员发布，返回工作流 id。 */
  async function publishedWorkflow(user = 'owner', definition = richDefinition()): Promise<string> {
    const created = await api('/api/workflows', 'POST', user, {
      name: '来源流程', visibility: 'tenant', definition,
    });
    expect(created.status).toBe(201);
    const id = (await created.json() as any).data.id;
    expect((await api(`/api/workflows/${id}/submit-review`, 'POST', user, {})).status).toBe(200);
    expect((await api(`/api/workflows/${id}/review`, 'POST', 'admin', { decision: 'approved' })).status).toBe(200);
    return id;
  }

  describe('槽位抽取与绑定', () => {
    it('模型、知识与工具全部被抽成槽位，模板里不残留租户物理资源', () => {
      const { definition, slots } = extractTemplateDefinition(richDefinition());
      // 三类资源各出一个槽位；llm 与 agent 共用同一模型 → 合并成一个槽位。
      expect(slots.map((slot) => slot.kind).sort()).toEqual(['knowledge', 'model', 'tool', 'tool']);
      expect(slots.filter((slot) => slot.kind === 'model')).toHaveLength(1);
      // 槽位信息里不能出现任何原始资源名。
      expect(JSON.stringify(slots)).not.toContain('smart-model');
      expect(JSON.stringify(slots)).not.toContain('mcp/read');
      // 定义里三类资源都变成了占位符。
      const nodes = new Map(definition.nodes.map((node) => [node.id, node.config]));
      expect(nodeConfig(nodes.get('ask')).model).toEqual({ $slot: 'model-1' });
      expect(nodeConfig(nodes.get('kb')).knowledgeScope).toEqual({ $slot: 'knowledge-1' });
      expect(nodeConfig(nodes.get('write')).serverId).toEqual({ $slot: 'tool-2' });
      expect(nodeConfig(nodes.get('write')).tool).toEqual({ $slot: 'tool-2' });
      expect((nodeConfig(nodes.get('act')).allowedTools as unknown[])[0]).toEqual({ $slot: 'tool-1' });
      // 模板定义在校验层是合法的（占位符放行）。
      expect(validateDefinition(definition, { allowTemplateSlots: true }).ok).toBe(true);
      // 但作为普通工作流定义就是非法的 —— 未绑定完不能发布或运行。
      const ordinary = validateDefinition(definition);
      expect(ordinary.ok).toBe(false);
      expect(ordinary.issues.map((issue) => issue.code)).toContain('template_slot_unbound');
    });
  });

  describe('模板目录与作用域', () => {
    it('目录只返回平台模板与本租户模板，跨租户租户模板既不可见也不可安装', async () => {
      const sourceId = await publishedWorkflow();
      const tenantTemplate = await api('/api/workflow-templates', 'POST', 'admin', {
        name: '租户模板', scope: 'tenant', workflowId: sourceId,
      });
      expect(tenantTemplate.status).toBe(201);
      const tenantTemplateId = (await tenantTemplate.json() as any).data.id;

      // 非管理员不能发模板。
      expect((await api('/api/workflow-templates', 'POST', 'owner', {
        name: '越权模板', scope: 'tenant', workflowId: sourceId,
      })).status).toBe(403);
      // 租户管理员不能发平台模板。
      expect((await api('/api/workflow-templates', 'POST', 'admin', {
        name: '越权平台模板', scope: 'platform', workflowId: sourceId,
      })).status).toBe(403);

      const platformTemplate = await api('/api/workflow-templates', 'POST', 'platform', {
        name: '平台模板', scope: 'platform', workflowId: sourceId,
      });
      expect(platformTemplate.status).toBe(201);
      const platformTemplateId = (await platformTemplate.json() as any).data.id;

      const catalog = await (await api('/api/workflow-templates')).json() as any;
      expect(catalog.data.map((item: any) => item.id).sort()).toEqual([platformTemplateId, tenantTemplateId].sort());
      // 另一个租户既看不到租户模板，也装不了。
      const outsiderCatalog = await (await api('/api/workflow-templates', 'GET', 'outsider')).json() as any;
      expect(outsiderCatalog.data.map((item: any) => item.id)).toEqual([platformTemplateId]);
      expect((await api(`/api/workflow-templates/${tenantTemplateId}`, 'GET', 'outsider')).status).toBe(404);
      expect((await api(`/api/workflow-templates/${tenantTemplateId}/install`, 'POST', 'outsider', {
        bindings: [], name: '越权安装',
      })).status).toBe(404);
    });

    it('初始模板版本写入失败时，残缺目录条目会被补偿下架', async () => {
      const sourceId = await publishedWorkflow();
      let templateId = '';
      vi.spyOn(store, 'upsertTenantWorkflowTemplateVersion').mockImplementationOnce(async (_tenantId, record) => {
        templateId = record.templateId;
        return false;
      });
      const response = await api('/api/workflow-templates', 'POST', 'admin', {
        name: '不能留下的残缺模板', scope: 'tenant', workflowId: sourceId,
      });
      expect(response.status).toBe(409);
      expect(templateId).not.toBe('');
      expect(await store.getWorkflowTemplate('t-1', templateId)).toBeUndefined();
    });

    it('模板来源必须是已发布版本，且不能拿别人的私有流程当模板', async () => {
      const created = await api('/api/workflows', 'POST', 'owner', {
        name: '未发布流程', visibility: 'tenant', definition: richDefinition(),
      });
      const draftId = (await created.json() as any).data.id;
      expect((await api('/api/workflow-templates', 'POST', 'admin', {
        name: '草稿模板', scope: 'tenant', workflowId: draftId,
      })).status).toBe(409);

      const otherPrivate = await api('/api/workflows', 'POST', 'other', {
        name: '他人私有', visibility: 'private', definition: richDefinition(),
      });
      const otherId = (await otherPrivate.json() as any).data.id;
      expect((await api('/api/workflow-templates', 'POST', 'admin', {
        name: '私有模板', scope: 'tenant', workflowId: otherId,
      })).status).toBe(403);
    });
  });

  describe('安装', () => {
    it('安装落到新草稿，绑定不全与越权绑定都被拒绝', async () => {
      const sourceId = await publishedWorkflow();
      const created = await api('/api/workflow-templates', 'POST', 'admin', {
        name: '租户模板', scope: 'tenant', workflowId: sourceId,
      });
      const templateId = (await created.json() as any).data.id;
      const published = await api(`/api/workflow-templates/${templateId}/publish`, 'POST', 'admin', {});
      expect(published.status).toBe(200);

      const detail = await (await api(`/api/workflow-templates/${templateId}`)).json() as any;
      const slots = detail.data.versions.at(-1).resourceSlots as any[];
      expect(slots.length).toBe(4);
      expect(slots.every((slot) => slot.name && slot.kind)).toBe(true);

      // 绑定不全 → 400，并把未绑定的槽位名报出来。
      const incomplete = await api(`/api/workflow-templates/${templateId}/install`, 'POST', 'owner', {
        name: '装出来的流程', bindings: [{ slot: slots[0].name, value: 'smart-model' }],
      });
      expect(incomplete.status).toBe(400);
      expect((await incomplete.json() as any).error).toBe('template_bindings_incomplete');

      // 未知槽位 → 400。
      const unknown = await api(`/api/workflow-templates/${templateId}/install`, 'POST', 'owner', {
        name: '装出来的流程', bindings: [...slots.map((slot) => ({ slot: slot.name, value: 'smart-model' })),
          { slot: 'model-999', value: 'x' }],
      });
      expect(unknown.status).toBe(400);
      expect((await unknown.json() as any).error).toBe('template_binding_unknown_slot');

      // 绑定到调用者无权使用的资源 → 403（模板不能替安装者授权）。
      const forbidden = await api(`/api/workflow-templates/${templateId}/install`, 'POST', 'owner', {
        name: '装出来的流程',
        bindings: slots.map((slot) => ({
          slot: slot.name,
          value: slot.kind === 'model' ? 'forbidden-model' : slot.kind === 'knowledge' ? 'd-1' : 'mcp/read',
        })),
      });
      expect(forbidden.status).toBe(403);
      expect((await forbidden.json() as any).error).toBe('resource_forbidden');

      // 绑定齐全 → 201，落到调用者名下的一份新草稿。
      const installed = await api(`/api/workflow-templates/${templateId}/install`, 'POST', 'owner', {
        name: '装出来的流程',
        bindings: slots.map((slot) => ({
          slot: slot.name,
          value: slot.kind === 'model' ? 'smart-model' : slot.kind === 'knowledge' ? 'd-1' : 'mcp/read',
        })),
      });
      expect(installed.status).toBe(201);
      const payload = await installed.json() as any;
      expect(payload.data.mode).toBe('install');
      expect(payload.data.workflow.visibility).toBe('private');
      expect(payload.data.workflow.ownerId).toBe('u-owner');
      // 来源信息落库：模板 id、模板版本与来源校验和。
      expect(payload.data.workflow.sourceTemplateId).toBe(templateId);
      expect(payload.data.workflow.sourceTemplateVersion).toBe(1);
      expect(payload.data.sourceChecksum).toBeTruthy();
      // 装出来的是草稿，不能直接发布。
      const version = await (await api(`/api/workflows/${payload.data.workflow.id}/versions/1`)).json() as any;
      expect(version.data.status).toBe('draft');
      // 装出来的定义里已经没有占位符。
      const definition = version.data.definition as WorkflowDefinition;
      expect(definition.name).toBe('装出来的流程');
      const config = new Map(definition.nodes.map((node) => [node.id, node.config]));
      expect(nodeConfig(config.get('ask')).model).toBe('smart-model');
      expect(nodeConfig(config.get('write')).serverId).toBe('mcp');
      expect(nodeConfig(config.get('write')).tool).toBe('read');
      expect((nodeConfig(config.get('act')).allowedTools as unknown[])[0]).toBe('mcp/read');
    });

    it('升级只生成新草稿，已发布版本与运行不受影响', async () => {
      const sourceId = await publishedWorkflow();
      const created = await api('/api/workflow-templates', 'POST', 'admin', {
        name: '租户模板', scope: 'tenant', workflowId: sourceId,
      });
      const templateId = (await created.json() as any).data.id;
      await api(`/api/workflow-templates/${templateId}/publish`, 'POST', 'admin', {});
      const detail = await (await api(`/api/workflow-templates/${templateId}`)).json() as any;
      const slots = detail.data.versions.at(-1).resourceSlots as any[];
      const bindings = slots.map((slot) => ({
        slot: slot.name,
        value: slot.kind === 'model' ? 'smart-model' : slot.kind === 'knowledge' ? 'd-1' : 'mcp/read',
      }));

      // 先装一份出来，再在它上面升级。
      const installed = await api(`/api/workflow-templates/${templateId}/install`, 'POST', 'owner', {
        name: '被升级的流程', bindings,
      });
      expect(installed.status).toBe(201);
      const workflowId = (await installed.json() as any).data.workflow.id;

      const upgraded = await api(`/api/workflow-templates/${templateId}/install`, 'POST', 'owner', {
        workflowId, bindings,
      });
      expect(upgraded.status).toBe(201);
      const upgradePayload = await upgraded.json() as any;
      expect(upgradePayload.data.mode).toBe('upgrade');
      expect(upgradePayload.data.version.version).toBe(2);
      expect(upgradePayload.data.version.definition.name).toBe('被升级的流程');
      // 升级只新增草稿版本，已发布的 v1 不动。
      const v1 = await (await api(`/api/workflows/${workflowId}/versions/1`)).json() as any;
      expect(v1.data.status).toBe('draft');
      const workflow = await (await api(`/api/workflows/${workflowId}`)).json() as any;
      expect(workflow.data.currentDraftVersion).toBe(2);
      expect(workflow.data.sourceTemplateId).toBe(templateId);
    });

    it('并发升级同一工作流时只插入一个新版本，不互相覆盖同号草稿', async () => {
      const sourceId = await publishedWorkflow();
      const created = await api('/api/workflow-templates', 'POST', 'admin', {
        name: '并发升级模板', scope: 'tenant', workflowId: sourceId,
      });
      const templateId = (await created.json() as any).data.id;
      await api(`/api/workflow-templates/${templateId}/publish`, 'POST', 'admin', {});
      const detail = await (await api(`/api/workflow-templates/${templateId}`)).json() as any;
      const bindings = (detail.data.versions.at(-1).resourceSlots as any[]).map((slot) => ({
        slot: slot.name,
        value: slot.kind === 'model' ? 'smart-model' : slot.kind === 'knowledge' ? 'd-1' : 'mcp/read',
      }));
      const installed = await api(`/api/workflow-templates/${templateId}/install`, 'POST', 'owner', {
        name: '并发升级目标', bindings,
      });
      const workflowId = (await installed.json() as any).data.workflow.id;

      // 强制两个请求都算出 v2 后再写库，稳定复现原先的同号 upsert 竞态。
      const insert = store.insertWorkflowVersion.bind(store);
      let entered = 0;
      let release: () => void = () => undefined;
      const bothReady = new Promise<void>((resolve) => { release = resolve; });
      vi.spyOn(store, 'insertWorkflowVersion').mockImplementation(async (record, actor) => {
        if (record.workflowId === workflowId && record.version === 2) {
          entered += 1;
          if (entered === 2) release();
          await bothReady;
        }
        return insert(record, actor);
      });
      const responses = await Promise.all([
        api(`/api/workflow-templates/${templateId}/install`, 'POST', 'owner', { workflowId, bindings }),
        api(`/api/workflow-templates/${templateId}/install`, 'POST', 'owner', { workflowId, bindings }),
      ]);
      expect(responses.map((item) => item.status).sort((a, b) => a - b)).toEqual([201, 409]);
      const loser = responses.find((item) => item.status === 409)!;
      expect((await loser.json() as any).error).toBe('workflow_version_conflict');
      const versions = await store.listWorkflowVersions('t-1', workflowId);
      expect(versions.map((item) => item.version)).toEqual([1, 2]);
      expect((await store.getWorkflowVersion('t-1', workflowId, 2))?.definition).toMatchObject({ name: '并发升级目标' });
    });

    it('下架是软删除：目录条目消失，已安装的副本与历史审计不受影响', async () => {
      const sourceId = await publishedWorkflow();
      const created = await api('/api/workflow-templates', 'POST', 'admin', {
        name: '待下架模板', scope: 'tenant', workflowId: sourceId,
      });
      const templateId = (await created.json() as any).data.id;
      await api(`/api/workflow-templates/${templateId}/publish`, 'POST', 'admin', {});
      const detail = await (await api(`/api/workflow-templates/${templateId}`)).json() as any;
      const slots = detail.data.versions[0].resourceSlots as any[];
      const bindings = slots.map((slot) => ({
        slot: slot.name,
        value: slot.kind === 'model' ? 'smart-model' : slot.kind === 'knowledge' ? 'd-1' : 'mcp/read',
      }));
      // 先装一份出去：下架不能影响已经装走的流程。
      const installed = await api(`/api/workflow-templates/${templateId}/install`, 'POST', 'owner', {
        name: '已装走的流程', bindings,
      });
      expect(installed.status).toBe(201);
      const installedId = (await installed.json() as any).data.workflow.id;

      // 非管理员不能下架。
      expect((await api(`/api/workflow-templates/${templateId}`, 'DELETE', 'owner')).status).toBe(403);
      // 平台模板也不能由租户管理员下架。
      const platformTemplate = await api('/api/workflow-templates', 'POST', 'platform', {
        name: '平台模板', scope: 'platform', workflowId: sourceId,
      });
      const platformId = (await platformTemplate.json() as any).data.id;
      expect((await api(`/api/workflow-templates/${platformId}`, 'DELETE', 'admin')).status).toBe(403);

      expect((await api(`/api/workflow-templates/${templateId}`, 'DELETE', 'admin')).status).toBe(204);
      // 下架后目录里读不到，详情也是 404。
      expect((await api(`/api/workflow-templates/${templateId}`, 'GET', 'admin')).status).toBe(404);
      const catalog = await (await api('/api/workflow-templates')).json() as any;
      expect(catalog.data.map((item: any) => item.id)).not.toContain(templateId);
      // 已安装的副本照常可用：还在，也能送审发布。
      expect((await api(`/api/workflows/${installedId}`, 'GET', 'owner')).status).toBe(200);
      expect((await api(`/api/workflows/${installedId}/submit-review`, 'POST', 'owner', {})).status).toBe(200);
      // 下架动作留了审计。
      const audits = await store.listAudit({ tenantId: 't-1', kind: 'admin', limit: 200 });
      expect(audits.some((item) => item.reason === 'workflow.template.delete')).toBe(true);
    });

    it('草稿状态的模板版本不能安装', async () => {      const sourceId = await publishedWorkflow();
      const created = await api('/api/workflow-templates', 'POST', 'admin', {
        name: '租户模板', scope: 'tenant', workflowId: sourceId,
      });
      const templateId = (await created.json() as any).data.id;
      const response = await api(`/api/workflow-templates/${templateId}/install`, 'POST', 'owner', {
        name: '装出来的流程', bindings: [],
      });
      expect(response.status).toBe(409);
      expect((await response.json() as any).error).toBe('template_version_not_published');
    });
  });

  it('模板版本已发布但目录指针未更新时，重试可修复；正常重复发布仍拒绝', async () => {
    const sourceId = await publishedWorkflow();
    const created = await api('/api/workflow-templates', 'POST', 'admin', {
      name: '崩溃窗口修复', scope: 'tenant', workflowId: sourceId,
    });
    const templateId = (await created.json() as any).data.id;
    const update = store.upsertTenantWorkflowTemplate.bind(store);
    let failed = false;
    vi.spyOn(store, 'upsertTenantWorkflowTemplate').mockImplementation(async (tenantId, record) => {
      if (!failed && record.id === templateId && record.status === 'published') {
        failed = true;
        return false;
      }
      return update(tenantId, record);
    });

    expect((await api(`/api/workflow-templates/${templateId}/publish`, 'POST', 'admin', {})).status).toBe(409);
    expect((await store.getWorkflowTemplateVersion('t-1', templateId, 1))?.status).toBe('published');
    expect((await store.getWorkflowTemplate('t-1', templateId))?.latestPublishedVersion).toBeUndefined();

    vi.restoreAllMocks();
    expect((await api(`/api/workflow-templates/${templateId}/publish`, 'POST', 'admin', {})).status).toBe(200);
    expect((await store.getWorkflowTemplate('t-1', templateId))?.latestPublishedVersion).toBe(1);
    expect((await api(`/api/workflow-templates/${templateId}/publish`, 'POST', 'admin', {})).status).toBe(409);
  });

  it('新建安装的初始版本写入失败时，补偿删除残缺工作流', async () => {
    const sourceId = await publishedWorkflow();
    const created = await api('/api/workflow-templates', 'POST', 'admin', {
      name: '安装失败补偿', scope: 'tenant', workflowId: sourceId,
    });
    const templateId = (await created.json() as any).data.id;
    await api(`/api/workflow-templates/${templateId}/publish`, 'POST', 'admin', {});
    const detail = await (await api(`/api/workflow-templates/${templateId}`)).json() as any;
    const bindings = (detail.data.versions[0].resourceSlots as any[]).map((slot) => ({
      slot: slot.name,
      value: slot.kind === 'model' ? 'smart-model' : slot.kind === 'knowledge' ? 'd-1' : 'mcp/read',
    }));
    let workflowId = '';
    vi.spyOn(store, 'insertWorkflowVersion').mockImplementationOnce(async (record) => {
      workflowId = record.workflowId;
      return false;
    });
    const response = await api(`/api/workflow-templates/${templateId}/install`, 'POST', 'owner', {
      name: '不能留下的残缺流程', bindings,
    });
    expect(response.status).toBe(409);
    expect(workflowId).not.toBe('');
    expect(await store.getWorkflow('t-1', workflowId)).toBeUndefined();
    expect((await store.getWorkflow('t-1', workflowId, undefined, { includeDeleted: true }))?.deletedAt).toBeTruthy();
  });

  /**
   * 模板版本迭代 —— 模板版本一经发布不可变，所以「改模板」不是改已发布版本，
   * 而是生成一份新的草稿版本（见 12.3）。
   */
  describe('模板版本迭代', () => {
    /** 建模板并发布 v1，返回模板 id、来源工作流 id 与 v1 的资源槽位。 */
    async function publishedTemplate(name = '租户模板'): Promise<{ id: string; sourceId: string; slots: any[] }> {
      const sourceId = await publishedWorkflow();
      const created = await api('/api/workflow-templates', 'POST', 'admin', {
        name, scope: 'tenant', workflowId: sourceId,
      });
      expect(created.status).toBe(201);
      const id = (await created.json() as any).data.id;
      expect((await api(`/api/workflow-templates/${id}/publish`, 'POST', 'admin', {})).status).toBe(200);
      const detail = await (await api(`/api/workflow-templates/${id}`)).json() as any;
      return { id, sourceId, slots: detail.data.versions.at(-1).resourceSlots as any[] };
    }

    it('新建草稿版本：版本号递增，已发布版本不动，发布后才成为可安装版本', async () => {
      const { id, sourceId } = await publishedTemplate();
      let detail = await (await api(`/api/workflow-templates/${id}`)).json() as any;
      expect(detail.data.latestPublishedVersion).toBe(1);
      expect(detail.data.currentDraftVersion).toBe(1);

      // 非管理员不能改模板草稿。
      expect((await api(`/api/workflow-templates/${id}/draft`, 'PUT', 'owner', { workflowId: sourceId })).status).toBe(403);

      const draft = await api(`/api/workflow-templates/${id}/draft`, 'PUT', 'admin', { workflowId: sourceId });
      expect(draft.status).toBe(200);
      detail = await (await api(`/api/workflow-templates/${id}`)).json() as any;
      // 草稿版本号是已发布版本 +1；已发布版本仍然停在 v1。
      expect(detail.data.currentDraftVersion).toBe(2);
      expect(detail.data.latestPublishedVersion).toBe(1);
      const versions = detail.data.versions as any[];
      expect(versions.map((item) => item.version).sort()).toEqual([1, 2]);
      expect(versions.find((item) => item.version === 1)!.status).toBe('published');
      expect(versions.find((item) => item.version === 2)!.status).toBe('draft');

      // 发布 v2 之后它才成为新的已发布版本。
      expect((await api(`/api/workflow-templates/${id}/publish`, 'POST', 'admin', { version: 2 })).status).toBe(200);
      detail = await (await api(`/api/workflow-templates/${id}`)).json() as any;
      expect(detail.data.latestPublishedVersion).toBe(2);
    });

    it('已有草稿版本时被覆盖，不新增版本号', async () => {
      const { id, slots } = await publishedTemplate();
      const second = await publishedWorkflow();
      expect((await api(`/api/workflow-templates/${id}/draft`, 'PUT', 'admin', { workflowId: second })).status).toBe(200);
      let detail = await (await api(`/api/workflow-templates/${id}`)).json() as any;
      expect(detail.data.currentDraftVersion).toBe(2);

      // 再来一次：覆盖同一个草稿版本，不产生 v3。
      expect((await api(`/api/workflow-templates/${id}/draft`, 'PUT', 'admin', { workflowId: second })).status).toBe(200);
      detail = await (await api(`/api/workflow-templates/${id}`)).json() as any;
      expect(detail.data.currentDraftVersion).toBe(2);
      expect((detail.data.versions as any[]).map((item) => item.version).sort()).toEqual([1, 2]);
      expect((detail.data.versions as any[]).find((item) => item.version === 2)!.status).toBe('draft');
      expect(slots.length).toBeGreaterThan(0);
    });

    it('模板草稿的来源规则与创建模板一致：必须是已发布版本，且不能拿别人的私有流程', async () => {
      const { id } = await publishedTemplate();
      const draftOnly = await api('/api/workflows', 'POST', 'owner', {
        name: '未发布流程', visibility: 'tenant', definition: richDefinition(),
      });
      const draftId = (await draftOnly.json() as any).data.id;
      const rejected = await api(`/api/workflow-templates/${id}/draft`, 'PUT', 'admin', { workflowId: draftId });
      expect(rejected.status).toBe(409);
      expect((await rejected.json() as any).error).toBe('template_source_not_published');

      const otherPrivate = await api('/api/workflows', 'POST', 'other', {
        name: '他人私有', visibility: 'private', definition: richDefinition(),
      });
      const otherId = (await otherPrivate.json() as any).data.id;
      const forbidden = await api(`/api/workflow-templates/${id}/draft`, 'PUT', 'admin', { workflowId: otherId });
      expect(forbidden.status).toBe(403);
      expect((await forbidden.json() as any).error).toBe('template_source_forbidden');
    });

    it('模板出 v2 后已安装副本标为待升级，但不会被自动改写', async () => {
      const { id, slots } = await publishedTemplate();
      const bindings = slots.map((slot) => ({
        slot: slot.name,
        value: slot.kind === 'model' ? 'smart-model' : slot.kind === 'knowledge' ? 'd-1' : 'mcp/read',
      }));
      const installed = await api(`/api/workflow-templates/${id}/install`, 'POST', 'owner', {
        name: '被升级的流程', bindings,
      });
      expect(installed.status).toBe(201);
      const workflowId = (await installed.json() as any).data.workflow.id;

      // 模板迭代出 v2 并发布。
      const second = await publishedWorkflow();
      expect((await api(`/api/workflow-templates/${id}/draft`, 'PUT', 'admin', { workflowId: second })).status).toBe(200);
      expect((await api(`/api/workflow-templates/${id}/publish`, 'POST', 'admin', { version: 2 })).status).toBe(200);

      // 副本仍停在 v1 —— 提示待升级，但不自动同步（见 12.3）。
      const workflow = await (await api(`/api/workflows/${workflowId}`)).json() as any;
      expect(workflow.data.sourceTemplateVersion).toBe(1);
      expect(workflow.data.currentDraftVersion).toBe(1);
      const template = await (await api(`/api/workflow-templates/${id}`)).json() as any;
      expect(template.data.latestPublishedVersion).toBe(2);
      // 副本停在旧版本 —— 这正是目录里「有 N 个副本待升级」的判定依据。
      expect(workflow.data.sourceTemplateVersion).toBeLessThan(template.data.latestPublishedVersion);
    });

    it('版本超过 50 个时详情仍包含最新发布版本，不错用旧槽位', async () => {
      const { id } = await publishedTemplate();
      for (let version = 2; version <= 51; version += 1) {
        expect(await store.upsertTenantWorkflowTemplateVersion('t-1', {
          templateId: id, version, definition: richDefinition(), resourceSlots: [], checksum: `checksum-${version}`,
          status: 'draft', createdBy: 'u-admin', createdAt: new Date().toISOString(),
        })).toBe(true);
      }
      expect(await store.upsertTenantWorkflowTemplateVersion('t-1', {
        templateId: id, version: 51, definition: richDefinition(),
        resourceSlots: [{ name: 'latest-model', kind: 'model', label: '最新模型', nodeIds: ['ask'] }],
        checksum: 'checksum-51', status: 'published', createdBy: 'u-admin', createdAt: new Date().toISOString(),
        publishedBy: 'u-admin', publishedAt: new Date().toISOString(),
      })).toBe(true);
      const template = await store.getWorkflowTemplate('t-1', id);
      expect(await store.upsertTenantWorkflowTemplate('t-1', {
        ...template!, status: 'published', currentDraftVersion: 51, latestPublishedVersion: 51,
      })).toBe(true);

      const detail = await (await api(`/api/workflow-templates/${id}`)).json() as any;
      const latest = (detail.data.versions as any[]).find((item) => item.version === 51);
      expect(latest?.resourceSlots?.[0]?.name).toBe('latest-model');
      expect(detail.data.versions.length).toBeLessThanOrEqual(51);
    });
  });
});
