/**
 * **网关侧证据签发的契约测试**（Batch 2 / C1）。
 *
 * 证明四件事：
 *
 * 1. 检索成功时**服务端签发**证据记录，模型拿到的只是 ID；
 * 2. 工具结果里带「可引用来源」块 —— 模型要能看到 ID 才知道该引用什么；
 * 3. 记录里钉住的是**真实文档**的内容 hash 与版本（不是 MCP Server 自己说的）；
 * 4. 开关关闭 / 签发失败**都不影响工具调用本身**。
 *
 * ⚠ `config` 必须从 **`@eap/platform-core` 包入口**导入 ——
 * 网关模块用的就是那一份对象（从源码导入会是另一个实例，改了不生效）。
 * 这一点见 `tests/helpers/mutable-config.ts` 的说明。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  config,
  digest,
  EVIDENCE_PREFIX,
  SqliteMetadataStore,
  type Identity,
  type MetadataStore,
  type ToolSpec,
} from '@eap/platform-core';
import { GuardrailService } from '../packages/gateway/src/guardrails/index.js';
import { McpRegistry } from '../packages/gateway/src/mcp/registry.js';
import { mutableConfig } from './helpers/mutable-config.js';

const cfg = mutableConfig(config);

const identity: Identity = {
  tenantId: 't-1',
  userId: 'u-1',
  role: 'employee',
  deptId: 'dept-general',
  sensitivity: 'internal',
  scopes: [],
  claims: {},
};

const tool: ToolSpec = {
  name: 'knowledge.search',
  description: 'search',
  inputSchema: { type: 'object' },
  serverId: 'knowledge',
  requiresConfirmation: false,
  sensitivity: 'internal',
};

/** 同 server 下的另一个只读工具 —— 用来验证「只有检索工具才签发证据」。 */
const otherTool: ToolSpec = {
  ...tool,
  name: 'knowledge.list_documents',
  description: 'list',
};

const DOC = {
  id: 'doc-1',
  tenantId: 't-1',
  deptId: 'dept-general',
  title: '员工手册',
  content: '年假申请需提前 3 个工作日提交。',
  sensitivity: 'internal' as const,
  ownerId: 'u-1',
  updatedAt: '2026-12-08T00:00:00.000Z',
};

interface Harness {
  registry: McpRegistry;
  store: MetadataStore;
  dir: string;
  calls: { server: string; tool: string }[];
}

function makeClients(result: {
  content: string;
  structured?: unknown;
  isError?: boolean;
}) {
  const calls: { server: string; tool: string }[] = [];
  return {
    calls,
    clients: {
      listServers: () => [{ id: 'knowledge' }],
      listToolsCached: async () => [tool, otherTool],
      callTool: async (server: string, toolName: string) => {
        calls.push({ server, tool: toolName });
        return { isError: false, ...result };
      },
    },
  };
}

async function makeHarness(result: {
  content: string;
  structured?: unknown;
  isError?: boolean;
}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'eap-evidence-gw-'));
  const store = new SqliteMetadataStore(join(dir, 'platform.db'));
  await store.init();
  // 工具目录按租户过滤 —— 没有租户记录就等于「该租户没有工具」。
  await store.upsertTenant({
    id: 't-1',
    name: '测试租户',
    models: [],
    tools: [],
    knowledgeBases: [],
    monthlyBudgetUsd: 1000,
    monthlyTokenBudget: 1_000_000,
    enabled: true,
  });
  await store.upsertKnowledgeDoc(DOC);
  const { clients, calls } = makeClients(result);
  const registry = new McpRegistry(
    clients as never,
    store,
    { evaluate: () => ({ allowed: true, matched: [] }) } as never,
    new GuardrailService(),
    { record: async () => {} } as never,
    { check: async () => ({ allowed: true, action: 'none' }) } as never,
  );
  return { registry, store, dir, calls };
}

describe('网关证据签发', () => {
  let dir: string;
  let store: MetadataStore;

  beforeEach(() => {
    cfg.evidence.enabled = true;
  });

  afterEach(async () => {
    cfg.evidence.enabled = false;
    if (store) await store.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = '';
    store = undefined as unknown as MetadataStore;
  });

  it('检索成功时签发证据记录，工具结果里带可引用来源', async () => {
    const harness = await makeHarness({
      content: '[1] 《员工手册》（来源 doc-1）\n年假申请需提前 3 个工作日提交。',
      structured: {
        count: 1,
        hits: [
          {
            docId: 'doc-1',
            title: '员工手册',
            deptId: 'dept-general',
            sensitivity: 'internal',
            score: 1.5,
            snippet: '年假申请需提前 3 个工作日提交。',
          },
        ],
      },
    });
    store = harness.store;
    dir = harness.dir;

    const outcome = await harness.registry.call({
      identity,
      serverId: 'knowledge',
      toolName: 'knowledge.search',
      args: { query: '年假' },
      traceId: 'trace-1',
      sessionId: 'session-1',
    });

    expect(outcome.ok).toBe(true);
    // 工具结果里有可引用的 ID
    expect(outcome.content).toContain(EVIDENCE_PREFIX);

    // 存储里确实落了一条记录
    const listed = await harness.store.listEvidence({ tenantId: 't-1' });
    expect(listed).toHaveLength(1);
    const record = listed[0]!;

    // 内容里的 ID 与存储里的 ID 一致
    expect(outcome.content).toContain(`${EVIDENCE_PREFIX}${record.id}`);

    // 钉住的是真实文档的内容 hash 与版本
    expect(record.contentHash).toBe(await digest(DOC.content));
    expect(record.knowledgeVersion).toBe(DOC.updatedAt);

    // 归属信息齐全
    expect(record.tenantId).toBe('t-1');
    expect(record.userId).toBe('u-1');
    expect(record.sessionId).toBe('session-1');
    expect(record.docId).toBe('doc-1');
    expect(record.scope).toBe('t-1|dept-general|internal');
  });

  it('开关关闭时不签发、工具结果里也没有证据块', async () => {
    cfg.evidence.enabled = false;
    const harness = await makeHarness({
      content: '[1] 《员工手册》',
      structured: { hits: [{ docId: 'doc-1', title: '员工手册' }] },
    });
    store = harness.store;
    dir = harness.dir;

    const outcome = await harness.registry.call({
      identity,
      serverId: 'knowledge',
      toolName: 'knowledge.search',
      args: { query: '年假' },
      traceId: 'trace-1',
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.content).not.toContain(EVIDENCE_PREFIX);
    expect(await harness.store.listEvidence({})).toHaveLength(0);
  });

  it('命中为空时留一条空结果记录（模型编的来源要能被区分出来）', async () => {
    const harness = await makeHarness({
      content: '未检索到权限范围内的文档。',
      structured: { count: 0, hits: [] },
    });
    store = harness.store;
    dir = harness.dir;

    await harness.registry.call({
      identity,
      serverId: 'knowledge',
      toolName: 'knowledge.search',
      args: { query: '不存在的主题' },
      traceId: 'trace-1',
    });

    const listed = await harness.store.listEvidence({ tenantId: 't-1' });
    expect(listed).toHaveLength(1);
    expect(listed[0]!.emptyResult).toBe(true);
  });

  it('工具报错时签发的记录带报错标记', async () => {
    const harness = await makeHarness({
      content: '检索服务异常',
      structured: { hits: [{ docId: 'doc-1', title: '员工手册' }] },
      isError: true,
    });
    store = harness.store;
    dir = harness.dir;

    await harness.registry.call({
      identity,
      serverId: 'knowledge',
      toolName: 'knowledge.search',
      args: { query: '年假' },
      traceId: 'trace-1',
    });

    const listed = await harness.store.listEvidence({ tenantId: 't-1' });
    expect(listed).toHaveLength(1);
    expect(listed[0]!.toolError).toBe(true);
  });

  it('签发失败不阻断工具调用', async () => {
    const harness = await makeHarness({
      content: '[1] 《员工手册》',
      structured: { hits: [{ docId: 'doc-1', title: '员工手册' }] },
    });
    store = harness.store;
    dir = harness.dir;
    // 让写证据这一步炸掉
    (harness.store as unknown as { createEvidence: () => Promise<never> }).createEvidence =
      async () => {
        throw new Error('存储不可用');
      };

    const outcome = await harness.registry.call({
      identity,
      serverId: 'knowledge',
      toolName: 'knowledge.search',
      args: { query: '年假' },
      traceId: 'trace-1',
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.content).toContain('《员工手册》');
    expect(outcome.content).not.toContain(EVIDENCE_PREFIX);
  });

  it('非知识检索工具不签发证据', async () => {
    const harness = await makeHarness({
      content: 'ok',
      structured: { hits: [{ docId: 'doc-1', title: '员工手册' }] },
    });
    store = harness.store;
    dir = harness.dir;

    const outcome = await harness.registry.call({
      identity,
      serverId: 'knowledge',
      toolName: 'knowledge.list_documents',
      args: {},
      traceId: 'trace-1',
    });

    expect(outcome.content).not.toContain(EVIDENCE_PREFIX);
    expect(await harness.store.listEvidence({})).toHaveLength(0);
  });
});
