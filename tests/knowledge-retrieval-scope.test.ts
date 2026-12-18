/**
 * **检索侧不再全量扫**（C1 台账待办「检索侧用 `listKnowledgeDocs` 全量扫」）。
 *
 * ## 这条待办是什么
 *
 * 本地 BM25 以前把**整个租户**的文档（含 `content`）全量拉进内存，再在应用层过滤 ——
 * 知识库一大就慢；而且**即使走 Infinity**（过滤条件已下推到 SQL），
 * 那次全量拉取也**照样发生**（拉了没用）。
 *
 * ## 现在的形态
 *
 * 可见性口径（`canViewKnowledgeDoc`，platform-core）**编译成**存储层过滤条件
 * （`knowledgeDocScope`），随 `listKnowledgeDocs(tenantId, scope)` **下推到 SQL** ——
 * 两端（SQLite / PostgreSQL）**同一套条件**。
 *
 * ## 判据
 *
 * - **下推了**：存储层收到带 scope 的查询，且 scope 的部门集合与密级上限**正确**；
 * - **没漏召回**：带 scope 的结果与「全量 + 应用层过滤」的结果**完全相同**
 *   （下推更宽 ⇒ 漏召回；更窄 ⇒ 误拒）；
 * - **Infinity 可用时不再拉全量**：存储层的 `listKnowledgeDocs` **一次都没被调用**；
 * - **反向验证**：把存储层的过滤去掉（回到全量）→ 前两条判据**必须变红**。
 *
 * ## 盲区
 *
 * - **按 id 查单篇文档**（写路径 / 删除路径）**已改为 `getKnowledgeDoc` 单行查询**
 *   —— 台账待办 C1#7 的最后一项已收口，回归用例见 `tests/knowledge-api.test.ts`
 *   （断言详情 / 删除路径**一次都不**调 `listKnowledgeDocs`）；
 * - 端到端**不覆盖真实大库**的性能（只断言「拉回多少」与「过滤条件」，
 *   不测耗时）；
 * - 端到端**不覆盖 Infinity 引擎**（那由 `tests/egress-target-guard.test.ts` 等另测）。
 */
import { describe, expect, it, beforeEach } from 'vitest';
import {
  SqliteMetadataStore,
  canViewKnowledgeDoc,
  knowledgeDocScope,
  type KnowledgeDoc,
  type KnowledgeDocScope,
  type MetadataStore,
} from '@eap/platform-core';
import { createKnowledgeTools } from '../packages/mcp-hub/src/servers/knowledge.js';

/** 候选集：覆盖三种部门归属 × 三档密级，用来证明过滤**不多取也不漏取**。 */
const DOCS: KnowledgeDoc[] = [
  { id: 'd-general-internal', tenantId: 't-1', deptId: 'dept-general', title: '年假制度', content: '入职满 1 年可享受 5 天带薪年假。', sensitivity: 'internal', ownerId: 'o', updatedAt: '2026-01-01T00:00:00.000Z' },
  { id: 'd-general-public', tenantId: 't-1', deptId: 'dept-general', title: '公司地址', content: '公司总部地址在市中心的科技园区。', sensitivity: 'public', ownerId: 'o', updatedAt: '2026-01-01T00:00:00.000Z' },
  { id: 'd-general-confidential', tenantId: 't-1', deptId: 'dept-general', title: '薪酬方案', content: '薪酬结构与股权激励方案。', sensitivity: 'confidential', ownerId: 'o', updatedAt: '2026-01-01T00:00:00.000Z' },
  { id: 'd-east-internal', tenantId: 't-1', deptId: 'dept-east', title: '东区差旅标准', content: '东区出差住宿标准另行调整。', sensitivity: 'internal', ownerId: 'o', updatedAt: '2026-01-01T00:00:00.000Z' },
  { id: 'd-east-confidential', tenantId: 't-1', deptId: 'dept-east', title: '东区采购框架协议', content: '年度采购总额不超过 1200 万元。', sensitivity: 'confidential', ownerId: 'o', updatedAt: '2026-01-01T00:00:00.000Z' },
  { id: 'd-west-internal', tenantId: 't-1', deptId: 'dept-west', title: '西区差旅标准', content: '西区出差住宿标准另行调整。', sensitivity: 'internal', ownerId: 'o', updatedAt: '2026-01-01T00:00:00.000Z' },
  { id: 'd-all-public', tenantId: 't-1', deptId: 'all', title: '全员公告', content: '全员大会定于下周五举行。', sensitivity: 'public', ownerId: 'o', updatedAt: '2026-01-01T00:00:00.000Z' },
  { id: 'd-other-tenant', tenantId: 't-2', deptId: 'dept-general', title: '别的租户', content: '不应出现在结果里。', sensitivity: 'public', ownerId: 'o', updatedAt: '2026-01-01T00:00:00.000Z' },
];

/** 一条查询的调用者（东区 · internal 密级）。 */
const VIEWER = {
  tenantId: 't-1',
  deptIds: ['dept-east'],
  sensitivity: 'internal' as const,
};

async function seed(): Promise<SqliteMetadataStore> {
  const store = new SqliteMetadataStore(':memory:');
  await store.init();
  for (const d of DOCS) {
    await store.upsertKnowledgeDoc(d);
  }
  return store;
}

/** 记录调用参数的 store 包装（不改变行为）。 */
function spyStore(inner: MetadataStore, calls: { tenantId: string; scope?: KnowledgeDocScope }[]) {
  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === 'listKnowledgeDocs') {
        return async (tenantId: string, scope?: KnowledgeDocScope) => {
          calls.push({ tenantId, scope });
          return target.listKnowledgeDocs(tenantId, scope);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as MetadataStore;
}

describe('可见性口径 → 存储层过滤条件（单一来源）', () => {
  it('普通身份：部门集合 = 自己的部门 ∪ `all`，密级上限 = 自己的密级', () => {
    const scope = knowledgeDocScope(VIEWER);
    expect(scope.deptIds).toEqual(['dept-east', 'all']);
    expect(scope.maxSensitivity).toBe('internal');
  });

  it('受限身份：只能看**全员可见**的非涉密资源', () => {
    const scope = knowledgeDocScope({ ...VIEWER, restricted: true });
    expect(scope.deptIds).toEqual(['all']);
    // `clearance('internal') < clearance('confidential')` ⇒ 上限是 internal
    expect(scope.maxSensitivity).toBe('internal');
  });

  it('没有任何有效部门的身份：只剩 `all`', () => {
    const scope = knowledgeDocScope({ ...VIEWER, deptIds: [] });
    expect(scope.deptIds).toEqual(['all']);
  });
});

describe('检索侧：过滤下推到存储层（不再全量扫）', () => {
  let store: SqliteMetadataStore;

  beforeEach(async () => {
    store = await seed();
  });

  it('存储层收到的是**带 scope** 的查询，且 scope 正确', async () => {
    const calls: { tenantId: string; scope?: KnowledgeDocScope }[] = [];
    const tools = createKnowledgeTools(spyStore(store, calls));
    const tool = tools.find((t) => t.name === 'knowledge.search')!;

    await tool.handler({
      query: '年假 差旅 采购',
      topK: 10,
      __ctx: { tenant_id: 't-1', user_id: 'u-1', role: 'employee', dept_id: 'dept-east', dept_ids: ['dept-east'], sensitivity: 'internal' },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.tenantId).toBe('t-1');
    expect(calls[0]!.scope).toEqual({ deptIds: ['dept-east', 'all'], maxSensitivity: 'internal' });
  });

  it('**没漏召回**：下推的结果 == 全量 + 应用层过滤的结果', async () => {
    // —— 基准：全量拉回来，应用层按 `canViewKnowledgeDoc` 过滤。
    const all = await store.listKnowledgeDocs('t-1');
    const expected = all
      .filter((d) => canViewKnowledgeDoc({ ...VIEWER, deptIds: [...VIEWER.deptIds] }, d))
      .map((d) => d.id)
      .sort();

    // —— 实际：把 scope 下推到存储层。
    const pushed = await store.listKnowledgeDocs('t-1', knowledgeDocScope(VIEWER));
    const actual = pushed.map((d) => d.id).sort();

    // —— 完全相同 ⇒ 既没漏召回（下推更宽会少），也没误拒（下推更窄会多拒）。
    expect(actual).toEqual(expected);
    // —— 顺带确认基准不是空的（否则这条判据是空的）。
    expect(expected.length).toBeGreaterThan(0);
    // —— 别的租户的文档**不在**结果里。
    expect(actual).not.toContain('d-other-tenant');
  });

  it('受限身份：下推后只剩**全员可见的非涉密**文档', async () => {
    const scope = knowledgeDocScope({ ...VIEWER, restricted: true });
    const pushed = await store.listKnowledgeDocs('t-1', scope);
    const ids = pushed.map((d) => d.id).sort();
    expect(ids).toEqual(['d-all-public']);
  });

  it('密级上限真的生效：internal 身份**看不到** confidential 文档', async () => {
    const pushed = await store.listKnowledgeDocs('t-1', knowledgeDocScope(VIEWER));
    const ids = pushed.map((d) => d.id);
    expect(ids).not.toContain('d-general-confidential');
    expect(ids).not.toContain('d-east-confidential');
    // —— 密级在上限之内的：**部门范围内**的 internal 文档可见。
    expect(ids).toContain('d-east-internal');
    // ⚠ `dept-general` 的文档**仍受部门约束** ——
    //   全员可见指的是 `deptId='all'`，不是「密级低就人人可见」。
    expect(ids).not.toContain('d-general-public');
    expect(ids).not.toContain('d-general-internal');
    // —— `deptId='all'` 的才是真的全员可见。
    expect(ids).toContain('d-all-public');
  });

  it('Infinity 可用时：**不再**拉全量（存储层的 list 一次都没被调用）', async () => {
    const calls: { tenantId: string; scope?: KnowledgeDocScope }[] = [];
    const tools = createKnowledgeTools(spyStore(store, calls), {
      infinity: {
        isAvailable: true,
        capabilities: { vector: false },
        search: async () => [
          { docId: 'd-east-internal', title: '东区差旅标准', deptId: 'dept-east', sensitivity: 'internal', score: 1, snippet: '东区出差住宿标准另行调整。' },
        ],
      },
    } as never);
    const tool = tools.find((t) => t.name === 'knowledge.search')!;

    const out = (await tool.handler({
      query: '差旅',
      topK: 5,
      __ctx: { tenant_id: 't-1', user_id: 'u-1', role: 'employee', dept_id: 'dept-east', dept_ids: ['dept-east'], sensitivity: 'internal' },
    })) as any;

    expect(out.structuredContent.engine).toBe('infinity');
    // —— 核心：走 Infinity 时**一次都没全量拉**。
    expect(calls).toHaveLength(0);
  });
});
