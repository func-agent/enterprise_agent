/**
 * 知识库召回前过滤测试（见 4.2 知识库划分 + 5.2 权限过滤最高优先级）。
 *
 * 关键断言：过滤发生在检索阶段（不可见文档的分数根本不参与排序），
 * 而不是全库召回后再过滤。
 */
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { SqliteMetadataStore } from '@eap/platform-core';
import { createKnowledgeTools, tokenize } from '../packages/mcp-hub/src/servers/knowledge.js';

async function seed(): Promise<SqliteMetadataStore> {
  const store = new SqliteMetadataStore(':memory:');
  await store.init();
  const docs = [
    { id: 'd1', deptId: 'dept-general', sensitivity: 'internal' as const, title: '员工年假管理制度', content: '入职满 1 年可享受 5 天带薪年假，最多结转 3 天。' },
    { id: 'd2', deptId: 'dept-east', sensitivity: 'confidential' as const, title: '华东区采购框架协议', content: '年度采购总额不超过 1200 万元，违约金为合同金额的 3%。' },
    { id: 'd3', deptId: 'dept-general', sensitivity: 'public' as const, title: '公司地址与联系方式', content: '公司总部地址在市中心的科技园区，员工手册公开版。' },
    { id: 'd4', deptId: 'dept-west', sensitivity: 'internal' as const, title: '西区差旅标准补充', content: '西区出差住宿标准另行调整。' },
  ];
  for (const d of docs) {
    await store.upsertKnowledgeDoc({
      ...d,
      tenantId: 't-1',
      ownerId: 'owner',
      updatedAt: new Date().toISOString(),
    });
  }
  return store;
}

const baseCtx = { tenant_id: 't-1', user_id: 'u-1', role: 'employee', dept_id: 'dept-general', sensitivity: 'internal' };

describe('分词', () => {
  it('中文取 bigram，拉丁取词', () => {
    const t = tokenize('年假 policy 5天');
    expect(t).toContain('年假');
    expect(t).toContain('policy');
  });
});

describe('召回前过滤', () => {
  let store: SqliteMetadataStore;

  beforeEach(async () => {
    store = await seed();
  });

  async function search(args: Record<string, unknown>) {
    const tools = createKnowledgeTools(store);
    const tool = tools.find((t) => t.name === 'knowledge.search')!;
    return (await tool.handler({ ...args, __ctx: baseCtx })) as any;
  }

  it('只召回本部门 + 密级不高于本人的文档', async () => {
    const out = await search({ query: '年假 采购 联系方式', topK: 10 });
    const ids = (out.structuredContent.hits as any[]).map((h) => h.docId);
    expect(ids).toContain('d1');
    expect(ids).toContain('d3');
    // 西区文档对东区/通用部门不可见
    expect(ids).not.toContain('d4');
  });

  it('密级高于本人权限的文档不可见', async () => {
    // d2 是 confidential，本人为 internal → 不可见
    const out = await search({ query: '采购框架协议 违约金', topK: 10 });
    const ids = (out.structuredContent.hits as any[]).map((h) => h.docId);
    expect(ids).not.toContain('d2');
  });

  it('confidential 权限者可召回机密文档', async () => {
    const tools = createKnowledgeTools(store);
    const tool = tools.find((t) => t.name === 'knowledge.search')!;
    const out = await (await tool.handler({
      query: '采购框架协议',
      topK: 10,
      __ctx: { ...baseCtx, dept_id: 'dept-east', sensitivity: 'confidential' },
    })) as any;
    const ids = (out.structuredContent.hits as any[]).map((h) => h.docId);
    expect(ids).toContain('d2');
  });

  it('跨租户文档不可见', async () => {
    const tools = createKnowledgeTools(store);
    const tool = tools.find((t) => t.name === 'knowledge.search')!;
    const out = await (await tool.handler({
      query: '年假',
      topK: 10,
      __ctx: { ...baseCtx, tenant_id: 't-other' },
    })) as any;
    expect(out.structuredContent.count).toBe(0);
  });

  it('普通用户不能通过 deptScope 读取其他部门，管理员可以显式跨部门', async () => {
    const denied = await search({ query: '西区 差旅', deptScope: 'dept-west', topK: 10 });
    expect(denied.isError).toBe(true);
    expect(denied.content[0].text).toContain('超出当前用户的部门权限');
    expect(denied.structuredContent).toBeUndefined();

    const tools = createKnowledgeTools(store);
    const tool = tools.find((t) => t.name === 'knowledge.search')!;
    const allowed = await (await tool.handler({
      query: '西区 差旅', deptScope: 'dept-west', topK: 10,
      __ctx: { ...baseCtx, role: 'admin' },
    })) as any;
    expect(allowed.isError).not.toBe(true);
    expect(allowed.structuredContent.hits.map((hit: any) => hit.docId)).toContain('d4');
  });

  it('多部门用户可检索兼管部门，完整范围也会下推给 Infinity', async () => {
    const infinity = {
      isAvailable: true,
      capabilities: { vector: false, fullText: true },
      search: vi.fn().mockResolvedValue([]),
    };
    const tools = createKnowledgeTools(store, { infinity: infinity as any });
    const tool = tools.find((t) => t.name === 'knowledge.search')!;
    const out = await (await tool.handler({
      query: '西区 差旅', deptScope: 'dept-west', topK: 10,
      __ctx: { ...baseCtx, dept_ids: ['dept-general', 'dept-west'] },
    })) as any;
    expect(out.isError).not.toBe(true);
    expect(out.structuredContent.hits.map((hit: any) => hit.docId)).toContain('d4');
    expect(infinity.search).toHaveBeenCalledWith(
      '西区 差旅',
      expect.objectContaining({
        tenantId: 't-1',
        deptId: 'dept-general',
        extraDepts: expect.arrayContaining(['dept-general', 'dept-west']),
      }),
      // 块级检索：向 Infinity 多取候选（topK × 4，上限 60）再按父块聚合
      40,
      undefined,
    );
  });

  it('命中结果附带来源与密级，便于答案标注', async () => {
    const out = await search({ query: '年假结转', topK: 3 });
    const hit = out.structuredContent.hits[0];
    expect(hit).toHaveProperty('title');
    expect(hit).toHaveProperty('docId');
    expect(hit).toHaveProperty('sensitivity');
    expect(hit.score).toBeGreaterThan(0);
  });

  it('写操作工具标记为需人工确认', () => {
    const tools = createKnowledgeTools(store);
    const upsert = tools.find((t) => t.name === 'knowledge.upsert_document')!;
    const del = tools.find((t) => t.name === 'knowledge.delete_document')!;
    const searchTool = tools.find((t) => t.name === 'knowledge.search')!;
    expect(upsert.meta?.requiresConfirmation).toBe(true);
    expect(del.meta?.requiresConfirmation).toBe(true);
    expect(searchTool.meta?.requiresConfirmation).toBe(false);
  });
});

describe('知识库写操作的部门与密级授权', () => {
  let store: SqliteMetadataStore;

  beforeEach(async () => {
    store = await seed();
  });

  async function call(toolName: string, args: Record<string, unknown>, ctx: Record<string, unknown>) {
    const tools = createKnowledgeTools(store);
    const tool = tools.find((t) => t.name === toolName)!;
    return (await tool.handler({ ...args, __ctx: { ...baseCtx, ...ctx } })) as any;
  }

  it('非管理员不能写入其他部门的知识库文档', async () => {
    const out = await call('knowledge.upsert_document', {
      id: 'd2', title: '篡改', content: '篡改', deptId: 'dept-east', sensitivity: 'internal',
    }, {});
    expect(out.isError).toBe(true);
    expect(out.content[0].text).toContain('无权写入部门');
    // 文档没有被改动
    const docs = await store.listKnowledgeDocs('t-1');
    expect(docs.find((d) => d.id === 'd2')?.content).not.toBe('篡改');
  });

  it('非管理员不能删除其他部门的知识库文档', async () => {
    const out = await call('knowledge.delete_document', { id: 'd2' }, {});
    expect(out.isError).toBe(true);
    expect(out.content[0].text).toContain('无权删除部门');
    expect((await store.listKnowledgeDocs('t-1')).find((d) => d.id === 'd2')).toBeDefined();
  });

  it('非管理员不能把文档密级抬到高于自身密级的档位', async () => {
    const out = await call('knowledge.upsert_document', {
      id: 'new-doc', title: '机密件', content: '机密件', deptId: 'dept-general', sensitivity: 'confidential',
    }, {});
    expect(out.isError).toBe(true);
    expect(out.content[0].text).toContain('密级高于当前用户密级');
    expect((await store.listKnowledgeDocs('t-1')).find((d) => d.id === 'new-doc')).toBeUndefined();
  });

  it('非管理员不能改写密级高于自身的既有文档', async () => {
    const out = await call('knowledge.upsert_document', {
      id: 'd2', title: '降密', content: '降密', deptId: 'dept-east', sensitivity: 'public',
    }, {});
    expect(out.isError).toBe(true);
  });

  it('本部门内的正常写入放行', async () => {
    const out = await call('knowledge.upsert_document', {
      id: 'd3', title: '更新联系方式', content: '新的联系方式', deptId: 'dept-general', sensitivity: 'public',
    }, {});
    expect(out.isError).not.toBe(true);
    expect((await store.listKnowledgeDocs('t-1')).find((d) => d.id === 'd3')?.content).toBe('新的联系方式');
  });

  it('管理员不受部门限制', async () => {
    const out = await call('knowledge.upsert_document', {
      id: 'd2', title: '框架协议 v2', content: '更新后的协议', deptId: 'dept-east', sensitivity: 'confidential',
    }, { role: 'admin' });
    expect(out.isError).not.toBe(true);
    expect((await store.listKnowledgeDocs('t-1')).find((d) => d.id === 'd2')?.content).toBe('更新后的协议');
  });
});

describe('文档列表的部门与密级过滤', () => {
  let store: SqliteMetadataStore;

  beforeEach(async () => {
    store = await seed();
  });

  async function list(ctx: Record<string, unknown>) {
    const tools = createKnowledgeTools(store);
    const tool = tools.find((t) => t.name === 'knowledge.list_documents')!;
    return (await tool.handler({ __ctx: { ...baseCtx, ...ctx } })) as any;
  }

  it('低密级用户看不到本部门的高密级文档', async () => {
    const out = await list({ dept_id: 'dept-general', sensitivity: 'public' });
    const text = out.content[0].text;
    // d1 是 internal、d2 是 confidential —— 都高于 public 密级
    expect(text).not.toContain('d1');
    expect(text).not.toContain('d2');
    // d3 是 public 且属于本部门
    expect(text).toContain('d3');
  });

  it('密级足够时能看到本部门的机密文档', async () => {
    const out = await list({ dept_id: 'dept-east', sensitivity: 'confidential' });
    expect(out.content[0].text).toContain('d2');
  });

  it('多部门用户能看到所属全部部门的文档', async () => {
    const out = await list({ dept_id: 'dept-general', dept_ids: ['dept-general', 'dept-west'], sensitivity: 'internal' });
    expect(out.content[0].text).toContain('d4');
  });
});
