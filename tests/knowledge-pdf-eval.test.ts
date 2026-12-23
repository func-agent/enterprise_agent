/**
 * 黄金集回归（小型、确定性、走本地 BM25 降级路径）：
 * 验证 PDF 分块检索能同时命中「正确文档 + 正确页码」——换 embedding / reranker 前
 * 先用这类黄金集建立基线（脚本版见 scripts/eval-knowledge-pdf.mjs）。
 */
import { describe, expect, it } from 'vitest';
import { SqliteMetadataStore, uuid, type KnowledgeChunkRecord } from '@eap/platform-core';
import { createKnowledgeTools } from '../packages/mcp-hub/src/servers/knowledge.js';

const ctx = { tenant_id: 't-1', user_id: 'u', role: 'platform-admin', dept_id: 'dept-general', sensitivity: 'confidential' } as const;

function chunk(docId: string, level: 'parent' | 'child', index: number, pageNo: number, content: string, parentId?: string): KnowledgeChunkRecord {
  return {
    id: uuid(), tenantId: 't-1', docId, level, parentId, chunkIndex: index, chunkType: level === 'parent' ? 'parent' : 'text',
    sectionPath: level === 'parent' ? '文档 > 章节' : '文档 > 章节', pageNo, pageEnd: pageNo,
    content, contentHash: String(index), tokenCount: content.length, createdAt: '2026-12-22T00:00:00.000Z',
  };
}

describe('PDF 黄金集回归（文档 + 页码命中）', () => {
  it('三个黄金用例在块级检索下均命中正确文档与页码', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    const docs: Array<{ id: string; title: string; chunks: KnowledgeChunkRecord[] }> = [
      {
        id: 'doc-leave',
        title: '员工年假管理制度 PDF',
        chunks: [],
      },
      {
        id: 'doc-travel',
        title: '差旅费管理办法 PDF',
        chunks: [],
      },
    ];
    const mk = (docId: string, parentId: string) => {
      const p = uuid();
      return [
        { ...chunk(docId, 'parent', 0, 1, '父块占位', p), id: p },
        chunk(docId, 'child', 1, 1, '第一章 总则：本制度适用于公司全体员工的请假与年假管理流程。', p),
        chunk(docId, 'child', 2, 2, '第二章 年假天数：入职满一年享受五天带薪年假，司龄每满一年递增一天。', p),
      ];
    };
    docs[0].chunks = mk('doc-leave', 'p1');
    const travelParent = uuid();
    docs[1].chunks = [
      { ...chunk('doc-travel', 'parent', 0, 1, '父块占位', travelParent), id: travelParent },
      chunk('doc-travel', 'child', 1, 1, '国内差旅住宿标准：一线城市每晚不超过六百元，二线城市不超过四百五十元。', travelParent),
      chunk('doc-travel', 'child', 2, 2, '出差餐补按自然日计算，每人每天一百元，超过标准部分自理。', travelParent),
    ];
    for (const doc of docs) {
      await store.upsertKnowledgeDocWithChunks(
        {
          id: doc.id, tenantId: 't-1', deptId: 'dept-general', title: doc.title, content: doc.chunks.map((c) => c.content).join('\n'),
          sensitivity: 'internal', ownerId: 'o', updatedAt: '2026-12-22T00:00:00.000Z', sourceType: 'pdf', pageCount: 2,
        },
        doc.chunks,
      );
    }
    const search = createKnowledgeTools(store).find((t) => t.name === 'knowledge.search')!;
    const golden = [
      { query: '年假天数 司龄', title: '员工年假管理制度 PDF', page: 2 },
      { query: '差旅住宿标准 一线城市', title: '差旅费管理办法 PDF', page: 1 },
      { query: '请假 总则 适用范围', title: '员工年假管理制度 PDF', page: 1 },
    ];
    let hit = 0;
    for (const item of golden) {
      const out = await search.handler({ __ctx: ctx, query: item.query, topK: 5 });
      const hits = (out.structuredContent as { hits: Array<Record<string, unknown>> }).hits;
      const matched = hits.some((h) => h.title === item.title && Number(h.pageNo) === item.page);
      if (matched) hit += 1;
      expect(matched, `黄金用例未命中：${item.query} → 期望《${item.title}》第 ${item.page} 页`).toBe(true);
    }
    expect(hit).toBe(golden.length);
    await store.close();
  });
});
