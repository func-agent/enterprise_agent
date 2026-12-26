/**
 * **外部 MCP 的装配**（Batch 2 / C4）—— 网关侧。
 *
 * ## 默认关
 *
 * `MCP_EXTERNAL_SERVERS` 为空时，本模块返回「没有外部 MCP」，
 * 平台行为与 C4 之前**完全一致**（零影响）。
 *
 * ## 配置错误 = 启动失败（fail closed on misconfiguration）
 *
 * 配了外部 MCP 却漏配密钥 / 主机不在白名单 / 用了 http ——
 * 这些是**配置错误**，必须在启动时暴露，而不是等到某次调用才失败。
 * 理由：半配置（有的 MCP 走断言、有的走明文）比全不配更危险 ——
 * 全不配时外部 MCP 根本不会被调用；半配置时人会以为「都校验了」。
 *
 * 注意区分两类失败：
 * - **配置错误** → 拒绝启动（本模块）；
 * - **运行期故障**（外部 MCP 连不上） → 该 server 不可用，内部 MCP 不受影响。
 */
import {
  config,
  createLogger,
  readExternalAssertionKeys,
  resolveExternalMcpServers,
  type ExternalMcpConfig,
} from '@eap/platform-core';
import type { McpServerConfig } from '@eap/mcp-hub';

const log = createLogger('gateway:mcp-external');

export interface ExternalMcpResolution {
  ok: boolean;
  /** 装配出来的外部 MCP（`ok` 为 true 时有效）。 */
  servers: McpServerConfig[];
  /** 失败原因（`ok` 为 false 时有效）—— **不含密钥**。 */
  problem?: string;
  /** 面向人的说明（**不含密钥**）。 */
  message?: string;
}

/**
 * 装配外部 MCP。
 *
 * @param internalIds 内部 MCP 的 serverId 列表（用于查同名冲突）。
 */
export function resolveExternalMcpServersFromConfig(internalIds: readonly string[]): ExternalMcpResolution {
  const specs = config.mcp.externalServers;
  if (specs.length === 0) {
    // 默认关：一个外部 MCP 都没有 —— 不需要任何密钥、不需要白名单。
    return { ok: true, servers: [] };
  }

  // —— 断言密钥文件：只从文件读（0600），不接受环境变量明文。
  const keysPath = config.mcp.externalAssertionKeysFile.trim();
  if (!keysPath) {
    return {
      ok: false,
      servers: [],
      problem: 'missing_assertion_key',
      message: '配置了外部 MCP，但没配 MCP_EXTERNAL_ASSERTION_KEYS_FILE（外部 MCP 的断言密钥只能从文件读）',
    };
  }
  const keys = readExternalAssertionKeys(keysPath);
  if (!keys.ok) {
    return { ok: false, servers: [], problem: keys.problem, message: keys.message };
  }

  const resolved = resolveExternalMcpServers({
    specs,
    internalIds,
    keys: keys.keys,
    entries: keys.entries,
    allowedHosts: config.mcp.externalAllowedHosts,
    // 环回地址允许 http —— 只为**本机实测**（外部 MCP 跑在本机时）。
    // 生产环境的外部 MCP 是真实远端，必须 https。
    allowLoopbackHttp: true,
  });
  if (!resolved.ok) {
    return { ok: false, servers: [], problem: resolved.problem, message: resolved.message };
  }

  const servers = resolved.servers.map((s: ExternalMcpConfig) => ({
    id: s.id,
    url: s.url,
    trust: 'external' as const,
    audience: s.audience,
    // —— **全部**密钥（第一把签发用，其余是轮换窗口内的旧把）；ES256 用私钥。
    assertionSecrets: s.secrets,
    assertionAlgorithm: s.algorithm,
    ...(s.privateKey ? { assertionPrivateKey: s.privateKey } : {}),
    ...(s.kid ? { assertionKid: s.kid } : {}),
    assertionTtlSeconds: config.mcp.assertionTtlSeconds,
    allowedHosts: s.allowedHosts,
  }));

  log.info('外部 MCP 已装配（身份断言 + 主机白名单生效）', {
    servers: servers.map((s) => `${s.id}:${s.assertionAlgorithm ?? 'HS256'}`),
    allowedHosts: config.mcp.externalAllowedHosts,
    ttlSeconds: config.mcp.assertionTtlSeconds,
  });

  return { ok: true, servers };
}
