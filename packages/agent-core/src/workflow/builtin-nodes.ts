import { config, egressFetch } from '@eap/platform-core';
import { WorkflowNodeError, type WorkflowNodeExecutionContext } from '@eap/workflow-core';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(text).join('');
  return value === undefined ? '' : JSON.stringify(value);
}

export async function transformNode(context: WorkflowNodeExecutionContext) {
  const operation = String(context.config.operation ?? 'map');
  switch (operation) {
    case 'map': {
      const fields = context.config.fields;
      if (!isRecord(fields)) throw new WorkflowNodeError('invalid_input', 'map 转换需要 fields 对象', { sideEffect: 'none' });
      return { kind: 'success' as const, output: fields };
    }
    case 'template':
      return { kind: 'success' as const, output: { text: text(context.config.template) } };
    case 'merge': {
      const inputs = Array.isArray(context.config.inputs) ? context.config.inputs : [];
      if (inputs.some((item) => !isRecord(item))) {
        throw new WorkflowNodeError('invalid_input', 'merge 的 inputs 必须全部解析为对象', { sideEffect: 'none' });
      }
      return { kind: 'success' as const, output: Object.assign({}, ...inputs) as Record<string, unknown> };
    }
    case 'pick': {
      const input = context.config.input;
      const keys = Array.isArray(context.config.keys)
        ? context.config.keys.filter((key): key is string => typeof key === 'string')
        : [];
      if (!isRecord(input)) throw new WorkflowNodeError('invalid_input', 'pick 的 input 必须是对象', { sideEffect: 'none' });
      return {
        kind: 'success' as const,
        output: Object.fromEntries(keys.filter((key) => Object.hasOwn(input, key)).map((key) => [key, input[key]])),
      };
    }
    case 'json':
      return { kind: 'success' as const, output: { text: JSON.stringify(context.config.input) } };
    default:
      throw new WorkflowNodeError('invalid_input', `不支持的转换操作 ${operation}`, { sideEffect: 'none' });
  }
}

function hostAllowed(hostname: string): boolean {
  return config.workflow.httpAllowedHosts.some((rule) => {
    const normalized = rule.toLowerCase().trim();
    if (normalized.startsWith('*.')) {
      const suffix = normalized.slice(1);
      return hostname.endsWith(suffix) && hostname.length > suffix.length;
    }
    return hostname === normalized;
  });
}

async function responseText(response: Response, sideEffect: 'read' | 'write'): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let output = '';
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    output += decoder.decode(chunk.value, { stream: true });
    if (new TextEncoder().encode(output).length > 64 * 1024) {
      await reader.cancel();
      throw new WorkflowNodeError('http_response_too_large', 'HTTP 响应超过 64 KiB', {
        sideEffect, requestSent: true,
      });
    }
  }
  output += decoder.decode();
  return output;
}

export async function httpNode(context: WorkflowNodeExecutionContext) {
  const rawUrl = String(context.config.url ?? '');
  const url = new URL(rawUrl);
  const method = String(context.config.method ?? 'GET').toUpperCase();
  if (url.protocol !== 'https:' || url.username || url.password || !hostAllowed(url.hostname.toLowerCase())) {
    throw new WorkflowNodeError('http_target_forbidden', 'HTTP 节点只允许白名单内无内嵌凭证的 HTTPS 地址', {
      sideEffect: 'none', requestSent: false,
    });
  }
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    throw new WorkflowNodeError('invalid_input', `不支持的 HTTP 方法 ${method}`, { sideEffect: 'none' });
  }
  const headers: Record<string, string> = {};
  const configuredHeaders = isRecord(context.config.headers) ? context.config.headers : {};
  for (const [name, value] of Object.entries(configuredHeaders)) {
    const normalized = name.toLowerCase();
    if (['authorization', 'host', 'content-length', 'proxy-authorization'].includes(normalized) || normalized.startsWith('x-eap-')) {
      throw new WorkflowNodeError('http_header_forbidden', `HTTP 请求头 ${name} 不允许配置`, { sideEffect: 'none' });
    }
    headers[name] = text(value);
  }
  const secretRef = typeof context.config.secretRef === 'string' ? context.config.secretRef : '';
  if (secretRef) {
    if (!/^[A-Za-z0-9_]+$/.test(secretRef)) {
      throw new WorkflowNodeError('invalid_input', 'secretRef 只能包含字母、数字和下划线', { sideEffect: 'none' });
    }
    const secret = process.env[`WORKFLOW_HTTP_SECRET_${secretRef.toUpperCase()}`];
    if (!secret) throw new WorkflowNodeError('http_secret_missing', `HTTP 凭证引用 ${secretRef} 未配置`, { sideEffect: 'none' });
    headers.authorization = `Bearer ${secret}`;
  }
  const body = context.config.body === undefined || method === 'GET'
    ? undefined
    : typeof context.config.body === 'string'
      ? context.config.body
      : JSON.stringify(context.config.body);
  if (body && !Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')) {
    headers['content-type'] = 'application/json';
  }
  let response: Response;
  try {
    response = await egressFetch(url.toString(), {
      method,
      headers,
      body,
      redirect: 'manual',
      signal: context.signal,
    });
  } catch (error) {
    throw new WorkflowNodeError('http_request_failed', error instanceof Error ? error.message : String(error), {
      sideEffect: method === 'GET' ? 'read' : 'write', requestSent: true,
      retryable: method === 'GET',
    });
  }
  const content = await responseText(response, method === 'GET' ? 'read' : 'write');
  const contentType = response.headers.get('content-type') ?? '';
  if (!response.ok) {
    // 不记正文（写请求的响应体可能含令牌等敏感内容）。
    throw new WorkflowNodeError('http_status_error', `HTTP ${response.status}（响应正文不记录）`, {
      sideEffect: method === 'GET' ? 'read' : 'write', requestSent: true,
      retryable: method === 'GET' && (response.status === 429 || response.status >= 500),
    });
  }
  let responseBody: unknown;
  if (contentType.toLowerCase().includes('json')) {
    // JSON 解析失败**不能把正文带进错误信息**：原生 SyntaxError 的消息里含正文片段，
    // 而错误信息会落进 workflow_step_runs.error_message 并出现在控制台/接口上。
    try {
      responseBody = JSON.parse(content || 'null');
    } catch {
      throw new WorkflowNodeError('http_response_invalid_json', 'HTTP 响应不是合法 JSON', {
        sideEffect: method === 'GET' ? 'read' : 'write', requestSent: true,
      });
    }
  } else {
    responseBody = content;
  }
  const output = {
    status: response.status,
    ok: response.ok,
    contentType,
    body: responseBody,
  };
  return { kind: 'success' as const, output };
}
