/**
 * **输出层的引用核验**（Batch 2 / C1）。
 *
 * ## 干什么
 *
 * 模型给出的答案里可能带 `evidence:<id>` 形式的引用。
 * 这里按 ID 回到服务端查记录，并**按当前状态重新校验**：
 * 记录还在吗、对得上这个人吗、文档还在吗、版本还是那一版吗、还看得见吗。
 *
 * ## 为什么不判语义
 *
 * 「答案里必须出现原文片段」这种字面判定会把**正确改写**判成没依据 ——
 * 路线图明确要求「正确改写原文不应仅因字面不同被误判」。
 * 所以只判 ID：改写不受影响，伪造一定被抓住。
 *
 * ## 首版只提示、不硬阻断
 *
 * 引用无效时**不附加任何内容**（它不能成为「有效引用」），
 * 但**不拦截答案本身** —— 拦答案要等评测出误报率再决定
 * （见 `config.evidence.enabled` 的说明）。
 */
import {
  EVIDENCE_PREFIX,
  canViewKnowledgeDoc,
  extractEvidenceCitations,
  identityDepartmentIds,
  identityIsRestricted,
  parseEvidenceScope,
  resolveEvidenceCitations,
  type CitationContext,
  type CitationRejection,
  type Identity,
  type MetadataStore,
  type ResolvedCitation,
} from '@eap/platform-core';

/** 拒绝原因 → 面向人的说明。 */
export const REJECTION_TEXT: Record<CitationRejection, string> = {
  not_found: '证据 ID 不存在（可能是模型编造了来源）',
  tenant_mismatch: '跨租户引用',
  user_mismatch: '跨用户引用',
  session_mismatch: '跨会话引用',
  run_mismatch: '跨运行引用',
  not_issued_this_turn: '不是本次对话轮次内检索到的来源（旧证据 ID 不能复用）',
  doc_deleted: '文档已被删除',
  doc_not_visible: '文档当前对该用户不可见（部门或密级已变化）',
  stale_knowledge_version: '文档已更新，引用的是旧版本',
  empty_result: '本次检索没有命中，无可用依据',
  tool_error: '来源工具调用报错',
};

/** 核验结果。 */
export interface CitationVerification {
  /** 逐条引用的核验结论。 */
  citations: ResolvedCitation[];
  /** 追加到答案末尾的核验块；**没有任何引用时不产生附加内容**。 */
  block?: string;
}

/**
 * 核验答案里的引用。
 *
 * `lookup` 需要的「当前状态」全部现读：
 * 证据记录来自存储层，文档状态来自知识库现读（**不是**签发时的快照）。
 */
export async function verifyAnswerCitations(params: {
  answer: string;
  store: MetadataStore;
  identity: Identity;
  sessionId?: string;
  runId?: string;
  /** 本次运行签发过的证据 ID 全集（对话路径靠它挡住旧 ID 复用）。 */
  allowedEvidenceIds?: ReadonlySet<string>;
}): Promise<CitationVerification> {
  const ids = extractEvidenceCitations(params.answer);
  if (!ids.length) return { citations: [] };

  const citations = await resolveEvidenceCitations(params.answer, async (id) => {
    const record = await params.store.getEvidence(id);
    // 文档现读 —— **只取这一条引用指向的那篇**（以前一次把整个知识表拉进内存）
    const doc = record
      ? await params.store.getKnowledgeDoc(params.identity.tenantId, record.docId)
      : undefined;
    const docById = new Map(doc ? [[doc.id, doc]] : []);
    return {
      record,
      context: buildCitationContext({
        record,
        identity: params.identity,
        sessionId: params.sessionId,
        runId: params.runId,
        allowedEvidenceIds: params.allowedEvidenceIds,
        docById,
      }),
    };
  });

  return { citations, block: renderVerificationBlock(citations) };
}

/**
 * 组装「当前状态」上下文。
 *
 * `record` 为空（伪造 ID）时，返回的上下文只会让判定落在 `not_found` 上 ——
 * 不会因为「查不到记录」而误判成别的理由。
 */
function buildCitationContext(input: {
  record: { docId: string; scope: string } | undefined;
  identity: Identity;
  sessionId?: string;
  runId?: string;
  allowedEvidenceIds?: ReadonlySet<string>;
  docById: Map<string, { id: string; tenantId: string; deptId: string; sensitivity: string; updatedAt: string }>;
}): CitationContext {
  const { identity, docById } = input;
  const scope = input.record ? parseEvidenceScope(input.record.scope) : undefined;
  const doc = input.record ? docById.get(input.record.docId) : undefined;
  const viewer = {
    tenantId: identity.tenantId,
    deptIds: identityDepartmentIds(identity),
    sensitivity: identity.sensitivity,
    restricted: identityIsRestricted(identity),
    // 签发时的部门范围（检索可能带了 deptScope）—— 少了这一项，
    // 「用 deptScope 检索到的文档」会被自己的校验判成不可见（误报）。
    extraDeptIds: scope?.deptId ? [scope.deptId] : [],
  };
  return {
    tenantId: identity.tenantId,
    userId: identity.userId,
    sessionId: input.sessionId,
    runId: input.runId,
    allowedEvidenceIds: input.allowedEvidenceIds,
    docExists: !!doc,
    docVersion: doc?.updatedAt,
    docVisible: doc
      ? canViewKnowledgeDoc(viewer, {
          tenantId: doc.tenantId,
          deptId: doc.deptId,
          sensitivity: doc.sensitivity as never,
        })
      : false,
  };
}

/**
 * 渲染核验块。
 *
 * **无效引用不带任何内容** —— 不附片段、不附标题，
 * 只说「无效 + 原因」。有效引用才附真实片段（这就是「下钻」）。
 */
export function renderVerificationBlock(citations: ResolvedCitation[]): string {
  if (!citations.length) return '';
  const lines = citations.map((c) => {
    if (!c.valid) {
      const reason = c.reason ?? 'not_found';
      return `- ${EVIDENCE_PREFIX}${c.id} 引用无效：${REJECTION_TEXT[reason]}`;
    }
    const title = c.docTitle ? `《${c.docTitle}》` : '';
    const snippet = c.snippet ? ` 片段：${c.snippet}` : '';
    return `- ${EVIDENCE_PREFIX}${c.id} ${title} 引用有效${snippet}`;
  });
  return `【来源核验】\n${lines.join('\n')}`;
}

/**
 * 把核验块追加到答案后面。
 *
 * 没有引用时**原样返回** —— 不引入任何附加内容。
 */
export function appendVerificationBlock(answer: string, block?: string): string {
  if (!block) return answer;
  return `${answer}\n\n${block}`;
}
