/**
 * 平台共享类型定义
 * 对应《企业级 AI Agent 平台建设方案》2.1 架构分层与 3.1 组件总览。
 */
import type { AuthEpochState } from './auth/epoch.js';

/** 身份上下文 —— Keycloak JWT 签发后由鉴权中间件注入（见 4.1 / 7.1） */
export interface Identity {
  tenantId: string;
  userId: string;
  role: string;
  deptId: string;
  scopes: string[];
  /** 数据密级 —— 决定出网路由（见 8.1 数据分级与路由） */
  sensitivity: SensitivityLevel;
  claims: Record<string, unknown>;
  /**
   * **未确认的身份属性**（Batch 2 / C6）。
   *
   * 外部 IdP 映射缺失、空白或非法时，平台**不替用户猜**——记录未确认字段
   * （例如 `['dept_id', 'sensitivity']`）。多租户缺 `tenant_id` 同样受限。
   *
   * 非空 = 该用户处于**受限状态**：
   * - 禁止知识写入；
   * - 禁止一切商业模型外发；
   * - 只能读「全员可见（`deptId='all'`）」且非涉密的资源。
   *
   * **为什么不用 `sensitivity` 的第四档表达**：`sensitivity` 是**数据**的密级
   * （控制台的敏感度下拉框直接用它），把「用户属性没配」塞进数据密级里会串味。
   * 用户准入状态与数据密级是**两件事**，分开表达。
   *
   * 缺省为空 = 属性齐全 = 正常用户。
   * 受限判定统一走 `identityIsRestricted()`，不要各处自己判 `length > 0`。
   */
  missingAttributes?: string[];
}

/**
 * 数据密级 —— 涉密 / 内部普通 / 公开（见 8.1）。
 *
 * 顺序即密级**从低到高**：控制台的下拉框按这个顺序展示。
 * 取值数组与类型同源，避免「类型里加了、数组里没加」这种漂移。
 */
export const SENSITIVITY_LEVELS = ['public', 'internal', 'confidential'] as const;
export type SensitivityLevel = (typeof SENSITIVITY_LEVELS)[number];

/** 归一化外部身份字段；空白字符串不代表一个有效值。 */
export function normalizeIdentityClaim(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.trim() || undefined;
}

/** 只接受平台支持的密级，不能把未知字符串强制转换成密级类型。 */
export function parseSensitivityLevel(value: unknown): SensitivityLevel | undefined {
  const normalized = normalizeIdentityClaim(value);
  return (SENSITIVITY_LEVELS as readonly string[]).includes(normalized ?? '')
    ? normalized as SensitivityLevel
    : undefined;
}

/**
 * 身份**未确认的属性**列表（Batch 2 / C6）—— **前后端共用的唯一实现**。
 *
 * ## 为什么放在 `types.ts` 而不是 `identity.ts`
 *
 * 控制台（webui）只 alias 了 `@eap/platform-core/types`
 * （见 `apps/webui/tsconfig.json` 与 `apps/webui/vite.config.ts`），
 * 所以判定逻辑放这里，前端就不必**再抄一份**。
 *
 * 抄一份的代价不是今天有 bug，而是**漂移**：后端加第 4 个受检字段时，
 * 前端那份副本不会跟着改 ⇒ 界面显示「不受限」而服务端判「受限」⇒
 * 用户点进去吃 403，且没有任何提示指向真因 —— 正是这批要治理的
 * 「前端与服务端分叉」。
 *
 * ## 入参形状
 *
 * 用**驼峰**（与后端 `Identity` 同源）。前端把自己的 snake_case 身份
 * 映射成这个形状再调 —— 映射是「字段名」差异，判定逻辑仍然单源。
 */
export function missingIdentityAttributes(identity: {
  missingAttributes?: readonly string[];
  tenantId?: string;
  deptId?: string;
  sensitivity?: string;
}): string[] {
  const missing = new Set(identity.missingAttributes ?? []);
  if (identity.tenantId !== undefined && !normalizeIdentityClaim(identity.tenantId)) missing.add('tenant_id');
  if (identity.deptId !== undefined && !normalizeIdentityClaim(identity.deptId)) missing.add('dept_id');
  if (identity.sensitivity !== undefined && !parseSensitivityLevel(identity.sensitivity)) missing.add('sensitivity');
  return [...missing];
}

/**
 * 平台内置角色 —— 与 Keycloak realm 角色一一对应。
 *
 * 顺序即权限**从高到低**：claim 里带多个角色时按这个顺序取第一个命中的。
 *
 * 这个数组是三端（auth-middleware / gateway / 控制台）共用的唯一来源。
 * 以前每端各写一份：网关的 `ADMIN_ROLES` / `APPROVER_ROLES`、控制台的
 * `ROLES` / `permissions.ts` / `oidc.ts` 的 `PLATFORM_ROLES` —— 后端收紧角色
 * 集合后前端仍会把入口渲染出来，用户点进去吃一个 403，而且没有任何报错指向真因。
 */
export const PLATFORM_ROLES = ['platform-admin', 'admin', 'manager', 'employee'] as const;
export type PlatformRole = (typeof PLATFORM_ROLES)[number];

/** 已分配的 realm role 优先；自定义 role 仅兼容没有平台角色的本地/服务身份。 */
export function platformRoleFromClaims(claims: Record<string, unknown>): PlatformRole {
  const access = claims.realm_access;
  const rawRoles = access && typeof access === 'object'
    ? (access as Record<string, unknown>).roles
    : undefined;
  const realmRoles = Array.isArray(rawRoles)
    ? rawRoles.filter((role): role is string => typeof role === 'string')
    : [];
  const assigned = PLATFORM_ROLES.find((role) => realmRoles.includes(role));
  if (assigned) return assigned;
  const direct = normalizeIdentityClaim(claims.role);
  return (PLATFORM_ROLES as readonly string[]).includes(direct ?? '')
    ? direct as PlatformRole
    : 'employee';
}

/**
 * 可进入管理页的角色。
 *
 * 类型放宽成 `ReadonlySet<string>`：调用点拿到的是 JWT 里的原始字符串，
 * 不是收窄后的 `PlatformRole`；在这里收窄会把运行时校验变成编译期断言。
 */
export const ADMIN_ROLES: ReadonlySet<string> = new Set<PlatformRole>(['admin', 'platform-admin']);

/** 有权审批的角色 —— 审批是高风险管理操作（见 8.4 管理操作需全记录）。 */
export const APPROVER_ROLES: ReadonlySet<string> = new Set<PlatformRole>(['admin', 'platform-admin', 'manager']);

/** 租户（见 7.2 租户体系） */
export interface Tenant {
  id: string;
  name: string;
  /** 租户级模型白名单 */
  models: string[];
  /** 租户级工具白名单 */
  tools: string[];
  /** 租户级知识库 */
  knowledgeBases: string[];
  /** 月度预算（金额，单位 USD） */
  monthlyBudgetUsd: number;
  /** 月度 Token 预算 */
  monthlyTokenBudget: number;
  enabled: boolean;
}

/** 应用（预算三级体系中的「应用级」，见 4.3） */
export interface Application {
  id: string;
  tenantId: string;
  name: string;
  qpsLimit: number;
  perRequestTokenLimit: number;
  monthlyBudgetUsd: number;
  enabled: boolean;
}

/** 应用删除前的引用统计（任一 > 0 即拒绝硬删除，提示改为停用/归档）。 */
export interface ApplicationReferenceCounts {
  /** 绑定了该应用的技能数（按 skill_id 去重，含平台级技能）。 */
  skills: number;
  /** config.appId 指向该应用的工作流触发器数。 */
  triggers: number;
  /** app_id 指向该应用的工作流运行数（含历史运行）。 */
  workflowRuns: number;
  /** 会话记录中 app_id 指向该应用的会话数。 */
  sessions: number;
}

export type ProviderProtocol = 'openai' | 'anthropic';
export type ProviderAuthMode = 'auto' | 'bearer' | 'x-api-key';

/** 控制台自定义的 OpenAI / Anthropic 兼容 Provider。 */
export interface ProviderDefinition {
  name: string;
  baseUrl: string;
  protocol: ProviderProtocol;
  authMode: ProviderAuthMode;
  accounts: string[];
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
}

export interface ProviderConnectionView {
  name: string;
  protocol: ProviderProtocol | 'tei';
  authMode?: ProviderAuthMode;
  baseUrl: string;
  accounts: string[];
  enabled: boolean;
  source: 'env' | 'console';
  createdAt?: string;
  updatedAt?: string;
  updatedBy?: string;
}

/** Provider 目标 —— Failover 链上的一环（见 4.4 Failover 链） */
export interface ProviderTarget {
  /** provider 标识，如 minimax / openai / qwen / deepseek */
  provider: string;
  /** 真实模型名 */
  model: string;
  /** 账号池别名，对应多个子账号（见 4.4 Key 治理第 1 条） */
  account?: string;
  /** 主用目标的相对权重；未设置时按 1 参与加权，全部未设置时保持固定顺序 */
  weight?: number;
  /** 在 Failover 链中的角色 */
  role: 'primary' | 'fallback';
  /** 该档位允许的最大输出 token */
  maxTokens?: number;
}

/** 虚拟模型 —— AgentScope 侧只感知虚拟模型名，不感知真实 Provider（见 4.1 关键配置） */
export interface VirtualModel {
  name: string;
  description: string;
  /** Failover 链，按顺序尝试 */
  targets: ProviderTarget[];
  /** 适用场景 */
  scenarios: string[];
  enabled: boolean;
}

/**
 * Provider 凭证（平台级）—— 控制台可管理，密文存储。
 *
 * 口径见方案 4.4 / 8.5：商业 API 凭证**只有网关进程可见**，
 * 业务组件（RAGFlow / DB-GPT 等）一律只拿网关的服务间令牌。
 * 因此这张表由网关独占读写，明文永不出网关、也永不回传浏览器。
 */
export interface ProviderCredential {
  /** 存储键：默认账号为 provider，其他账号为 provider#account */
  provider: string;
  /** 密文，格式 `v1:<iv>:<tag>:<ciphertext>`（AES-256-GCM） */
  secretCipher: string;
  /** 写入来源（当前只有 console = 控制台） */
  source: string;
  updatedAt: string;
  updatedBy: string;
}

/** 凭证的对外视图 —— **不含明文**，只有掩码与来源 */
export interface ProviderCredentialView {
  provider: string;
  /** 缺省为 default；其他账号通过 provider#account 形式加密存储 */
  account?: string;
  /** 是否已配置可用凭证 */
  configured: boolean;
  /** 掩码（只保留后 4 位），未配置时为空串 */
  masked: string;
  /** 当前生效来源：console=控制台 / env=环境变量 / credential-file=本地凭证文件 / none=未配置 */
  source: 'console' | 'env' | 'credential-file' | 'none';
  updatedAt: string;
  updatedBy: string;
  /**
   * 是否配了可达地址（BASE_URL）。
   *
   * 凭证只管鉴权，地址决定请求发往哪个厂商域名 —— 地址缺失时凭证写了也不生效，
   * 所以界面必须把「有 key 但没地址」这种半配置状态显式暴露出来。
   */
  baseUrlConfigured: boolean;
}

/** JSON Schema 子集 */
export interface JsonSchema {
  type: 'object' | 'array' | 'string' | 'number' | 'boolean';
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  required?: string[];
  description?: string;
  enum?: string[];
  default?: unknown;
}

/** 工具规格 —— 来自 MCP Server，经网关治理后下发给 Agent */
export interface ToolSpec {
  /** 全局唯一工具名，例如 chatbi.query_sales */
  name: string;
  description: string;
  inputSchema: JsonSchema;
  /** 来源 MCP Server 标识 */
  serverId: string;
  /** 是否需要人工确认（HITL，见 4.1） */
  requiresConfirmation: boolean;
  /** 只有明确声明只读的工具才允许自动重试；缺省按可能有写副作用处理。 */
  readOnly?: boolean;
  /** 工具产出数据的密级 */
  sensitivity: SensitivityLevel;
  /** 数据范围说明，审计用（见 8.4） */
  dataScope?: string;
  /**
   * 受限身份准入声明：true=必须已确认；false=显式支持受限读取；缺省=未声明，失败关闭。
   *
   * 知识/business 的读工具显式声明 false，由资源层过滤；ChatBI 与写工具声明 true。
   * 第三方适配器漏传该字段时不能默认放行，否则元数据漂移会变成权限旁路。
   */
  requiresConfirmedIdentity?: boolean;
  /** 仅内部流程（审批回放）使用的工具：不出现在 `/v1/mcp/tools` 目录，不暴露给 Agent。 */
  internalOnly?: boolean;
}

/** MCP 工具目录（按租户下发，MCP Federation，见 4.3） */
export interface ToolCatalog {
  serverId: string;
  tools: ToolSpec[];
}

/** 预算维度 */
export interface BudgetScope {
  platformId?: string;
  tenantId: string;
  appId?: string;
}

/** 预算超限动作（见 4.3 预算与配额三级体系） */
export type BudgetAction = 'alert' | 'throttle' | 'circuit_break';

/** 审计事件（见 8.4 审计要求） */
export interface AuditEvent {
  id: string;
  ts: string;
  kind: 'llm' | 'tool' | 'admin' | 'auth' | 'library';
  tenantId: string;
  userId: string;
  role?: string;
  deptId?: string;
  appId?: string;
  sessionId?: string;
  traceId: string;
  model?: string;
  provider?: string;
  tool?: string;
  serverId?: string;
  promptTokens?: number;
  completionTokens?: number;
  costUsd?: number;
  status: 'ok' | 'error' | 'blocked';
  /** 被拦截原因，如 guardrails 命中、预算超限、策略拒绝 */
  reason?: string;
  detail?: Record<string, unknown>;
}

/** Trace 摘要（Langfuse 对齐字段，见 11.2 成本管理） */
export interface TraceRecord {
  traceId: string;
  sessionId?: string;
  tenantId: string;
  userId: string;
  name: string;
  ts: string;
  input?: unknown;
  output?: unknown;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  model?: string;
  metadata: Record<string, unknown>;
}

/** 统一错误类型 */
export class PlatformError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 500,
    public readonly detail?: unknown,
  ) {
    super(message);
    this.name = 'PlatformError';
  }
}

/** OpenAI 兼容的 chat message */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  name?: string;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ToolResult {
  toolCallId: string;
  name: string;
  content: string;
  isError?: boolean;
}

/** 工具调用请求 */
export interface ToolCallRequest {
  serverId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  identity: Identity;
  sessionId: string;
  traceId: string;
  appId?: string;
}

/** HITL 人工确认请求（见 4.1 HITL） */
/**
 * 审批**申请人的身份范围**（Batch 2 / C2 第十九批 · 门控契约 §3 第 4 条）。
 *
 * ## 为什么需要它
 *
 * 审批通过后，平台要**代申请人**执行这次写入。此前那条路径用的是一个
 * **硬编码的提权身份**（`role: 'platform-admin'` + `sensitivity: 'confidential'`
 * + 目标部门）→ MCP 侧的部门 / 密级**二次校验**对着一个**虚构身份**跑，
 * **永远不可能失败** → 那道校验是**装饰品**。
 *
 * ## 为什么审批单里必须**存**这份范围
 *
 * 平台**没有** `userId → 身份` 的存储（身份来自令牌）→ 执行时（可能是几天后、
 * 由**另一个**管理员点批准）**无法**重建申请人的部门与密级。
 * 而审批绑定本身要求 `approval.userId === identity.userId`
 * （`packages/gateway/src/mcp/registry.ts`）→ 执行身份**必须**是申请人本人。
 * ⇒ 申请时的范围**必须随审批单存下来**。
 */
export interface ApprovalIdentityScope {
  /** 申请人的真实角色（**不**提权成 platform-admin）。 */
  role: string;
  /** 申请人的主部门。 */
  deptId: string;
  /** 申请人的完整部门范围（多部门用户取并集）。 */
  deptIds?: string[];
  /** 申请人的真实密级（**不**硬编码成 confidential）。 */
  sensitivity: SensitivityLevel;
}

export interface ApprovalRequest {
  id: string;
  tenantId: string;
  userId: string;
  sessionId: string;
  traceId: string;
  tool: string;
  args: Record<string, unknown>;
  reason: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'executed' | 'cancelled';
  createdAt: string;
  decidedAt?: string;
  decidedBy?: string;
  /**
   * 申请人的身份范围（**可选** —— 旧审批单没有这个字段）。
   *
   * 执行审批时用它构造 identity，**不再提权**。
   * 缺失时按 **fail-closed** 处理：拒绝执行（见网关的知识库写执行函数）。
   */
  identityScope?: ApprovalIdentityScope;
  /** 创建审批时的撤权状态；执行前必须仍与权威源一致。旧审批缺失时仅在从未撤权的情况下兼容。 */
  authorizationEpoch?: AuthEpochState;
  /** 独立投票记录；不参与审批参数规范化比对。 */
  votes?: WorkflowApprovalVote[];
}

export interface WorkflowApprovalVote {
  userId: string;
  decision: 'approved' | 'rejected';
  comment?: string;
  at: string;
}

export function approvalAssignmentOf(approval: Pick<ApprovalRequest, 'args'>): {
  userIds: string[];
  roles: string[];
  mode: 'any' | 'all';
  requiredApprovals: number;
  commentRequired: boolean;
  dueAt?: string;
} | undefined {
  const raw = approval.args.assignment;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const userIds = Array.isArray(value.userIds) ? value.userIds.filter((id): id is string => typeof id === 'string') : [];
  const roles = Array.isArray(value.roles) ? value.roles.filter((role): role is string => typeof role === 'string') : [];
  const mode = value.mode === 'all' ? 'all' : 'any';
  // 会签（all）必须**具名指派**：
  // 只有角色时，「要几个人」无从得知，静默按 1 票通过 = 会签变或签。
  // 角色指派在会签模式下**不参与**：可达集合与计数集合必须一致，
  // 否则同角色的人能把具名审批人顶掉（u1 + 同事一票就够 required=2）。
  const effectiveUserIds = mode === 'all' ? userIds : userIds;
  const effectiveRoles = mode === 'all' ? [] : roles;
  const configured = typeof value.requiredApprovals === 'number' && Number.isInteger(value.requiredApprovals)
    ? Math.max(1, value.requiredApprovals)
    : mode === 'all' && effectiveUserIds.length > 0 ? effectiveUserIds.length : 1;
  return {
    userIds: effectiveUserIds,
    roles: effectiveRoles,
    mode,
    requiredApprovals: configured,
    commentRequired: value.commentRequired === true,
    dueAt: typeof value.dueAt === 'string' ? value.dueAt : undefined,
  };
}

export function canAccessAssignedApproval(identity: Identity, approval: Pick<ApprovalRequest, 'args'>): boolean {
  const assignment = approvalAssignmentOf(approval);
  if (!assignment) return true;
  // 未具名的会签没有合法的投票集合，必须失败关闭；旧数据也不能放开给整个审批角色。
  if (assignment.mode === 'all') return assignment.userIds.includes(identity.userId);
  if (assignment.userIds.length === 0 && assignment.roles.length === 0) return true;
  return assignment.userIds.includes(identity.userId) || assignment.roles.includes(identity.role)
    || assignment.roles.some((role) => identity.scopes.includes(role));
}

export function approvalVotesOf(approval: Pick<ApprovalRequest, 'args'> & Pick<ApprovalRequest, 'votes'>): WorkflowApprovalVote[] {
  if (approval.votes) return approval.votes;
  const votes = approval.args.votes;
  if (!Array.isArray(votes)) return [];
  return votes.filter((vote): vote is WorkflowApprovalVote => Boolean(vote)
    && typeof vote === 'object' && !Array.isArray(vote)
    && typeof (vote as WorkflowApprovalVote).userId === 'string'
    && ['approved', 'rejected'].includes((vote as WorkflowApprovalVote).decision)
    && typeof (vote as WorkflowApprovalVote).at === 'string');
}

export function approvalVoteCount(approval: Pick<ApprovalRequest, 'args'>): number {
  return new Set(approvalVotesOf(approval)
    .filter((vote) => vote.decision === 'approved')
    .map((vote) => vote.userId)).size;
}

export const LIBRARY_SPACES = ['personal', 'team'] as const;
export type LibrarySpace = (typeof LIBRARY_SPACES)[number];
export const LIBRARY_ITEM_KINDS = ['folder', 'file', 'link'] as const;
export type LibraryItemKind = (typeof LIBRARY_ITEM_KINDS)[number];

export interface LibraryItem {
  id: string;
  tenantId: string;
  space: LibrarySpace;
  /** 个人空间为 owner userId，团队空间为 deptId 或 all。 */
  spaceId: string;
  parentId?: string;
  kind: LibraryItemKind;
  name: string;
  mimeType?: string;
  sizeBytes: number;
  /** 仅服务端使用；API 不返回对象存储键。 */
  objectKey?: string;
  url?: string;
  sensitivity: SensitivityLevel;
  ownerId: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
  /** 软删除时间 —— 还原时置空，彻底删除时移除整条记录。 */
  deletedAt?: string;
  /** 当前版本号（从 1 起；仅文件在内容更新时递增，历史版本在 library_item_versions）。 */
  version?: number;
}

/** 团队空间成员级 ACL。 */
export const LIBRARY_SPACE_ROLES = ['viewer', 'editor', 'owner'] as const;
export type LibrarySpaceRole = (typeof LIBRARY_SPACE_ROLES)[number];
export type LibrarySpaceRoleMap = Record<string, LibrarySpaceRole>;

export const LIBRARY_MEMBER_SUBJECT_TYPES = ['user', 'department'] as const;
export type LibraryMemberSubjectType = (typeof LIBRARY_MEMBER_SUBJECT_TYPES)[number];

export interface LibrarySpaceMember {
  tenantId: string;
  spaceId: string;
  subjectType: LibraryMemberSubjectType;
  subjectId: string;
  role: LibrarySpaceRole;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** 目录级 ACL 成员（授予文件夹后向下继承给所有子孙项）。 */
export interface LibraryItemMember {
  tenantId: string;
  itemId: string;
  subjectType: LibraryMemberSubjectType;
  subjectId: string;
  role: LibrarySpaceRole;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** 请求级资料 ACL 上下文（空间角色 + 目录继承角色 + 文件夹父链 + 可见项集合）。 */
export interface LibraryAclContext {
  spaceRoles: LibrarySpaceRoleMap;
  folderRoles: LibrarySpaceRoleMap;
  folderParents: Record<string, string | undefined>;
  memberItemIds: string[];
}

/** 文件历史版本（当前版本仍在 library_items 上；这里只存历史指针）。 */
export interface LibraryItemVersion {
  tenantId: string;
  itemId: string;
  version: number;
  objectKey: string;
  sizeBytes: number;
  sha256?: string;
  mimeType?: string;
  createdBy: string;
  createdAt: string;
}

export interface LibraryUsage {
  usedBytes: number;
  quotaBytes: number;
}

export interface LibrarySpaceUsage extends LibraryUsage {
  spaceId: string;
}

/**
 * 对外的资料视图 —— **不含对象存储键**，另带两个「你能做什么」的判定。
 *
 * 由服务端按调用者身份算出：前端不再自己复制一遍权限规则（避免两边漂移）。
 */
export interface LibraryItemView extends Omit<LibraryItem, 'objectKey'> {
  /** 能不能改名 / 移动 / 替换正文。 */
  canEdit: boolean;
  /** 能不能改密级 / 删除 / 还原 / 彻底删除。 */
  canManage: boolean;
  /** 有效权限来自目录 ACL 继承（空间级可见/所有者/管理员已有同等或更高权限时不返回） */
  inheritedFromFolder?: { id: string; name: string; role: LibrarySpaceRole };
}

export interface LibraryTaskContext {
  item: LibraryItemView;
  content: string;
  truncated: boolean;
  /** Office 结构化预览：来源类型与按页（工作表/幻灯片）拆分后的 Markdown */
  sourceType?: 'docx' | 'xlsx' | 'pptx';
  pages?: Array<{ pageNo: number; markdown: string; headings: string[] }>;
}

/** 我的权限来源（`GET /v1/library/items/:id/access`）：解释有效权限来自哪条空间/目录继承。 */
export interface LibraryAccessSource {
  kind: 'personal-owner' | 'owner' | 'admin' | 'department' | 'space-member' | 'folder-acl';
  role?: LibrarySpaceRole | 'owner';
  spaceId?: string;
  folderId?: string;
  folderName?: string;
  /** 1 = 直接父目录，2 = 上上级…（仅 folder-acl） */
  depth?: number;
  /** 该来源是否达到当前有效权限等级 */
  effective: boolean;
}

export interface LibraryItemAccess {
  /** 综合实际能力折算的有效角色：owner（可管理）/ editor（可写）/ viewer（只读） */
  effectiveRole: 'owner' | 'editor' | 'viewer';
  canView: boolean;
  canEdit: boolean;
  canManage: boolean;
  sources: LibraryAccessSource[];
  /** 从直接父目录向上的目录链（role 为空表示该级没有显式 ACL） */
  folderChain: Array<{ id: string; name: string; role: LibrarySpaceRole | null }>;
}

/**
 * 外部 IdP 登录快捷入口（经 Keycloak Identity Broker）。
 * 由网关 `GET /v1/auth/config` 下发；点击后仍在 Keycloak 授权端点附加
 * `kc_idp_hint=<alias>`，令牌仍由 Keycloak 签发，平台不直接信任外部 IdP 令牌。
 */
export interface ExternalIdpEntry {
  /** Keycloak realm 的 identityProvider alias（用于 kc_idp_hint） */
  alias: string;
  /** 登录页按钮显示名（如 飞书 / 钉钉 / 企业微信） */
  label: string;
}

const LIBRARY_TEXT_EXTENSIONS = new Set([
  'md', 'markdown', 'csv', 'html', 'htm', 'txt', 'json', 'log', 'xml', 'yaml', 'yml',
  'css', 'js', 'jsx', 'ts', 'tsx',
]);

export function isTextLibraryItem(item: Pick<LibraryItem, 'name' | 'mimeType'>): boolean {
  const mime = item.mimeType?.toLowerCase().split(';')[0]?.trim() ?? '';
  if (mime.startsWith('text/') || ['application/json', 'application/xml', 'application/x-yaml'].includes(mime)) return true;
  const extension = item.name.toLowerCase().split('.').pop() ?? '';
  return LIBRARY_TEXT_EXTENSIONS.has(extension);
}

/**
 * 是否按 PDF 处理（资料空间详情内嵌预览 / 下载响应 inline 判定）。
 * 明确声明为其它非 PDF MIME（如 text/html）时不因文件名 .pdf 误判为 PDF。
 */
export function isPdfLibraryItem(item: Pick<LibraryItem, 'name' | 'mimeType'>): boolean {
  const mime = item.mimeType?.toLowerCase().split(';')[0]?.trim() ?? '';
  if (mime === 'application/pdf' || mime === 'application/x-pdf') return true;
  if (mime && mime !== 'application/octet-stream' && mime !== 'binary/octet-stream') return false;
  const extension = item.name.toLowerCase().split('.').pop() ?? '';
  return extension === 'pdf';
}

const OFFICE_LIBRARY_MIME: Record<'docx' | 'xlsx' | 'pptx', string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

/**
 * 是否按 Office（Word .docx / Excel .xlsx / PPT .pptx）处理。
 * 明确声明为其它非 OOXML MIME（如 text/html）时不因扩展名误判；
 * 返回具体类型供解析、预览与文案区分。
 */
export function officeLibraryKind(
  item: Pick<LibraryItem, 'name' | 'mimeType'>,
): 'docx' | 'xlsx' | 'pptx' | null {
  const mime = item.mimeType?.toLowerCase().split(';')[0]?.trim() ?? '';
  for (const kind of ['docx', 'xlsx', 'pptx'] as const) {
    if (mime === OFFICE_LIBRARY_MIME[kind]) return kind;
  }
  if (mime && mime !== 'application/octet-stream' && mime !== 'binary/octet-stream') return null;
  const extension = item.name.toLowerCase().split('.').pop() ?? '';
  return extension === 'docx' || extension === 'xlsx' || extension === 'pptx' ? extension : null;
}

export function isOfficeLibraryItem(item: Pick<LibraryItem, 'name' | 'mimeType'>): boolean {
  return officeLibraryKind(item) !== null;
}

// ── AG-UI 运行状态快照（STATE_SNAPSHOT 的 snapshot 载荷）──
// 单一来源：agent-core `agui.ts` 写入，webui 右侧「任务动态」读取（经 @eap/platform-core/types）。

export type RunStatePhase =
  | 'starting'
  | 'thinking'
  | 'reasoning'
  | 'streaming'
  | 'tool'
  | 'approval'
  | 'done'
  | 'error';

export type RunStateStepStatus =
  | 'pending'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'approved'
  | 'rejected';

export interface RunStateStep {
  id: string;
  kind: 'reasoning' | 'tool' | 'approval' | 'subagent';
  name: string;
  status: RunStateStepStatus;
  startedAt: number;
  endedAt?: number;
  iteration?: number;
  /** 简短说明/参数摘要（已截断，不携带完整敏感参数） */
  detail?: string;
}

export interface RunStateSubagent {
  id: string;
  name: string;
  task?: string;
  status: 'running' | 'succeeded' | 'failed';
  startedAt: number;
  endedAt?: number;
  summary?: string;
}

export interface RunStateTokens {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface RunStateSnapshot {
  runId: string;
  phase: RunStatePhase;
  iteration: number;
  startedAt: number;
  updatedAt: number;
  elapsedMs: number;
  steps: RunStateStep[];
  tools: { total: number; running: number; succeeded: number; failed: number };
  tokens: RunStateTokens;
  model?: string;
  subagents: RunStateSubagent[];
}
