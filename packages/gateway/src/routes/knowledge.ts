/**
 * 知识库管理接口 —— 控制台「知识库」页的后端。
 *
 * 数据位置：平台真正的业务知识在主库的 knowledge_docs 表（见 4.2 知识库划分），
 * 由 knowledge MCP 服务负责「召回前过滤 + 混合打分」检索，并同步到 Infinity。
 * RAGFlow 是同一职责的**外购/可选组件**（PDF 3.1 组件总览里的 P1 项），
 * 本平台的 Agent 检索链路并不走它 —— 两者数据互不相通。
 *
 * 可见性口径（与 knowledge MCP 工具保持一致，见 5.2 召回前过滤）：
 *   1. 租户隔离：只能看自己租户的文档
 *   2. **密级优先**：文档密级高于本人密级的一律不可见（管理员也不例外）
 *   3. 部门隔离：管理员跨部门可见；普通用户只能看本部门 + dept_id='all' 的文档
 *
 * 写操作（增/删）**不直接执行**：只生成审批单（202 + approvalId），
 * 由另一位有审批权限的人在「审批中心」通过后才真正落库 ——
 * 与 Agent 调用需确认工具走同一条 HITL 链路（见 4.1 HITL）。
 */
import express, { Router, type Request, type Response } from 'express';
import {
  asyncHandler,
  config,
  createLogger,
  identityDepartmentIds,
  identityIsRestricted,
  identityRestrictionMessage,
  snapshotApprovalAuthorizationEpoch,
  type ApprovalRequest,
  type Identity,
  type KnowledgeDoc,
  uuid,
} from '@eap/platform-core';
import type { AppContext } from '../context.js';
import { requireIdentity } from '@eap/auth-middleware';
import { PdfParseError, sha256Hex } from '../knowledge/pdf.js';
import { parsePdfWithFallback } from '../knowledge/parsers.js';
import { chunkParsedDocument, materializeChunks } from '../knowledge/chunk.js';
import { generateChunkContexts, generateChunkContextsWithChat } from '../knowledge/contextual.js';
import { embedWithVisualService, renderPdfPageImages } from '../knowledge/page-images.js';

const log = createLogger('gateway:route:knowledge');

/** 可发起知识库写操作的角色（平台管理员） */
const WRITER_ROLES = new Set(['admin', 'platform-admin']);
/** 密级准入等级 —— 与 knowledge MCP 服务的 CLEARANCE 一致 */
const CLEARANCE: Record<string, number> = { public: 0, internal: 1, confidential: 2 };

/** 写操作对应的工具名 —— 审批单按此标识，执行时回放对应 MCP 工具 */
export const KB_UPSERT_TOOL = 'knowledge.upsert_document';
export const KB_DELETE_TOOL = 'knowledge.delete_document';
/** PDF 上传（审批回放专用，见 docs/knowledge-pdf-design.md 3.4） */
export const KB_UPSERT_PDF_TOOL = 'knowledge.upsert_pdf_document';

/** 文档摘要 —— 列表接口不返回全文，避免一次拉取大量正文 */
export interface KnowledgeSummary {
  id: string;
  title: string;
  deptId: string;
  sensitivity: string;
  ownerId: string;
  updatedAt: string;
  contentLength: number;
  snippet: string;
  /** 来源：text = 纯文本；pdf = 上传 PDF 解析入库 */
  sourceType?: 'text' | 'pdf';
  pageCount?: number | null;
  parseQuality?: 'ok' | 'low' | null;
}

/** 判断文档对某身份是否可见（密级优先，其次部门） */
export function isDocVisible(doc: KnowledgeDoc, identity: Identity): boolean {
  if (doc.tenantId !== identity.tenantId) return false;
  // 未确认的身份不信任部门、角色或密级声明，只能读取全员可见的非涉密文档。
  if (identityIsRestricted(identity)) {
    return doc.deptId === 'all' && (CLEARANCE[doc.sensitivity] ?? CLEARANCE.internal) < CLEARANCE.confidential;
  }
  // 密级是硬约束：管理员也不越级查看
  const clearance = CLEARANCE[identity.sensitivity] ?? CLEARANCE.internal;
  if ((CLEARANCE[doc.sensitivity] ?? CLEARANCE.internal) > clearance) return false;
  if (WRITER_ROLES.has(identity.role)) return true;
  // ⚠ Batch 2 / C6：部门口径统一走 `identityDepartmentIds()`。
  //
  // 原来这里只比 `identity.deptId`（主部门）—— 多部门用户的主部门之外看不到，
  // 与检索侧（MCP 的 `ctxDepartments()` 取并集）**口径不一致**：
  // 「控制台列表里没有、检索却能搜到」。
  //
  // 无有效部门（受限身份）时，只能看 `deptId='all'` 的全员可见文档。
  const depts = identityDepartmentIds(identity);
  if (depts.length === 0) return doc.deptId === 'all';
  return doc.deptId === 'all' || depts.includes(doc.deptId);
}

/** 按可见性过滤文档列表 */
export function visibleDocs(docs: KnowledgeDoc[], identity: Identity): KnowledgeDoc[] {
  return docs.filter((d) => isDocVisible(d, identity));
}

/** 列表项 → 摘要 */
function toSummary(doc: KnowledgeDoc): KnowledgeSummary {
  return {
    id: doc.id,
    title: doc.title,
    deptId: doc.deptId,
    sensitivity: doc.sensitivity,
    ownerId: doc.ownerId,
    updatedAt: doc.updatedAt,
    contentLength: doc.content.length,
    snippet: doc.content.slice(0, 120),
    sourceType: doc.sourceType ?? 'text',
    pageCount: doc.pageCount ?? null,
    parseQuality: doc.parseQuality ?? null,
  };
}

/**
 * 审批通过后执行知识库写操作。
 *
 * 仅用于普通知识库审批，由 /v1/admin/approvals/:id/decide 在判定为 approved 时调用；
 * 关联工作流运行的审批不经过这里，避免与工作流节点恢复执行重复。
 * 用**申请人**的身份上下文执行（owner 记为申请人），审批人另行记入审计。
 */
export async function executeApprovedKnowledgeWrite(
  ctx: AppContext,
  approval: ApprovalRequest,
  decidedBy: string,
): Promise<{ ok: boolean; message: string }> {
  if (
    approval.tool !== KB_UPSERT_TOOL &&
    approval.tool !== KB_DELETE_TOOL &&
    approval.tool !== KB_UPSERT_PDF_TOOL
  ) {
    return { ok: false, message: '不是知识库写操作' };
  }
  const args = (approval.args ?? {}) as Record<string, unknown>;
  // 删除 / 覆盖 PDF 文档时记住旧对象 key：执行成功后清理对象存储（失败不删）。
  const oldDoc =
    approval.tool === KB_DELETE_TOOL || approval.tool === KB_UPSERT_PDF_TOOL
      ? await ctx.store.getKnowledgeDoc(approval.tenantId, String(args.id ?? ''))
      : undefined;
  const oldPageImages = oldDoc
    ? await ctx.store.listKnowledgePageImages(approval.tenantId, oldDoc.id).catch(() => [])
    : [];

  // —— **用审批单里记录的申请人身份范围**执行（Batch 2 / C2 第十九批 ·
  //    门控契约 §3 第 4 条）。
  //
  // 以前这里硬编码了一个**提权身份**（`role: 'platform-admin'` +
  // `sensitivity: 'confidential'` + 目标部门）→ MCP 侧的部门 / 密级
  // **二次校验**对着一个**虚构身份**跑，**永远不可能失败** → 那是装饰品。
  //
  // 现在执行身份 = **申请人本人**（审批绑定本来就要求
  // `approval.userId === identity.userId`，见 `packages/gateway/src/mcp/registry.ts`），
  // 其角色 / 部门 / 密级取**申请时记录的真实范围** ——
  // 审批**只**解除「需要人工确认」那道门，**不**抬高申请人的权限范围。
  //
  // ⚠ 旧审批单没有这个字段（**没有**记录申请人的范围）→ **fail-closed**：
  //   拒绝执行，而不是「提权跑一次看看」。
  const scope = approval.identityScope;
  if (!scope) {
    return {
      ok: false,
      message:
        '该审批单没有记录申请人的身份范围，无法安全执行（拒绝提权写入）。请让申请人重新发起一次写请求。',
    };
  }
  const identity: Identity = {
    tenantId: approval.tenantId,
    userId: approval.userId,
    role: scope.role,
    deptId: scope.deptId,
    scopes: [],
    sensitivity: scope.sensitivity,
    claims: {
      approvedBy: decidedBy,
      // —— 多部门范围走 `claims`（与 `identityDepartmentIds()` 同口径：
      //    网关把它转成 `__ctx.dept_ids` 交给 MCP 侧做范围判定）。
      ...(scope.deptIds?.length ? { dept_ids: scope.deptIds } : {}),
    },
  };
  const outcome = await ctx.mcp.call({
    identity,
    serverId: 'knowledge',
    toolName: approval.tool,
    args,
    traceId: approval.traceId || `knowledge-${uuid()}`,
    approvalId: approval.id,
    sessionId: approval.sessionId,
  });
  if (outcome.ok && oldDoc?.sourceObjectKey) {
    // 删除文档或重传覆盖：旧 PDF 对象 + 原页图片一并清理（幂等，失败只记日志不推翻已成功的写入）。
    await ctx.objects.delete(oldDoc.sourceObjectKey).catch((err) => {
      log.warn('知识库旧 PDF 对象清理失败', { docId: oldDoc.id, error: String(err) });
    });
  }
  if (outcome.ok) {
    for (const image of oldPageImages) {
      await ctx.objects.delete(image.objectKey).catch((err) => {
        log.warn('知识库旧页图对象清理失败', { docId: image.docId, page: image.pageNo, error: String(err) });
      });
    }
  }
  return {
    ok: outcome.ok,
    message: outcome.ok ? '写入成功' : (outcome.content || '写入失败'),
  };
}

export function knowledgeRoutes(ctx: AppContext): Router {
  const router = Router();

  /** 仅平台管理员可发起写操作 */
  const assertWriter = (req: Request, res: Response): boolean => {
    const identity = requireIdentity(req);
    // ⚠ Batch 2 / C6：受限身份（属性未确认）**禁止写入** —— 不论角色。
    //
    // 为什么在角色检查之前：角色可能来自 IdP 映射也可能来自 realm 角色，
    // 而「属性没配」这件事本身就是「不知道这个人是谁」——
    // 在身份没确认之前，谈不上「谁可以写」。
    if (identityIsRestricted(identity)) {
      res.status(403).json({
        error: 'identity_attributes_unconfirmed',
        message: identityRestrictionMessage(identity),
        missingAttributes: identity.missingAttributes ?? [],
      });
      return false;
    }
    if (!WRITER_ROLES.has(identity.role)) {
      res.status(403).json({ error: 'forbidden', message: '知识库写操作仅限平台管理员' });
      return false;
    }
    return true;
  };

  /** 生成写操作的审批单并返回（不直接执行） */
  const requestWrite = async (
    req: Request,
    res: Response,
    tool: string,
    args: Record<string, unknown>,
    reason: string,
    extra: Record<string, unknown> = {},
  ): Promise<{ approvalId: string }> => {
    const identity = requireIdentity(req);
    const traceId = `knowledge-${uuid()}`;
    const authorizationEpoch = await snapshotApprovalAuthorizationEpoch(
      ctx.store,
      identity.tenantId,
      identity.userId,
    );
    const approval: ApprovalRequest = {
      id: uuid(),
      tenantId: identity.tenantId,
      userId: identity.userId,
      sessionId: 'console',
      traceId,
      tool,
      args,
      reason,
      status: 'pending',
      createdAt: new Date().toISOString(),
      // —— **记录申请人的身份范围**（门控契约 §3 第 4 条）——
      // 审批通过后要**代申请人**执行这次写入，而平台**无法**事后重建
      // 申请人的部门与密级（身份来自令牌，没有 `userId → 身份` 的存储）。
      identityScope: {
        role: identity.role,
        deptId: identity.deptId,
        deptIds: identityDepartmentIds(identity),
        sensitivity: identity.sensitivity,
      },
      authorizationEpoch,
    };
    await ctx.store.createApproval(approval);
    const auditReason =
      tool === KB_UPSERT_PDF_TOOL
        ? 'knowledge.pdf.upload.requested'
        : `knowledge.${tool.endsWith('upsert_document') ? 'upsert.requested' : 'delete.requested'}`;
    await ctx.audit.record({
      kind: 'admin',
      identity,
      traceId,
      status: 'ok',
      reason: auditReason,
      // PDF 审批的 args 只有元数据（不含正文），可以原样记审计
      detail: { approvalId: approval.id, tool, args },
    });
    log.info('已生成知识库写操作审批单', { approvalId: approval.id, tool, user: identity.userId });
    res.status(202).json({
      data: {
        approvalId: approval.id,
        status: 'pending',
        tool,
        reason,
        createdAt: approval.createdAt,
        message: '已提交审批：需由另一位有审批权限的角色在「审批中心」通过后才会生效',
        ...extra,
      },
    });
    return { approvalId: approval.id };
  };

  // —— 列表（支持按部门 / 密级 / 关键字过滤）——
  router.get('/v1/knowledge/docs', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const all = await ctx.store.listKnowledgeDocs(identity.tenantId);
    let docs = visibleDocs(all, identity);

    const dept = req.query.dept_id as string | undefined;
    if (dept) docs = docs.filter((d) => d.deptId === dept);
    const sens = req.query.sensitivity as string | undefined;
    if (sens) docs = docs.filter((d) => d.sensitivity === sens);
    const q = (req.query.q as string | undefined)?.trim();
    if (q) {
      const kw = q.toLowerCase();
      docs = docs.filter(
        (d) => d.title.toLowerCase().includes(kw) || d.content.toLowerCase().includes(kw),
      );
    }

    docs.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
    const total = docs.length;
    const page = Math.max(1, Math.floor(Number(req.query.page ?? 1)) || 1);
    const pageSize = Math.min(200, Math.max(1, Math.floor(Number(req.query.pageSize ?? 50)) || 50));
    const start = (page - 1) * pageSize;
    res.json({
      data: docs.slice(start, start + pageSize).map(toSummary),
      pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
    });
  }));

  // —— 详情（不可见即 404，不泄露文档是否存在）——
  router.get('/v1/knowledge/docs/:id', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const id = String(req.params.id);
    // 按 id 单查（不再全量拉取后 find）：全量拉取在文档多时是 O(全表) 的无用功，
    // 而且会把**正文**一起搬进内存。可见性判定仍走同源的 `isDocVisible`。
    const raw = await ctx.store.getKnowledgeDoc(identity.tenantId, id);
    const doc = raw && isDocVisible(raw, identity) ? raw : undefined;
    if (!doc) {
      res.status(404).json({ error: 'not_found', message: '文档不存在或无权查看' });
      return;
    }
    const source = {
      type: doc.sourceType ?? 'text',
      name: doc.sourceName ?? null,
      mime: doc.sourceMime ?? null,
      size: doc.sourceSize ?? null,
      sha256: doc.sourceSha256 ?? null,
      pageCount: doc.pageCount ?? null,
      chunkCount: doc.chunkCount ?? 0,
      parseVersion: doc.parseVersion ?? null,
      parseQuality: doc.parseQuality ?? null,
    };
    const pageImages = await ctx.store
      .listKnowledgePageImages(identity.tenantId, id)
      .catch(() => []);
    const wantChunks = String((req.query as Record<string, unknown>).chunks ?? '') === '1';
    const chunks = wantChunks
      ? (await ctx.store.listKnowledgeChunks(identity.tenantId, id, 'parent')).map((c) => ({
          id: c.id,
          chunkIndex: c.chunkIndex,
          sectionPath: c.sectionPath ?? null,
          pageNo: c.pageNo ?? null,
          pageEnd: c.pageEnd ?? null,
          chunkType: c.chunkType,
          content: c.content,
          contextSummary: c.contextSummary ?? null,
        }))
      : undefined;
    res.json({
      data: {
        ...doc,
        source,
        pageImages: pageImages.map((p) => ({ pageNo: p.pageNo, hasEmbedding: p.embeddingDim > 0 })),
        ...(chunks ? { chunks } : {}),
      },
    });
  }));

  // —— 原页图片（页图预览；权限口径与详情一致）——
  router.get('/v1/knowledge/docs/:id/pages/:page', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const id = String(req.params.id);
    const pageNo = Number(req.params.page);
    if (!Number.isInteger(pageNo) || pageNo < 1) {
      res.status(400).json({ error: 'bad_request', message: '页码必须是正整数' });
      return;
    }
    const raw = await ctx.store.getKnowledgeDoc(identity.tenantId, id);
    const doc = raw && isDocVisible(raw, identity) ? raw : undefined;
    if (!doc) {
      res.status(404).json({ error: 'not_found', message: '文档不存在或无权查看' });
      return;
    }
    const images = await ctx.store.listKnowledgePageImages(identity.tenantId, id);
    const image = images.find((item) => item.pageNo === pageNo);
    if (!image) {
      res.status(404).json({ error: 'not_found', message: '该页原图不存在' });
      return;
    }
    const body = await ctx.objects.get(image.objectKey);
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.send(body);
  }));

  // —— 原 PDF 查看（权限与详情同一口径；inline 给浏览器内置 PDF 阅读器）——
  router.get('/v1/knowledge/docs/:id/pdf', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const doc = await ctx.store.getKnowledgeDoc(identity.tenantId, String(req.params.id));
    if (!doc || !isDocVisible(doc, identity) || doc.sourceType !== 'pdf' || !doc.sourceObjectKey) {
      res.status(404).json({ error: 'not_found', message: 'PDF 原件不存在或无权查看' });
      return;
    }
    const body = await ctx.objects.get(doc.sourceObjectKey);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(doc.sourceName ?? 'document.pdf')}"`);
    res.send(body);
  }));

  // —— 检索测试（走 knowledge MCP 的真实检索链路：Infinity + BM25）——
  router.post('/v1/knowledge/search', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const query = String(req.body?.query ?? '').trim();
    if (!query) {
      res.status(400).json({ error: 'bad_request', message: '检索词不能为空' });
      return;
    }
    // topK 必须显式校验上下界：负数会让「条数上限」失效（slice(0, -N) 返回几乎全部候选），
    // 非数字经 JSON 序列化变 null 后由 MCP 参数校验拒绝，用户只会看到含糊的「检索失败」
    const rawTopK = req.body?.topK;
    const topK = rawTopK === undefined || rawTopK === null ? 5 : Number(rawTopK);
    if (!Number.isInteger(topK) || topK < 1 || topK > 20) {
      res.status(400).json({ error: 'bad_request', message: 'topK 必须是 1–20 的整数' });
      return;
    }

    // 管理员可跨部门检索：把租户内所有部门作为额外范围传给 MCP 工具
    let deptScope: string[] | undefined;
    if (WRITER_ROLES.has(identity.role)) {
      // 只要部门 ID 的集合，不必把整租户的文档（**含正文**）搬进内存。
      deptScope = (await ctx.store.listKnowledgeDeptIds(identity.tenantId)).filter((d) => d && d !== 'all');
    }

    const outcome = await ctx.mcp.call({
      identity,
      serverId: 'knowledge',
      toolName: 'knowledge.search',
      args: { query, topK, ...(deptScope?.length ? { deptScope: deptScope.join(',') } : {}) },
      traceId: `knowledge-search-${uuid()}`,
    });
    if (!outcome.ok) {
      res.status(400).json({ error: 'search_failed', message: outcome.content || '检索失败' });
      return;
    }
    const structured = (outcome.structured ?? {}) as { count?: number; hits?: unknown[]; engine?: string };
    res.json({
      data: {
        query,
        topK,
        engine: structured.engine ?? 'unknown',
        count: structured.count ?? 0,
        hits: structured.hits ?? [],
        content: outcome.content,
      },
    });
  }));

  // —— 新增 / 更新（生成审批单，审批通过后才落库）——
  router.post('/v1/knowledge/docs', asyncHandler(async (req: Request, res: Response) => {
    if (!assertWriter(req, res)) return;
    const body = req.body ?? {};
    const title = String(body.title ?? '').trim();
    const content = String(body.content ?? '').trim();
    if (!title || !content) {
      res.status(400).json({ error: 'bad_request', message: '标题与正文均不能为空' });
      return;
    }
    const sensitivity = String(body.sensitivity ?? 'internal');
    if (!(sensitivity in CLEARANCE)) {
      res.status(400).json({ error: 'bad_request', message: '密级必须是 public / internal / confidential' });
      return;
    }
    const id = body.id ? String(body.id) : `doc-${Date.now().toString(36)}`;
    const deptId = String(body.deptId ?? requireIdentity(req).deptId);
    await requestWrite(
      req,
      res,
      KB_UPSERT_TOOL,
      { id, title, content, deptId, sensitivity },
      `控制台写入知识库文档《${title}》`,
    );
  }));

  // —— 上传 PDF（解析 → 暂存 staging → 生成审批单；见 docs/knowledge-pdf-design.md）——
  const rawPdf = express.raw({ type: 'application/octet-stream', limit: config.knowledge.maxPdfBytes });
  // 中间件与路由分开注册：运行时守卫要求「路由 handler 必须是 asyncHandler 产物」，
  // 把 raw 解析器放在同一行的 handler 位置会被判成未包 asyncHandler 的路由。
  router.use('/v1/knowledge/pdf', rawPdf);
  router.post('/v1/knowledge/pdf', asyncHandler(async (req: Request, res: Response) => {
    if (!config.knowledge.pdfEnabled) {
      res.status(404).json({ error: 'knowledge_pdf_disabled', message: '当前环境未开启知识库 PDF 上传' });
      return;
    }
    if (!assertWriter(req, res)) return;
    const identity = requireIdentity(req);
    if (!Buffer.isBuffer(req.body)) {
      res.status(400).json({ error: 'bad_request', message: 'PDF 正文必须使用 application/octet-stream 上传' });
      return;
    }
    const buf = req.body as Buffer;
    const query = req.query as unknown as Record<string, unknown>;
    const sourceName = String(query.name ?? '').trim().slice(0, 200) || 'upload.pdf';
    const title = (String(query.title ?? '').trim() || sourceName.replace(/\.pdf$/i, '')).trim();
    if (!title) {
      res.status(400).json({ error: 'bad_request', message: '标题不能为空' });
      return;
    }
    const sensitivity = String(query.sensitivity ?? 'internal');
    if (!(sensitivity in CLEARANCE)) {
      res.status(400).json({ error: 'bad_request', message: '密级必须是 public / internal / confidential' });
      return;
    }
    const deptId = String(query.deptId ?? identity.deptId);
    const now = new Date().toISOString();

    let parsed;
    try {
      parsed = await parsePdfWithFallback(
        buf,
        {
          maxBytes: config.knowledge.maxPdfBytes,
          maxPages: config.knowledge.maxPdfPages,
          maxChars: config.knowledge.maxPdfChars,
          maxChunks: config.knowledge.maxChunks,
        },
        {
          requested: typeof query.parser === 'string' ? query.parser : undefined,
          defaultParser: config.knowledge.parser,
          doclingUrl: config.knowledge.doclingUrl,
          mineruUrl: config.knowledge.mineruUrl,
          timeoutMs: config.knowledge.parserTimeoutMs,
        },
      );
    } catch (err) {
      if (err instanceof PdfParseError) {
        res.status(err.status).json({ error: err.code, message: err.message });
        return;
      }
      throw err;
    }

    const drafts = chunkParsedDocument(parsed, {
      docTitle: title,
      chunkTargetTokens: config.knowledge.chunkTargetTokens,
      parentTargetTokens: config.knowledge.parentTargetTokens,
      maxChunks: config.knowledge.maxChunks,
    });
    const materialized = materializeChunks(drafts, () => uuid());
    const docId = `doc-${Date.now().toString(36)}-${uuid().slice(0, 8)}`;
    const sha256 = sha256Hex(buf);
    const objectKey = `knowledge/${encodeURIComponent(identity.tenantId)}/${docId}/${uuid()}.pdf`;
    const chunkRecords = materialized.map((c) => ({
      id: c.id,
      tenantId: identity.tenantId,
      docId,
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
      createdAt: now,
    }));
    // P1 Contextual Retrieval（默认关）：给子块生成背景说明，失败不阻塞入库。
    // 优先级：外部 OpenAI 兼容端点（配了 URL+model）→ 平台虚拟模型（走 LlmRouter，
    // 直接复用已配置的 MiniMax 等厂商凭据，无需在这里放 key；涉密身份被出网策略拒绝时跳过）。
    if (config.knowledge.contextualChunks) {
      const contextualChunks = chunkRecords as Array<{
        level: 'parent' | 'child';
        sectionPath?: string;
        content: string;
        contextSummary?: string;
      }>;
      if (config.knowledge.contextualUrl && config.knowledge.contextualModel) {
        await generateChunkContexts(contextualChunks, title, {
          url: config.knowledge.contextualUrl,
          model: config.knowledge.contextualModel,
          apiKey: config.knowledge.contextualApiKey,
          timeoutMs: config.knowledge.contextualTimeoutMs,
          maxChunks: config.knowledge.contextualMaxChunks,
        }).catch((err) => {
          log.warn('Contextual Retrieval（外部端点）生成失败，跳过上下文说明', { error: String(err) });
          return 0;
        });
      } else if (ctx.router) {
        const model = config.knowledge.contextualModel || 'fast-model';
        // 推理模型会把 maxTokens 先花在 thinking 上：给足预算（120 时正文常为空），
        // router 在正文为空时还会再翻倍重试一次。
        const contextualCount = await generateChunkContextsWithChat(
          contextualChunks,
          title,
          async (messages) => {
            const result = await ctx.router.chat(
              {
                model,
                messages,
                temperature: 0,
                maxTokens: 1024,
                sessionId: 'console',
                traceId: `knowledge-ctx-${uuid()}`,
              },
              identity,
            );
            return result.content;
          },
          config.knowledge.contextualMaxChunks,
        ).catch((err) => {
          log.warn('Contextual Retrieval（平台模型）生成失败，跳过上下文说明', {
            model,
            error: String(err).slice(0, 200),
          });
          return 0;
        });
        log.info('Contextual Retrieval（平台模型）完成', {
          model,
          chunks: contextualChunks.filter((c) => c.level === 'child').length,
          withContext: contextualCount,
        });
      }
    }
    const childCount = chunkRecords.filter((c) => c.level === 'child').length;

    // P2/P3 原页图片：渲染前 N 页存入对象存储；启用视觉索引时按路由策略生成页向量
    const pageImageObjects: string[] = [];
    if (config.knowledge.pageImagesEnabled) {
      try {
        const rendered = await renderPdfPageImages(buf, {
          maxPages: config.knowledge.pageImageMaxPages,
          scale: config.knowledge.pageImageScale,
        });
        const shouldIndexVisual =
          config.knowledge.visualEnabled &&
          Boolean(config.knowledge.visualUrl) &&
          (config.knowledge.visualAllPages || parsed.quality === 'low' || parsed.parser !== 'local-text');
        let embeddings: number[][] | undefined;
        if (shouldIndexVisual) {
          try {
            embeddings = await embedWithVisualService(
              config.knowledge.visualUrl,
              { images: rendered.map((r) => Buffer.from(r.png).toString('base64')) },
              config.knowledge.visualTimeoutMs,
            );
          } catch (err) {
            log.warn('页图向量化失败，仅保留页图预览', { error: String(err) });
          }
        }
        const records = [];
        for (let i = 0; i < rendered.length; i++) {
          const page = rendered[i];
          const key = `knowledge/${encodeURIComponent(identity.tenantId)}/${docId}/page-${page.pageNo}.png`;
          await ctx.objects.put(key, Buffer.from(page.png), 'image/png');
          pageImageObjects.push(key);
          const vector = embeddings?.[i];
          records.push({
            id: uuid(),
            tenantId: identity.tenantId,
            docId,
            pageNo: page.pageNo,
            objectKey: key,
            embedding: vector?.length ? JSON.stringify(vector) : undefined,
            embeddingDim: vector?.length ?? 0,
            createdAt: now,
          });
        }
        await ctx.store.replaceKnowledgePageImages(identity.tenantId, docId, records);
      } catch (err) {
        log.warn('页图渲染失败，跳过页图（不影响 PDF 入库）', { error: String(err) });
      }
    }

    const stagingId = uuid();
    const expiresAt = new Date(Date.now() + config.knowledge.stagingTtlHours * 3600_000).toISOString();
    const payload = JSON.stringify({
      markdown: parsed.markdown,
      pageCount: parsed.pageCount,
      charCount: parsed.charCount,
      parseQuality: parsed.quality,
      parseVersion: parsed.parserVersion,
      warnings: parsed.warnings,
      chunks: chunkRecords,
    });

    await ctx.store.deleteExpiredKnowledgeStaging(now).catch(() => undefined);
    await ctx.objects.put(objectKey, buf, 'application/pdf');
    try {
      await ctx.store.createKnowledgeStaging({
        id: stagingId,
        tenantId: identity.tenantId,
        docId,
        payload,
        payloadChars: parsed.charCount,
        sha256,
        objectKey,
        createdBy: identity.userId,
        createdAt: now,
        expiresAt,
      });
      await requestWrite(
        req,
        res,
        KB_UPSERT_PDF_TOOL,
        {
          stagingId,
          id: docId,
          title,
          deptId,
          sensitivity,
          sourceName,
          sourceSize: buf.length,
          sourceSha256: sha256,
          sourceObjectKey: objectKey,
          pageCount: parsed.pageCount,
          chunkCount: childCount,
          charCount: parsed.charCount,
          parseVersion: parsed.parserVersion,
          parseQuality: parsed.quality,
        },
        `控制台上传 PDF 知识文档《${title}》`,
        {
          stagingId,
          docId,
          pageCount: parsed.pageCount,
          chunkCount: childCount,
          charCount: parsed.charCount,
          parseQuality: parsed.quality,
          warnings: parsed.warnings,
        },
      );
    } catch (err) {
      await ctx.store.deleteKnowledgeStaging(identity.tenantId, stagingId).catch(() => false);
      await ctx.objects.delete(objectKey).catch(() => undefined);
      for (const key of pageImageObjects) await ctx.objects.delete(key).catch(() => undefined);
      await ctx.store.replaceKnowledgePageImages(identity.tenantId, docId, []).catch(() => undefined);
      throw err;
    }
  }));

  // —— 删除（生成审批单）——
  router.delete('/v1/knowledge/docs/:id', asyncHandler(async (req: Request, res: Response) => {
    if (!assertWriter(req, res)) return;
    const id = String(req.params.id);
    const identity = requireIdentity(req);
    // 删除同样按 id 单查：不需要为了拿一篇文档把整租户的知识表拉进内存。
    const doc = await ctx.store.getKnowledgeDoc(identity.tenantId, id);
    if (!doc) {
      res.status(404).json({ error: 'not_found', message: '文档不存在' });
      return;
    }
    // 密级仍受约束：不能删除高于自身密级的文档
    if (!isDocVisible(doc, identity)) {
      res.status(403).json({ error: 'forbidden', message: '文档密级高于当前身份，不可操作' });
      return;
    }
    await requestWrite(req, res, KB_DELETE_TOOL, { id }, `控制台删除知识库文档《${doc.title}》`);
  }));

  return router;
}
