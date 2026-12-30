/**
 * 厂商凭证 领域 API（从 api.ts 拆出；通过 api.ts 再导出保持既有导入不变）。
 */
import {
  GATEWAY_URL, request
} from './http';
import type { McpServerHealth, ProviderCredential, ProviderDefinitionInput, ProviderOption, ProviderTestResult } from '../types';

/* ------------------------------------------------------------------ *
 * 厂商凭证（商业大模型 key）
 * ------------------------------------------------------------------ */

/** 凭证列表 + 主密钥是否已配置 */
export interface ProviderCredentialList {
  data: ProviderCredential[];
  masterKeyConfigured: boolean;
}

/**
 * 读取厂商凭证视图。
 *
 * 只返回掩码与来源，**永不返回明文**。
 */
export async function listProviderCredentials(signal?: AbortSignal): Promise<ProviderCredentialList> {
  return request<ProviderCredentialList>(GATEWAY_URL, '/v1/admin/providers', { signal });
}

/** 写入厂商凭证（管理员）。写入后网关立即生效，无需重启。 */
export async function setProviderCredential(
  provider: string,
  apiKey: string,
  account = 'default',
  signal?: AbortSignal,
): Promise<ProviderCredential> {
  const payload = await request<{ data: ProviderCredential }>(
    GATEWAY_URL,
    `/v1/admin/providers/${encodeURIComponent(provider)}`,
    { method: 'PUT', body: { apiKey, account }, signal },
  );
  return payload.data;
}

/** 删除厂商凭证（管理员）。删除后回落到环境变量 / OAuth 凭证文件。 */
export async function deleteProviderCredential(
  provider: string,
  account = 'default',
  signal?: AbortSignal,
): Promise<ProviderCredential> {
  const payload = await request<{ data: ProviderCredential }>(
    GATEWAY_URL,
    `/v1/admin/providers/${encodeURIComponent(provider)}?account=${encodeURIComponent(account)}`,
    { method: 'DELETE', signal },
  );
  return payload.data;
}

export async function createProviderDefinition(input: ProviderDefinitionInput): Promise<ProviderOption> {
  const payload = await request<{ data: ProviderOption }>(GATEWAY_URL, '/v1/admin/provider-definitions', { method: 'POST', body: input });
  return payload.data;
}

export async function updateProviderDefinition(name: string, input: ProviderDefinitionInput): Promise<ProviderOption> {
  const payload = await request<{ data: ProviderOption }>(GATEWAY_URL, `/v1/admin/provider-definitions/${encodeURIComponent(name)}`, { method: 'PUT', body: input });
  return payload.data;
}

export async function setProviderEnabled(name: string, enabled: boolean): Promise<ProviderOption> {
  const payload = await request<{ data: ProviderOption }>(GATEWAY_URL, `/v1/admin/provider-definitions/${encodeURIComponent(name)}`, { method: 'PATCH', body: { enabled } });
  return payload.data;
}

export async function deleteProviderDefinition(name: string): Promise<void> {
  await request(GATEWAY_URL, `/v1/admin/provider-definitions/${encodeURIComponent(name)}`, { method: 'DELETE' });
}

export async function testProviderConnection(name: string, account = 'default'): Promise<ProviderTestResult> {
  const payload = await request<{ data: ProviderTestResult }>(GATEWAY_URL, `/v1/admin/provider-definitions/${encodeURIComponent(name)}/test`, { method: 'POST', body: { account } });
  return payload.data;
}

export async function fetchMcpHealth(signal?: AbortSignal): Promise<McpServerHealth[]> {
  const payload = await request<{ servers: McpServerHealth[] }>(GATEWAY_URL, '/v1/mcp/health', { signal });
  return payload.servers ?? [];
}


