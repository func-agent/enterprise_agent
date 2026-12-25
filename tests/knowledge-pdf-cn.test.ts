/**
 * **中文 PDF 合成夹具（`tests/fixtures/knowledge/chinese-policy.pdf` / `chinese-leave.pdf`）回归**。
 *
 * 夹具由 `scripts/make-chinese-pdf-fixture.mjs` 用 Chromium 从 HTML 合成（产物入库，
 * CI 不跑生成器）。它覆盖中文场景下最容易坏的四件事：
 *   ① 文本层归一化：Chromium 会把部分汉字映射到部首码点（`⻚` 而不是 `页`）——
 *      不归一化则页脚删不掉、中文检索也搜不到；
 *   ② 清洗计数：页眉水印 ×3、页脚页码 ×3、目录（标题 + 3 条点线条目）×4；
 *   ③ 表格：HTML 表格 → 按坐标识别列 → Markdown 表格（列语义保留）；
 *   ④ 页码命中：解析后的分块检索能命中正确页（住宿费在第 2 页、附则在第 3 页）。
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SqliteMetadataStore, uuid, type KnowledgeChunkRecord } from '@eap/platform-core';
import { normalizeExtractedText, parsePdf } from '../packages/gateway/src/knowledge/pdf.js';
import { chunkParsedDocument, materializeChunks } from '../packages/gateway/src/knowledge/chunk.js';
import { createKnowledgeTools } from '../packages/mcp-hub/src/servers/knowledge.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = resolve(ROOT, 'tests/fixtures/knowledge/chinese-policy.pdf');
const LIMITS = { maxBytes: 5 * 1024 * 1024, maxPages: 20, maxChars: 100_000, maxChunks: 200 };
const ADMIN_CTX = {
  tenant_id: 't-1', user_id: 'u-admin', role: 'platform-admin', dept_id: 'dept-general', sensitivity: 'confidential',
} as const;

describe('中文 PDF 合成夹具：解析 / 清洗 / 表格', () => {
  it('normalizeExtractedText 把部首与兼容码点归一回统一汉字，普通文本恒等', () => {
    expect(normalizeExtractedText('第 3 ⻚ / 共 3 ⻚')).toBe('第 3 页 / 共 3 页');
    expect(normalizeExtractedText('⻔、⻋、⻓、⻅')).toBe('门、车、长、见');
    // 康熙部首区走 NFKC：⽬→目、⼀→一；正常中文/英文原样
    expect(normalizeExtractedText('⽬ 录 与 第⼀章')).toBe('目 录 与 第一章');
    expect(normalizeExtractedText('差旅与报销管理制度 2026')).toBe('差旅与报销管理制度 2026');
  });

  it('3 页制度 PDF：清洗计数准确、文本层无部首码点', async () => {
    const doc = await parsePdf(readFileSync(FIXTURE), LIMITS);
    expect(doc.pageCount).toBe(3);
    expect(doc.quality).toBe('ok');
    expect(doc.warnings).toEqual([]);
    expect(doc.removed).toEqual({ repeated: 0, pageNumbers: 3, watermark: 3, toc: 4 });
    expect(doc.markdown).not.toContain('内部资料');
    expect(doc.markdown).not.toContain('........');
    expect(doc.markdown).not.toContain('第 1 页');
    // Chromium 部首码点不应残留
    expect(/[\u2E80-\u2FDF]/.test(doc.markdown)).toBe(false);
    expect(doc.markdown).toContain('差旅与报销管理制度');
    expect(doc.markdown).toContain('# 第一章 总则');
    expect(doc.markdown).toContain('# 第二章 报销标准');
    expect(doc.markdown).toContain('# 第三章 附则');
  });

  it('表格列语义保留：HTML 表格 → Markdown 表格（表头 + 分隔行 + 数据行）', async () => {
    const doc = await parsePdf(readFileSync(FIXTURE), LIMITS);
    const table = doc.elements.find((e) => e.type === 'table');
    expect(table).toBeDefined();
    expect(table!.page).toBe(2);
    expect(table!.text.split('\n')).toEqual([
      '| 项目 | 标准 | 说明 |',
      '| --- | --- | --- |',
      '| 住宿费 | 600 元 | 一线城市每晚上限 |',
      '| 餐饮补助 | 100 元 | 按出差自然日计算 |',
      '| 交通费 | 凭票报销 | 须为本人实名票据 |',
    ]);
    expect(doc.markdown).toContain('| 住宿费 | 600 元 | 一线城市每晚上限 |');
  });

  it('分块与检索：中文查询命中正确页码（住宿费第 2 页 / 附则第 3 页）', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    const doc = await parsePdf(readFileSync(FIXTURE), LIMITS);
    const drafts = chunkParsedDocument(doc, {
      docTitle: '差旅与报销管理制度',
      chunkTargetTokens: 200,
      parentTargetTokens: 600,
    });
    const draftsWithIds = materializeChunks(drafts, () => uuid());
    const chunks: KnowledgeChunkRecord[] = draftsWithIds.map((c) => ({
      id: c.id,
      tenantId: 't-1',
      docId: 'doc-cn-policy',
      level: c.level,
      parentId: c.parentId,
      chunkIndex: c.chunkIndex,
      chunkType: c.chunkType,
      sectionPath: c.sectionPath,
      pageNo: c.pageNo,
      pageEnd: c.pageEnd,
      content: c.content,
      contentHash: c.contentHash,
      tokenCount: c.tokenCount,
      createdAt: '2026-12-24T00:00:00.000Z',
    }));
    const childTable = chunks.find((c) => c.level === 'child' && c.chunkType === 'table');
    expect(childTable).toBeDefined();
    expect(childTable!.content).toContain('| 住宿费 | 600 元 | 一线城市每晚上限 |');
    expect(childTable!.pageNo).toBe(2);
    expect(childTable!.sectionPath).toContain('第二章 报销标准');

    await store.upsertKnowledgeDocWithChunks(
      {
        id: 'doc-cn-policy', tenantId: 't-1', deptId: 'dept-general', title: '差旅与报销管理制度 PDF',
        content: doc.markdown, sensitivity: 'internal', ownerId: 'u-admin',
        updatedAt: '2026-12-24T00:00:00.000Z', sourceType: 'pdf', pageCount: doc.pageCount,
      },
      chunks,
    );
    const search = createKnowledgeTools(store).find((t) => t.name === 'knowledge.search')!;
    const golden = [
      { query: '住宿费 一线城市 每晚 上限 标准', page: 2 },
      { query: '附则 财务部 负责解释 报销申请', page: 3 },
    ];
    for (const item of golden) {
      const out = await search.handler({ __ctx: ADMIN_CTX, query: item.query, topK: 5 });
      const hits = (out.structuredContent as { hits: Array<Record<string, unknown>> }).hits;
      const matched = hits.some((hit) => Number(hit.pageNo) === item.page);
      expect(matched, `中文黄金用例未命中：${item.query} → 期望命中第 ${item.page} 页`).toBe(true);
    }
    await store.close();
  });

  it('第二份中文夹具（员工年假与考勤管理制度）：无目录页、页眉页脚清洗与表格列语义', async () => {
    const leavePath = resolve(ROOT, 'tests/fixtures/knowledge/chinese-leave.pdf');
    const doc = await parsePdf(readFileSync(leavePath), LIMITS);
    expect(doc.pageCount).toBe(3);
    expect(doc.quality).toBe('ok');
    expect(doc.warnings).toEqual([]);
    expect(doc.removed).toEqual({ repeated: 0, pageNumbers: 3, watermark: 3, toc: 0 });
    expect(doc.markdown).not.toContain('内部资料');
    expect(doc.markdown).not.toContain('第 1 页');
    expect(doc.markdown).toContain('员工年假与考勤管理制度');
    expect(doc.markdown).toContain('# 第一章 总则');
    expect(doc.markdown).toContain('# 第二章 请假流程与审批');
    expect(doc.markdown).toContain('# 第三章 附则');
    expect(doc.markdown).toContain('入职满一年可享受五天带薪年假');
    const table = doc.elements.find((e) => e.type === 'table');
    expect(table?.page).toBe(2);
    expect(table?.text.split('\n')[0]).toBe('| 假期类型 | 提前申请 | 所需材料 |');
    expect(table?.text).toContain('| 病假 | 当日补报 | 二级及以上医院诊断证明 |');
  });
});
