/**
 * **出网主机的统一判定**（8.3 出网安全第 1 条；门控契约 §2「出站调用 × 出站策略」）。
 *
 * ## 为什么要有这个模块
 *
 * 出网判定原本**散在三个地方**，各写各的：
 *
 * | 出网面 | 原来在哪判 | 问题 |
 * |---|---|---|
 * | 商业模型 API | `gateway/llm/providers.ts` 的 `assertEgressAllowed` | 自定义 Provider 分支**恒真**（见下） |
 * | OTLP / Langfuse 导出 | **没判**（裸 `fetch`） | 绕过应用层白名单**与**出网代理 |
 * | 检索后端（Infinity / RAGFlow） | **没判**（`node:http` 直连） | 同上，而且**直连根本不过 Envoy** → 网络层白名单也兜不住 |
 *
 * → 判定收敛到**一处**（本模块，`platform-core` 是 `gateway` 与 `mcp-hub` **都能**依赖的底座）。
 *
 * ## 两类目标，两套规则
 *
 * | 目标类型 | 允许的主机 | 用在哪 |
 * |---|---|---|
 * | **商业 API** | **只认** `EGRESS_ALLOWED_HOSTS` | 内置 Provider（minimax / openai / deepseek …） |
 * | **自建服务** | `EGRESS_ALLOWED_HOSTS` **或** 内网 / 集群服务名 | 自定义 Provider · OTLP 导出 · 检索后端 |
 *
 * ## ⚠ 自定义 Provider 那个分支原来**恒真**
 *
 * ```ts
 * const allowed = dynamicHost ? hostname === dynamicHost : isEgressAllowed(hostname);
 * ```
 *
 * `dynamicHost` **就是从同一个 `baseUrl` 取出来的主机名** → 「hostname 等于它」**永远成立**
 * → 应用层白名单**形同虚设**（门控契约 §3 第 7 条）。
 */
import { config } from './config.js';

/**
 * 内网 / 集群内自建服务的主机名。
 *
 * 允许三类：
 *
 * 1. **环回**：`localhost` · `127.0.0.0/8` · `::1`；
 * 2. **私有网段**：`10/8` · `172.16/12` · `192.168/16` · `fc00::/7`；
 * 3. **裸主机名**（不含点）—— 集群内的**服务名**（docker compose 的 service name，
 *    例如 `infinity-ragflow`）—— 它只能被集群内 DNS 解析。
 *
 * ⚠ 第 3 条**不是**「任意域名都放行」：带点的域名（`example.com`）**不匹配**。
 */
export function isInternalEgressHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1') return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) return true;
  if (/^10(?:\.\d{1,3}){3}$/.test(host)) return true;
  if (/^192\.168(?:\.\d{1,3}){2}$/.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}$/.test(host)) return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(host)) return true;
  // —— 裸主机名 = 集群内的服务名（**必须没有点**）。
  return /^[a-z0-9](?:[a-z0-9-]{0,62})?$/.test(host);
}

/**
 * 商业 API 的出网白名单（`EGRESS_ALLOWED_HOSTS`）。
 *
 * 语义与网关里原有的 `isEgressAllowed` **逐字一致**（含「子域也算」）。
 */
export function isCommercialEgressHost(hostname: string): boolean {
  return config.gateway.egressAllowedHosts.some(
    (allowed) => hostname === allowed || hostname.endsWith('.' + allowed),
  );
}

/**
 * 出网目标的**统一判定**。
 *
 * @param hostname 目标主机名。
 * @param allowInternal `true` = **自建服务**类目标（白名单 **或** 内网 / 集群服务名）；
 *                      `false` = **商业 API**（**只认**白名单）。
 */
export function isEgressTargetAllowed(hostname: string, allowInternal: boolean): boolean {
  if (isCommercialEgressHost(hostname)) return true;
  return allowInternal && isInternalEgressHost(hostname);
}

/**
 * 出网被拒时**统一**的说明文案（各调用点在自己的错误类型里带上它）。
 *
 * @param purpose 这个出网面是干什么的（写进文案，运维一眼看出是哪条路被拦）。
 */
export function egressRejectionReason(
  hostname: string,
  purpose: string,
  allowInternal: boolean,
): string {
  const internalHint = allowInternal
    ? '，也不是内网地址或集群内的服务名'
    : '，也不在出网白名单里';
  return (
    `出网守卫拒绝（${purpose}）：${hostname} —— ` +
    `它既不在 EGRESS_ALLOWED_HOSTS 里${internalHint}。` +
    '自建服务请用内网地址或集群内的服务名；' +
    '外部服务请把它的主机名加进 EGRESS_ALLOWED_HOSTS。'
  );
}
