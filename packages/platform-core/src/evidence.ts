/**
 * **知识检索的证据链**（Batch 2 / C1 最小版）。
 *
 * ## 要解决什么
 *
 * 现在知识检索的结果是**一段文本**：模型看到「[1] 《员工年假管理制度》…」，然后凭这段文本作答。
 * 问题在于 —— **这段文本和「真实的那份文档」之间没有可核验的绑定**：
 * - 模型可以引用一个并不存在的来源；
 * - 跨用户 / 跨轮次把上一段对话里的来源搬过来，没人拦得住；
 * - 文档改了（或者删了），旧引用照样能用；
 * - 检索返回空、或工具调用报错，模型照样可以「有依据」地编。
 *
 * ## 做法：不判语义，判 ID
 *
 * **不**用「答案里必须出现原文片段」这种字面判定 ——
 * 正确改写原文就会被误判（路线图原文：「正确改写原文不应仅因字面不同被误判」）。
 *
 * 改成：**服务端在检索成功时签发证据记录**（每条命中一条），
 * 把「文档 ID + 内容 hash + 知识版本 + ACL 范围 + 归属（租户/用户/会话/运行/工具调用）」钉死；
 * **模型只能引用服务端签发的 `evidence:<id>`**；
 * 输出层按 ID 回到服务端查记录并**重新校验**，通过才把真实片段附到答案上。
 *
 * 判 ID 而不是判语义 → 改写不会被误判，伪造一定被抓住。
 *
 * ## 范围（最小版，只覆盖 knowledge.search 一条链）
 *
 * - 不做通用答案类型识别；
 * - 不做「词面指纹即判真」；
 * - 不让写工具自动签发事实；
 * - 不处理无工具支撑的 `public_web` 类型；
 * - **首版只做提示、不硬阻断**：引用无效时**不附加任何内容**（引用不能成为「有效引用」），
 *   但**不拦截答案本身**（拦答案要等评测出误报率再决定，见 `config.evidence.enabled`）。
 */

import { config } from './config.js';

/** 一条证据记录 —— 服务端签发，模型只能引用它的 ID。 */
/**
 * 证据记录的**过期截止时刻**（ISO 字符串）—— 两端共用。
 *
 * @param now 当前时刻（epoch 毫秒）。
 * @param retentionDays **覆盖**配置里的保留期（天）—— 供「一次性清积压」用。
 * @returns 截止时刻的 ISO 字符串；**保留期关闭**（`<= 0`）时返回 `undefined`
 *   （= **不清理**，记录永久留存 —— 需要**明确理由**）。
 *
 * ⚠ `created_at` 在两端都是 **TEXT**（ISO 8601 UTC）⇒ 字符串比较即时间比较 ✓
 */
/**
 * 通用保留期截止时间（ISO 字符串）。
 *
 * 与 `evidenceCutoffIso` 同口径，但**不绑定证据**：审计、Trace、消息清理共用。
 * `retentionDays` 缺省时用调用方给的默认值；非正数 ⇒ 不清理（返回 undefined）。
 */
export function retentionCutoffIso(now: number, retentionDays: number | undefined, fallbackDays: number): string | undefined {
  const days = retentionDays ?? fallbackDays;
  if (!Number.isFinite(days) || days <= 0) return undefined;
  return new Date(now - days * 86_400_000).toISOString();
}

/** 保留期截止月份（`YYYY-MM`）—— 用量按月聚合，按月比较。 */
export function retentionCutoffMonth(now: number, retentionDays: number | undefined, fallbackDays: number): string | undefined {
  const cutoff = retentionCutoffIso(now, retentionDays, fallbackDays);
  return cutoff ? cutoff.slice(0, 7) : undefined;
}

export function evidenceCutoffIso(now: number, retentionDays?: number): string | undefined {
  const days = retentionDays ?? config.evidence.retentionDays;
  if (!Number.isFinite(days) || days <= 0) return undefined;
  return new Date(now - days * 24 * 60 * 60 * 1000).toISOString();
}

export interface EvidenceRecord {
  /** 证据 ID（不可伪造：随机 UUID，服务端签发）。 */
  id: string;
  tenantId: string;
  userId: string;
  /** 所属会话 —— 跨会话引用要重新校验。 */
  sessionId?: string;
  /** 所属运行（工作流运行）—— 跨运行引用要重新校验。 */
  runId?: string;
  /** 产生它的那次工具调用。 */
  toolCallId?: string;
  /** 被引用的文档 ID。 */
  docId: string;
  docTitle?: string;
  docSensitivity?: string;
  /** 文档内容哈希 —— 证明引用的是哪一份内容。 */
  contentHash: string;
  /** 片段摘要（**不是完整正文**）。 */
  snippet?: string;
  /** 知识版本（文档的 updatedAt）—— 文档一改，旧证据即失效。 */
  knowledgeVersion?: string;
  /** ACL 范围（租户 / 部门 / 密级），用于「删除或降密后重新校验」。 */
  scope: string;
  /**
   * 这条记录来自一次**没有命中**的检索。
   *
   * 命中为空也要留记录：否则模型在这种场合编出来的引用
   * 只能报「ID 不存在」，说不清是「本来就没依据」还是「模型伪造」。
   */
  emptyResult?: boolean;
  /**
   * 这条记录来自一次**报错**的工具调用（降级的 MCP Server 可能同时返回命中与错误标记）。
   *
   * 报错来源的引用一律无效 —— 工具有问题时的命中不能当依据。
   */
  toolError?: boolean;
  createdAt: string;
}

/** 引用校验所需的「当前状态」—— 由调用方从存储与知识库现读。 */
export interface CitationContext {
  tenantId: string;
  userId: string;
  sessionId?: string;
  runId?: string;
  /** 文档当前是否仍存在。 */
  docExists: boolean;
  /** 文档当前版本；与记录里的不一致即「旧知识版本」。 */
  docVersion?: string;
  /** 文档当前是否仍对调用方可见（ACL）。 */
  docVisible: boolean;
  /** 签发时命中是否为空。 */
  emptyResult?: boolean;
  /** 签发时工具调用是否报错。 */
  toolError?: boolean;
  /**
   * **本次运行**内签发过的证据 ID 全集。
   *
   * 不传 = 不做本轮限定（既有行为）；传了则只认本轮签发过的 ID ——
   * 对话路径没有 workflow runId 可绑定，靠它挡住「从历史里抄上一轮的 evidence ID」。
   */
  allowedEvidenceIds?: ReadonlySet<string>;
}

/** 引用被拒的原因 —— 每一种都要能说清「凭什么」。 */
export type CitationRejection =
  /** ID 不存在（伪造）。 */
  | 'not_found'
  /** 跨租户引用。 */
  | 'tenant_mismatch'
  /** 跨用户引用。 */
  | 'user_mismatch'
  /** 跨会话引用。 */
  | 'session_mismatch'
  /** 跨运行引用。 */
  | 'run_mismatch'
  /** 不是本轮签发的证据（从历史消息里抄来的旧 ID）。 */
  | 'not_issued_this_turn'
  /** 文档已被删除。 */
  | 'doc_deleted'
  /** 文档当前对该调用方不可见（ACL 变了：降密 / 换部门）。 */
  | 'doc_not_visible'
  /** 文档已更新 —— 引用的是旧版本。 */
  | 'stale_knowledge_version'
  /** 签发时命中为空。 */
  | 'empty_result'
  /** 签发时工具调用报错。 */
  | 'tool_error';

/** 引用校验结果。 */
export interface CitationDecision {
  valid: boolean;
  reason?: CitationRejection;
}

/** 引用标记的前缀 —— 模型按这个格式引用。 */
export const EVIDENCE_PREFIX = 'evidence:';

/** 从文本里抽出被引用的证据 ID（去重、保持出现顺序）。 */
export function extractEvidenceCitations(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(/evidence:([A-Za-z0-9_-]{8,64})/g)) {
    const id = m[1]!;
    if (seen.has(id)) continue;
    seen.add(id);
    found.push(id);
  }
  return found;
}

/**
 * 判断一条引用是否有效。
 *
 * **判定顺序刻意固定**：先查「记录在不在、对不对得上人」，再查「文档还在不在、还对不对得上版本」。
 * 顺序不影响结论，但影响**报错原因**的精确度 —— 伪造 ID 要报 `not_found`，
 * 而不是笼统的「无效」。
 */
export function validateEvidenceCitation(
  record: EvidenceRecord | undefined,
  context: CitationContext,
): CitationDecision {
  if (!record) return { valid: false, reason: 'not_found' };
  if (record.tenantId !== context.tenantId) return { valid: false, reason: 'tenant_mismatch' };
  if (record.userId !== context.userId) return { valid: false, reason: 'user_mismatch' };
  // 会话与运行：**有值才比对** —— 记录里没有会话（普通对话）就不做会话门控。
  if (record.sessionId && context.sessionId && record.sessionId !== context.sessionId) {
    return { valid: false, reason: 'session_mismatch' };
  }
  if (record.runId && context.runId && record.runId !== context.runId) {
    return { valid: false, reason: 'run_mismatch' };
  }
  // 本轮限定：只认本次运行签发的证据（对话路径没有 runId，靠这条挡住旧 ID 复用）
  if (context.allowedEvidenceIds && !context.allowedEvidenceIds.has(record.id)) {
    return { valid: false, reason: 'not_issued_this_turn' };
  }
  if (record.toolError) return { valid: false, reason: 'tool_error' };
  if (record.emptyResult) return { valid: false, reason: 'empty_result' };
  if (!context.docExists) return { valid: false, reason: 'doc_deleted' };
  if (!context.docVisible) return { valid: false, reason: 'doc_not_visible' };
  if (
    record.knowledgeVersion &&
    context.docVersion &&
    record.knowledgeVersion !== context.docVersion
  ) {
    return { valid: false, reason: 'stale_knowledge_version' };
  }
  return { valid: true };
}

/** 一处引用在输出层的最终形态。 */
export interface ResolvedCitation {
  id: string;
  valid: boolean;
  reason?: CitationRejection;
  /** 有效时才附真实片段（**下钻**）。 */
  snippet?: string;
  docId?: string;
  docTitle?: string;
}

/**
 * 把文本里的引用逐条解析出来。
 *
 * `lookup` 由调用方提供（查存储 + 查知识库现状态）。
 * **无效引用不会带任何内容** —— 这就是「不能成为有效引用」的落地方式：
 * 不是拦掉答案，而是**不给它挂上真实片段**。
 *
 * `lookup` 允许返回 Promise：证据记录与文档状态都要现读存储，
 * 同步接口做不到。
 */
export async function resolveEvidenceCitations(
  text: string,
  lookup: (
    id: string,
  ) =>
    | { record: EvidenceRecord | undefined; context: CitationContext }
    | Promise<{ record: EvidenceRecord | undefined; context: CitationContext }>,
): Promise<ResolvedCitation[]> {
  const ids = extractEvidenceCitations(text);
  const out: ResolvedCitation[] = [];
  for (const id of ids) {
    const { record, context } = await lookup(id);
    const decision = validateEvidenceCitation(record, context);
    if (!decision.valid || !record) {
      out.push({ id, valid: false, reason: decision.reason });
      continue;
    }
    out.push({
      id,
      valid: true,
      snippet: record.snippet,
      docId: record.docId,
      docTitle: record.docTitle,
    });
  }
  return out;
}

/**
 * 证据的 ACL 范围串 —— 记录「这份证据是在什么可见范围下产生的」。
 *
 * 范围变了（换部门、降密）→ 引用要重新校验 → 这条范围串就是比对的依据之一。
 */
export function evidenceScope(input: {
  tenantId: string;
  deptId?: string;
  sensitivity?: string;
}): string {
  return [input.tenantId, input.deptId ?? '', input.sensitivity ?? ''].join('|');
}

/** 范围串解析结果。 */
export interface ParsedEvidenceScope {
  tenantId: string;
  deptId?: string;
  sensitivity?: string;
}

/** 把范围串拆回结构 —— 引用侧重新校验时要用。 */
export function parseEvidenceScope(scope: string): ParsedEvidenceScope {
  const [tenantId = '', deptId = '', sensitivity = ''] = scope.split('|');
  return {
    tenantId,
    deptId: deptId || undefined,
    sensitivity: sensitivity || undefined,
  };
}

// ─────────────────────────────────────────────────────────────
// 签发侧：由服务端在检索成功时把命中变成证据记录
// ─────────────────────────────────────────────────────────────

/**
 * 空结果记录的 `docId` 哨兵。
 *
 * 「检索没有命中」也要留下一条记录 —— 否则这类引用只能报 `not_found`，
 * 说不清到底是「模型伪造了 ID」还是「本来就没有依据」。
 * 校验时 `emptyResult` 先于文档存在性判定，所以这个哨兵值永远不会被拿去查文档。
 */
export const EMPTY_RESULT_DOC_ID = '';

/** 知识检索命中 —— 与 MCP `knowledge.search` 的 `structured.hits` 对齐。 */
export interface KnowledgeHit {
  docId: string;
  title?: string;
  deptId?: string;
  sensitivity?: string;
  score?: number;
  snippet?: string;
}

/** 文档现读状态 —— 签发时用来钉住内容 hash、版本与 ACL 范围。 */
export interface EvidenceDocState {
  /** 文档正文的内容哈希 —— 证明引用的是哪一份内容。 */
  contentHash: string;
  /** 文档版本（updatedAt）—— 文档一改，旧证据即失效。 */
  knowledgeVersion?: string;
  deptId?: string;
  sensitivity?: string;
  title?: string;
  /** 真实片段 —— 命中自带 snippet 时可以不给。 */
  snippet?: string;
}

/** 签发入参。 */
export interface EvidenceIssueInput {
  tenantId: string;
  userId: string;
  sessionId?: string;
  runId?: string;
  /** 产生它的那次工具调用（网关侧生成）。 */
  toolCallId?: string;
  /** 本次检索的命中。 */
  hits: KnowledgeHit[];
  /** 文档现读 —— 由调用方从存储层取。 */
  docs: Map<string, EvidenceDocState>;
  /** 工具调用本身是否报错（降级的 MCP Server 可能同时返回命中与错误标记）。 */
  toolError?: boolean;
  /** 片段最大长度；超出截断。 */
  maxSnippetChars?: number;
  /** ID 与时间的注入点（测试用）。 */
  newId?: () => string;
  now?: () => string;
}

/**
 * 把一次检索的命中变成证据记录。
 *
 * **一条命中一条记录** —— 记录粒度与「模型引用哪一条来源」一一对应，
 * 这样引用失效时才能精确定位到是哪份文档出的问题。
 *
 * **命中为空时签一条 `emptyResult` 记录**：模型在这种场合照样可能编一个来源，
 * 留下记录才能把「本次无依据」与「模型伪造 ID」区分开。
 */
export function buildEvidenceRecords(input: EvidenceIssueInput): EvidenceRecord[] {
  const newId = input.newId ?? defaultNewId;
  const now = input.now ?? (() => new Date().toISOString());
  const maxSnippet = input.maxSnippetChars ?? 400;
  const createdAt = now();

  const base = {
    tenantId: input.tenantId,
    userId: input.userId,
    sessionId: input.sessionId,
    runId: input.runId,
    toolCallId: input.toolCallId,
    createdAt,
  };

  if (input.hits.length === 0) {
    return [
      {
        ...base,
        id: newId(),
        docId: EMPTY_RESULT_DOC_ID,
        contentHash: 'empty',
        scope: evidenceScope({ tenantId: input.tenantId }),
        emptyResult: true,
      },
    ];
  }

  return input.hits.map((hit) => {
    const doc = input.docs.get(hit.docId);
    // 片段优先取**命中自带的**那份：命中片段已经过网关脱敏，
    // 文档原片段没有 —— 取错顺序等于把未脱敏正文写进证据记录。
    const snippetSource = hit.snippet ?? doc?.snippet ?? '';
    const snippet = snippetSource.length > maxSnippet
      ? `${snippetSource.slice(0, maxSnippet)}…`
      : snippetSource;
    const deptId = doc?.deptId ?? hit.deptId;
    const sensitivity = doc?.sensitivity ?? hit.sensitivity;
    return {
      ...base,
      id: newId(),
      docId: hit.docId,
      docTitle: doc?.title ?? hit.title,
      docSensitivity: sensitivity,
      contentHash: doc?.contentHash ?? '',
      snippet: snippet || undefined,
      knowledgeVersion: doc?.knowledgeVersion,
      scope: evidenceScope({ tenantId: input.tenantId, deptId, sensitivity }),
      toolError: input.toolError,
    };
  });
}

/**
 * 把证据记录渲染成「可引用来源」块，追加到工具结果文本尾部。
 *
 * 模型要能看到 ID 才知道该引用什么 —— 但**只给 ID，不给「你可以随便写」的口子**：
 * 块里的措辞明确要求按 `evidence:<ID>` 形式标注。
 */
export function renderEvidenceBlock(records: EvidenceRecord[]): string {
  if (!records.length) return '';
  const lines = records.map((r) =>
    r.emptyResult
      ? `- ${EVIDENCE_PREFIX}${r.id} （本次检索无结果，无可引用来源）`
      : `- ${EVIDENCE_PREFIX}${r.id} 《${r.docTitle ?? r.docId}》（来源 ${r.docId}）`,
  );
  return (
    `【可引用来源】引用时请按 ${EVIDENCE_PREFIX}<ID> 形式标注依据；` +
    `只有这里列出的 ID 才会被核验通过。\n${lines.join('\n')}`
  );
}

/** 默认 ID 生成 —— UUID 去横线，够短且不可伪造。 */
function defaultNewId(): string {
  return randomId();
}

/**
 * 证据 ID 生成器。
 *
 * **刻意不用 `node:crypto`** —— 这个模块是纯逻辑，
 * 浏览器侧将来也可能直接引用（`platform-core` 的其它子模块已经被 webui alias）。
 * `globalThis.crypto.randomUUID()` 在 Node 19+ 与浏览器里都在。
 */
export function randomId(): string {
  return globalThis.crypto.randomUUID().replace(/-/g, '');
}
