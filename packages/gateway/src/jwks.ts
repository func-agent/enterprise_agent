/**
 * 对外发布 **ES256 公钥 JWKS**（只含公钥；HS256 共享密钥永不导出）。
 *
 * 数据来源是已配置的断言密钥文件：
 *  - 内部断言密钥文件（`MCP_INTERNAL_ASSERTION_KEYS_FILE`，取其中 ES256 条目）
 *  - 外部 MCP 断言密钥文件（`MCP_EXTERNAL_ASSERTION_KEYS_FILE`，取 ES256 条目）
 * 读取失败 / 未配置时返回空 keys（不暴露文件路径与错误细节）。
 */
import {
  buildAssertionJwks,
  config,
  readAssertionKeys,
  readExternalAssertionKeys,
  type AssertionKeyEntry,
} from '@eap/platform-core';

export async function collectMcpJwks(): Promise<{ keys: Array<Record<string, unknown>> }> {
  const entries: Array<{ id: string; entry: AssertionKeyEntry }> = [];
  const internalPath = config.mcp.internalAssertionKeysFile.trim();
  if (internalPath) {
    const internal = readAssertionKeys(internalPath, '内部 MCP');
    if (internal.ok) {
      for (const [id, entry] of internal.entries) entries.push({ id, entry });
    }
  }
  if (config.mcp.externalServers.length > 0) {
    const externalPath = config.mcp.externalAssertionKeysFile.trim();
    if (externalPath) {
      const external = readExternalAssertionKeys(externalPath);
      if (external.ok) {
        for (const [id, entry] of external.entries) entries.push({ id, entry });
      }
    }
  }
  return buildAssertionJwks(entries);
}
