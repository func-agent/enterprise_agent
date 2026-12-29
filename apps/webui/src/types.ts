/**
 * 前端类型定义 —— 与后端 API 契约一一对应。
 *
 * 命名约定：后端 camelCase 字段保持原样；后端 snake_case 字段保持原样，
 * 避免在前端做二次映射造成的歧义。
 *
 * 注意：本文件的 `Identity` 是**接口 JSON 形状**（snake_case），
 * 与 `@eap/platform-core` 里 camelCase 的 `Identity` 不是同一个类型，不要混用。
 */
import {
  PLATFORM_ROLES,
  SENSITIVITY_LEVELS,
  type ExternalIdpEntry,
  type PlatformRole,
  type SensitivityLevel,
} from '@eap/platform-core/types';

export type { ExternalIdpEntry, LibraryAccessSource, LibraryItem, LibraryItemAccess, LibraryItemMember, LibraryItemVersion, LibraryItemView, LibraryMemberSubjectType, LibrarySpace, LibrarySpaceMember, LibrarySpaceRole, LibrarySpaceUsage, LibraryTaskContext, LibraryUsage } from '@eap/platform-core/types';

/**
 * 平台角色 —— 取自 `@eap/platform-core`（三端共用的唯一来源）。
 *
 * 这里是**展示序**（权限从低到高），下拉框按此渲染；
 * `PLATFORM_ROLES` 本身是权限从高到低的优先级序（claim 带多个角色时取第一个命中的），
 * 所以反转一次即可，不另写一份字面量 —— 另写一份就又是一个可以漂移的副本。
 */
export const ROLES: readonly PlatformRole[] = [...PLATFORM_ROLES].reverse();
export type Role = PlatformRole;

/** 数据密级 —— 同上，取自 `@eap/platform-core`（顺序即从低到高）。 */
export const SENSITIVITIES = SENSITIVITY_LEVELS;
export type Sensitivity = SensitivityLevel;

/** 登录返回的身份信息 */
export interface Identity {
  tenant_id: string;
  user_id: string;
  role: Role | string;
  dept_id: string;
  /**
   * 身份所属的**全部**部门 —— 主部门 + claims 里的 `dept_ids` / `department_ids`。
   *
   * 与服务端 `identityDepartmentIds` 同口径（那里从 claims 里读，这里在登录时归一化一次）。
   * 不放整份 claims：身份会落 localStorage，没有必要把整个令牌载荷存到磁盘上。
   */
  dept_ids?: string[];
  sensitivity: Sensitivity | string;
  /**
   * 未确认的身份属性（Batch 2 / C6）。
   *
   * 非空 = 该用户处于**受限状态**：禁止写入、禁止商业模型外发，
   * 只能读全员可见的非涉密资源。
   *
   * 缺失、空白或非法都会进入受限状态；多租户缺 `tenant_id` 也会受限。
   * 前端与服务端共用字段校验函数，租户默认值来自 `/v1/auth/config`。
   */
  missing_attributes?: string[];
  /**
   * 登录名 —— 仅用于界面展示。
   * user_id 是稳定主体标识（OIDC 的 sub），审计与权限判定以它为准；
   * 身份菜单展示 UUID 不友好，故另带用户名。
   */
  username?: string;
}

/** 开发态登录响应 */
export interface DevTokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
  identity: Identity;
}

export interface ManagedUser {
  id: string;
  username: string;
  email: string;
  firstName: string;
  lastName: string;
  enabled: boolean;
  role: string;
  tenantId: string;
  deptId: string;
  sensitivity: string;
  serviceAccount: boolean;
}

export interface ManagedUserInput {
  username: string;
  email: string;
  firstName: string;
  lastName: string;
  role: string;
  tenantId: string;
  deptId: string;
  sensitivity: string;
}

export type ManagedUserUpdate = Omit<ManagedUserInput, 'username'>;

export interface ManagedUserMutation {
  user: ManagedUser;
  password?: string;
  sessionRevoked?: boolean;
}

export interface UserDirectoryEntry {
  id: string;
  username: string;
}

export interface ManagedTenant {
  id: string;
  name: string;
  enabled: boolean;
}

/**
 * 网关下发的鉴权配置（GET /v1/auth/config）。
 *
 * mode = 'oidc' 时控制台走 Keycloak 授权码 + PKCE 统一登录；
 * mode = 'dev'  时走开发态身份选择（仅 AUTH_DEV_MODE=true 时可用）。
 */
/** 外部身份接入（OIDC / 企业 IdP）快捷入口管理状态（GET/PUT/DELETE /v1/admin/auth/external-idps） */
export interface ExternalIdpSettings {
  effective: ExternalIdpEntry[];
  /** null = 未在控制台覆盖（跟随环境变量 AUTH_EXTERNAL_IDPS） */
  managed: ExternalIdpEntry[] | null;
  env: ExternalIdpEntry[];
  source: 'managed' | 'env';
}

export interface AuthConfig {
  mode: 'dev' | 'oidc';
  clientId: string;
  scope: string;
  authorizationUrl: string;
  tokenUrl: string;
  endSessionUrl: string;
  issuer: string;
  redirectPath: string;
  devMode: boolean;
  defaultTenantId: string;
  singleTenantMode: boolean;
  /** 外部 IdP 登录快捷入口（经 Keycloak Identity Broker；未配置缺省） */
  externalIdps?: ExternalIdpEntry[];
}

/** 会话摘要 */
export interface SessionSummary {
  id: string;
  tenantId: string;
  userId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

/** 一次工具调用记录 */
export interface ToolCallRecord {
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  output: string;
}

/** 对话响应 */
export interface ChatResponse {
  session_id: string;
  content: string;
  iterations: number;
  tool_calls: ToolCallRecord[];
  trace_id: string;
}

/** 会话消息（Agent 存储结构） */
export interface AgentMessage {
  id: string;
  sessionId: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  createdAt: string;
  toolCalls?: unknown;
  traceId?: string;
}

/** 工具规格（Agent /api/tools，camelCase） */
export interface AgentToolSpec {
  name: string;
  description: string;
  inputSchema: unknown;
  serverId: string;
  requiresConfirmation: boolean;
  sensitivity: Sensitivity | string;
  dataScope?: string;
}

/** 工具目录（网关 /v1/mcp/tools，snake_case） */
export interface GatewayTool {
  name: string;
  description: string;
  input_schema: unknown;
  server_id: string;
  requires_confirmation: boolean;
  read_only: boolean;
  sensitivity: Sensitivity | string;
  data_scope?: string;
}

/** Failover 链上的一个真实模型 */
export interface ProviderTarget {
  provider: string;
  model: string;
  role: 'primary' | 'fallback';
  account?: string;
  weight?: number;
  maxTokens?: number;
}

/** 虚拟模型（网关 /v1/models） */
export interface VirtualModel {
  id: string;
  description?: string;
  scenarios?: string[];
  targets: ProviderTarget[];
}

/** 虚拟模型（网关 /v1/admin/agents，含 enabled / weight） */
export interface AgentModel {
  name: string;
  description: string;
  targets: ProviderTarget[];
  scenarios: string[];
  enabled: boolean;
}

/** 技能（Skill）—— 对齐官方 AgentScope 的 SKILL.md 契约。 */
export interface SkillSummary {
  id: string;
  skillId: string;
  name: string;
  description: string;
  version: number;
  scope: 'platform' | 'tenant';
  allowedTools: string[];
  /** 版本状态（控制台据此显示状态列与按状态给操作）。 */
  status?: 'draft' | 'published' | 'archived';
  /** 应用级绑定：空数组 = 所有应用可见；非空 = 只对这些应用可见。 */
  appIds?: string[];
}

export interface SkillVersion {
  id: string;
  version: number;
  status: 'draft' | 'published' | 'archived';
  updatedAt: string;
  publishedAt: string | null;
  publishedBy: string | null;
}

export interface SkillDetail extends SkillSummary {
  bodyMd: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
  publishedBy: string | null;
  versions: SkillVersion[];
}

export type ProviderProtocol = 'openai' | 'anthropic';
export type ProviderAuthMode = 'auto' | 'bearer' | 'x-api-key';

export interface ProviderOption {
  name: string;
  protocol: ProviderProtocol | 'tei' | string;
  authMode?: ProviderAuthMode;
  baseUrl: string;
  accounts: string[];
  enabled: boolean;
  source: 'env' | 'console';
  createdAt?: string;
  updatedAt?: string;
  updatedBy?: string;
}

export interface ProviderDefinitionInput {
  name: string;
  protocol: ProviderProtocol;
  authMode: ProviderAuthMode;
  baseUrl: string;
  accounts: string[];
  enabled: boolean;
}

export interface ProviderTestResult {
  ok: boolean;
  status?: number;
  latencyMs: number;
  message: string;
}

export interface ModelConfigList {
  data: AgentModel[];
  providers: ProviderOption[];
  defaultModel: string;
}

/**
 * 厂商凭证的对外视图（网关 /v1/admin/providers）。
 *
 * **只有掩码，没有明文** —— 网关永远不会把 key 回传给浏览器。
 */
export interface ProviderCredential {
  provider: string;
  account?: string;
  /** 是否已配置可用凭证 */
  configured: boolean;
  /** 掩码（只保留后 4 位） */
  masked: string;
  /** 当前生效来源 */
  source: 'console' | 'env' | 'credential-file' | 'none';
  updatedAt: string;
  updatedBy: string;
  /** 是否配了可达地址（BASE_URL） */
  baseUrlConfigured: boolean;
}

/** 前端渲染用的消息视图（服务端消息 + 本地乐观消息的统一形态） */
export interface ChatMessageView {
  id: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  createdAt: string;
  toolCalls?: ToolCallRecord[];
  traceId?: string;
}

/** HITL 审批单 */
export interface Approval {
  id: string;
  tenantId: string;
  userId: string;
  sessionId: string;
  traceId: string;
  tool: string;
  args: Record<string, unknown>;
  reason: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired' | string;
  createdAt: string;
  decidedAt?: string;
  decidedBy?: string;
  /**
   * 审批票（会签/或签）。
   *
   * 少了这个字段，`approvalVotesOf()` 只能回落到 V1 的 `args.votes` ——
   * 新版记票表里的票前端看不见，**已投过票的人按钮仍然可点**，
   * 点下去只能吃服务端 409「不能重复计票」。
   */
  votes?: { userId: string; decision: 'approved' | 'rejected'; comment?: string; at: string }[];
  /**
   * 审批单自身的问题标记（目前只有一种）：
   * `missing_named_assignees` —— 会签单没有具名审批人，谁也投不了票。
   */
  assignmentIssue?: 'missing_named_assignees' | string;
}

/** 平台级用量 */
export interface PlatformUsage {
  costUsd: number;
  requests: number;
  promptTokens: number;
  completionTokens: number;
}

/** 租户预算行 */
export interface TenantBudget {
  tenantId: string;
  name: string;
  budgetUsd: number;
  usedUsd: number;
  usedTokens: number;
  tokenBudget: number;
  requests: number;
  ratio: number;
}

/** 预算看板 */
export interface AppBudgetUsage {
  tenantId: string;
  appId: string;
  name: string;
  enabled: boolean;
  qpsLimit: number;
  perRequestTokenLimit: number;
  budgetUsd: number;
  usedUsd: number;
  usedTokens: number;
  requests: number;
  ratio: number;
}

export interface BudgetSummary {
  month: string;
  platform: PlatformUsage;
  tenants: TenantBudget[];
  apps?: AppBudgetUsage[];
}

/** 审计事件 */
export interface AuditEvent {
  id: string;
  ts: string;
  kind: 'llm' | 'tool' | 'admin' | 'auth' | string;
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
  status: 'ok' | 'error' | 'blocked' | string;
  reason?: string;
  detail?: Record<string, unknown>;
}

/** Trace 摘要 */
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

/** MCP Server 健康状态 */
export interface McpServerHealth {
  serverId: string;
  ok: boolean;
  tools: number;
  error?: string;
}

/* ------------------------------------------------------------------ *
 * 知识库（控制台「知识库」页）
 * ------------------------------------------------------------------ */

/** 知识库文档来源：text = 纯文本；pdf/docx/xlsx/pptx = 上传解析入库 */
export type KnowledgeSourceType = 'text' | 'pdf' | 'docx' | 'xlsx' | 'pptx';

/** 知识库文档摘要（列表项，不含正文） */
export interface KnowledgeSummary {
  id: string;
  title: string;
  deptId: string;
  sensitivity: string;
  ownerId: string;
  updatedAt: string;
  contentLength: number;
  snippet: string;
  sourceType?: KnowledgeSourceType;
  pageCount?: number | null;
  parseQuality?: 'ok' | 'low' | null;
  /** 文档版本 / 生效日期（JSON 字段与后端一致；未填为 null/undefined） */
  docVersion?: string | null;
  effectiveDate?: string | null;
  /** 最近一次后台 Contextual 任务状态（none = 从未运行 / 纯文本文档） */
  contextualStatus?: 'none' | 'running' | 'ok' | 'failed' | 'blocked';
}

/** 来源元信息（纯文本 / PDF / Word / Excel / PPT） */
export interface KnowledgeSource {
  type: KnowledgeSourceType;
  name: string | null;
  mime: string | null;
  size: number | null;
  sha256: string | null;
  pageCount: number | null;
  chunkCount: number;
  parseVersion: string | null;
  parseQuality: 'ok' | 'low' | null;
  docVersion?: string | null;
  effectiveDate?: string | null;
}

/** PDF 父块（详情按节/页预览用） */
export interface KnowledgeChunkView {
  id: string;
  chunkIndex: number;
  sectionPath: string | null;
  pageNo: number | null;
  pageEnd: number | null;
  chunkType: string;
  content: string;
  contextSummary?: string | null;
}

/** 知识库文档详情（含正文） */
export interface KnowledgeDocVersionSummary {
  id: string;
  docId: string;
  versionNo: number;
  title: string;
  sourceType?: string;
  docVersion?: string | null;
  effectiveDate?: string | null;
  contentLength: number;
  createdBy?: string | null;
  createdAt: string;
}

export interface KnowledgeDocVersionDetail extends KnowledgeDocVersionSummary {
  content: string;
  chunkCount: number;
}

export interface KnowledgeDoc extends KnowledgeSummary {
  /** Contextual 上下文生成进度（子块口径）与最近一次后台任务状态 */
  contextual?: {
    total: number;
    withContext: number;
    status?: string;
    error?: string | null;
    updatedAt?: string | null;
  };
  tenantId: string;
  content: string;
  source?: KnowledgeSource;
  chunks?: KnowledgeChunkView[];
  /** 已渲染的原页图片（页图预览 / 视觉索引标记） */
  pageImages?: Array<{ pageNo: number; hasEmbedding: boolean }>;
}

/** 检索命中项 */
export interface KnowledgeHit {
  docId: string;
  title: string;
  deptId: string;
  sensitivity: string;
  score: number;
  snippet: string;
  chunkId?: string;
  parentId?: string | null;
  chunkIndex?: number;
  sectionPath?: string | null;
  pageNo?: number | null;
  pageEnd?: number | null;
  chunkType?: string;
  /** 文档来源类型（text / pdf / docx / xlsx / pptx），用于命中页码文案 */
  sourceType?: KnowledgeSourceType;
  /** 父块正文（PDF 文档命中时为上下文） */
  context?: string;
  /** 文档版本 / 生效日期（检索命中带出） */
  docVersion?: string | null;
  effectiveDate?: string | null;
}

/** 检索结果 */
export interface KnowledgeSearchResult {
  query: string;
  topK: number;
  /** 检索引擎：infinity（向量+全文）/ local-bm25（本地兜底） */
  engine: string;
  count: number;
  hits: KnowledgeHit[];
  /** 渲染后的命中文本（带来源标注） */
  content: string;
}

/** 写操作受理结果 —— 写操作不直接落库，而是生成审批单 */
export interface KnowledgeWriteTicket {
  approvalId: string;
  status: string;
  tool: string;
  reason: string;
  createdAt: string;
  message: string;
}

export interface TaskContextRequest {
  id: number;
  name: string;
  text: string;
}
