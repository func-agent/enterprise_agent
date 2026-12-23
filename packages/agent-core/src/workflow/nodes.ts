import {
  config,
  createLogger,
  skillVisibleForApp,
  type ApprovalRequest,
  type Identity,
  type MetadataStore,
  type ToolSpec,
  uuid,
} from '@eap/platform-core';
import { appendVerificationBlock, verifyAnswerCitations } from '../evidence.js';
import {
  WorkflowNodeError,
  type WorkflowNode,
  type WorkflowNodeExecutionContext,
  type WorkflowNodeHandler,
} from '@eap/workflow-core';
import {
  GatewayRequestError,
  type GatewayClient,
  type WorkflowGatewayContext,
} from '../gateway-client.js';
import type { HitlManager } from '../hitl.js';
import { restrictedWriteReason } from '../hitl.js';
import { httpNode, transformNode } from './builtin-nodes.js';

export interface WorkflowExecutionContext {
  identity: Identity;
  accessToken: string;
  appId?: string;
}

export type WorkflowGatewayPort = Pick<GatewayClient, 'chat' | 'callTool' | 'listTools'>;
export type WorkflowApprovalPort = Pick<HitlManager, 'request'>;
export type WorkflowApprovalStore = Pick<MetadataStore, 'getApproval'>;



const WORKFLOW_REVIEW_TOOL = 'workflow.review';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 取出节点自定义 outputSchema 声明的字段。
 *
 * §6.2：显式 `node.outputSchema` 追加结构化自定义字段，合并后由
 * `getEffectiveOutputSchema()` 在**顶层**校验 —— 处理器必须把模型返回 JSON 里
 * 对应的字段提到顶层，否则声明了自定义字段的 LLM 节点必然以 invalid_output 失败。
 * 只提升**声明过**的字段：模型多返回的内容仍留在 `structured` 里，不污染节点输出。
 */
function customOutputFields(node: WorkflowNode, value: unknown): Record<string, unknown> {
  const schema = node.outputSchema;
  if (!schema || !isRecord(schema.properties) || !isRecord(value)) return {};
  const output: Record<string, unknown> = {};
  for (const key of Object.keys(schema.properties)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    output[key] = value[key];
  }
  return output;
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

function executionContext(context: WorkflowNodeExecutionContext): WorkflowExecutionContext {
  const value = context.executionContext;
  if (!isRecord(value) || !isRecord(value.identity) || typeof value.accessToken !== 'string' || !value.accessToken) {
    throw new WorkflowNodeError('execution_context_required', '节点执行缺少当前用户身份或访问令牌', {
      sideEffect: 'none', requestSent: false, retryable: false,
    });
  }
  const execution = value as unknown as WorkflowExecutionContext;
  if (execution.identity.tenantId !== context.run.tenantId || execution.identity.userId !== context.run.initiatorId) {
    throw new WorkflowNodeError('run_identity_mismatch', '当前身份与工作流发起人或其租户不一致', {
      sideEffect: 'none', requestSent: false, retryable: false,
    });
  }
  return execution;
}

function gatewayContext(context: WorkflowNodeExecutionContext): WorkflowGatewayContext {
  return { workflowId: context.run.workflowId, runId: context.run.id, nodeId: context.node.id };
}

/**
 * 修复回路的追加指令。
 *
 * 上一次输出没通过 schema 校验时，把具体错因带回模型，让它按错误修正后重新输出。
 * 模型少给一个字段、把数字填成 null 这类偏差，重新采样一次通常就能纠正 ——
 * 比让整条运行直接判死划算得多（已消耗的额度也不会全部作废）。
 */
function repairInstruction(repairHint: string | undefined): string {
  if (!repairHint) return '';
  return `\n\n【上一次输出未通过结构校验】${repairHint}\n`
    + '请严格按上述错误修正，只输出符合要求的 JSON，不要输出任何解释文字。';
}

function renderPrompt(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map((fragment) => {
      if (typeof fragment === 'string') return fragment;
      const encoded = JSON.stringify(fragment);
      return encoded === undefined ? String(fragment) : encoded;
    }).join('');
  }
  throw new WorkflowNodeError('invalid_input', '提示词解析结果必须是字符串或片段数组', {
    sideEffect: 'none', requestSent: false, retryable: false,
  });
}

function normalizeGatewayError(
  error: unknown,
  sideEffect: 'read' | 'write',
  signal: AbortSignal,
): WorkflowNodeError {
  if (signal.aborted) throw signal.reason;
  if (error instanceof WorkflowNodeError) return error;
  if (error instanceof GatewayRequestError) {
    if (error.status === 401) {
      return new WorkflowNodeError('run_interrupted', '访问令牌已失效，请重新登录后恢复运行', {
        sideEffect: 'none', requestSent: false, retryable: false, cause: error,
      });
    }
    const rejectedBeforeExecution = error.status >= 400 && error.status < 500 && error.status !== 429;
    return new WorkflowNodeError(error.code, error.message, {
      sideEffect: rejectedBeforeExecution ? 'none' : sideEffect,
      requestSent: !rejectedBeforeExecution,
      retryable: sideEffect === 'read' && (error.status === 429 || error.status >= 500),
      cause: error,
    });
  }
  return new WorkflowNodeError(sideEffect === 'write' ? 'tool_transport_unknown' : 'gateway_unavailable', String(error), {
    sideEffect,
    requestSent: true,
    retryable: sideEffect === 'read',
    cause: error,
  });
}

function assertNoInjectedContext(value: unknown, depth = 0): void {
  if (depth > 64) {
    throw new WorkflowNodeError('invalid_input', '工具参数嵌套过深', {
      sideEffect: 'none', requestSent: false, retryable: false,
    });
  }
  if (Array.isArray(value)) {
    for (const item of value) assertNoInjectedContext(item, depth + 1);
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, item] of Object.entries(value)) {
    if (key === '__ctx') {
      throw new WorkflowNodeError('invalid_input', '工作流工具参数不能覆盖 __ctx', {
        sideEffect: 'none', requestSent: false, retryable: false,
      });
    }
    assertNoInjectedContext(item, depth + 1);
  }
}

function findTool(tools: ToolSpec[], serverId: string, tool: string): ToolSpec {
  const spec = tools.find((item) => item.serverId === serverId && item.name === tool);
  if (!spec) {
    throw new WorkflowNodeError('tool_not_allowed', `工具 ${serverId}/${tool} 不在当前用户可用目录内`, {
      sideEffect: 'none', requestSent: false, retryable: false,
    });
  }
  return spec;
}

/**
 * Agent 节点的上游输入 → 给模型的用户消息。
 *
 * Agent 节点没有 `userPrompt` 配置项（任务写在 `instruction` 里），
 * 上游产物就作为「材料」整体交给模型：JSON 形态最忠实，不做字段挑选。
 */
const log = createLogger('agent:workflow:nodes');

function renderAgentInput(input: Record<string, unknown>): string {
  const text = JSON.stringify(input ?? {}, null, 2);
  return text && text !== '{}' ? text : '（本次没有上游输入）';
}

async function loadApproval(
  store: WorkflowApprovalStore,
  context: WorkflowNodeExecutionContext,
  expected: { tool: string; args?: Record<string, unknown> },
): Promise<ApprovalRequest> {
  if (!context.approvalId) {
    throw new WorkflowNodeError('approval_binding_missing', '恢复执行缺少挂起前的审批单 ID', {
      sideEffect: 'none', requestSent: false, retryable: false,
    });
  }
  const approval = await store.getApproval(context.approvalId);
  const execution = executionContext(context);
  if (!approval ||
      approval.tenantId !== execution.identity.tenantId ||
      approval.userId !== execution.identity.userId ||
      approval.sessionId !== context.run.id ||
      approval.traceId !== context.run.traceId ||
      approval.tool !== expected.tool ||
      (expected.args && canonicalJson(approval.args) !== canonicalJson(expected.args))) {
    throw new WorkflowNodeError('approval_binding_mismatch', '审批单与当前运行、身份、工具或参数不一致', {
      sideEffect: 'none', requestSent: false, retryable: false,
    });
  }
  return approval;
}

function rejectedToolResult(approval: ApprovalRequest, traceId: string): Record<string, unknown> {
  const rejected = approval.status === 'rejected';
  const cancelled = approval.status === 'cancelled';
  return {
    ok: false,
    content: rejected
      ? '工具调用已被人工审批驳回，未执行'
      : cancelled ? '工作流运行已取消，工具未执行' : '工具审批已过期，未执行',
    reason: rejected ? 'approval_rejected' : cancelled ? 'approval_cancelled' : 'approval_expired',
    traceId,
  };
}

/**
 * 只读调用的瞬时失败判据。
 *
 * 网关把工具失败按原因映射成不同状态码（传输失败 502、限流 429、
 * 策略拒绝 4xx），因此**只看状态码不够**：工具自身的业务拒绝也是 4xx，
 * 但重试没有意义；而传输失败（`mcp_error`）即使被压成 4xx 也不该丢。
 * 工具节点与知识节点必须用同一套判据，否则同一次只读故障
 * 在两个节点上的重试行为会相反（见 §6.4 / §7.4）。
 */
function isTransientReadFailure(outcome: { httpStatus: number; reason?: string }): boolean {
  return outcome.reason === 'mcp_error'
    || outcome.reason === 'temporary_unavailable'
    || outcome.httpStatus === 429
    || outcome.httpStatus >= 500;
}

/**
 * 网关在**调用工具之前**就拒绝的失败原因。
 *
 * 这些场景里工具根本没有被执行，没有写副作用发生，可以按业务失败返回 `ok=false`，
 * 由流程自己选边（成功边或失败边），不必把整个运行打成「结果不明」。
 */
const TOOL_NOT_EXECUTED_REASONS = new Set([
  'tool_not_allowed',
  'policy_denied',
  'guardrail_blocked',
  'budget_exceeded',
  'confirmation_required',
  'identity_attributes_unconfirmed',
  'approval_replayed',
]);

/**
 * 判定工具调用的失败结果，并按需要抛出节点错误。
 *
 * 走到这里说明请求已经发出、但没能确认工具的执行结果：可能是运输中断
 * （MCP Server 抛错、网关自身 5xx），也可能是工具自己报了失败。
 * 未明确声明 `readOnly=true` 的工具都按可能有写副作用处理：
 * 此时可能已经在外部系统落地 —— 必须按「结果不明」留痕，
 * 既不能当成普通成功节点，也不能被自动重放（见 8.3 安全恢复）。
 * `requiresConfirmation` 只决定是否需要审批，不代表工具是否只读。
 */
function assertToolOutcome(
  outcome: { ok: boolean; content: string; reason?: string; httpStatus: number },
  spec: ToolSpec,
): void {
  if (outcome.ok) return;
  if (outcome.reason && TOOL_NOT_EXECUTED_REASONS.has(outcome.reason)) return;
  const isWrite = spec.readOnly !== true;
  throw new WorkflowNodeError(
    outcome.reason || 'tool_execution_failed',
    outcome.content || '工具调用失败',
    {
      sideEffect: isWrite ? 'write' : 'read',
      requestSent: true,
      // 只读工具的瞬时失败可以重试；写工具一律不重试。
      retryable: !isWrite && isTransientReadFailure(outcome),
    },
  );
}

/**
 * 工作流输出层的**引用核验**（Batch 2 / C1 · 门控契约 §3 第 9 条）。
 *
 * ## 为什么工作流这条路径以前没有
 *
 * Agent 运行时（`runtime.ts` 的 `verifyCitations`）**已经**接了；
 * 工作流节点那条路径**没有** —— 模型写的 `evidence:<id>` 直接进最终输出，
 * 没有任何「记录还在吗 / 文档还在吗 / 还看得见吗」的复核。
 *
 * ## 口径与 Agent 运行时**完全一致**
 *
 * - 开关关闭（`config.evidence.enabled`，**默认开**）→ 原样返回；
 * - 核验失败 → **不阻断**（宁可原样返回，也不吞掉用户的答案）；
 * - 无效引用**不附加任何内容**（有效引用才附真实片段）。
 *
 * ## sessionId / runId 为什么用 `context.run.id`
 *
 * 证据记录是**签发时**按当时的会话 / 运行绑定的（见网关的 `issueEvidence`）：
 * 工作流的知识节点调网关时传的就是 `sessionId: context.run.id` +
 * `workflow.runId: context.run.id` → 核验必须用**同一组**值，
 * 否则会被判成 `session_mismatch` / `run_mismatch`（**误报**）。
 */
async function verifyWorkflowCitations(
  answer: string,
  context: WorkflowNodeExecutionContext,
  identity: Identity,
  store: MetadataStore,
): Promise<string> {
  if (!config.evidence.enabled) return answer;
  try {
    const verification = await verifyAnswerCitations({
      answer,
      store,
      identity,
      sessionId: context.run.id,
      runId: context.run.id,
    });
    return appendVerificationBlock(answer, verification.block);
  } catch (err) {
    // —— 核验失败**不阻断**（与 Agent 运行时一致）。
    log.warn('工作流输出层引用核验失败（不阻断输出）', {
      runId: context.run.id,
      nodeId: context.node.id,
      error: String(err),
    });
    return answer;
  }
}

/**
 * 节点绑定的技能 → 提示段（`<skills-active>`）。
 *
 * 工作流节点要的是**确定性口径**：绑定了技能，它的正文就直接进 system 提示，
 * 模型不用自己去目录里发现、自己去取。
 *
 * 可见性口径与运行面一致：**已发布** 且（**平台级** 或 **本租户**）。
 */
async function nodeSkillsPrompt(
  context: WorkflowNodeExecutionContext,
  store: MetadataStore,
): Promise<string> {
  const raw = context.config.skills;
  const ids = Array.isArray(raw)
    ? [...new Set(raw.map((item) => String(item ?? '').trim()).filter((item) => item.length > 0))].slice(0, 5)
    : [];
  if (ids.length === 0) return '';
  const tenantId = context.run.tenantId;
  // 应用级绑定：节点运行在哪个应用下，就只认「该应用可见」的技能。
  const appId = isRecord(context.executionContext) && typeof context.executionContext.appId === 'string'
    ? context.executionContext.appId
    : undefined;
  const blocks: string[] = [];
  for (const id of ids) {
    let record = await store.getSkill(id).catch(() => undefined);
    if (!record) {
      // 也接受**稳定技能标识**（同一技能的所有版本共享的那个）。
      const versions = await store.listSkillVersions(id).catch(() => []);
      record = versions.find((item) => item.status === 'published') ?? versions[0];
    }
    if (!record || record.status !== 'published') continue;
    if (record.scope !== 'platform' && record.tenantId !== tenantId) continue;
    if (!skillVisibleForApp(record, appId)) continue;
    blocks.push(
      [
        `<skill name="${record.name}">`,
        record.description ? `说明：${record.description}` : '',
        '---',
        record.bodyMd,
        '</skill>',
      ].filter(Boolean).join('\n'),
    );
  }
  if (blocks.length === 0) return '';
  return ['<skills-active>', '以下技能由本工作流节点指定，请严格按其口径作答。', ...blocks, '</skills-active>'].join('\n');
}

export function createWorkflowNodeHandlers(
  gateway: WorkflowGatewayPort,
  hitl: WorkflowApprovalPort,
  /**
   * ⚠ 完整 `MetadataStore`（不是只含 `getApproval` 的窄类型）——
   * 输出层的引用核验（门控契约 §3 第 9 条）还要用 `getEvidence`
   * 与 `listKnowledgeDocs`。实际传入的就是它（见 `service.ts`）。
   */
  store: MetadataStore,
): Record<string, WorkflowNodeHandler> {
  const observedHttp = async (context: WorkflowNodeExecutionContext) => {
    const execution = executionContext(context);
    const startedAt = Date.now();
    const traceId = uuid();
    let outcome: Awaited<ReturnType<typeof httpNode>> | undefined;
    let failure: WorkflowNodeError | undefined;
    try {
      outcome = await httpNode(context);
      return outcome;
    } catch (error) {
      failure = error instanceof WorkflowNodeError
        ? error
        : new WorkflowNodeError('node_execution_failed', String(error), { sideEffect: 'none' });
      throw error;
    } finally {
      let target: URL | undefined;
      try {
        target = new URL(String(context.config.url ?? ''));
      } catch {
        target = undefined;
      }
      const method = String(context.config.method ?? 'GET').toUpperCase();
      const status = outcome?.kind === 'success' ? outcome.output.status : undefined;
      const detail = {
        workflowId: context.run.workflowId,
        runId: context.run.id,
        nodeId: context.node.id,
        attempt: context.attempt,
        method,
        host: target?.host,
        httpStatus: status,
        latencyMs: Date.now() - startedAt,
        hasSecretRef: typeof context.config.secretRef === 'string' && context.config.secretRef.length > 0,
      };
      try {
        await store.appendAudit({
          id: uuid(), ts: new Date(startedAt).toISOString(), kind: 'tool',
          tenantId: execution.identity.tenantId, userId: execution.identity.userId,
          role: execution.identity.role, deptId: execution.identity.deptId, appId: execution.appId,
          sessionId: context.run.id, traceId, tool: 'http.request', serverId: 'workflow-http',
          status: failure ? 'error' : 'ok', reason: failure?.code ?? 'workflow.node.http', detail,
        });
      } catch (error) {
        log.error('HTTP 节点审计写入失败', { runId: context.run.id, nodeId: context.node.id, error: String(error) });
      }
      try {
        await store.appendTrace({
          traceId, sessionId: context.run.id, tenantId: execution.identity.tenantId,
          userId: execution.identity.userId, name: `workflow:http:${context.node.id}`,
          ts: new Date(startedAt).toISOString(),
          input: { method, host: target?.host },
          output: { status, ok: outcome?.kind === 'success' ? outcome.output.ok : false, errorCode: failure?.code },
          promptTokens: 0, completionTokens: 0, costUsd: 0,
          metadata: { ...detail, runTraceId: context.run.traceId },
        });
      } catch (error) {
        log.error('HTTP 节点 Trace 写入失败', { runId: context.run.id, nodeId: context.node.id, error: String(error) });
      }
    }
  };

  const callTool = async (
    context: WorkflowNodeExecutionContext,
    spec: ToolSpec,
    args: Record<string, unknown>,
    approvalId?: string,
  ) => {
    const execution = executionContext(context);
    try {
      const outcome = await gateway.callTool(execution.accessToken, {
        serverId: spec.serverId,
        tool: spec.name,
        args,
        traceId: context.run.traceId,
        sessionId: context.run.id,
        appId: execution.appId,
        approvalId,
        signal: context.signal,
        workflow: gatewayContext(context),
      });
      return {
        ok: outcome.ok,
        content: outcome.content,
        structured: outcome.structured,
        reason: outcome.reason,
        traceId: outcome.traceId || context.run.traceId,
        httpStatus: outcome.httpStatus,
      };
    } catch (error) {
      // 只有显式 readOnly 的工具运输失败才可按只读错误重试；其余一律保守留痕。
      throw normalizeGatewayError(error, spec.readOnly === true ? 'read' : 'write', context.signal);
    }
  };

  return {
    'llm:1': async (context) => {
      const execution = executionContext(context);
      const model = String(context.config.model ?? '');
      try {
        const response = await gateway.chat(execution.accessToken, {
          model,
          messages: [
            {
              role: 'system',
              content: [
                renderPrompt(context.config.systemPrompt),
                await nodeSkillsPrompt(context, store),
              ].filter(Boolean).join('\n\n'),
            },
            { role: 'user', content: renderPrompt(context.config.userPrompt) + repairInstruction(context.repairHint) },
          ],
          maxTokens: typeof context.config.maxOutputTokens === 'number' ? context.config.maxOutputTokens : undefined,
          sessionId: context.run.id,
          appId: execution.appId,
          signal: context.signal,
          workflow: gatewayContext(context),
        });
        let structured: unknown;
        try {
          structured = JSON.parse(response.content);
        } catch {
          structured = undefined;
        }
        // —— **输出层的引用核验**（Batch 2 / C1 · 门控契约 §3 第 9 条）。
        //
        //    工作流这条路径以前**没有**核验 —— 模型写的 `evidence:<id>`
        //    直接进最终输出。Agent 运行时那条路径**已经**接了
        //    （`runtime.ts` 的 `verifyCitations`），这里用**同一个**判定。
        //
        //    口径与 Agent 运行时**完全一致**：开关关闭时原样返回；
        //    核验失败**不阻断**（宁可原样返回，也不吞掉用户的答案）；
        //    无效引用**不附加任何内容**。
        const text = await verifyWorkflowCitations(response.content, context, execution.identity, store);
        return {
          kind: 'success',
          output: {
            // 节点自定义 outputSchema 的字段在**顶层**参与校验
            // （见 6.2 与 getEffectiveOutputSchema 的合并口径）：
            // 模型返回的 JSON 是对象时把声明过的字段提到顶层，
            // 否则声明了自定义字段的 LLM 节点必然以 invalid_output 失败。
            ...customOutputFields(context.node, structured),
            text,
            structured,
            promptTokens: response.promptTokens,
            completionTokens: response.completionTokens,
            model,
            traceId: response.traceId || context.run.traceId,
          },
        };
      } catch (error) {
        throw normalizeGatewayError(error, 'read', context.signal);
      }
    },

    'knowledge:1': async (context) => {
      const execution = executionContext(context);
      const query = context.config.query;
      if (typeof query !== 'string' || !query.trim()) {
        throw new WorkflowNodeError('missing_input', '知识检索 query 必须是非空字符串', {
          sideEffect: 'none', requestSent: false, retryable: false,
        });
      }
      const args: Record<string, unknown> = {
        query,
        topK: context.config.topK ?? 5,
      };
      if (typeof context.config.knowledgeScope === 'string') args.deptScope = context.config.knowledgeScope;
      let outcome;
      try {
        outcome = await gateway.callTool(execution.accessToken, {
          serverId: 'knowledge',
          tool: 'knowledge.search',
          args,
          traceId: context.run.traceId,
          sessionId: context.run.id,
          appId: execution.appId,
          signal: context.signal,
          workflow: gatewayContext(context),
        });
      } catch (error) {
        throw normalizeGatewayError(error, 'read', context.signal);
      }
      if (!outcome.ok) {
        throw new WorkflowNodeError(outcome.reason || 'knowledge_search_failed', outcome.content || '知识检索失败', {
          sideEffect: 'read',
          requestSent: true,
          retryable: isTransientReadFailure(outcome),
        });
      }
      const sources = isRecord(outcome.structured) && Array.isArray(outcome.structured.hits)
        ? outcome.structured.hits
        : [];
      return { kind: 'success', output: { text: outcome.content, sources } };
    },

    'tool:1': async (context) => {
      const execution = executionContext(context);
      const serverId = String(context.config.serverId ?? '');
      const tool = String(context.config.tool ?? '');
      const args = context.config.args === undefined ? {} : context.config.args;
      if (!isRecord(args)) {
        throw new WorkflowNodeError('invalid_input', '工具 args 解析结果必须是对象', {
          sideEffect: 'none', requestSent: false, retryable: false,
        });
      }
      assertNoInjectedContext(args);
      // 拉工具目录是只读操作：失败时不能被当成「写工具结果不明」，
      // 否则一次网关抖动就会把运行永久钉死在需要人工核查的状态。
      let catalog: ToolSpec[];
      try {
        catalog = await gateway.listTools(execution.accessToken);
      } catch (error) {
        throw normalizeGatewayError(error, 'read', context.signal);
      }
      const spec = findTool(catalog, serverId, tool);

      if (context.resuming) {
        const approval = await loadApproval(store, context, { tool, args });
        if (approval.status === 'pending') {
          throw new WorkflowNodeError('approval_pending', '审批仍未完成，请等待审批后再恢复', {
            sideEffect: 'none', requestSent: false, retryable: false,
          });
        }
        if (approval.status === 'rejected' || approval.status === 'expired' || approval.status === 'cancelled') {
          return { kind: 'success', output: rejectedToolResult(approval, context.run.traceId) };
        }
        if (approval.status === 'executed') {
          throw new WorkflowNodeError('approval_already_consumed', '审批已被消费但节点结果未知，禁止重复执行写工具', {
            sideEffect: 'write', requestSent: true, retryable: false,
          });
        }
        const result = await callTool(context, spec, args, approval.id);
        assertToolOutcome(result, spec);
        const { httpStatus: _httpStatus, ...output } = result;
        return { kind: 'success', output };
      }

      if (spec.requiresConfirmation) {
        // ⚠ Batch 2 / C6：受限身份（属性未确认）不得发起写操作 ——
        // 审批单一旦生成，管理员批准就等于替它完成了写入。
        const restricted = restrictedWriteReason(execution.identity, tool);
        if (restricted) {
          throw new WorkflowNodeError('identity_attributes_unconfirmed', restricted, {
            sideEffect: 'none', requestSent: false, retryable: false,
          });
        }
        const approval = await hitl.request({
          identity: execution.identity,
          sessionId: context.run.id,
          traceId: context.run.traceId,
          tool,
          args,
          reason: `工作流 ${context.run.workflowId} 的节点 ${context.node.id} 请求执行敏感工具 ${serverId}/${tool}`,
        });
        return { kind: 'waiting_approval', approvalId: approval.id };
      }
      const result = await callTool(context, spec, args);
      assertToolOutcome(result, spec);
      const { httpStatus: _httpStatus, ...output } = result;
      return { kind: 'success', output };
    },

    /**
     * Agent 节点 —— 工作流里的 ReAct 自主循环（见 6.6）。
     *
     * 与普通 Agent 的差异（都按设计文档 6.6 落实）：
     * - 不写普通 sessions/messages：工作流运行不能污染「最近任务」；
     * - 内部会话 id 用 `runId:nodeId`，工具与审批都挂在它下面；
     * - 输出归一为 `{ content, toolCalls, traceId }`；
     * - 工具子集由 `allowedTools`（`serverId/tool`）圈定，不在子集里的工具调用一律拒绝。
     *
     * 自主循环只接受明确只读、无需审批的工具；写操作请用带确定审批点的工具节点。
     * 失败前已经发生的内部调用随 WorkflowNodeError 回报给运行时计账。
     */
    'agent:1': async (context) => {
      const execution = executionContext(context);
      const model = String(context.config.model ?? '');
      const instruction = renderPrompt(context.config.instruction);
      const maxIterations = typeof context.config.maxIterations === 'number'
        && Number.isInteger(context.config.maxIterations)
        && context.config.maxIterations > 0
        ? context.config.maxIterations
        : 5;
      const allowedRefs = Array.isArray(context.config.allowedTools)
        ? [...new Set(context.config.allowedTools.filter((item): item is string => typeof item === 'string'))]
        : [];
      // 拉工具目录是只读操作：失败时不能被当成「写工具结果不明」。
      let catalog: ToolSpec[];
      try {
        catalog = await gateway.listTools(execution.accessToken);
      } catch (error) {
        throw normalizeGatewayError(error, 'read', context.signal);
      }
      // 只保留配置里点名的工具：配置了却不在目录里 = 越权，直接拒。
      const specs: ToolSpec[] = [];
      for (const ref of allowedRefs) {
        const slash = ref.indexOf('/');
        const spec = findTool(catalog, ref.slice(0, slash), ref.slice(slash + 1));
        if (spec.requiresConfirmation) {
          throw new WorkflowNodeError(
            'agent_tool_requires_approval',
            `Agent 节点不能调用需人工确认的工具 ${ref}：自主循环里没有审批点，请改用工具节点`,
            { sideEffect: 'none', requestSent: false, retryable: false },
          );
        }
        if (spec.readOnly !== true) {
          throw new WorkflowNodeError(
            'agent_tool_not_read_only',
            `Agent 节点只能调用明确声明只读的工具 ${ref}：写操作请改用带审批点的工具节点`,
            { sideEffect: 'none', requestSent: false, retryable: false },
          );
        }
        specs.push(spec);
      }
      // function calling 里只传工具名：同名工具来自不同服务时无法区分，直接拒。
      const byName = new Map<string, ToolSpec>();
      for (const spec of specs) {
        if (byName.has(spec.name)) {
          throw new WorkflowNodeError(
            'agent_tool_ambiguous',
            `工具名 ${spec.name} 在 Agent 的可用集合里重复，无法区分来自哪个服务`,
            { sideEffect: 'none', requestSent: false, retryable: false },
          );
        }
        byName.set(spec.name, spec);
      }
      const toolSchemas = specs.map((spec) => ({
        type: 'function' as const,
        function: {
          name: spec.name,
          description: spec.description,
          parameters: spec.inputSchema ?? { type: 'object', properties: {} },
        },
      }));

      const messages: {
        role: string;
        content: string;
        tool_calls?: unknown[];
        tool_call_id?: string;
      }[] = [
        {
          role: 'system',
          content: [
            instruction || '你是企业工作流中的一个执行节点，请按指令完成任务并给出结论。',
            await nodeSkillsPrompt(context, store),
          ].filter(Boolean).join('\n\n'),
        },
        { role: 'user', content: renderAgentInput(context.input) + repairInstruction(context.repairHint) },
      ];
      const trace: Array<{ name: string; args: unknown; ok: boolean; output: string }> = [];
      let llmCalls = 0;
      let toolCalls = 0;
      let content = '';
      let concluded = false;
      let traceId = context.run.traceId;

      try {
        for (let iteration = 1; iteration <= maxIterations; iteration++) {
          if (context.signal.aborted) throw context.signal.reason;
          // 额度是运行级的：自主循环不能把整次运行的模型/工具额度吃光。
          if (context.remainingCalls.llm - llmCalls <= 0) {
            throw new WorkflowNodeError('llm_call_limit_exceeded', 'Agent 节点的模型调用额度已用尽', {
              sideEffect: 'none', requestSent: false, retryable: false,
            });
          }
          let response;
          try {
            response = await gateway.chat(execution.accessToken, {
              model,
              messages,
              tools: toolSchemas.length ? toolSchemas : undefined,
              // 内部会话 id：runId:nodeId（见 6.6）
              sessionId: `${context.run.id}:${context.node.id}`,
              appId: execution.appId,
              signal: context.signal,
              workflow: gatewayContext(context),
            });
          } catch (error) {
            throw normalizeGatewayError(error, 'read', context.signal);
          }
          llmCalls += 1;
          traceId = response.traceId || traceId;
          // 没有工具调用 → 模型给出了最终答案
          if (!response.toolCalls.length) {
            content = response.content;
            concluded = true;
            break;
          }
          messages.push({
            role: 'assistant',
            content: response.content ?? '',
            tool_calls: response.toolCalls.map((call) => ({
              id: call.id,
              type: 'function',
              function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
            })),
          });
          for (const call of response.toolCalls) {
            const spec = byName.get(String(call.name));
            if (!spec) {
              throw new WorkflowNodeError(
                'agent_tool_not_allowed',
                `模型请求的工具 ${call.name} 不在 Agent 的允许集合内`,
                { sideEffect: 'none', requestSent: false, retryable: false },
              );
            }
            if (context.remainingCalls.tool - toolCalls <= 0) {
              throw new WorkflowNodeError('tool_call_limit_exceeded', 'Agent 节点的工具调用额度已用尽', {
                sideEffect: 'none', requestSent: false, retryable: false,
              });
            }
            toolCalls += 1;
            if (!isRecord(call.arguments)) {
              throw new WorkflowNodeError('invalid_tool_arguments', `工具 ${call.name} 的参数必须是 JSON 对象`, {
                sideEffect: 'none', requestSent: false, retryable: false,
              });
            }
            const args = call.arguments;
            assertNoInjectedContext(args);
            const outcome = await callTool(context, spec, args);
            assertToolOutcome(outcome, spec);
            const output = outcome.content ?? '';
            messages.push({ role: 'tool', tool_call_id: call.id, content: output });
            trace.push({
              name: spec.name,
              args,
              ok: outcome.ok,
              output: output.slice(0, 2000),
            });
          }
        }

        // 迭代用完还没给结论：显式失败，而不是把空结论当成功往下走。
        if (!concluded) {
          throw new WorkflowNodeError(
            'agent_max_iterations_exceeded',
            `Agent 节点达到最大迭代次数 ${maxIterations}，没有给出最终结论`,
            { sideEffect: 'none', requestSent: false, retryable: false },
          );
        }

        return {
          kind: 'success',
          output: { content, toolCalls: trace, traceId },
          // 复合节点的内部调用次数交给运行时统一计账
          llmCalls,
          toolCalls,
        };
      } catch (error) {
        if (!(error instanceof WorkflowNodeError)) throw error;
        throw new WorkflowNodeError(error.code, error.message, {
          sideEffect: error.sideEffect,
          requestSent: error.requestSent,
          retryable: error.retryable,
          cause: error,
          llmCalls,
          toolCalls,
        });
      }
    },

    'approval:1': async (context) => {
      const execution = executionContext(context);
      if (!context.resuming) {
        const summary = typeof context.config.summary === 'string'
          ? context.config.summary.slice(0, 2000)
          : JSON.stringify(context.config.summary ?? '').slice(0, 2000);
        const dueInMinutes = typeof context.config.dueInMinutes === 'number' ? context.config.dueInMinutes : undefined;
        const assignment = {
          userIds: Array.isArray(context.config.assigneeUserIds) ? context.config.assigneeUserIds : [],
          roles: Array.isArray(context.config.assigneeRoles) ? context.config.assigneeRoles : [],
          mode: context.config.mode === 'all' ? 'all' : 'any',
          requiredApprovals: typeof context.config.requiredApprovals === 'number'
            ? context.config.requiredApprovals
            : undefined,
          commentRequired: context.config.commentRequired === true,
          dueAt: dueInMinutes ? new Date(Date.now() + dueInMinutes * 60_000).toISOString() : undefined,
        };
        const hasAssignment = assignment.userIds.length > 0 || assignment.roles.length > 0
          || assignment.requiredApprovals !== undefined || assignment.commentRequired || assignment.dueAt;
        const approval = await hitl.request({
          identity: execution.identity,
          sessionId: context.run.id,
          traceId: context.run.traceId,
          tool: WORKFLOW_REVIEW_TOOL,
          args: {
            title: String(context.config.title ?? context.node.name ?? context.node.id).slice(0, 200),
            description: String(context.config.description ?? '').slice(0, 1000),
            summary,
            resourceType: 'workflow',
            resourceId: `${context.run.id}:${context.node.id}`,
            ...(hasAssignment ? { assignment } : {}),
          },
          reason: String(context.config.description ?? context.config.title ?? '工作流人工审核').slice(0, 1000),
        });
        return { kind: 'waiting_approval', approvalId: approval.id };
      }
      const approval = await loadApproval(store, context, { tool: WORKFLOW_REVIEW_TOOL });
      if (approval.status === 'pending') {
        throw new WorkflowNodeError('approval_pending', '人工审核仍未完成', {
          sideEffect: 'none', requestSent: false, retryable: false,
        });
      }
      if (approval.status === 'executed') {
        throw new WorkflowNodeError('invalid_approval_state', '人工审核单不能处于工具已执行状态', {
          sideEffect: 'none', requestSent: false, retryable: false,
        });
      }
      return {
        kind: 'success',
        output: {
          approved: approval.status === 'approved',
          approvalId: approval.id,
          decidedBy: approval.decidedBy,
          decidedAt: approval.decidedAt,
        },
      };
    },

    'transform:1': transformNode,
    'http:1': observedHttp,

    'output:1': (context) => {
      const fields = context.config.fields ?? {};
      if (!isRecord(fields)) {
        throw new WorkflowNodeError('invalid_output', '输出 fields 解析结果必须是对象', {
          sideEffect: 'none', requestSent: false, retryable: false,
        });
      }
      return { kind: 'success', output: fields };
    },
  };
}
