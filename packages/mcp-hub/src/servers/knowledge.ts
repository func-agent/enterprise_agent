/**
 * knowledge MCP Server —— 对应 RAGFlow 文档知识库职责（见 4.2）。
 *
 * 生产形态由 RAGFlow + Infinity + TEI 承担（Docker Compose 内）；本实现提供等价接口，
 * 采用「召回前过滤 + BM25 混合打分」，确保权限过滤发生在检索阶段而非全库召回后过滤
 * （见 5.2 关键实现要点 —— 最高优先级）。
 */
import { createHash } from 'node:crypto';
import {
  recordSearchCacheDegraded,
  recordSearchCacheHit,
  recordSearchCacheInvalidation,
  recordSearchCacheMiss,
} from '../search-cache-metrics.js';
import { z } from 'zod';
import {
  canViewKnowledgeDoc,
  knowledgeDocScope,
  createLogger,
  identityMissingAttributes,
  identityRestrictionMessage,
  normalizeIdentityClaim,
  parseSensitivityLevel,
  CLEARANCE,
  SqliteMetadataStore,
  uuid,
  type Cache,
  type Identity,
  type KnowledgeChunkRecord,
  type MetadataStore,
  type SensitivityLevel,
} from '@eap/platform-core';
import { errorResult, textResult, type McpToolDef } from '../server-base.js';
import type { InfinityClient } from '../retrieval/infinity.js';
import type { TeiClient } from '../retrieval/tei.js';
import type { Reranker } from '../retrieval/rerank.js';
import type { VisualClient } from '../retrieval/visual.js';

const log = createLogger('mcp:knowledge');

/** 解析型文件来源（PDF / Office OOXML）统一元信息 —— 与上传接口/审批工具共用。 */
type ParsedSourceType = 'pdf' | 'docx' | 'xlsx' | 'pptx';
const PARSED_SOURCE_MIME: Record<ParsedSourceType, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
const PARSED_SOURCE_LABEL: Record<ParsedSourceType, string> = {
  pdf: 'PDF',
  docx: 'Word',
  xlsx: 'Excel',
  pptx: 'PPT',
};

/**
 * 密级 → clearance 的口径来自 `platform-core`（`CLEARANCE`），**唯一来源**。
 *
 * 这里**不再自己抄一份** —— 证据链的引用侧要用同一份规则重新判定可见性，
 * 两份口径漂移就会出现「检索时看不见、引用时看得见」的说不清的边界。
 * 同理，可见性判定走 `canViewKnowledgeDoc`，检索侧与引用侧共用同一份实现。
 */

/** 网关透传的用户上下文（见 5.2 透传用户上下文） */
export interface ToolCtx {
  tenant_id: string;
  user_id: string;
  role: string;
  dept_id: string;
  /** 多部门用户的完整部门范围（主部门已在 dept_id 中）。 */
  dept_ids?: string[];
  sensitivity: SensitivityLevel;
  /**
   * 未确认的身份属性（Batch 2 / C6）。
   *
   * 非空 = 该调用者处于**受限状态**：禁止写入、禁止商业模型外发，
   * 只能读全员可见的非涉密资源。
   */
  missing_attributes?: string[];
  /** 当前应用（应用级绑定：技能/资源只对其绑定的应用可见）。 */
  app_id?: string;
}

/**
 * 从入参里取调用者上下文。
 *
 * ⚠ 兜底必须**保守**：网关会注入 `__ctx`（见 gateway/src/mcp/registry.ts）。
 * 一旦拿不到（schema strip、直接调用等），宁可一条都查不到，也不能退回
 * 一个「宽松的固定身份」—— 那会让所有人以同一个固定身份检索，绕过部门与密级隔离。
 * 这里默认 dept_id=''（不匹配任何部门）、sensitivity='public'（只匹配公开文档），
 * 并打 warn 日志，便于回归时第一时间发现。
 */
export function ctxFrom(args: Record<string, any>): ToolCtx {
  const c = (args.__ctx ?? {}) as Partial<ToolCtx>;
  if (!args.__ctx) {
    log.warn('入参缺少 __ctx，按最小权限处理（不应发生：调用应经网关）');
  }
  const deptIds = Array.isArray(c.dept_ids)
    ? c.dept_ids.map(normalizeIdentityClaim).filter((value): value is string => !!value)
    : [];
  const missingAttributes = Array.isArray(c.missing_attributes)
    ? c.missing_attributes.filter((value): value is string => typeof value === 'string' && value.length > 0)
    : [];
  const sensitivity = parseSensitivityLevel(c.sensitivity);
  if (c.sensitivity !== undefined && !sensitivity && !missingAttributes.includes('sensitivity')) {
    missingAttributes.push('sensitivity');
  }
  const deptId = normalizeIdentityClaim(c.dept_id) ?? '';
  // ⚠ Batch 2 / C6：**租户不兜底**。
  //
  // 原来这里是 `normalizeIdentityClaim(c.tenant_id) ?? 't-default'` ——
  // 而身份层（`auth-middleware` 的 `tenantFromClaims`）在多租户模式下
  // 已经改成「缺租户 ⇒ 留空 + 记受限」，**这一行把那个收紧抵消了**：
  // 租户未确认的调用者照样落到 `t-default`，于是能读到默认租户的
  // 「全员可见、非涉密」文档 —— 正好是这批要堵的那类跨租户读。
  //
  // 现在：租户为空就是**没有租户归属** ⇒ 检索按 `tenant_id=''` 查 ⇒ 空集。
  const tenantId = normalizeIdentityClaim(c.tenant_id) ?? '';
  const appId = normalizeIdentityClaim(c.app_id);
  return {
    tenant_id: tenantId,
    ...(appId ? { app_id: appId } : {}),
    user_id: normalizeIdentityClaim(c.user_id) ?? 'anonymous',
    role: normalizeIdentityClaim(c.role) ?? 'employee',
    dept_id: deptId,
    // 主部门必须在范围内：只有 dept_ids 没有 dept_id 的畸形上下文按最小权限处理。
    dept_ids: [...new Set([...(deptId ? [deptId] : []), ...deptIds])],
    sensitivity: sensitivity ?? 'public',
    missing_attributes: missingAttributes,
  };
}

/**
 * 调用者可访问的部门集合（多部门用户取并集）。
 *
 * ⚠ Batch 2 / C6：**空串不算一个部门**，必须过滤掉。
 *
 * 原来这里直接把 `ctx.dept_id`（可能是空串）塞进集合，于是：
 * - `depts.size === 0` 那道「无有效部门禁止写入」的守卫**永远不可达**；
 * - `depts.has('')` 为真 —— 空部门写入被放行，文档落进一个不存在的部门。
 *
 * 口径必须与 `canViewKnowledgeDoc` 一致：那里用 `!!deptId` 明确排除了空串
 * （`packages/platform-core/src/knowledge.ts`），读侧拒、写侧放，两套口径会打架。
 */
export function ctxDepartments(ctx: ToolCtx): Set<string> {
  const ids = ctx.dept_ids?.length ? ctx.dept_ids : [ctx.dept_id];
  return new Set(ids.filter((deptId) => deptId.length > 0));
}

/** 工具上下文也要复核实际字段，不能只相信调用方填写的受限标记。 */
export function ctxRestrictionReason(ctx: ToolCtx): string | null {
  const missingAttributes = identityMissingAttributes({
    tenantId: ctx.tenant_id,
    deptId: ctx.dept_id,
    sensitivity: ctx.sensitivity,
    missingAttributes: ctx.missing_attributes,
  });
  return missingAttributes.length
    ? identityRestrictionMessage({ missingAttributes })
    : null;
}

/**
 * 上下文是否具备跨部门管理权限。
 *
 * ⚠ **导出**（Batch 2 / C2 第十八批）：`business.ts` 的读写工具也要用同一套口径 ——
 * 两边各写一份「什么叫管理员 / 什么叫有效部门」，迟早会漂移。
 */
export function ctxIsAdmin(ctx: ToolCtx): boolean {
  return ctx.role === 'admin' || ctx.role === 'platform-admin';
}

/** 中英混合分词：CJK 取 bigram，拉丁取词干 */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  const lower = text.toLowerCase();
  for (const m of lower.matchAll(/[a-z0-9_]+/g)) out.push(m[0]);
  const cjk = lower.match(/[一-龥]+/g) ?? [];
  for (const seg of cjk) {
    if (seg.length === 1) out.push(seg);
    for (let i = 0; i < seg.length - 1; i++) out.push(seg.slice(i, i + 2));
  }
  return out;
}

/** BM25 打分 */
function bm25(queryTerms: string[], docTerms: string[], docLen: number, avgLen: number, idf: Map<string, number>): number {
  const k1 = 1.5;
  const b = 0.75;
  const tf = new Map<string, number>();
  for (const t of docTerms) tf.set(t, (tf.get(t) ?? 0) + 1);
  let score = 0;
  for (const q of new Set(queryTerms)) {
    const f = tf.get(q) ?? 0;
    if (f === 0) continue;
    const idfVal = idf.get(q) ?? 0;
    score += idfVal * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * docLen) / avgLen)));
  }
  return score;
}

/** 生效日期入参归一：只接受 YYYY-MM-DD，其它（空/非法）当没传。 */
function normalizeDateArg(value: unknown): string | undefined {
  const text = String(value ?? '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : undefined;
}

/** 按 docId 批量取文档元数据（来源类型 / 版本 / 生效日期）—— 只为给命中补字段与过滤，不搬正文。 */
async function knowledgeDocMeta(
  store: MetadataStore,
  tenantId: string,
  docIds: readonly string[],
): Promise<Map<string, { sourceType?: string; docVersion?: string; effectiveDate?: string }>> {
  const out = new Map<string, { sourceType?: string; docVersion?: string; effectiveDate?: string }>();
  for (const docId of new Set(docIds)) {
    const doc = await store.getKnowledgeDoc(tenantId, docId).catch(() => undefined);
    if (doc) out.set(docId, { sourceType: doc.sourceType, docVersion: doc.docVersion, effectiveDate: doc.effectiveDate });
  }
  return out;
}

/** 块级检索文本：章节路径 + 页码前缀（索引时拼，不污染 content） */
export function chunkSearchText(
  title: string,
  sectionPath?: string | null,
  pageNo?: number | null,
  content = '',
  contextSummary?: string | null,
): string {
  const section = (sectionPath ?? title).trim();
  const page = pageNo ? `第 ${pageNo} 页` : '';
  const head = [section, page, contextSummary ?? ''].filter(Boolean).join(' ');
  return head + '\n' + content;
}

/**
 * 命中候选重排（失败回落原顺序，不阻塞检索）。
 *
 * 只把前 `maxCandidates`（默认 20）条送进 4 核 CPU 上的 TEI rerank，其余命中保持原分
 * 排在重排后的头部之后 —— 语料越大候选越多，全量重排会把检索拖成几十秒。
 */
async function rerankHits(
  hits: KnowledgeHit[],
  query: string,
  reranker?: Reranker,
  maxCandidates = 20,
): Promise<KnowledgeHit[]> {
  if (!reranker || hits.length < 2) return hits;
  const limit = Math.max(2, Math.trunc(maxCandidates));
  const head = hits.slice(0, limit);
  const tail = hits.slice(head.length);
  const startedAt = Date.now();
  try {
    const texts = head.map((h) => `${h.title}\n${h.sectionPath ?? ''}\n${(h.context ?? h.snippet).slice(0, 1500)}`);
    const scores = await reranker.rerank(query, texts);
    if (!scores.length) return hits;
    const scoreMap = new Map(scores.map((item) => [item.index, item.score]));
    log.debug?.('rerank 完成', { candidates: head.length, durationMs: Date.now() - startedAt });
    const reranked = head
      .map((h, i) => ({ ...h, score: Number((scoreMap.get(i) ?? h.score).toFixed(4)) }))
      .sort((a, b) => b.score - a.score);
    return [...reranked, ...tail];
  } catch (err) {
    log.warn('rerank 失败，回落原排序', { error: String(err), durationMs: Date.now() - startedAt });
    return hits;
  }
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (!na || !nb) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** 视觉（页图）检索：按页图向量相似度取候选页，权限口径与文本检索完全一致 */
async function visualPageHits(
  store: MetadataStore,
  ctx: ToolCtx,
  query: string,
  deps: KnowledgeDeps,
  searchDepts: Set<string>,
  restricted: boolean,
  topK: number,
): Promise<KnowledgeHit[]> {
  if (!deps.visual || typeof store.listKnowledgePageImages !== 'function') return [];
  let queryVector: number[];
  try {
    queryVector = await deps.visual.embedText(query);
  } catch (err) {
    log.warn('视觉检索查询向量化失败，跳过视觉路径', { error: String(err) });
    return [];
  }
  if (!queryVector.length) return [];
  const rows = await store.listKnowledgePageImages(ctx.tenant_id).catch(() => []);
  if (!rows.length) return [];
  const docCache = new Map<string, Awaited<ReturnType<MetadataStore['getKnowledgeDoc']>>>();
  const scored: Array<{ row: (typeof rows)[number]; score: number; doc: NonNullable<Awaited<ReturnType<MetadataStore['getKnowledgeDoc']>>> }> = [];
  for (const row of rows) {
    if (!row.embedding) continue;
    let vector: number[];
    try {
      vector = JSON.parse(row.embedding) as number[];
    } catch {
      continue;
    }
    if (!Array.isArray(vector) || vector.length !== queryVector.length) continue;
    let doc = docCache.get(row.docId);
    if (doc === undefined) {
      doc = await store.getKnowledgeDoc(ctx.tenant_id, row.docId);
      docCache.set(row.docId, doc);
    }
    if (!doc) continue;
    if (
      !canViewKnowledgeDoc(
        { tenantId: ctx.tenant_id, deptIds: [...searchDepts], sensitivity: ctx.sensitivity, restricted },
        doc,
      )
    ) {
      continue;
    }
    scored.push({ row, score: cosine(queryVector, vector), doc });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.max(1, topK)).map((item) => ({
    docId: item.doc.id,
    title: item.doc.title,
    deptId: item.doc.deptId,
    sensitivity: item.doc.sensitivity,
    score: Number(item.score.toFixed(4)),
    snippet: `按页图匹配：第 ${item.row.pageNo} 页`,
    chunkId: `page-${item.row.id}`,
    parentId: null,
    chunkIndex: 0,
    sectionPath: null,
    pageNo: item.row.pageNo,
    pageEnd: item.row.pageNo,
    chunkType: 'page_image',
    sourceType: item.doc.sourceType ?? 'text',
    source: 'visual',
  }));
}

/** 文本命中与视觉页命中的 RRF 融合（文本为主路径，视觉作为第二路证据） */
function fuseVisualHits(textHits: KnowledgeHit[], visualHits: KnowledgeHit[], topK: number): KnowledgeHit[] {
  if (!visualHits.length) return textHits;
  if (!textHits.length) return visualHits.slice(0, topK);
  const k = 60;
  const merged = new Map<string, KnowledgeHit & { rrf?: number }>();
  const keyOf = (h: KnowledgeHit): string =>
    h.chunkType === 'page_image' ? `img:${h.docId}:${h.pageNo}` : (h.parentId || h.chunkId || h.docId);
  const add = (list: KnowledgeHit[], source: string) => {
    list.forEach((hit, rank) => {
      const key = keyOf(hit);
      const rrf = 1 / (k + rank + 1);
      const prev = merged.get(key);
      if (prev) {
        prev.rrf = (prev.rrf ?? 0) + rrf;
        prev.source = prev.source === source ? source : 'both';
      } else {
        merged.set(key, { ...hit, source, rrf });
      }
    });
  };
  add(textHits, 'text');
  add(visualHits, 'visual');
  return [...merged.values()]
    .sort((a, b) => (b.rrf ?? 0) - (a.rrf ?? 0))
    .slice(0, topK)
    .map(({ rrf, ...hit }) => ({ ...hit, score: Number((rrf ?? hit.score).toFixed(4)) }));
}

interface KnowledgeHit {
  docId: string;
  title: string;
  deptId: string;
  sensitivity: string;
  score: number;
  snippet: string;
  chunkId?: string;
  parentId?: string | null;
  chunkIndex?: number;
  sectionPath?: string | null;
  pageNo?: number | null;
  pageEnd?: number | null;
  chunkType?: string;
  /** 文档来源类型（text / pdf / docx / xlsx / pptx），用于命中页码文案与引用展示 */
  sourceType?: string | null;
  /** 父块正文（供生成侧使用；text 文档为空） */
  context?: string;
  /** 命中来源：text / visual / both（融合后才有） */
  source?: string;
  /** 文档版本 / 生效日期（来源文档元数据；未填为 null） */
  docVersion?: string | null;
  effectiveDate?: string | null;
}

/** 按 parent 聚合命中：同一父块只留最高分，每文档最多 maxPerDoc 块，截到 topK */
export function aggregateChunkHits(
  hits: KnowledgeHit[],
  parents: Map<string, string>,
  topK: number,
  maxPerDoc = 3,
): KnowledgeHit[] {
  const best = new Map<string, KnowledgeHit>();
  const order: string[] = [];
  for (const hit of hits) {
    const key = hit.parentId || hit.chunkId || hit.docId;
    const prev = best.get(key);
    const withContext: KnowledgeHit = parents.has(key)
      ? { ...hit, context: parents.get(key)!.slice(0, 1500) }
      : hit;
    if (!prev) {
      best.set(key, withContext);
      order.push(key);
    } else if (withContext.score > prev.score) {
      best.set(key, withContext);
    }
  }
  const sorted = order.map((k) => best.get(k)!).sort((a, b) => b.score - a.score);
  const perDoc = new Map<string, number>();
  const out: KnowledgeHit[] = [];
  for (const hit of sorted) {
    const count = perDoc.get(hit.docId) ?? 0;
    if (count >= maxPerDoc) continue;
    perDoc.set(hit.docId, count + 1);
    out.push(hit);
    if (out.length >= topK) break;
  }
  return out;
}

async function parentContextMap(store: MetadataStore, tenantId: string, hits: KnowledgeHit[]): Promise<Map<string, string>> {
  if (typeof store.getKnowledgeChunksByIds !== 'function') return new Map();
  const ids = [...new Set(hits.map((h) => h.parentId).filter((id): id is string => Boolean(id)))];
  if (!ids.length) return new Map();
  const rows = await store.getKnowledgeChunksByIds(tenantId, ids);
  const map = new Map<string, string>();
  for (const row of rows) map.set(row.id, row.content);
  return map;
}

export interface KnowledgeDeps {
  /** Infinity 检索引擎（可选）；不可用时自动回退本地 BM25 */
  infinity?: InfinityClient;
  /** TEI 本地嵌入（可选）；用于向量化查询 */
  tei?: TeiClient;
  /** 重排器（P1，可选）：命中候选先 rerank 再按父块聚合 */
  rerank?: Reranker;
  /** 视觉检索客户端（P2/P3，可选；默认未配置 = 关闭） */
  visual?: VisualClient;
  /** 重排候选上限（CPU 环境防重排过慢；默认 20，其余命中按原分排在后面） */
  rerankMaxCandidates?: number;
  /**
   * 可选共享缓存（RedisCache / MemoryCache）；配置后 BM25 结果跨副本共享，
   * 通过每租户版本键实现写入后的精确失效（TTL 仍按 500ms 口径校验）。
   */
  cache?: Pick<Cache, 'get' | 'set' | 'incr'>;
}

/**
 * 把文档的 child 块同步到 Infinity 块级索引（含 TEI 向量；不可用时静默跳过）。
 *
 * `knowledge.upsert_pdf_document` 与 `knowledge.reindex_pdf_document` 共用同一份口径 ——
 * 两边各写一份迟早漂移（比如一边带 `contextSummary` 一边不带）。
 */
async function syncChunksToInfinity(
  deps: KnowledgeDeps,
  doc: { id: string; tenantId: string; deptId: string; sensitivity: string; title: string; updatedAt: string; content?: string },
  chunks: readonly KnowledgeChunkRecord[],
): Promise<void> {
  if (!deps.infinity?.isAvailable) return;
  const rows = [];
  for (const chunk of chunks) {
    let embedding: number[] | undefined;
    if (deps.tei) {
      try {
        const searchText = deps.tei.withPassagePrefix(
          chunkSearchText(doc.title, chunk.sectionPath, chunk.pageNo, chunk.content, chunk.contextSummary),
        );
        embedding = (await deps.tei.embed([searchText]))[0];
      } catch {
        embedding = undefined;
      }
    }
    rows.push({
      docId: doc.id,
      tenantId: doc.tenantId,
      deptId: doc.deptId,
      sensitivity: doc.sensitivity,
      title: doc.title,
      content: chunk.content,
      updatedAt: doc.updatedAt,
      chunkId: chunk.id,
      parentId: chunk.parentId ?? null,
      chunkIndex: chunk.chunkIndex,
      sectionPath: chunk.sectionPath ?? null,
      pageNo: chunk.pageNo ?? null,
      pageEnd: chunk.pageEnd ?? null,
      chunkType: chunk.chunkType,
      embedding,
    });
  }
  const replace =
    typeof (deps.infinity as unknown as { replaceDocument?: unknown }).replaceDocument === 'function'
      ? deps.infinity.replaceDocument(
          {
            docId: doc.id,
            tenantId: doc.tenantId,
            deptId: doc.deptId,
            sensitivity: doc.sensitivity,
            title: doc.title,
            updatedAt: doc.updatedAt,
          },
          rows as never,
        )
      : deps.infinity.upsert({
          docId: doc.id,
          tenantId: doc.tenantId,
          deptId: doc.deptId,
          sensitivity: doc.sensitivity,
          title: doc.title,
          content: doc.content ?? '',
          updatedAt: doc.updatedAt,
          embedding: rows[0]?.embedding,
        });
  await replace;
}

export function createKnowledgeTools(store: MetadataStore, deps: KnowledgeDeps = {}): McpToolDef[] {
  // 本地 BM25 结果短期缓存（500ms TTL）；配置 deps.cache 后与共享缓存协同，
  // 缓存键带每租户版本号，写/删/重索引递增版本号实现跨副本精确失效。
  const bm25Cache = new Map<string, { at: number; result: ReturnType<typeof textResult> }>();
  const BM25_CACHE_MS = 500;
  const SEARCH_CACHE_PREFIX = 'eap:knowledge:search';
  const versionKey = (tenantId: string): string => `${SEARCH_CACHE_PREFIX}:ver:${tenantId}`;
  const clearBm25Cache = async (tenantId: string): Promise<void> => {
    bm25Cache.clear();
    recordSearchCacheInvalidation();
    if (!deps.cache) return;
    try {
      await deps.cache.incr(versionKey(tenantId));
    } catch (err) {
      recordSearchCacheDegraded();
      log.warn('BM25 共享缓存版本递增失败，仅清理本地缓存', { error: String(err) });
    }
  };
  const invalidateHandlers = new Set(['knowledge.upsert_document', 'knowledge.upsert_pdf_document', 'knowledge.delete_document', 'knowledge.reindex_pdf_document']);
  const tools: McpToolDef[] = [
    {
      name: 'knowledge.search',
      title: '文档检索',
      description:
        '在企业文档知识库中检索（制度/合同/手册）。检索阶段即按用户部门与密级过滤，返回带来源的片段；' +
        '命中带页码时会给出 [文件名, p.N] 与章节路径，回答时请按此格式标注引用，资料不足时明确说明未检索到。',
      inputSchema: {
        query: z.string().describe('自然语言查询或关键词'),
        topK: z.number().optional().describe('返回条数，默认 5（控制 Token 成本）'),
        deptScope: z.string().optional().describe('额外部门范围，逗号分隔'),
        effectiveAfter: z.string().optional().describe('只看生效日期不早于该日期的文档（YYYY-MM-DD）'),
        effectiveBefore: z.string().optional().describe('只看生效日期不晚于该日期的文档（YYYY-MM-DD）'),
      },
      meta: { requiresConfirmation: false, readOnly: true, sensitivity: 'internal', dataScope: 'tenant+dept+sensitivity', requiresConfirmedIdentity: false },
      async handler(args) {
        const ctx = ctxFrom(args);
        const query = String(args.query ?? '');
        // 上下界都归一（负数会让 slice(0, -N) 返回几乎全部候选；NaN 回落默认 5）
        const rawTopK = Number(args.topK ?? 5);
        const topK = Number.isFinite(rawTopK) ? Math.min(20, Math.max(1, Math.trunc(rawTopK))) : 5;
        // 生效日期区间过滤（YYYY-MM-DD 字符串比较与日期序一致）
        const effectiveAfter = normalizeDateArg(args.effectiveAfter);
        const effectiveBefore = normalizeDateArg(args.effectiveBefore);
        const effectiveInRange = (effectiveDate?: string | null): boolean => {
          if (!effectiveAfter && !effectiveBefore) return true;
          // 没填生效日期的文档：有区间过滤时**不命中**（宁缺毋滥，避免把过期/未知版本混进来）
          if (!effectiveDate) return false;
          if (effectiveAfter && effectiveDate < effectiveAfter) return false;
          if (effectiveBefore && effectiveDate > effectiveBefore) return false;
          return true;
        };

        // —— 召回前过滤（tenant / 部门 / 密级）
        const clearance = CLEARANCE[ctx.sensitivity];
        const restricted = ctxRestrictionReason(ctx) !== null;
        const ownDepts = restricted ? new Set(['all']) : ctxDepartments(ctx);
        const scopeDepts = new Set(
          String(args.deptScope ?? '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        );
        // 显式请求的部门必须落在调用者的部门范围内：
        // 否则任何用户都能把 deptScope 指到别人的部门去检索。
        if (
          (restricted && [...scopeDepts].some((deptId) => deptId !== 'all')) ||
          (!ctxIsAdmin(ctx) && [...scopeDepts].some((deptId) => !ownDepts.has(deptId)))
        ) {
          return errorResult('deptScope 超出当前用户的部门权限，已拒绝检索');
        }
        // 检索范围 = 调用者所属部门 ∪ 显式请求的部门。
        // 多部门用户的范围是并集，与工作流资源白名单口径一致，
        // 否则会出现「白名单放行、检索层拒绝」的互相打架。
        const searchDepts = new Set([...ownDepts, ...scopeDepts]);

        // —— 可见性范围**编译成**存储层过滤条件（口径与 `canViewKnowledgeDoc` **同源**）。
        //    ⚠ 必须用 `knowledgeDocScope(viewer)` 而不是把 `searchDepts` 直接丢进去：
        //    受限身份的口径是「只能看全员可见的非涉密资源」，**不是**「自己的部门范围」。
        const scope = knowledgeDocScope({
          tenantId: ctx.tenant_id,
          deptIds: [...searchDepts],
          sensitivity: ctx.sensitivity,
          restricted,
        });

        const cacheKey = JSON.stringify([
          ctx.tenant_id, ctx.user_id, ctx.sensitivity, restricted,
          [...searchDepts].sort(), query, topK, effectiveAfter, effectiveBefore,
        ]);
        let cacheVersion = 0;
        if (deps.cache) {
          try {
            cacheVersion = Number(await deps.cache.get<number>(versionKey(ctx.tenant_id))) || 0;
          } catch (err) {
            recordSearchCacheDegraded();
            log.warn('BM25 共享缓存版本读取失败，回退本地缓存', { error: String(err) });
            cacheVersion = 0;
          }
        }
        const localKey = `${cacheVersion}:${cacheKey}`;
        const cached = bm25Cache.get(localKey);
        if (cached && Date.now() - cached.at <= BM25_CACHE_MS) {
          recordSearchCacheHit('local');
          return cached.result;
        }
        const sharedKey = deps.cache
          ? `${SEARCH_CACHE_PREFIX}:result:${ctx.tenant_id}:${cacheVersion}:${createHash('sha256').update(cacheKey).digest('hex')}`
          : undefined;
        if (deps.cache && sharedKey) {
          try {
            const shared = await deps.cache.get<{ at: number; result: ReturnType<typeof textResult> }>(sharedKey);
            if (shared && Date.now() - shared.at <= BM25_CACHE_MS) {
              bm25Cache.set(localKey, shared);
              if (bm25Cache.size > 200) {
                const oldest = bm25Cache.keys().next().value;
                if (oldest !== undefined) bm25Cache.delete(oldest);
              }
              recordSearchCacheHit('shared');
              return shared.result;
            }
          } catch (err) {
            recordSearchCacheDegraded();
            log.warn('BM25 共享缓存读取失败，回退本地计算', { error: String(err) });
          }
        }

        // —— 优先走 Infinity 检索引擎：过滤条件直接下推到 SQL WHERE，
        //    比应用层过滤更强（见 5.2 禁止全库召回后再过滤）
        if (deps.infinity?.isAvailable) {
          try {
            let queryVector: number[] | undefined;
            if (deps.infinity.capabilities.vector && deps.tei) {
              try {
                queryVector = (await deps.tei.embed([deps.tei.withQueryPrefix(query)]))[0];
              } catch {
                queryVector = undefined;
              }
            }
            const candidateK = Math.min(60, Math.max(topK, topK * 4));
            const infHits = await deps.infinity.search(
              query,
              {
                tenantId: ctx.tenant_id,
                deptId: restricted ? 'all' : ctx.dept_id,
                maxSensitivity: restricted ? 'internal' : ctx.sensitivity,
                extraDepts: restricted ? ['all'] : [...searchDepts],
              },
              candidateK,
              queryVector,
            );
            const metaByDoc = await knowledgeDocMeta(store, ctx.tenant_id, infHits.map((hit) => hit.docId));
            const visibleInfHits: KnowledgeHit[] = (restricted
              ? infHits.filter((hit) => hit.deptId === 'all' && hit.sensitivity !== 'confidential')
              : infHits
            )
              .filter((hit) => effectiveInRange(metaByDoc.get(hit.docId)?.effectiveDate))
              .map((hit) => ({
                docId: hit.docId,
                title: hit.title,
                deptId: hit.deptId,
                sensitivity: hit.sensitivity,
                score: hit.score,
                snippet: hit.snippet,
                chunkId: hit.chunkId,
                parentId: hit.parentId,
                chunkIndex: hit.chunkIndex,
                sectionPath: hit.sectionPath,
                pageNo: hit.pageNo,
                pageEnd: hit.pageEnd,
                chunkType: hit.chunkType,
                sourceType: metaByDoc.get(hit.docId)?.sourceType ?? 'text',
                docVersion: metaByDoc.get(hit.docId)?.docVersion ?? null,
                effectiveDate: metaByDoc.get(hit.docId)?.effectiveDate ?? null,
              }));
            if (visibleInfHits.length) {
              const reranked = await rerankHits(visibleInfHits, query, deps.rerank, deps.rerankMaxCandidates);
              const parents = await parentContextMap(store, ctx.tenant_id, reranked);
              const aggregated = aggregateChunkHits(reranked, parents, topK);
              const visual = await visualPageHits(store, ctx, query, deps, searchDepts, restricted, topK);
              const fused = fuseVisualHits(aggregated, visual, topK);
              return textResult(renderHits(fused), {
                count: fused.length,
                hits: fused,
                engine: 'infinity',
              });
            }
          } catch {
            // Infinity 异常不阻塞检索，静默降级到本地 BM25
          }
        }

        // —— 本地 BM25 降级路径：这时才把候选集从存储层取回来。
        //    scope 已经**下推到 SQL** ⇒ 取回的就是能看见的那些，不用把全库搬进内存。
        const all = await store.listKnowledgeDocs(ctx.tenant_id, scope);
        const visible = all.filter(
          (d) =>
            canViewKnowledgeDoc(
              {
                tenantId: ctx.tenant_id,
                deptIds: [...searchDepts],
                sensitivity: ctx.sensitivity,
                restricted,
              },
              d,
            ) && effectiveInRange(d.effectiveDate),
        );

        if (visible.length === 0) {
          return textResult('未检索到权限范围内的文档。', { count: 0, hits: [] });
        }

        const queryTerms = tokenize(query);
        // 块级 BM25：PDF 文档按 child 块打分；纯文本文档（无分块）把整篇当一条逻辑块。
        const allChunkRows =
          typeof store.listAllKnowledgeChunks === 'function'
            ? await store.listAllKnowledgeChunks(ctx.tenant_id).catch(() => [] as KnowledgeChunkRecord[])
            : [];
        const allChunks = allChunkRows.filter((c) => c.level === 'child');
        const chunksByDoc = new Map<string, KnowledgeChunkRecord[]>();
        for (const chunk of allChunks) {
          const list = chunksByDoc.get(chunk.docId) ?? [];
          list.push(chunk);
          chunksByDoc.set(chunk.docId, list);
        }
        interface Candidate {
          doc: (typeof visible)[number];
          chunkId: string;
          parentId: string | null;
          chunkIndex: number;
          sectionPath: string | null;
          pageNo: number | null;
          pageEnd: number | null;
          chunkType: string;
          content: string;
          contextSummary?: string | null;
        }
        const candidates: Candidate[] = [];
        for (const doc of visible) {
          const chunks = chunksByDoc.get(doc.id);
          if (chunks && chunks.length) {
            for (const chunk of chunks) {
              candidates.push({
                doc,
                chunkId: chunk.id,
                parentId: chunk.parentId ?? null,
                chunkIndex: chunk.chunkIndex,
                sectionPath: chunk.sectionPath ?? null,
                pageNo: chunk.pageNo ?? null,
                pageEnd: chunk.pageEnd ?? null,
                chunkType: chunk.chunkType,
                content: chunk.content,
                contextSummary: chunk.contextSummary ?? null,
              });
            }
          } else {
            candidates.push({
              doc,
              chunkId: doc.id,
              parentId: null,
              chunkIndex: 0,
              sectionPath: null,
              pageNo: null,
              pageEnd: null,
              chunkType: 'text',
              content: doc.content,
              contextSummary: null,
            });
          }
        }
        const candidateTokens = candidates.map((c) =>
          tokenize(`${c.doc.title}\n${chunkSearchText(c.doc.title, c.sectionPath, c.pageNo, c.content, c.contextSummary)}`),
        );
        const avgLen = candidateTokens.reduce((a, t) => a + t.length, 0) / Math.max(1, candidateTokens.length);
        const df = new Map<string, number>();
        for (const terms of candidateTokens) {
          for (const t of new Set(terms)) df.set(t, (df.get(t) ?? 0) + 1);
        }
        const N = candidates.length;
        const idf = new Map<string, number>();
        for (const [t, d] of df) idf.set(t, Math.log(1 + (N - d + 0.5) / (d + 0.5)));

        const allParents = allChunkRows.filter((c) => c.level === 'parent');
        const parentMap = new Map(allParents.map((p) => [p.id, p.content]));

        const scored = candidates
          .map((candidate, i) => ({
            candidate,
            score: bm25(queryTerms, candidateTokens[i], candidateTokens[i].length, avgLen, idf),
          }))
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score);

        const rawHits: KnowledgeHit[] = scored.map((x) => ({
          docId: x.candidate.doc.id,
          title: x.candidate.doc.title,
          deptId: x.candidate.doc.deptId,
          sensitivity: x.candidate.doc.sensitivity,
          score: Number(x.score.toFixed(4)),
          snippet: x.candidate.content.slice(0, 400),
          chunkId: x.candidate.chunkId,
          parentId: x.candidate.parentId,
          chunkIndex: x.candidate.chunkIndex,
          sectionPath: x.candidate.sectionPath,
          pageNo: x.candidate.pageNo,
          pageEnd: x.candidate.pageEnd,
          chunkType: x.candidate.chunkType,
          sourceType: x.candidate.doc.sourceType ?? 'text',
          docVersion: x.candidate.doc.docVersion ?? null,
          effectiveDate: x.candidate.doc.effectiveDate ?? null,
        }));
        const reranked = await rerankHits(rawHits, query, deps.rerank, deps.rerankMaxCandidates);
        const hits = aggregateChunkHits(reranked, parentMap, topK);
        const visual = await visualPageHits(store, ctx, query, deps, searchDepts, restricted, topK);
        const fused = fuseVisualHits(hits, visual, topK);

        recordSearchCacheMiss();
        const localResult = textResult(renderHits(fused), { count: fused.length, hits: fused, engine: 'local-bm25' });
        const entry = { at: Date.now(), result: localResult };
        bm25Cache.set(localKey, entry);
        if (bm25Cache.size > 200) {
          const oldest = bm25Cache.keys().next().value;
          if (oldest !== undefined) bm25Cache.delete(oldest);
        }
        if (deps.cache && sharedKey) {
          try {
            await deps.cache.set(sharedKey, entry, 1);
          } catch (err) {
            recordSearchCacheDegraded();
            log.warn('BM25 共享缓存写入失败', { error: String(err) });
          }
        }
        return localResult;
      },
    },
    {
      name: 'knowledge.list_documents',
      title: '文档列表',
      description: '列出当前用户权限范围内的知识库文档。',
      inputSchema: {},
      meta: { requiresConfirmation: false, readOnly: true, sensitivity: 'internal', dataScope: 'tenant+dept', requiresConfirmedIdentity: false },
      async handler(args) {
        const ctx = ctxFrom(args);
        const clearance = CLEARANCE[ctx.sensitivity];
        const restricted = ctxRestrictionReason(ctx) !== null;
        const depts = ctxDepartments(ctx);
        // 列表同样要按密级过滤：只按部门过滤会让低密级用户
        // 看到本部门「绝密」文档的标题与存在性（见 8.1 数据分级）。
        const docs = (await store.listKnowledgeDocs(ctx.tenant_id)).filter((d) =>
          canViewKnowledgeDoc(
            {
              tenantId: ctx.tenant_id,
              deptIds: [...depts],
              sensitivity: ctx.sensitivity,
              restricted,
            },
            d,
          ),
        );
        return textResult(
          docs
            .map(
              (d) =>
                `${d.id} | ${d.title} | 部门 ${d.deptId} | 密级 ${d.sensitivity}` +
                (d.sourceType && d.sourceType !== 'text'
                  ? ` | ${PARSED_SOURCE_LABEL[d.sourceType] ?? d.sourceType} ${d.pageCount ?? '?'} ${parsedPageUnit(d.sourceType)}`
                  : ''),
            )
            .join('\n') || '暂无文档',
          { count: docs.length },
        );
      },
    },
    {
      name: 'knowledge.upsert_document',
      title: '写入文档',
      description: '新增或更新知识库文档（写操作，需人工确认）。',
      inputSchema: {
        id: z.string().optional().describe('文档 ID，留空则新建'),
        title: z.string().describe('标题'),
        content: z.string().describe('正文'),
        deptId: z.string().describe('归属部门'),
        sensitivity: z.enum(['public', 'internal', 'confidential']).describe('密级'),
      },
      meta: { requiresConfirmation: true, sensitivity: 'internal', dataScope: 'write', requiresConfirmedIdentity: true },
      async handler(args) {
        const ctx = ctxFrom(args);
        const id = String(args.id ?? `doc-${uuid()}`);
        const targetDept = String(args.deptId ?? ctx.dept_id);
        const targetSensitivity = (args.sensitivity as SensitivityLevel) ?? 'internal';
        // 写操作的部门与密级授权（见 5.2 行级过滤、8.1 数据分级）：
        // 非管理员只能写自己的部门，且不能把文档抬到高于自身密级的档位，
        // 也不能覆盖高于自身密级的既有文档（否则可借改写顺带降密）。
        //
        // ⚠ Batch 2 / C6：**受限身份禁止写入**，且**无有效部门时禁止写入**。
        //
        // 无部门时 `targetDept` 会是空串，而 `ctxDepartments()` 恰好返回 `{''}` ——
        // 于是 `depts.has('')` 为真，**空部门写入会被放行**：
        // 文档落到一个空部门里，既不属于任何真实部门，也读不回来。
        // 这正是 C6 要修的 P0-2（原来未映射用户全落进 `dept-general` 并持续积累文档）。
        //
        // ⚠ 补记（实测发现的死守卫）：上面那段注释描述的洞，**光靠 `depts.size === 0`
        // 拦不住** —— 过去的 `ctxDepartments()` 返回 `{''}`（size = 1，不是 0），
        // 那道守卫**永远不可达**，而 `depts.has('')` 仍为真。
        // 真正的修法是让 `ctxDepartments()` 不再把空串算成部门（见该函数）。
        // 这里再加一道**显式**的目标部门校验，管理员那条路（跳过部门检查）也一并堵上。
        if ((ctx.missing_attributes?.length ?? 0) > 0) {
          return errorResult(
            `身份属性未确认（缺失或无效：${ctx.missing_attributes!.join('、')}），禁止写入知识库。请联系管理员补齐或修正属性后重试。`,
          );
        }
        // ⚠ 无租户归属 ⇒ 不许写入。`ctxFrom` 不再把空租户兜底成默认租户，
        // 所以这里必须显式拦住：否则文档会落进 `tenant_id=''` —— 一个不存在的租户，
        // 写得进去、谁都读不回来（与「空部门写入」同一类洞）。
        if (!ctx.tenant_id) {
          return errorResult(
            '当前身份没有租户归属，禁止写入知识库。请联系管理员补齐租户属性后重试。',
          );
        }
        if (!targetDept) {
          return errorResult(
            '缺少归属部门（deptId），拒绝写入：当前身份没有有效部门，请指定一个有效部门后重试。',
          );
        }
        if (!ctxIsAdmin(ctx)) {
          const depts = ctxDepartments(ctx);
          if (depts.size === 0) {
            return errorResult('当前身份没有有效部门，禁止写入知识库。请联系管理员补齐部门属性后重试。');
          }
          if (!depts.has(targetDept)) {
            return errorResult(`无权写入部门 ${targetDept} 的知识库文档，已拒绝。`);
          }
          const clearance = CLEARANCE[ctx.sensitivity];
          if (CLEARANCE[targetSensitivity] > clearance) {
            return errorResult('文档密级高于当前用户密级，已拒绝写入。');
          }
          const existing = await store.getKnowledgeDoc(ctx.tenant_id, id);
          if (existing && CLEARANCE[existing.sensitivity] > clearance) {
            return errorResult(`文档 ${id} 的密级高于当前用户密级，无权改写。`);
          }
        }
        const doc = {
          id,
          tenantId: ctx.tenant_id,
          deptId: targetDept,
          title: String(args.title ?? ''),
          content: String(args.content ?? ''),
          sensitivity: targetSensitivity,
          ownerId: ctx.user_id,
          updatedAt: new Date().toISOString(),
        };
        const priorText = typeof store.getKnowledgeDoc === 'function'
          ? await store.getKnowledgeDoc(ctx.tenant_id, id)
          : undefined;
        if (priorText && typeof store.snapshotKnowledgeDocVersion === 'function') {
          await store.snapshotKnowledgeDocVersion(ctx.tenant_id, priorText, [], ctx.user_id);
        }
        const written = await store.upsertKnowledgeDoc(doc);
        if (!written) return errorResult(`文档 ${id} 属于其他租户，拒绝覆盖。`);
        // 同步到 Infinity 检索引擎（不可用时忽略，本地检索仍生效）
        if (deps.infinity?.isAvailable) {
          // 必须带上向量：不带向量写入的行在 dense 召回时等价于「没有向量」，
          // 文档就永远召不回来（全文检索仍能命中，掩盖了问题）。
          // 文档侧用 passage 前缀，与查询侧的 query 前缀区分。
          let embedding: number[] | undefined;
          if (deps.tei) {
            try {
              const text = deps.tei.withPassagePrefix(`${doc.title}\n${doc.content}`);
              embedding = (await deps.tei.embed([text]))[0];
            } catch {
              embedding = undefined;
            }
          }
          await deps.infinity.upsert({
            docId: doc.id,
            tenantId: doc.tenantId,
            deptId: doc.deptId,
            sensitivity: doc.sensitivity,
            title: doc.title,
            content: doc.content,
            updatedAt: doc.updatedAt,
            embedding,
          });
        }
        return textResult(`文档 ${id} 已写入知识库。`, { id });
      },
    },
    {
      name: 'knowledge.upsert_pdf_document',
      title: '写入解析型文件文档（PDF / Word / Excel / PPT）',
      description: '审批回放专用：把暂存在 staging 的 PDF / Word / Excel / PPT 解析结果写入知识库并建立分块索引。',
      inputSchema: {
        stagingId: z.string().describe('审批前暂存解析结果的 staging ID'),
        id: z.string().describe('文档 ID'),
        title: z.string().describe('标题'),
        deptId: z.string().describe('归属部门'),
        sensitivity: z.enum(['public', 'internal', 'confidential']).describe('密级'),
        sourceName: z.string().optional(),
        sourceSize: z.number().optional(),
        sourceSha256: z.string().optional(),
        sourceObjectKey: z.string().optional(),
        sourceType: z.enum(['pdf', 'docx', 'xlsx', 'pptx']).optional().describe('来源文件类型（缺省 pdf，兼容旧审批单）'),
        sourceMime: z.string().optional().describe('来源文件 MIME（缺省按 sourceType 推导）'),
        pageCount: z.number().optional(),
        chunkCount: z.number().optional(),
        charCount: z.number().optional(),
        parseVersion: z.string().optional(),
        parseQuality: z.enum(['ok', 'low']).optional(),
        docVersion: z.string().optional().describe('文档版本（如 v2.1 / 2026修订版）'),
        effectiveDate: z.string().optional().describe('生效日期（YYYY-MM-DD）'),
      },
      meta: { requiresConfirmation: true, sensitivity: 'internal', dataScope: 'write', requiresConfirmedIdentity: true, internalOnly: true },
      async handler(args) {
        const ctx = ctxFrom(args);
        const sessionId = String((args.__ctx as { session_id?: string } | undefined)?.session_id ?? '');
        if (sessionId !== 'console') {
          return errorResult('knowledge.upsert_pdf_document 仅供控制台解析型文件上传（PDF/Word/Excel/PPT）的审批回放使用，不可由 Agent 直接调用。');
        }
        const sourceType = (args.sourceType ?? 'pdf') as ParsedSourceType;
        if (!(sourceType in PARSED_SOURCE_MIME)) {
          return errorResult('sourceType 必须是 pdf / docx / xlsx / pptx。');
        }
        const sourceMime = args.sourceMime ? String(args.sourceMime) : PARSED_SOURCE_MIME[sourceType];
        const sourceLabel = PARSED_SOURCE_LABEL[sourceType];
        const docVersion = args.docVersion ? String(args.docVersion).trim().slice(0, 64) : undefined;
        const effectiveDate = args.effectiveDate ? String(args.effectiveDate).trim() : undefined;
        if (effectiveDate && !/^\d{4}-\d{2}-\d{2}$/.test(effectiveDate)) {
          return errorResult('生效日期格式必须是 YYYY-MM-DD。');
        }
        const id = String(args.id ?? '');
        const stagingId = String(args.stagingId ?? '');
        const targetDept = String(args.deptId ?? ctx.dept_id);
        const targetSensitivity = (args.sensitivity as SensitivityLevel) ?? 'internal';
        if ((ctx.missing_attributes?.length ?? 0) > 0) {
          return errorResult(
            `身份属性未确认（缺失或无效：${ctx.missing_attributes!.join('、')}），禁止写入知识库。请联系管理员补齐或修正属性后重试。`,
          );
        }
        if (!ctx.tenant_id) return errorResult('当前身份没有租户归属，禁止写入知识库。');
        if (!targetDept) return errorResult('缺少归属部门（deptId），拒绝写入。');
        if (!ctxIsAdmin(ctx)) {
          const depts = ctxDepartments(ctx);
          if (depts.size === 0) return errorResult('当前身份没有有效部门，禁止写入知识库。');
          if (!depts.has(targetDept)) return errorResult(`无权写入部门 ${targetDept} 的知识库文档，已拒绝。`);
          if (CLEARANCE[targetSensitivity] > CLEARANCE[ctx.sensitivity]) {
            return errorResult('文档密级高于当前用户密级，已拒绝写入。');
          }
        }
        const staging = await store.getKnowledgeStaging(ctx.tenant_id, stagingId);
        if (!staging || staging.docId !== id) {
          return errorResult('暂存解析结果不存在或已过期（需重新上传并提交审批）。');
        }
        if (staging.expiresAt <= new Date().toISOString()) {
          await store.deleteKnowledgeStaging(ctx.tenant_id, stagingId).catch(() => false);
          return errorResult('暂存解析结果已过期（需重新上传并提交审批）。');
        }
        let payload: {
          markdown?: string;
          pageCount?: number;
          parseQuality?: 'ok' | 'low';
          parseVersion?: string;
          chunks?: KnowledgeChunkRecord[];
        };
        try {
          payload = JSON.parse(staging.payload);
        } catch {
          return errorResult('暂存解析结果损坏，无法写入。');
        }
        const chunks = (payload.chunks ?? []).map((chunk) => ({
          ...chunk,
          tenantId: ctx.tenant_id,
          docId: id,
        }));
        if (!Array.isArray(chunks) || chunks.length === 0) {
          return errorResult('暂存解析结果没有可用的分块。');
        }
        const childChunks = chunks.filter((c) => c.level === 'child');
        const now = new Date().toISOString();
        const doc = {
          id,
          tenantId: ctx.tenant_id,
          deptId: targetDept,
          title: String(args.title ?? ''),
          content: String(payload.markdown ?? ''),
          sensitivity: targetSensitivity,
          ownerId: ctx.user_id,
          updatedAt: now,
          sourceType,
          sourceName: args.sourceName ? String(args.sourceName) : staging.objectKey.split('/').pop(),
          sourceMime,
          sourceSize: typeof args.sourceSize === 'number' ? args.sourceSize : undefined,
          sourceSha256: args.sourceSha256 ? String(args.sourceSha256) : staging.sha256,
          sourceObjectKey: staging.objectKey,
          pageCount: typeof args.pageCount === 'number' ? args.pageCount : payload.pageCount,
          parseQuality: (args.parseQuality as 'ok' | 'low' | undefined) ?? payload.parseQuality ?? 'ok',
          parseVersion: args.parseVersion ? String(args.parseVersion) : payload.parseVersion,
          chunkCount: childChunks.length,
          ...(docVersion ? { docVersion } : {}),
          ...(effectiveDate ? { effectiveDate } : {}),
        };
        const priorDoc = typeof store.getKnowledgeDoc === 'function'
          ? await store.getKnowledgeDoc(ctx.tenant_id, id)
          : undefined;
        if (priorDoc && typeof store.snapshotKnowledgeDocVersion === 'function' && typeof store.listKnowledgeChunks === 'function') {
          const priorChunks = await store.listKnowledgeChunks(ctx.tenant_id, id);
          await store.snapshotKnowledgeDocVersion(ctx.tenant_id, priorDoc, priorChunks, ctx.user_id);
        }
        const written = await store.upsertKnowledgeDocWithChunks(doc, chunks);
        if (!written) return errorResult(`文档 ${id} 属于其他租户，拒绝覆盖。`);

        // 同步块级索引到 Infinity（不可用时忽略，本地 BM25 仍生效）
        await syncChunksToInfinity(deps, doc, childChunks);
        await store.deleteKnowledgeStaging(ctx.tenant_id, stagingId).catch(() => false);
        return textResult(`${sourceLabel} 文档 ${id} 已写入知识库（${childChunks.length} 个检索块）。`, {
          id,
          chunkCount: childChunks.length,
        });
      },
    },
    {
      name: 'knowledge.reindex_pdf_document',
      title: '刷新 PDF 文档的块级索引',
      description: '内部流程专用：按库里的分块（含 context_summary）重建该文档在检索引擎里的块级索引。',
      inputSchema: {
        id: z.string().describe('文档 ID'),
      },
      // 不做人工确认：这是**系统内部刷新**（审批通过后的后台 Contextual 回写），
      // 不是用户发起的新写操作；只允许控制台内部调用（session_id === 'console'）。
      meta: { requiresConfirmation: false, sensitivity: 'internal', dataScope: 'write', requiresConfirmedIdentity: true, internalOnly: true },
      async handler(args) {
        const ctx = ctxFrom(args);
        const sessionId = String((args.__ctx as { session_id?: string } | undefined)?.session_id ?? '');
        if (sessionId !== 'console') {
          return errorResult('knowledge.reindex_pdf_document 仅供控制台内部流程调用。');
        }
        const id = String(args.id ?? '');
        if (!id) return errorResult('必须给出文档 ID');
        if (!ctx.tenant_id) return errorResult('当前身份没有租户归属，拒绝刷新索引。');
        const doc = await store.getKnowledgeDoc(ctx.tenant_id, id);
        if (!doc) return errorResult(`文档 ${id} 不存在或不属于当前租户。`);
        const chunks = await store.listKnowledgeChunks(ctx.tenant_id, id, 'child');
        if (chunks.length === 0) return errorResult(`文档 ${id} 没有可索引的分块。`);
        await syncChunksToInfinity(deps, doc, chunks);
        return textResult(`文档 ${id} 的块级索引已刷新（${chunks.length} 块）。`, {
          id,
          chunkCount: chunks.length,
          indexed: Boolean(deps.infinity?.isAvailable),
        });
      },
    },
    {
      name: 'knowledge.delete_document',
      title: '删除文档',
      description: '从知识库删除文档（破坏性操作，需人工确认）。',
      inputSchema: { id: z.string().describe('文档 ID') },
      meta: { requiresConfirmation: true, sensitivity: 'internal', dataScope: 'write', requiresConfirmedIdentity: true },
      async handler(args) {
        const ctx = ctxFrom(args);
        const id = String(args.id ?? '');
        if ((ctx.missing_attributes?.length ?? 0) > 0) {
          return errorResult(
            `身份属性未确认（缺失或无效：${ctx.missing_attributes!.join('、')}），禁止删除知识库文档。请联系管理员补齐或修正属性后重试。`,
          );
        }
        // 删除同样要受部门授权约束：非管理员只能删本部门的文档，
        // 否则「审批一次即可删掉别人部门整库文档」是明确的越权面。
        if (!ctxIsAdmin(ctx)) {
          const depts = ctxDepartments(ctx);
          // 按 id 单查即可，不必为此把整租户的知识表拉进内存。
          const target = await store.getKnowledgeDoc(ctx.tenant_id, id);
          if (target && target.deptId !== 'all' && !depts.has(target.deptId)) {
            return errorResult(`无权删除部门 ${target.deptId} 的文档，已拒绝。`);
          }
          if (target && CLEARANCE[target.sensitivity] > CLEARANCE[ctx.sensitivity]) {
            return errorResult(`文档 ${id} 的密级高于当前用户密级，无权删除。`);
          }
        }
        const deleted = await store.deleteKnowledgeDoc(id, ctx.tenant_id);
        if (!deleted) return errorResult(`文档 ${id} 不存在或不属于当前租户，未删除。`);
        // 同步清理 Infinity 索引 —— 早期版本只删了主库，导致已删文档的向量
        // 仍留在检索引擎里，召回后返回「文档不存在」的空壳结果。
        if (deps.infinity?.isAvailable) {
          await deps.infinity.deleteByFilter(`doc_id = '${id.replace(/'/g, "''")}'`);
        }
        return textResult(`文档 ${id} 已删除。`, { id });
      },
    },
  ];
  return tools.map((tool) => {
    if (!invalidateHandlers.has(tool.name)) return tool;
    return {
      ...tool,
      async handler(args: Record<string, unknown>) {
        const result = await tool.handler(args);
        const tenantId = typeof (args.__ctx as { tenant_id?: unknown } | undefined)?.tenant_id === 'string'
          ? String((args.__ctx as { tenant_id: string }).tenant_id)
          : '';
        await clearBm25Cache(tenantId);
        return result;
      },
    } as McpToolDef;
  });

}

/** 解析型来源的页口径单位：xlsx 为工作表、pptx 为幻灯片，其余沿用页。 */
function parsedPageUnit(sourceType?: string | null): string {
  if (sourceType === 'xlsx') return '个工作表';
  if (sourceType === 'pptx') return '张幻灯片';
  return '页';
}

/** 命中页位置的人读文案（按来源类型区分页 / 工作表 / 幻灯片）。 */
export function hitPageLabel(sourceType: string | null | undefined, pageNo: number): string {
  if (sourceType === 'xlsx') return `第 ${pageNo} 个工作表`;
  if (sourceType === 'pptx') return `第 ${pageNo} 张幻灯片`;
  return `第 ${pageNo} 页`;
}

/** 命中结果统一渲染 —— 带来源标注（含页码引用），便于 Agent 溯源 */
export function renderHits(
  hits: {
    docId: string;
    title: string;
    sensitivity: string;
    score: number;
    snippet: string;
    pageNo?: number | null;
    sectionPath?: string | null;
    sourceType?: string | null;
    context?: string;
  }[],
): string {
  if (!hits.length) return '未检索到权限范围内的文档。';
  return hits
    .map((h, i) => {
      // 引用方括号维持 p.N 约定（下游引用解析依赖该格式），人读位置按来源类型区分。
      const page = h.pageNo ? `，${hitPageLabel(h.sourceType, h.pageNo)} [${h.title}, p.${h.pageNo}]` : '';
      const section = h.sectionPath ? `，章节「${h.sectionPath}」` : '';
      return `[${i + 1}] 《${h.title}》${page}（来源 ${h.docId}${section}，密级 ${h.sensitivity}，得分 ${h.score}）\n${h.context ?? h.snippet}`;
    })
    .join('\n\n');
}
