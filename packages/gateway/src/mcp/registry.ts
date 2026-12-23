/**
 * MCP 工具治理 —— 网关层核心职责（见 2.1 网关层：MCP 治理、工具白名单、租户隔离）。
 *
 * 治理链路（每次工具调用都走）：
 *   1) 工具目录按租户过滤（MCP Federation）
 *   2) 租户工具白名单校验
 *   3) 策略引擎评估（Cedar/CEL）
 *   4) 用户上下文透传（user_id/role/dept_id/dept_ids → MCP 层做行级过滤）
 *   5) Guardrails（注入检测 / 数据分级 / 脱敏）
 *   6) 预算预检
 *   7) 实际调用 MCP Server
 *   8) 返回值脱敏
 *   9) 审计（记录 user + tool + data_scope）
 */
import {
  approvalAuthorizationEpochMatches,
  buildEvidenceRecords,
  config,
  createLogger,
  digest,
  identityDepartmentIds,
  identityIsRestricted,
  identityMissingAttributes,
  identityRestrictionMessage,
  randomId,
  renderEvidenceBlock,
  type EvidenceDocState,
  type EvidenceRecord,
  type Identity,
  type KnowledgeHit,
  type ToolSpec,
} from '@eap/platform-core';
import type { McpClientManager } from '@eap/mcp-hub';
import type { MetadataStore } from '@eap/platform-core';
import type { PolicyEngine } from '../policy/engine.js';
import type { GuardrailService } from '../guardrails/index.js';
import type { AuditService, WorkflowAuditContext } from '../audit/service.js';
import type { BudgetService } from '../llm/budget.js';

const log = createLogger('gateway:mcp');

/**
 * 证据链覆盖的工具（Batch 2 / C1 最小版）。
 *
 * **只覆盖知识检索一条链** —— 路线图明确「不做通用答案类型识别」，
 * 扩展到其它工具前还需要 B5 的副作用与审批分类。
 */
const EVIDENCE_TOOL_NAMES = new Set(['knowledge.search']);

/** 从结构化结果里取检索命中 —— 只认 `hits` 数组，别的形状一律当没有命中。 */
export function extractKnowledgeHits(structured: unknown): KnowledgeHit[] {
  if (!structured || typeof structured !== 'object') return [];
  const hits = (structured as Record<string, unknown>).hits;
  if (!Array.isArray(hits)) return [];
  const out: KnowledgeHit[] = [];
  for (const item of hits) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const docId = String(rec.docId ?? rec.doc_id ?? '');
    if (!docId) continue;
    out.push({
      docId,
      title: typeof rec.title === 'string' ? rec.title : undefined,
      deptId: typeof rec.deptId === 'string' ? rec.deptId : undefined,
      sensitivity: typeof rec.sensitivity === 'string' ? rec.sensitivity : undefined,
      score: typeof rec.score === 'number' ? rec.score : undefined,
      snippet: typeof rec.snippet === 'string' ? rec.snippet : undefined,
    });
  }
  return out;
}

/** 入参脱敏（审计留痕用） */
function redactArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args ?? {})) {
    if (k === '__ctx') continue;
    out[k] = typeof v === 'string' ? v.slice(0, 500) : v;
  }
  return out;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(
      ([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`,
    ).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export interface ToolCallOutcome {
  ok: boolean;
  content: string;
  structured?: unknown;
  isError?: boolean;
  reason?: string;
  traceId: string;
}

export class McpRegistry {
  constructor(
    private readonly clients: McpClientManager,
    private readonly store: MetadataStore,
    private readonly policy: PolicyEngine,
    private readonly guardrails: GuardrailService,
    private readonly audit: AuditService,
    private readonly budget: BudgetService,
  ) {}

  /** 全量工具目录 */
  async allTools(): Promise<ToolSpec[]> {
    const catalogs = await Promise.all(this.clients.listServers().map(async (s) => {
      try {
        return await this.clients.listToolsCached(s.id);
      } catch (err) {
        log.warn('MCP 工具目录拉取失败', { serverId: s.id, error: String(err) });
        return [];
      }
    }));
    return catalogs.flat();
  }

  /**
   * 工具调用的**出域级别** —— 按**真实目标**算，不按工具声明算（Batch 2 / C4）。
   *
   * 内部 MCP（`knowledge` / `chatbi` / `business`，跑在域内）→ `local`；
   * **外部 MCP**（显式配置、跨信任域）→ `external`。
   *
   * 原来的实现把这里**硬编码成 `'local'`** ——
   * 于是 `deny-confidential-egress` 这类「涉密禁止出网」的门控
   * 对工具调用**永远不会命中**（平台把工具调用误当成永远不出域）。
   *
   * 信任级别从 `listServers()` 派生 —— **单一来源**，
   * 免得「注册表里说是内部、别处说成外部」这种不一致。
   */
  egressOf(serverId: string): 'local' | 'external' {
    const trust = this.clients.listServers().find((s) => s.id === serverId)?.trust ?? 'internal';
    return trust === 'external' ? 'external' : 'local';
  }

  /**
   * 按租户过滤的工具目录 —— MCP Federation（见 4.3）。
   * 租户工具白名单为空表示不限制；否则只下发白名单内工具。
   */
  async catalog(identity: Identity): Promise<ToolSpec[]> {
    const tenant = await this.store.getTenant(identity.tenantId);
    const all = await this.allTools();
    if (!tenant || !tenant.enabled) return [];
    if (tenant.tools.length === 0) {
      // **空白名单的口径**：
      //  · 单租户模式（本地 / 演示）⇒ 给全部工具（否则本地栈一个工具都用不了）；
      //  · 多租户模式 ⇒ **不给任何工具**（最小权限）——
      //    「没配白名单」不等于「要全部」，否则未配置的新租户一上线就拿到全部工具。
      return config.auth.singleTenantMode ? all : [];
    }
    const allowed = new Set(tenant.tools);
    return all.filter((t) => allowed.has(t.name) || allowed.has(t.serverId));
  }

  /** 按名称查找工具 */
  async findTool(identity: Identity, serverId: string, toolName: string): Promise<ToolSpec | undefined> {
    const cat = await this.catalog(identity);
    return cat.find((t) => t.serverId === serverId && t.name === toolName);
  }

  /** 治理后的工具调用 */
  async call(params: {
    identity: Identity;
    serverId: string;
    toolName: string;
    args: Record<string, unknown>;
    traceId: string;
    approvalId?: string;
    sessionId?: string;
    appId?: string;
    workflow?: WorkflowAuditContext;
  }): Promise<ToolCallOutcome> {
    const { identity, serverId, toolName, traceId } = params;

    // —— 1/2) 目录过滤 + 白名单
    const spec = await this.findTool(identity, serverId, toolName);
    if (!spec) {
      await this.audit.record({
        workflow: params.workflow,
        kind: 'tool',
        identity,
        traceId,
        tool: toolName,
        serverId,
        status: 'blocked',
        reason: '工具不在该租户的白名单目录内',
        sessionId: params.sessionId,
        appId: params.appId,
      });
      return {
        ok: false,
        content: `工具 ${toolName} 不可用：不在租户 ${identity.tenantId} 的工具白名单内`,
        reason: 'tool_not_allowed',
        traceId,
      };
    }

    const egress = this.egressOf(serverId);
    const restricted = identityIsRestricted(identity);
    // 受限身份只允许进入显式声明支持受限读取的工具，再由资源层过滤。
    // true 与未声明都在执行前拒绝，避免适配器漏传能力位时静默打开旁路。
    // 不按 serverId 判断：同一个工具可能使用可配置的注册 ID。
    // 只有显式声明支持受限读取的工具才可进入资源层过滤；未声明同样失败关闭，
    // 避免适配器漏传元数据时把权限旁路当成兼容行为。
    const noPublicScope = spec.requiresConfirmedIdentity !== false;
    if (restricted && (egress === 'external' || noPublicScope)) {
      const reason = `${identityRestrictionMessage(identity)} ${egress === 'external'
        ? '外部 MCP（含只读工具）也属于出域调用，已拒绝。'
        : '该工具没有全员公开资源语义，已拒绝。'}`;
      await this.audit.record({
        workflow: params.workflow,
        kind: 'tool',
        identity,
        traceId,
        tool: toolName,
        serverId,
        status: 'blocked',
        reason,
        sessionId: params.sessionId,
        appId: params.appId,
        detail: { dataScope: spec.dataScope },
      });
      return { ok: false, content: reason, reason: 'identity_attributes_unconfirmed', traceId };
    }

    // —— 3) 策略
    const decision = this.policy.evaluate({
      identity,
      service: 'tool',
      operation: 'call',
      tool: toolName,
      server: serverId,
      egress,
    });
    if (!decision.allowed) {
      await this.audit.record({
        workflow: params.workflow,
        kind: 'tool',
        identity,
        traceId,
        tool: toolName,
        serverId,
        status: 'blocked',
        reason: decision.reason,
        sessionId: params.sessionId,
        appId: params.appId,
        detail: { matchedPolicies: decision.matched, dataScope: spec.dataScope },
      });
      return { ok: false, content: decision.reason, reason: 'policy_denied', traceId };
    }

    // —— 5) Guardrails：入参检测 + 脱敏
    const argsText = JSON.stringify(params.args ?? {});
    const g = this.guardrails.apply({
      text: argsText,
      sensitivity: identity.sensitivity,
      // 出域级别按真实目标算（Batch 2 / C4）——
      // 硬编码 'local' 时「涉密禁止出网」这道门控对工具**永远不会触发**。
      egress,
    });
    if (g.blocked) {
      await this.audit.record({
        workflow: params.workflow,
        kind: 'tool',
        identity,
        traceId,
        tool: toolName,
        serverId,
        status: 'blocked',
        reason: g.reason,
        sessionId: params.sessionId,
        appId: params.appId,
        detail: { injectionSignals: g.injectionSignals },
      });
      return { ok: false, content: g.reason ?? '护栏拦截', reason: 'guardrail_blocked', traceId };
    }
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(g.text) as Record<string, unknown>;
    } catch {
      args = params.args ?? {};
    }

    // —— 4) 上下文透传：MCP 层据此做行级 / 文档级过滤
    args.__ctx = {
      tenant_id: identity.tenantId,
      user_id: identity.userId,
      role: identity.role,
      dept_id: identity.deptId,
      // 多部门用户的完整部门范围：只下发 dept_id 会让「本部门 + 兼管部门」
      // 的用户在检索层被误拒（工作流白名单放行、MCP 拒绝），口径必须同源。
      dept_ids: identityDepartmentIds(identity),
      sensitivity: identity.sensitivity,
      // Batch 2 / C6：未确认的属性随上下文下发 ——
      // MCP 侧据此**禁止写入**（无部门时不能往空部门里写文档）。
      missing_attributes: identityMissingAttributes(identity),
      // 会话 ID：PDF 写入工具（knowledge.upsert_pdf_document）据此限制为「控制台审批回放」专用，
      // 防止 Agent 在对话会话里直接调用（见 docs/knowledge-pdf-design.md 第八节第 4 条）。
      session_id: params.sessionId,
      // 应用级绑定：skill.read 据此过滤「只绑定到其它应用」的技能。
      app_id: params.appId,
    };

    // —— 6) 预算预检（应用级）
    const budgetDecision = await this.budget.check(identity, params.appId, 0);
    if (!budgetDecision.allowed) {
      await this.audit.record({
        workflow: params.workflow,
        kind: 'tool',
        identity,
        traceId,
        tool: toolName,
        serverId,
        status: 'blocked',
        reason: budgetDecision.reason,
        sessionId: params.sessionId,
        appId: params.appId,
      });
      return { ok: false, content: budgetDecision.reason ?? '预算超限', reason: 'budget_exceeded', traceId };
    }

    if (spec.requiresConfirmation) {
      const approval = params.approvalId ? await this.store.getApproval(params.approvalId) : undefined;
      const valid = approval &&
        approval.status === 'approved' &&
        approval.tenantId === identity.tenantId &&
        approval.userId === identity.userId &&
        approval.tool === toolName &&
        approval.sessionId === params.sessionId &&
        approval.traceId === traceId &&
        canonicalJson(approval.args) === canonicalJson(params.args ?? {});
      if (!valid) {
        await this.audit.record({
          workflow: params.workflow,
          kind: 'tool', identity, traceId, tool: toolName, serverId, status: 'blocked',
          reason: '写工具需要匹配的人工审批', sessionId: params.sessionId, appId: params.appId,
          detail: { approvalId: params.approvalId },
        });
        return {
          ok: false,
          content: `工具 ${toolName} 需要有效的人工审批，未执行`,
          reason: 'confirmation_required',
          traceId,
        };
      }
      let epochRejection: { reason: string; code: string } | undefined;
      try {
        const current = await this.store.getAuthEpoch(approval.tenantId, approval.userId);
        if (!approvalAuthorizationEpochMatches(approval.authorizationEpoch, current)) {
          epochRejection = {
            reason: '审批创建后申请人的授权状态已变化，旧审批已失效。请重新发起写请求。',
            code: 'approval_authorization_changed',
          };
        }
      } catch {
        epochRejection = {
          reason: '审批撤权状态不可用，按 fail-closed 拒绝执行。',
          code: 'approval_authorization_unavailable',
        };
      }
      if (epochRejection) {
        await this.audit.record({
          workflow: params.workflow,
          kind: 'tool', identity, traceId, tool: toolName, serverId, status: 'blocked',
          reason: epochRejection.reason, sessionId: params.sessionId, appId: params.appId,
          detail: { approvalId: approval.id },
        });
        return {
          ok: false,
          content: epochRejection.reason,
          reason: epochRejection.code,
          traceId,
        };
      }
      const consumed = await this.store.transitionApproval(approval.id, identity.tenantId, 'approved', {
        status: 'executed',
      });
      if (!consumed) {
        return {
          ok: false,
          content: `审批 ${approval.id} 已被消费或状态已变化，未重复执行`,
          reason: 'approval_replayed',
          traceId,
        };
      }
    }

    // —— 7) 实际调用
    let result: { content: string; isError: boolean; structured?: unknown };
    try {
      // 把身份**显式**传给客户端：外部 MCP 由它签发断言（内部 MCP 忽略这个参数）。
      result = await this.clients.callTool(serverId, toolName, args, {
        tenantId: identity.tenantId,
        userId: identity.userId,
        role: identity.role,
        deptId: identity.deptId,
        deptIds: identityDepartmentIds(identity),
        sensitivity: identity.sensitivity,
        missingAttributes: identityMissingAttributes(identity),
      });
    } catch (err: any) {
      await this.audit.record({
        workflow: params.workflow,
        kind: 'tool',
        identity,
        traceId,
        tool: toolName,
        serverId,
        status: 'error',
        reason: err?.message ?? String(err),
        sessionId: params.sessionId,
        appId: params.appId,
        detail: { dataScope: spec.dataScope },
      });
      return {
        ok: false,
        content: `MCP 调用失败：${err?.message ?? err}`,
        reason: 'mcp_error',
        traceId,
      };
    }

    // —— 8) 返回值脱敏（文本与结构化字段使用同一规则）
    const masked = this.guardrails.maskOutput(result.content);
    const maskedStructured = this.guardrails.maskStructured(result.structured);

    // —— 8.5) 证据签发（Batch 2 / C1）
    //
    // 顺序刻意放在脱敏**之后**：命中片段必须是已脱敏的那份，
    // 否则证据块会把未脱敏正文带进模型上下文（也带进证据记录）。
    let evidenceRecords: EvidenceRecord[] = [];
    if (config.evidence.enabled && EVIDENCE_TOOL_NAMES.has(toolName)) {
      try {
        evidenceRecords = await this.issueEvidence({
          identity,
          sessionId: params.sessionId,
          runId: params.workflow?.runId,
          toolCallId: randomId(),
          hits: extractKnowledgeHits(maskedStructured.value),
          toolError: result.isError === true,
        });
      } catch (err) {
        // 签发失败**不阻断工具调用** —— 工具结果本身是有效的，
        // 只是拿不到可引用的 ID。降级为「本次没有引用 ID」。
        log.warn('证据签发失败（不阻断工具调用）', {
          serverId,
          tool: toolName,
          error: String(err),
        });
      }
    }
    const evidenceBlock = renderEvidenceBlock(evidenceRecords);

    // —— 9) 审计：记录 user + tool + data_scope
    await this.audit.record({
      workflow: params.workflow,
      kind: 'tool',
      identity,
      traceId,
      tool: toolName,
      serverId,
      status: result.isError ? 'error' : 'ok',
      sessionId: params.sessionId,
      appId: params.appId,
      detail: {
        dataScope: spec.dataScope,
        requiresConfirmation: spec.requiresConfirmation,
        sensitivity: spec.sensitivity,
        /** 入参（已脱敏） */
        args: this.guardrails.maskStructured(redactArgs(args)).value,
        /** 工具返回值（已脱敏） */
        toolOutput: masked.text,
        piiHits: [...masked.hits, ...maskedStructured.hits],
      },
    });

    const structured =
      evidenceRecords.length && maskedStructured.value && typeof maskedStructured.value === 'object'
        ? {
            ...(maskedStructured.value as Record<string, unknown>),
            evidence: evidenceRecords.map((r) => ({
              id: r.id,
              docId: r.docId,
              docTitle: r.docTitle,
              valid: !r.emptyResult && !r.toolError,
            })),
          }
        : maskedStructured.value;

    return {
      ok: !result.isError,
      content: evidenceBlock ? `${masked.text}\n\n${evidenceBlock}` : masked.text,
      structured,
      isError: result.isError,
      traceId,
    };
  }

  /**
   * 为一次检索签发证据记录（Batch 2 / C1）。
   *
   * **签发权必须在服务端** —— 模型只能拿到 ID，拿不到签发权。
   * 每条记录都钉住了：租户、用户、会话、运行、工具调用、
   * 文档 ID、内容 hash、知识版本与 ACL 范围。
   */
  private async issueEvidence(input: {
    identity: Identity;
    sessionId?: string;
    runId?: string;
    toolCallId: string;
    hits: KnowledgeHit[];
    toolError: boolean;
  }): Promise<EvidenceRecord[]> {
    const tenantId = input.identity.tenantId;
    // 文档现读 —— 内容 hash 必须来自**真实文档**，
    // 不能采信命中自带的字段（那是 MCP Server 自己说的）。
    const docs = new Map<string, EvidenceDocState>();
    if (input.hits.length) {
      // 只取命中指向的那几篇（以前是把整个租户的知识表拉回来再过滤）
      const wanted = [...new Set(input.hits.map((h) => h.docId))];
      const selected = (await Promise.all(
        wanted.map((id) => this.store.getKnowledgeDoc(tenantId, id)),
      )).filter((d): d is NonNullable<typeof d> => Boolean(d));
      const hashed = await Promise.all(
        selected.map(async (doc) => ({
          id: doc.id,
          state: {
            contentHash: await digest(doc.content),
            knowledgeVersion: doc.updatedAt,
            deptId: doc.deptId,
            sensitivity: doc.sensitivity,
            title: doc.title,
          } satisfies EvidenceDocState,
        })),
      );
      for (const item of hashed) docs.set(item.id, item.state);
    }

    const records = buildEvidenceRecords({
      tenantId,
      userId: input.identity.userId,
      sessionId: input.sessionId,
      runId: input.runId,
      toolCallId: input.toolCallId,
      hits: input.hits,
      docs,
      toolError: input.toolError,
      maxSnippetChars: config.evidence.maxSnippetChars,
    });
    for (const record of records) {
      await this.store.createEvidence(record);
    }
    return records;
  }
}
