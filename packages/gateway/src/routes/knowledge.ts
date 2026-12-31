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
  buildRateLimiter,
  config,
  createLogger,
  identityDepartmentIds,
  identityIsRestricted,
  identityRestrictionMessage,
  snapshotApprovalAuthorizationEpoch,
  type ApprovalRequest,
  type Identity,
  type KnowledgeDoc,
  type KnowledgeDocSummaryRecord,
  uuid,
} from '@eap/platform-core';
import type { AppContext } from '../context.js';
import { requireIdentity } from '@eap/auth-middleware';
import { PdfParseError, sha256Hex, type ParsedDocument } from '../knowledge/pdf.js';
import {
  OFFICE_LABEL,
  OfficeParseError,
  parseOfficeFile,
  type OfficeSourceType,
} from '../knowledge/office.js';
import { parsePdfWithFallback } from '../knowledge/parsers.js';
import { ParseBusyError, ParseGate } from '../knowledge/parse-gate.js';
import { RedisParseGate } from '../knowledge/parse-redis-gate.js';
import { parseOfficeFileIsolated } from '../knowledge/office-parse.js';
import { recordKnowledgeParse, recordKnowledgeParseDuration, recordKnowledgeParseGateDegraded, setKnowledgeParseQueue, recordKnowledgeRateLimitDegraded } from '../knowledge/parse-metrics.js';
import { UploadRateLimiter, type KnowledgeRateLimiter } from '../knowledge/upload-rate-limit.js';
import { RedisUploadRateLimiter } from '../knowledge/upload-rate-limit-redis.js';
import { recordRateLimitDegraded } from '../rate-limit-metrics.js';
import { mapWithConcurrency } from '../batch.js';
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
/** 内部流程专用：按库里的分块重建块级索引（审批通过后的后台 Contextual 回写用） */
export const KB_REINDEX_PDF_TOOL = 'knowledge.reindex_pdf_document';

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
  /** 来源：text = 纯文本；pdf/docx/xlsx/pptx = 上传解析入库（Office 复用 PDF 链路） */
  sourceType?: 'text' | 'pdf' | 'docx' | 'xlsx' | 'pptx';
  pageCount?: number | null;
  parseQuality?: 'ok' | 'low' | null;
  docVersion?: string | null;
  effectiveDate?: string | null;
  /** 最近一次后台 Contextual 任务状态（none = 从未运行 / 纯文本文档） */
  contextualStatus?: 'none' | 'running' | 'ok' | 'failed' | 'blocked';
}

/** 判断文档对某身份是否可见（密级优先，其次部门） */
export function isDocVisible(doc: Pick<KnowledgeDoc, 'tenantId' | 'deptId' | 'sensitivity'>, identity: Identity): boolean {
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
export function visibleDocs<T extends Pick<KnowledgeDoc, 'tenantId' | 'deptId' | 'sensitivity'>>(docs: T[], identity: Identity): T[] {
  return docs.filter((d) => isDocVisible(d, identity));
}

/** 列表项 → 摘要 */
function toSummary(doc: KnowledgeDoc | KnowledgeDocSummaryRecord): KnowledgeSummary {
  const content = 'content' in doc ? doc.content : '';
  const contentLength = 'contentLength' in doc && typeof doc.contentLength === 'number' ? doc.contentLength : content.length;
  const snippet = 'snippet' in doc && typeof doc.snippet === 'string' ? doc.snippet : content.slice(0, 120);
  return {
    id: doc.id,
    title: doc.title,
    deptId: doc.deptId,
    sensitivity: doc.sensitivity,
    ownerId: doc.ownerId,
    updatedAt: doc.updatedAt,
    contentLength,
    snippet,
    sourceType: doc.sourceType ?? 'text',
    pageCount: doc.pageCount ?? null,
    parseQuality: doc.parseQuality ?? null,
    docVersion: doc.docVersion ?? null,
    effectiveDate: doc.effectiveDate ?? null,
    contextualStatus: doc.contextualStatus ?? 'none',
  };
}

/**
 * 审批通过后执行知识库写操作。
 *
 * 仅用于普通知识库审批，由 /v1/admin/approvals/:id/decide 在判定为 approved 时调用；
 * 关联工作流运行的审批不经过这里，避免与工作流节点恢复执行重复。
 * 用**申请人**的身份上下文执行（owner 记为申请人），审批人另行记入审计。
 */
/**
 * Contextual Retrieval 的**后台**生成（审批通过、分块已入库之后才跑）。
 *
 * 为什么不在上传请求里同步跑：上传接口要等模型把每个子块都概括完（2 块已 ~26s），
 * 审批人点通过时再造一遍同样的等待，控制台就像卡死一样。
 * 这里改成：
 *   ① 上传/审批立即返回（正文与分块先落库，无上下文也能检索）；
 *   ② 后台生成 `context_summary` → 回写 DB（本地 BM25 直接读库，立刻生效）
 *      → 通知 mcp-hub 重建该文档的 Infinity 块级索引（带上下文重新向量化）；
 *   ③ 失败只记日志，不影响已入库文档（Contextual 是增强，不是前提）。
 */
function schedulePdfContextual(
  ctx: AppContext,
  identity: Identity,
  approval: ApprovalRequest,
  docId: string,
  title: string,
): void {
  if (!config.knowledge.contextualChunks) return;
  const external = Boolean(config.knowledge.contextualUrl && config.knowledge.contextualModel);
  if (!external && !ctx.router) return;
  const tenantId = approval.tenantId;
  if (!docId) return;
  // 跨副本去重：同一文档同一时间只允许一个后台 Contextual 任务。
  // 用 cache.incr 的原子计数当锁（TTL 10 分钟，崩溃自动释放）；拿不到锁直接跳过。
  const lockKey = `knowledge:contextual:lock:${tenantId}:${docId}`;
  void (async () => {
    let acquired = false;
    try {
      acquired = (await ctx.cache.incr(lockKey, 600)) === 1;
    } catch {
      // 缓存不可用（降级内存/故障）时不做跨副本互斥 —— 宁可重复生成也不丢上下文。
      acquired = true;
    }
    if (!acquired) {
      log.info('Contextual Retrieval 已有另一个任务在进行，跳过本次', { docId });
      return;
    }
    const setState = async (
      status: 'running' | 'ok' | 'failed' | 'blocked',
      error?: string | null,
    ): Promise<void> => {
      await ctx.store
        .updateKnowledgeDocContextualState(tenantId, docId, { status, error: error ?? null, updatedAt: new Date().toISOString() })
        .catch((err) => log.warn('写入 Contextual 状态失败', { docId, error: String(err) }));
    };
    try {
    await setState('running');
    const startedAt = Date.now();
    const chunks = await ctx.store.listKnowledgeChunks(tenantId, docId, 'child');
    if (chunks.length === 0) return;
    const targets = chunks.map((chunk) => ({
      level: chunk.level,
      sectionPath: chunk.sectionPath,
      content: chunk.content,
      contextSummary: chunk.contextSummary,
    }));
    /** 最近一次模型调用失败原因（生成器内部会吞掉单块异常，这里留痕供审计）。 */
    let lastChatError: string | undefined;
    /** 执行一轮生成；返回成功生成上下文的块数。 */
    const runPass = async (): Promise<number> => {
      if (external) {
        return generateChunkContexts(targets, title, {
          url: config.knowledge.contextualUrl,
          model: config.knowledge.contextualModel,
          apiKey: config.knowledge.contextualApiKey,
          timeoutMs: config.knowledge.contextualTimeoutMs,
          maxChunks: config.knowledge.contextualMaxChunks,
        });
      }
      const model = config.knowledge.contextualModel || 'fast-model';
      return generateChunkContextsWithChat(
        targets,
        title,
        async (messages) => {
          try {
            const result = await ctx.router!.chat(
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
          } catch (err) {
            lastChatError = String(err).slice(0, 200);
            throw err;
          }
        },
        config.knowledge.contextualMaxChunks,
      );
    };

    // 还有子块缺上下文时才值得跑；生成器会吞单块异常只返回成功数，
    // 所以「0 个成功」也当作一次失败、隔 1.5s 重试一次（后台任务，不阻塞请求）。
    const pendingBefore = targets.filter((chunk) => !(chunk.contextSummary ?? '').trim()).length;
    let generated = 0;
    let lastError: string | undefined;
    if (pendingBefore > 0) {
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          generated = await runPass();
        } catch (err) {
          lastChatError = String(err).slice(0, 200);
          generated = 0;
        }
        if (generated > 0) {
          lastError = undefined;
          break;
        }
        lastError = lastChatError ?? '模型未返回可用的上下文说明';
        log.warn('Contextual Retrieval 后台生成失败', { docId, attempt, error: lastError });
        if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 1_500));
      }
    }
    const updates = targets
      .map((chunk, index) => ({ id: chunks[index]!.id, contextSummary: (chunk.contextSummary ?? '').trim() }))
      .filter((item) => item.contextSummary.length > 0);
    const auditTraceId = `knowledge-ctx-${uuid()}`;
    if (updates.length === 0) {
      // pendingBefore === 0：所有子块本来就有上下文（幂等重放）；否则就是失败（已重试一次）。
      const ok = lastError === undefined;
      await setState(ok ? 'ok' : 'failed', ok ? null : (lastError ?? '未生成上下文说明'));
      log.info(ok ? 'Contextual Retrieval 后台结束（未生成上下文）' : 'Contextual Retrieval 后台失败，跳过上下文说明', {
        docId,
        chunks: chunks.length,
        ...(lastError ? { error: lastError } : {}),
        latencyMs: Date.now() - startedAt,
      });
      await ctx.audit
        .record({
          kind: 'admin',
          identity,
          traceId: auditTraceId,
          status: ok ? 'blocked' : 'error',
          reason: ok ? 'knowledge.pdf.contextual_completed' : 'knowledge.pdf.contextual_failed',
          detail: {
            docId,
            chunks: chunks.length,
            withContext: generated,
            updated: 0,
            ...(lastError ? { error: lastError } : {}),
            latencyMs: Date.now() - startedAt,
          },
        })
        .catch(() => undefined);
      return;
    }
    const updated = await ctx.store.updateKnowledgeChunkContexts(tenantId, updates);
    // 刷新块级索引（带上下文重新向量化）：失败重试一次；仍失败只记审计/状态 —— BM25 读库已经生效。
    let reindexOk = false;
    let reindexError: string | undefined;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const reindexed = await ctx.mcp.call({
          identity,
          serverId: 'knowledge',
          toolName: KB_REINDEX_PDF_TOOL,
          args: { id: docId },
          traceId: auditTraceId,
          sessionId: 'console',
        });
        reindexOk = Boolean((reindexed as { ok?: boolean }).ok);
        if (reindexOk) {
          reindexError = undefined;
          break;
        }
        reindexError = String((reindexed as { content?: string }).content ?? 'reindex 返回 ok=false').slice(0, 200);
      } catch (err) {
        reindexError = String(err).slice(0, 200);
      }
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 800));
    }
    await setState(reindexOk ? 'ok' : 'blocked', reindexOk ? null : `索引刷新失败：${reindexError ?? '未知错误'}`);
    log.info('Contextual Retrieval 后台完成', {
      docId,
      chunks: chunks.length,
      withContext: generated,
      updated,
      reindexOk,
      ...(reindexOk ? {} : { reindexError }),
      latencyMs: Date.now() - startedAt,
    });
    await ctx.audit
      .record({
        kind: 'admin',
        identity,
        traceId: auditTraceId,
        status: reindexOk ? 'ok' : 'blocked',
        reason: 'knowledge.pdf.contextual_completed',
        detail: {
          docId,
          chunks: chunks.length,
          withContext: generated,
          updated,
          reindexOk,
          ...(lastError ? { error: lastError } : {}),
          ...(reindexError ? { reindexError } : {}),
          latencyMs: Date.now() - startedAt,
        },
      })
      .catch(() => undefined);
    } catch (err) {
      await ctx.store
        .updateKnowledgeDocContextualState(tenantId, docId, {
          status: 'failed', error: String(err).slice(0, 200), updatedAt: new Date().toISOString(),
        })
        .catch(() => undefined);
      throw err;
    } finally {
      if (ctx.cache) await ctx.cache.del(lockKey).catch(() => undefined);
    }
  })().catch((err) => {
    log.warn('Contextual Retrieval 后台生成失败（不影响已入库文档）', { docId, error: String(err) });
  });
}

/**
 * 审批**未通过**（驳回 / 过期 / 取消）时立刻清掉 PDF 上传留下的暂存物。
 *
 * 以前只靠 TTL 惰性清理（`deleteExpiredKnowledgeStaging`）—— 被驳回了，解析结果、
 * 上传的 PDF 对象与页图还一直躺在库里/对象存储里直到过期，既占空间也留数据。
 * 这里在审批终态为非 approved 时立刻清：staging 行 + PDF 对象 + 页图（对象与行）。
 */
export async function cleanupRejectedKnowledgeStaging(
  ctx: AppContext,
  approval: ApprovalRequest,
): Promise<void> {
  if (approval.tool !== KB_UPSERT_PDF_TOOL) return;
  const args = (approval.args ?? {}) as Record<string, unknown>;
  const stagingId = String(args.stagingId ?? '');
  const docId = String(args.id ?? '');
  const tenantId = approval.tenantId;
  let objectKey = typeof args.sourceObjectKey === 'string' ? args.sourceObjectKey : '';
  if (stagingId) {
    const staging = await ctx.store.getKnowledgeStaging(tenantId, stagingId).catch(() => undefined);
    if (staging?.objectKey) objectKey = staging.objectKey;
    await ctx.store.deleteKnowledgeStaging(tenantId, stagingId).catch((err) => {
      log.warn('驳回后清理 PDF 暂存失败', { stagingId, error: String(err) });
    });
  }
  if (objectKey) {
    await ctx.objects.delete(objectKey).catch((err) => {
      log.warn('驳回后清理 PDF 对象失败', { docId, error: String(err) });
    });
  }
  if (docId) {
    const images = await ctx.store.listKnowledgePageImages(tenantId, docId).catch(() => []);
    for (const image of images) {
      await ctx.objects.delete(image.objectKey).catch((err) => {
        log.warn('驳回后清理页图对象失败', { docId, page: image.pageNo, error: String(err) });
      });
    }
    if (images.length > 0) {
      await ctx.store.replaceKnowledgePageImages(tenantId, docId, []).catch((err) => {
        log.warn('驳回后清理页图记录失败', { docId, error: String(err) });
      });
    }
  }
}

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
  if (outcome.ok && approval.tool === KB_UPSERT_PDF_TOOL) {
    // 分块已入库 ⇒ 后台补 Contextual 上下文说明（不阻塞审批响应）。
    schedulePdfContextual(ctx, identity, approval, String(args.id ?? ''), String(args.title ?? ''));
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
  ): Promise<{ approvalId: string; data: Record<string, unknown> }> => {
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
    const uploadSourceType = String((args as Record<string, unknown>).sourceType ?? 'pdf');
    const auditReason =
      tool === KB_UPSERT_PDF_TOOL
        ? (uploadSourceType === 'pdf' ? 'knowledge.pdf.upload.requested' : 'knowledge.office.upload.requested')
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
    const data = {
      approvalId: approval.id,
      status: 'pending',
      tool,
      reason,
      createdAt: approval.createdAt,
      message: '已提交审批：需由另一位有审批权限的角色在「审批中心」通过后才会生效',
      ...extra,
    };
    if (!res.headersSent) res.status(202).json({ data });
    return { approvalId: approval.id, data };
  };

  // —— 列表（支持按部门 / 密级 / 关键字 / 生效日期过滤，及排序）——
  router.get('/v1/knowledge/docs', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const q = (req.query.q as string | undefined)?.trim();
    // 无全文关键词过滤时走 SQL 投影查询：列表接口不搬运整篇正文。
    const all: Array<KnowledgeDoc | KnowledgeDocSummaryRecord> = q
      ? await ctx.store.listKnowledgeDocs(identity.tenantId)
      : await ctx.store.listKnowledgeSummaries(identity.tenantId);
    let docs = visibleDocs(all, identity);

    const dept = req.query.dept_id as string | undefined;
    if (dept) docs = docs.filter((d) => d.deptId === dept);
    const sens = req.query.sensitivity as string | undefined;
    if (sens) docs = docs.filter((d) => d.sensitivity === sens);
    if (q) {
      const kw = q.toLowerCase();
      docs = docs.filter(
        (d) => d.title.toLowerCase().includes(kw) || ('content' in d && d.content.toLowerCase().includes(kw)),
      );
    }

    // 生效日期区间（可选）：与检索同口径 —— 有区间过滤时**没有生效日期的文档不命中**。
    const effectiveAfter = String(req.query.effectiveAfter ?? '').trim() || undefined;
    const effectiveBefore = String(req.query.effectiveBefore ?? '').trim() || undefined;
    for (const [label, value] of [['effectiveAfter', effectiveAfter], ['effectiveBefore', effectiveBefore]] as const) {
      if (value && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        res.status(400).json({ error: 'bad_request', message: `${label} 格式必须是 YYYY-MM-DD` });
        return;
      }
    }
    if (effectiveAfter && effectiveBefore && effectiveAfter > effectiveBefore) {
      res.status(400).json({ error: 'bad_request', message: 'effectiveAfter 不能晚于 effectiveBefore' });
      return;
    }
    if (effectiveAfter || effectiveBefore) {
      docs = docs.filter((d) => {
        const date = d.effectiveDate;
        if (!date) return false;
        if (effectiveAfter && date < effectiveAfter) return false;
        if (effectiveBefore && date > effectiveBefore) return false;
        return true;
      });
    }

    // 排序：updatedAt（默认）/ effectiveDate / title；order 默认降序（title 默认升序）。
    const sortKey = String(req.query.sort ?? 'updatedAt').trim() || 'updatedAt';
    if (sortKey !== 'updatedAt' && sortKey !== 'effectiveDate' && sortKey !== 'title') {
      res.status(400).json({ error: 'bad_request', message: 'sort 必须是 updatedAt / effectiveDate / title' });
      return;
    }
    const defaultOrder = sortKey === 'title' ? 'asc' : 'desc';
    const sortOrder = String(req.query.order ?? defaultOrder).trim() || defaultOrder;
    if (sortOrder !== 'asc' && sortOrder !== 'desc') {
      res.status(400).json({ error: 'bad_request', message: 'order 必须是 asc / desc' });
      return;
    }
    const dir = sortOrder === 'asc' ? 1 : -1;
    docs.sort((a, b) => {
      let cmp = 0;
      if (sortKey === 'title') {
        cmp = a.title.localeCompare(b.title, 'zh-CN');
      } else if (sortKey === 'effectiveDate') {
        // 没有生效日期的文档永远排在最后（不受升降序影响）
        const ad = a.effectiveDate ?? '';
        const bd = b.effectiveDate ?? '';
        if (!ad && !bd) cmp = 0;
        else if (!ad) return 1;
        else if (!bd) return -1;
        else cmp = ad < bd ? -1 : ad > bd ? 1 : 0;
      } else {
        cmp = a.updatedAt < b.updatedAt ? -1 : a.updatedAt > b.updatedAt ? 1 : 0;
      }
      if (cmp !== 0) return cmp * dir;
      // 稳定兜底：更新时间倒序，再按 id 升序
      if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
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
      docVersion: doc.docVersion ?? null,
      effectiveDate: doc.effectiveDate ?? null,
    };
    const pageImages = await ctx.store
      .listKnowledgePageImages(identity.tenantId, id)
      .catch(() => []);
    // Contextual 上下文生成进度（以子块为口径）：控制台详情展示「已生成/总子块」。
    const childChunks = await ctx.store
      .listKnowledgeChunks(identity.tenantId, id, 'child')
      .catch(() => []);
    const contextual = {
      total: childChunks.length,
      withContext: childChunks.filter((chunk) => Boolean((chunk.contextSummary ?? '').trim())).length,
      status: doc.contextualStatus ?? 'none',
      error: doc.contextualError ?? null,
      updatedAt: doc.contextualUpdatedAt ?? null,
    };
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
        contextual,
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

  // —— 批量重索引（内部索引刷新，不走审批；逐篇校验可见范围并记审计）——
  router.post('/v1/knowledge/batch/reindex', asyncHandler(async (req: Request, res: Response) => {
    if (!assertWriter(req, res)) return;
    const identity = requireIdentity(req);
    if (!(await checkWriteRate(req, res, identity, 'batch-reindex'))) return;
    const rawIds: unknown[] = Array.isArray((req.body as { ids?: unknown[] } | undefined)?.ids)
      ? ((req.body as { ids?: unknown[] }).ids ?? [])
      : [];
    const ids: string[] = [...new Set(rawIds.map((value) => String(value ?? '').trim()).filter(Boolean))].slice(0, 50);
    if (ids.length === 0) {
      res.status(400).json({ error: 'bad_request', message: '请提供 1-50 个文档 ID' });
      return;
    }
    const results = await mapWithConcurrency(ids, 4, async (id): Promise<{ id: string; ok: boolean; error?: string }> => {
      const doc = await ctx.store.getKnowledgeDoc(identity.tenantId, id);
      if (!doc || !isDocVisible(doc, identity)) {
        return { id, ok: false, error: 'not_found' };
      }
      try {
        const result = await ctx.mcp.call({
          identity,
          serverId: 'knowledge',
          toolName: KB_REINDEX_PDF_TOOL,
          args: { id },
          traceId: `knowledge-reindex-${uuid()}`,
          sessionId: 'console',
        });
        const ok = Boolean((result as { ok?: boolean }).ok);
        return { id, ok, ...(ok ? {} : { error: String((result as { content?: string }).content ?? '').slice(0, 120) }) };
      } catch (err) {
        return { id, ok: false, error: String(err).slice(0, 120) };
      }
    });
    const reindexed = results.filter((r) => r.ok).length;
    await ctx.audit
      .record({
        kind: 'admin',
        identity,
        traceId: `knowledge-batch-reindex-${uuid()}`,
        status: reindexed === ids.length ? 'ok' : 'error',
        reason: 'knowledge.batch.reindex',
        detail: { total: ids.length, reindexed, failed: ids.length - reindexed },
      })
      .catch(() => undefined);
    res.json({ data: { total: ids.length, reindexed, failed: ids.length - reindexed, results } });
  }));

  // —— 知识库文档历史版本（覆盖写入前快照）+ 版本对比/回滚（回滚走审批）——
  router.get('/v1/knowledge/docs/:id/versions', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const id = String(req.params.id);
    const raw = await ctx.store.getKnowledgeDoc(identity.tenantId, id);
    const doc = raw && isDocVisible(raw, identity) ? raw : undefined;
    if (!doc) {
      res.status(404).json({ error: 'not_found', message: '文档不存在或无权查看' });
      return;
    }
    const versions = await ctx.store.listKnowledgeDocVersions(identity.tenantId, id);
    res.json({ data: versions });
  }));

  router.get('/v1/knowledge/docs/:id/versions/:versionId', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const id = String(req.params.id);
    const raw = await ctx.store.getKnowledgeDoc(identity.tenantId, id);
    const doc = raw && isDocVisible(raw, identity) ? raw : undefined;
    if (!doc) {
      res.status(404).json({ error: 'not_found', message: '文档不存在或无权查看' });
      return;
    }
    const version = await ctx.store.getKnowledgeDocVersion(identity.tenantId, id, String(req.params.versionId));
    if (!version) {
      res.status(404).json({ error: 'not_found', message: '历史版本不存在' });
      return;
    }
    let snapshot: { doc?: { content?: string; title?: string; sourceType?: string; docVersion?: string; effectiveDate?: string; deptId?: string; sensitivity?: string }; chunks?: unknown[] } = {};
    try {
      snapshot = JSON.parse(version.snapshot);
    } catch {
      snapshot = {};
    }
    res.json({
      data: {
        id: version.id,
        docId: version.docId,
        versionNo: version.versionNo,
        title: version.title,
        sourceType: version.sourceType ?? 'text',
        docVersion: version.docVersion ?? null,
        effectiveDate: version.effectiveDate ?? null,
        contentLength: version.contentLength,
        createdBy: version.createdBy ?? null,
        createdAt: version.createdAt,
        content: String(snapshot.doc?.content ?? ''),
        chunkCount: Array.isArray(snapshot.chunks) ? snapshot.chunks.length : 0,
      },
    });
  }));

  router.post('/v1/knowledge/docs/:id/versions/:versionId/restore', asyncHandler(async (req: Request, res: Response) => {
    if (!assertWriter(req, res)) return;
    const identity = requireIdentity(req);
    if (!(await checkWriteRate(req, res, identity, 'version-restore'))) return;
    const id = String(req.params.id);
    const raw = await ctx.store.getKnowledgeDoc(identity.tenantId, id);
    const doc = raw && isDocVisible(raw, identity) ? raw : undefined;
    if (!doc) {
      res.status(404).json({ error: 'not_found', message: '文档不存在或无权查看' });
      return;
    }
    const version = await ctx.store.getKnowledgeDocVersion(identity.tenantId, id, String(req.params.versionId));
    if (!version) {
      res.status(404).json({ error: 'not_found', message: '历史版本不存在' });
      return;
    }
    let snapshot: {
      doc?: {
        content?: string; title?: string; deptId?: string; sensitivity?: string;
        sourceType?: string; sourceMime?: string; sourceName?: string; sourceSize?: number;
        sourceSha256?: string; sourceObjectKey?: string; pageCount?: number; parseQuality?: 'ok' | 'low';
        parseVersion?: string; docVersion?: string; effectiveDate?: string;
      };
      chunks?: Array<Record<string, unknown>>;
    };
    try {
      snapshot = JSON.parse(version.snapshot);
    } catch {
      res.status(422).json({ error: 'version_corrupted', message: '历史版本快照损坏，无法回滚' });
      return;
    }
    const snapDoc = snapshot.doc ?? {};
    const snapChunks = Array.isArray(snapshot.chunks) ? snapshot.chunks : [];
    const title = String(snapDoc.title ?? version.title ?? doc.title);
    const deptId = String(snapDoc.deptId ?? doc.deptId);
    const sensitivity = String(snapDoc.sensitivity ?? doc.sensitivity);
    const sourceType = String(snapDoc.sourceType ?? doc.sourceType ?? 'text');
    if (sourceType === 'text' || snapChunks.length === 0) {
      await requestWrite(
        req,
        res,
        KB_UPSERT_TOOL,
        { id, title, content: String(snapDoc.content ?? ''), deptId, sensitivity },
        `控制台回滚知识库文档《${title}》到 v${version.versionNo}`,
      );
      return;
    }
    const stagingId = uuid();
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + config.knowledge.stagingTtlHours * 3600_000).toISOString();
    const objectKey = doc.sourceObjectKey ?? snapDoc.sourceObjectKey ?? `knowledge/${encodeURIComponent(identity.tenantId)}/${id}/version-restore`;
    const payload = JSON.stringify({
      markdown: String(snapDoc.content ?? ''),
      pageCount: snapDoc.pageCount ?? doc.pageCount ?? 1,
      parseQuality: snapDoc.parseQuality ?? 'ok',
      parseVersion: snapDoc.parseVersion ?? 'version-restore',
      chunks: snapChunks.map((chunk) => ({ ...chunk, tenantId: identity.tenantId, docId: id })),
    });
    await ctx.store.createKnowledgeStaging({
      id: stagingId,
      tenantId: identity.tenantId,
      docId: id,
      payload,
      payloadChars: String(snapDoc.content ?? '').length,
      sha256: String(snapDoc.sourceSha256 ?? doc.sourceSha256 ?? ''),
      objectKey,
      createdBy: identity.userId,
      createdAt: now,
      expiresAt,
    });
    const chunkCount = snapChunks.filter((chunk) => String(chunk.level) === 'child').length;
    await requestWrite(
      req,
      res,
      KB_UPSERT_PDF_TOOL,
      {
        stagingId,
        id,
        title,
        deptId,
        sensitivity,
        sourceName: String(snapDoc.sourceName ?? doc.sourceName ?? `${title}.${sourceType}`),
        sourceSize: snapDoc.sourceSize ?? doc.sourceSize ?? 0,
        sourceSha256: snapDoc.sourceSha256 ?? doc.sourceSha256 ?? '',
        sourceObjectKey: objectKey,
        sourceType,
        sourceMime: snapDoc.sourceMime ?? doc.sourceMime ?? 'application/octet-stream',
        pageCount: snapDoc.pageCount ?? doc.pageCount ?? 1,
        chunkCount,
        charCount: String(snapDoc.content ?? '').length,
        parseVersion: snapDoc.parseVersion ?? 'version-restore',
        parseQuality: snapDoc.parseQuality ?? 'ok',
        ...(snapDoc.docVersion ? { docVersion: snapDoc.docVersion } : {}),
        ...(snapDoc.effectiveDate ? { effectiveDate: snapDoc.effectiveDate } : {}),
      },
      `控制台回滚知识库文档《${title}》到 v${version.versionNo}`,
      {
        stagingId,
        docId: id,
        pageCount: snapDoc.pageCount ?? doc.pageCount ?? 1,
        chunkCount,
        charCount: String(snapDoc.content ?? '').length,
        parseQuality: snapDoc.parseQuality ?? 'ok',
        warnings: [],
        sourceType,
        restoredFromVersion: version.versionNo,
      },
    );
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

  // —— 原件下载（Office/PDF 等解析型文件；attachment + nosniff，避免浏览器直接渲染不可信 Office 内容）——
  router.get('/v1/knowledge/docs/:id/source', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const doc = await ctx.store.getKnowledgeDoc(identity.tenantId, String(req.params.id));
    if (
      !doc
      || !isDocVisible(doc, identity)
      || !doc.sourceObjectKey
      || !doc.sourceType
      || doc.sourceType === 'text'
    ) {
      res.status(404).json({ error: 'not_found', message: '原件不存在或无权查看' });
      return;
    }
    const body = await ctx.objects.get(doc.sourceObjectKey);
    const fallbackName = `document.${doc.sourceType === 'pdf' ? 'pdf' : doc.sourceType}`;
    res.setHeader('Content-Type', doc.sourceMime || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(doc.sourceName ?? fallbackName)}`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(body);
  }));

  // —— 批量删除：一次请求为多篇文档生成删除审批单（逐篇校验可见范围，失败项不影响成功项）——
  router.post('/v1/knowledge/batch/delete', asyncHandler(async (req: Request, res: Response) => {
    if (!assertWriter(req, res)) return;
    const identity = requireIdentity(req);
    if (!(await checkWriteRate(req, res, identity, 'batch-delete'))) return;
    const rawIds: unknown[] = Array.isArray((req.body as { ids?: unknown[] } | undefined)?.ids)
      ? ((req.body as { ids?: unknown[] }).ids ?? [])
      : [];
    const ids: string[] = [...new Set(rawIds.map((v) => String(v ?? '').trim()).filter(Boolean))].slice(0, 50);
    if (ids.length === 0) {
      res.status(400).json({ error: 'bad_request', message: '请提供 1-50 个文档 ID' });
      return;
    }
    const results = await mapWithConcurrency(ids, 4, async (id): Promise<{ id: string; ok: boolean; approvalId?: string; error?: string }> => {
      const doc = await ctx.store.getKnowledgeDoc(identity.tenantId, id);
      if (!doc) return { id, ok: false, error: 'not_found' };
      if (!isDocVisible(doc, identity)) return { id, ok: false, error: 'forbidden' };
      const collector = {
        headersSent: false,
        statusCode: 200,
        payload: undefined as unknown,
        status(code: number) { this.statusCode = code; return this; },
        json(body: unknown) { this.payload = body; this.headersSent = true; return this; },
      };
      const response = collector as unknown as Response;
      try {
        const createdTicket = await requestWrite(req, response, KB_DELETE_TOOL, { id }, `控制台删除知识库文档《${doc.title}》`);
        return { id, ok: true, approvalId: createdTicket.approvalId };
      } catch (err) {
        return { id, ok: false, error: String(err).slice(0, 120) };
      }
    });
    const created = results.filter((r) => r.ok).length;
    await ctx.audit.record({
      kind: 'admin',
      identity,
      traceId: `knowledge-batch-delete-${uuid()}`,
      status: created === ids.length ? 'ok' : 'error',
      reason: 'knowledge.batch.delete',
      detail: { total: ids.length, created, failed: ids.length - created },
    }).catch(() => undefined);
    res.status(202).json({ data: { total: ids.length, created, failed: ids.length - created, results } });
  }));

  // —— 检索测试（走 knowledge MCP 的真实检索链路：Infinity + BM25）——
  router.post('/v1/knowledge/search', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    if (!(await checkSearchRate(res, identity))) return;
    const query = String(req.body?.query ?? '').trim();
    if (!query) {
      res.status(400).json({ error: 'bad_request', message: '检索词不能为空' });
      return;
    }
    // 生效日期区间（可选）：过滤跨版本/跨时间线的命中
    const effectiveAfter = String(req.body?.effectiveAfter ?? '').trim() || undefined;
    const effectiveBefore = String(req.body?.effectiveBefore ?? '').trim() || undefined;
    for (const [label, value] of [['effectiveAfter', effectiveAfter], ['effectiveBefore', effectiveBefore]] as const) {
      if (value && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        res.status(400).json({ error: 'bad_request', message: `${label} 格式必须是 YYYY-MM-DD` });
        return;
      }
    }
    if (effectiveAfter && effectiveBefore && effectiveAfter > effectiveBefore) {
      res.status(400).json({ error: 'bad_request', message: 'effectiveAfter 不能晚于 effectiveBefore' });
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
      args: {
        query,
        topK,
        ...(deptScope?.length ? { deptScope: deptScope.join(',') } : {}),
        ...(effectiveAfter ? { effectiveAfter } : {}),
        ...(effectiveBefore ? { effectiveBefore } : {}),
      },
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
        ...(effectiveAfter ? { effectiveAfter } : {}),
        ...(effectiveBefore ? { effectiveBefore } : {}),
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

  // —— 解析型文件上传（PDF / Word(.docx) / Excel(.xlsx) / PPT(.pptx)）：解析 → 暂存 staging → 生成审批单 ——
  // Office 复用 PDF 的同一套链路（staging 分块、审批回放工具 knowledge.upsert_pdf_document、
  // chunker/检索/Contextual 上下文），仅解析器与原件 MIME/扩展名不同（见 knowledge/office.ts）。
  const rawUpload = express.raw({ type: 'application/octet-stream', limit: config.knowledge.maxPdfBytes });
  // 中间件与路由分开注册：运行时守卫要求「路由 handler 必须是 asyncHandler 产物」，
  // 把 raw 解析器放在同一行的 handler 位置会被判成未包 asyncHandler 的路由。
  router.use('/v1/knowledge/pdf', rawUpload);
  router.use('/v1/knowledge/office', rawUpload);
  // 解析并发闸门：多个大文件同时上传时不把 CPU / 外部解析器打满；排队有长度与超时上限。
  const localParseGate = new ParseGate({
    maxConcurrent: config.knowledge.parseConcurrency,
    maxQueue: config.knowledge.parseQueueLimit,
    queueTimeoutMs: config.knowledge.parseQueueTimeoutMs,
    onChange: (snapshot) => setKnowledgeParseQueue(snapshot.active, snapshot.queued),
  });
  const parseGate: Pick<ParseGate, 'run'> = config.knowledge.parseRedisUrl
    ? new RedisParseGate({
      url: config.knowledge.parseRedisUrl,
      maxConcurrent: config.knowledge.parseConcurrency,
      queueTimeoutMs: config.knowledge.parseQueueTimeoutMs,
      fallback: localParseGate,
      onDegraded: recordKnowledgeParseGateDegraded,
    })
    : localParseGate;
  const searchLimiter = buildRateLimiter({
    limit: config.rateLimit.knowledgeSearchPerMinute,
    redisUrl: config.rateLimit.redisUrl,
    keyPrefix: 'eap:knowledge:search-rate-limit',
    onDegraded: () => recordRateLimitDegraded('search'),
  });
  const checkSearchRate = async (res: Response, identity: Identity): Promise<boolean> => {
    const rate = await searchLimiter.check(`${identity.tenantId}:${identity.userId}`);
    if (rate.allowed) return true;
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil((rate.retryAfterMs ?? 1000) / 1000))));
    res.status(429).json({ error: 'knowledge_search_rate_limited', message: '知识库检索过于频繁，请稍后重试' });
    return false;
  };
  const localUploadLimiter = new UploadRateLimiter(config.knowledge.uploadRateLimitPerMinute);
  const uploadLimiter: KnowledgeRateLimiter = config.knowledge.rateLimitRedisUrl
    ? new RedisUploadRateLimiter({
      url: config.knowledge.rateLimitRedisUrl,
      limit: config.knowledge.uploadRateLimitPerMinute,
      fallback: localUploadLimiter,
      onDegraded: recordKnowledgeRateLimitDegraded,
    })
    : localUploadLimiter;
  const checkWriteRate = async (req: Request, res: Response, identity: Identity, scope: string): Promise<boolean> => {
    const rate = await uploadLimiter.check(`${identity.tenantId}:${identity.userId}:${scope}`);
    if (rate.allowed) return true;
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil((rate.retryAfterMs ?? 1000) / 1000))));
    res.status(429).json({ error: 'knowledge_write_rate_limited', message: '知识库写操作过于频繁，请稍后重试' });
    return false;
  };

  const handleParsedUpload = async (kind: 'pdf' | 'office', req: Request, res: Response): Promise<void> => {
    if (kind === 'pdf' && !config.knowledge.pdfEnabled) {
      res.status(404).json({ error: 'knowledge_pdf_disabled', message: '当前环境未开启知识库 PDF 上传' });
      return;
    }
    if (kind === 'office' && !config.knowledge.officeEnabled) {
      res.status(404).json({ error: 'knowledge_office_disabled', message: '当前环境未开启知识库 Office 上传' });
      return;
    }
    if (!assertWriter(req, res)) return;
    const identity = requireIdentity(req);
    const rate = await uploadLimiter.check(`${identity.tenantId}:${identity.userId}`);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil((rate.retryAfterMs ?? 1000) / 1000))));
      res.status(429).json({ error: 'knowledge_upload_rate_limited', message: '知识库上传过于频繁，请稍后重试' });
      return;
    }
    if (!Buffer.isBuffer(req.body)) {
      res.status(400).json({ error: 'bad_request', message: '文件正文必须使用 application/octet-stream 上传' });
      return;
    }
    const buf = req.body as Buffer;
    const query = req.query as unknown as Record<string, unknown>;
    const sourceName = String(query.name ?? '').trim().slice(0, 200) || (kind === 'pdf' ? 'upload.pdf' : 'upload.docx');
    const title = (String(query.title ?? '').trim() || sourceName.replace(/\.(pdf|docx|xlsx|pptx)$/i, '')).trim();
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
    // 文档版本 / 生效日期（可选；生效日期用于检索时按时间过滤）
    const docVersion = String(query.docVersion ?? '').trim().slice(0, 64) || undefined;
    const effectiveDate = String(query.effectiveDate ?? '').trim() || undefined;
    if (effectiveDate && !/^\d{4}-\d{2}-\d{2}$/.test(effectiveDate)) {
      res.status(400).json({ error: 'bad_request', message: '生效日期格式必须是 YYYY-MM-DD' });
      return;
    }
    const now = new Date().toISOString();
    const parseStartedAt = Date.now();
    const limits = {
      maxBytes: config.knowledge.maxPdfBytes,
      maxPages: config.knowledge.maxPdfPages,
      maxChars: config.knowledge.maxPdfChars,
      maxChunks: config.knowledge.maxChunks,
    };

    let parsed: ParsedDocument;
    let sourceType: 'pdf' | OfficeSourceType;
    let sourceMime: string;
    let extension: string;
    let queuedMs = 0;
    let gateDegraded: string | null = null;
    try {
      const token = await parseGate.run(
        async (): Promise<{
          parsed: ParsedDocument;
          sourceType: 'pdf' | OfficeSourceType;
          sourceMime: string;
          extension: string;
        }> => {
          if (kind === 'pdf') {
            const pdf = await parsePdfWithFallback(
              buf,
              limits,
              {
                requested: typeof query.parser === 'string' ? query.parser : undefined,
                defaultParser: config.knowledge.parser,
                doclingUrl: config.knowledge.doclingUrl,
                mineruUrl: config.knowledge.mineruUrl,
                timeoutMs: config.knowledge.parserTimeoutMs,
              },
            );
            return { parsed: pdf, sourceType: 'pdf', sourceMime: 'application/pdf', extension: 'pdf' };
          }
          const office = await parseOfficeFileIsolated(buf, limits, sourceName, {
            worker: config.knowledge.officeWorkerEnabled,
            timeoutMs: config.knowledge.officeWorkerTimeoutMs,
            maxWorkers: config.knowledge.officeWorkers,
          });
          return {
            parsed: office.document,
            sourceType: office.sourceType,
            sourceMime: office.sourceMime,
            extension: office.sourceType,
          };
        },
        (waitMs) => {
          queuedMs = waitMs;
        },
        (reason) => {
          gateDegraded = reason;
        },
      );
      parsed = token.parsed;
      sourceType = token.sourceType;
      sourceMime = token.sourceMime;
      extension = token.extension;
    } catch (err) {
      if (err instanceof ParseBusyError) {
        recordKnowledgeParse(kind, 'busy', queuedMs);
        const latencyMs = Date.now() - parseStartedAt;
        recordKnowledgeParseDuration(kind, 'busy', latencyMs);
        await ctx.audit
          .record({
            kind: 'admin',
            identity,
            traceId: `knowledge-${kind}-${uuid()}`,
            status: 'error',
            reason: kind === 'pdf' ? 'knowledge.pdf.parse_failed' : 'knowledge.office.parse_failed',
            detail: {
              code: err.code,
              httpStatus: err.status,
              bytes: buf.length,
              sourceName,
              queuedMs,
              ...(gateDegraded ? { gateDegraded } : {}),
              latencyMs,
            },
          })
          .catch(() => undefined);
        log.warn(kind === 'pdf' ? 'PDF 解析排队失败' : 'Office 解析排队失败', {
          code: err.code,
          bytes: buf.length,
          latencyMs,
          user: identity.userId,
        });
        res.status(err.status).json({ error: err.code, message: err.message });
        return;
      }
      if (err instanceof PdfParseError || err instanceof OfficeParseError) {
        recordKnowledgeParse(kind, 'failed', queuedMs);
        const failedLatencyMs = Date.now() - parseStartedAt;
        recordKnowledgeParseDuration(kind, 'failed', failedLatencyMs);
        // 失败也留审计 + 延迟（哪类文件解析不了、卡了多久，是排障与选型的依据）。
        const latencyMs = Date.now() - parseStartedAt;
        const traceId = `knowledge-${kind}-${uuid()}`;
        const parserName = err instanceof PdfParseError
          ? (typeof query.parser === 'string' ? query.parser : config.knowledge.parser)
          : 'local-office';
        await ctx.audit
          .record({
            kind: 'admin',
            identity,
            traceId,
            status: 'error',
            reason: kind === 'pdf' ? 'knowledge.pdf.parse_failed' : 'knowledge.office.parse_failed',
            detail: {
              code: err.code,
              httpStatus: err.status,
              bytes: buf.length,
              sourceName,
              parser: parserName,
              queuedMs,
              ...(gateDegraded ? { gateDegraded } : {}),
              latencyMs,
            },
          })
          .catch(() => undefined);
        log.warn(kind === 'pdf' ? 'PDF 解析失败' : 'Office 解析失败', {
          code: err.code,
          bytes: buf.length,
          queuedMs,
          latencyMs,
          user: identity.userId,
        });
        res.status(err.status).json({ error: err.code, message: err.message });
        return;
      }
      throw err;
    }
    const parseLatencyMs = Date.now() - parseStartedAt;
    const sourceLabel = sourceType === 'pdf' ? 'PDF' : OFFICE_LABEL[sourceType as OfficeSourceType];

    const drafts = chunkParsedDocument(parsed, {
      docTitle: title,
      chunkTargetTokens: config.knowledge.chunkTargetTokens,
      parentTargetTokens: config.knowledge.parentTargetTokens,
      maxChunks: config.knowledge.maxChunks,
    });
    const materialized = materializeChunks(drafts, () => uuid());
    const docId = `doc-${Date.now().toString(36)}-${uuid().slice(0, 8)}`;
    const sha256 = sha256Hex(buf);
    const objectKey = `knowledge/${encodeURIComponent(identity.tenantId)}/${docId}/${uuid()}.${extension}`;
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
    // Contextual Retrieval（默认关）现在**不在上传请求里同步跑**：
    // 审批通过、分块落库后由 `schedulePdfContextual` 在后台生成并回写 + 刷新索引
    // （见 `executeApprovedKnowledgeWrite`）—— 上传与审批都立即返回。
    const childCount = chunkRecords.filter((c) => c.level === 'child').length;
    // 解析成功审计 + 延迟指标（parser / 页数 / 块数 / 质量 / 字符数）
    await ctx.audit
      .record({
        kind: 'admin',
        identity,
        traceId: `knowledge-${kind}-${uuid()}`,
        status: parsed.quality === 'ok' ? 'ok' : 'blocked',
        reason: kind === 'pdf' ? 'knowledge.pdf.parse_completed' : 'knowledge.office.parse_completed',
        detail: {
          parser: parsed.parser,
          parserVersion: parsed.parserVersion,
          sourceType,
          pageCount: parsed.pageCount,
          chunkCount: childCount,
          charCount: parsed.charCount,
          quality: parsed.quality,
          warnings: parsed.warnings,
          bytes: buf.length,
          queuedMs,
          ...(gateDegraded ? { gateDegraded } : {}),
          latencyMs: parseLatencyMs,
        },
      })
      .catch(() => undefined);
    log.info(kind === 'pdf' ? 'PDF 解析完成' : 'Office 解析完成', {
      parser: parsed.parser,
      sourceType,
      pageCount: parsed.pageCount,
      chunkCount: childCount,
      quality: parsed.quality,
      queuedMs,
      latencyMs: parseLatencyMs,
    });

    // P2/P3 原页图片（仅 PDF）：渲染前 N 页存入对象存储；启用视觉索引时按路由策略生成页向量
    const pageImageObjects: string[] = [];
    if (kind === 'pdf' && config.knowledge.pageImagesEnabled) {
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
      sourceType,
      sourceMime,
    });

    await ctx.store.deleteExpiredKnowledgeStaging(now).catch(() => undefined);
    await ctx.objects.put(objectKey, buf, sourceMime);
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
          sourceType,
          sourceMime,
          pageCount: parsed.pageCount,
          chunkCount: childCount,
          charCount: parsed.charCount,
          parseVersion: parsed.parserVersion,
          parseQuality: parsed.quality,
          ...(docVersion ? { docVersion } : {}),
          ...(effectiveDate ? { effectiveDate } : {}),
        },
        `控制台上传 ${sourceLabel} 知识文档《${title}》`,
        {
          stagingId,
          docId,
          pageCount: parsed.pageCount,
          chunkCount: childCount,
          charCount: parsed.charCount,
          parseQuality: parsed.quality,
          warnings: parsed.warnings,
          sourceType,
          ...(docVersion ? { docVersion } : {}),
          ...(effectiveDate ? { effectiveDate } : {}),
        },
      );
    } catch (err) {
      await ctx.store.deleteKnowledgeStaging(identity.tenantId, stagingId).catch(() => false);
      await ctx.objects.delete(objectKey).catch(() => undefined);
      for (const key of pageImageObjects) await ctx.objects.delete(key).catch(() => undefined);
      await ctx.store.replaceKnowledgePageImages(identity.tenantId, docId, []).catch(() => undefined);
      throw err;
    }
  };

  router.post('/v1/knowledge/pdf', asyncHandler((req: Request, res: Response) => handleParsedUpload('pdf', req, res)));
  router.post('/v1/knowledge/office', asyncHandler((req: Request, res: Response) => handleParsedUpload('office', req, res)));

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
