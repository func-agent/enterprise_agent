/**
 * Agent → 网关客户端。所有模型调用与工具调用都必须经过 agentgateway（单一收口，见 2.2 设计原则）。
 */
import {
  createLogger,
  type SkillCatalogEntry,
  type SkillTriggerRecord,
  type ToolSpec,
} from '@eap/platform-core';

const log = createLogger('agent:gateway-client');

export interface AgentToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface AgentChatResponse {
  content: string;
  toolCalls: AgentToolCall[];
  promptTokens: number;
  completionTokens: number;
  traceId?: string;
  /** 推理模型与正文分离的思考内容（如有） */
  thinking?: string;
}

/** 给 URL 拼上 `appId` 查询参数（空值不拼，避免 `?appId=` 这种脏参数）。 */
function withAppId(path: string, appId?: string): string {
  const value = String(appId ?? '').trim();
  if (!value) return path;
  return `${path}${path.includes('?') ? '&' : '?'}appId=${encodeURIComponent(value)}`;
}

export interface WorkflowGatewayContext {
  workflowId: string;
  runId: string;
  nodeId: string;
}

export class GatewayRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly responseBody: string,
    readonly code = 'gateway_error',
  ) {
    super(message);
    this.name = 'GatewayRequestError';
  }
}

/**
 * 面向终端用户的错误文案。
 *
 * 网关响应体里可能带内部拓扑/凭据状态（例如「openai 账号 default 未配置可用凭证」、
 * 「TEI 嵌入服务不可达（TEI_BASE_URL=…）」、上游厂商 4xx 正文）——
 * 这些只进日志（`responseBody`），**不回给终端用户**。
 */
export function publicErrorText(err: GatewayRequestError): string {
  if (err.code === 'invalid_tool_arguments') return '模型返回的工具参数无法解析';
  if (err.code === 'missing_token' || err.code === 'invalid_token') return '登录状态已失效，请重新登录';
  // 涉密 / 受限身份的拒绝不是「没权限」，而是**数据不能出网**。
  // 网关带回了稳定错误码（ProviderError.code → error.code）；旧网关没带码时
  // 用响应体里的策略名/原因兜底，避免又折成一句「无权操作」。
  if (
    err.code === 'confidential_egress_denied'
    || (err.status === 403 && /deny-confidential-egress|无本地推理目标/.test(err.responseBody))
  ) {
    return '机密数据不能发送至商业模型，请改用本地推理服务';
  }
  if (err.code === 'identity_restricted' || (err.status === 403 && /身份属性未确认/.test(err.responseBody))) {
    return '身份属性未确认，请联系管理员补齐身份属性后重试';
  }
  // 配额触达（预算熔断 / QPS 限流 / 单请求 Token 上限 / 应用停用）：给可操作的文案，
  // 而不是折成「模型服务繁忙」或「无权操作」—— 用户知道该等一等还是找管理员。
  if (err.code === 'budget_exceeded') {
    return '预算配额已触达，请联系管理员调整预算或等待下月恢复';
  }
  if (err.code === 'quota_exceeded') {
    return '请求配额已触达（QPS 或单请求 Token 超限），请稍后重试或联系管理员';
  }
  if (err.code === 'app_unavailable') {
    return '当前应用不存在或已停用，请切换应用后重试';
  }
  if (err.code === 'tenant_unavailable') {
    return '租户不存在或已禁用，请联系管理员';
  }
  if (err.status === 401 || err.status === 403) return '当前身份无权执行该操作';
  if (err.status === 429) return '模型服务繁忙，请稍后再试';
  return '模型服务调用失败，请稍后重试';
}

export class GatewayClient {
  constructor(private readonly apiRoot: string) {}

  private url(path: string): string {
    return `${this.apiRoot.replace(/\/$/, '')}${path}`;
  }

  private headers(token: string, workflow?: WorkflowGatewayContext): Record<string, string> {
    return {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      ...(workflow ? {
        'x-eap-workflow-id': workflow.workflowId,
        'x-eap-workflow-run': workflow.runId,
        'x-eap-workflow-node': workflow.nodeId,
      } : {}),
    };
  }

  /** 拉取租户工具目录 */
  /**
   * 技能目录（运行面，只读）。
   *
   * 返回的 `prompt` 是**与官方 AgentScope `Toolkit.getSkillsPrompt()` 同构**的
   * `<skills-system>` 段 —— 目录里只有 name/description/location，
   * 目录段里只有名称与描述 —— **正文不在目录里**（按需走 skill.read 或用户 @）。
   */
  async listSkillCatalog(token: string, appId?: string): Promise<{ data: SkillCatalogEntry[]; prompt: string }> {
    const res = await fetch(this.url(withAppId('/v1/skills/catalog', appId)), {
      method: 'GET',
      headers: this.headers(token),
    });
    if (!res.ok) {
      throw new GatewayRequestError(
        '技能目录读取失败',
        res.status,
        (await res.text().catch(() => '')).slice(0, 500),
        'skill_catalog_failed',
      );
    }
    const payload = (await res.json()) as { data?: SkillCatalogEntry[]; prompt?: string };
    return { data: payload.data ?? [], prompt: payload.prompt ?? '' };
  }

  /**
   * 取**单篇**技能正文（用户显式 @ 了某个技能时用）。
   *
   * 取不到就返回 undefined —— 技能是**增强**不是**前提**，
   * 拉不到正文不该让整轮对话失败。
   */
  async getSkillContent(token: string, id: string, appId?: string): Promise<{ name: string; description: string; bodyMd: string } | undefined> {
    const res = await fetch(this.url(withAppId(`/v1/skills/${encodeURIComponent(id)}/content`, appId)), {
      method: 'GET',
      headers: this.headers(token),
    });
    if (!res.ok) return undefined;
    const payload = (await res.json().catch(() => ({}))) as { data?: { name?: string; description?: string; bodyMd?: string } };
    const data = payload.data;
    if (!data || typeof data.bodyMd !== 'string') return undefined;
    return { name: String(data.name ?? ''), description: String(data.description ?? ''), bodyMd: data.bodyMd };
  }

  /**
   * 技能触发规则（运行面只读）—— 关键词 ⇒ 技能的映射。
   *
   * `appId` 透传给网关：应用级绑定了其它应用的技能，其规则不会下发到本应用。
   */
  async listSkillTriggers(token: string, appId?: string): Promise<SkillTriggerRecord[]> {
    const res = await fetch(this.url(withAppId('/v1/skills/triggers', appId)), {
      method: 'GET',
      headers: this.headers(token),
    });
    if (!res.ok) return [];
    const payload = (await res.json().catch(() => ({}))) as { data?: SkillTriggerRecord[] };
    return payload.data ?? [];
  }

  /**
   * 上报触发规则命中（命中计数 + 最近命中时间）。
   *
   * 统计是**旁路**：失败只记日志，绝不影响这一轮对话。
   */
  async recordSkillTriggerHits(token: string, triggerIds: readonly string[]): Promise<number> {
    const ids = [...new Set(triggerIds.map((id) => String(id ?? '').trim()).filter((id) => id.length > 0))];
    if (ids.length === 0) return 0;
    const res = await fetch(this.url('/v1/skills/triggers/hits'), {
      method: 'POST',
      headers: this.headers(token),
      body: JSON.stringify({ triggerIds: ids }),
    });
    if (!res.ok) {
      throw new GatewayRequestError(
        '触发规则命中上报失败',
        res.status,
        (await res.text().catch(() => '')).slice(0, 500),
        'skill_trigger_hit_failed',
      );
    }
    const payload = (await res.json().catch(() => ({}))) as { data?: { recorded?: number } };
    return Number(payload.data?.recorded ?? 0);
  }

  async listTools(token: string): Promise<ToolSpec[]> {
    const res = await fetch(this.url('/v1/mcp/tools'), {
      headers: this.headers(token),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new GatewayRequestError(
        `拉取工具目录失败 HTTP ${res.status}`,
        res.status,
        text.slice(0, 2000),
        gatewayErrorCode(text),
      );
    }
    const json = (await res.json()) as any;
    return (json.data ?? []).map((t: any) => ({
      name: t.name,
      description: t.description ?? '',
      inputSchema: t.input_schema ?? { type: 'object', properties: {} },
      serverId: t.server_id,
      requiresConfirmation: !!t.requires_confirmation,
      readOnly: t.read_only === true,
      sensitivity: t.sensitivity ?? 'internal',
      dataScope: t.data_scope,
    }));
  }

  /** 模型调用（虚拟模型名） */
  async chat(
    token: string,
    opts: {
      model: string;
      messages: { role: string; content: string; tool_calls?: any[]; tool_call_id?: string }[];
      tools?: unknown[];
      temperature?: number;
      maxTokens?: number;
      sessionId?: string;
      appId?: string;
      workflow?: WorkflowGatewayContext;
      signal?: AbortSignal;
    },
  ): Promise<AgentChatResponse> {
    const res = await fetch(this.url('/v1/chat/completions'), {
      method: 'POST',
      headers: this.headers(token, opts.workflow),
      body: JSON.stringify({
        model: opts.model,
        messages: opts.messages,
        tools: opts.tools,
        temperature: opts.temperature,
        max_tokens: opts.maxTokens,
        session_id: opts.sessionId,
        app_id: opts.appId,
      }),
      signal: opts.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      log.warn('网关拒绝请求', { status: res.status, body: text.slice(0, 300) });
      throw new GatewayRequestError(
        `网关调用失败 HTTP ${res.status}`,
        res.status,
        text.slice(0, 2000),
        gatewayErrorCode(text),
      );
    }
    const json = (await res.json()) as any;
    const msg = json.choices?.[0]?.message ?? {};
    const reasoning =
      typeof msg.reasoning_content === 'string' ? msg.reasoning_content
        : typeof msg.reasoning === 'string' ? msg.reasoning
          : '';
    return {
      content: msg.content ?? '',
      toolCalls: (msg.tool_calls ?? []).map((tc: any) => ({
        id: tc.id,
        name: tc.function?.name,
        arguments: safeParse(tc.function?.arguments),
      })),
      promptTokens: json.usage?.prompt_tokens ?? 0,
      completionTokens: json.usage?.completion_tokens ?? 0,
      traceId: json.eap?.trace_id,
      ...(reasoning.trim() ? { thinking: reasoning.trim() } : {}),
    };
  }

  /** 工具调用（经网关治理） */
  async callTool(
    token: string,
    params: {
      serverId: string;
      tool: string;
      args: Record<string, unknown>;
      traceId: string;
      sessionId?: string;
      appId?: string;
      signal?: AbortSignal;
      approvalId?: string;
      workflow?: WorkflowGatewayContext;
    },
  ): Promise<{ ok: boolean; content: string; structured?: unknown; reason?: string; traceId?: string; httpStatus: number }> {
    const res = await fetch(this.url('/v1/mcp/call'), {
      method: 'POST',
      headers: this.headers(token),
      body: JSON.stringify({
        server_id: params.serverId,
        tool: params.tool,
        arguments: params.args,
        trace_id: params.traceId,
        approval_id: params.approvalId,
        session_id: params.sessionId,
        app_id: params.appId,
        workflow_id: params.workflow?.workflowId,
        workflow_run_id: params.workflow?.runId,
        workflow_node_id: params.workflow?.nodeId,
      }),
      signal: params.signal,
    });
    const json = (await res.json().catch(() => ({}))) as any;
    if (typeof json.ok !== 'boolean') {
      const text = JSON.stringify(json).slice(0, 2000);
      throw new GatewayRequestError(
        `工具调用失败 HTTP ${res.status}`,
        res.status,
        text,
        gatewayErrorCode(text),
      );
    }
    return {
      ok: json.ok === true,
      content: json.content ?? '',
      structured: json.structured,
      reason: json.reason,
      traceId: json.trace_id,
      httpStatus: res.status,
    };
  }

  /**
   * 模型调用（流式）—— 逐块回调增量。
   *
   * 走网关的 `stream: true` 端口，网关内部已完成预算核算、护栏、脱敏与故障转移，
   * 这里只负责把 OpenAI 兼容的分片还原成「正文增量」与「工具调用增量」。
   *
   * 工具调用按 `index` 累积：上游把函数名与参数拆成多片到达，
   * 必须按 index 合并回同一次调用（OpenAI 兼容客户端的标准做法）。
   */
  async streamChat(
    token: string,
    opts: {
      model: string;
      messages: { role: string; content: string; tool_calls?: any[]; tool_call_id?: string }[];
      tools?: unknown[];
      temperature?: number;
      maxTokens?: number;
      sessionId?: string;
      appId?: string;
      workflow?: WorkflowGatewayContext;
      signal?: AbortSignal;
    },
    onDelta: (delta: AgentStreamDelta) => void | Promise<void>,
  ): Promise<AgentChatResponse> {
    const res = await fetch(this.url('/v1/chat/completions'), {
      method: 'POST',
      headers: this.headers(token, opts.workflow),
      body: JSON.stringify({
        model: opts.model,
        messages: opts.messages,
        tools: opts.tools,
        temperature: opts.temperature,
        max_tokens: opts.maxTokens,
        session_id: opts.sessionId,
        app_id: opts.appId,
        stream: true,
      }),
      signal: opts.signal,
    });
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '');
      log.warn('网关拒绝流式请求', { status: res.status, body: text.slice(0, 300) });
      throw new GatewayRequestError(
        `网关流式调用失败 HTTP ${res.status}`,
        res.status,
        text.slice(0, 2000),
        gatewayErrorCode(text),
      );
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let content = '';
    let thinking = '';
    let promptTokens = 0;
    let completionTokens = 0;
    let traceId: string | undefined;
    const toolAcc = new Map<number, { id: string; name: string; args: string }>();

    const handle = async (payload: any) => {
      if (payload?.error) {
        const message = typeof payload.error === 'string'
          ? payload.error
          : payload.error.message ?? JSON.stringify(payload.error);
        // 上游错误正文只进 responseBody（日志用），message 保持可对外
        throw new GatewayRequestError('网关流式调用失败', 502, message, 'gateway_stream_error');
      }
      const choice = payload?.choices?.[0];
      const delta = choice?.delta;
      const reasoning =
        typeof delta?.reasoning_content === 'string' ? delta.reasoning_content
          : typeof delta?.reasoning === 'string' ? delta.reasoning
            : '';
      if (reasoning) {
        thinking += reasoning;
        await onDelta({ reasoningDelta: reasoning });
      }
      if (typeof delta?.content === 'string' && delta.content) {
        content += delta.content;
        await onDelta({ contentDelta: delta.content });
      }
      for (const tc of delta?.tool_calls ?? []) {
        const index = Number.isInteger(tc?.index) ? tc.index : 0;
        const acc = toolAcc.get(index) ?? { id: '', name: '', args: '' };
        if (tc?.id) acc.id = tc.id;
        if (tc?.function?.name) acc.name = tc.function.name;
        if (tc?.function?.arguments) acc.args += tc.function.arguments;
        toolAcc.set(index, acc);
        await onDelta({
          toolCallDelta: {
            index,
            id: tc?.id,
            name: tc?.function?.name,
            argumentsDelta: tc?.function?.arguments,
          },
        });
      }
      if (payload?.usage) {
        promptTokens = payload.usage.prompt_tokens ?? promptTokens;
        completionTokens = payload.usage.completion_tokens ?? completionTokens;
      }
      if (payload?.eap?.trace_id) traceId = payload.eap.trace_id;
    };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const raw = line.slice(5).trim();
        if (!raw || raw === '[DONE]') continue;
        let payload: any;
        try {
          payload = JSON.parse(raw);
        } catch {
          continue;
        }
        await handle(payload);
      }
    }

    const toolCalls: AgentToolCall[] = [...toolAcc.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([index, acc]) => ({
        id: acc.id || `call_${index}`,
        name: acc.name,
        arguments: safeParse(acc.args),
      }));

    return {
      content,
      toolCalls,
      promptTokens,
      completionTokens,
      traceId,
      ...(thinking.trim() ? { thinking: thinking.trim() } : {}),
    };
  }
}

/** 流式增量 */
export interface AgentStreamDelta {
  /** 正文增量 */
  contentDelta?: string;
  /** 推理模型的思考内容增量（与正文分离） */
  reasoningDelta?: string;
  /** 工具调用增量（按 index 累积） */
  toolCallDelta?: {
    index: number;
    id?: string;
    name?: string;
    argumentsDelta?: string;
  };
}

function gatewayErrorCode(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { code?: unknown } | string; code?: unknown };
    if (typeof parsed.code === 'string') return parsed.code;
    if (typeof parsed.error !== 'string' && typeof parsed.error?.code === 'string') return parsed.error.code;
  } catch {
    // 非 JSON 错误响应沿用通用网关错误码。
  }
  return 'gateway_error';
}

function safeParse(s: unknown): Record<string, unknown> {
  // 部分 Provider 对无参数调用返回空串，保留这一兼容行为。
  if (s === undefined || s === null || (typeof s === 'string' && !s.trim())) return {};
  if (typeof s !== 'string') {
    throw new GatewayRequestError('模型返回的工具参数必须是 JSON 对象字符串', 502, '', 'invalid_tool_arguments');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(s);
  } catch {
    throw new GatewayRequestError('模型返回了无法解析的工具参数', 502, '', 'invalid_tool_arguments');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new GatewayRequestError('模型返回的工具参数必须是 JSON 对象', 502, '', 'invalid_tool_arguments');
  }
  return parsed as Record<string, unknown>;
}
