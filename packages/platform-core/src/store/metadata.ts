/**
 * 元数据存储（对应 3.1 存储组件 PostgreSQL 16 —— 全平台元数据）。
 *
 * 生产用 Postgres，开发/单机 POC 用 SQLite，接口一致，通过 STORE_KIND 切换。
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import { approvalAssignmentOf } from '../types.js';
import type {
  ApprovalRequest,
  Application,
  ApplicationReferenceCounts,
  AuditEvent,
  LibraryItemMember,
  LibraryItemVersion,
  LibraryMemberSubjectType,
  LibrarySpaceMember,
  LibrarySpaceRoleMap,
  Tenant,
  TraceRecord,
  VirtualModel,
  ProviderCredential,
  ProviderDefinition,
  ApprovalIdentityScope,
  WorkflowApprovalVote,
} from '../types.js';
import type { EvidenceRecord } from '../evidence.js';
import { config } from '../config.js';
import { evidenceCutoffIso, retentionCutoffIso, retentionCutoffMonth } from '../evidence.js';
import { sensitivitiesUpTo, type KnowledgeDocScope } from '../knowledge.js';
import { escapeLikePattern } from './library.js';
import {
  resolveSkillListLimit,
  SKILL_SQLITE_DDL,
  skillFromRow,
  skillWhereSqlite,
  type SkillFilter,
  type SkillRecord,
  type SkillScope,
  type SkillStatus,
} from './skill.js';
import {
  SKILL_TRIGGER_SQLITE_DDL,
  parseTriggerKeywords,
  skillTriggerFromRow,
  skillTriggerWherePostgres,
  skillTriggerWhereSqlite,
  type SkillTriggerFilter,
  type SkillTriggerRecord,
} from './skill-trigger.js';
import {
  LIBRARY_FOLLOWUPS_SQLITE_DDL,
} from './library-followups.js';
import { RUNTIME_SETTINGS_SQLITE_DDL } from './runtime-settings.js';
import { LIST_INDEXES_SQLITE_DDL } from './list-indexes.js';
import { LIBRARY_ACTIVE_INDEXES_SQLITE_DDL } from './library-active-indexes.js';
import {
  KNOWLEDGE_DOC_SELECT_COLUMNS,
  MESSAGE_SELECT_COLUMNS,
  SESSION_SELECT_COLUMNS,
  SKILL_SELECT_COLUMNS,
  SKILL_TRIGGER_SELECT_COLUMNS,
  WORKFLOW_SELECT_COLUMNS,
  WORKFLOW_TEMPLATE_SELECT_COLUMNS,
} from './list-columns.js';
import {
  KNOWLEDGE_PDF_SQLITE_DDL,
  KNOWLEDGE_VERSIONS_SQLITE_DDL,
  knowledgeChunkFromRow,
  knowledgePageImageFromRow,
  knowledgeStagingFromRow,
  type KnowledgeChunkRecord,
  type KnowledgeDocStaging,
  type KnowledgePageImageRecord,
  encodeKnowledgeVersionSnapshot,
  knowledgeDocVersionFromRow,
  type KnowledgeDocVersion,
  type KnowledgeDocVersionSummary,
} from './knowledge-pdf.js';
import {
  SQLITE_WORKFLOW_SCHEMA,
  assertWorkflowDepth,
  assertWorkflowLockVersion,
  assertWorkflowRunSnapshot,
  assertWorkflowRunStatus,
  assertWorkflowStepAttempt,
  assertWorkflowStepCallCount,
  assertWorkflowStepStatus,
  assertWorkflowTemplateScope,
  assertWorkflowTemplateStatus,
  assertWorkflowVersionNumber,
  assertWorkflowVersionStatus,
  assertWorkflowVisibility,
  buildWorkflowNotDeletedCondition,
  buildWorkflowPublishBranchCondition,
  buildWorkflowRunVisibilityWhere,
  buildWorkflowSelfReviewCondition,
  buildWorkflowVersionVisibilityWhere,
  buildWorkflowVisibilityWhere,
  canManageWorkflow,
  canReviewWorkflow,
  mapWorkflowRow,
  mapWorkflowRunRow,
  mapWorkflowStepRunRow,
  mapWorkflowTemplateRow,
  mapWorkflowTemplateVersionRow,
  mapWorkflowTriggerRow,
  mapWorkflowVersionRow,
  normalizeTimestamp,
  parseWorkflowCursor,
  parseWorkflowVersionCursor,
  requireJsonField,
  resolveWorkflowDepartment,
  resolveWorkflowOwnerId,
  resolveWorkflowListLimit,
  type WorkflowActor,
  type WorkflowReviewQueueItem,
  type WorkflowRecord,
  type WorkflowRunAvailability,
  type WorkflowRunRecord,
  type WorkflowRunTransitionPatch,
  type WorkflowRunStatus,
  type WorkflowStepRunRecord,
  type WorkflowStore,
  type WorkflowTemplateRecord,
  type WorkflowTemplateVersionRecord,
  type WorkflowTriggerRecord,
  type WorkflowVersionRecord,
  type WorkflowVisibility,
} from './workflow.js';
import {
  SQLITE_WORKFLOW_BUDGET_SCHEMA,
  type WorkflowBudgetReservationRequest,
  type WorkflowBudgetReservationResult,
  type WorkflowBudgetSettlement,
  invalidWorkflowBudgetAmounts,
} from './workflow-budget.js';
import {
  SQLITE_LIBRARY_SCHEMA,
  SqliteLibraryStore,
  type LibraryAccessScope,
  type LibraryItem,
  type LibraryListOptions,
  type LibraryListPage,
  type LibraryQuotas,
  type LibrarySpace,
  type LibrarySpaceUsage,
  type LibraryStore,
  type LibraryUsage,
} from './library.js';

export interface UsageRecord {
  scope: 'platform' | 'tenant' | 'app';
  scopeId: string;
  month: string;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  requests: number;
}

export interface SessionRecord {
  id: string;
  tenantId: string;
  userId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  appId?: string;
  /**
   * 本会话**常驻**的技能 id —— 每轮都自动带正文（用户点的，不是模型选的）。
   * 与「触发规则」的区别：规则按关键词命中，常驻是用户显式钉住。
   */
  skillIds?: string[];
}

export interface MessageRecord {
  id: string;
  sessionId: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  createdAt: string;
  toolCalls?: unknown;
  toolCallId?: string;
  traceId?: string;
}

export interface KnowledgeDocSummaryRecord {
  id: string;
  tenantId: string;
  deptId: string;
  title: string;
  sensitivity: 'confidential' | 'internal' | 'public';
  ownerId: string;
  updatedAt: string;
  contentLength: number;
  snippet: string;
  sourceType?: 'text' | 'pdf' | 'docx' | 'xlsx' | 'pptx';
  pageCount?: number | null;
  parseQuality?: 'ok' | 'low' | null;
  docVersion?: string | null;
  effectiveDate?: string | null;
  contextualStatus?: 'none' | 'running' | 'ok' | 'failed' | 'blocked';
}

export interface KnowledgeDoc {
  id: string;
  tenantId: string;
  deptId: string;
  title: string;
  content: string;
  /** 密级 —— 召回前过滤依据（见 4.2 知识库划分） */
  sensitivity: 'confidential' | 'internal' | 'public';
  ownerId: string;
  updatedAt: string;
  /** 来源：text = 控制台/AI 写入的纯文本；pdf/docx/xlsx/pptx = 上传解析入库（Office 复用 PDF 链路） */
  sourceType?: 'text' | 'pdf' | 'docx' | 'xlsx' | 'pptx';
  sourceName?: string;
  sourceMime?: string;
  sourceSize?: number;
  sourceSha256?: string;
  sourceObjectKey?: string;
  pageCount?: number;
  parseQuality?: 'ok' | 'low';
  parseVersion?: string;
  chunkCount?: number;
  docVersion?: string;
  effectiveDate?: string;
  /** 后台 Contextual 任务状态（最近一次）：running / ok / failed / blocked */
  contextualStatus?: 'running' | 'ok' | 'failed' | 'blocked';
  contextualError?: string;
  contextualUpdatedAt?: string;
}

/** 知识文档行 → 领域对象（两端共用；新列缺省时回落 text 语义）。 */
export function knowledgeDocFromRow(row: Record<string, unknown>, updatedAt?: string): KnowledgeDoc {
  const str = (value: unknown): string | undefined =>
    value === null || value === undefined ? undefined : String(value);
  const num = (value: unknown): number | undefined =>
    value === null || value === undefined ? undefined : Number(value);
  return {
    id: String(row.id ?? ''),
    tenantId: String(row.tenant_id ?? ''),
    deptId: String(row.dept_id ?? ''),
    title: String(row.title ?? ''),
    content: String(row.content ?? ''),
    sensitivity: String(row.sensitivity ?? 'internal') as KnowledgeDoc['sensitivity'],
    ownerId: String(row.owner_id ?? ''),
    updatedAt: updatedAt ?? String(row.updated_at ?? ''),
    sourceType: (() => {
      const raw = String(row.source_type ?? 'text');
      return raw === 'pdf' || raw === 'docx' || raw === 'xlsx' || raw === 'pptx' ? raw : 'text';
    })(),
    sourceName: str(row.source_name),
    sourceMime: str(row.source_mime),
    sourceSize: num(row.source_size),
    sourceSha256: str(row.source_sha256),
    sourceObjectKey: str(row.source_object_key),
    contextualStatus: (str(row.contextual_status) as KnowledgeDoc['contextualStatus'] | undefined) ?? undefined,
    contextualError: str(row.contextual_error),
    contextualUpdatedAt: str(row.contextual_updated_at),
    pageCount: num(row.page_count),
    parseQuality: str(row.parse_quality) === 'low' ? 'low' : (str(row.parse_quality) === 'ok' ? 'ok' : undefined),
    parseVersion: str(row.parse_version),
    chunkCount: num(row.chunk_count),
    docVersion: str(row.doc_version),
    effectiveDate: str(row.effective_date),
  };
}

/**
 * 审计游标 —— keyset 分页位置（见 8.4 审计要求）。
 *
 * 用 (ts, id) 复合键定位：同一毫秒内可能有多条事件，只按 ts 排序翻页会漏记录，
 * 因此用 id 做同 ts 内的次序兜底，保证「不漏不重」。
 */
export interface AuditCursor {
  /** 上一页最后一条的 ts（ISO 字符串） */
  ts: string;
  /** 上一页最后一条的 id */
  id: string;
}

/**
 * 审计查询条件 —— SQLite 与 PostgreSQL 两套实现的过滤语义必须完全一致。
 *
 * 所有字段可选：不传即不过滤（保持向后兼容，原有 tenantId/kind/limit 语义不变）。
 */
export interface AuditListFilter {
  /** 租户隔离；空表示不限租户（仅平台管理员可跨租户查询） */
  tenantId?: string;
  /** 事件类型：llm / tool / admin / auth */
  kind?: string;
  /** 操作者 userId */
  userId?: string;
  /** 状态：ok / error / blocked */
  status?: string;
  /** 工具名 */
  tool?: string;
  /** 模型名 */
  model?: string;
  /** 应用 ID（审计事件上的 app_id） */
  appId?: string;
  /** 事件原因 / 动作（reason 精确匹配，如 library.item_member.upsert） */
  reason?: string;
  /** 时间下界（含），ISO 字符串 */
  from?: string;
  /** 时间上界（含），ISO 字符串 */
  to?: string;
  /** 按 Trace 过滤：还原一次调用链时直接命中，不再受单页条数限制 */
  traceId?: string;
  /** 单页条数（存储层硬上限 1000） */
  limit?: number;
  /** 游标 —— 取该位置之后的记录（按 ts DESC, id DESC） */
  cursor?: AuditCursor;
}

/**
 * 审计分页条数归一 —— 两套存储实现共用，避免语义分叉。
 *
 * 上限 1000（与历史实现一致）；非数字回落默认 100；负数按 0 处理
 * （SQLite 里负数 LIMIT 等于「不限制」，PostgreSQL 直接报错，必须挡住）；
 * 0 保持 0（返回空列表，不改变既有语义）。
 */
/** 审批表显式列投影（新字段必须同步这里与 PG 侧）。 */
const APPROVAL_SELECT_COLUMNS =
  'id, tenant_id, user_id, session_id, trace_id, tool, args, reason, status, created_at, decided_at, decided_by';

function approvalFromRow(r: any, votes: WorkflowApprovalVote[]): ApprovalRequest {
  const unpacked = unpackApprovalArgs(r.args);
  return {
    id: r.id,
    tenantId: r.tenant_id,
    userId: r.user_id,
    sessionId: r.session_id,
    traceId: r.trace_id,
    tool: r.tool,
    args: unpacked.args,
    identityScope: unpacked.identityScope,
    authorizationEpoch: unpacked.authorizationEpoch,
    reason: r.reason,
    status: r.status,
    createdAt: r.created_at,
    decidedAt: r.decided_at ?? undefined,
    decidedBy: r.decided_by ?? undefined,
    votes,
  };
}

export function clampAuditLimit(limit: number | undefined, fallback = 100): number {
  if (limit === undefined || !Number.isFinite(limit)) return fallback;
  const n = Math.trunc(limit);
  if (n <= 0) return 0;
  return Math.min(n, 1000);
}

/**
 * 权威源里一个用户的撤权状态（Batch 2 / C5）。
 *
 * 每一行代表「这个用户最后一次被撤权是在什么时候、撤到了第几代」。
 * 判定逻辑见 `../auth/epoch.ts`。
 */
export interface AuthEpochRecord {
  tenantId: string;
  userId: string;
  /** 单调递增的撤权版本号；每次撤权 +1。 */
  epoch: number;
  /** 最后一次撤权的时间（毫秒时间戳）；0 表示从未撤权。 */
  revokedAt: number;
  /** 最后一次见到的授权状态指纹；用来发现「直接在 Keycloak 改了用户」。 */
  fingerprint?: string;
  updatedAt: string;
}

/**
 * 把一行证据记录转成 `EvidenceRecord`。
 *
 * **空值统一转成 `undefined`**（不是 `null`）——
 * 上层判断「有没有这个字段」用的是 `undefined`，混进 `null` 会让
 * 「旧知识版本」这类判定出现第三种真相。
 */
export function toEvidenceRecord(row: Record<string, unknown>): EvidenceRecord {
  const str = (v: unknown): string | undefined =>
    v === null || v === undefined ? undefined : String(v);
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    userId: String(row.user_id),
    sessionId: str(row.session_id),
    runId: str(row.run_id),
    toolCallId: str(row.tool_call_id),
    docId: String(row.doc_id),
    docTitle: str(row.doc_title),
    docSensitivity: str(row.doc_sensitivity),
    contentHash: String(row.content_hash),
    snippet: str(row.snippet),
    knowledgeVersion: str(row.knowledge_version),
    scope: String(row.scope),
    emptyResult: row.empty_result === null || row.empty_result === undefined ? undefined : Boolean(row.empty_result),
    toolError: row.tool_error === null || row.tool_error === undefined ? undefined : Boolean(row.tool_error),
    createdAt: String(row.created_at),
  };
}

/**
 * 审批单 `args` 列的**打包 / 解包**（Batch 2 / C2 第十九批）。
 *
 * ## 为什么要在 `args` 列里加东西
 *
 * 审批单的**表结构是冻结的**（B6 的 V1 是冻结快照）→ 加列会动到迁移基线。
 * 但审批单必须**带上申请人的身份范围**（`ApprovalIdentityScope`），
 * 否则执行时无法重建申请人的部门与密级（平台没有 `userId → 身份` 的存储）。
 *
 * ⇒ 把 `args` 列的**内容**换成一个**带版本号**的包装：
 * `{ "__v": 2, "args": {...}, "identityScope": {...}, "authorizationEpoch": {...} }`。
 * `authorizationEpoch` 用于阻止撤权前的历史权限继续执行，可选字段不改变表结构。
 *
 * ## 兼容
 *
 * - **旧行**（裸 args 对象）→ 按老格式读，**没有** `identityScope` / `authorizationEpoch`；
 * - 新行的 `__v` 是 **2** → 按新格式读；早期 v2 行可能没有 `authorizationEpoch`。
 * `__v` 是**平台内部**标记，用户**不可能**在工具入参里造出它
 * （工具入参被整体塞进 `args`，但 `__v` 只在**列的顶层**，
 * 而用户的 args 被放在 `args` 子对象里 —— 两层，不会混淆）。
 *
 * **两端（SQLite / PostgreSQL）共用这两个函数** —— 打包格式**只此一处**说了算。
 */
export const APPROVAL_ARGS_FORMAT_VERSION = 2;

/** 把审批单打包成 `args` 列的内容。 */
export function packApprovalArgs(approval: {
  args: Record<string, unknown>;
  identityScope?: ApprovalIdentityScope;
  authorizationEpoch?: ApprovalRequest['authorizationEpoch'];
}): string {
  if (!approval.identityScope && !approval.authorizationEpoch) return JSON.stringify(approval.args ?? {});
  return JSON.stringify({
    __v: APPROVAL_ARGS_FORMAT_VERSION,
    args: approval.args ?? {},
    identityScope: approval.identityScope,
    authorizationEpoch: approval.authorizationEpoch,
  });
}

/** 从 `args` 列的内容里解出 `args` 与 `identityScope`（旧格式也能读）。 */
export function unpackApprovalArgs(raw: unknown): {
  args: Record<string, unknown>;
  identityScope?: ApprovalIdentityScope;
  authorizationEpoch?: ApprovalRequest['authorizationEpoch'];
} {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { args: {} };
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { args: {} };
  const obj = parsed as Record<string, unknown>;
  if (obj.__v === APPROVAL_ARGS_FORMAT_VERSION && obj.args && typeof obj.args === 'object' && !Array.isArray(obj.args)) {
    const scope = obj.identityScope;
    const epoch = obj.authorizationEpoch;
    const validEpoch = epoch && typeof epoch === 'object' && !Array.isArray(epoch)
      ? epoch as Record<string, unknown>
      : undefined;
    return {
      args: obj.args as Record<string, unknown>,
      identityScope:
        scope && typeof scope === 'object' && !Array.isArray(scope)
          ? (scope as ApprovalIdentityScope)
          : undefined,
      authorizationEpoch:
        validEpoch &&
        Number.isInteger(validEpoch.epoch) && Number(validEpoch.epoch) >= 0 &&
        typeof validEpoch.revokedAt === 'number' && Number.isFinite(validEpoch.revokedAt) && validEpoch.revokedAt >= 0
          ? { epoch: Number(validEpoch.epoch), revokedAt: validEpoch.revokedAt }
          : undefined,
    };
  }
  // —— 旧格式：裸 args。
  return { args: obj };
}

export type ApprovalAssignmentUpdateResult =
  | { ok: true }
  | {
      ok: false;
      reason: 'not_found' | 'not_pending' | 'assignment_missing' | 'not_all_mode'
        | 'already_assigned' | 'assignee_is_applicant';
    };

export interface MetadataStore extends WorkflowStore, LibraryStore {
  /**
   * **实际**在跑的存储引擎。
   *
   * 与 `config.store.kind`（运维请求的档位）不是一回事：档位 `metadata` 落地是 SQLite，
   * 档位 `postgres` 落地是 PostgreSQL。这里报的是真实实例，
   * 启动日志与 `/healthz` 都用它，避免「配置写 postgres、实际跑 SQLite」时日志说反话。
   */
  readonly kind: 'sqlite' | 'postgres';

  init(): Promise<void>;
  close(): Promise<void>;

  // 租户 / 应用
  upsertTenant(t: Tenant): Promise<void>;
  getTenant(id: string): Promise<Tenant | undefined>;
  listTenants(): Promise<Tenant[]>;
  upsertApplication(a: Application): Promise<void>;
  listApplications(tenantId?: string): Promise<Application[]>;
  /** 删除应用（仅当 route 已确认无引用时调用）；返回是否真的删掉了行。 */
  deleteApplication(tenantId: string, id: string): Promise<boolean>;
  /** 应用被引用的规模统计（技能/触发器/工作流运行/会话），删除前做引用检查。 */
  countApplicationReferences(tenantId: string, appId: string): Promise<ApplicationReferenceCounts>;

  // 虚拟模型
  upsertVirtualModel(m: VirtualModel): Promise<void>;
  getVirtualModel(name: string): Promise<VirtualModel | undefined>;
  listVirtualModels(): Promise<VirtualModel[]>;
  deleteVirtualModel(name: string): Promise<boolean>;

  // 自定义 Provider（平台级连接配置，不含密钥）
  upsertProviderDefinition(p: ProviderDefinition): Promise<void>;
  getProviderDefinition(name: string): Promise<ProviderDefinition | undefined>;
  listProviderDefinitions(): Promise<ProviderDefinition[]>;
  deleteProviderDefinition(name: string): Promise<boolean>;

  // Provider 凭证（平台级，密文存储；见 8.5 凭证安全）
  upsertProviderCredential(c: ProviderCredential): Promise<void>;
  getProviderCredential(provider: string): Promise<ProviderCredential | undefined>;
  listProviderCredentials(): Promise<ProviderCredential[]>;
  deleteProviderCredential(provider: string): Promise<boolean>;

  // 会话
  createSession(s: SessionRecord): Promise<void>;
  updateSession(id: string, patch: Partial<SessionRecord>): Promise<void>;
  getSession(id: string): Promise<SessionRecord | undefined>;
  listSessions(tenantId: string, userId?: string): Promise<SessionRecord[]>;
  deleteSession(id: string): Promise<boolean>;
  appendMessage(m: MessageRecord): Promise<void>;
  listMessages(sessionId: string): Promise<MessageRecord[]>;

  // HITL 审批
  createApproval(a: ApprovalRequest): Promise<void>;
  assignApprovalUsers(tenantId: string, id: string, userIds: string[]): Promise<ApprovalAssignmentUpdateResult>;
  transitionApproval(
    id: string,
    tenantId: string,
    fromStatus: ApprovalRequest['status'],
    patch: Partial<ApprovalRequest>,
  ): Promise<boolean>;
  getApproval(id: string): Promise<ApprovalRequest | undefined>;
  /**
   * 列审批单。
   *
   * `cursor` 是 `(created_at, id)` 键集游标（`formatWorkflowCursor` 格式）。
   * 传入 `access` 时，指派人/角色可见性在 SQL 中先于分页执行，不可见记录不占页大小。
   */
  listApprovals(filter: {
    tenantId?: string;
    status?: string;
    userId?: string;
    access?: { userId: string; roles: string[] };
    limit?: number;
    cursor?: string;
  }): Promise<ApprovalRequest[]>;
  appendApprovalVote(tenantId: string, approvalId: string, vote: WorkflowApprovalVote): Promise<boolean>;
  /**
   * 锁审批单后，在同一事务内记票、重读票数并计算终态。
   * 状态竞争或重复投票都不能留下半张票；调用方不能预先指定最终状态。
   */
  recordApprovalVoteAndTransition(
    tenantId: string,
    id: string,
    fromStatus: ApprovalRequest['status'],
    vote: WorkflowApprovalVote,
    decision: { decidedBy: string; decidedAt: string },
  ): Promise<{ recorded: boolean; transitioned: boolean }>;
  listApprovalVotes(approvalId: string): Promise<WorkflowApprovalVote[]>;
  /** 审批积压统计（全局，供 /metrics 暴露待处理数量与最老待审批时长）。 */
  pendingApprovalStats(): Promise<{ pending: number; oldestCreatedAt?: string }>;

  // 审计
  appendAudit(e: AuditEvent): Promise<void>;
  listAudit(filter: AuditListFilter): Promise<AuditEvent[]>;
  sumAuditCostsByTrace(tenantId: string, traceIds: string[]): Promise<Record<string, number>>;

  // Trace
  appendTrace(t: TraceRecord): Promise<void>;
  listTraces(filter: {
    tenantId?: string;
    limit?: number;
    traceId?: string;
    cursor?: { ts: string; traceId: string };
  }): Promise<TraceRecord[]>;

  // 预算用量
  addUsage(u: UsageRecord): Promise<void>;
  getUsage(scope: 'platform' | 'tenant' | 'app', scopeId: string, month: string): Promise<UsageRecord>;

  // 知识库
  upsertKnowledgeDoc(d: KnowledgeDoc): Promise<boolean>;
  deleteKnowledgeDoc(id: string, tenantId: string): Promise<boolean>;
  /**
   * 列出租户的知识库文档。
   *
   * @param scope **可见性范围**（可选）—— 传了就**下推到 SQL**，
   *   拉回来的**就是能看见的那些**（台账待办「检索侧全量扫」）。
   *   ⚠ 口径必须与 `canViewKnowledgeDoc` **同源**（`knowledgeDocScope`）——
   *   更宽会漏召回，更窄会误拒。不传 = 全量（**行为不变**）。
   */
  listKnowledgeDocs(tenantId: string, scope?: KnowledgeDocScope): Promise<KnowledgeDoc[]>;
  /** 列表/摘要专用的 SQL 投影查询：不搬运正文全文，只返回长度与 120 字片段。 */
  listKnowledgeSummaries(tenantId: string): Promise<KnowledgeDocSummaryRecord[]>;
  /**
   * 按 id 取单篇知识文档（租户内）。
   *
   * 引用核验 / 证据签发 / 改写前查重只需要**命中那几篇**，
   * 不要为此把整个租户的知识表拉进内存（全量列表在高文档量时放大内存与延迟）。
   */
  getKnowledgeDoc(tenantId: string, id: string): Promise<KnowledgeDoc | undefined>;
  /** 写入后台 Contextual 任务状态（只动状态/错误/时间三列，不影响正文与索引字段）。 */
  updateKnowledgeDocContextualState(
    tenantId: string,
    docId: string,
    state: { status: KnowledgeDoc['contextualStatus']; error?: string | null; updatedAt: string },
  ): Promise<boolean>;
  /**
   * 列出租户内出现过的部门 ID（去重）。
   *
   * 管理员跨部门检索需要一个「部门全集」作为检索范围 —— 以前是把整租户的
   * 文档（**含正文**）全量拉进内存再 map 出 deptId，文档一多就是纯浪费。
   * 这里只取去重后的部门 ID。
   */
  listKnowledgeDeptIds(tenantId: string): Promise<string[]>;
  /** 事务性写文档 + 重建分块（PDF 入库用；先删旧 chunks 再写新） */
  upsertKnowledgeDocWithChunks(d: KnowledgeDoc, chunks: KnowledgeChunkRecord[]): Promise<boolean>;
  listKnowledgeChunks(tenantId: string, docId: string, level?: 'parent' | 'child'): Promise<KnowledgeChunkRecord[]>;
  /**
   * 批量回写分块的 `context_summary`（Contextual Retrieval 后台生成结果）。
   * 只改这一列，不动正文/页码/章节；返回实际更新行数。
   */
  updateKnowledgeChunkContexts(
    tenantId: string,
    updates: readonly { id: string; contextSummary: string }[],
  ): Promise<number>;
  getKnowledgeChunksByIds(tenantId: string, ids: string[]): Promise<KnowledgeChunkRecord[]>;
  listAllKnowledgeChunks(tenantId: string): Promise<KnowledgeChunkRecord[]>;
  createKnowledgeStaging(s: KnowledgeDocStaging): Promise<void>;
  /** 写入前把文档当前状态 + 分块保存为历史版本快照 */
  snapshotKnowledgeDocVersion(
    tenantId: string,
    doc: KnowledgeDoc,
    chunks: KnowledgeChunkRecord[],
    createdBy?: string,
  ): Promise<import('./knowledge-pdf.js').KnowledgeDocVersionSummary>;
  listKnowledgeDocVersions(tenantId: string, docId: string): Promise<import('./knowledge-pdf.js').KnowledgeDocVersionSummary[]>;
  getKnowledgeDocVersion(tenantId: string, docId: string, versionId: string): Promise<import('./knowledge-pdf.js').KnowledgeDocVersion | undefined>;
  getKnowledgeStaging(tenantId: string, id: string): Promise<KnowledgeDocStaging | undefined>;
  deleteKnowledgeStaging(tenantId: string, id: string): Promise<boolean>;
  deleteExpiredKnowledgeStaging(nowIso: string): Promise<number>;
  replaceKnowledgePageImages(tenantId: string, docId: string, rows: KnowledgePageImageRecord[]): Promise<void>;
  listKnowledgePageImages(tenantId: string, docId?: string): Promise<KnowledgePageImageRecord[]>;
  /**
   * 所有被数据库引用的对象存储 key（资料、知识文档原件、暂存 PDF、原页图）。
   * 供孤儿对象巡检使用；`audit/` 前缀归档由审计保留期自行管理，不在其中。
   */
  listReferencedObjectKeys(): Promise<string[]>;

  // 运行时设置（平台级键值，见迁移 0015）
  getRuntimeSetting(key: string): Promise<string | undefined>;
  listRuntimeSettings(): Promise<Record<string, string>>;
  setRuntimeSetting(key: string, value: string, updatedBy: string): Promise<void>;
  deleteRuntimeSetting(key: string): Promise<boolean>;

  // 资料空间
  listLibraryItems(scope: LibraryAccessScope, options?: LibraryListOptions): Promise<LibraryListPage>;
  listLibraryFolders(scope: LibraryAccessScope): Promise<LibraryItem[]>;
  getLibraryItem(id: string, tenantId: string): Promise<LibraryItem | undefined>;
  getLibraryItems(ids: string[], tenantId: string): Promise<LibraryItem[]>;
  getLibraryUsage(scope: LibraryAccessScope & { space: LibrarySpace; spaceId?: string }, quotaBytes: number): Promise<LibraryUsage>;
  listLibrarySpaceUsage(scope: LibraryAccessScope & { space: LibrarySpace }, quotaBytes: number): Promise<LibrarySpaceUsage[]>;
  createLibraryItem(item: LibraryItem, quotas: LibraryQuotas): Promise<void>;
  updateLibraryItem(item: LibraryItem, quotas: LibraryQuotas): Promise<void>;
  deleteLibraryItem(id: string, tenantId: string): Promise<boolean>;
  restoreLibraryItem(id: string, tenantId: string, quotas: LibraryQuotas): Promise<boolean>;
  purgeLibraryItem(id: string, tenantId: string): Promise<LibraryItem | undefined>;
  listLibraryTrash(scope: LibraryAccessScope, options?: Pick<LibraryListOptions, 'limit' | 'offset' | 'q'>): Promise<LibraryListPage>;
  listExpiredLibraryTrash(cutoffIso: string, limit?: number): Promise<LibraryItem[]>;
  getLibrarySpaceRoles(tenantId: string, userId: string, deptIds: string[]): Promise<LibrarySpaceRoleMap>;
  listLibrarySpaceMembers(tenantId: string, spaceId: string): Promise<LibrarySpaceMember[]>;
  upsertLibrarySpaceMember(member: LibrarySpaceMember): Promise<void>;
  deleteLibrarySpaceMember(tenantId: string, spaceId: string, subjectType: LibraryMemberSubjectType, subjectId: string): Promise<boolean>;
  listLibraryItemMembers(tenantId: string, itemId: string): Promise<LibraryItemMember[]>;
  upsertLibraryItemMember(member: LibraryItemMember): Promise<void>;
  deleteLibraryItemMember(tenantId: string, itemId: string, subjectType: LibraryMemberSubjectType, subjectId: string): Promise<boolean>;
  listLibraryFolderAclRoles(tenantId: string, userId: string, deptIds: string[]): Promise<LibrarySpaceRoleMap>;
  listLibraryFolderParents(tenantId: string): Promise<Record<string, string | undefined>>;
  listLibraryFolderSubtreeIds(tenantId: string, rootIds: string[]): Promise<string[]>;
  listLibraryItemVersions(tenantId: string, itemId: string): Promise<LibraryItemVersion[]>;
  getLibraryItemVersion(tenantId: string, itemId: string, version: number): Promise<LibraryItemVersion | undefined>;
  replaceLibraryItemContent(
    item: LibraryItem,
    previous: LibraryItemVersion,
    quotas: LibraryQuotas,
    retention: number,
  ): Promise<{ item: LibraryItem; prunedObjectKeys: string[] }>;

  // 撤权 epoch（Batch 2 / C5）—— 权威源
  /** 取某个用户当前的撤权状态；从未撤权过则返回 undefined。 */
  getAuthEpoch(tenantId: string, userId: string): Promise<AuthEpochRecord | undefined>;
  /**
   * 撤权：epoch +1、revoked_at 前移到当前时间。
   *
   * **必须原子**：并发撤权（禁用 + 改角色同时发生）不能丢一次递增，
   * 否则旧令牌可能因为 epoch 没涨而继续可用。
   * `revoked_at` 只前移不后退 —— 机器时钟回拨也不会让已撤权的令牌复活。
   *
   * @param fingerprint 可选：同时记录「这次撤权后看到的授权状态指纹」，
   *   避免对账时把平台自己刚做的改动又当成一次外部改动。
   */
  bumpAuthEpoch(tenantId: string, userId: string): Promise<AuthEpochRecord>;
  /**
   * 确保该用户有一行撤权记录（不存在则建一行），**但不撤权**。
   *
   * 用于对账任务给「还没被撤权过」的用户建立**基线指纹** ——
   * 没有基线就无从判断「后来有没有被改过」。
   * 已存在时**原样返回**，不覆盖指纹（覆盖是撤权路径的活）。
   */
  ensureAuthEpoch(tenantId: string, userId: string, fingerprint: string): Promise<AuthEpochRecord>;
  /**
   * 记录「当前观察到的授权状态指纹」。
   *
   * 与撤权分开：指纹是**观察**，撤权是**动作**。
   * 平台自己改完用户后写一次新指纹，对账任务就不会把这次改动当成外部改动再撤一次权。
   */
  setAuthEpochFingerprint(tenantId: string, userId: string, fingerprint: string): Promise<void>;
  /** 列出所有有撤权记录的用户 —— 对账任务用它决定要核对谁。 */
  listAuthEpochs(): Promise<AuthEpochRecord[]>;

  // 知识检索证据链（Batch 2 / C1）
  /** 落一条证据记录。 */
  createEvidence(record: EvidenceRecord): Promise<EvidenceRecord>;
  /** 按 ID 取一条证据记录。 */
  getEvidence(id: string): Promise<EvidenceRecord | undefined>;
  /**
   * 清掉**已过期**的证据记录（返回删除的行数）。
   *
   * @param now 截止时刻（epoch 毫秒）—— 删掉 `created_at` 早于
   *   `now - 保留期` 的行。
   *
   * ## 为什么要有**显式**入口
   *
   * 惰性清理只在**写入**时顺手做 ⇒ 「平台不再产生证据」时，
   * 过期记录会一直留着 ⇒ 必须有一个能**主动**调的入口
   * （`scripts/purge-evidence.ts`）。
   *
   * ⚠ **不动表结构**：`evidence_records` 上**没有** `created_at` 索引
   * （加索引会改 B6 的 **V1 冻结基线** ⇒ checksum 变 ⇒
   * **所有已迁移的库都报「checksum 不一致」**）⇒ 这里接受全表扫描。
   */
  purgeExpiredEvidence(now: number, retentionDays?: number): Promise<number>;
  /** 清理超过保留期的**审计事件行**（对象存储归档另有保留期，两边同口径）。 */
  purgeExpiredAuditEvents(now: number, retentionDays?: number): Promise<number>;
  /** 清理超过保留期的 Trace 记录。 */
  purgeExpiredTraces(now: number, retentionDays?: number): Promise<number>;
  /** 清理超过保留期的用量聚合（按月）。 */
  purgeExpiredUsage(now: number, retentionDays?: number): Promise<number>;
  /** 清理**长期未活跃**会话的消息（会话本身保留，历史为空）。 */
  purgeExpiredSessionMessages(now: number, retentionDays?: number): Promise<number>;

  // ── 技能（Skills）─────────────────────────────────────────────────
  /**
   * 列出技能。`visibility: 'tenant'`（默认）= 平台级 + 本租户可见；
   * `'all'` 只给管理面（平台管理员）用。
   */
  listSkills(filter: SkillFilter & { limit?: number; offset?: number }): Promise<SkillRecord[]>;
  /** 技能触发规则（关键词 ⇒ 技能）。 */
  listSkillTriggers(filter: SkillTriggerFilter): Promise<SkillTriggerRecord[]>;
  upsertSkillTrigger(record: SkillTriggerRecord): Promise<void>;
  deleteSkillTrigger(id: string): Promise<boolean>;
  /**
   * 记录触发规则命中（按 id 去重）：`hit_count+1`、`last_hit_at=now`。
   * 只动统计列，不改 `updated_at`（那条用于「最近编辑」排序）。
   */
  recordSkillTriggerHits(ids: readonly string[], now: string): Promise<number>;
  /** 技能条数（与 listSkills 同一套过滤条件）。 */
  countSkills(filter: SkillFilter): Promise<number>;
  getSkill(id: string): Promise<SkillRecord | undefined>;
  listSkillVersions(skillId: string): Promise<SkillRecord[]>;
  createSkill(record: SkillRecord): Promise<SkillRecord>;
  /** 发布某版本：同技能的其它已发布版本自动归档。 */
  publishSkill(id: string, actorId: string, now: string): Promise<SkillRecord | undefined>;
  archiveSkill(id: string, now: string): Promise<boolean>;
  deleteSkill(id: string): Promise<boolean>;
  /** 按归属 / 文档列出证据记录。 */
  listEvidence(filter: {
    tenantId?: string;
    userId?: string;
    sessionId?: string;
    runId?: string;
    docId?: string;
  }): Promise<EvidenceRecord[]>;

  // MCP 身份断言的防重放（Batch 2 / C4）
  /**
   * **原子**占用一个 `jti`（一次性 ID）。
   *
   * @returns `true` = 首次占用；`false` = **已被占用过（重放）**。
   *
   * 必须原子：并发到达的同一 `jti` 只能有一个返回 `true`。
   */
  claimMcpAssertionJti(audience: string, jti: string, expiresAt: number): Promise<boolean>;
  /**
   * 清掉已过期的 `jti` 记录（**惰性清理** —— 写入时顺手调用，不需要定时任务）。
   *
   * @returns 删除的行数。
   */
  purgeExpiredMcpAssertionJti(now: number): Promise<number>;
}

/**
 * 元数据表的 SQLite DDL（含工作流表）。
 *
 * **导出**是为了让迁移器的 V1 baseline 能从同一份来源生成冻结快照 ——
 * 否则 V1 就得手抄一份，改一处漏一处的温床（设计稿 §2.1）。
 */
export const SQLITE_METADATA_SCHEMA = `
CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, models TEXT NOT NULL, tools TEXT NOT NULL,
  knowledge_bases TEXT NOT NULL, monthly_budget_usd REAL NOT NULL DEFAULT 0,
  monthly_token_budget REAL NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS applications (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL,
  qps_limit INTEGER NOT NULL DEFAULT 10, per_request_token_limit INTEGER NOT NULL DEFAULT 8000,
  monthly_budget_usd REAL NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS virtual_models (
  name TEXT PRIMARY KEY, description TEXT NOT NULL, targets TEXT NOT NULL,
  scenarios TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS provider_credentials (
  provider TEXT PRIMARY KEY, secret_cipher TEXT NOT NULL, source TEXT NOT NULL,
  updated_at TEXT NOT NULL, updated_by TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS provider_definitions (
  name TEXT PRIMARY KEY, base_url TEXT NOT NULL, protocol TEXT NOT NULL,
  auth_mode TEXT NOT NULL, accounts TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, title TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, app_id TEXT,
  skill_ids TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL,
  created_at TEXT NOT NULL, tool_calls TEXT, tool_call_id TEXT, trace_id TEXT
);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, session_id TEXT NOT NULL,
  trace_id TEXT NOT NULL, tool TEXT NOT NULL, args TEXT NOT NULL, reason TEXT NOT NULL,
  status TEXT NOT NULL, created_at TEXT NOT NULL, decided_at TEXT, decided_by TEXT
);
CREATE TABLE IF NOT EXISTS approval_votes (
  approval_id TEXT NOT NULL, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approved','rejected')), comment TEXT, at TEXT NOT NULL,
  PRIMARY KEY (approval_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_approval_votes_tenant_approval ON approval_votes(tenant_id, approval_id);
CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY, ts TEXT NOT NULL, kind TEXT NOT NULL, tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL, role TEXT, dept_id TEXT, app_id TEXT, session_id TEXT, trace_id TEXT NOT NULL,
  model TEXT, provider TEXT, tool TEXT, server_id TEXT, prompt_tokens INTEGER,
  completion_tokens INTEGER, cost_usd REAL, status TEXT NOT NULL, reason TEXT, detail TEXT
);
CREATE TABLE IF NOT EXISTS traces (
  trace_id TEXT PRIMARY KEY, session_id TEXT, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
  name TEXT NOT NULL, ts TEXT NOT NULL, input TEXT, output TEXT, prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0, model TEXT, metadata TEXT
);
CREATE TABLE IF NOT EXISTS usage (
  scope TEXT NOT NULL, scope_id TEXT NOT NULL, month TEXT NOT NULL,
  prompt_tokens INTEGER NOT NULL DEFAULT 0, completion_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0, requests INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, scope_id, month)
);
CREATE TABLE IF NOT EXISTS knowledge_docs (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, dept_id TEXT NOT NULL, title TEXT NOT NULL,
  content TEXT NOT NULL, sensitivity TEXT NOT NULL, owner_id TEXT NOT NULL, updated_at TEXT NOT NULL,
  source_type TEXT NOT NULL DEFAULT 'text', source_name TEXT, source_mime TEXT,
  source_size INTEGER, source_sha256 TEXT, source_object_key TEXT, page_count INTEGER,
  parse_quality TEXT, parse_version TEXT, chunk_count INTEGER NOT NULL DEFAULT 0,
  doc_version TEXT, effective_date TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_tenant_ts ON audit_events(tenant_id, ts);
CREATE INDEX IF NOT EXISTS idx_audit_trace ON audit_events(trace_id);
CREATE INDEX IF NOT EXISTS idx_msg_session ON messages(session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(tenant_id, user_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_docs_tenant ON knowledge_docs(tenant_id);
-- 撤权 epoch（Batch 2 / C5）：权威源。epoch 单调递增，revoked_at 只前移不后退。
CREATE TABLE IF NOT EXISTS auth_epochs (
  tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
  epoch INTEGER NOT NULL DEFAULT 1,
  revoked_at INTEGER NOT NULL DEFAULT 0,
  fingerprint TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, user_id)
);
-- 知识检索证据链（Batch 2 / C1）：服务端签发的证据记录。
-- 只存元数据与片段摘要，**不存完整正文**。
CREATE TABLE IF NOT EXISTS evidence_records (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
  session_id TEXT, run_id TEXT, tool_call_id TEXT,
  doc_id TEXT NOT NULL, doc_title TEXT, doc_sensitivity TEXT,
  content_hash TEXT NOT NULL, snippet TEXT, knowledge_version TEXT,
  scope TEXT NOT NULL,
  empty_result INTEGER, tool_error INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_evidence_session ON evidence_records(tenant_id, session_id);
CREATE INDEX IF NOT EXISTS idx_evidence_doc ON evidence_records(doc_id);
-- MCP 身份断言的防重放（Batch 2 / C4）：记录已用过的 jti。
-- 只存 jti 与过期时刻，**不存断言内容**（断言里有身份信息）。
-- expires_at 供惰性清理用 —— 写入时顺手删过期行，不需要定时任务。
CREATE TABLE IF NOT EXISTS mcp_assertion_jti (
  audience TEXT NOT NULL,
  jti TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (audience, jti)
);
CREATE INDEX IF NOT EXISTS idx_mcp_jti_expires ON mcp_assertion_jti(expires_at);
${SQLITE_WORKFLOW_SCHEMA}
${SQLITE_WORKFLOW_BUDGET_SCHEMA}
${SKILL_SQLITE_DDL}
${SKILL_TRIGGER_SQLITE_DDL}
${KNOWLEDGE_PDF_SQLITE_DDL}
${KNOWLEDGE_VERSIONS_SQLITE_DDL}
${LIBRARY_FOLLOWUPS_SQLITE_DDL}
${RUNTIME_SETTINGS_SQLITE_DDL}
`;

export class SqliteMetadataStore implements MetadataStore {
  /** 实际引擎 —— 与 `config.store.kind` 的 `metadata` 档位对应。 */
  readonly kind = 'sqlite' as const;

  private db: Database.Database;
  private readonly library: SqliteLibraryStore;

  /** 上次**自动**清理证据记录的时刻（epoch 毫秒）—— 用于节流。 */
  private lastEvidencePurgeAt?: number;

  constructor(private readonly file: string) {
    mkdirSync(dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.pragma('journal_mode = WAL');
    this.library = new SqliteLibraryStore(this.db);
  }

  async init(): Promise<void> {
    this.db.exec(SQLITE_METADATA_SCHEMA);
    this.db.exec(SQLITE_LIBRARY_SCHEMA);
    this.library.init();
    // 列表查询索引（迁移 0017 同口径）：必须在 library_items / approvals 等表建好之后执行。
    this.db.exec(LIST_INDEXES_SQLITE_DDL);
    this.db.exec(LIBRARY_ACTIVE_INDEXES_SQLITE_DDL);
    // 轻量迁移：新增列（老库兼容）。
    // 必须先查列是否存在再 ALTER：SQLite 在列已存在时抛 "duplicate column name"，
    // 直接 catch 会把其他真实错误一起吞掉，两端行为也会分裂。
    this.addColumnIfMissing('messages', 'tool_call_id', 'TEXT');
    // 缺失引用留痕列：A3 复审新增，老库必须补列，否则写入直接报「no such column」。
    this.addColumnIfMissing('workflow_runs', 'missing_refs', 'TEXT');
    // 重放来源列：人工恢复中断运行时，新运行要记住自己重放自哪条运行。
    this.addColumnIfMissing('workflow_runs', 'recovered_from', 'TEXT');
    this.addColumnIfMissing('workflow_runs', 'concurrency_token', 'TEXT');
    this.addColumnIfMissing('workflow_versions', 'last_modified_by', 'TEXT');
    // 送审时刻列：待审队列按它排序，老库补列后历史记录回落到版本创建时间。
    this.addColumnIfMissing('workflow_versions', 'submitted_at', 'TEXT');
    this.addColumnIfMissing('workflow_step_runs', 'missing_refs', 'TEXT');
    this.addColumnIfMissing('workflow_step_runs', 'llm_calls', 'INTEGER NOT NULL DEFAULT 0 CHECK (llm_calls >= 0)');
    this.addColumnIfMissing('workflow_step_runs', 'tool_calls', 'INTEGER NOT NULL DEFAULT 0 CHECK (tool_calls >= 0)');
    this.addColumnIfMissing('workflow_step_runs', 'transient_retries', 'INTEGER CHECK (transient_retries >= 0)');
    this.addColumnIfMissing('workflow_step_runs', 'repair_attempts', 'INTEGER CHECK (repair_attempts >= 0)');
    // 部门列：可见范围判定需要，老库补列后才能写 dept_id。
    this.addColumnIfMissing('workflows', 'dept_id', 'TEXT');
    // 模板来源列：装自模板的工作流要记住模板版本与来源校验和（见 12.2、12.3）。
    this.addColumnIfMissing('workflows', 'source_template_id', 'TEXT');
    this.addColumnIfMissing('workflows', 'source_template_version', 'INTEGER');
    this.addColumnIfMissing('workflows', 'source_checksum', 'TEXT');
    this.addColumnIfMissing('workflows', 'disabled_at', 'TEXT');
    this.addColumnIfMissing('workflow_runs', 'parent_run_id', 'TEXT');
    this.addColumnIfMissing('workflow_runs', 'depth', 'INTEGER NOT NULL DEFAULT 0 CHECK (depth >= 0 AND depth <= 4)');
    // 运行的应用上下文（迁移 0011 同口径；老库补列）。
    this.addColumnIfMissing('workflow_runs', 'app_id', 'TEXT');
    // 额度预留行的结算标记：结算后**保留行**并标记（重复结算、结算后同 attempt 再预留都幂等）。
    // 存量库靠这条补列（CREATE TABLE IF NOT EXISTS 不会给已有表加列）。
    this.addColumnIfMissing('workflow_budget_reservations', 'settled', 'INTEGER NOT NULL DEFAULT 0 CHECK (settled IN (0,1))');
    // 会话常驻技能：每轮自动带正文的那几张（用户钉住的）。
    this.addColumnIfMissing('sessions', 'skill_ids', "TEXT NOT NULL DEFAULT '[]'");
    // 技能应用级绑定 + 触发规则命中统计（迁移 0010 同口径；老库补列）。
    this.addColumnIfMissing('skills', 'app_ids', "TEXT NOT NULL DEFAULT '[]'");
    this.addColumnIfMissing('skill_triggers', 'hit_count', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumnIfMissing('skill_triggers', 'last_hit_at', 'TEXT');
    // 知识库 PDF 支持（见 docs/knowledge-pdf-design.md）：来源/解析元信息列（老库补列）。
    this.addColumnIfMissing('knowledge_docs', 'source_type', "TEXT NOT NULL DEFAULT 'text'");
    this.addColumnIfMissing('knowledge_docs', 'source_name', 'TEXT');
    this.addColumnIfMissing('knowledge_docs', 'source_mime', 'TEXT');
    this.addColumnIfMissing('knowledge_docs', 'source_size', 'INTEGER');
    this.addColumnIfMissing('knowledge_docs', 'source_sha256', 'TEXT');
    this.addColumnIfMissing('knowledge_docs', 'source_object_key', 'TEXT');
    // 后台 Contextual 状态（迁移 0012 同口径；老库补列）。
    this.addColumnIfMissing('knowledge_docs', 'contextual_status', 'TEXT');
    this.addColumnIfMissing('knowledge_docs', 'contextual_error', 'TEXT');
    this.addColumnIfMissing('knowledge_docs', 'contextual_updated_at', 'TEXT');
    this.addColumnIfMissing('knowledge_docs', 'page_count', 'INTEGER');
    this.addColumnIfMissing('knowledge_docs', 'parse_quality', 'TEXT');
    this.addColumnIfMissing('knowledge_docs', 'parse_version', 'TEXT');
    this.addColumnIfMissing('knowledge_docs', 'chunk_count', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumnIfMissing('knowledge_docs', 'doc_version', 'TEXT');
    this.addColumnIfMissing('knowledge_docs', 'effective_date', 'TEXT');
    // 文件版本历史（迁移 0013 同口径；老库补列）。
    this.addColumnIfMissing('library_items', 'version', 'INTEGER NOT NULL DEFAULT 1');
  }

  /**
   * 列不存在时补上；已存在则跳过。
   *
   * 表名与列名都是内部常量，不来自外部输入。
   */
  private addColumnIfMissing(table: string, column: string, type: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (columns.some((item) => item.name === column)) return;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }

  async close(): Promise<void> {
    this.db.close();
  }

  async upsertTenant(t: Tenant): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO tenants (id,name,models,tools,knowledge_bases,monthly_budget_usd,monthly_token_budget,enabled)
         VALUES (?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name, models=excluded.models, tools=excluded.tools,
           knowledge_bases=excluded.knowledge_bases, monthly_budget_usd=excluded.monthly_budget_usd,
           monthly_token_budget=excluded.monthly_token_budget, enabled=excluded.enabled`,
      )
      .run(t.id, t.name, JSON.stringify(t.models), JSON.stringify(t.tools), JSON.stringify(t.knowledgeBases), t.monthlyBudgetUsd, t.monthlyTokenBudget, t.enabled ? 1 : 0);
  }

  async getTenant(id: string): Promise<Tenant | undefined> {
    const row = this.db.prepare('SELECT * FROM tenants WHERE id=?').get(id) as any;
    if (!row) return undefined;
    return {
      id: row.id,
      name: row.name,
      models: JSON.parse(row.models),
      tools: JSON.parse(row.tools),
      knowledgeBases: JSON.parse(row.knowledge_bases),
      monthlyBudgetUsd: row.monthly_budget_usd,
      monthlyTokenBudget: row.monthly_token_budget,
      enabled: !!row.enabled,
    };
  }

  async listTenants(): Promise<Tenant[]> {
    const rows = this.db.prepare('SELECT id FROM tenants ORDER BY id').all() as any[];
    const out: Tenant[] = [];
    for (const r of rows) {
      const t = await this.getTenant(r.id);
      if (t) out.push(t);
    }
    return out;
  }

  async upsertApplication(a: Application): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO applications (id,tenant_id,name,qps_limit,per_request_token_limit,monthly_budget_usd,enabled)
         VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET tenant_id=excluded.tenant_id, name=excluded.name,
           qps_limit=excluded.qps_limit, per_request_token_limit=excluded.per_request_token_limit,
           monthly_budget_usd=excluded.monthly_budget_usd, enabled=excluded.enabled`,
      )
      .run(a.id, a.tenantId, a.name, a.qpsLimit, a.perRequestTokenLimit, a.monthlyBudgetUsd, a.enabled ? 1 : 0);
  }

  async listApplications(tenantId?: string): Promise<Application[]> {
    const rows = tenantId
      ? this.db.prepare('SELECT * FROM applications WHERE tenant_id=?').all(tenantId)
      : this.db.prepare('SELECT * FROM applications').all();
    return (rows as any[]).map((r) => ({
      id: r.id,
      tenantId: r.tenant_id,
      name: r.name,
      qpsLimit: r.qps_limit,
      perRequestTokenLimit: r.per_request_token_limit,
      monthlyBudgetUsd: r.monthly_budget_usd,
      enabled: !!r.enabled,
    }));
  }

  async deleteApplication(tenantId: string, id: string): Promise<boolean> {
    const result = this.db.prepare('DELETE FROM applications WHERE tenant_id=? AND id=?').run(tenantId, id);
    return result.changes > 0;
  }

  async countApplicationReferences(tenantId: string, appId: string): Promise<ApplicationReferenceCounts> {
    const count = (sql: string, args: unknown[]): number =>
      Number((this.db.prepare(sql).get(...args) as { n?: number } | undefined)?.n ?? 0);
    const skills = count(
      `SELECT COUNT(DISTINCT skill_id) AS n FROM skills
       WHERE EXISTS (SELECT 1 FROM json_each(skills.app_ids) WHERE json_each.value = ?)`,
      [appId],
    );
    const triggerRows = this.db
      .prepare('SELECT config_json FROM workflow_triggers WHERE tenant_id=?')
      .all(tenantId) as Array<{ config_json?: string | null }>;
    let triggers = 0;
    for (const row of triggerRows) {
      try {
        const cfg = JSON.parse(row.config_json ?? '{}') as { appId?: unknown };
        if (cfg.appId === appId) triggers += 1;
      } catch {
        // 坏 config 不会让引用检查整体失败
      }
    }
    const workflowRuns = count(
      'SELECT COUNT(*) AS n FROM workflow_runs WHERE tenant_id=? AND app_id=?',
      [tenantId, appId],
    );
    const sessions = count(
      'SELECT COUNT(*) AS n FROM sessions WHERE tenant_id=? AND app_id=?',
      [tenantId, appId],
    );
    return { skills, triggers, workflowRuns, sessions };
  }

  async upsertVirtualModel(m: VirtualModel): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO virtual_models (name,description,targets,scenarios,enabled) VALUES (?,?,?,?,?)
         ON CONFLICT(name) DO UPDATE SET description=excluded.description, targets=excluded.targets,
           scenarios=excluded.scenarios, enabled=excluded.enabled`,
      )
      .run(m.name, m.description, JSON.stringify(m.targets), JSON.stringify(m.scenarios), m.enabled ? 1 : 0);
  }

  async getVirtualModel(name: string): Promise<VirtualModel | undefined> {
    const row = this.db.prepare('SELECT * FROM virtual_models WHERE name=?').get(name) as any;
    if (!row) return undefined;
    return {
      name: row.name,
      description: row.description,
      targets: JSON.parse(row.targets),
      scenarios: JSON.parse(row.scenarios),
      enabled: !!row.enabled,
    };
  }

  async listVirtualModels(): Promise<VirtualModel[]> {
    const rows = this.db.prepare('SELECT name FROM virtual_models ORDER BY name').all() as any[];
    const out: VirtualModel[] = [];
    for (const r of rows) {
      const m = await this.getVirtualModel(r.name);
      if (m) out.push(m);
    }
    return out;
  }

  async deleteVirtualModel(name: string): Promise<boolean> {
    return this.db.prepare('DELETE FROM virtual_models WHERE name=?').run(name).changes > 0;
  }

  async upsertProviderDefinition(p: ProviderDefinition): Promise<void> {
    this.db.prepare(
      `INSERT INTO provider_definitions (name,base_url,protocol,auth_mode,accounts,enabled,created_at,updated_at,updated_by)
       VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(name) DO UPDATE SET base_url=excluded.base_url, protocol=excluded.protocol,
         auth_mode=excluded.auth_mode, accounts=excluded.accounts, enabled=excluded.enabled,
         updated_at=excluded.updated_at, updated_by=excluded.updated_by`,
    ).run(p.name, p.baseUrl, p.protocol, p.authMode, JSON.stringify(p.accounts), p.enabled ? 1 : 0, p.createdAt, p.updatedAt, p.updatedBy);
  }

  async getProviderDefinition(name: string): Promise<ProviderDefinition | undefined> {
    const row = this.db.prepare('SELECT * FROM provider_definitions WHERE name=?').get(name) as any;
    if (!row) return undefined;
    return {
      name: row.name, baseUrl: row.base_url, protocol: row.protocol, authMode: row.auth_mode,
      accounts: JSON.parse(row.accounts), enabled: !!row.enabled,
      createdAt: row.created_at, updatedAt: row.updated_at, updatedBy: row.updated_by,
    };
  }

  async listProviderDefinitions(): Promise<ProviderDefinition[]> {
    const rows = this.db.prepare('SELECT name FROM provider_definitions ORDER BY name').all() as { name: string }[];
    const result: ProviderDefinition[] = [];
    for (const row of rows) {
      const provider = await this.getProviderDefinition(row.name);
      if (provider) result.push(provider);
    }
    return result;
  }

  async deleteProviderDefinition(name: string): Promise<boolean> {
    return this.db.prepare('DELETE FROM provider_definitions WHERE name=?').run(name).changes > 0;
  }

  async upsertProviderCredential(c: ProviderCredential): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO provider_credentials (provider,secret_cipher,source,updated_at,updated_by)
         VALUES (?,?,?,?,?)
         ON CONFLICT(provider) DO UPDATE SET secret_cipher=excluded.secret_cipher,
           source=excluded.source, updated_at=excluded.updated_at, updated_by=excluded.updated_by`,
      )
      .run(c.provider, c.secretCipher, c.source, c.updatedAt, c.updatedBy);
  }

  async getProviderCredential(provider: string): Promise<ProviderCredential | undefined> {
    const row = this.db
      .prepare('SELECT * FROM provider_credentials WHERE provider=?')
      .get(provider) as any;
    if (!row) return undefined;
    return {
      provider: row.provider,
      secretCipher: row.secret_cipher,
      source: row.source,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
    };
  }

  async listProviderCredentials(): Promise<ProviderCredential[]> {
    const rows = this.db
      .prepare('SELECT provider FROM provider_credentials ORDER BY provider')
      .all() as any[];
    const out: ProviderCredential[] = [];
    for (const r of rows) {
      const c = await this.getProviderCredential(r.provider);
      if (c) out.push(c);
    }
    return out;
  }

  async deleteProviderCredential(provider: string): Promise<boolean> {
    const info = this.db.prepare('DELETE FROM provider_credentials WHERE provider=?').run(provider);
    return info.changes > 0;
  }

  async createSession(s: SessionRecord): Promise<void> {
    this.db
      .prepare('INSERT INTO sessions (id,tenant_id,user_id,title,created_at,updated_at,app_id,skill_ids) VALUES (?,?,?,?,?,?,?,?)')
      .run(s.id, s.tenantId, s.userId, s.title, s.createdAt, s.updatedAt, s.appId ?? null, JSON.stringify(s.skillIds ?? []));
  }

  async updateSession(id: string, patch: Partial<SessionRecord>): Promise<void> {
    const current = await this.getSession(id);
    if (!current) return;
    const merged = { ...current, ...patch };
    this.db
      .prepare('UPDATE sessions SET title=?, updated_at=?, app_id=?, skill_ids=? WHERE id=?')
      .run(merged.title, merged.updatedAt, merged.appId ?? null, JSON.stringify(merged.skillIds ?? []), id);
  }

  async getSession(id: string): Promise<SessionRecord | undefined> {
    const r = this.db.prepare('SELECT * FROM sessions WHERE id=?').get(id) as any;
    if (!r) return undefined;
    return {
      id: r.id,
      tenantId: r.tenant_id,
      userId: r.user_id,
      title: r.title,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      appId: r.app_id ?? undefined,
      skillIds: parseTriggerKeywords(r.skill_ids),
    };
  }

  async listSessions(tenantId: string, userId?: string): Promise<SessionRecord[]> {
    const rows = userId
      ? this.db.prepare(`SELECT ${SESSION_SELECT_COLUMNS} FROM sessions WHERE tenant_id=? AND user_id=? ORDER BY updated_at DESC`).all(tenantId, userId)
      : this.db.prepare(`SELECT ${SESSION_SELECT_COLUMNS} FROM sessions WHERE tenant_id=? ORDER BY updated_at DESC`).all(tenantId);
    return (rows as any[]).map((r) => ({
      id: r.id,
      tenantId: r.tenant_id,
      userId: r.user_id,
      title: r.title,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      appId: r.app_id ?? undefined,
      skillIds: parseTriggerKeywords(r.skill_ids),
    }));
  }

  async deleteSession(id: string): Promise<boolean> {
    return this.db.transaction(() => {
      this.db.prepare('DELETE FROM messages WHERE session_id=?').run(id);
      return this.db.prepare('DELETE FROM sessions WHERE id=?').run(id).changes > 0;
    })();
  }

  async appendMessage(m: MessageRecord): Promise<void> {
    this.db
      .prepare('INSERT INTO messages (id,session_id,role,content,created_at,tool_calls,tool_call_id,trace_id) VALUES (?,?,?,?,?,?,?,?)')
      .run(m.id, m.sessionId, m.role, m.content, m.createdAt, m.toolCalls ? JSON.stringify(m.toolCalls) : null, m.toolCallId ?? null, m.traceId ?? null);
  }

  async listMessages(sessionId: string): Promise<MessageRecord[]> {
    const rows = this.db
      .prepare(`SELECT ${MESSAGE_SELECT_COLUMNS} FROM messages WHERE session_id=? ORDER BY created_at ASC, rowid ASC`)
      .all(sessionId) as any[];
    return rows.map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      role: r.role,
      content: r.content,
      createdAt: r.created_at,
      toolCalls: r.tool_calls ? JSON.parse(r.tool_calls) : undefined,
      toolCallId: r.tool_call_id ?? undefined,
      traceId: r.trace_id ?? undefined,
    }));
  }

  async createApproval(a: ApprovalRequest): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO approvals (id,tenant_id,user_id,session_id,trace_id,tool,args,reason,status,created_at,decided_at,decided_by)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(a.id, a.tenantId, a.userId, a.sessionId, a.traceId, a.tool, packApprovalArgs(a), a.reason, a.status, a.createdAt, a.decidedAt ?? null, a.decidedBy ?? null);
  }

  async assignApprovalUsers(
    tenantId: string,
    id: string,
    userIds: string[],
  ): Promise<ApprovalAssignmentUpdateResult> {
    // `.immediate()`：**一进事务就拿写锁**，与 PG 侧的 `SELECT ... FOR UPDATE` 等价。
    //
    // 默认的 deferred 事务先取读快照、到第一次写才升级锁：
    // 这期间别的进程（gateway / agent-core / mcp-hub / worker 共用同一个库文件）
    // 只要提交过一次写，本事务升级时就抛 `SQLITE_BUSY_SNAPSHOT`
    // （busy_timeout 对它**不重试**）⇒ 整笔记票回滚 ⇒ 接口 500、这一票丢失。
    return this.db.transaction((): ApprovalAssignmentUpdateResult => {
      const row = this.db.prepare('SELECT * FROM approvals WHERE id=? AND tenant_id=?').get(id, tenantId) as any;
      if (!row) return { ok: false, reason: 'not_found' };
      if (row.status !== 'pending') return { ok: false, reason: 'not_pending' };
      const unpacked = unpackApprovalArgs(row.args);
      const assignment = approvalAssignmentOf(unpacked);
      if (!assignment) return { ok: false, reason: 'assignment_missing' };
      if (assignment.mode !== 'all') return { ok: false, reason: 'not_all_mode' };
      if (assignment.userIds.length > 0) return { ok: false, reason: 'already_assigned' };
      const assigned = [...new Set(userIds)];
      if (row.user_id && assigned.includes(row.user_id)) return { ok: false, reason: 'assignee_is_applicant' };
      const rawAssignment = unpacked.args.assignment as Record<string, unknown>;
      const args = {
        ...unpacked.args,
        assignment: { ...rawAssignment, userIds: assigned },
      };
      this.db.prepare('UPDATE approvals SET args=? WHERE id=? AND tenant_id=? AND status=?').run(
        packApprovalArgs({
          args,
          identityScope: unpacked.identityScope,
          authorizationEpoch: unpacked.authorizationEpoch,
        }),
        id, tenantId, 'pending',
      );
      return { ok: true };
    }).immediate();
  }

  async transitionApproval(
    id: string,
    tenantId: string,
    fromStatus: ApprovalRequest['status'],
    patch: Partial<ApprovalRequest>,
  ): Promise<boolean> {
    const cur = await this.getApproval(id);
    if (!cur || cur.tenantId !== tenantId || cur.status !== fromStatus) return false;
    const m = { ...cur, ...patch };
    // **只改状态三列，不重写 args**：args 里是指派配置（补派会写它），
    // 这里若是无锁的读-改-写整行，并发补派的结果会被旧快照覆盖掉。
    const result = this.db
      .prepare('UPDATE approvals SET status=?, decided_at=?, decided_by=? WHERE id=? AND tenant_id=? AND status=?')
      .run(m.status, m.decidedAt ?? null, m.decidedBy ?? null, id, tenantId, fromStatus);
    return result.changes === 1;
  }

  async appendApprovalVote(tenantId: string, approvalId: string, vote: WorkflowApprovalVote): Promise<boolean> {
    const result = this.db.prepare(
      'INSERT OR IGNORE INTO approval_votes (approval_id,tenant_id,user_id,decision,comment,at) VALUES (?,?,?,?,?,?)',
    ).run(approvalId, tenantId, vote.userId, vote.decision, vote.comment ?? null, vote.at);
    return result.changes === 1;
  }

  async recordApprovalVoteAndTransition(
    tenantId: string,
    id: string,
    fromStatus: ApprovalRequest['status'],
    vote: WorkflowApprovalVote,
    decision: { decidedBy: string; decidedAt: string },
  ): Promise<{ recorded: boolean; transitioned: boolean }> {
    // `.immediate()`：**一进事务就拿写锁**，与 PG 侧的 `SELECT ... FOR UPDATE` 等价。
    //
    // 默认的 deferred 事务先取读快照、到第一次写才升级锁：
    // 这期间别的进程（gateway / agent-core / mcp-hub / worker 共用同一个库文件）
    // 只要提交过一次写，本事务升级时就抛 `SQLITE_BUSY_SNAPSHOT`
    // （busy_timeout 对它**不重试**）⇒ 整笔记票回滚 ⇒ 接口 500、这一票丢失。
    return this.db.transaction(() => {
      const row = this.db.prepare('SELECT * FROM approvals WHERE id=? AND tenant_id=?').get(id, tenantId) as any;
      if (!row) return { recorded: false, transitioned: false };
      if (row.status !== fromStatus) return { recorded: true, transitioned: false };
      const unpacked = unpackApprovalArgs(row.args);
      const assignment = approvalAssignmentOf(unpacked);
      if (assignment?.mode === 'all' && assignment.userIds.length === 0) {
        throw new Error('会签审批缺少具名审批人，不能记票');
      }
      const inserted = this.db.prepare(
        'INSERT OR IGNORE INTO approval_votes (approval_id,tenant_id,user_id,decision,comment,at) VALUES (?,?,?,?,?,?)',
      ).run(id, tenantId, vote.userId, vote.decision, vote.comment ?? null, vote.at);
      if (inserted.changes !== 1) return { recorded: false, transitioned: false };
      const approvedCount = (this.db.prepare(
        "SELECT COUNT(DISTINCT user_id) AS count FROM approval_votes WHERE approval_id=? AND decision='approved'",
      ).get(id) as { count: number }).count;
      const required = assignment?.requiredApprovals ?? 1;
      const finalStatus = vote.decision === 'rejected' || approvedCount >= required ? vote.decision : 'pending';
      const updated = this.db.prepare(
        'UPDATE approvals SET status=?, decided_at=?, decided_by=? WHERE id=? AND tenant_id=? AND status=?',
      ).run(
        finalStatus,
        finalStatus === 'pending' ? null : decision.decidedAt,
        finalStatus === 'pending' ? null : decision.decidedBy,
        id, tenantId, fromStatus,
      );
      if (updated.changes !== 1) throw new Error('审批状态迁移冲突，记票已回滚');
      return { recorded: true, transitioned: true };
    }).immediate();
  }

  async listApprovalVotes(approvalId: string): Promise<WorkflowApprovalVote[]> {
    const rows = this.db.prepare('SELECT user_id,decision,comment,at FROM approval_votes WHERE approval_id=? ORDER BY at,user_id').all(approvalId) as any[];
    return rows.map((row) => ({ userId: row.user_id, decision: row.decision, comment: row.comment ?? undefined, at: row.at }));
  }

  async getApproval(id: string): Promise<ApprovalRequest | undefined> {
    const r = this.db.prepare(`SELECT ${APPROVAL_SELECT_COLUMNS} FROM approvals WHERE id=?`).get(id) as any;
    if (!r) return undefined;
    return approvalFromRow(r, await this.listApprovalVotes(id));
  }

  async pendingApprovalStats(): Promise<{ pending: number; oldestCreatedAt?: string }> {
    const row = this.db
      .prepare("SELECT COUNT(*) AS pending, MIN(created_at) AS oldest FROM approvals WHERE status='pending'")
      .get() as { pending: number | bigint; oldest: string | null } | undefined;
    return {
      pending: Number(row?.pending ?? 0),
      ...(row?.oldest ? { oldestCreatedAt: String(row.oldest) } : {}),
    };
  }

  async listApprovals(filter: {
    tenantId?: string;
    status?: string;
    userId?: string;
    access?: { userId: string; roles: string[] };
    limit?: number;
    cursor?: string;
  }): Promise<ApprovalRequest[]> {
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.tenantId) { where.push('tenant_id=?'); args.push(filter.tenantId); }
    if (filter.status) { where.push('status=?'); args.push(filter.status); }
    if (filter.userId) { where.push('user_id=?'); args.push(filter.userId); }
    if (filter.access) {
      // 审批 args 列有**两种格式**（见 packApprovalArgs）：
      //   旧：直接是业务 args（`{"assignment":{...}}`）；
      //   新：`{"__v":2,"args":{"assignment":{...}},"identityScope":...,"authorizationEpoch":...}`。
      // **工作流审批单一律是新格式**（HITL 写入时带 identityScope）。
      //
      // 可见性判定必须**先解包**再取 assignment：只查旧路径的话，新格式记录
      // 因为「$.assignment 不存在」会命中「无指派 ⇒ 全部可见」那一支，
      // 过滤对工作流审批单整体失效（谁都能看见别人被指派的审批单内容）。
      const eff = `CASE WHEN json_type(args,'$.args')='object' THEN json_extract(args,'$.args') ELSE args END`;
      const usersExpr = `CASE WHEN json_type(${eff},'$.assignment.userIds')='array'
        THEN json_extract(${eff},'$.assignment.userIds') ELSE '[]' END`;
      const rolesExpr = `CASE WHEN json_type(${eff},'$.assignment.roles')='array'
        THEN json_extract(${eff},'$.assignment.roles') ELSE '[]' END`;
      const hasUsers = `(json_type(${eff},'$.assignment.userIds')='array' AND json_array_length(${usersExpr})>0)`;
      const hasRoles = `(json_type(${eff},'$.assignment.roles')='array' AND json_array_length(${rolesExpr})>0)`;
      const named = `EXISTS (SELECT 1 FROM json_each(${usersExpr}) WHERE value=?)`;
      const roleValues = [...new Set(filter.access.roles)];
      const roleMatched = roleValues.length > 0
        ? `EXISTS (SELECT 1 FROM json_each(${rolesExpr}) WHERE value IN (${roleValues.map(() => '?').join(',')}))`
        : '0';
      where.push(`(
        json_type(${eff},'$.assignment') IS NULL OR json_type(${eff},'$.assignment')='null'
        OR (json_extract(${eff},'$.assignment.mode')='all' AND (NOT ${hasUsers} OR ${named}))
        OR (COALESCE(json_extract(${eff},'$.assignment.mode'),'any')<>'all'
          AND ((NOT ${hasUsers} AND NOT ${hasRoles}) OR ${named} OR ${roleMatched}))
      )`);
      args.push(filter.access.userId, filter.access.userId, ...roleValues);
    }
    const cursor = parseWorkflowCursor(filter.cursor);
    if (cursor) {
      args.push(cursor.sortKey, cursor.id);
      where.push('(created_at, id) < (?, ?)');
    }
    const limit = filter.limit ?? 200;
    if (!Number.isInteger(limit) || limit < 1 || limit > 201) throw new TypeError('审批列表 limit 必须是 1–201 的整数');
    args.push(limit);
    const sql = `SELECT ${APPROVAL_SELECT_COLUMNS} FROM approvals ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY created_at DESC, id DESC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...args) as any[];
    if (rows.length === 0) return [];
    // 批量取票：避免 N 条审批发 N 次 `getApproval` + N 次票查询（2N+1 次查询 → 2 次）。
    const ids = rows.map((r) => String(r.id));
    const placeholders = ids.map(() => '?').join(',');
    const voteRows = this.db
      .prepare(`SELECT approval_id, user_id, decision, comment, at FROM approval_votes
        WHERE approval_id IN (${placeholders}) ORDER BY at, user_id`)
      .all(...ids) as any[];
    const votesByApproval = new Map<string, WorkflowApprovalVote[]>();
    for (const v of voteRows) {
      const approvalId = String(v.approval_id);
      const list = votesByApproval.get(approvalId) ?? [];
      list.push({ userId: v.user_id, decision: v.decision, comment: v.comment ?? undefined, at: v.at });
      votesByApproval.set(approvalId, list);
    }
    return rows.map((r) => approvalFromRow(r, votesByApproval.get(String(r.id)) ?? []));
  }

  async appendAudit(e: AuditEvent): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO audit_events (id,ts,kind,tenant_id,user_id,role,dept_id,app_id,session_id,trace_id,
          model,provider,tool,server_id,prompt_tokens,completion_tokens,cost_usd,status,reason,detail)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        e.id, e.ts, e.kind, e.tenantId, e.userId, e.role ?? null, e.deptId ?? null, e.appId ?? null,
        e.sessionId ?? null, e.traceId, e.model ?? null, e.provider ?? null, e.tool ?? null,
        e.serverId ?? null, e.promptTokens ?? null, e.completionTokens ?? null, e.costUsd ?? null,
        e.status, e.reason ?? null, e.detail ? JSON.stringify(e.detail) : null,
      );
  }

  async listAudit(filter: AuditListFilter): Promise<AuditEvent[]> {
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.tenantId) { where.push('tenant_id=?'); args.push(filter.tenantId); }
    if (filter.kind) { where.push('kind=?'); args.push(filter.kind); }
    if (filter.userId) { where.push('user_id=?'); args.push(filter.userId); }
    if (filter.status) { where.push('status=?'); args.push(filter.status); }
    if (filter.tool) { where.push('tool=?'); args.push(filter.tool); }
    if (filter.model) { where.push('model=?'); args.push(filter.model); }
    if (filter.appId) { where.push('app_id=?'); args.push(filter.appId); }
    if (filter.reason) { where.push('reason=?'); args.push(filter.reason); }
    // 时间区间按 ts 过滤（闭区间）。ts 存的是 ISO 字符串，字典序即时间序。
    if (filter.from) { where.push('ts>=?'); args.push(filter.from); }
    if (filter.to) { where.push('ts<=?'); args.push(filter.to); }
    // 按 Trace 过滤：还原一次调用链时直接命中，不再受单页条数限制
    if (filter.traceId) { where.push('trace_id=?'); args.push(filter.traceId); }
    // 游标：取 (ts,id) 之后 —— ts 更小，或 ts 相同且 id 更小（倒序排列）
    if (filter.cursor) {
      where.push('(ts < ? OR (ts = ? AND id < ?))');
      args.push(filter.cursor.ts, filter.cursor.ts, filter.cursor.id);
    }
    const limit = clampAuditLimit(filter.limit);
    const sql = `SELECT id, ts, kind, tenant_id, user_id, role, dept_id, app_id, session_id, trace_id,
      model, provider, tool, server_id, prompt_tokens, completion_tokens, cost_usd, status, reason, detail
      FROM audit_events ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ts DESC, id DESC LIMIT ${limit}`;
    const rows = this.db.prepare(sql).all(...args) as any[];
    return rows.map((r) => ({
      id: r.id,
      ts: r.ts,
      kind: r.kind,
      tenantId: r.tenant_id,
      userId: r.user_id,
      role: r.role ?? undefined,
      deptId: r.dept_id ?? undefined,
      appId: r.app_id ?? undefined,
      sessionId: r.session_id ?? undefined,
      traceId: r.trace_id,
      model: r.model ?? undefined,
      provider: r.provider ?? undefined,
      tool: r.tool ?? undefined,
      serverId: r.server_id ?? undefined,
      promptTokens: r.prompt_tokens ?? undefined,
      completionTokens: r.completion_tokens ?? undefined,
      costUsd: r.cost_usd ?? undefined,
      status: r.status,
      reason: r.reason ?? undefined,
      detail: r.detail ? JSON.parse(r.detail) : undefined,
    }));
  }

  async sumAuditCostsByTrace(tenantId: string, traceIds: string[]): Promise<Record<string, number>> {
    if (traceIds.length === 0) return {};
    const placeholders = traceIds.map(() => '?').join(',');
    const rows = this.db.prepare(
      `SELECT trace_id, SUM(cost_usd) AS cost_usd FROM audit_events
       WHERE tenant_id=? AND trace_id IN (${placeholders}) GROUP BY trace_id`,
    ).all(tenantId, ...traceIds) as Array<{ trace_id: string; cost_usd: number | null }>;
    return Object.fromEntries(rows.map((row) => [row.trace_id, Number(row.cost_usd ?? 0)]));
  }

  async appendTrace(t: TraceRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO traces (trace_id,session_id,tenant_id,user_id,name,ts,input,output,prompt_tokens,completion_tokens,cost_usd,model,metadata)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(trace_id) DO UPDATE SET output=excluded.output, prompt_tokens=excluded.prompt_tokens,
           completion_tokens=excluded.completion_tokens, cost_usd=excluded.cost_usd`,
      )
      .run(t.traceId, t.sessionId ?? null, t.tenantId, t.userId, t.name, t.ts, t.input ? JSON.stringify(t.input) : null, t.output ? JSON.stringify(t.output) : null, t.promptTokens, t.completionTokens, t.costUsd, t.model ?? null, JSON.stringify(t.metadata ?? {}));
  }

  async listTraces(filter: {
    tenantId?: string;
    limit?: number;
    traceId?: string;
    cursor?: { ts: string; traceId: string };
  }): Promise<TraceRecord[]> {
    // 口径与审计列表一致：非数字回落默认、负数归零（SQLite 负数 LIMIT = 不限制）、上限 1000
    const limit = clampAuditLimit(filter.limit);
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.tenantId) { where.push('tenant_id=?'); args.push(filter.tenantId); }
    if (filter.traceId) { where.push('trace_id=?'); args.push(filter.traceId); }
    // 游标：取 (ts, trace_id) 之后 —— ts 更小，或 ts 相同且 trace_id 更小（倒序排列）
    if (filter.cursor) {
      where.push('(ts < ? OR (ts = ? AND trace_id < ?))');
      args.push(filter.cursor.ts, filter.cursor.ts, filter.cursor.traceId);
    }
    const sql = `SELECT trace_id, session_id, tenant_id, user_id, name, ts, input, output, prompt_tokens, completion_tokens, cost_usd, model, metadata
      FROM traces ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ts DESC, trace_id DESC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...args, limit) as any[];
    return rows.map((r) => ({
      traceId: r.trace_id,
      sessionId: r.session_id ?? undefined,
      tenantId: r.tenant_id,
      userId: r.user_id,
      name: r.name,
      ts: r.ts,
      input: r.input ? JSON.parse(r.input) : undefined,
      output: r.output ? JSON.parse(r.output) : undefined,
      promptTokens: r.prompt_tokens,
      completionTokens: r.completion_tokens,
      costUsd: r.cost_usd,
      model: r.model ?? undefined,
      metadata: r.metadata ? JSON.parse(r.metadata) : undefined,
    }));
  }

  async addUsage(u: UsageRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO usage (scope,scope_id,month,prompt_tokens,completion_tokens,cost_usd,requests)
         VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(scope,scope_id,month) DO UPDATE SET
           prompt_tokens = prompt_tokens + excluded.prompt_tokens,
           completion_tokens = completion_tokens + excluded.completion_tokens,
           cost_usd = cost_usd + excluded.cost_usd,
           requests = requests + excluded.requests`,
      )
      .run(u.scope, u.scopeId, u.month, u.promptTokens, u.completionTokens, u.costUsd, u.requests);
  }

  async getUsage(scope: 'platform' | 'tenant' | 'app', scopeId: string, month: string): Promise<UsageRecord> {
    const r = this.db
      .prepare('SELECT * FROM usage WHERE scope=? AND scope_id=? AND month=?')
      .get(scope, scopeId, month) as any;
    if (!r) return { scope, scopeId, month, promptTokens: 0, completionTokens: 0, costUsd: 0, requests: 0 };
    return {
      scope: r.scope,
      scopeId: r.scope_id,
      month: r.month,
      promptTokens: r.prompt_tokens,
      completionTokens: r.completion_tokens,
      costUsd: r.cost_usd,
      requests: r.requests,
    };
  }

  async upsertWorkflow(record: WorkflowRecord, actor?: WorkflowActor): Promise<boolean> {
    // 可见性取值域先在应用层校验：CHECK 只作最后兜底，两端错误类型与文案必须一致。
    assertWorkflowVisibility(record.visibility);
    // 所有者**从调用者身份取**，不认客户端传入的 ownerId（见 9.1）。
    const ownerId = resolveWorkflowOwnerId(record, actor);
    // 部门归属：省略即保留库中原值（更新路径），新建时才要求明确归属。
    // 先分清新建还是更新：省略 deptId 且为部门可见 → 新建时拒绝（多部门必须显式选择），
    // 更新时保留原值 —— 否则一次「只改名字」的更新会把部门归属清空，
    // visibility=department 的工作流随即对所有者与整个部门同时消失。
    const existing = await this.getWorkflow(record.tenantId, record.id, undefined, { includeDeleted: true });
    const department = resolveWorkflowDepartment(record, actor, {
      updating: Boolean(existing),
      existingDeptId: existing?.deptId ?? null,
    });
    if (!department.allowed) return false;
    // 模板来源：调用方给了才覆盖，否则保留库中原值 ——
    // 一次「只改名字」的更新不该把「这个流程装自某模板」的来源标记抹掉。
    const sourceTemplateId = record.sourceTemplateId !== undefined
      ? record.sourceTemplateId
      : existing?.sourceTemplateId ?? null;
    const sourceTemplateVersion = record.sourceTemplateVersion !== undefined
      ? record.sourceTemplateVersion
      : existing?.sourceTemplateVersion ?? null;
    const sourceChecksum = record.sourceChecksum !== undefined
      ? record.sourceChecksum
      : existing?.sourceChecksum ?? null;
    const args: unknown[] = [
      record.id, record.tenantId, ownerId, department.deptId ?? null, record.name, record.description ?? null,
      record.visibility, record.currentDraftVersion ?? null, record.latestPublishedVersion ?? null,
      sourceTemplateId, sourceTemplateVersion, sourceChecksum,
      normalizeTimestamp(record.createdAt), normalizeTimestamp(record.updatedAt),
      record.deletedAt === undefined ? null : normalizeTimestamp(record.deletedAt),
      // 显式提供了部门归属才覆盖，否则保留库中原值。
      department.provided ? 1 : 0,
    ];
    const where = ['workflows.tenant_id=excluded.tenant_id', 'workflows.deleted_at IS NULL'];
    // 所有权判定必须在 SQL 层生效：非管理员只能改写自己拥有的工作流。
    // owner_id 本身不参与更新 —— 创建后不可变，否则所有权可以被悄悄夺走。
    if (actor && !actor.isAdmin) {
      where.push('workflows.owner_id=?');
      args.push(actor.userId);
    }
    const result = this.db.prepare(
      `INSERT INTO workflows (id,tenant_id,owner_id,dept_id,name,description,visibility,current_draft_version,
         latest_published_version,source_template_id,source_template_version,source_checksum,
         created_at,updated_at,deleted_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET
         dept_id=CASE WHEN ? THEN excluded.dept_id ELSE workflows.dept_id END,
         name=excluded.name,
         description=excluded.description, visibility=excluded.visibility,
         current_draft_version=CASE
           WHEN excluded.current_draft_version IS NULL THEN workflows.current_draft_version
           WHEN COALESCE(workflows.current_draft_version,0) >= excluded.current_draft_version
             THEN workflows.current_draft_version
           ELSE excluded.current_draft_version END,
         latest_published_version=CASE
           WHEN excluded.latest_published_version IS NULL THEN workflows.latest_published_version
           WHEN COALESCE(workflows.latest_published_version,0) >= excluded.latest_published_version
             THEN workflows.latest_published_version
           ELSE excluded.latest_published_version END,
         source_template_id=excluded.source_template_id,
         source_template_version=excluded.source_template_version,
         source_checksum=excluded.source_checksum,
         updated_at=excluded.updated_at,
         deleted_at=excluded.deleted_at
       WHERE ${where.join(' AND ')}`,
    ).run(...args);
    return result.changes === 1;
  }

  async getWorkflow(
    tenantId: string,
    id: string,
    actor?: WorkflowActor,
    options?: { includeDeleted?: boolean },
  ): Promise<WorkflowRecord | undefined> {
    const where = ['id=?', 'tenant_id=?'];
    const args: unknown[] = [id, tenantId];
    // 单条读与列表读口径一致：软删除的工作流默认读不到（列表默认也过滤 deleted_at）。
    // includeDeleted 用于内部判断「这一行是否存在」，以及 API 层展示已删除记录。
    if (!options?.includeDeleted) where.push('deleted_at IS NULL');
    // 可见范围谓词由共享实现生成，保证两端同构；省略 actor = 平台内部可信访问。
    where.push(...buildWorkflowVisibilityWhere({ actor }, (value) => {
      args.push(value);
      return '?';
    }));
    const row = this.db.prepare(`SELECT * FROM workflows WHERE ${where.join(' AND ')}`).get(...args);
    return row ? mapWorkflowRow(row) : undefined;
  }

  async listWorkflowReviewQueue(filter: {
    tenantId: string;
    actor?: WorkflowActor;
    limit?: number;
    cursor?: string;
  }): Promise<WorkflowReviewQueueItem[]> {
    const where = [
      'w.tenant_id=?',
      'w.deleted_at IS NULL',
      // 只看**当前草稿版本**处于审核中的工作流
      "v.status='in_review'",
    ];
    const args: unknown[] = [filter.tenantId];
    where.push(...buildWorkflowVisibilityWhere(filter, (value) => {
      args.push(value);
      return '?';
    }, 'w'));
    const cursor = parseWorkflowCursor(filter.cursor);
    if (cursor) {
      // 游标条件必须与 ORDER BY 用同一个表达式，否则翻页会漏条目或重复。
      where.push('(COALESCE(v.submitted_at, v.created_at), w.id) < (?, ?)');
      args.push(cursor.sortKey, cursor.id);
    }
    args.push(resolveWorkflowListLimit(filter.limit));
    const rows = this.db.prepare(
      `SELECT w.id, w.name, w.owner_id, v.version, v.created_by, v.last_modified_by, v.submitted_at, v.created_at
       FROM workflows w
       JOIN workflow_versions v ON v.workflow_id = w.id AND v.version = w.current_draft_version
       WHERE ${where.join(' AND ')}
       ORDER BY COALESCE(v.submitted_at, v.created_at) DESC, w.id DESC LIMIT ?`,
    ).all(...args) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      workflowId: row.id as string,
      name: row.name as string,
      ownerId: row.owner_id as string,
      version: row.version as number,
      createdBy: row.created_by as string,
      lastModifiedBy: (row.last_modified_by ?? undefined) as string | undefined,
      // 送审时刻优先；老库没有该列时回落到版本创建时间。
      submittedAt: normalizeTimestamp(String(row.submitted_at ?? row.created_at)),
    }));
  }

  async listWorkflows(filter: {
    tenantId: string;
    actor?: WorkflowActor;
    ownerId?: string;
    includeDeleted?: boolean;
    visibility?: WorkflowVisibility[];
    limit?: number;
    cursor?: string;
  }): Promise<WorkflowRecord[]> {
    const where = ['tenant_id=?'];
    const args: unknown[] = [filter.tenantId];
    // ownerId 退化为纯 owner 过滤：不再承担授权语义（可见范围只看 actor）。
    if (filter.ownerId) { where.push('owner_id=?'); args.push(filter.ownerId); }
    if (!filter.includeDeleted) where.push('deleted_at IS NULL');
    // 可见范围谓词由共享实现生成，保证两端同构。
    where.push(...buildWorkflowVisibilityWhere(filter, (value) => {
      args.push(value);
      return '?';
    }));
    const cursor = parseWorkflowCursor(filter.cursor);
    if (cursor) {
      where.push('(updated_at, id) < (?, ?)');
      args.push(cursor.sortKey, cursor.id);
    }
    args.push(resolveWorkflowListLimit(filter.limit));
    const rows = this.db.prepare(
      `SELECT ${WORKFLOW_SELECT_COLUMNS} FROM workflows WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id DESC LIMIT ?`,
    ).all(...args);
    return rows.map(mapWorkflowRow);
  }

  async deleteWorkflow(tenantId: string, id: string, deletedAt: string, actor?: WorkflowActor): Promise<boolean> {
    const stamp = normalizeTimestamp(deletedAt);
    const where = ['id=?', 'tenant_id=?', 'deleted_at IS NULL'];
    const args: unknown[] = [id, tenantId];
    // 删除也是「编辑」：只有所有者或管理员可以删（见 3.2）。
    // 省略 actor = 平台内部可信操作。
    if (actor && !actor.isAdmin) {
      where.push('owner_id=?');
      args.push(actor.userId);
    }
    const result = this.db.prepare(
      `UPDATE workflows SET deleted_at=?, updated_at=? WHERE ${where.join(' AND ')}`,
    ).run(stamp, stamp, ...args);
    return result.changes === 1;
  }

  async upsertWorkflowVersion(record: WorkflowVersionRecord, actor?: WorkflowActor): Promise<boolean> {
    return this.writeWorkflowVersion(record, actor, false);
  }

  async insertWorkflowVersion(record: WorkflowVersionRecord, actor?: WorkflowActor): Promise<boolean> {
    return this.writeWorkflowVersion(record, actor, true);
  }

  private async writeWorkflowVersion(
    record: WorkflowVersionRecord,
    actor: WorkflowActor | undefined,
    insertOnly: boolean,
  ): Promise<boolean> {
    const workflow = await this.getWorkflow(record.tenantId, record.workflowId);
    if (!workflow || workflow.deletedAt) return false;
    // 所有权判定：只有该工作流的所有者或管理员能改草稿（见 3.2）。
    if (!canManageWorkflow(workflow, actor)) return false;
    assertWorkflowVersionStatus(record.status);
    assertWorkflowVersionNumber(record.version);
    // 普通 upsert 只能写草稿态：in_review / published 既不能被改写，也不能被直接写入，
    // 否则可以绕过审核通道把未审核的定义直接置为已发布（见 9.2）。
    if (record.status !== 'draft' && record.status !== 'rejected') return false;
    // 版本号必须单调递增（见 10.1）：新版本号要大于该工作流已有的最大版本号。
    // 客户端指定版本号不能用来插空或回退，否则版本顺序与「当前草稿」指针都会失真。
    if (!this.isWorkflowVersionMonotonic(record.tenantId, record.workflowId, record.version)) return false;
    // 普通 upsert **不写审核 / 发布留痕字段**：那些字段只由审核通道写，
    // 否则可以伪造「已审核」证据，或把真实的驳回意见抹掉（见 9.2）。
    // created_by 是**最初作者**，创建后不变；last_modified_by 记**最后改动内容的人** ——
    // 「禁止自审」要同时看这两列，只看 created_by 会被管理员覆盖内容后自审自发绕过。
    const conflict = insertOnly
      ? 'ON CONFLICT(workflow_id,version) DO NOTHING'
      : `ON CONFLICT(workflow_id,version) DO UPDATE SET definition_json=excluded.definition_json,
           checksum=excluded.checksum, status=excluded.status,
           last_modified_by=COALESCE(excluded.last_modified_by, workflow_versions.last_modified_by)
         WHERE workflow_versions.tenant_id=excluded.tenant_id
           AND workflow_versions.status IN ('draft','rejected')
           AND excluded.status IN ('draft','rejected')`;
    const result = this.db.prepare(
      `INSERT INTO workflow_versions (workflow_id,version,tenant_id,definition_json,checksum,status,
         created_by,created_at,last_modified_by)
       VALUES (?,?,?,?,?,?,?,?,?) ${conflict}`,
    ).run(
      record.workflowId, record.version, record.tenantId, requireJsonField(record.definition, '工作流定义'), record.checksum,
      record.status, actor?.userId ?? record.createdBy, normalizeTimestamp(record.createdAt),
      // 没有已认证身份时留空：平台内部写入不冒充具体的人，判定时按 created_by 兜底。
      actor?.userId ?? null,
    );
    if (result.changes !== 1) return false;
    // 「当前草稿版本」指针由存储层维护（取大语义，调用方也可以显式推高）。
    this.bumpWorkflowVersionPointer(record.tenantId, record.workflowId, 'current_draft_version', record.version);
    return true;
  }

  /**
   * 版本号是否满足单调递增。
   *
   * 已存在的版本号视为「更新这一版」，允许；新版本号必须大于该工作流已有的最大版本号。
   */
  private isWorkflowVersionMonotonic(tenantId: string, workflowId: string, version: number): boolean {
    const existing = this.db.prepare(
      `SELECT 1 FROM workflow_versions WHERE workflow_id=? AND tenant_id=? AND version=?`,
    ).get(workflowId, tenantId, version);
    if (existing) return true;
    const maxRow = this.db.prepare(
      `SELECT MAX(version) AS max_version FROM workflow_versions WHERE workflow_id=? AND tenant_id=?`,
    ).get(workflowId, tenantId) as { max_version?: number | null } | undefined;
    return version > Number(maxRow?.max_version ?? 0);
  }

  /**
   * 把工作流的版本指针推到不小于给定版本号。
   *
   * 指针只增不减：调用方也可能通过 upsertWorkflow 传版本号，两边都按「取大」收敛，
   * 谁都不会把指针写回去。不动 updated_at —— 指针变化不应该让工作流在列表里
   * 重新排序、扰动 keyset 游标。
   */
  private bumpWorkflowVersionPointer(
    tenantId: string,
    workflowId: string,
    // 取值只来自下面两个字面量，不接受外部输入。
    column: 'current_draft_version' | 'latest_published_version',
    version: number,
  ): void {
    this.db.prepare(
      `UPDATE workflows SET ${column}=CASE
         WHEN COALESCE(${column},0) >= ? THEN ${column}
         ELSE ? END
       WHERE id=? AND tenant_id=? AND deleted_at IS NULL`,
    ).run(version, version, workflowId, tenantId);
  }

  async submitWorkflowVersionForReview(
    tenantId: string,
    workflowId: string,
    version: number,
    actor?: WorkflowActor,
    at?: string,
  ): Promise<boolean> {
    // 草稿 → 审核中：只改状态与送审时刻，审核与发布字段留空，审核留痕由审核通道完成。
    // 提交审核是「提交自己的草稿」：只有所有者或管理员能做（见 3.2）。
    // 软删除是终态：已删除的工作流不再进入审核流（getWorkflow 默认过滤软删除）。
    const workflow = await this.getWorkflow(tenantId, workflowId);
    if (!workflow || workflow.deletedAt || !canManageWorkflow(workflow, actor)) return false;
    // 管理员自己维护的草稿走直接发布，不能进入审核流后自审。
    if (actor?.isAdmin && workflow.ownerId === actor.userId) return false;
    // 送审时刻与状态迁移写在同一条 UPDATE 里：不存在「已是审核中但没有送审时刻」的中间态。
    const result = this.db.prepare(
      `UPDATE workflow_versions SET status='in_review', submitted_at=?
       WHERE workflow_id=? AND version=? AND tenant_id=? AND status='draft'`,
    ).run(normalizeTimestamp(at ?? new Date().toISOString()), workflowId, version, tenantId);
    return result.changes === 1;
  }

  async rejectWorkflowVersion(
    tenantId: string,
    workflowId: string,
    version: number,
    review: { reviewer: string; comment: string; at: string },
    actor?: WorkflowActor,
  ): Promise<boolean> {
    // 审核与发布是管理员专属动作（见 10.1）。
    if (!canReviewWorkflow(actor)) return false;
    const reviewer = actor?.userId ?? review.reviewer;
    const where = [
      'workflow_id=?', 'version=?', 'tenant_id=?', "status='in_review'",
      // 软删除是终态：已删除的工作流不再接受审核。
      buildWorkflowNotDeletedCondition(),
    ];
    const args: unknown[] = [reviewer, normalizeTimestamp(review.at), review.comment, workflowId, version, tenantId];
    if (actor) {
      // 禁止自审：审核人不能是作者，也不能是最后改动内容的人。
      where.push(buildWorkflowSelfReviewCondition((value) => {
        args.push(value);
        return '?';
      }, actor.userId));
    }
    const result = this.db.prepare(
      `UPDATE workflow_versions SET status='rejected', reviewed_by=?, reviewed_at=?, review_comment=?
       WHERE ${where.join(' AND ')}`,
    ).run(...args);
    return result.changes === 1;
  }

  async publishWorkflowVersion(
    tenantId: string,
    workflowId: string,
    version: number,
    publish: { reviewer: string; at: string },
    actor?: WorkflowActor,
  ): Promise<boolean> {
    // 发布是管理员专属动作（见 10.1）。
    if (!canReviewWorkflow(actor)) return false;
    const reviewer = actor?.userId ?? publish.reviewer;
    const at = normalizeTimestamp(publish.at);
    const where = [
      'workflow_id=?', 'version=?', 'tenant_id=?',
      // 软删除是终态：已删除的工作流不再接受发布。
      buildWorkflowNotDeletedCondition(),
    ];
    const args: unknown[] = [reviewer, at, reviewer, at, workflowId, version, tenantId];
    if (actor) {
      // 审核流禁止作者自审；直接发布仅限管理员自己所有的工作流。
      where.push(buildWorkflowPublishBranchCondition((value) => {
        args.push(value);
        return '?';
      }, actor.userId));
    } else {
      // 平台内部发布（省略 actor）：允许审核流与草稿直发两种来源。
      where.push("status IN ('in_review','draft')");
    }
    const result = this.db.prepare(
      // 直发（draft）**不写审核留痕**：reviewed_by 是审核信息，直发没有审核人可写。
      // 写成发布人等于伪造「已审核」证据，事后无法区分「经审核发布」与「直接发布」。
      `UPDATE workflow_versions SET status='published',
         reviewed_by=CASE WHEN status='in_review' THEN ? ELSE NULL END,
         reviewed_at=CASE WHEN status='in_review' THEN ? ELSE NULL END,
         published_by=?, published_at=?
       WHERE ${where.join(' AND ')}`,
    ).run(...args);
    if (result.changes !== 1) return false;
    this.bumpWorkflowVersionPointer(tenantId, workflowId, 'latest_published_version', version);
    return true;
  }

  async getWorkflowVersion(
    tenantId: string,
    workflowId: string,
    version: number,
    actor?: WorkflowActor,
  ): Promise<WorkflowVersionRecord | undefined> {
    // 版本的可见性跟随所属工作流：工作流不可见时版本也不可见。
    const where = ['workflow_id=?', 'version=?', 'tenant_id=?'];
    const args: unknown[] = [workflowId, version, tenantId];
    where.push(...buildWorkflowVersionVisibilityWhere({ actor }, (value) => {
      args.push(value);
      return '?';
    }));
    const row = this.db.prepare(
      `SELECT v.* FROM workflow_versions v WHERE ${where.join(' AND ')}`,
    ).get(...args);
    return row ? mapWorkflowVersionRow(row) : undefined;
  }

  async listWorkflowVersions(
    tenantId: string,
    workflowId: string,
    options?: { actor?: WorkflowActor; limit?: number; cursor?: string },
  ): Promise<WorkflowVersionRecord[]> {
    const where = ['workflow_id=?', 'tenant_id=?'];
    const args: unknown[] = [workflowId, tenantId];
    where.push(...buildWorkflowVersionVisibilityWhere({ actor: options?.actor }, (value) => {
      args.push(value);
      return '?';
    }));
    const cursor = parseWorkflowVersionCursor(options?.cursor);
    if (cursor !== undefined) {
      where.push('version > ?');
      args.push(cursor);
    }
    args.push(resolveWorkflowListLimit(options?.limit));
    const rows = this.db.prepare(
      `SELECT v.* FROM workflow_versions v WHERE ${where.join(' AND ')} ORDER BY v.version LIMIT ?`,
    ).all(...args);
    return rows.map(mapWorkflowVersionRow);
  }

  async insertWorkflowRun(record: WorkflowRunRecord): Promise<boolean> {
    const workflow = await this.getWorkflow(record.tenantId, record.workflowId);
    if (!workflow || workflow.deletedAt) return false;
    // 模式与快照的组合先在应用层校验：CHECK 只作最后兜底（见 9.3）。
    assertWorkflowRunSnapshot(record.mode, record.definitionSnapshot !== undefined);
    assertWorkflowRunStatus(record.status);
    assertWorkflowLockVersion(record.lockVersion);
    assertWorkflowDepth(record.depth);
    const result = this.db.prepare(
      `INSERT INTO workflow_runs (id,tenant_id,workflow_id,workflow_version,initiator_id,app_id,identity_snapshot,
         input_json,mode,status,definition_snapshot,definition_checksum,trace_id,idempotency_key,lock_version,
         error_code,error_message,created_at,started_at,ended_at,updated_at,expires_at,missing_refs,recovered_from,parent_run_id,depth)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
    ).run(
      record.id, record.tenantId, record.workflowId, record.workflowVersion, record.initiatorId, record.appId ?? null,
      requireJsonField(record.identitySnapshot, '身份快照'), requireJsonField(record.input, '运行输入'), record.mode, record.status,
      record.definitionSnapshot === undefined ? null : requireJsonField(record.definitionSnapshot, '定义快照'),
      record.definitionChecksum, record.traceId, record.idempotencyKey ?? null, record.lockVersion,
      record.errorCode ?? null, record.errorMessage ?? null, normalizeTimestamp(record.createdAt),
      record.startedAt === undefined ? null : normalizeTimestamp(record.startedAt),
      record.endedAt === undefined ? null : normalizeTimestamp(record.endedAt),
      normalizeTimestamp(record.updatedAt),
      record.expiresAt === undefined ? null : normalizeTimestamp(record.expiresAt),
      record.missingRefs === undefined ? null : requireJsonField(record.missingRefs, '运行缺失引用'),
      record.recoveredFrom ?? null, record.parentRunId ?? null, assertWorkflowDepth(record.depth),
    );
    return result.changes === 1;
  }

  async getWorkflowRun(tenantId: string, id: string, actor?: WorkflowActor): Promise<WorkflowRunRecord | undefined> {
    const where = ['r.id=?', 'r.tenant_id=?'];
    const args: unknown[] = [id, tenantId];
    // 运行可见范围判定在 SQL 层完成（R6）：发起人本人 / 工作流所有者 / 租户管理员。
    where.push(...buildWorkflowRunVisibilityWhere({ actor }, (value) => {
      args.push(value);
      return '?';
    }));
    const row = this.db.prepare(`SELECT r.* FROM workflow_runs r WHERE ${where.join(' AND ')}`).get(...args);
    return row ? mapWorkflowRunRow(row) : undefined;
  }

  async getWorkflowRunByIdempotencyKey(
    tenantId: string,
    workflowId: string,
    initiatorId: string,
    key: string,
  ): Promise<WorkflowRunRecord | undefined> {
    const row = this.db.prepare(
      `SELECT * FROM workflow_runs WHERE tenant_id=? AND workflow_id=? AND initiator_id=? AND idempotency_key=?`,
    ).get(tenantId, workflowId, initiatorId, key);
    return row ? mapWorkflowRunRow(row) : undefined;
  }

  async latestTriggeredRun(
    tenantId: string,
    triggerId: string,
  ): Promise<{ id: string; status: WorkflowRunStatus; createdAt: string } | undefined> {
    const row = this.db.prepare(
      `SELECT id, status, created_at FROM workflow_runs
       WHERE tenant_id=? AND idempotency_key LIKE ?
       ORDER BY created_at DESC, id DESC LIMIT 1`,
    ).get(tenantId, `trigger:${triggerId}:%`) as { id: string; status: WorkflowRunStatus; created_at: string } | undefined;
    return row ? { id: row.id, status: row.status, createdAt: row.created_at } : undefined;
  }

  async listWorkflowRuns(filter: {
    tenantId: string;
    actor?: WorkflowActor;
    workflowId?: string;
    initiatorId?: string;
    status?: WorkflowRunStatus;
    workflowAvailability?: WorkflowRunAvailability;
    recoveredFrom?: string;
    from?: string;
    to?: string;
    errorCode?: string;
    updatedBefore?: string;
    parentRunId?: string;
    limit?: number;
    cursor?: string;
  }): Promise<WorkflowRunRecord[]> {
    const where = ['r.tenant_id=?'];
    const args: unknown[] = [filter.tenantId];
    if (filter.workflowId) { where.push('r.workflow_id=?'); args.push(filter.workflowId); }
    if (filter.initiatorId) { where.push('r.initiator_id=?'); args.push(filter.initiatorId); }
    if (filter.status) { where.push('r.status=?'); args.push(filter.status); }
    if (filter.workflowAvailability) {
      const active = buildWorkflowNotDeletedCondition('r');
      where.push(filter.workflowAvailability === 'active' ? active : `NOT ${active}`);
    }
    if (filter.recoveredFrom) { where.push('r.recovered_from=?'); args.push(filter.recoveredFrom); }
    if (filter.parentRunId) { where.push('r.parent_run_id=?'); args.push(filter.parentRunId); }
    if (filter.from) { where.push('r.created_at>=?'); args.push(filter.from); }
    if (filter.to) { where.push('r.created_at<=?'); args.push(filter.to); }
    if (filter.errorCode) { where.push('r.error_code=?'); args.push(filter.errorCode); }
    if (filter.updatedBefore) { where.push('r.updated_at<?'); args.push(filter.updatedBefore); }
    // 运行可见范围判定在 SQL 层完成（R6）。
    where.push(...buildWorkflowRunVisibilityWhere({ actor: filter.actor }, (value) => {
      args.push(value);
      return '?';
    }));
    const cursor = parseWorkflowCursor(filter.cursor);
    if (cursor) {
      where.push('(r.created_at, r.id) < (?, ?)');
      args.push(cursor.sortKey, cursor.id);
    }
    args.push(resolveWorkflowListLimit(filter.limit));
    const rows = this.db.prepare(
      `SELECT r.* FROM workflow_runs r WHERE ${where.join(' AND ')} ORDER BY r.created_at DESC, r.id DESC LIMIT ?`,
    ).all(...args);
    return rows.map(mapWorkflowRunRow);
  }

  async transitionWorkflowRun(
    tenantId: string,
    id: string,
    fromStatus: WorkflowRunStatus,
    expectedLockVersion: number,
    patch: WorkflowRunTransitionPatch,
  ): Promise<WorkflowRunRecord | undefined> {
    assertWorkflowRunStatus(fromStatus);
    assertWorkflowRunStatus(patch.status);
    assertWorkflowLockVersion(expectedLockVersion);
    const current = await this.getWorkflowRun(tenantId, id);
    if (!current || current.status !== fromStatus || current.lockVersion !== expectedLockVersion) return undefined;
    const errorCode = patch.errorCode === undefined ? current.errorCode : patch.errorCode ?? undefined;
    const errorMessage = patch.errorMessage === undefined ? current.errorMessage : patch.errorMessage ?? undefined;
    const startedAt = patch.startedAt === undefined
      ? current.startedAt
      : patch.startedAt === null ? undefined : normalizeTimestamp(patch.startedAt);
    const endedAt = patch.endedAt === undefined
      ? current.endedAt
      : patch.endedAt === null ? undefined : normalizeTimestamp(patch.endedAt);
    const expiresAt = patch.expiresAt === undefined
      ? current.expiresAt
      : patch.expiresAt === null ? undefined : normalizeTimestamp(patch.expiresAt);
    const missingRefs = patch.missingRefs === undefined ? current.missingRefs : patch.missingRefs ?? undefined;
    const result = this.db.prepare(
      `UPDATE workflow_runs SET status=?, error_code=?, error_message=?, started_at=?, ended_at=?,
         updated_at=?, expires_at=?, missing_refs=?, lock_version=lock_version+1
       WHERE id=? AND tenant_id=? AND status=? AND lock_version=?`,
    ).run(
      patch.status, errorCode ?? null, errorMessage ?? null, startedAt ?? null, endedAt ?? null,
      normalizeTimestamp(patch.updatedAt), expiresAt ?? null,
      missingRefs === undefined ? null : requireJsonField(missingRefs, '运行缺失引用'),
      id, tenantId, fromStatus, expectedLockVersion,
    );
    return result.changes === 1 ? this.getWorkflowRun(tenantId, id) : undefined;
  }

  async setWorkflowRunConcurrencyToken(tenantId: string, id: string, token: string | undefined): Promise<boolean> {
    const result = this.db.prepare(
      'UPDATE workflow_runs SET concurrency_token=? WHERE id=? AND tenant_id=?',
    ).run(token ?? null, id, tenantId);
    return result.changes === 1;
  }

  async reserveWorkflowBudget(request: WorkflowBudgetReservationRequest): Promise<WorkflowBudgetReservationResult> {
    const invalid = invalidWorkflowBudgetAmounts(request);
    if (invalid) return { ok: false, code: 'invalid_budget_reservation', message: invalid };
    return this.db.transaction((): WorkflowBudgetReservationResult => {
      const root = this.db.prepare(
        'SELECT status FROM workflow_runs WHERE tenant_id=? AND id=?',
      ).get(request.tenantId, request.rootRunId) as { status: string } | undefined;
      if (!root) return { ok: false, code: 'run_not_found', message: '运行树根运行不存在' };
      if (!['queued', 'running', 'waiting_approval'].includes(root.status)) {
        return { ok: false, code: 'run_not_active', message: '运行树已进入终态，不能继续预留额度' };
      }
      this.db.prepare(
        'INSERT OR IGNORE INTO workflow_run_budgets (tenant_id,root_run_id) VALUES (?,?)',
      ).run(request.tenantId, request.rootRunId);
      const budget = this.db.prepare(
        'SELECT steps,llm_calls,tool_calls FROM workflow_run_budgets WHERE tenant_id=? AND root_run_id=?',
      ).get(request.tenantId, request.rootRunId) as { steps: number; llm_calls: number; tool_calls: number };
      const existing = this.db.prepare(
        `SELECT steps,llm_calls,tool_calls,settled FROM workflow_budget_reservations
         WHERE tenant_id=? AND root_run_id=? AND run_id=? AND node_id=? AND attempt=?`,
      ).get(request.tenantId, request.rootRunId, request.runId, request.nodeId, request.attempt) as
        { steps: number; llm_calls: number; tool_calls: number; settled: number } | undefined;
      if (existing) {
        // 已结算的预留：**额度已经按实际用量定案**，再预留就是空操作（幂等放行，不重复计数）。
        if (existing.settled === 1) {
          return { ok: true, remaining: {
            steps: Math.max(0, request.limits.maxSteps - budget.steps),
            llm: Math.max(0, request.limits.maxLlmCalls - budget.llm_calls),
            tool: Math.max(0, request.limits.maxToolCalls - budget.tool_calls),
          } };
        }
        if (existing.steps !== request.steps || existing.llm_calls !== request.llmCalls || existing.tool_calls !== request.toolCalls) {
          return { ok: false, code: 'budget_reservation_conflict', message: '同一节点尝试的额度预留不一致' };
        }
        // 未结算的预留：额度还没定案，剩余量要把这一笔退回（否则调用方会少看一截）。
        return { ok: true, remaining: {
          steps: Math.max(0, request.limits.maxSteps - budget.steps + existing.steps),
          llm: Math.max(0, request.limits.maxLlmCalls - budget.llm_calls + existing.llm_calls),
          tool: Math.max(0, request.limits.maxToolCalls - budget.tool_calls + existing.tool_calls),
        } };
      }
      const exhausted = [
        { key: 'steps', used: budget.steps, wanted: request.steps, limit: request.limits.maxSteps,
          code: 'step_limit_exceeded', label: '步骤数' },
        { key: 'llm', used: budget.llm_calls, wanted: request.llmCalls, limit: request.limits.maxLlmCalls,
          code: 'llm_call_limit_exceeded', label: 'LLM 调用次数' },
        { key: 'tool', used: budget.tool_calls, wanted: request.toolCalls, limit: request.limits.maxToolCalls,
          code: 'tool_call_limit_exceeded', label: '工具调用次数' },
      ].find((item) => item.used + item.wanted > item.limit);
      if (exhausted) {
        return { ok: false, code: exhausted.code,
          message: `运行树${exhausted.label}超过上限 ${exhausted.limit}` };
      }
      this.db.prepare(
        `INSERT INTO workflow_budget_reservations
         (tenant_id,root_run_id,run_id,node_id,attempt,steps,llm_calls,tool_calls) VALUES (?,?,?,?,?,?,?,?)`,
      ).run(request.tenantId, request.rootRunId, request.runId, request.nodeId, request.attempt,
        request.steps, request.llmCalls, request.toolCalls);
      this.db.prepare(
        `UPDATE workflow_run_budgets SET steps=steps+?,llm_calls=llm_calls+?,tool_calls=tool_calls+?
         WHERE tenant_id=? AND root_run_id=?`,
      ).run(request.steps, request.llmCalls, request.toolCalls, request.tenantId, request.rootRunId);
      return { ok: true, remaining: {
        steps: request.limits.maxSteps - budget.steps,
        llm: request.limits.maxLlmCalls - budget.llm_calls,
        tool: request.limits.maxToolCalls - budget.tool_calls,
      } };
    }).immediate();
  }

  async settleWorkflowBudget(request: WorkflowBudgetSettlement): Promise<void> {
    const invalid = invalidWorkflowBudgetAmounts(request);
    if (invalid) throw new TypeError(invalid);
    this.db.transaction(() => {
      const existing = this.db.prepare(
        `SELECT steps,llm_calls,tool_calls,settled FROM workflow_budget_reservations
         WHERE tenant_id=? AND root_run_id=? AND run_id=? AND node_id=? AND attempt=?`,
      ).get(request.tenantId, request.rootRunId, request.runId, request.nodeId, request.attempt) as
        { steps: number; llm_calls: number; tool_calls: number; settled: number } | undefined;
      if (!existing) return;
      // 重复结算是幂等的：已结算过就直接返回（不重复调整计数）。
      if (existing.settled === 1) return;
      const steps = request.steps - existing.steps;
      const llmCalls = request.llmCalls - existing.llm_calls;
      const toolCalls = request.toolCalls - existing.tool_calls;
      const updated = this.db.prepare(
        `UPDATE workflow_run_budgets SET steps=steps+?,llm_calls=llm_calls+?,tool_calls=tool_calls+?
         WHERE tenant_id=? AND root_run_id=? AND steps+?>=0 AND llm_calls+?>=0 AND tool_calls+?>=0`,
      ).run(steps, llmCalls, toolCalls, request.tenantId, request.rootRunId, steps, llmCalls, toolCalls);
      if (updated.changes !== 1) throw new Error('运行树额度结算会破坏计数一致性');
      // 预留行**保留**并标记已结算：删掉的话，同一 (run,node,attempt) 再来一次预留
      // 会被当成新预留 → 计数被加第二遍（额度凭空少一半）。
      this.db.prepare(
        `UPDATE workflow_budget_reservations
         SET steps=?,llm_calls=?,tool_calls=?,settled=1
         WHERE tenant_id=? AND root_run_id=? AND run_id=? AND node_id=? AND attempt=?`,
      ).run(request.steps, request.llmCalls, request.toolCalls,
        request.tenantId, request.rootRunId, request.runId, request.nodeId, request.attempt);
    }).immediate();
  }

  async getWorkflowBudget(tenantId: string, rootRunId: string): Promise<{
    steps: number; llmCalls: number; toolCalls: number;
  } | undefined> {
    const row = this.db.prepare(
      'SELECT steps,llm_calls,tool_calls FROM workflow_run_budgets WHERE tenant_id=? AND root_run_id=?',
    ).get(tenantId, rootRunId) as { steps: number; llm_calls: number; tool_calls: number } | undefined;
    if (!row) return undefined;
    return { steps: row.steps, llmCalls: row.llm_calls, toolCalls: row.tool_calls };
  }

  async deleteWorkflowBudget(tenantId: string, rootRunId: string): Promise<void> {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM workflow_budget_reservations WHERE tenant_id=? AND root_run_id=?')
        .run(tenantId, rootRunId);
      this.db.prepare('DELETE FROM workflow_run_budgets WHERE tenant_id=? AND root_run_id=?')
        .run(tenantId, rootRunId);
    }).immediate();
  }

  async upsertWorkflowStepRun(tenantId: string, record: WorkflowStepRunRecord): Promise<boolean> {
    const run = await this.getWorkflowRun(tenantId, record.runId);
    if (!run) return false;
    // 计数类 CHECK 先在应用层校验：两端错误类型与文案必须一致（见 9.4）。
    assertWorkflowStepAttempt(record.attempt);
    assertWorkflowStepStatus(record.status);
    assertWorkflowStepCallCount(record.llmCalls ?? 0, 'llm_calls');
    assertWorkflowStepCallCount(record.toolCalls ?? 0, 'tool_calls');
    assertWorkflowStepCallCount(record.transientRetries ?? Math.max(0, record.attempt - 1), 'transient_retries');
    assertWorkflowStepCallCount(record.repairAttempts ?? 0, 'repair_attempts');
    const result = this.db.prepare(
      `INSERT INTO workflow_step_runs (id,run_id,node_id,attempt,transient_retries,repair_attempts,status,input_json,output_json,error_code,
         error_message,approval_id,idempotency_key,side_effect_unknown,llm_calls,tool_calls,missing_refs,
         started_at,ended_at,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(run_id,node_id) DO UPDATE SET
         attempt=MAX(workflow_step_runs.attempt, excluded.attempt),
         transient_retries=MAX(COALESCE(workflow_step_runs.transient_retries, MAX(workflow_step_runs.attempt - 1, 0)), excluded.transient_retries),
         repair_attempts=MAX(COALESCE(workflow_step_runs.repair_attempts, 0), excluded.repair_attempts),
         status=CASE WHEN (excluded.attempt,excluded.updated_at) >= (workflow_step_runs.attempt,workflow_step_runs.updated_at)
           THEN excluded.status ELSE workflow_step_runs.status END,
         input_json=CASE WHEN (excluded.attempt,excluded.updated_at) >= (workflow_step_runs.attempt,workflow_step_runs.updated_at)
           THEN excluded.input_json ELSE workflow_step_runs.input_json END,
         output_json=CASE WHEN (excluded.attempt,excluded.updated_at) >= (workflow_step_runs.attempt,workflow_step_runs.updated_at)
           THEN excluded.output_json ELSE workflow_step_runs.output_json END,
         error_code=CASE WHEN (excluded.attempt,excluded.updated_at) >= (workflow_step_runs.attempt,workflow_step_runs.updated_at)
           THEN excluded.error_code ELSE workflow_step_runs.error_code END,
         error_message=CASE WHEN (excluded.attempt,excluded.updated_at) >= (workflow_step_runs.attempt,workflow_step_runs.updated_at)
           THEN excluded.error_message ELSE workflow_step_runs.error_message END,
         approval_id=CASE WHEN (excluded.attempt,excluded.updated_at) >= (workflow_step_runs.attempt,workflow_step_runs.updated_at)
           THEN excluded.approval_id ELSE workflow_step_runs.approval_id END,
         idempotency_key=CASE WHEN (excluded.attempt,excluded.updated_at) >= (workflow_step_runs.attempt,workflow_step_runs.updated_at)
           THEN excluded.idempotency_key ELSE workflow_step_runs.idempotency_key END,
         side_effect_unknown=MAX(workflow_step_runs.side_effect_unknown, excluded.side_effect_unknown),
         llm_calls=CASE WHEN (excluded.attempt,excluded.updated_at) >= (workflow_step_runs.attempt,workflow_step_runs.updated_at)
           THEN excluded.llm_calls ELSE workflow_step_runs.llm_calls END,
         tool_calls=CASE WHEN (excluded.attempt,excluded.updated_at) >= (workflow_step_runs.attempt,workflow_step_runs.updated_at)
           THEN excluded.tool_calls ELSE workflow_step_runs.tool_calls END,
         missing_refs=CASE WHEN (excluded.attempt,excluded.updated_at) >= (workflow_step_runs.attempt,workflow_step_runs.updated_at)
           THEN excluded.missing_refs ELSE workflow_step_runs.missing_refs END,
         started_at=CASE WHEN (excluded.attempt,excluded.updated_at) >= (workflow_step_runs.attempt,workflow_step_runs.updated_at)
           THEN excluded.started_at ELSE workflow_step_runs.started_at END,
         ended_at=CASE WHEN (excluded.attempt,excluded.updated_at) >= (workflow_step_runs.attempt,workflow_step_runs.updated_at)
           THEN excluded.ended_at ELSE workflow_step_runs.ended_at END,
         updated_at=CASE WHEN (excluded.attempt,excluded.updated_at) >= (workflow_step_runs.attempt,workflow_step_runs.updated_at)
           THEN excluded.updated_at ELSE workflow_step_runs.updated_at END`,
    ).run(
      record.id, record.runId, record.nodeId, record.attempt,
      record.transientRetries ?? Math.max(0, record.attempt - 1), record.repairAttempts ?? 0, record.status,
      record.input === undefined ? null : requireJsonField(record.input, '步骤输入'),
      record.output === undefined ? null : requireJsonField(record.output, '步骤输出'),
      record.errorCode ?? null,
      record.errorMessage ?? null, record.approvalId ?? null, record.idempotencyKey ?? null,
      record.sideEffectUnknown ? 1 : 0, record.llmCalls ?? 0, record.toolCalls ?? 0,
      record.missingRefs === undefined ? null : requireJsonField(record.missingRefs, '步骤缺失引用'),
      record.startedAt === undefined ? null : normalizeTimestamp(record.startedAt),
      record.endedAt === undefined ? null : normalizeTimestamp(record.endedAt),
      normalizeTimestamp(record.createdAt), normalizeTimestamp(record.updatedAt),
    );
    return result.changes === 1;
  }

  async getWorkflowStepRun(
    tenantId: string,
    runId: string,
    nodeId: string,
    actor?: WorkflowActor,
  ): Promise<WorkflowStepRunRecord | undefined> {
    const where = ['s.run_id=?', 's.node_id=?', 'r.tenant_id=?'];
    const args: unknown[] = [runId, nodeId, tenantId];
    // 步骤可见性跟随其所属运行（R6）。
    where.push(...buildWorkflowRunVisibilityWhere({ actor }, (value) => {
      args.push(value);
      return '?';
    }));
    const row = this.db.prepare(
      `SELECT s.* FROM workflow_step_runs s JOIN workflow_runs r ON r.id=s.run_id
       WHERE ${where.join(' AND ')}`,
    ).get(...args);
    return row ? mapWorkflowStepRunRow(row) : undefined;
  }

  async listWorkflowStepRuns(
    tenantId: string,
    runId: string,
    options?: { actor?: WorkflowActor; limit?: number; cursor?: string },
  ): Promise<WorkflowStepRunRecord[]> {
    const where = ['s.run_id=?', 'r.tenant_id=?'];
    const args: unknown[] = [runId, tenantId];
    // 步骤可见性跟随其所属运行（R6）。
    where.push(...buildWorkflowRunVisibilityWhere({ actor: options?.actor }, (value) => {
      args.push(value);
      return '?';
    }));
    const cursor = parseWorkflowCursor(options?.cursor);
    if (cursor) {
      where.push('(s.created_at, s.node_id) > (?, ?)');
      args.push(cursor.sortKey, cursor.id);
    }
    args.push(resolveWorkflowListLimit(options?.limit));
    const rows = this.db.prepare(
      `SELECT s.* FROM workflow_step_runs s JOIN workflow_runs r ON r.id=s.run_id
       WHERE ${where.join(' AND ')} ORDER BY s.created_at, s.node_id LIMIT ?`,
    ).all(...args);
    return rows.map(mapWorkflowStepRunRow);
  }

  async upsertTenantWorkflowTemplate(tenantId: string, record: WorkflowTemplateRecord): Promise<boolean> {
    if (record.scope !== 'tenant') return false;
    if (record.tenantId !== undefined && record.tenantId !== null && record.tenantId !== tenantId) return false;
    // 作用域与租户归属互斥先在应用层校验：CHECK 只作最后兜底（见 9.5）。
    assertWorkflowTemplateScope(record.scope, record.tenantId ?? tenantId);
    // 模板状态的 CHECK 先在应用层校验：两端错误类型与文案必须一致（见 9.5）。
    assertWorkflowTemplateStatus(record.status);
    const result = this.db.prepare(
      `INSERT INTO workflow_templates (id,scope,tenant_id,name,description,status,current_draft_version,
         latest_published_version,created_by,created_at,updated_at,deleted_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET name=excluded.name, description=excluded.description,
         status=excluded.status,
         current_draft_version=CASE
           WHEN COALESCE(workflow_templates.current_draft_version,0) >= COALESCE(excluded.current_draft_version,0)
             THEN workflow_templates.current_draft_version ELSE excluded.current_draft_version END,
         latest_published_version=CASE
           WHEN COALESCE(workflow_templates.latest_published_version,0) >= COALESCE(excluded.latest_published_version,0)
             THEN workflow_templates.latest_published_version ELSE excluded.latest_published_version END,
         updated_at=excluded.updated_at,
         deleted_at=excluded.deleted_at
       WHERE workflow_templates.scope='tenant' AND workflow_templates.tenant_id=excluded.tenant_id
         AND workflow_templates.deleted_at IS NULL
         AND (workflow_templates.status <> 'published' OR excluded.status = 'published')`,
    ).run(
      record.id, 'tenant', tenantId, record.name, record.description ?? null,
      record.status, record.currentDraftVersion ?? null, record.latestPublishedVersion ?? null,
      record.createdBy, normalizeTimestamp(record.createdAt), normalizeTimestamp(record.updatedAt),
      record.deletedAt === undefined ? null : normalizeTimestamp(record.deletedAt),
    );
    return result.changes === 1;
  }

  async upsertPlatformWorkflowTemplate(record: WorkflowTemplateRecord): Promise<boolean> {
    if (record.scope !== 'platform') return false;
    // 平台模板不能带租户归属：违反互斥约束时给统一领域错误，而不是驱动原始异常。
    assertWorkflowTemplateScope(record.scope, record.tenantId);
    // 模板状态的 CHECK 先在应用层校验：两端错误类型与文案必须一致（见 9.5）。
    assertWorkflowTemplateStatus(record.status);
    const result = this.db.prepare(
      `INSERT INTO workflow_templates (id,scope,tenant_id,name,description,status,current_draft_version,
         latest_published_version,created_by,created_at,updated_at,deleted_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET name=excluded.name, description=excluded.description,
         status=excluded.status,
         current_draft_version=CASE
           WHEN COALESCE(workflow_templates.current_draft_version,0) >= COALESCE(excluded.current_draft_version,0)
             THEN workflow_templates.current_draft_version ELSE excluded.current_draft_version END,
         latest_published_version=CASE
           WHEN COALESCE(workflow_templates.latest_published_version,0) >= COALESCE(excluded.latest_published_version,0)
             THEN workflow_templates.latest_published_version ELSE excluded.latest_published_version END,
         updated_at=excluded.updated_at,
         deleted_at=excluded.deleted_at
       WHERE workflow_templates.scope='platform' AND workflow_templates.tenant_id IS NULL
         AND workflow_templates.deleted_at IS NULL
         AND (workflow_templates.status <> 'published' OR excluded.status = 'published')`,
    ).run(
      record.id, 'platform', null, record.name, record.description ?? null,
      record.status, record.currentDraftVersion ?? null, record.latestPublishedVersion ?? null,
      record.createdBy, normalizeTimestamp(record.createdAt), normalizeTimestamp(record.updatedAt),
      record.deletedAt === undefined ? null : normalizeTimestamp(record.deletedAt),
    );
    return result.changes === 1;
  }

  async getWorkflowTemplate(tenantId: string, id: string): Promise<WorkflowTemplateRecord | undefined> {
    const row = this.db.prepare(
      `SELECT * FROM workflow_templates WHERE id=? AND deleted_at IS NULL
       AND (scope='platform' OR (scope='tenant' AND tenant_id=?))`,
    ).get(id, tenantId);
    return row ? mapWorkflowTemplateRow(row) : undefined;
  }

  async listWorkflowTemplates(
    tenantId: string,
    options?: { limit?: number; cursor?: string; q?: string },
  ): Promise<WorkflowTemplateRecord[]> {
    const where = ["deleted_at IS NULL", "(scope='platform' OR (scope='tenant' AND tenant_id=?))"];
    const args: unknown[] = [tenantId];
    const cursor = parseWorkflowCursor(options?.cursor);
    if (cursor) {
      where.push('(updated_at, id) < (?, ?)');
      args.push(cursor.sortKey, cursor.id);
    }
    // 名称 / 描述模糊匹配（大小写不敏感）。SQLite 的 LIKE 对 ASCII 大小写不敏感，
    // 中文按原样匹配 —— 命中与否取决于子串是否一致，够用。
    const q = options?.q?.trim();
    if (q) {
      where.push('(name LIKE ? ESCAPE \'\\\' OR IFNULL(description,\'\') LIKE ? ESCAPE \'\\\')');
      const pattern = `%${escapeLikePattern(q)}%`;
      args.push(pattern, pattern);
    }
    args.push(resolveWorkflowListLimit(options?.limit));
    const rows = this.db.prepare(
      `SELECT ${WORKFLOW_TEMPLATE_SELECT_COLUMNS} FROM workflow_templates WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id DESC LIMIT ?`,
    ).all(...args);
    return rows.map(mapWorkflowTemplateRow);
  }

  // ── 技能（Skills）─────────────────────────────────────────────────
  // 可见性：平台级技能跨租户可见；租户级技能只本租户可见。
  // 管理面（visibility='all'）只有平台管理员会用到（assertAdmin 之后）。

  async listSkills(filter: SkillFilter & { limit?: number; offset?: number }): Promise<SkillRecord[]> {
    const { clause, args } = skillWhereSqlite(filter);
    const limit = resolveSkillListLimit(filter.limit);
    const offset = Math.max(0, Math.trunc(filter.offset ?? 0));
    const sql = `SELECT ${SKILL_SELECT_COLUMNS} FROM skills ${clause.length ? `WHERE ${clause.join(' AND ')}` : ''} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`;
    const rows = this.db.prepare(sql).all(...args, limit, offset) as Record<string, unknown>[];
    return rows.map((row) => skillFromRow(row));
  }

  // —— 技能触发规则 ——————————————————————————————————————————————

  async listSkillTriggers(filter: SkillTriggerFilter): Promise<SkillTriggerRecord[]> {
    const { clause, args } = skillTriggerWhereSqlite(filter);
    const limit = resolveSkillListLimit(filter.limit);
    const sql = `SELECT ${SKILL_TRIGGER_SELECT_COLUMNS} FROM skill_triggers ${clause.length ? `WHERE ${clause.join(' AND ')}` : ''} ORDER BY updated_at DESC, id DESC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...args, limit) as Record<string, unknown>[];
    return rows.map((row) => skillTriggerFromRow(row));
  }

  async upsertSkillTrigger(record: SkillTriggerRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO skill_triggers (id,tenant_id,skill_id,keywords,mode,enabled,created_by,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET tenant_id=excluded.tenant_id, skill_id=excluded.skill_id,
           keywords=excluded.keywords, mode=excluded.mode, enabled=excluded.enabled, updated_at=excluded.updated_at`,
      )
      .run(
        record.id,
        record.tenantId,
        record.skillId,
        JSON.stringify(record.keywords),
        record.mode,
        record.enabled ? 1 : 0,
        record.createdBy,
        record.createdAt,
        record.updatedAt,
      );
  }

  async deleteSkillTrigger(id: string): Promise<boolean> {
    return this.db.prepare('DELETE FROM skill_triggers WHERE id=?').run(id).changes > 0;
  }

  async recordSkillTriggerHits(ids: readonly string[], now: string): Promise<number> {
    const unique = [...new Set(ids.map((id) => String(id ?? '').trim()).filter((id) => id.length > 0))].slice(0, 50);
    if (unique.length === 0) return 0;
    const placeholders = unique.map(() => '?').join(',');
    const result = this.db
      .prepare(`UPDATE skill_triggers SET hit_count = hit_count + 1, last_hit_at = ? WHERE id IN (${placeholders})`)
      .run(now, ...unique);
    return result.changes;
  }

  /** 技能条数（与 listSkills 同一套过滤条件）。 */
  async countSkills(filter: SkillFilter): Promise<number> {
    const { clause, args } = skillWhereSqlite(filter);
    const sql = `SELECT count(*) AS total FROM skills ${clause.length ? `WHERE ${clause.join(' AND ')}` : ''}`;
    const row = this.db.prepare(sql).get(...args) as { total: number };
    return Number(row.total);
  }

  async getSkill(id: string): Promise<SkillRecord | undefined> {
    const row = this.db.prepare('SELECT * FROM skills WHERE id=?').get(id) as Record<string, unknown> | undefined;
    return row ? skillFromRow(row) : undefined;
  }

  async listSkillVersions(skillId: string): Promise<SkillRecord[]> {
    const rows = this.db
      .prepare(`SELECT ${SKILL_SELECT_COLUMNS} FROM skills WHERE skill_id=? ORDER BY version DESC`)
      .all(skillId) as Record<string, unknown>[];
    return rows.map((row) => skillFromRow(row));
  }

  async createSkill(record: SkillRecord): Promise<SkillRecord> {
    this.db
      .prepare(
        `INSERT INTO skills (id,skill_id,tenant_id,scope,name,description,version,status,body_md,
           allowed_tools,app_ids,sensitivity,created_by,created_at,updated_at,published_at,published_by)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        record.id,
        record.skillId,
        record.tenantId,
        record.scope,
        record.name,
        record.description,
        record.version,
        record.status,
        record.bodyMd,
        JSON.stringify(record.allowedTools),
        JSON.stringify(record.appIds ?? []),
        record.sensitivity,
        record.createdBy,
        record.createdAt,
        record.updatedAt,
        record.publishedAt ?? null,
        record.publishedBy ?? null,
      );
    return record;
  }

  /** 发布某个版本：同技能的其它已发布版本自动归档（同一技能同时只有一个 published）。 */
  async publishSkill(id: string, actorId: string, now: string): Promise<SkillRecord | undefined> {
    return this.db.transaction(() => {
      const row = this.db.prepare('SELECT * FROM skills WHERE id=?').get(id) as Record<string, unknown> | undefined;
      if (!row) return undefined;
      const skillId = String(row.skill_id);
      this.db
        .prepare("UPDATE skills SET status='archived', updated_at=? WHERE skill_id=? AND status='published' AND id<>?")
        .run(now, skillId, id);
      this.db
        .prepare("UPDATE skills SET status='published', published_at=?, published_by=?, updated_at=? WHERE id=?")
        .run(now, actorId, now, id);
      const updated = this.db.prepare('SELECT * FROM skills WHERE id=?').get(id) as Record<string, unknown>;
      return skillFromRow(updated);
    })();
  }

  async archiveSkill(id: string, now: string): Promise<boolean> {
    const result = this.db
      .prepare("UPDATE skills SET status='archived', updated_at=? WHERE id=? AND status<>'archived'")
      .run(now, id);
    return result.changes > 0;
  }

  async deleteSkill(id: string): Promise<boolean> {
    const result = this.db.prepare('DELETE FROM skills WHERE id=?').run(id);
    return result.changes > 0;
  }

  async upsertTenantWorkflowTemplateVersion(
    tenantId: string,
    record: WorkflowTemplateVersionRecord,
  ): Promise<boolean> {
    // 模板必须是本租户的 tenant 模板：平台模板和他人模板都不给写。
    const template = this.db.prepare(
      `SELECT id FROM workflow_templates WHERE id=? AND scope='tenant' AND tenant_id=? AND deleted_at IS NULL`,
    ).get(record.templateId, tenantId);
    if (!template) return false;
    // 模板版本的 CHECK 先在应用层校验：两端错误类型与文案必须一致（见 9.5）。
    assertWorkflowTemplateStatus(record.status);
    assertWorkflowVersionNumber(record.version);
    const result = this.db.prepare(
      `INSERT INTO workflow_template_versions (template_id,version,definition_json,resource_slots,checksum,
         status,created_by,created_at,published_by,published_at) VALUES (?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(template_id,version) DO UPDATE SET definition_json=excluded.definition_json,
         resource_slots=excluded.resource_slots, checksum=excluded.checksum, status=excluded.status,
         published_by=excluded.published_by, published_at=excluded.published_at
       WHERE workflow_template_versions.status <> 'published'`,
    ).run(
      record.templateId, record.version, requireJsonField(record.definition, '模板定义'), requireJsonField(record.resourceSlots, '资源槽位'),
      record.checksum, record.status, record.createdBy, normalizeTimestamp(record.createdAt),
      record.publishedBy ?? null,
      record.publishedAt === undefined ? null : normalizeTimestamp(record.publishedAt),
    );
    return result.changes === 1;
  }

  async upsertPlatformWorkflowTemplateVersion(record: WorkflowTemplateVersionRecord): Promise<boolean> {
    // 模板必须是 platform 模板（tenant_id 为空）。
    const template = this.db.prepare(
      `SELECT id FROM workflow_templates WHERE id=? AND scope='platform' AND tenant_id IS NULL AND deleted_at IS NULL`,
    ).get(record.templateId);
    if (!template) return false;
    // 模板版本的 CHECK 先在应用层校验：两端错误类型与文案必须一致（见 9.5）。
    assertWorkflowTemplateStatus(record.status);
    assertWorkflowVersionNumber(record.version);
    const result = this.db.prepare(
      `INSERT INTO workflow_template_versions (template_id,version,definition_json,resource_slots,checksum,
         status,created_by,created_at,published_by,published_at) VALUES (?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(template_id,version) DO UPDATE SET definition_json=excluded.definition_json,
         resource_slots=excluded.resource_slots, checksum=excluded.checksum, status=excluded.status,
         published_by=excluded.published_by, published_at=excluded.published_at
       WHERE workflow_template_versions.status <> 'published'`,
    ).run(
      record.templateId, record.version, requireJsonField(record.definition, '模板定义'), requireJsonField(record.resourceSlots, '资源槽位'),
      record.checksum, record.status, record.createdBy, normalizeTimestamp(record.createdAt),
      record.publishedBy ?? null,
      record.publishedAt === undefined ? null : normalizeTimestamp(record.publishedAt),
    );
    return result.changes === 1;
  }

  async getWorkflowTemplateVersion(
    tenantId: string,
    templateId: string,
    version: number,
  ): Promise<WorkflowTemplateVersionRecord | undefined> {
    const row = this.db.prepare(
      `SELECT v.* FROM workflow_template_versions v JOIN workflow_templates t ON t.id=v.template_id
       WHERE v.template_id=? AND v.version=? AND t.deleted_at IS NULL
         AND (t.scope='platform' OR (t.scope='tenant' AND t.tenant_id=?))`,
    ).get(templateId, version, tenantId);
    return row ? mapWorkflowTemplateVersionRow(row) : undefined;
  }

  async listWorkflowTemplateVersions(
    tenantId: string,
    templateId: string,
    options?: { limit?: number; cursor?: string },
  ): Promise<WorkflowTemplateVersionRecord[]> {
    const where = ['v.template_id=?', 't.deleted_at IS NULL',
      "(t.scope='platform' OR (t.scope='tenant' AND t.tenant_id=?))"];
    const args: unknown[] = [templateId, tenantId];
    const cursor = parseWorkflowVersionCursor(options?.cursor);
    if (cursor !== undefined) {
      where.push('v.version > ?');
      args.push(cursor);
    }
    args.push(resolveWorkflowListLimit(options?.limit));
    const rows = this.db.prepare(
      `SELECT v.* FROM workflow_template_versions v JOIN workflow_templates t ON t.id=v.template_id
       WHERE ${where.join(' AND ')} ORDER BY v.version LIMIT ?`,
    ).all(...args);
    return rows.map(mapWorkflowTemplateVersionRow);
  }

  async upsertKnowledgeDoc(d: KnowledgeDoc): Promise<boolean> {
    const result = this.db
      .prepare(
        `INSERT INTO knowledge_docs (id,tenant_id,dept_id,title,content,sensitivity,owner_id,updated_at)
         VALUES (?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET dept_id=excluded.dept_id,
           title=excluded.title, content=excluded.content, sensitivity=excluded.sensitivity,
           owner_id=excluded.owner_id, updated_at=excluded.updated_at
         WHERE knowledge_docs.tenant_id=excluded.tenant_id`,
      )
      .run(d.id, d.tenantId, d.deptId, d.title, d.content, d.sensitivity, d.ownerId, d.updatedAt);
    return result.changes === 1;
  }

  async deleteKnowledgeDoc(id: string, tenantId: string): Promise<boolean> {
    const changes = this.db.prepare('DELETE FROM knowledge_docs WHERE id=? AND tenant_id=?').run(id, tenantId).changes;
    // 级联清理分块：否则已删文档的块会留在 chunks 表里被 BM25 兜底命中（空壳结果）。
    if (changes === 1) {
      this.db.prepare('DELETE FROM knowledge_chunks WHERE tenant_id=? AND doc_id=?').run(tenantId, id);
      this.db.prepare('DELETE FROM knowledge_page_images WHERE tenant_id=? AND doc_id=?').run(tenantId, id);
      this.db.prepare('DELETE FROM knowledge_doc_versions WHERE tenant_id=? AND doc_id=?').run(tenantId, id);
    }
    return changes === 1;
  }

  async listKnowledgeDocs(tenantId: string, scope?: KnowledgeDocScope): Promise<KnowledgeDoc[]> {
    // —— scope **下推到 SQL**（不是拉回来再过滤）：
    //    拉回来的**就是能看见的那些**，知识库再大也不用把全文搬进内存。
    //
    // ⚠ 口径必须与 `canViewKnowledgeDoc` **同源**（`knowledgeDocScope`）：
    //    更宽会漏召回，更窄会误拒。不传 scope = 全量（**行为不变**）。
    const where: string[] = ['tenant_id=?'];
    const params: unknown[] = [tenantId];
    if (scope) {
      if (scope.deptIds.length > 0) {
        where.push(`dept_id IN (${scope.deptIds.map(() => '?').join(',')})`);
        params.push(...scope.deptIds);
      }
      const levels = sensitivitiesUpTo(scope.maxSensitivity);
      if (levels.length > 0) {
        where.push(`sensitivity IN (${levels.map(() => '?').join(',')})`);
        params.push(...levels);
      }
    }
    const rows = this.db
      .prepare(`SELECT ${KNOWLEDGE_DOC_SELECT_COLUMNS} FROM knowledge_docs WHERE ${where.join(' AND ')} ORDER BY updated_at DESC`)
      .all(...params) as any[];
    return rows.map((r) => knowledgeDocFromRow(r));
  }


  async listKnowledgeSummaries(tenantId: string): Promise<KnowledgeDocSummaryRecord[]> {
    const rows = this.db
      .prepare(
        `SELECT id,tenant_id,dept_id,title,sensitivity,owner_id,updated_at,
                length(content) AS content_length, substr(content,1,120) AS snippet,
                source_type,page_count,parse_quality,doc_version,effective_date,contextual_status
         FROM knowledge_docs WHERE tenant_id=? ORDER BY updated_at DESC`,
      )
      .all(tenantId) as Record<string, unknown>[];
    return rows.map((row) => {
      const rawType = String(row.source_type ?? 'text');
      const sourceType = rawType === 'pdf' || rawType === 'docx' || rawType === 'xlsx' || rawType === 'pptx' ? rawType : 'text';
      return {
        id: String(row.id ?? ''),
        tenantId: String(row.tenant_id ?? ''),
        deptId: String(row.dept_id ?? ''),
        title: String(row.title ?? ''),
        sensitivity: String(row.sensitivity ?? 'internal') as KnowledgeDoc['sensitivity'],
        ownerId: String(row.owner_id ?? ''),
        updatedAt: String(row.updated_at ?? ''),
        contentLength: Number(row.content_length ?? 0),
        snippet: String(row.snippet ?? ''),
        sourceType,
        pageCount: row.page_count === null || row.page_count === undefined ? null : Number(row.page_count),
        parseQuality: row.parse_quality === 'ok' || row.parse_quality === 'low' ? row.parse_quality : null,
        docVersion: row.doc_version === null || row.doc_version === undefined ? null : String(row.doc_version),
        effectiveDate: row.effective_date === null || row.effective_date === undefined ? null : String(row.effective_date),
        contextualStatus: (() => {
          const raw = String(row.contextual_status ?? 'none');
          return raw === 'running' || raw === 'ok' || raw === 'failed' || raw === 'blocked' ? raw : 'none';
        })(),
      };
    });
  }

  async getKnowledgeDoc(tenantId: string, id: string): Promise<KnowledgeDoc | undefined> {
    const r = this.db
      .prepare('SELECT * FROM knowledge_docs WHERE tenant_id=? AND id=?')
      .get(tenantId, id) as any;
    if (!r) return undefined;
    return knowledgeDocFromRow(r);
  }

  async listKnowledgeDeptIds(tenantId: string): Promise<string[]> {
    const rows = this.db
      .prepare('SELECT DISTINCT dept_id FROM knowledge_docs WHERE tenant_id=?')
      .all(tenantId) as any[];
    return rows.map((r) => String(r.dept_id ?? '')).filter((d) => d.length > 0);
  }

  async updateKnowledgeDocContextualState(
    tenantId: string,
    docId: string,
    state: { status: KnowledgeDoc['contextualStatus']; error?: string | null; updatedAt: string },
  ): Promise<boolean> {
    const info = this.db
      .prepare(`UPDATE knowledge_docs SET contextual_status=?, contextual_error=?, contextual_updated_at=? WHERE tenant_id=? AND id=?`)
      .run(state.status ?? null, state.error ?? null, normalizeTimestamp(state.updatedAt), tenantId, docId);
    return info.changes > 0;
  }

  async upsertKnowledgeDocWithChunks(d: KnowledgeDoc, chunks: KnowledgeChunkRecord[]): Promise<boolean> {
    const run = this.db.transaction(() => {
      const result = this.db
        .prepare(
          `INSERT INTO knowledge_docs (id,tenant_id,dept_id,title,content,sensitivity,owner_id,updated_at,
             source_type,source_name,source_mime,source_size,source_sha256,source_object_key,page_count,
             parse_quality,parse_version,chunk_count,doc_version,effective_date)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(id) DO UPDATE SET dept_id=excluded.dept_id, title=excluded.title,
             content=excluded.content, sensitivity=excluded.sensitivity, owner_id=excluded.owner_id,
             updated_at=excluded.updated_at, source_type=excluded.source_type, source_name=excluded.source_name,
             source_mime=excluded.source_mime, source_size=excluded.source_size,
             source_sha256=excluded.source_sha256, source_object_key=excluded.source_object_key,
             page_count=excluded.page_count, parse_quality=excluded.parse_quality,
             parse_version=excluded.parse_version, chunk_count=excluded.chunk_count,
             doc_version=excluded.doc_version, effective_date=excluded.effective_date
           WHERE knowledge_docs.tenant_id=excluded.tenant_id`,
        )
        .run(
          d.id, d.tenantId, d.deptId, d.title, d.content, d.sensitivity, d.ownerId, d.updatedAt,
          d.sourceType ?? 'text', d.sourceName ?? null, d.sourceMime ?? null, d.sourceSize ?? null,
          d.sourceSha256 ?? null, d.sourceObjectKey ?? null, d.pageCount ?? null,
          d.parseQuality ?? null, d.parseVersion ?? null, d.chunkCount ?? 0,
          d.docVersion ?? null, d.effectiveDate ?? null,
        );
      if (result.changes !== 1) return false;
      this.db.prepare('DELETE FROM knowledge_chunks WHERE tenant_id=? AND doc_id=?').run(d.tenantId, d.id);
      const insert = this.db.prepare(
        `INSERT INTO knowledge_chunks (id,tenant_id,doc_id,level,parent_id,chunk_index,chunk_type,
           section_path,page_no,page_end,bbox,context_summary,content,content_hash,token_count,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      );
      for (const c of chunks) {
        insert.run(
          c.id, c.tenantId, c.docId, c.level, c.parentId ?? null, c.chunkIndex, c.chunkType,
          c.sectionPath ?? null, c.pageNo ?? null, c.pageEnd ?? null, c.bbox ?? null,
          c.contextSummary ?? null, c.content, c.contentHash, c.tokenCount, c.createdAt,
        );
      }
      return true;
    });
    return run();
  }

  async listKnowledgeChunks(tenantId: string, docId: string, level?: 'parent' | 'child'): Promise<KnowledgeChunkRecord[]> {
    const rows = level
      ? this.db.prepare('SELECT * FROM knowledge_chunks WHERE tenant_id=? AND doc_id=? AND level=? ORDER BY chunk_index').all(tenantId, docId, level) as Record<string, unknown>[]
      : this.db.prepare('SELECT * FROM knowledge_chunks WHERE tenant_id=? AND doc_id=? ORDER BY chunk_index').all(tenantId, docId) as Record<string, unknown>[];
    return rows.map(knowledgeChunkFromRow);
  }

  async updateKnowledgeChunkContexts(
    tenantId: string,
    updates: readonly { id: string; contextSummary: string }[],
  ): Promise<number> {
    const clean = updates
      .map((item) => ({ id: String(item.id ?? '').trim(), contextSummary: String(item.contextSummary ?? '').trim() }))
      .filter((item) => item.id.length > 0 && item.contextSummary.length > 0);
    if (clean.length === 0) return 0;
    const run = this.db.transaction(() => {
      const stmt = this.db.prepare('UPDATE knowledge_chunks SET context_summary=? WHERE tenant_id=? AND id=?');
      let changed = 0;
      for (const item of clean) {
        changed += stmt.run(item.contextSummary, tenantId, item.id).changes;
      }
      return changed;
    });
    return run();
  }

  async getKnowledgeChunksByIds(tenantId: string, ids: string[]): Promise<KnowledgeChunkRecord[]> {
    const clean = ids.filter((id) => id.length > 0);
    if (clean.length === 0) return [];
    const ph = clean.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT * FROM knowledge_chunks WHERE tenant_id=? AND id IN (${ph})`)
      .all(tenantId, ...clean) as Record<string, unknown>[];
    return rows.map(knowledgeChunkFromRow);
  }

  async listAllKnowledgeChunks(tenantId: string): Promise<KnowledgeChunkRecord[]> {
    const rows = this.db
      .prepare('SELECT * FROM knowledge_chunks WHERE tenant_id=? ORDER BY doc_id, chunk_index')
      .all(tenantId) as Record<string, unknown>[];
    return rows.map(knowledgeChunkFromRow);
  }

  async createKnowledgeStaging(s: KnowledgeDocStaging): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO knowledge_doc_staging (id,tenant_id,doc_id,payload,payload_chars,sha256,object_key,created_by,approval_id,created_at,expires_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(s.id, s.tenantId, s.docId, s.payload, s.payloadChars, s.sha256, s.objectKey, s.createdBy, s.approvalId ?? null, s.createdAt, s.expiresAt);
  }


  async snapshotKnowledgeDocVersion(
    tenantId: string,
    doc: KnowledgeDoc,
    chunks: KnowledgeChunkRecord[],
    createdBy?: string,
  ): Promise<KnowledgeDocVersionSummary> {
    const now = new Date().toISOString();
    const id = randomUUID();
    const maxRow = this.db
      .prepare('SELECT COALESCE(MAX(version_no), 0) AS m FROM knowledge_doc_versions WHERE tenant_id=? AND doc_id=?')
      .get(tenantId, doc.id) as { m: number } | undefined;
    const versionNo = Number(maxRow?.m ?? 0) + 1;
    this.db
      .prepare(
        `INSERT INTO knowledge_doc_versions (id,tenant_id,doc_id,version_no,title,source_type,doc_version,effective_date,content_length,created_by,created_at,snapshot)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(id, tenantId, doc.id, versionNo, doc.title, doc.sourceType ?? 'text', doc.docVersion ?? null, doc.effectiveDate ?? null, doc.content.length, createdBy ?? null, now, encodeKnowledgeVersionSnapshot(JSON.stringify({ doc, chunks })));
    // 每个文档最多保留最近 20 个历史版本，避免快照表无限增长。
    if (versionNo > 20) {
      this.db
        .prepare('DELETE FROM knowledge_doc_versions WHERE tenant_id=? AND doc_id=? AND version_no <= ?')
        .run(tenantId, doc.id, versionNo - 20);
    }
    const MAX_VERSION_BYTES = 20 * 1024 * 1024;
    for (;;) {
      const stats = this.db
        .prepare('SELECT COALESCE(SUM(length(CAST(snapshot AS BLOB))), 0) AS bytes, COUNT(*) AS n FROM knowledge_doc_versions WHERE tenant_id=? AND doc_id=?')
        .get(tenantId, doc.id) as { bytes: number; n: number };
      if (stats.bytes <= MAX_VERSION_BYTES || stats.n <= 1) break;
      this.db
        .prepare('DELETE FROM knowledge_doc_versions WHERE id = (SELECT id FROM knowledge_doc_versions WHERE tenant_id=? AND doc_id=? ORDER BY version_no ASC LIMIT 1)')
        .run(tenantId, doc.id);
    }
    return {
      id, tenantId, docId: doc.id, versionNo, title: doc.title, sourceType: doc.sourceType ?? 'text',
      docVersion: doc.docVersion, effectiveDate: doc.effectiveDate, contentLength: doc.content.length,
      createdBy, createdAt: now,
    };
  }

  async listKnowledgeDocVersions(tenantId: string, docId: string): Promise<KnowledgeDocVersionSummary[]> {
    const rows = this.db
      .prepare('SELECT id,tenant_id,doc_id,version_no,title,source_type,doc_version,effective_date,content_length,created_by,created_at FROM knowledge_doc_versions WHERE tenant_id=? AND doc_id=? ORDER BY version_no DESC')
      .all(tenantId, docId) as Record<string, unknown>[];
    return rows.map((row) => {
      const { snapshot: _snapshot, ...summary } = knowledgeDocVersionFromRow(row);
      return summary;
    });
  }

  async getKnowledgeDocVersion(tenantId: string, docId: string, versionId: string): Promise<KnowledgeDocVersion | undefined> {
    const row = this.db
      .prepare('SELECT * FROM knowledge_doc_versions WHERE tenant_id=? AND doc_id=? AND id=?')
      .get(tenantId, docId, versionId) as Record<string, unknown> | undefined;
    return row ? knowledgeDocVersionFromRow(row) : undefined;
  }

  async listReferencedObjectKeys(): Promise<string[]> {
    const rows = this.db
      .prepare(
        `SELECT object_key AS k FROM library_items WHERE object_key IS NOT NULL AND object_key <> ''
         UNION SELECT source_object_key FROM knowledge_docs WHERE source_object_key IS NOT NULL AND source_object_key <> ''
         UNION SELECT object_key FROM knowledge_doc_staging WHERE object_key IS NOT NULL AND object_key <> ''
         UNION SELECT object_key FROM knowledge_page_images WHERE object_key IS NOT NULL AND object_key <> ''`,
      )
      .all() as Array<{ k: string }>;
    return rows.map((row) => String(row.k));
  }

  // 运行时设置（平台级键值，迁移 0015）
  async getRuntimeSetting(key: string): Promise<string | undefined> {
    const row = this.db
      .prepare('SELECT value FROM runtime_settings WHERE setting_key=?')
      .get(key) as { value?: string } | undefined;
    return row?.value;
  }

  async listRuntimeSettings(): Promise<Record<string, string>> {
    const rows = this.db
      .prepare('SELECT setting_key, value FROM runtime_settings')
      .all() as Array<{ setting_key: string; value: string }>;
    return Object.fromEntries(rows.map((row) => [String(row.setting_key), String(row.value)]));
  }

  async setRuntimeSetting(key: string, value: string, updatedBy: string): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO runtime_settings (setting_key, value, updated_by, updated_at) VALUES (?,?,?,?)
         ON CONFLICT(setting_key) DO UPDATE SET
           value=excluded.value, updated_by=excluded.updated_by, updated_at=excluded.updated_at`,
      )
      .run(key, value, updatedBy, new Date().toISOString());
  }

  async deleteRuntimeSetting(key: string): Promise<boolean> {
    return this.db.prepare('DELETE FROM runtime_settings WHERE setting_key=?').run(key).changes > 0;
  }

  async getKnowledgeStaging(tenantId: string, id: string): Promise<KnowledgeDocStaging | undefined> {
    const r = this.db.prepare('SELECT * FROM knowledge_doc_staging WHERE tenant_id=? AND id=?').get(tenantId, id) as Record<string, unknown> | undefined;
    return r ? knowledgeStagingFromRow(r) : undefined;
  }

  async deleteKnowledgeStaging(tenantId: string, id: string): Promise<boolean> {
    return this.db.prepare('DELETE FROM knowledge_doc_staging WHERE tenant_id=? AND id=?').run(tenantId, id).changes === 1;
  }

  async deleteExpiredKnowledgeStaging(nowIso: string): Promise<number> {
    return this.db.prepare('DELETE FROM knowledge_doc_staging WHERE expires_at <= ?').run(nowIso).changes;
  }

  async replaceKnowledgePageImages(tenantId: string, docId: string, rows: KnowledgePageImageRecord[]): Promise<void> {
    const run = this.db.transaction(() => {
      this.db.prepare('DELETE FROM knowledge_page_images WHERE tenant_id=? AND doc_id=?').run(tenantId, docId);
      const insert = this.db.prepare(
        `INSERT INTO knowledge_page_images (id,tenant_id,doc_id,page_no,object_key,embedding,embedding_dim,created_at)
         VALUES (?,?,?,?,?,?,?,?)`,
      );
      for (const r of rows) {
        insert.run(r.id, r.tenantId, r.docId, r.pageNo, r.objectKey, r.embedding ?? null, r.embeddingDim, r.createdAt);
      }
    });
    run();
  }

  async listKnowledgePageImages(tenantId: string, docId?: string): Promise<KnowledgePageImageRecord[]> {
    const rows = docId
      ? (this.db.prepare('SELECT * FROM knowledge_page_images WHERE tenant_id=? AND doc_id=? ORDER BY page_no').all(tenantId, docId) as Record<string, unknown>[])
      : (this.db.prepare('SELECT * FROM knowledge_page_images WHERE tenant_id=? ORDER BY doc_id, page_no').all(tenantId) as Record<string, unknown>[]);
    return rows.map(knowledgePageImageFromRow);
  }

  async listLibraryItems(scope: LibraryAccessScope, options?: LibraryListOptions): Promise<LibraryListPage> {
    return this.library.listLibraryItems(scope, options);
  }

  async listLibraryFolders(scope: LibraryAccessScope): Promise<LibraryItem[]> {
    return this.library.listLibraryFolders(scope);
  }

  async getLibraryItem(id: string, tenantId: string): Promise<LibraryItem | undefined> {
    return this.library.getLibraryItem(id, tenantId);
  }

  async getLibraryItems(ids: string[], tenantId: string): Promise<LibraryItem[]> {
    return this.library.getLibraryItems(ids, tenantId);
  }

  async getLibraryUsage(scope: LibraryAccessScope & { space: LibrarySpace; spaceId?: string }, quotaBytes: number): Promise<LibraryUsage> {
    return this.library.getLibraryUsage(scope, quotaBytes);
  }

  async listLibrarySpaceUsage(scope: LibraryAccessScope & { space: LibrarySpace }, quotaBytes: number): Promise<LibrarySpaceUsage[]> {
    return this.library.listLibrarySpaceUsage(scope, quotaBytes);
  }

  async createLibraryItem(item: LibraryItem, quotas: LibraryQuotas): Promise<void> {
    return this.library.createLibraryItem(item, quotas);
  }

  async updateLibraryItem(item: LibraryItem, quotas: LibraryQuotas): Promise<void> {
    return this.library.updateLibraryItem(item, quotas);
  }

  async deleteLibraryItem(id: string, tenantId: string): Promise<boolean> {
    return this.library.deleteLibraryItem(id, tenantId);
  }

  async restoreLibraryItem(id: string, tenantId: string, quotas: LibraryQuotas): Promise<boolean> {
    return this.library.restoreLibraryItem(id, tenantId, quotas);
  }

  async purgeLibraryItem(id: string, tenantId: string): Promise<LibraryItem | undefined> {
    return this.library.purgeLibraryItem(id, tenantId);
  }

  async listLibraryTrash(scope: LibraryAccessScope, options?: Pick<LibraryListOptions, 'limit' | 'offset' | 'q'>): Promise<LibraryListPage> {
    return this.library.listLibraryTrash(scope, options);
  }

  async listExpiredLibraryTrash(cutoffIso: string, limit?: number): Promise<LibraryItem[]> {
    return this.library.listExpiredLibraryTrash(cutoffIso, limit);
  }

  async getLibrarySpaceRoles(tenantId: string, userId: string, deptIds: string[]): Promise<LibrarySpaceRoleMap> {
    return this.library.getLibrarySpaceRoles(tenantId, userId, deptIds);
  }

  async listLibrarySpaceMembers(tenantId: string, spaceId: string): Promise<LibrarySpaceMember[]> {
    return this.library.listLibrarySpaceMembers(tenantId, spaceId);
  }

  async upsertLibrarySpaceMember(member: LibrarySpaceMember): Promise<void> {
    return this.library.upsertLibrarySpaceMember(member);
  }

  async deleteLibrarySpaceMember(
    tenantId: string,
    spaceId: string,
    subjectType: LibraryMemberSubjectType,
    subjectId: string,
  ): Promise<boolean> {
    return this.library.deleteLibrarySpaceMember(tenantId, spaceId, subjectType, subjectId);
  }

  async listLibraryItemMembers(tenantId: string, itemId: string): Promise<LibraryItemMember[]> {
    return this.library.listLibraryItemMembers(tenantId, itemId);
  }

  async upsertLibraryItemMember(member: LibraryItemMember): Promise<void> {
    return this.library.upsertLibraryItemMember(member);
  }

  async deleteLibraryItemMember(
    tenantId: string,
    itemId: string,
    subjectType: LibraryMemberSubjectType,
    subjectId: string,
  ): Promise<boolean> {
    return this.library.deleteLibraryItemMember(tenantId, itemId, subjectType, subjectId);
  }

  async listLibraryFolderAclRoles(tenantId: string, userId: string, deptIds: string[]): Promise<LibrarySpaceRoleMap> {
    return this.library.listLibraryFolderAclRoles(tenantId, userId, deptIds);
  }

  async listLibraryFolderParents(tenantId: string): Promise<Record<string, string | undefined>> {
    return this.library.listLibraryFolderParents(tenantId);
  }

  async listLibraryFolderSubtreeIds(tenantId: string, rootIds: string[]): Promise<string[]> {
    return this.library.listLibraryFolderSubtreeIds(tenantId, rootIds);
  }

  async listLibraryItemVersions(tenantId: string, itemId: string): Promise<LibraryItemVersion[]> {
    return this.library.listLibraryItemVersions(tenantId, itemId);
  }

  async getLibraryItemVersion(tenantId: string, itemId: string, version: number): Promise<LibraryItemVersion | undefined> {
    return this.library.getLibraryItemVersion(tenantId, itemId, version);
  }

  async replaceLibraryItemContent(
    item: LibraryItem,
    previous: LibraryItemVersion,
    quotas: LibraryQuotas,
    retention: number,
  ): Promise<{ item: LibraryItem; prunedObjectKeys: string[] }> {
    return this.library.replaceLibraryItemContent(item, previous, quotas, retention);
  }

  async getAuthEpoch(tenantId: string, userId: string): Promise<AuthEpochRecord | undefined> {
    const row = this.db
      .prepare('SELECT * FROM auth_epochs WHERE tenant_id=? AND user_id=?')
      .get(tenantId, userId) as any;
    if (!row) return undefined;
    return {
      tenantId: String(row.tenant_id),
      userId: String(row.user_id),
      epoch: Number(row.epoch),
      revokedAt: Number(row.revoked_at),
      fingerprint: row.fingerprint === null || row.fingerprint === undefined ? undefined : String(row.fingerprint),
      updatedAt: String(row.updated_at),
    };
  }

  async bumpAuthEpoch(tenantId: string, userId: string): Promise<AuthEpochRecord> {
    const now = Date.now();
    const updatedAt = new Date(now).toISOString();
    // 单条语句完成「不存在则插入、存在则 epoch+1」—— 原子递增。
    // revoked_at 取「旧值与新值的较大者」：时钟回拨也不会让已撤权的令牌复活。
    // 指纹**不在这里写**：指纹属于「观察到的状态」，由 setAuthEpochFingerprint 单独维护，
    // 免得把「平台自己刚做的改动」当成「外部改动」再撤一次权。
    const row = this.db
      .prepare(
        `INSERT INTO auth_epochs (tenant_id,user_id,epoch,revoked_at,fingerprint,updated_at)
         VALUES (?,?,1,?,NULL,?)
         ON CONFLICT(tenant_id,user_id) DO UPDATE SET
           epoch = epoch + 1,
           revoked_at = MAX(revoked_at, excluded.revoked_at),
           updated_at = excluded.updated_at
         RETURNING tenant_id,user_id,epoch,revoked_at,fingerprint,updated_at`,
      )
      .get(tenantId, userId, now, updatedAt) as any;
    return {
      tenantId: String(row.tenant_id),
      userId: String(row.user_id),
      epoch: Number(row.epoch),
      revokedAt: Number(row.revoked_at),
      fingerprint: row.fingerprint === null || row.fingerprint === undefined ? undefined : String(row.fingerprint),
      updatedAt: String(row.updated_at),
    };
  }

  async ensureAuthEpoch(tenantId: string, userId: string, fingerprint: string): Promise<AuthEpochRecord> {
    const existing = await this.getAuthEpoch(tenantId, userId);
    if (existing) return existing;
    this.db
      .prepare(
        `INSERT INTO auth_epochs (tenant_id,user_id,epoch,revoked_at,fingerprint,updated_at)
         VALUES (?,?,1,0,?,?)
         ON CONFLICT(tenant_id,user_id) DO NOTHING`,
      )
      .run(tenantId, userId, fingerprint, new Date().toISOString());
    const row = await this.getAuthEpoch(tenantId, userId);
    // 并发下另一个写入者可能已经建好这行 —— 取到即可。
    if (!row) throw new Error('撤权记录建立失败');
    return row;
  }

  async setAuthEpochFingerprint(tenantId: string, userId: string, fingerprint: string): Promise<void> {
    this.db
      .prepare('UPDATE auth_epochs SET fingerprint=?, updated_at=? WHERE tenant_id=? AND user_id=?')
      .run(fingerprint, new Date().toISOString(), tenantId, userId);
  }

  async upsertWorkflowTrigger(record: WorkflowTriggerRecord): Promise<boolean> {
    const workflow = await this.getWorkflow(record.tenantId, record.workflowId);
    if (!workflow || workflow.deletedAt) return false;
    const result = this.db.prepare(
      `INSERT INTO workflow_triggers
        (id,tenant_id,workflow_id,kind,enabled,config_json,secret_hash,temporal_schedule_id,created_by,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,enabled=excluded.enabled,
         config_json=excluded.config_json,secret_hash=excluded.secret_hash,
         temporal_schedule_id=excluded.temporal_schedule_id,updated_at=excluded.updated_at
       WHERE workflow_triggers.tenant_id=?`,
    ).run(
      record.id, record.tenantId, record.workflowId, record.kind, record.enabled ? 1 : 0,
      requireJsonField(record.config, '触发器配置'), record.verificationKey ?? null,
      record.temporalScheduleId ?? null, record.createdBy,
      normalizeTimestamp(record.createdAt), normalizeTimestamp(record.updatedAt), record.tenantId,
    );
    return result.changes === 1;
  }

  async getWorkflowTrigger(tenantId: string, id: string): Promise<WorkflowTriggerRecord | undefined> {
    const row = this.db.prepare('SELECT * FROM workflow_triggers WHERE id=? AND tenant_id=?').get(id, tenantId);
    return row ? mapWorkflowTriggerRow(row) : undefined;
  }

  async releaseWebhookReceipt(tenantId: string, triggerId: string, bodyHash: string): Promise<boolean> {
    const result = this.db.prepare(
      'DELETE FROM workflow_webhook_receipts WHERE tenant_id=? AND trigger_id=? AND body_hash=?',
    ).run(tenantId, triggerId, bodyHash);
    return result.changes === 1;
  }

  async listWorkflowTriggers(tenantId: string, workflowId?: string): Promise<WorkflowTriggerRecord[]> {
    const rows = this.db.prepare(
      `SELECT * FROM workflow_triggers WHERE tenant_id=?
       ${workflowId ? 'AND workflow_id=?' : ''} ORDER BY created_at,id`,
    ).all(...(workflowId ? [tenantId, workflowId] : [tenantId]));
    return rows.map(mapWorkflowTriggerRow);
  }

  async deleteWorkflowTrigger(tenantId: string, id: string): Promise<boolean> {
    return this.db.prepare('DELETE FROM workflow_triggers WHERE id=? AND tenant_id=?').run(id, tenantId).changes === 1;
  }

  async claimWebhookReceipt(
    tenantId: string,
    triggerId: string,
    bodyHash: string,
    receivedAt: string,
    ttlMs?: number,
  ): Promise<boolean> {
    // 回执过期：**同一份正文超过 ttl 之后可以再次触发**。
    // 回执表只增不减的话，「用同一份正文再触发一次」会被永久丢弃。
    // 过期回执在认领时顺手清掉（不引入新表结构：received_at 已在表里）。
    if (ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs > 0) {
      const cutoff = new Date(Date.now() - ttlMs).toISOString();
      this.db.prepare(
        'DELETE FROM workflow_webhook_receipts WHERE tenant_id=? AND trigger_id=? AND received_at<?',
      ).run(tenantId, triggerId, cutoff);
    }
    const result = this.db.prepare(
      'INSERT OR IGNORE INTO workflow_webhook_receipts (tenant_id,trigger_id,body_hash,received_at) VALUES (?,?,?,?)',
    ).run(tenantId, triggerId, bodyHash, normalizeTimestamp(receivedAt));
    return result.changes === 1;
  }

  async setWorkflowDisabled(tenantId: string, id: string, disabledAt: string | undefined, actor?: WorkflowActor): Promise<boolean> {
    const workflow = await this.getWorkflow(tenantId, id);
    if (!workflow || !canManageWorkflow(workflow, actor)) return false;
    const result = this.db.prepare('UPDATE workflows SET disabled_at=?,updated_at=? WHERE id=? AND tenant_id=?').run(
      disabledAt ?? null, new Date().toISOString(), id, tenantId,
    );
    return result.changes === 1;
  }

  async listAuthEpochs(): Promise<AuthEpochRecord[]> {
    const rows = this.db.prepare('SELECT * FROM auth_epochs ORDER BY tenant_id, user_id').all() as any[];
    return rows.map((r) => ({
      tenantId: String(r.tenant_id),
      userId: String(r.user_id),
      epoch: Number(r.epoch),
      revokedAt: Number(r.revoked_at),
      fingerprint: r.fingerprint === null || r.fingerprint === undefined ? undefined : String(r.fingerprint),
      updatedAt: String(r.updated_at),
    }));
  }

  // ── 知识检索证据链（Batch 2 / C1）────────────────────────────

  async createEvidence(record: EvidenceRecord): Promise<EvidenceRecord> {
    // —— 惰性清理：写入时顺手删掉过期记录（**节流**，见 `config.evidence.purgeIntervalMinutes`）。
    await this.purgeEvidenceIfDue();
    // 幂等：同 ID 重复签发不报错、不覆盖（证据 ID 不可复用）。
    this.db
      .prepare(
        `INSERT INTO evidence_records
           (id,tenant_id,user_id,session_id,run_id,tool_call_id,
            doc_id,doc_title,doc_sensitivity,content_hash,snippet,knowledge_version,scope,
            empty_result,tool_error,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO NOTHING`,
      )
      .run(
        record.id,
        record.tenantId,
        record.userId,
        record.sessionId ?? null,
        record.runId ?? null,
        record.toolCallId ?? null,
        record.docId,
        record.docTitle ?? null,
        record.docSensitivity ?? null,
        record.contentHash,
        record.snippet ?? null,
        record.knowledgeVersion ?? null,
        record.scope,
        record.emptyResult === undefined ? null : record.emptyResult ? 1 : 0,
        record.toolError === undefined ? null : record.toolError ? 1 : 0,
        record.createdAt,
      );
    const stored = await this.getEvidence(record.id);
    if (!stored) throw new Error('证据记录写入失败');
    return stored;
  }

  async getEvidence(id: string): Promise<EvidenceRecord | undefined> {
    const row = this.db.prepare('SELECT * FROM evidence_records WHERE id=?').get(id) as any;
    if (!row) return undefined;
    return toEvidenceRecord(row);
  }

  async purgeExpiredEvidence(now: number, retentionDays?: number): Promise<number> {
    const cutoff = evidenceCutoffIso(now, retentionDays);
    if (!cutoff) return 0;
    return this.db.prepare('DELETE FROM evidence_records WHERE created_at < ?').run(cutoff).changes;
  }

  async purgeExpiredAuditEvents(now: number, retentionDays?: number): Promise<number> {
    const cutoff = retentionCutoffIso(now, retentionDays, config.security.auditRetentionDays);
    if (!cutoff) return 0;
    return this.db.prepare('DELETE FROM audit_events WHERE ts < ?').run(cutoff).changes;
  }

  async purgeExpiredTraces(now: number, retentionDays?: number): Promise<number> {
    const cutoff = retentionCutoffIso(now, retentionDays, config.security.traceRetentionDays);
    if (!cutoff) return 0;
    return this.db.prepare('DELETE FROM traces WHERE ts < ?').run(cutoff).changes;
  }

  async purgeExpiredUsage(now: number, retentionDays?: number): Promise<number> {
    const cutoff = retentionCutoffMonth(now, retentionDays, config.security.usageRetentionDays);
    if (!cutoff) return 0;
    return this.db.prepare('DELETE FROM usage WHERE month < ?').run(cutoff).changes;
  }

  async purgeExpiredSessionMessages(now: number, retentionDays?: number): Promise<number> {
    const cutoff = retentionCutoffIso(now, retentionDays, config.security.sessionMessageRetentionDays);
    if (!cutoff) return 0;
    return this.db
      .prepare('DELETE FROM messages WHERE session_id IN (SELECT id FROM sessions WHERE updated_at < ?)')
      .run(cutoff).changes;
  }

  /**
   * 惰性清理的**节流**：距上次自动清理不足间隔就不清。
   *
   * ⚠ 节流状态是**进程内**的 ⇒ 多副本各清各的（删除幂等，无害）；
   * 重启后第一次写入会清一次（也无害）。
   */
  private async purgeEvidenceIfDue(): Promise<void> {
    const intervalMs = Math.max(0, config.evidence.purgeIntervalMinutes) * 60_000;
    if (intervalMs <= 0) return;
    const now = Date.now();
    if (this.lastEvidencePurgeAt !== undefined && now - this.lastEvidencePurgeAt < intervalMs) return;
    this.lastEvidencePurgeAt = now;
    try {
      await this.purgeExpiredEvidence(now);
    } catch {
      // 清理失败**不阻塞**写入 —— 证据链的可用性优先于「顺手清理」。
    }
  }

  async listEvidence(filter: {
    tenantId?: string;
    userId?: string;
    sessionId?: string;
    runId?: string;
    docId?: string;
  }): Promise<EvidenceRecord[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (column: string, value: string | undefined) => {
      if (value === undefined) return;
      where.push(`${column}=?`);
      params.push(value);
    };
    add('tenant_id', filter.tenantId);
    add('user_id', filter.userId);
    add('session_id', filter.sessionId);
    add('run_id', filter.runId);
    add('doc_id', filter.docId);
    const sql =
      `SELECT * FROM evidence_records` +
      (where.length ? ` WHERE ${where.join(' AND ')}` : '') +
      ` ORDER BY created_at DESC, id ASC`;
    const rows = this.db.prepare(sql).all(...(params as any[])) as any[];
    return rows.map((r) => toEvidenceRecord(r));
  }

  // ── MCP 身份断言的防重放（Batch 2 / C4）─────────────────────

  async claimMcpAssertionJti(audience: string, jti: string, expiresAt: number): Promise<boolean> {
    // 惰性清理：顺手删掉已过期的行（不需要定时任务）。
    this.db.prepare('DELETE FROM mcp_assertion_jti WHERE expires_at < ?').run(Date.now());
    // INSERT OR IGNORE + changes：并发下同一 jti 只有一个能插进去。
    const info = this.db
      .prepare(
        `INSERT OR IGNORE INTO mcp_assertion_jti (audience, jti, expires_at, created_at)
         VALUES (?,?,?,?)`,
      )
      .run(audience, jti, expiresAt, new Date().toISOString());
    return info.changes > 0;
  }

  async purgeExpiredMcpAssertionJti(now: number): Promise<number> {
    const info = this.db.prepare('DELETE FROM mcp_assertion_jti WHERE expires_at < ?').run(now);
    return info.changes;
  }
}
