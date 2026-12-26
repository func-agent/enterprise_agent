/**
 * 网关回调客户端 —— MCP Server 内部调用 LLM 时统一走 agentgateway 的 OpenAI 兼容端口
 * （见 6.2 关键配置：LLM 来源指向 agentgateway，不直连商业 API）。
 */
import {
  config,
  createLogger,
  GATEWAY_ACTOR_ASSERTION_AUDIENCE,
  resolveInternalAssertionSecret,
  serviceToken,
  signMcpAssertion,
  type McpAssertionIdentity,
} from '@eap/platform-core';

const log = createLogger('mcp-hub:gateway-client');

/**
 * 网关回调错误的对外安全形态：`message` 是固定文案，原始响应体只在 `detail` 里（供日志）。
 * 不把网关的内部拓扑/凭据状态拼进工具返回给模型与用户。
 */
export class GatewayCallError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly detail: string,
  ) {
    super(message);
    this.name = 'GatewayCallError';
  }
}

export interface GatewayChatResult {
  content: string;
  toolCalls: { id: string; name: string; arguments: Record<string, unknown> }[];
  promptTokens: number;
  completionTokens: number;
  model: string;
}

export async function callGateway(opts: {
  model?: string;
  system?: string;
  user: string;
  maxTokens?: number;
  temperature?: number;
  /** 调用方真实身份 —— 网关据此做租户模型白名单、预算记账与审计归因 */
  actor?: McpAssertionIdentity;
}): Promise<GatewayChatResult> {
  const base = config.gateway.openaiBaseUrl.replace(/\/$/, '');
  // 服务账号令牌：生产模式走 Keycloak client_credentials，
  // 开发模式由 serviceToken() 退回本地自签 token（见 platform-core/auth/service-token.ts）
  const token = await serviceToken({
    clientId: config.auth.serviceClientId || undefined,
    clientSecret: config.auth.serviceClientSecret || undefined,
  });

  const messages: { role: string; content: string }[] = [];
  if (opts.system) messages.push({ role: 'system', content: opts.system });
  messages.push({ role: 'user', content: opts.user });

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
  };
  // —— 把**真实调用者身份**转给网关（服务账号令牌只证明「是平台内部服务」）。
  //    不转发的话，租户模型白名单/预算/审计全都算到服务账号所属租户头上。
  if (opts.actor) {
    const resolved = resolveInternalAssertionSecret(config.mcp.internalAssertionKeysFile);
    if (resolved.ok) {
      headers['x-eap-actor-assertion'] = await signMcpAssertion(opts.actor, {
        audience: GATEWAY_ACTOR_ASSERTION_AUDIENCE,
        ...(resolved.algorithm === 'ES256'
          ? { privateKey: resolved.privateKey!, ...(resolved.kid ? { kid: resolved.kid } : {}) }
          : { secret: resolved.secrets[0]! }),
        ttlSeconds: 60,
      });
    } else if ((process.env.EAP_ENVIRONMENT ?? 'local') !== 'production') {
      // 本地开发未配内部断言密钥：网关在非生产口径下接受明文 actor 头
      headers['x-eap-actor-claims'] = Buffer.from(JSON.stringify(opts.actor), 'utf8').toString('base64url');
    } else {
      // 生产环境拒绝静默降级成服务账号身份（那会把用量算错租户）
      throw new GatewayCallError('调用方身份无法转发：未配置内部断言密钥文件', 500, resolved.message);
    }
  }

  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: opts.model ?? 'smart-model',
      messages,
      max_tokens: opts.maxTokens ?? 1024,
      temperature: opts.temperature ?? 0,
    }),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    // 原始响应体只进日志；对外只给固定文案
    log.warn('回调网关失败', { status: res.status, body: text.slice(0, 500) });
    throw new GatewayCallError('模型服务调用失败，请稍后重试', res.status, text.slice(0, 2000));
  }

  const json = (await res.json()) as any;
  const msg = json.choices?.[0]?.message ?? {};
  return {
    content: msg.content ?? '',
    toolCalls: (msg.tool_calls ?? []).map((tc: any) => ({
      id: tc.id,
      name: tc.function?.name,
      arguments: safeParse(tc.function?.arguments),
    })),
    promptTokens: json.usage?.prompt_tokens ?? 0,
    completionTokens: json.usage?.completion_tokens ?? 0,
    model: json.model ?? '',
  };
}

function safeParse(s: unknown): Record<string, unknown> {
  if (typeof s !== 'string') return {};
  try {
    return JSON.parse(s) ?? {};
  } catch {
    return {};
  }
}
