/**
 * 平台配置 —— 全部来自环境变量，便于 K8s Secret / 环境变量托管（见 8.5 凭证安全）。
 * 商业模型 API Key 只在 gateway 进程内可见。
 */
import type { ExternalIdpEntry } from './types.js';


function env(key: string): string | undefined;
function env(key: string, fallback: string): string;
function env(key: string, fallback?: string): string | undefined {
  const v = process.env[key];
  return v === undefined || v === '' ? fallback : v;
}

function num(key: string, fallback: number): number {
  const v = process.env[key];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function bool(key: string, fallback: boolean): boolean {
  const v = process.env[key];
  if (v === undefined || v === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

/**
 * 正整数配置：0、负数和非数字回落到缺省值，正小数向下取整。
 *
 * 并发限额必须归一化为正整数：0 或负数会让所有运行都拿不到租约，
 * 非数字会被 `Number()` 变成 NaN —— 必须在配置层就拦住，
 * 不能把非法值原样暴露出去再指望下游兜底。
 */
function positiveInt(key: string, fallback: number): number {
  const v = process.env[key];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(1, Math.floor(n));
}

function list(key: string, fallback: string[]): string[] {
  const v = process.env[key];
  if (!v) return fallback;
  return v.split(',').map((s) => s.trim()).filter(Boolean);
}

/**
 * 解析外部 IdP 登录快捷入口（`AUTH_EXTERNAL_IDPS`）。
 * 格式：`alias=显示名,alias2=显示名2`；无 `=` 时显示名回落为 alias。
 * alias 必须匹配 Keycloak 安全字符集（1–64 位字母/数字/下划线/连字符），
 * 非法或重复项直接忽略；默认空数组（登录页只显示 Keycloak 统一登录）。
 */
export function parseExternalIdps(raw: string | undefined): ExternalIdpEntry[] {
  if (!raw) return [];
  const entries: ExternalIdpEntry[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const item = part.trim();
    if (!item) continue;
    const eq = item.indexOf('=');
    const alias = (eq >= 0 ? item.slice(0, eq) : item).trim();
    const rawLabel = (eq >= 0 ? item.slice(eq + 1) : item).trim();
    const label = rawLabel || alias;
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(alias)) continue;
    if (!label || label.length > 40) continue;
    if (seen.has(alias)) continue;
    seen.add(alias);
    entries.push({ alias, label });
  }
  return entries;
}

export const config = {
  /** 平台级标识，用于平台级预算与 Trace */
  platformId: env('EAP_PLATFORM_ID', 'eap-main'),

  gateway: {
    port: num('GATEWAY_PORT', 8080),
    /**
     * 监听地址 —— 默认只绑回环，避免管理面直接暴露在局域网/公网。
     * 容器化部署时 compose 显式设为 0.0.0.0，供同网络容器按服务名互访。
     */
    host: env('GATEWAY_HOST', '127.0.0.1'),
    /** 网关服务根地址（不带 /v1） */
    apiRoot: env('GATEWAY_API_ROOT', 'http://127.0.0.1:8080'),
    /**
     * agent-core 的根地址 —— 审批决定后要**通知**它去唤醒 Temporal 工作流。
     *
     * 为什么要通知：worker 是靠轮询发现「审批已决」的，间隔最长 30 秒。
     * 决定即刻通知 → 运行立刻续跑，审批人不用等。
     */
    agentApiRoot: env('AGENT_API_ROOT', 'http://127.0.0.1:8090'),
    /** 对外暴露的 OpenAI 兼容端口，AgentScope 的 ChatModel 指向这里（见 4.1） */
    openaiBaseUrl: env('GATEWAY_OPENAI_BASE_URL', 'http://127.0.0.1:8080/v1'),
    /** 出网代理 —— 唯一出口（见 8.3 出网安全） */
    egressProxyUrl: env('EGRESS_PROXY_URL', ''),
    /** SNI 白名单：仅允许商业 API 域名出网 */
    egressAllowedHosts: list('EGRESS_ALLOWED_HOSTS', [
      'agent.minimaxi.com',
      // MiniMax 公有云（开放平台）—— 与 Mavis 端点并列的另一套服务
      'api.minimax.cn',
      'api.openai.com',
      'dashscope.aliyuncs.com',
      'api.deepseek.com',
      'open.bigmodel.cn',
    ]),
    /** 日志中强制脱敏 Authorization Header（见 4.4 第 4 条） */
    redactAuthorization: bool('GATEWAY_REDACT_AUTHORIZATION', true),
    /**
     * 凭证主密钥 —— 加密控制台写入的 provider 凭证（见 8.5 凭证安全）。
     * 不入库、不进版本库；为空时禁止通过控制台写入凭证（fail closed）。
     */
    credentialMasterKey: env('EAP_CREDENTIAL_MASTER_KEY', ''),
    /**
     * 凭证主密钥**文件路径**（Batch 2 / C3）。
     *
     * 为什么要有文件形态：环境变量会出现在 `/proc/<pid>/environ`、
     * 容器编排的明文配置与进程列表里；密钥文件可以限制权限（0600）。
     *
     * **与 `EAP_CREDENTIAL_MASTER_KEY` 同时配置会报「来源歧义」** ——
     * 两处都配却不知道用哪把，比只配一处更危险。
     */
    credentialMasterKeyFile: env('EAP_CREDENTIAL_MASTER_KEY_FILE', ''),
    /**
     * **Kubernetes Secret** 引用（形如 `<namespace>/<secretName>/<key>`）——
     * 主密钥的**第三种来源**（前两种：环境变量 / 文件）。
     *
     * ## 为什么需要它
     *
     * 文件来源读的是**运维自己放的文件**（挂进 Pod 的文件系统，
     * 同容器里的任何东西都读得到）；这里读的是**K8s 管理的 Secret** ——
     * 密钥**不进** Pod 的文件系统，只在内存里经过一次 API 调用。
     *
     * ## 三个来源**互斥**
     *
     * 配了**一处以上** ⇒ **来源歧义 → 拒绝**（不知道该用哪一把，比只配一处更危险）。
     */
    credentialMasterKeySecret: env('EAP_CREDENTIAL_MASTER_KEY_SECRET', ''),
    /**
     * **历史**主密钥文件路径列表（逗号分隔）—— 轮换期的双读用。
     *
     * 换密钥的顺序是：① 把旧密钥路径加进来 → ② 重启（新写入用新密钥，
     * 旧密文照读）→ ③ 跑重加密命令把存量迁到 v2 → ④ 观察一个备份恢复窗口
     * → ⑤ 才把旧密钥移除。
     *
     * 移除时机由**备份恢复窗口**决定，不是「迁完就删」。
     */
    credentialPreviousKeyFiles: list('EAP_CREDENTIAL_PREVIOUS_KEY_FILES', []),
  },

  auth: {
    /** Keycloak realm（见 3.1 身份组件） */
    realm: env('KEYCLOAK_REALM', 'enterprise'),
    /** Keycloak base URL */
    baseUrl: env('KEYCLOAK_BASE_URL', 'http://127.0.0.1:8081'),
    /**
     * 浏览器可达的 Keycloak 地址 —— 控制台 OIDC 授权跳转用。
     * 留空则回落到 baseUrl。生产环境里 Keycloak 往往有独立域名，
     * 与网关容器内地址不同，必须单独配置，否则浏览器拿到的授权地址不可达。
     *
     * 支持 `{host}` 占位符：运行时按**请求的 Host 头**替换主机名（不含端口）。
     * 例如 `http://{host}:8082` —— 同一份配置既能服务本机访问（Host=127.0.0.1），
     * 也能服务公网访问（Host=公网 IP），不必为两种入口各配一套。
     */
    publicBaseUrl: env('KEYCLOAK_PUBLIC_URL', ''),
    /** 控制台 OIDC 客户端 ID（公开客户端 + PKCE，无密钥） */
    webClientId: env('KEYCLOAK_WEB_CLIENT_ID', 'eap-webui'),
    /** 控制台 OIDC 请求的 scope —— 必须含 openid */
    webScope: env('KEYCLOAK_WEB_SCOPE', 'openid profile email'),
    /** JWKS 端点 */
    jwksUri: env('KEYCLOAK_JWKS_URI', ''),
    /**
     * 允许的 issuer 列表（逗号分隔）。
     *
     * Keycloak 默认按**请求的 Host 头**生成 issuer，所以同一个 realm 在不同入口
     * （本机 127.0.0.1 / 公网 IP / 容器网络名）签出的 `iss` 各不相同。
     * 这些入口都要能验签通过，就必须把它们的 issuer 全部列入白名单 ——
     * 漏一个，外网登录拿到的令牌就会被判为「issuer 不匹配」而 401。
     *
     * 留空表示不校验 issuer（仅建议开发环境）。
     */
    issuer: list('KEYCLOAK_ISSUER', []),
    audience: env('KEYCLOAK_AUDIENCE', ''),
    /**
     * 开发模式：允许使用本地 HS256 签发的 dev token。
     * 生产必须为 false —— 真实凭证只允许来自 Keycloak。
     * 默认 false：漏配变量时不能静默打开开发登录入口（本地开发显式设 true）。
     */
    devMode: bool('AUTH_DEV_MODE', false),
    devSecret: env('AUTH_DEV_SECRET', 'dev-only-insecure-secret-change-me'),
    /**
     * 外部 IdP 登录快捷入口（经 Keycloak Identity Broker）：格式 `alias=显示名,...`。
     * 仅控制登录页是否渲染快捷按钮并给 Keycloak 授权端点附 `kc_idp_hint`；
     * 真正的 IdP 信任配置在 Keycloak realm（未配置时点击会被 Keycloak 拒绝），默认空。
     */
    externalIdps: parseExternalIdps(env('AUTH_EXTERNAL_IDPS', '')),
    /**
     * 服务账号客户端凭据 —— 组件间内部调用（agent-core / MCP Hub 回调网关）用。
     * 生产模式（AUTH_DEV_MODE=false）下必须配置，否则内部回调会被网关 401。
     */
    serviceClientId: env('KEYCLOAK_SERVICE_CLIENT_ID', ''),
    serviceClientSecret: env('KEYCLOAK_SERVICE_CLIENT_SECRET', ''),
    /** 网关用户管理面专用客户端；演示值与 realm-eap.json 一致，生产必须通过 Secret 替换。 */
    userAdminClientId: env('KEYCLOAK_USER_ADMIN_CLIENT_ID', 'eap-gateway'),
    userAdminClientSecret: env('KEYCLOAK_USER_ADMIN_CLIENT_SECRET', 'eap-gateway-local-secret-2026'),
    /**
     * 服务间静态凭证（逗号分隔）—— 给无法走 OIDC 流程的组件用。
     * 格式：`<token>[:<role>[:<tenantId>[:<deptId>[:<sensitivity>]]]]`
     * 例：`eap-dbgpt-local-key:employee:t-default:dept-general:internal`
     *
     * 注意：服务身份**不旁路任何治理** —— 策略、预算、护栏、审计照常生效；
     * 只把角色限制在平台内置角色内，且默认 employee。
     * 默认留空（不启用）。
     */
    serviceTokens: list('AUTH_SERVICE_TOKENS', []),
    /** 单租户 + 部门隔离模式（见 7.3 首期简化建议） */
    singleTenantMode: bool('AUTH_SINGLE_TENANT_MODE', true),
    defaultTenantId: env('AUTH_DEFAULT_TENANT_ID', 't-default'),
    /**
     * **服务端撤权判定**（Batch 2 / C5）。
     *
     * 关掉后：令牌只验签，**不看用户当前状态** ——
     * 被停用 / 改密 / 降权的用户，手里的令牌在有效期内照样能用
     * （这正是 `docs/security.md` 记的那个缺口）。
     *
     * 默认开启是安全的：开启后**从未被撤权过的用户不受影响**
     *（权威源里没有该用户的记录 → 直接放行）。
     */
    epochEnabled: bool('AUTH_EPOCH_ENABLED', true),
    /**
     * 撤权状态的本地缓存 TTL（秒）—— **这个值就是撤权的传播窗口**。
     *
     * 平台自己改权限时，本副本会立刻失效本地缓存（旧令牌马上被拒）；
     * 但**其它副本**只能等这么久 —— 跨副本传播的真实上限就是这个值。
     * 不要写「立即全平台生效」这种证明不了的承诺。
     */
    epochCacheTtlSeconds: num('AUTH_EPOCH_CACHE_TTL', 30),
    /**
     * **撤权对账周期**（秒）—— 覆盖「直接在 Keycloak 改了用户」这条路径。
     *
     * 平台自己有管理面，改权限会立刻撤权；但有人在 Keycloak 后台直接改，
     * 平台收不到事件，只能靠轮询比对基线指纹。
     * **这个值就是那条路径的传播窗口**，必须写进文档。
     *
     * 设为 0 表示不启用对账（那条路径就没人管了 —— 别这么配）。
     */
    epochReconcileIntervalSeconds: num('AUTH_EPOCH_RECONCILE_INTERVAL', 60),
  },

  llm: {
    /**
     * Provider 凭证。仅 gateway 进程可见，业务组件一律不可见（见 4.4 Key 治理第 2 条）。
     * 格式：MINIMAX_API_KEY / OPENAI_API_KEY / ...
     */
    apiKeys: {
      minimax: env('MINIMAX_API_KEY', ''),
      /**
       * MiniMax **公有云**（开放平台 api.minimax.cn）的密钥 ——
       * 与上面 Mavis 端点（agent.minimaxi.com）是两套服务、两把 key，不可混用。
       */
      'minimax-public': env('MINIMAX_PUBLIC_API_KEY', ''),
      openai: env('OPENAI_API_KEY', ''),
      qwen: env('QWEN_API_KEY', ''),
      deepseek: env('DEEPSEEK_API_KEY', ''),
      zhipu: env('ZHIPU_API_KEY', ''),
    },
    baseUrls: {
      minimax: env('MINIMAX_BASE_URL', 'https://agent.minimaxi.com/mavis/api/v1/llm/v1'),
      'minimax-public': env('MINIMAX_PUBLIC_BASE_URL', 'https://api.minimax.cn/v1'),
      openai: env('OPENAI_BASE_URL', 'https://api.openai.com/v1'),
      qwen: env('QWEN_BASE_URL', 'https://dashscope.aliyuncs.com/compatible-mode/v1'),
      deepseek: env('DEEPSEEK_BASE_URL', 'https://api.deepseek.com/v1'),
      zhipu: env('ZHIPU_BASE_URL', 'https://open.bigmodel.cn/api/paas/v4'),
    },
    /** Provider 协议：anthropic = Anthropic Messages，openai = OpenAI Chat Completions */
    protocols: {
      minimax: env('MINIMAX_PROTOCOL', 'anthropic') as 'anthropic' | 'openai',
      'minimax-public': env('MINIMAX_PUBLIC_PROTOCOL', 'openai') as 'anthropic' | 'openai',
      openai: 'openai' as const,
      qwen: 'openai' as const,
      deepseek: 'openai' as const,
      zhipu: 'openai' as const,
      tei: 'tei' as const,
    },
    /** TEI（本地嵌入服务）地址 —— 见 4.2 本地 Embedding */
    teiBaseUrl: env('TEI_BASE_URL', 'http://127.0.0.1:6380'),
    /** TEI 实际加载的模型标识（用于虚拟模型与审计展示） */
    teiModel: env('TEI_MODEL', 'intfloat/multilingual-e5-small'),
    /** Infinity 检索引擎 HTTP 地址 */
    infinityBaseUrl: env('INFINITY_BASE_URL', 'http://127.0.0.1:23821'),
    /** 单次请求超时 */
    timeoutMs: num('LLM_TIMEOUT_MS', 120_000),
    /** 重试次数（同一 target 内部重试，不同 target 之间走 Failover） */
    maxRetries: num('LLM_MAX_RETRIES', 1),
    /** 全局 QPS 限流 */
    defaultQpsLimit: num('LLM_DEFAULT_QPS', 20),
    /**
     * 凭证文件（OAuth 形态）。文件内含 records → accessToken，
     * 运行时动态读取，避免令牌过期后需人工更换。
     */
    credentialFile: env('LLM_CREDENTIAL_FILE', ''),
    /**
     * 允许使用该凭证文件的 Provider 白名单。
     * 必须显式限定 —— 否则 OAuth 令牌可能被发往第三方模型域名。
     */
    credentialProviders: list('LLM_CREDENTIAL_PROVIDERS', ['minimax']),
    /** 鉴权方式：auto（按令牌前缀自动判断）/ bearer / x-api-key */
    authMode: env('LLM_AUTH_MODE', 'auto') as 'auto' | 'bearer' | 'x-api-key',
    authModes: {
      minimax: env('MINIMAX_AUTH_MODE', env('LLM_AUTH_MODE', 'auto')) as 'auto' | 'bearer' | 'x-api-key',
      openai: env('OPENAI_AUTH_MODE', env('LLM_AUTH_MODE', 'bearer')) as 'auto' | 'bearer' | 'x-api-key',
      qwen: env('QWEN_AUTH_MODE', env('LLM_AUTH_MODE', 'bearer')) as 'auto' | 'bearer' | 'x-api-key',
      deepseek: env('DEEPSEEK_AUTH_MODE', env('LLM_AUTH_MODE', 'bearer')) as 'auto' | 'bearer' | 'x-api-key',
      zhipu: env('ZHIPU_AUTH_MODE', env('LLM_AUTH_MODE', 'bearer')) as 'auto' | 'bearer' | 'x-api-key',
    },
  },

  budget: {
    /** 平台级月度预算（USD） */
    platformMonthlyUsd: num('BUDGET_PLATFORM_MONTHLY_USD', 500),
    platformMonthlyTokens: num('BUDGET_PLATFORM_MONTHLY_TOKENS', 100_000_000),
    /** 租户超限后的动作：alert / throttle / circuit_break（见 4.3） */
    tenantOverrunAction: env('BUDGET_TENANT_OVERRUN_ACTION', 'circuit_break') as 'alert' | 'throttle' | 'circuit_break',
    /** 平台级超限只告警不熔断 */
    platformOverrunAction: 'alert' as const,
    /** 预算预警阈值（已用比例） */
    alertRatio: num('BUDGET_ALERT_RATIO', 0.8),
  },

  guardrails: {
    /** 是否启用内置正则脱敏（见 8.2 PII 脱敏） */
    piiMaskingEnabled: bool('GUARDRAILS_PII_MASKING', true),
    /** 是否启用 Prompt 注入检测 */
    injectionDetectionEnabled: bool('GUARDRAILS_INJECTION_DETECTION', true),
    /** 涉密数据强制不出网（见 8.1 / 12 风险 1） */
    blockConfidentialEgress: bool('GUARDRAILS_BLOCK_CONFIDENTIAL_EGRESS', true),
    /** 自定义脱敏规则文件（JSON），由平台组维护（见 8.2 运营要求） */
    customRulesFile: env('GUARDRAILS_CUSTOM_RULES_FILE', ''),
  },

  evidence: {
    /**
     * **知识检索证据链**开关（Batch 2 / C1）。
     *
     * 开启后：检索成功时服务端签发 `evidence:<id>` 记录，
     * 模型只能引用这些 ID；输出层按 ID 回服务端重新校验，
     * 通过才把真实片段附到答案上（首版只提示、不硬阻断）。
     *
     * ## 默认**开**（2026-12-10 用户拍板）
     *
     * 路线图要求「先建立样本，测误报 / 漏报后再决定默认开关」——
     * 这个**前提已满足**：评测集（`tests/evidence-eval.test.ts`，17 条样本 / 9 类别）
     * 跑出**误报 0 · 漏报 0 · 拒绝原因不符 0**。
     * ⇒ 由用户拍板**默认开启**（仍可用 `EVIDENCE_ENABLED=false` 显式关掉）。
     *
     * ⚠ 「默认开」**不**等于「答案被拦」—— 首版只**提示**：引用无效时
     * **不附加任何内容**（引用不能成为「有效引用」），但**不拦截答案本身**。
     */
    enabled: bool('EVIDENCE_ENABLED', true),
    /**
     * 证据片段的最大长度（字符）—— 证据记录**只存摘要，不存完整正文**。
     * 片段过长会让「凭据保存必要元数据与摘要，不复制完整敏感正文」这条要求失效。
     */
    maxSnippetChars: num('EVIDENCE_MAX_SNIPPET_CHARS', 400),
    /**
     * 证据记录的**保留期**（天）—— 过期记录会被清理。
     *
     * ## 为什么需要它
     *
     * 证据记录**只增不减**：每检索一次就多一条，长期运行会一直涨 ——
     * 而记录里存着**密级内容片段**（`snippet`），所以留存期**越长越不划算**。
     *
     * ## 默认 30 天的依据
     *
     * - **够用**：覆盖一次复盘 / 一轮问题排查的周期；
     * - **不过长**：片段是密级内容 ⇒ 数据最小化 ⇒ 不做「永久留存」。
     *
     * ⚠ **设为 0 或负数 = 关闭清理**（记录永久留存）—— 需要**明确理由**。
     * ⚠ 清理是**惰性**的（写入时顺手清）+ **显式入口**（`scripts/purge-evidence.ts`），
     * 因为「平台不再产生证据」时，写入路径不会触发清理。
     */
    retentionDays: num('EVIDENCE_RETENTION_DAYS', 30),
    /**
     * 惰性清理的**节流间隔**（分钟）—— 两次自动清理之间至少隔这么久。
     *
     * ## 为什么需要节流
     *
     * 清理是「删掉过期行」⇒ 没有 `created_at` 索引时会**全表扫描**
     * —— 而**不能给这张表加索引**：B6 的 V1 baseline 是**冻结快照**，
     * 改表结构会让 checksum 变 ⇒ **所有已迁移的库都报「checksum 不一致」**。
     * ⇒ 宁可扫描，也不能动冻结的 schema。
     */
    purgeIntervalMinutes: num('EVIDENCE_PURGE_INTERVAL_MINUTES', 60),
  },

  policy: {
    /** Cedar/CEL 策略文件路径（可选，仅本机镜像） */
    policyFile: env('POLICY_FILE', ''),
    /** 跨副本策略同步轮询间隔（毫秒） */
    syncIntervalMs: positiveInt('POLICY_SYNC_INTERVAL_MS', 5000),
    /** 策略求值模式：enforce（默认拒绝）/ permissive */
    defaultDecision: env('POLICY_DEFAULT_DECISION', 'enforce') as 'enforce' | 'permissive',
  },

  mcp: {
    /** MCP Server 注册表，格式 serverId=url[,url2] */
    servers: list('MCP_SERVERS', [
      'knowledge=http://127.0.0.1:8091/mcp',
      'chatbi=http://127.0.0.1:8092/mcp',
      'business=http://127.0.0.1:8093/mcp',
    ]),
    /** MCP 调用超时 */
    timeoutMs: num('MCP_TIMEOUT_MS', 60_000),

    // —— 外部 MCP（Batch 2 / C4）——
    //
    // **默认关**：这一段全部为空时，平台行为与 C4 之前**完全一致**（零影响）。
    // 只有显式配置了外部 MCP 才会启用「可验证身份 + 出网治理」那套契约。

    /**
     * 外部 MCP Server 注册表，格式 `serverId=url[,url2]`。
     *
     * 与 `servers`（内部 MCP）的区别：
     * - 内部 MCP 走明文 `__ctx`（同信任域）；
     * - **外部 MCP 收不到明文 `__ctx`**，只收**签名断言**（见 `mcp-assertion.ts`）。
     */
    externalServers: list('MCP_EXTERNAL_SERVERS', []),
    /**
     * 外部 MCP 的断言密钥**文件路径**（Batch 2 / C4）。
     *
     * 文件内容是 JSON：`{ "<serverId>": "<共享密钥>", ... }`，权限必须是 **0600**。
     *
     * **只接受文件，不接受环境变量明文** —— 与凭证主密钥同一口径：
     * 环境变量会出现在 `/proc/<pid>/environ`、编排明文配置与 CI 日志里。
     * 每个外部 MCP 一把**独立**密钥（`audience` 与密钥一一对应）。
     */
    externalAssertionKeysFile: env('MCP_EXTERNAL_ASSERTION_KEYS_FILE', ''),
    /**
     * 外部 MCP 允许的**主机**白名单。
     *
     * 空列表 = **拒绝一切外部 MCP**（fail closed）——
     * 配了 `MCP_EXTERNAL_SERVERS` 却没配白名单，等于把工具调用发往任意主机。
     * 匹配口径与出网白名单一致（精确匹配或点分隔后缀）。
     */
    externalAllowedHosts: list('MCP_EXTERNAL_ALLOWED_HOSTS', []),
    /** 断言时效（秒）—— **短时效**，默认 60 秒。 */
    assertionTtlSeconds: num('MCP_ASSERTION_TTL_SECONDS', 60),

    // —— 内部 MCP 的身份断言（Batch 2 / C4 遗留 · 门控契约 §3 第 10 条）——

    /**
     * 内部 MCP（网关自带的 knowledge / chatbi / business）的**共享断言密钥**。
     *
     * ## 为什么内部 MCP 也要签名
     *
     * 内部 MCP Server 监听 `0.0.0.0`（容器内必须如此，同网络容器按服务名互访）→
     * **同网络其它容器**都能连上它 → 而它以前**直接信任明文 `__ctx`** →
     * 伪造方**只要不写 `missing_attributes`** 就能冒充「已确认身份」，
     * 把部门、密级、写入限制一起绕开。
     *
     * 配了它之后：内部 MCP 也**要求**签名断言（**收不到就 401**），
     * 并用断言里的身份**覆盖**请求体里的明文 `__ctx`。
     *
     * ## 为什么用**文件**而不是环境变量
     *
     * 与外部 MCP 的密钥文件、凭证主密钥**同一口径**：环境变量会出现在
     * `/proc/<pid>/environ`、编排明文配置与 CI 日志里。
     * 文件内容是 JSON：`{ "<audience>": "<共享密钥>" }`，权限必须 **0600**。
     *
     * ⚠ **不配 = 保持现状**（明文 `__ctx`）—— 与外部 MCP 的「默认关」一致，
     * 但**生产环境会拒绝启动**（见 `assertInternalMcpAssertionConfigured`）。
     */
    internalAssertionKeysFile: env('MCP_INTERNAL_ASSERTION_KEYS_FILE', ''),
  },

  store: {
    /**
     * 存储后端档位：`metadata` | `postgres`。
     *
     * **名字容易误解**：`metadata` 指「元数据存储」这个职责档位，落地实现是 **SQLite**
     * （开发 / 单机 POC）；`postgres` 才落地 PostgreSQL（生产）。
     * 实际引擎看 `MetadataStore.kind`（`sqlite` / `postgres`），不是这个字段。
     *
     * 选了 `postgres` 就必须给 `POSTGRES_URL`：缺连接串时平台**启动直接失败**，
     * 不静默回落 SQLite（多副本会各写各的本地库）。见 `store/factory.ts`。
     */
    kind: env('STORE_KIND', 'metadata') as 'metadata' | 'postgres',
    sqlitePath: env('STORE_SQLITE_PATH', './data/platform.db'),
    postgresUrl: env('POSTGRES_URL', ''),
    pgConnectTimeoutMs: positiveInt('PG_CONNECT_TIMEOUT_MS', 5_000),
    pgStatementTimeoutMs: positiveInt('PG_STATEMENT_TIMEOUT_MS', 120_000),
    pgInitQueryTimeoutMs: positiveInt('PG_INIT_QUERY_TIMEOUT_MS', 130_000),
    pgInitTimeoutMs: positiveInt('PG_INIT_TIMEOUT_MS', 180_000),
    /**
     * 迁移器取**会话级 advisory lock** 的等待上限（毫秒）。
     *
     * 设计稿 §5 要求「等待（有超时）」—— 没有上限的话，
     * 一个副本卡住会让其余副本**无限期挂起**（启动不返回）→ 滚动发布卡死。
     * 超时后显式失败（`lock_timeout`），不无限等。
     */
    pgLockTimeoutMs: positiveInt('PG_LOCK_TIMEOUT_MS', 30_000),
    /**
     * SQLite 侧写锁的等待上限（毫秒）—— `busy_timeout`。
     *
     * 第二个副本要等第一个副本把事务提交掉；等不到就**显式失败**
     * （`lock_timeout`），而不是无限等或直接崩。
     */
    sqliteBusyTimeoutMs: positiveInt('SQLITE_BUSY_TIMEOUT_MS', 5_000),
  },

  cache: {
    /** memory | redis */
    kind: env('CACHE_KIND', 'memory') as 'memory' | 'redis',
    redisUrl: env('REDIS_URL', 'redis://127.0.0.1:6379'),
    redisConnectTimeoutMs: positiveInt('REDIS_CONNECT_TIMEOUT_MS', 5_000),
    redisInitTimeoutMs: positiveInt('REDIS_INIT_TIMEOUT_MS', 25_000),
    redisMaxConnectRetries: positiveInt('REDIS_MAX_CONNECT_RETRIES', 3),
    /** 工具目录缓存 TTL（秒） */
    toolCatalogTtlSeconds: num('CACHE_TOOL_CATALOG_TTL', 30),
    /** 会话热数据 TTL（秒） */
    sessionTtlSeconds: num('CACHE_SESSION_TTL', 300),
  },

  objectStore: {
    /** fs | minio */
    kind: env('OBJECT_STORE_KIND', 'fs') as 'fs' | 'minio',
    fsRoot: env('OBJECT_STORE_FS_ROOT', './data/objects'),
    minioEndPoint: env('MINIO_ENDPOINT', '127.0.0.1'),
    minioPort: num('MINIO_PORT', 9000),
    minioAccessKey: env('MINIO_ACCESS_KEY', ''),
    minioSecretKey: env('MINIO_SECRET_KEY', ''),
    minioBucket: env('MINIO_BUCKET', 'eap-audit'),
    /**
     * 孤儿对象自动 GC 模式：
     *   - `off`（默认）：不扫描；
     *   - `observe`：周期扫描并记录日志（数量 + 前 10 个 key 样例），**绝不删除**；
     *   - `apply`：按 `orphanGcAllowPrefixes` 白名单 + `orphanGcMinAgeMs` 最小年龄（需对象存储提供
     *     lastModified，缺失则 fail-closed 跳过）自动删除，单轮上限 `orphanGcMaxDeletePerRun`，
     *     删除前重新计算引用并忽略 `audit/` 托管前缀。
     * 兼容旧开关：未设置 `STORAGE_ORPHAN_GC_MODE` 时，`STORAGE_ORPHAN_GC_OBSERVE=true` 等价 observe。
     */
    orphanGcMode: (() => {
      const raw = env('STORAGE_ORPHAN_GC_MODE', '').trim().toLowerCase();
      if (raw === 'apply' || raw === 'observe' || raw === 'off') return raw as 'off' | 'observe' | 'apply';
      return bool('STORAGE_ORPHAN_GC_OBSERVE', false) ? ('observe' as const) : ('off' as const);
    })(),
    /** @deprecated 兼容旧字段：等价于 orphanGcMode !== 'off' */
    orphanGcObserve: (() => {
      const raw = env('STORAGE_ORPHAN_GC_MODE', '').trim().toLowerCase();
      if (raw === 'apply' || raw === 'observe') return true;
      if (raw === 'off') return false;
      return bool('STORAGE_ORPHAN_GC_OBSERVE', false);
    })(),
    orphanGcIntervalMs: Math.max(60_000, num('STORAGE_ORPHAN_GC_INTERVAL_MS', 6 * 60 * 60 * 1000)),
    /** apply 模式只清理这些前缀的孤儿（避免误删审计归档等其它托管对象）。 */
    orphanGcAllowPrefixes: env('STORAGE_ORPHAN_GC_ALLOW_PREFIXES', 'library/,knowledge/')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean),
    /** apply 模式的最小对象年龄（毫秒）；对象缺少 lastModified 时一律跳过。 */
    orphanGcMinAgeMs: Math.max(0, num('STORAGE_ORPHAN_GC_MIN_AGE_MS', 24 * 60 * 60 * 1000)),
    /** apply 模式单轮最多删除的对象数（1–200）。 */
    orphanGcMaxDeletePerRun: Math.min(200, Math.max(1, Math.floor(num('STORAGE_ORPHAN_GC_MAX_DELETE_PER_RUN', 50)))),
    /** apply 模式分租户策略：租户白名单（空 = 不限）；非空时只清理 key 中租户命中的孤儿。 */
    orphanGcTenantAllowlist: env('STORAGE_ORPHAN_GC_TENANT_ALLOWLIST', '')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean),
    /** apply 模式每个租户单轮最多删除数（1–200）。 */
    orphanGcMaxDeletePerTenant: Math.min(200, Math.max(1, Math.floor(num('STORAGE_ORPHAN_GC_MAX_DELETE_PER_TENANT', 20)))),
    /** 孤儿数量达到该阈值时发出告警日志（并在状态中标记 alert）。 */
    orphanGcAlertThreshold: Math.max(1, Math.floor(num('STORAGE_ORPHAN_GC_ALERT_THRESHOLD', 10))),
    /** 版本化（见 3.1 存储组件说明） */
    versioning: bool('OBJECT_STORE_VERSIONING', true),
  },

  observability: {
    /** OTLP 导出目标（Langfuse，见 3.1 观测组件）。需含 /api/public/otel 前缀 */
    otlpEndpoint: env('OTEL_EXPORTER_OTLP_ENDPOINT', ''),
    serviceName: env('OTEL_SERVICE_NAME', 'agentgateway'),
    /** Langfuse 凭证 —— OTLP 用 Basic 鉴权 */
    langfusePublicKey: env('LANGFUSE_PUBLIC_KEY', ''),
    langfuseSecretKey: env('LANGFUSE_SECRET_KEY', ''),
    /** 即时入库版本头（4 = v4 数据模型实时可见） */
    langfuseIngestionVersion: env('LANGFUSE_INGESTION_VERSION', '4'),
    /** 平台环境标识（Langfuse environment） */
    environment: env('EAP_ENVIRONMENT', 'local'),
    /** OTLP 导出超时，避免观测服务阻塞主请求 */
    exportTimeoutMs: num('OTEL_EXPORT_TIMEOUT_MS', 3_000),
    /** 本地 trace 落库（Langfuse 不可用时的降级） */
    localTraceDir: env('LOCAL_TRACE_DIR', './data/traces'),
  },

  knowledge: {
    /** 知识库 PDF 上传开关（可灰度关闭入口与接口） */
    pdfEnabled: bool('KNOWLEDGE_PDF_ENABLED', true),
    /** 知识库 Office（.docx/.xlsx/.pptx）上传解析开关（可灰度关闭入口与接口） */
    officeEnabled: bool('KNOWLEDGE_OFFICE_ENABLED', true),
    /** 上传大小上限（默认 20MB） */
    maxPdfBytes: positiveInt('KNOWLEDGE_MAX_PDF_BYTES', 20 * 1024 * 1024),
    /** 页数上限 */
    maxPdfPages: positiveInt('KNOWLEDGE_MAX_PDF_PAGES', 200),
    /** 抽取字符上限 */
    maxPdfChars: positiveInt('KNOWLEDGE_MAX_PDF_CHARS', 2_000_000),
    /** 子块数量上限 */
    maxChunks: positiveInt('KNOWLEDGE_MAX_CHUNKS', 5000),
    /** 同时解析的知识库上传数量上限（PDF / Office 共用解析闸门） */
    parseConcurrency: positiveInt('KNOWLEDGE_PARSE_CONCURRENCY', 2),
    /** 解析排队队列长度上限（超过返回 503 parse_busy） */
    parseQueueLimit: positiveInt('KNOWLEDGE_PARSE_QUEUE_LIMIT', 8),
    /** 解析排队超时（毫秒） */
    parseQueueTimeoutMs: positiveInt('KNOWLEDGE_PARSE_QUEUE_TIMEOUT_MS', 15_000),
    /** 可选 Redis URL：配置后解析闸门跨副本共享并发名额（不可用时降级进程内） */
    parseRedisUrl: env('KNOWLEDGE_PARSE_REDIS_URL', ''),
    /** 可选 Redis URL：配置后上传/写限流跨副本共享滑动窗口（不可用时降级进程内） */
    rateLimitRedisUrl: env('KNOWLEDGE_RATE_LIMIT_REDIS_URL', ''),
    /** Office 解析放到 worker_threads 执行（避免大文档阻塞事件循环） */
    officeWorkerEnabled: bool('KNOWLEDGE_OFFICE_WORKER', true),
    /** Office worker 解析超时（毫秒） */
    officeWorkerTimeoutMs: positiveInt('KNOWLEDGE_OFFICE_WORKER_TIMEOUT_MS', 30_000),
    /** Office worker 池大小 */
    officeWorkers: positiveInt('KNOWLEDGE_OFFICE_WORKERS', 2),
    /** 每用户每分钟知识库上传次数上限（0 = 关闭） */
    uploadRateLimitPerMinute: positiveInt('KNOWLEDGE_UPLOAD_RATE_LIMIT_PER_MINUTE', 60),
    /** child 目标大小（保守 token，1 字符 ≈ 1 token） */
    chunkTargetTokens: positiveInt('KNOWLEDGE_CHUNK_TARGET_TOKENS', 400),
    /** parent 目标大小 */
    parentTargetTokens: positiveInt('KNOWLEDGE_PARENT_TARGET_TOKENS', 1500),
    /** 审批前暂存（staging）TTL（小时） */
    stagingTtlHours: positiveInt('KNOWLEDGE_STAGING_TTL_HOURS', 24),
    /** 解析器：local（文本层基线）| docling | mineru（P1 外部 VLM 解析器，需配置 URL） */
    parser: env('KNOWLEDGE_PDF_PARSER', 'local'),
    /** 外部解析器地址（P1）：Docling Serve / MinerU 服务的网关地址（POST <url>/parse） */
    doclingUrl: env('KNOWLEDGE_PDF_DOCLING_URL', ''),
    mineruUrl: env('KNOWLEDGE_PDF_MINERU_URL', ''),
    /** 外部解析器超时（毫秒） */
    parserTimeoutMs: num('KNOWLEDGE_PDF_PARSER_TIMEOUT_MS', 120_000),
    /** 页码渲染（原页预览 / 视觉检索的基础）：默认开，单篇最多渲染 N 页 */
    pageImagesEnabled: bool('KNOWLEDGE_PAGE_IMAGES_ENABLED', true),
    pageImageMaxPages: positiveInt('KNOWLEDGE_PAGE_IMAGE_MAX_PAGES', 30),
    pageImageScale: num('KNOWLEDGE_PAGE_IMAGE_SCALE', 1.2),
    /** 视觉检索（P2/P3）：只有显式开启且配置了多模态 embedding 服务才生效 */
    visualEnabled: bool('KNOWLEDGE_VISUAL_ENABLED', false),
    visualUrl: env('KNOWLEDGE_VISUAL_URL', ''),
    visualTimeoutMs: num('KNOWLEDGE_VISUAL_TIMEOUT_MS', 20_000),
    /** 是否对全部文档页建视觉索引（默认只对解析质量低 / 外部解析器产物建索引） */
    visualAllPages: bool('KNOWLEDGE_VISUAL_ALL_PAGES', false),
    /** Reranker（P1，TEI /rerank 端点） */
    rerankEnabled: bool('KNOWLEDGE_RERANK_ENABLED', false),
    rerankUrl: env('KNOWLEDGE_RERANK_URL', ''),
    rerankTimeoutMs: num('KNOWLEDGE_RERANK_TIMEOUT_MS', 10_000),
    /** Contextual Retrieval（P1，默认关）：用 OpenAI 兼容接口给每个子块生成背景说明 */
    contextualChunks: bool('KNOWLEDGE_CONTEXTUAL_CHUNKS', false),
    contextualUrl: env('KNOWLEDGE_CONTEXTUAL_LLM_URL', ''),
    contextualModel: env('KNOWLEDGE_CONTEXTUAL_LLM_MODEL', ''),
    contextualApiKey: env('KNOWLEDGE_CONTEXTUAL_LLM_API_KEY', ''),
    contextualTimeoutMs: num('KNOWLEDGE_CONTEXTUAL_TIMEOUT_MS', 15_000),
    contextualMaxChunks: positiveInt('KNOWLEDGE_CONTEXTUAL_MAX_CHUNKS', 100),
  },

  rateLimit: {
    /** 通用 Redis 限流地址（缺省回退 KNOWLEDGE_RATE_LIMIT_REDIS_URL；都为空走进程内限流） */
    redisUrl: env('RATE_LIMIT_REDIS_URL', '') || env('KNOWLEDGE_RATE_LIMIT_REDIS_URL', ''),
    /** 资料空间写操作每用户每分钟上限（0 = 关闭） */
    libraryWritePerMinute: positiveInt('LIBRARY_WRITE_RATE_LIMIT_PER_MINUTE', 120),
    /** 对话/嵌入请求每用户每分钟上限（网关 OpenAI 兼容接口 + Agent Core /ag-ui；0 = 关闭） */
    chatPerMinute: positiveInt('CHAT_RATE_LIMIT_PER_MINUTE', 120),
    /** 开发态令牌签发每 IP 每分钟上限（0 = 关闭） */
    authTokenPerMinute: positiveInt('AUTH_DEV_TOKEN_RATE_LIMIT_PER_MINUTE', 60),
    /** 导出接口（审计/审批/Trace CSV）每用户每分钟上限（0 = 关闭） */
    exportPerMinute: positiveInt('EXPORT_RATE_LIMIT_PER_MINUTE', 30),
    /** 知识库检索接口每用户每分钟上限（0 = 关闭） */
    knowledgeSearchPerMinute: positiveInt('KNOWLEDGE_SEARCH_RATE_LIMIT_PER_MINUTE', 120),
  },

  library: {
    maxFileBytes: positiveInt('LIBRARY_MAX_FILE_BYTES', 16 * 1024 * 1024),
    spaceQuotaBytes: positiveInt('LIBRARY_SPACE_QUOTA_BYTES', 100 * 1024 * 1024),
    /**
     * 租户级总量上限 —— 「每空间一份」会随部门数放大，没有总量闸门的话
     * 一个部门 100MB × 50 个部门 = 5GB。
     */
    tenantQuotaBytes: positiveInt('LIBRARY_TENANT_QUOTA_BYTES', 2 * 1024 * 1024 * 1024),
    taskContextChars: positiveInt('LIBRARY_TASK_CONTEXT_CHARS', 20_000),
    /** 文件版本历史保留的总版本数（含当前版；默认 3 = 当前版 + 最近 2 个历史版）。 */
    versionRetention: Math.min(20, Math.max(1, Math.floor(num('LIBRARY_VERSION_RETENTION', 3)))),
    /**
     * 回收站保留期（天）：> 0 时，`deleted_at` 早于该天数的回收站资料会被后台维护任务分批彻底清理
     * （先删元数据，再删对象；对象删除失败留给孤儿巡检兜底）。
     * **0 = 关闭**（默认，避免升级后静默删除用户数据）。
     */
    trashRetentionDays: (() => {
      const value = Number(env('LIBRARY_TRASH_RETENTION_DAYS', '0'));
      return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
    })(),
  },

  agent: {
    /**
     * 技能目录是否注入对话系统提示（只做显示：模型看得到技能清单，取不到正文）。
     * 对齐官方 AgentScope 的 `Toolkit.getSkillsPrompt()`。
     */
    skillCatalogEnabled: bool('AGENT_SKILL_CATALOG_ENABLED', true),
    /**
     * 是否允许模型**自行读取技能正文**（官方 AgentScope 的 `builtInSkillTool`）。
     * 本期不开放（只做显示），保留开关以便后续按租户灰度。
     */
    skillAutoInvoke: bool('AGENT_SKILL_AUTO_INVOKE', false),
    port: num('AGENT_PORT', 8090),
    /** 监听地址 —— 默认只绑回环；容器化部署时由 compose 显式设为 0.0.0.0 */
    host: env('AGENT_HOST', '127.0.0.1'),
    /** ReAct 最大迭代轮数 */
    maxIterations: num('AGENT_MAX_ITERATIONS', 12),
    /** RAG 检索 Top-K，控制 Token 成本（见 11.2 上下文压缩） */
    ragTopK: num('AGENT_RAG_TOP_K', 5),
    /** 送入模型的历史消息数量与字符预算 */
    maxHistoryMessages: num('AGENT_MAX_HISTORY_MESSAGES', 32),
    maxHistoryChars: num('AGENT_MAX_HISTORY_CHARS', 32_000),
    /** 单次工具结果回灌模型的字符上限 */
    maxToolResultChars: num('AGENT_MAX_TOOL_RESULT_CHARS', 20_000),
    /** HITL 审批超时 */
    approvalTimeoutMs: num('AGENT_APPROVAL_TIMEOUT_MS', 300_000),
    /** 未显式指定模型时，Agent 与 OpenAI 兼容接口共用的虚拟模型 */
    defaultModel: env('AGENT_DEFAULT_MODEL', 'smart-model'),
  },

  workflow: {
    /** 并发限额（见 7.5 R5）：业务侧只能收紧，平台上限不可突破。 */
    concurrencyPerTenant: positiveInt('WORKFLOW_CONCURRENCY_PER_TENANT', 20),
    concurrencyPerUser: positiveInt('WORKFLOW_CONCURRENCY_PER_USER', 3),
    concurrencyPerWorkflow: positiveInt('WORKFLOW_CONCURRENCY_PER_WORKFLOW', 5),
    approvalNotifyTimeoutMs: positiveInt('WORKFLOW_APPROVAL_NOTIFY_TIMEOUT_MS', 2_000),
    /** 对账：多久扫一次「库里的投影」与「Temporal 的执行真相」 */
    reconcileIntervalMs: positiveInt('WORKFLOW_RECONCILE_INTERVAL_MS', 30_000),
    /** 对账：运行多久没更新才纳入（避免误判刚建的运行） */
    reconcileStaleMs: positiveInt('WORKFLOW_RECONCILE_STALE_MS', 60_000),
    /** 单轮 Temporal 查询上限；跨轮游标保证后续运行不会被饿死。 */
    reconcileMaxPerRound: positiveInt('WORKFLOW_RECONCILE_MAX_PER_ROUND', 200),
    /**
     * 单节点默认超时（毫秒）。
     *
     * 60 秒对绝大多数节点够用，但带思考预算的推理型模型经常超过这个时间 ——
     * 超时写死在代码里意味着换模型必须改代码发版，因此这里做成部署期旋钮。
     * 节点可用 `config.timeoutMs` 单独覆盖（上限 1 小时）。
     */
    nodeTimeoutMs: positiveInt('WORKFLOW_NODE_TIMEOUT_MS', 60_000),
    /** 结构化输出校验失败后的修复次数（0–2）：把校验错误带回模型再问几次。 */
    maxRepairs: Math.min(2, Math.max(0, positiveInt('WORKFLOW_MAX_REPAIRS', 1))),
    /**
     * Worker 的**工作流线程池**大小（0 = 按 CPU 数自动）。
     *
     * SDK 默认只有 2：一旦有工作流卡住（任务反复失败、无限重试），
     * 两个线程都被占住 ⇒ 其它工作流的 workflow task 排队 ⇒
     * 撞上服务端 10 秒的 workflow task 超时 ⇒ **新运行的启动被拖十几秒**。
     * 卡死的工作流还取消不掉（取消要靠任务执行才生效），只能 terminate。
     *
     * 默认按 CPU 给 `max(4, cpu/2)`：既压得住并发，也不至于把机器打满。
     */
    workflowThreadPoolSize: Math.max(0, positiveInt('WORKFLOW_THREAD_POOL_SIZE', 0)),
    /**
     * Webhook 投递回执的**存活时长**（毫秒，默认 24 小时）。
     *
     * 回执是「同一份投递只触发一次」的去重凭据：过期后清掉，
     * 同一份正文才能再次触发（否则状态没变化的事件再发一次会被永久丢弃）。
     * 发送方带 `x-eap-event-id` 时按事件身份去重，与正文无关。
     */
    webhookReceiptTtlMs: positiveInt('WORKFLOW_WEBHOOK_RECEIPT_TTL_MS', 86_400_000),
    /** 工作流 HTTP 节点允许访问的主机；默认空 = 全部拒绝。 */
    httpAllowedHosts: list('WORKFLOW_HTTP_ALLOWED_HOSTS', []),
  },

  temporal: {
    address: env('TEMPORAL_ADDRESS', '127.0.0.1:7233'),
    namespace: env('TEMPORAL_NAMESPACE', 'default'),
    taskQueue: env('TEMPORAL_TASK_QUEUE', 'eap-workflows'),
    apiKey: env('TEMPORAL_API_KEY', ''),
    connectTimeoutMs: positiveInt('TEMPORAL_CONNECT_TIMEOUT_MS', 10_000),
  },

  webui: {
    port: num('WEBUI_PORT', 5173),
    apiBaseUrl: env('WEBUI_API_BASE_URL', 'http://127.0.0.1:8080'),
  },

  security: {
    /** 单次请求最大体量（字节） */
    maxBodyBytes: num('SECURITY_MAX_BODY_BYTES', 8 * 1024 * 1024),
    /** 审计归档保留天数（见 8.4） */
    auditRetentionDays: num('AUDIT_RETENTION_DAYS', 90),
    /** Trace 记录保留期（天） */
    traceRetentionDays: num('TRACE_RETENTION_DAYS', 30),
    /** 用量聚合保留期（天，按月比较） */
    usageRetentionDays: num('USAGE_RETENTION_DAYS', 400),
    /** 会话消息保留期（天；按会话最后活跃时间判定） */
    sessionMessageRetentionDays: num('SESSION_MESSAGE_RETENTION_DAYS', 180),
  },
} as const;

export type PlatformConfig = typeof config;
