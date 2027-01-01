/**
 * PostgreSQL 元数据存储实现（对应 3.1 存储组件 PostgreSQL 16 —— 全平台元数据）。
 *
 * 与 SqliteMetadataStore 接口完全一致，通过 STORE_KIND=postgres 切换。
 * Schema 与 SQLite 版保持同构，差异仅在类型与占位符。
 */
import { randomUUID } from 'node:crypto';
import { Pool, type PoolClient, type QueryConfig } from 'pg';
import { config } from '../config.js';
import { approvalAssignmentOf } from '../types.js';
import type {
  Application,
  ApplicationReferenceCounts,
  ApprovalRequest,
  LibraryItemMember,
  LibraryItemVersion,
  LibraryMemberSubjectType,
  LibrarySpaceMember,
  LibrarySpaceRoleMap,
  AuditEvent,
  ProviderCredential,
  ProviderDefinition,
  Tenant,
  TraceRecord,
  VirtualModel,
  WorkflowApprovalVote,
} from '../types.js';
import { evidenceCutoffIso, retentionCutoffIso, retentionCutoffMonth, type EvidenceRecord } from '../evidence.js';

/** 审批表显式列投影（与 SQLite 侧同构；新增字段必须同步两处）。 */
const APPROVAL_SELECT_COLUMNS =
  'id, tenant_id, user_id, session_id, trace_id, tool, args, reason, status, created_at, decided_at, decided_by';

function approvalFromPgRow(row: any, votes: WorkflowApprovalVote[]): ApprovalRequest {
  const unpacked = unpackApprovalArgs(row.args);
  return {
    id: row.id,
    tenantId: row.tenant_id,
    userId: row.user_id,
    sessionId: row.session_id,
    traceId: row.trace_id,
    tool: row.tool,
    args: unpacked.args,
    identityScope: unpacked.identityScope,
    authorizationEpoch: unpacked.authorizationEpoch,
    reason: row.reason,
    status: row.status,
    createdAt: new Date(row.created_at).toISOString(),
    decidedAt: row.decided_at ? new Date(row.decided_at).toISOString() : undefined,
    decidedBy: row.decided_by ?? undefined,
    votes,
  };
}
import { sensitivitiesUpTo, type KnowledgeDocScope } from '../knowledge.js';
import {
  clampAuditLimit,
  packApprovalArgs,
  toEvidenceRecord,
  unpackApprovalArgs,
  knowledgeDocFromRow,
  type AuditListFilter,
  type ApprovalAssignmentUpdateResult,
  type AuthEpochRecord,
  type KnowledgeDoc,
  type KnowledgeDocSummaryRecord,
  type MessageRecord,
  type MetadataStore,
  type SessionRecord,
  type UsageRecord,
} from './metadata.js';
import {
  PG_WORKFLOW_SCHEMA,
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
  type WorkflowRecord,
  type WorkflowReviewQueueItem,
  type WorkflowRunAvailability,
  type WorkflowRunRecord,
  type WorkflowRunTransitionPatch,
  type WorkflowRunStatus,
  type WorkflowStepRunRecord,
  type WorkflowTemplateRecord,
  type WorkflowTemplateVersionRecord,
  type WorkflowTriggerRecord,
  type WorkflowVersionRecord,
  type WorkflowVisibility,
} from './workflow.js';
import {
  PG_WORKFLOW_BUDGET_SCHEMA,
  type WorkflowBudgetReservationRequest,
  type WorkflowBudgetReservationResult,
  type WorkflowBudgetSettlement,
  invalidWorkflowBudgetAmounts,
} from './workflow-budget.js';
import {
  type LibraryAccessScope,
  type LibraryItem,
  type LibraryListOptions,
  type LibraryListPage,
  type LibraryQuotas,
  type LibrarySpace,
  type LibrarySpaceUsage,
  type LibraryUsage,
} from './library.js';
import { PG_LIBRARY_SCHEMA, PgLibraryStore } from './library-pg.js';
import { escapeLikePattern } from './library.js';
import {
  resolveSkillListLimit,
  SKILL_POSTGRES_DDL,
  skillFromRow,
  skillWherePostgres,
  type SkillFilter,
  type SkillRecord,
  type SkillScope,
  type SkillStatus,
} from './skill.js';
import {
  LIBRARY_FOLLOWUPS_POSTGRES_DDL,
} from './library-followups.js';
import { RUNTIME_SETTINGS_POSTGRES_DDL } from './runtime-settings.js';
import { LIST_INDEXES_POSTGRES_DDL } from './list-indexes.js';
import { LIBRARY_ACTIVE_INDEXES_POSTGRES_DDL } from './library-active-indexes.js';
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
  KNOWLEDGE_PDF_POSTGRES_DDL,
  KNOWLEDGE_VERSIONS_POSTGRES_DDL,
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
  SKILL_TRIGGER_POSTGRES_DDL,
  parseTriggerKeywords,
  skillTriggerFromRow,
  skillTriggerWherePostgres,
  skillTriggerWhereSqlite,
  type SkillTriggerFilter,
  type SkillTriggerRecord,
} from './skill-trigger.js';

export interface PgMetadataStoreOptions {
  connectTimeoutMs?: number;
  statementTimeoutMs?: number;
  initQueryTimeoutMs?: number;
  initTimeoutMs?: number;
}

function positiveTimeout(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/**
 * 元数据表的 PostgreSQL DDL（含工作流表）。
 *
 * **导出**是为了让迁移器的 V1 baseline 能从同一份来源生成冻结快照 ——
 * 否则 V1 就得手抄一份，改一处漏一处的温床（设计稿 §2.1）。
 */
export const PG_METADATA_SCHEMA = `
CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, models JSONB NOT NULL DEFAULT '[]',
  tools JSONB NOT NULL DEFAULT '[]', knowledge_bases JSONB NOT NULL DEFAULT '[]',
  monthly_budget_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  monthly_token_budget DOUBLE PRECISION NOT NULL DEFAULT 0,
  enabled BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE TABLE IF NOT EXISTS applications (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL,
  qps_limit INTEGER NOT NULL DEFAULT 10, per_request_token_limit INTEGER NOT NULL DEFAULT 8000,
  monthly_budget_usd DOUBLE PRECISION NOT NULL DEFAULT 0, enabled BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE TABLE IF NOT EXISTS virtual_models (
  name TEXT PRIMARY KEY, description TEXT NOT NULL, targets JSONB NOT NULL DEFAULT '[]',
  scenarios JSONB NOT NULL DEFAULT '[]', enabled BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE TABLE IF NOT EXISTS provider_credentials (
  provider TEXT PRIMARY KEY, secret_cipher TEXT NOT NULL, source TEXT NOT NULL,
  updated_at TEXT NOT NULL, updated_by TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS provider_definitions (
  name TEXT PRIMARY KEY, base_url TEXT NOT NULL, protocol TEXT NOT NULL,
  auth_mode TEXT NOT NULL, accounts JSONB NOT NULL DEFAULT '["default"]', enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_by TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, title TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  app_id TEXT, skill_ids TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), tool_calls JSONB, tool_call_id TEXT, trace_id TEXT
);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, session_id TEXT NOT NULL,
  trace_id TEXT NOT NULL, tool TEXT NOT NULL, args JSONB NOT NULL DEFAULT '{}', reason TEXT NOT NULL,
  status TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at TIMESTAMPTZ, decided_by TEXT
);
CREATE TABLE IF NOT EXISTS approval_votes (
  approval_id TEXT NOT NULL, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approved','rejected')), comment TEXT, at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (approval_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_approval_votes_tenant_approval ON approval_votes(tenant_id, approval_id);
CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY, ts TIMESTAMPTZ NOT NULL DEFAULT now(), kind TEXT NOT NULL,
  tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT, dept_id TEXT, app_id TEXT,
  session_id TEXT, trace_id TEXT NOT NULL, model TEXT, provider TEXT, tool TEXT, server_id TEXT,
  prompt_tokens INTEGER, completion_tokens INTEGER, cost_usd DOUBLE PRECISION,
  status TEXT NOT NULL, reason TEXT, detail JSONB
);
CREATE TABLE IF NOT EXISTS traces (
  trace_id TEXT PRIMARY KEY, session_id TEXT, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
  name TEXT NOT NULL, ts TIMESTAMPTZ NOT NULL DEFAULT now(), input JSONB, output JSONB,
  prompt_tokens INTEGER NOT NULL DEFAULT 0, completion_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0, model TEXT, metadata JSONB DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS usage (
  scope TEXT NOT NULL, scope_id TEXT NOT NULL, month TEXT NOT NULL,
  prompt_tokens BIGINT NOT NULL DEFAULT 0, completion_tokens BIGINT NOT NULL DEFAULT 0,
  cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0, requests BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, scope_id, month)
);
CREATE TABLE IF NOT EXISTS knowledge_docs (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, dept_id TEXT NOT NULL, title TEXT NOT NULL,
  content TEXT NOT NULL, sensitivity TEXT NOT NULL, owner_id TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  source_type TEXT NOT NULL DEFAULT 'text', source_name TEXT, source_mime TEXT,
  source_size INTEGER, source_sha256 TEXT, source_object_key TEXT, page_count INTEGER,
  parse_quality TEXT, parse_version TEXT, chunk_count INTEGER NOT NULL DEFAULT 0,
  doc_version TEXT, effective_date TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_tenant_ts ON audit_events(tenant_id, ts DESC);
CREATE INDEX IF NOT EXISTS idx_audit_trace ON audit_events(trace_id);
CREATE INDEX IF NOT EXISTS idx_msg_session ON messages(session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(tenant_id, user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_docs_tenant ON knowledge_docs(tenant_id);
-- 撤权 epoch（Batch 2 / C5）：权威源。epoch 单调递增，revoked_at 只前移不后退。
CREATE TABLE IF NOT EXISTS auth_epochs (
  tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
  epoch INTEGER NOT NULL DEFAULT 1,
  revoked_at BIGINT NOT NULL DEFAULT 0,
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
  empty_result BOOLEAN, tool_error BOOLEAN,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_evidence_session ON evidence_records(tenant_id, session_id);
CREATE INDEX IF NOT EXISTS idx_evidence_doc ON evidence_records(doc_id);
-- MCP 身份断言的防重放（Batch 2 / C4）：记录已用过的 jti。
-- 只存 jti 与过期时刻，**不存断言内容**（断言里有身份信息）。
CREATE TABLE IF NOT EXISTS mcp_assertion_jti (
  audience TEXT NOT NULL,
  jti TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (audience, jti)
);
CREATE INDEX IF NOT EXISTS idx_mcp_jti_expires ON mcp_assertion_jti(expires_at);
${PG_WORKFLOW_SCHEMA}
${PG_WORKFLOW_BUDGET_SCHEMA}
${SKILL_POSTGRES_DDL}
${SKILL_TRIGGER_POSTGRES_DDL}
${KNOWLEDGE_PDF_POSTGRES_DDL}
${KNOWLEDGE_VERSIONS_POSTGRES_DDL}
${LIBRARY_FOLLOWUPS_POSTGRES_DDL}
${RUNTIME_SETTINGS_POSTGRES_DDL}
`;

export class PgMetadataStore implements MetadataStore {
  /** 实际引擎 —— 与 `config.store.kind` 的 `postgres` 档位对应。 */
  readonly kind = 'postgres' as const;

  private pool: Pool;
  private readonly library: PgLibraryStore;
  /** 上次**自动**清理证据记录的时刻（epoch 毫秒）—— 用于节流。 */
  private lastEvidencePurgeAt?: number;
  private readonly connectTimeoutMs: number;
  private readonly statementTimeoutMs: number;
  private readonly initQueryTimeoutMs: number;
  private readonly initTimeoutMs: number;

  constructor(connectionString: string, options: PgMetadataStoreOptions = {}) {
    this.connectTimeoutMs = positiveTimeout(options.connectTimeoutMs, config.store.pgConnectTimeoutMs);
    this.statementTimeoutMs = positiveTimeout(options.statementTimeoutMs, config.store.pgStatementTimeoutMs);
    this.initQueryTimeoutMs = positiveTimeout(options.initQueryTimeoutMs, config.store.pgInitQueryTimeoutMs);
    this.initTimeoutMs = positiveTimeout(options.initTimeoutMs, config.store.pgInitTimeoutMs);
    this.pool = new Pool({
      connectionString,
      max: 10,
      connectionTimeoutMillis: Math.min(this.connectTimeoutMs, this.initTimeoutMs),
    });
    this.library = new PgLibraryStore(this.pool);
  }

  async init(): Promise<void> {
    let client: PoolClient | undefined;
    let released = false;
    let destroyClient = false;
    let timedOut = false;
    let stage = 'connect';
    let timer: NodeJS.Timeout | undefined;
    const release = (destroy = false) => {
      if (!client || released) return;
      released = true;
      client.release(destroy);
    };
    const onClientError = () => {
      // node-postgres 会把同一错误交给活动查询；这里只防止 EventEmitter 未处理 error 直接终止进程。
    };
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        destroyClient = true;
        release(true);
        reject(new Error(`PostgreSQL 初始化总超时（${this.initTimeoutMs}ms，阶段 ${stage}）`));
      }, this.initTimeoutMs);
    });
    const initialization = (async () => {
      client = await this.pool.connect();
      client.on('error', onClientError);
      if (timedOut) {
        release(true);
        return;
      }
      const query = async (text: string, values?: unknown[]) => {
        try {
          const queryConfig: QueryConfig<unknown[]> & { query_timeout: number } = {
            text,
            values,
            query_timeout: this.initQueryTimeoutMs,
          };
          return await client!.query(queryConfig);
        } catch (error) {
          if (error instanceof Error && error.message === 'Query read timeout') destroyClient = true;
          throw error;
        }
      };
      /**
       * 补列（老库兼容）。
       *
       * 表名与列名都是内部常量，不来自外部输入 —— 这里拼 SQL 不会造成注入。
       */
      const addColumn = async (table: string, column: string, type: string) => {
        stage = `add_column ${table}.${column}`;
        await query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${column} ${type}`);
      };
      try {
        stage = 'BEGIN';
        await query('BEGIN');
        stage = 'set_config statement_timeout';
        await query(`SELECT set_config('statement_timeout', $1, true)`, [`${this.statementTimeoutMs}ms`]);
        stage = 'advisory_lock';
        await query('SELECT pg_advisory_xact_lock(1163155543)');
        const statements = [...PG_METADATA_SCHEMA.split(';'), ...PG_LIBRARY_SCHEMA.split(';')];
        for (let index = 0; index < statements.length; index++) {
          const sql = statements[index].trim();
          if (!sql) continue;
          stage = `schema_statement_${index + 1}`;
          await query(sql);
        }
        await addColumn('workflow_runs', 'missing_refs', 'JSONB');
        await addColumn('workflow_runs', 'recovered_from', 'TEXT');
        await addColumn('workflow_runs', 'concurrency_token', 'TEXT');
        await addColumn('workflow_versions', 'last_modified_by', 'TEXT');
        await addColumn('workflow_versions', 'submitted_at', 'TIMESTAMPTZ');
        await addColumn('workflow_step_runs', 'missing_refs', 'JSONB');
        await addColumn('workflow_step_runs', 'llm_calls', 'INTEGER NOT NULL DEFAULT 0 CHECK (llm_calls >= 0)');
        await addColumn('workflow_step_runs', 'tool_calls', 'INTEGER NOT NULL DEFAULT 0 CHECK (tool_calls >= 0)');
        await addColumn('workflow_step_runs', 'transient_retries', 'INTEGER CHECK (transient_retries >= 0)');
        await addColumn('workflow_step_runs', 'repair_attempts', 'INTEGER CHECK (repair_attempts >= 0)');
        // 会话常驻技能：每轮自动带正文的那几张（用户钉住的）。
        await addColumn('sessions', 'skill_ids', "TEXT NOT NULL DEFAULT '[]'");
        // 技能应用级绑定 + 触发规则命中统计（迁移 0010 同口径；老库补列）。
        await addColumn('skills', 'app_ids', "TEXT NOT NULL DEFAULT '[]'");
        await addColumn('skill_triggers', 'hit_count', 'INTEGER NOT NULL DEFAULT 0');
        await addColumn('skill_triggers', 'last_hit_at', 'TEXT');
        await addColumn('workflows', 'dept_id', 'TEXT');
        await addColumn('workflows', 'source_template_id', 'TEXT');
        await addColumn('workflows', 'source_template_version', 'INTEGER');
        await addColumn('workflows', 'source_checksum', 'TEXT');
        await addColumn('workflows', 'disabled_at', 'TIMESTAMPTZ');
        await addColumn('workflow_runs', 'parent_run_id', 'TEXT');
        await addColumn('workflow_runs', 'depth', 'INTEGER NOT NULL DEFAULT 0 CHECK (depth >= 0 AND depth <= 4)');
        // 运行的应用上下文（迁移 0011 同口径；老库补列）。
        await addColumn('workflow_runs', 'app_id', 'TEXT');
        // 额度预留行的结算标记：结算后**保留行**并标记（重复结算、结算后同 attempt 再预留都幂等）。
        // 存量库靠这条补列（CREATE TABLE IF NOT EXISTS 不会给已有表加列）。
        await addColumn('workflow_budget_reservations', 'settled', 'INTEGER NOT NULL DEFAULT 0 CHECK (settled IN (0,1))');
        // 知识库 PDF 支持（见 docs/knowledge-pdf-design.md）：来源/解析元信息列（老库补列）。
        await addColumn('knowledge_docs', 'source_type', "TEXT NOT NULL DEFAULT 'text'");
        await addColumn('knowledge_docs', 'source_name', 'TEXT');
        await addColumn('knowledge_docs', 'source_mime', 'TEXT');
        await addColumn('knowledge_docs', 'source_size', 'INTEGER');
        await addColumn('knowledge_docs', 'source_sha256', 'TEXT');
        await addColumn('knowledge_docs', 'source_object_key', 'TEXT');
        // 后台 Contextual 状态（迁移 0012 同口径；老库补列）。
        await addColumn('knowledge_docs', 'contextual_status', 'TEXT');
        await addColumn('knowledge_docs', 'contextual_error', 'TEXT');
        await addColumn('knowledge_docs', 'contextual_updated_at', 'TEXT');
        await addColumn('knowledge_docs', 'page_count', 'INTEGER');
        await addColumn('knowledge_docs', 'parse_quality', 'TEXT');
        await addColumn('knowledge_docs', 'parse_version', 'TEXT');
        await addColumn('knowledge_docs', 'chunk_count', 'INTEGER NOT NULL DEFAULT 0');
        await addColumn('knowledge_docs', 'doc_version', 'TEXT');
        await addColumn('knowledge_docs', 'effective_date', 'TEXT');
        // 文件版本历史（迁移 0013 同口径；老库补列）。
        await addColumn('library_items', 'version', 'INTEGER NOT NULL DEFAULT 1');
        stage = 'library_trash_schema';
        await this.library.init(query);
        stage = 'list_query_indexes';
        for (const sql of LIST_INDEXES_POSTGRES_DDL.split(';')) {
          const statement = sql.trim();
          if (statement) await query(statement);
        }
        for (const sql of LIBRARY_ACTIVE_INDEXES_POSTGRES_DDL.split(';')) {
          const statement = sql.trim();
          if (statement) await query(statement);
        }
        stage = 'COMMIT';
        await query('COMMIT');
      } catch (error) {
        const failedStage = stage;
        if (!timedOut && !destroyClient) {
          stage = 'ROLLBACK';
          try {
            await query('ROLLBACK');
          } catch {
            destroyClient = true;
          }
        }
        stage = failedStage;
        throw error;
      }
    })();
    try {
      await Promise.race([initialization, deadline]);
    } catch (error) {
      if (timedOut) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`PostgreSQL 初始化失败（阶段 ${stage}）：${detail}`, { cause: error });
    } finally {
      if (timer) clearTimeout(timer);
      release(destroyClient);
      if (client && !destroyClient) client.removeListener('error', onClientError);
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async upsertTenant(t: Tenant): Promise<void> {
    await this.pool.query(
      `INSERT INTO tenants (id,name,models,tools,knowledge_bases,monthly_budget_usd,monthly_token_budget,enabled)
       VALUES ($1,$2,$3::jsonb,$4::jsonb,$5::jsonb,$6,$7,$8)
       ON CONFLICT (id) DO UPDATE SET name=excluded.name, models=excluded.models, tools=excluded.tools,
         knowledge_bases=excluded.knowledge_bases, monthly_budget_usd=excluded.monthly_budget_usd,
         monthly_token_budget=excluded.monthly_token_budget, enabled=excluded.enabled`,
      [t.id, t.name, JSON.stringify(t.models), JSON.stringify(t.tools), JSON.stringify(t.knowledgeBases), t.monthlyBudgetUsd, t.monthlyTokenBudget, t.enabled],
    );
  }

  async getTenant(id: string): Promise<Tenant | undefined> {
    const r = await this.pool.query('SELECT * FROM tenants WHERE id=$1', [id]);
    if (!r.rows.length) return undefined;
    const row = r.rows[0];
    return {
      id: row.id,
      name: row.name,
      models: row.models ?? [],
      tools: row.tools ?? [],
      knowledgeBases: row.knowledge_bases ?? [],
      monthlyBudgetUsd: Number(row.monthly_budget_usd),
      monthlyTokenBudget: Number(row.monthly_token_budget),
      enabled: row.enabled,
    };
  }

  async listTenants(): Promise<Tenant[]> {
    const r = await this.pool.query('SELECT id FROM tenants ORDER BY id');
    const out: Tenant[] = [];
    for (const row of r.rows) {
      const t = await this.getTenant(row.id);
      if (t) out.push(t);
    }
    return out;
  }

  async upsertApplication(a: Application): Promise<void> {
    await this.pool.query(
      `INSERT INTO applications (id,tenant_id,name,qps_limit,per_request_token_limit,monthly_budget_usd,enabled)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (id) DO UPDATE SET tenant_id=excluded.tenant_id, name=excluded.name,
         qps_limit=excluded.qps_limit, per_request_token_limit=excluded.per_request_token_limit,
         monthly_budget_usd=excluded.monthly_budget_usd, enabled=excluded.enabled`,
      [a.id, a.tenantId, a.name, a.qpsLimit, a.perRequestTokenLimit, a.monthlyBudgetUsd, a.enabled],
    );
  }

  async listApplications(tenantId?: string): Promise<Application[]> {
    const r = tenantId
      ? await this.pool.query('SELECT * FROM applications WHERE tenant_id=$1', [tenantId])
      : await this.pool.query('SELECT * FROM applications');
    return r.rows.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      name: row.name,
      qpsLimit: row.qps_limit,
      perRequestTokenLimit: row.per_request_token_limit,
      monthlyBudgetUsd: Number(row.monthly_budget_usd),
      enabled: row.enabled,
    }));
  }

  async deleteApplication(tenantId: string, id: string): Promise<boolean> {
    const r = await this.pool.query('DELETE FROM applications WHERE tenant_id=$1 AND id=$2', [tenantId, id]);
    return (r.rowCount ?? 0) > 0;
  }

  async countApplicationReferences(tenantId: string, appId: string): Promise<ApplicationReferenceCounts> {
    const skillRes = await this.pool.query(
      `SELECT COUNT(DISTINCT skill_id)::int AS n FROM skills
       WHERE app_ids::jsonb ? $1`,
      [appId],
    );
    const triggerRes = await this.pool.query(
      'SELECT config_json FROM workflow_triggers WHERE tenant_id=$1',
      [tenantId],
    );
    let triggers = 0;
    for (const row of triggerRes.rows as Array<{ config_json?: unknown }>) {
      try {
        const cfg = typeof row.config_json === 'string'
          ? JSON.parse(row.config_json || '{}')
          : row.config_json;
        if ((cfg as { appId?: unknown } | null)?.appId === appId) triggers += 1;
      } catch {
        // 坏 config 不会让引用检查整体失败
      }
    }
    const runRes = await this.pool.query(
      'SELECT COUNT(*)::int AS n FROM workflow_runs WHERE tenant_id=$1 AND app_id=$2',
      [tenantId, appId],
    );
    const sessionRes = await this.pool.query(
      'SELECT COUNT(*)::int AS n FROM sessions WHERE tenant_id=$1 AND app_id=$2',
      [tenantId, appId],
    );
    return {
      skills: Number(skillRes.rows[0]?.n ?? 0),
      triggers,
      workflowRuns: Number(runRes.rows[0]?.n ?? 0),
      sessions: Number(sessionRes.rows[0]?.n ?? 0),
    };
  }

  async upsertVirtualModel(m: VirtualModel): Promise<void> {
    await this.pool.query(
      `INSERT INTO virtual_models (name,description,targets,scenarios,enabled) VALUES ($1,$2,$3::jsonb,$4::jsonb,$5)
       ON CONFLICT (name) DO UPDATE SET description=excluded.description, targets=excluded.targets,
         scenarios=excluded.scenarios, enabled=excluded.enabled`,
      [m.name, m.description, JSON.stringify(m.targets), JSON.stringify(m.scenarios), m.enabled],
    );
  }

  async getVirtualModel(name: string): Promise<VirtualModel | undefined> {
    const r = await this.pool.query('SELECT * FROM virtual_models WHERE name=$1', [name]);
    if (!r.rows.length) return undefined;
    const row = r.rows[0];
    return {
      name: row.name,
      description: row.description,
      targets: row.targets ?? [],
      scenarios: row.scenarios ?? [],
      enabled: row.enabled,
    };
  }

  async listVirtualModels(): Promise<VirtualModel[]> {
    const r = await this.pool.query('SELECT name FROM virtual_models ORDER BY name');
    const out: VirtualModel[] = [];
    for (const row of r.rows) {
      const m = await this.getVirtualModel(row.name);
      if (m) out.push(m);
    }
    return out;
  }

  async deleteVirtualModel(name: string): Promise<boolean> {
    const result = await this.pool.query('DELETE FROM virtual_models WHERE name=$1', [name]);
    return (result.rowCount ?? 0) > 0;
  }

  async upsertProviderDefinition(p: ProviderDefinition): Promise<void> {
    await this.pool.query(
      `INSERT INTO provider_definitions (name,base_url,protocol,auth_mode,accounts,enabled,created_at,updated_at,updated_by)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9)
       ON CONFLICT (name) DO UPDATE SET base_url=excluded.base_url, protocol=excluded.protocol,
         auth_mode=excluded.auth_mode, accounts=excluded.accounts, enabled=excluded.enabled,
         updated_at=excluded.updated_at, updated_by=excluded.updated_by`,
      [p.name, p.baseUrl, p.protocol, p.authMode, JSON.stringify(p.accounts), p.enabled, p.createdAt, p.updatedAt, p.updatedBy],
    );
  }

  async getProviderDefinition(name: string): Promise<ProviderDefinition | undefined> {
    const result = await this.pool.query('SELECT * FROM provider_definitions WHERE name=$1', [name]);
    if (!result.rows.length) return undefined;
    const row = result.rows[0];
    return {
      name: row.name, baseUrl: row.base_url, protocol: row.protocol, authMode: row.auth_mode,
      accounts: row.accounts ?? ['default'], enabled: row.enabled,
      createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString(), updatedBy: row.updated_by,
    };
  }

  async listProviderDefinitions(): Promise<ProviderDefinition[]> {
    const result = await this.pool.query('SELECT name FROM provider_definitions ORDER BY name');
    const providers: ProviderDefinition[] = [];
    for (const row of result.rows) {
      const provider = await this.getProviderDefinition(row.name);
      if (provider) providers.push(provider);
    }
    return providers;
  }

  async deleteProviderDefinition(name: string): Promise<boolean> {
    const result = await this.pool.query('DELETE FROM provider_definitions WHERE name=$1', [name]);
    return (result.rowCount ?? 0) > 0;
  }

  // Provider 凭证（平台级，密文存储；见 8.5 凭证安全）

  async upsertProviderCredential(c: ProviderCredential): Promise<void> {
    await this.pool.query(
      `INSERT INTO provider_credentials (provider,secret_cipher,source,updated_at,updated_by)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (provider) DO UPDATE SET secret_cipher=excluded.secret_cipher,
         source=excluded.source, updated_at=excluded.updated_at, updated_by=excluded.updated_by`,
      [c.provider, c.secretCipher, c.source, c.updatedAt, c.updatedBy],
    );
  }

  async getProviderCredential(provider: string): Promise<ProviderCredential | undefined> {
    const r = await this.pool.query('SELECT * FROM provider_credentials WHERE provider=$1', [provider]);
    if (!r.rows.length) return undefined;
    const row = r.rows[0];
    return {
      provider: row.provider,
      secretCipher: row.secret_cipher,
      source: row.source,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
    };
  }

  async listProviderCredentials(): Promise<ProviderCredential[]> {
    const r = await this.pool.query('SELECT * FROM provider_credentials ORDER BY provider');
    return r.rows.map((row) => ({
      provider: row.provider,
      secretCipher: row.secret_cipher,
      source: row.source,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
    }));
  }

  async deleteProviderCredential(provider: string): Promise<boolean> {
    const r = await this.pool.query('DELETE FROM provider_credentials WHERE provider=$1', [provider]);
    return (r.rowCount ?? 0) > 0;
  }

  async createSession(s: SessionRecord): Promise<void> {
    await this.pool.query(
      'INSERT INTO sessions (id,tenant_id,user_id,title,created_at,updated_at,app_id,skill_ids) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [s.id, s.tenantId, s.userId, s.title, s.createdAt, s.updatedAt, s.appId ?? null, JSON.stringify(s.skillIds ?? [])],
    );
  }

  async updateSession(id: string, patch: Partial<SessionRecord>): Promise<void> {
    const cur = await this.getSession(id);
    if (!cur) return;
    const m = { ...cur, ...patch };
    await this.pool.query('UPDATE sessions SET title=$2, updated_at=$3, app_id=$4, skill_ids=$5 WHERE id=$1', [
      id,
      m.title,
      m.updatedAt,
      m.appId ?? null,
      JSON.stringify(m.skillIds ?? []),
    ]);
  }

  async getSession(id: string): Promise<SessionRecord | undefined> {
    const r = await this.pool.query('SELECT * FROM sessions WHERE id=$1', [id]);
    if (!r.rows.length) return undefined;
    const row = r.rows[0];
    return {
      id: row.id,
      tenantId: row.tenant_id,
      userId: row.user_id,
      title: row.title,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
      appId: row.app_id ?? undefined,
      skillIds: parseTriggerKeywords(row.skill_ids),
    };
  }

  async listSessions(tenantId: string, userId?: string): Promise<SessionRecord[]> {
    const r = userId
      ? await this.pool.query(`SELECT ${SESSION_SELECT_COLUMNS} FROM sessions WHERE tenant_id=$1 AND user_id=$2 ORDER BY updated_at DESC`, [tenantId, userId])
      : await this.pool.query(`SELECT ${SESSION_SELECT_COLUMNS} FROM sessions WHERE tenant_id=$1 ORDER BY updated_at DESC`, [tenantId]);
    return r.rows.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      userId: row.user_id,
      title: row.title,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
      appId: row.app_id ?? undefined,
      skillIds: parseTriggerKeywords(row.skill_ids),
    }));
  }

  async deleteSession(id: string): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM messages WHERE session_id=$1', [id]);
      const result = await client.query('DELETE FROM sessions WHERE id=$1', [id]);
      await client.query('COMMIT');
      return (result.rowCount ?? 0) > 0;
    } catch (err) {
      // 回滚本身可能失败（连接已断开），此时保留原始错误，避免掩盖真实原因
      try {
        await client.query('ROLLBACK');
      } catch {
        /* 忽略回滚失败，交由连接池丢弃该客户端 */
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async appendMessage(m: MessageRecord): Promise<void> {
    await this.pool.query(
      'INSERT INTO messages (id,session_id,role,content,created_at,tool_calls,tool_call_id,trace_id) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8)',
      [m.id, m.sessionId, m.role, m.content, m.createdAt, m.toolCalls ? JSON.stringify(m.toolCalls) : null, m.toolCallId ?? null, m.traceId ?? null],
    );
  }

  async listMessages(sessionId: string): Promise<MessageRecord[]> {
    const r = await this.pool.query(
      `SELECT ${MESSAGE_SELECT_COLUMNS} FROM messages WHERE session_id=$1 ORDER BY created_at ASC`,
      [sessionId],
    );
    return r.rows.map((row) => ({
      id: row.id,
      sessionId: row.session_id,
      role: row.role,
      content: row.content,
      createdAt: new Date(row.created_at).toISOString(),
      toolCalls: row.tool_calls ?? undefined,
      toolCallId: row.tool_call_id ?? undefined,
      traceId: row.trace_id ?? undefined,
    }));
  }

  async createApproval(a: ApprovalRequest): Promise<void> {
    await this.pool.query(
      `INSERT INTO approvals (id,tenant_id,user_id,session_id,trace_id,tool,args,reason,status,created_at,decided_at,decided_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12)`,
      [a.id, a.tenantId, a.userId, a.sessionId, a.traceId, a.tool, packApprovalArgs(a), a.reason, a.status, a.createdAt, a.decidedAt ?? null, a.decidedBy ?? null],
    );
  }

  async assignApprovalUsers(
    tenantId: string,
    id: string,
    userIds: string[],
  ): Promise<ApprovalAssignmentUpdateResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(
        'SELECT * FROM approvals WHERE id=$1 AND tenant_id=$2 FOR UPDATE', [id, tenantId],
      );
      if (!result.rows.length) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'not_found' };
      }
      const row = result.rows[0];
      if (row.status !== 'pending') {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'not_pending' };
      }
      const unpacked = unpackApprovalArgs(row.args);
      const assignment = approvalAssignmentOf(unpacked);
      if (!assignment) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'assignment_missing' };
      }
      if (assignment.mode !== 'all') {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'not_all_mode' };
      }
      if (assignment.userIds.length > 0) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'already_assigned' };
      }
      const assigned = [...new Set(userIds)];
      if (row.user_id && assigned.includes(row.user_id)) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'assignee_is_applicant' };
      }
      const rawAssignment = unpacked.args.assignment as Record<string, unknown>;
      const args = {
        ...unpacked.args,
        assignment: { ...rawAssignment, userIds: assigned },
      };
      await client.query('UPDATE approvals SET args=$3 WHERE id=$1 AND tenant_id=$2 AND status=$4', [
        id, tenantId,
        packApprovalArgs({
          args,
          identityScope: unpacked.identityScope,
          authorizationEpoch: unpacked.authorizationEpoch,
        }),
        'pending',
      ]);
      await client.query('COMMIT');
      return { ok: true };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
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
    const result = await this.pool.query(
      'UPDATE approvals SET status=$4, decided_at=$5, decided_by=$6 WHERE id=$1 AND tenant_id=$2 AND status=$3',
      [id, tenantId, fromStatus, m.status, m.decidedAt ?? null, m.decidedBy ?? null],
    );
    return result.rowCount === 1;
  }

  async appendApprovalVote(tenantId: string, approvalId: string, vote: WorkflowApprovalVote): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO approval_votes (approval_id,tenant_id,user_id,decision,comment,at)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (approval_id,user_id) DO NOTHING`,
      [approvalId, tenantId, vote.userId, vote.decision, vote.comment ?? null, vote.at],
    );
    return result.rowCount === 1;
  }

  async recordApprovalVoteAndTransition(
    tenantId: string,
    id: string,
    fromStatus: ApprovalRequest['status'],
    vote: WorkflowApprovalVote,
    decision: { decidedBy: string; decidedAt: string },
  ): Promise<{ recorded: boolean; transitioned: boolean }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query(
        'SELECT * FROM approvals WHERE id=$1 AND tenant_id=$2 FOR UPDATE', [id, tenantId],
      );
      if (!current.rows.length) {
        await client.query('ROLLBACK');
        return { recorded: false, transitioned: false };
      }
      const row = current.rows[0];
      if (row.status !== fromStatus) {
        await client.query('ROLLBACK');
        return { recorded: true, transitioned: false };
      }
      const assignment = approvalAssignmentOf(unpackApprovalArgs(row.args));
      if (assignment?.mode === 'all' && assignment.userIds.length === 0) {
        throw new Error('会签审批缺少具名审批人，不能记票');
      }
      const inserted = await client.query(
        `INSERT INTO approval_votes (approval_id,tenant_id,user_id,decision,comment,at)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (approval_id,user_id) DO NOTHING`,
        [id, tenantId, vote.userId, vote.decision, vote.comment ?? null, vote.at],
      );
      if (inserted.rowCount !== 1) {
        await client.query('ROLLBACK');
        return { recorded: false, transitioned: false };
      }
      const tally = await client.query(
        "SELECT COUNT(DISTINCT user_id)::int AS count FROM approval_votes WHERE approval_id=$1 AND decision='approved'", [id],
      );
      const approvedCount = Number(tally.rows[0].count);
      const required = assignment?.requiredApprovals ?? 1;
      const finalStatus = vote.decision === 'rejected' || approvedCount >= required ? vote.decision : 'pending';
      const updated = await client.query(
        'UPDATE approvals SET status=$4, decided_at=$5, decided_by=$6 WHERE id=$1 AND tenant_id=$2 AND status=$3',
        [id, tenantId, fromStatus, finalStatus,
          finalStatus === 'pending' ? null : decision.decidedAt,
          finalStatus === 'pending' ? null : decision.decidedBy],
      );
      if (updated.rowCount !== 1) throw new Error('审批状态迁移冲突，记票已回滚');
      await client.query('COMMIT');
      return { recorded: true, transitioned: true };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async listApprovalVotes(approvalId: string): Promise<WorkflowApprovalVote[]> {
    const result = await this.pool.query(
      'SELECT user_id,decision,comment,at FROM approval_votes WHERE approval_id=$1 ORDER BY at,user_id',
      [approvalId],
    );
    return result.rows.map((row) => ({
      userId: row.user_id, decision: row.decision, comment: row.comment ?? undefined,
      at: new Date(row.at).toISOString(),
    }));
  }

  async getApproval(id: string): Promise<ApprovalRequest | undefined> {
    const r = await this.pool.query(`SELECT ${APPROVAL_SELECT_COLUMNS} FROM approvals WHERE id=$1`, [id]);
    if (!r.rows.length) return undefined;
    return approvalFromPgRow(r.rows[0], await this.listApprovalVotes(id));
  }

  async pendingApprovalStats(): Promise<{ pending: number; oldestCreatedAt?: string }> {
    const r = await this.pool.query(
      "SELECT COUNT(*)::int AS pending, MIN(created_at) AS oldest FROM approvals WHERE status='pending'",
    );
    const row = r.rows[0] as { pending: number; oldest: Date | string | null } | undefined;
    const oldest = row?.oldest ? new Date(row.oldest).toISOString() : undefined;
    return { pending: Number(row?.pending ?? 0), ...(oldest ? { oldestCreatedAt: oldest } : {}) };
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
    if (filter.tenantId) { where.push(`tenant_id=$${args.length + 1}`); args.push(filter.tenantId); }
    if (filter.status) { where.push(`status=$${args.length + 1}`); args.push(filter.status); }
    if (filter.userId) { where.push(`user_id=$${args.length + 1}`); args.push(filter.userId); }
    if (filter.access) {
      // 审批 args 列有**两种格式**（见 packApprovalArgs）：
      //   旧：直接是业务 args（`{"assignment":{...}}`）；
      //   新：`{"__v":2,"args":{"assignment":{...}},"identityScope":...,"authorizationEpoch":...}`。
      // **工作流审批单一律是新格式**（HITL 写入时带 identityScope）。
      //
      // 可见性判定必须**先解包**再取 assignment：只查旧路径的话，新格式记录
      // 因为「assignment 不存在」会命中「无指派 ⇒ 全部可见」那一支，
      // 过滤对工作流审批单整体失效（谁都能看见别人被指派的审批单内容）。
      const eff = "COALESCE(args->'args', args)";
      const users = `CASE WHEN jsonb_typeof(${eff} #> '{assignment,userIds}')='array' THEN ${eff} #> '{assignment,userIds}' ELSE '[]'::jsonb END`;
      const roles = `CASE WHEN jsonb_typeof(${eff} #> '{assignment,roles}')='array' THEN ${eff} #> '{assignment,roles}' ELSE '[]'::jsonb END`;
      const hasUsers = `(jsonb_typeof(${eff} #> '{assignment,userIds}')='array' AND jsonb_array_length(${users})>0)`;
      const hasRoles = `(jsonb_typeof(${eff} #> '{assignment,roles}')='array' AND jsonb_array_length(${roles})>0)`;
      args.push(filter.access.userId);
      const named = `EXISTS (SELECT 1 FROM jsonb_array_elements_text(${users}) AS assigned_user(value) WHERE assigned_user.value=$${args.length})`;
      const roleValues = [...new Set(filter.access.roles)];
      let roleMatched = 'FALSE';
      if (roleValues.length > 0) {
        const placeholders = roleValues.map((value) => { args.push(value); return `$${args.length}`; });
        roleMatched = `EXISTS (SELECT 1 FROM jsonb_array_elements_text(${roles}) AS assigned_role(value)
          WHERE assigned_role.value IN (${placeholders.join(',')}))`;
      }
      where.push(`(
        ${eff}->'assignment' IS NULL OR ${eff}->'assignment'='null'::jsonb
        OR (${eff} #>> '{assignment,mode}'='all' AND (NOT ${hasUsers} OR ${named}))
        OR (COALESCE(${eff} #>> '{assignment,mode}','any')<>'all'
          AND ((NOT ${hasUsers} AND NOT ${hasRoles}) OR ${named} OR ${roleMatched}))
      )`);
    }
    const cursor = parseWorkflowCursor(filter.cursor);
    if (cursor) {
      args.push(cursor.sortKey, cursor.id);
      where.push(`(created_at, id) < ($${args.length - 1}, $${args.length})`);
    }
    const limit = filter.limit ?? 200;
    if (!Number.isInteger(limit) || limit < 1 || limit > 201) throw new TypeError('审批列表 limit 必须是 1–201 的整数');
    args.push(limit);
    const sql = `SELECT ${APPROVAL_SELECT_COLUMNS} FROM approvals ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY created_at DESC, id DESC LIMIT $${args.length}`;
    const r = await this.pool.query(sql, args);
    if (r.rows.length === 0) return [];
    // 批量取票：一次 `approval_id = ANY(...)` 查询替代逐行 N+1。
    const ids = r.rows.map((row) => String(row.id));
    const voteResult = await this.pool.query(
      `SELECT approval_id, user_id, decision, comment, at FROM approval_votes
       WHERE approval_id = ANY($1::text[]) ORDER BY at, user_id`,
      [ids],
    );
    const votesByApproval = new Map<string, WorkflowApprovalVote[]>();
    for (const v of voteResult.rows) {
      const approvalId = String(v.approval_id);
      const list = votesByApproval.get(approvalId) ?? [];
      list.push({
        userId: v.user_id,
        decision: v.decision,
        comment: v.comment ?? undefined,
        at: new Date(v.at).toISOString(),
      });
      votesByApproval.set(approvalId, list);
    }
    return r.rows.map((row) => approvalFromPgRow(row, votesByApproval.get(String(row.id)) ?? []));
  }

  async appendAudit(e: AuditEvent): Promise<void> {
    await this.pool.query(
      `INSERT INTO audit_events (id,ts,kind,tenant_id,user_id,role,dept_id,app_id,session_id,trace_id,
         model,provider,tool,server_id,prompt_tokens,completion_tokens,cost_usd,status,reason,detail)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20::jsonb)`,
      [e.id, e.ts, e.kind, e.tenantId, e.userId, e.role ?? null, e.deptId ?? null, e.appId ?? null,
       e.sessionId ?? null, e.traceId, e.model ?? null, e.provider ?? null, e.tool ?? null,
       e.serverId ?? null, e.promptTokens ?? null, e.completionTokens ?? null, e.costUsd ?? null,
       e.status, e.reason ?? null, e.detail ? JSON.stringify(e.detail) : null],
    );
  }

  async listAudit(filter: AuditListFilter): Promise<AuditEvent[]> {
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.tenantId) { where.push(`tenant_id=$${args.length + 1}`); args.push(filter.tenantId); }
    if (filter.kind) { where.push(`kind=$${args.length + 1}`); args.push(filter.kind); }
    if (filter.userId) { where.push(`user_id=$${args.length + 1}`); args.push(filter.userId); }
    if (filter.status) { where.push(`status=$${args.length + 1}`); args.push(filter.status); }
    if (filter.tool) { where.push(`tool=$${args.length + 1}`); args.push(filter.tool); }
    if (filter.model) { where.push(`model=$${args.length + 1}`); args.push(filter.model); }
    if (filter.appId) { where.push(`app_id=$${args.length + 1}`); args.push(filter.appId); }
    if (filter.reason) { where.push(`reason=$${args.length + 1}`); args.push(filter.reason); }
    // 时间区间按 ts 过滤（闭区间）。显式转 timestamptz，避免依赖会话时区。
    if (filter.from) { where.push(`ts >= $${args.length + 1}::timestamptz`); args.push(filter.from); }
    if (filter.to) { where.push(`ts <= $${args.length + 1}::timestamptz`); args.push(filter.to); }
    // 按 Trace 过滤：还原一次调用链时直接命中，不再受单页条数限制
    if (filter.traceId) { where.push(`trace_id=$${args.length + 1}`); args.push(filter.traceId); }
    // 游标：取 (ts,id) 之后 —— ts 更小，或 ts 相同且 id 更小（倒序排列）
    if (filter.cursor) {
      const base = args.length;
      where.push(`(ts < $${base + 1}::timestamptz OR (ts = $${base + 2}::timestamptz AND id < $${base + 3}))`);
      args.push(filter.cursor.ts, filter.cursor.ts, filter.cursor.id);
    }
    args.push(clampAuditLimit(filter.limit));
    const sql = `SELECT id, ts, kind, tenant_id, user_id, role, dept_id, app_id, session_id, trace_id,
      model, provider, tool, server_id, prompt_tokens, completion_tokens, cost_usd, status, reason, detail
      FROM audit_events ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ts DESC, id DESC LIMIT $${args.length}`;
    const r = await this.pool.query(sql, args);
    return r.rows.map((row) => ({
      id: row.id,
      ts: new Date(row.ts).toISOString(),
      kind: row.kind,
      tenantId: row.tenant_id,
      userId: row.user_id,
      role: row.role ?? undefined,
      deptId: row.dept_id ?? undefined,
      appId: row.app_id ?? undefined,
      sessionId: row.session_id ?? undefined,
      traceId: row.trace_id,
      model: row.model ?? undefined,
      provider: row.provider ?? undefined,
      tool: row.tool ?? undefined,
      serverId: row.server_id ?? undefined,
      promptTokens: row.prompt_tokens ?? undefined,
      completionTokens: row.completion_tokens ?? undefined,
      costUsd: row.cost_usd === null ? undefined : Number(row.cost_usd),
      status: row.status,
      reason: row.reason ?? undefined,
      detail: row.detail ?? undefined,
    }));
  }

  async sumAuditCostsByTrace(tenantId: string, traceIds: string[]): Promise<Record<string, number>> {
    if (traceIds.length === 0) return {};
    const result = await this.pool.query(
      `SELECT trace_id, SUM(cost_usd)::float8 AS cost_usd FROM audit_events
       WHERE tenant_id=$1 AND trace_id = ANY($2::text[]) GROUP BY trace_id`,
      [tenantId, traceIds],
    );
    return Object.fromEntries(result.rows.map((row) => [row.trace_id, Number(row.cost_usd ?? 0)]));
  }

  async appendTrace(t: TraceRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO traces (trace_id,session_id,tenant_id,user_id,name,ts,input,output,prompt_tokens,completion_tokens,cost_usd,model,metadata)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11,$12,$13::jsonb)
       ON CONFLICT (trace_id) DO UPDATE SET output=excluded.output, prompt_tokens=excluded.prompt_tokens,
         completion_tokens=excluded.completion_tokens, cost_usd=excluded.cost_usd`,
      [t.traceId, t.sessionId ?? null, t.tenantId, t.userId, t.name, t.ts,
       t.input ? JSON.stringify(t.input) : null, t.output ? JSON.stringify(t.output) : null,
       t.promptTokens, t.completionTokens, t.costUsd, t.model ?? null, JSON.stringify(t.metadata ?? {})],
    );
  }

  async listTraces(filter: {
    tenantId?: string;
    limit?: number;
    traceId?: string;
    cursor?: { ts: string; traceId: string };
  }): Promise<TraceRecord[]> {
    // 与 SQLite 侧同一归一（负数/非数字会直接让 PG 报错，必须挡住）
    const limit = clampAuditLimit(filter.limit);
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.tenantId) { where.push(`tenant_id=$${args.length + 1}`); args.push(filter.tenantId); }
    if (filter.traceId) { where.push(`trace_id=$${args.length + 1}`); args.push(filter.traceId); }
    // 游标：取 (ts, trace_id) 之后 —— ts 更小，或 ts 相同且 trace_id 更小（倒序排列）
    if (filter.cursor) {
      const base = args.length;
      where.push(`(ts < $${base + 1}::timestamptz OR (ts = $${base + 2}::timestamptz AND trace_id < $${base + 3}))`);
      args.push(filter.cursor.ts, filter.cursor.ts, filter.cursor.traceId);
    }
    args.push(limit);
    const r = await this.pool.query(
      `SELECT trace_id, session_id, tenant_id, user_id, name, ts, input, output, prompt_tokens, completion_tokens, cost_usd, model, metadata
       FROM traces ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ts DESC, trace_id DESC LIMIT $${args.length}`,
      args,
    );
    return r.rows.map((row) => ({
      traceId: row.trace_id,
      sessionId: row.session_id ?? undefined,
      tenantId: row.tenant_id,
      userId: row.user_id,
      name: row.name,
      ts: new Date(row.ts).toISOString(),
      input: row.input ?? undefined,
      output: row.output ?? undefined,
      promptTokens: row.prompt_tokens,
      completionTokens: row.completion_tokens,
      costUsd: Number(row.cost_usd),
      model: row.model ?? undefined,
      metadata: row.metadata ?? undefined,
    }));
  }

  async addUsage(u: UsageRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO usage (scope,scope_id,month,prompt_tokens,completion_tokens,cost_usd,requests)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (scope,scope_id,month) DO UPDATE SET
         prompt_tokens = usage.prompt_tokens + EXCLUDED.prompt_tokens,
         completion_tokens = usage.completion_tokens + EXCLUDED.completion_tokens,
         cost_usd = usage.cost_usd + EXCLUDED.cost_usd,
         requests = usage.requests + EXCLUDED.requests`,
      [u.scope, u.scopeId, u.month, u.promptTokens, u.completionTokens, u.costUsd, u.requests],
    );
  }

  async getUsage(scope: 'platform' | 'tenant' | 'app', scopeId: string, month: string): Promise<UsageRecord> {
    const r = await this.pool.query(
      'SELECT * FROM usage WHERE scope=$1 AND scope_id=$2 AND month=$3',
      [scope, scopeId, month],
    );
    if (!r.rows.length) return { scope, scopeId, month, promptTokens: 0, completionTokens: 0, costUsd: 0, requests: 0 };
    const row = r.rows[0];
    return {
      scope: row.scope,
      scopeId: row.scope_id,
      month: row.month,
      promptTokens: Number(row.prompt_tokens),
      completionTokens: Number(row.completion_tokens),
      costUsd: Number(row.cost_usd),
      requests: Number(row.requests),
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
    const args: unknown[] = [record.id, record.tenantId, ownerId, department.deptId ?? null, record.name,
      record.description ?? null, record.visibility, record.currentDraftVersion ?? null,
      record.latestPublishedVersion ?? null, sourceTemplateId, sourceTemplateVersion, sourceChecksum,
      normalizeTimestamp(record.createdAt), normalizeTimestamp(record.updatedAt),
      record.deletedAt === undefined ? null : normalizeTimestamp(record.deletedAt),
      // 显式提供了部门归属才覆盖，否则保留库中原值。
      department.provided];
    const where = ['workflows.tenant_id=excluded.tenant_id', 'workflows.deleted_at IS NULL'];
    // 所有权判定必须在 SQL 层生效：非管理员只能改写自己拥有的工作流。
    // owner_id 本身不参与更新 —— 创建后不可变，否则所有权可以被悄悄夺走。
    if (actor && !actor.isAdmin) {
      args.push(actor.userId);
      where.push(`workflows.owner_id=$${args.length}`);
    }
    const result = await this.pool.query(
      `INSERT INTO workflows (id,tenant_id,owner_id,dept_id,name,description,visibility,current_draft_version,
         latest_published_version,source_template_id,source_template_version,source_checksum,
         created_at,updated_at,deleted_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       ON CONFLICT(id) DO UPDATE SET
         dept_id=CASE WHEN $16 THEN excluded.dept_id ELSE workflows.dept_id END,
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
      args,
    );
    return result.rowCount === 1;
  }

  async getWorkflow(
    tenantId: string,
    id: string,
    actor?: WorkflowActor,
    options?: { includeDeleted?: boolean },
  ): Promise<WorkflowRecord | undefined> {
    const where = ['id=$1', 'tenant_id=$2'];
    const args: unknown[] = [id, tenantId];
    // 单条读与列表读口径一致：软删除的工作流默认读不到（列表默认也过滤 deleted_at）。
    // includeDeleted 用于内部判断「这一行是否存在」，以及 API 层展示已删除记录。
    if (!options?.includeDeleted) where.push('deleted_at IS NULL');
    // 可见范围谓词由共享实现生成，保证两端同构；省略 actor = 平台内部可信访问。
    where.push(...buildWorkflowVisibilityWhere({ actor }, (value) => {
      args.push(value);
      return `$${args.length}`;
    }));
    const result = await this.pool.query(
      `SELECT * FROM workflows WHERE ${where.join(' AND ')}`,
      args,
    );
    return result.rows.length ? mapWorkflowRow(result.rows[0]) : undefined;
  }

  async listWorkflowReviewQueue(filter: {
    tenantId: string;
    actor?: WorkflowActor;
    limit?: number;
    cursor?: string;
  }): Promise<WorkflowReviewQueueItem[]> {
    const where = [
      'w.tenant_id=$1',
      'w.deleted_at IS NULL',
      // 只看**当前草稿版本**处于审核中的工作流：
      // 审核指向的是 current_draft_version，不是历史上任何一个 in_review 版本。
      "v.status='in_review'",
    ];
    const args: unknown[] = [filter.tenantId];
    // 可见范围谓词与工作流列表同构（管理员不看可见范围限制）。
    where.push(...buildWorkflowVisibilityWhere(filter, (value) => {
      args.push(value);
      return `$${args.length}`;
    }, 'w'));
    const cursor = parseWorkflowCursor(filter.cursor);
    if (cursor) {
      args.push(cursor.sortKey, cursor.id);
      // 游标条件必须与 ORDER BY 用同一个表达式，否则翻页会漏条目或重复。
      where.push(`(COALESCE(v.submitted_at, v.created_at), w.id) < ($${args.length - 1}, $${args.length})`);
    }
    args.push(resolveWorkflowListLimit(filter.limit));
    const result = await this.pool.query(
      `SELECT w.id, w.name, w.owner_id, v.version, v.created_by, v.last_modified_by, v.submitted_at, v.created_at
       FROM workflows w
       JOIN workflow_versions v ON v.workflow_id = w.id AND v.version = w.current_draft_version
       WHERE ${where.join(' AND ')}
       ORDER BY COALESCE(v.submitted_at, v.created_at) DESC, w.id DESC LIMIT $${args.length}`,
      args,
    );
    return result.rows.map((row) => ({
      workflowId: row.id as string,
      name: row.name as string,
      ownerId: row.owner_id as string,
      version: row.version as number,
      createdBy: row.created_by as string,
      lastModifiedBy: (row.last_modified_by ?? undefined) as string | undefined,
      // 送审时刻优先；老库没有该列时回落到版本创建时间。
      submittedAt: normalizeTimestamp(row.submitted_at ?? row.created_at),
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
    const where = ['tenant_id=$1'];
    const args: unknown[] = [filter.tenantId];
    // ownerId 退化为纯 owner 过滤：不再承担授权语义（可见范围只看 actor）。
    if (filter.ownerId) { args.push(filter.ownerId); where.push(`owner_id=$${args.length}`); }
    if (!filter.includeDeleted) where.push('deleted_at IS NULL');
    // 可见范围谓词由共享实现生成，保证两端同构。
    where.push(...buildWorkflowVisibilityWhere(filter, (value) => {
      args.push(value);
      return `$${args.length}`;
    }));
    const cursor = parseWorkflowCursor(filter.cursor);
    if (cursor) {
      args.push(cursor.sortKey, cursor.id);
      where.push(`(updated_at, id) < ($${args.length - 1}, $${args.length})`);
    }
    args.push(resolveWorkflowListLimit(filter.limit));
    const result = await this.pool.query(
      `SELECT ${WORKFLOW_SELECT_COLUMNS} FROM workflows WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id DESC LIMIT $${args.length}`,
      args,
    );
    return result.rows.map(mapWorkflowRow);
  }

  async deleteWorkflow(tenantId: string, id: string, deletedAt: string, actor?: WorkflowActor): Promise<boolean> {
    const stamp = normalizeTimestamp(deletedAt);
    const args: unknown[] = [stamp, id, tenantId];
    const where = ['id=$2', 'tenant_id=$3', 'deleted_at IS NULL'];
    // 删除也是「编辑」：只有所有者或管理员可以删（见 3.2）。
    // 省略 actor = 平台内部可信操作。
    if (actor && !actor.isAdmin) {
      args.push(actor.userId);
      where.push(`owner_id=$${args.length}`);
    }
    const result = await this.pool.query(
      `UPDATE workflows SET deleted_at=$1, updated_at=$1 WHERE ${where.join(' AND ')}`,
      args,
    );
    return result.rowCount === 1;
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
    if (!await this.isWorkflowVersionMonotonic(record.tenantId, record.workflowId, record.version)) return false;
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
    const result = await this.pool.query(
      `INSERT INTO workflow_versions (workflow_id,version,tenant_id,definition_json,checksum,status,
         created_by,created_at,last_modified_by)
       VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9) ${conflict}`,
      [record.workflowId, record.version, record.tenantId, requireJsonField(record.definition, '工作流定义'), record.checksum,
       record.status, actor?.userId ?? record.createdBy, normalizeTimestamp(record.createdAt),
       // 没有已认证身份时留空：平台内部写入不冒充具体的人，判定时按 created_by 兜底。
       actor?.userId ?? null],
    );
    if (result.rowCount !== 1) return false;
    // 「当前草稿版本」指针由存储层维护（取大语义，调用方也可以显式推高）。
    await this.bumpWorkflowVersionPointer(record.tenantId, record.workflowId, 'current_draft_version', record.version);
    return true;
  }

  /**
   * 版本号是否满足单调递增。
   *
   * 已存在的版本号视为「更新这一版」，允许；新版本号必须大于该工作流已有的最大版本号。
   */
  private async isWorkflowVersionMonotonic(tenantId: string, workflowId: string, version: number): Promise<boolean> {
    const existing = await this.pool.query(
      `SELECT 1 FROM workflow_versions WHERE workflow_id=$1 AND tenant_id=$2 AND version=$3`,
      [workflowId, tenantId, version],
    );
    if (existing.rows.length) return true;
    const maxRow = await this.pool.query(
      `SELECT MAX(version) AS max_version FROM workflow_versions WHERE workflow_id=$1 AND tenant_id=$2`,
      [workflowId, tenantId],
    );
    return version > Number(maxRow.rows[0]?.max_version ?? 0);
  }

  /**
   * 把工作流的版本指针推到不小于给定版本号。
   *
   * 指针只增不减：调用方也可能通过 upsertWorkflow 传版本号，两边都按「取大」收敛，
   * 谁都不会把指针写回去。不动 updated_at —— 指针变化不应该让工作流在列表里
   * 重新排序、扰动 keyset 游标。
   */
  private async bumpWorkflowVersionPointer(
    tenantId: string,
    workflowId: string,
    // 取值只来自下面两个字面量，不接受外部输入。
    column: 'current_draft_version' | 'latest_published_version',
    version: number,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE workflows SET ${column}=CASE
         WHEN COALESCE(${column},0) >= $1 THEN ${column}
         ELSE $2 END
       WHERE id=$3 AND tenant_id=$4 AND deleted_at IS NULL`,
      [version, version, workflowId, tenantId],
    );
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
    const result = await this.pool.query(
      `UPDATE workflow_versions SET status='in_review', submitted_at=$4
       WHERE workflow_id=$1 AND version=$2 AND tenant_id=$3 AND status='draft'`,
      [workflowId, version, tenantId, normalizeTimestamp(at ?? new Date().toISOString())],
    );
    return result.rowCount === 1;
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
      'workflow_id=$4', 'version=$5', 'tenant_id=$6', "status='in_review'",
      // 软删除是终态：已删除的工作流不再接受审核。
      buildWorkflowNotDeletedCondition(),
    ];
    const args: unknown[] = [reviewer, normalizeTimestamp(review.at), review.comment, workflowId, version, tenantId];
    if (actor) {
      // 禁止自审：审核人不能是作者，也不能是最后改动内容的人。
      where.push(buildWorkflowSelfReviewCondition((value) => {
        args.push(value);
        return `$${args.length}`;
      }, actor.userId));
    }
    const result = await this.pool.query(
      `UPDATE workflow_versions SET status='rejected', reviewed_by=$1, reviewed_at=$2, review_comment=$3
       WHERE ${where.join(' AND ')}`,
      args,
    );
    return result.rowCount === 1;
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
      'workflow_id=$5', 'version=$6', 'tenant_id=$7',
      // 软删除是终态：已删除的工作流不再接受发布。
      buildWorkflowNotDeletedCondition(),
    ];
    const args: unknown[] = [reviewer, at, reviewer, at, workflowId, version, tenantId];
    if (actor) {
      // 审核流禁止作者自审；直接发布仅限管理员自己所有的工作流。
      where.push(buildWorkflowPublishBranchCondition((value) => {
        args.push(value);
        return `$${args.length}`;
      }, actor.userId));
    } else {
      // 平台内部发布（省略 actor）：允许审核流与草稿直发两种来源。
      where.push("status IN ('in_review','draft')");
    }
    const result = await this.pool.query(
      // 直发（draft）**不写审核留痕**：reviewed_by 是审核信息，直发没有审核人可写。
      // 写成发布人等于伪造「已审核」证据，事后无法区分「经审核发布」与「直接发布」。
      `UPDATE workflow_versions SET status='published',
         reviewed_by=CASE WHEN status='in_review' THEN $1 ELSE NULL END,
         reviewed_at=CASE WHEN status='in_review' THEN $2::timestamptz ELSE NULL::timestamptz END,
         published_by=$3, published_at=$4 WHERE ${where.join(' AND ')}`,
      args,
    );
    if (result.rowCount !== 1) return false;
    await this.bumpWorkflowVersionPointer(tenantId, workflowId, 'latest_published_version', version);
    return true;
  }

  async getWorkflowVersion(
    tenantId: string,
    workflowId: string,
    version: number,
    actor?: WorkflowActor,
  ): Promise<WorkflowVersionRecord | undefined> {
    // 版本的可见性跟随所属工作流：工作流不可见时版本也不可见。
    const where = ['workflow_id=$1', 'version=$2', 'tenant_id=$3'];
    const args: unknown[] = [workflowId, version, tenantId];
    where.push(...buildWorkflowVersionVisibilityWhere({ actor }, (value) => {
      args.push(value);
      return `$${args.length}`;
    }));
    const result = await this.pool.query(
      `SELECT v.* FROM workflow_versions v WHERE ${where.join(' AND ')}`,
      args,
    );
    return result.rows.length ? mapWorkflowVersionRow(result.rows[0]) : undefined;
  }

  async listWorkflowVersions(
    tenantId: string,
    workflowId: string,
    options?: { actor?: WorkflowActor; limit?: number; cursor?: string },
  ): Promise<WorkflowVersionRecord[]> {
    const where = ['workflow_id=$1', 'tenant_id=$2'];
    const args: unknown[] = [workflowId, tenantId];
    where.push(...buildWorkflowVersionVisibilityWhere({ actor: options?.actor }, (value) => {
      args.push(value);
      return `$${args.length}`;
    }));
    const cursor = parseWorkflowVersionCursor(options?.cursor);
    if (cursor !== undefined) {
      args.push(cursor);
      where.push(`version > $${args.length}`);
    }
    args.push(resolveWorkflowListLimit(options?.limit));
    const result = await this.pool.query(
      `SELECT v.* FROM workflow_versions v WHERE ${where.join(' AND ')} ORDER BY v.version LIMIT $${args.length}`,
      args,
    );
    return result.rows.map(mapWorkflowVersionRow);
  }

  async insertWorkflowRun(record: WorkflowRunRecord): Promise<boolean> {
    const workflow = await this.getWorkflow(record.tenantId, record.workflowId);
    if (!workflow || workflow.deletedAt) return false;
    // 模式与快照的组合先在应用层校验：CHECK 只作最后兜底（见 9.3）。
    assertWorkflowRunSnapshot(record.mode, record.definitionSnapshot !== undefined);
    assertWorkflowRunStatus(record.status);
    assertWorkflowLockVersion(record.lockVersion);
    assertWorkflowDepth(record.depth);
    const result = await this.pool.query(
      `INSERT INTO workflow_runs (id,tenant_id,workflow_id,workflow_version,initiator_id,app_id,identity_snapshot,
         input_json,mode,status,definition_snapshot,definition_checksum,trace_id,idempotency_key,lock_version,
         error_code,error_message,created_at,started_at,ended_at,updated_at,expires_at,missing_refs,recovered_from,parent_run_id,depth)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11::jsonb,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23::jsonb,$24,$25,$26)
       ON CONFLICT DO NOTHING`,
      [record.id, record.tenantId, record.workflowId, record.workflowVersion, record.initiatorId, record.appId ?? null,
       requireJsonField(record.identitySnapshot, '身份快照'), requireJsonField(record.input, '运行输入'), record.mode, record.status,
       record.definitionSnapshot === undefined ? null : requireJsonField(record.definitionSnapshot, '定义快照'),
       record.definitionChecksum, record.traceId, record.idempotencyKey ?? null, record.lockVersion,
       record.errorCode ?? null, record.errorMessage ?? null, normalizeTimestamp(record.createdAt),
       record.startedAt === undefined ? null : normalizeTimestamp(record.startedAt),
       record.endedAt === undefined ? null : normalizeTimestamp(record.endedAt),
       normalizeTimestamp(record.updatedAt),
       record.expiresAt === undefined ? null : normalizeTimestamp(record.expiresAt),
       record.missingRefs === undefined ? null : requireJsonField(record.missingRefs, '运行缺失引用'),
       record.recoveredFrom ?? null, record.parentRunId ?? null, assertWorkflowDepth(record.depth)],
    );
    return result.rowCount === 1;
  }

  async getWorkflowRun(tenantId: string, id: string, actor?: WorkflowActor): Promise<WorkflowRunRecord | undefined> {
    const where = ['r.id=$1', 'r.tenant_id=$2'];
    const args: unknown[] = [id, tenantId];
    // 运行可见范围判定在 SQL 层完成（R6）：发起人本人 / 工作流所有者 / 租户管理员。
    where.push(...buildWorkflowRunVisibilityWhere({ actor }, (value) => {
      args.push(value);
      return `$${args.length}`;
    }));
    const result = await this.pool.query(
      `SELECT r.* FROM workflow_runs r WHERE ${where.join(' AND ')}`,
      args,
    );
    return result.rows.length ? mapWorkflowRunRow(result.rows[0]) : undefined;
  }

  async getWorkflowRunByIdempotencyKey(
    tenantId: string,
    workflowId: string,
    initiatorId: string,
    key: string,
  ): Promise<WorkflowRunRecord | undefined> {
    const result = await this.pool.query(
      'SELECT * FROM workflow_runs WHERE tenant_id=$1 AND workflow_id=$2 AND initiator_id=$3 AND idempotency_key=$4',
      [tenantId, workflowId, initiatorId, key],
    );
    return result.rows.length ? mapWorkflowRunRow(result.rows[0]) : undefined;
  }

  async latestTriggeredRun(
    tenantId: string,
    triggerId: string,
  ): Promise<{ id: string; status: WorkflowRunStatus; createdAt: string } | undefined> {
    const result = await this.pool.query(
      `SELECT id, status, created_at FROM workflow_runs
       WHERE tenant_id=$1 AND idempotency_key LIKE $2
       ORDER BY created_at DESC, id DESC LIMIT 1`,
      [tenantId, `trigger:${triggerId}:%`],
    );
    const row = result.rows[0] as { id: string; status: WorkflowRunStatus; created_at: string } | undefined;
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
    const where = ['r.tenant_id=$1'];
    const args: unknown[] = [filter.tenantId];
    if (filter.workflowId) { args.push(filter.workflowId); where.push(`r.workflow_id=$${args.length}`); }
    if (filter.initiatorId) { args.push(filter.initiatorId); where.push(`r.initiator_id=$${args.length}`); }
    if (filter.status) { args.push(filter.status); where.push(`r.status=$${args.length}`); }
    if (filter.workflowAvailability) {
      const active = buildWorkflowNotDeletedCondition('r');
      where.push(filter.workflowAvailability === 'active' ? active : `NOT ${active}`);
    }
    if (filter.recoveredFrom) { args.push(filter.recoveredFrom); where.push(`r.recovered_from=$${args.length}`); }
    if (filter.parentRunId) { args.push(filter.parentRunId); where.push(`r.parent_run_id=$${args.length}`); }
    if (filter.from) { args.push(filter.from); where.push(`r.created_at>=$${args.length}::timestamptz`); }
    if (filter.to) { args.push(filter.to); where.push(`r.created_at<=$${args.length}::timestamptz`); }
    if (filter.errorCode) { args.push(filter.errorCode); where.push(`r.error_code=$${args.length}`); }
    if (filter.updatedBefore) {
      args.push(filter.updatedBefore);
      where.push(`r.updated_at<$${args.length}::timestamptz`);
    }
    // 运行可见范围判定在 SQL 层完成（R6）。
    where.push(...buildWorkflowRunVisibilityWhere({ actor: filter.actor }, (value) => {
      args.push(value);
      return `$${args.length}`;
    }));
    const cursor = parseWorkflowCursor(filter.cursor);
    if (cursor) {
      args.push(cursor.sortKey, cursor.id);
      where.push(`(r.created_at, r.id) < ($${args.length - 1}, $${args.length})`);
    }
    args.push(resolveWorkflowListLimit(filter.limit));
    const result = await this.pool.query(
      `SELECT r.* FROM workflow_runs r WHERE ${where.join(' AND ')} ORDER BY r.created_at DESC, r.id DESC LIMIT $${args.length}`,
      args,
    );
    return result.rows.map(mapWorkflowRunRow);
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
    const result = await this.pool.query(
      `UPDATE workflow_runs SET status=$1, error_code=$2, error_message=$3, started_at=$4, ended_at=$5,
         updated_at=$6, expires_at=$7, missing_refs=$8::jsonb, lock_version=lock_version+1
       WHERE id=$9 AND tenant_id=$10 AND status=$11 AND lock_version=$12`,
      [patch.status, errorCode ?? null, errorMessage ?? null, startedAt ?? null, endedAt ?? null,
       normalizeTimestamp(patch.updatedAt), expiresAt ?? null,
       missingRefs === undefined ? null : requireJsonField(missingRefs, '运行缺失引用'),
       id, tenantId, fromStatus, expectedLockVersion],
    );
    return result.rowCount === 1 ? this.getWorkflowRun(tenantId, id) : undefined;
  }

  async setWorkflowRunConcurrencyToken(tenantId: string, id: string, token: string | undefined): Promise<boolean> {
    const result = await this.pool.query(
      'UPDATE workflow_runs SET concurrency_token=$3 WHERE id=$1 AND tenant_id=$2',
      [id, tenantId, token ?? null],
    );
    return result.rowCount === 1;
  }

  async reserveWorkflowBudget(request: WorkflowBudgetReservationRequest): Promise<WorkflowBudgetReservationResult> {
    const invalid = invalidWorkflowBudgetAmounts(request);
    if (invalid) return { ok: false, code: 'invalid_budget_reservation', message: invalid };
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // 根运行的状态**只做参考读**（不加 FOR UPDATE）：
      // 计数的一致性由下面 workflow_run_budgets 那把行锁保证，
      // 而锁根运行行会让所有并行迭代的额度预留都串行到同一行上。
      const root = await client.query(
        'SELECT status FROM workflow_runs WHERE tenant_id=$1 AND id=$2',
        [request.tenantId, request.rootRunId],
      );
      if (!root.rows.length) {
        await client.query('ROLLBACK');
        return { ok: false, code: 'run_not_found', message: '运行树根运行不存在' };
      }
      if (!['queued', 'running', 'waiting_approval'].includes(root.rows[0].status)) {
        await client.query('ROLLBACK');
        return { ok: false, code: 'run_not_active', message: '运行树已进入终态，不能继续预留额度' };
      }
      await client.query(
        'INSERT INTO workflow_run_budgets (tenant_id,root_run_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
        [request.tenantId, request.rootRunId],
      );
      const locked = await client.query(
        'SELECT steps,llm_calls,tool_calls FROM workflow_run_budgets WHERE tenant_id=$1 AND root_run_id=$2 FOR UPDATE',
        [request.tenantId, request.rootRunId],
      );
      const budget = {
        steps: Number(locked.rows[0].steps),
        llm_calls: Number(locked.rows[0].llm_calls),
        tool_calls: Number(locked.rows[0].tool_calls),
      };
      const found = await client.query(
        `SELECT steps,llm_calls,tool_calls,settled FROM workflow_budget_reservations
         WHERE tenant_id=$1 AND root_run_id=$2 AND run_id=$3 AND node_id=$4 AND attempt=$5`,
        [request.tenantId, request.rootRunId, request.runId, request.nodeId, request.attempt],
      );
      const foundRow = found.rows[0];
      const existing = foundRow ? {
        steps: Number(foundRow.steps), llm_calls: Number(foundRow.llm_calls), tool_calls: Number(foundRow.tool_calls),
        settled: Number(foundRow.settled),
      } : undefined;
      if (existing) {
        // 已结算的预留：**额度已经按实际用量定案**，再预留就是空操作（幂等放行，不重复计数）。
        if (existing.settled === 1) {
          await client.query('COMMIT');
          return { ok: true, remaining: {
            steps: Math.max(0, request.limits.maxSteps - budget.steps),
            llm: Math.max(0, request.limits.maxLlmCalls - budget.llm_calls),
            tool: Math.max(0, request.limits.maxToolCalls - budget.tool_calls),
          } };
        }
        if (existing.steps !== request.steps || existing.llm_calls !== request.llmCalls || existing.tool_calls !== request.toolCalls) {
          await client.query('ROLLBACK');
          return { ok: false, code: 'budget_reservation_conflict', message: '同一节点尝试的额度预留不一致' };
        }
        // 未结算的预留：额度还没定案，剩余量要把这一笔退回（否则调用方会少看一截）。
        await client.query('COMMIT');
        return { ok: true, remaining: {
          steps: Math.max(0, request.limits.maxSteps - budget.steps + existing.steps),
          llm: Math.max(0, request.limits.maxLlmCalls - budget.llm_calls + existing.llm_calls),
          tool: Math.max(0, request.limits.maxToolCalls - budget.tool_calls + existing.tool_calls),
        } };
      }
      const exhausted = [
        { used: budget.steps, wanted: request.steps, limit: request.limits.maxSteps,
          code: 'step_limit_exceeded', label: '步骤数' },
        { used: budget.llm_calls, wanted: request.llmCalls, limit: request.limits.maxLlmCalls,
          code: 'llm_call_limit_exceeded', label: 'LLM 调用次数' },
        { used: budget.tool_calls, wanted: request.toolCalls, limit: request.limits.maxToolCalls,
          code: 'tool_call_limit_exceeded', label: '工具调用次数' },
      ].find((item) => item.used + item.wanted > item.limit);
      if (exhausted) {
        await client.query('ROLLBACK');
        return { ok: false, code: exhausted.code,
          message: `运行树${exhausted.label}超过上限 ${exhausted.limit}` };
      }
      await client.query(
        `INSERT INTO workflow_budget_reservations
         (tenant_id,root_run_id,run_id,node_id,attempt,steps,llm_calls,tool_calls) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [request.tenantId, request.rootRunId, request.runId, request.nodeId, request.attempt,
          request.steps, request.llmCalls, request.toolCalls],
      );
      await client.query(
        `UPDATE workflow_run_budgets SET steps=steps+$3,llm_calls=llm_calls+$4,tool_calls=tool_calls+$5
         WHERE tenant_id=$1 AND root_run_id=$2`,
        [request.tenantId, request.rootRunId, request.steps, request.llmCalls, request.toolCalls],
      );
      await client.query('COMMIT');
      return { ok: true, remaining: {
        steps: request.limits.maxSteps - budget.steps,
        llm: request.limits.maxLlmCalls - budget.llm_calls,
        tool: request.limits.maxToolCalls - budget.tool_calls,
      } };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async settleWorkflowBudget(request: WorkflowBudgetSettlement): Promise<void> {
    const invalid = invalidWorkflowBudgetAmounts(request);
    if (invalid) throw new TypeError(invalid);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'SELECT root_run_id FROM workflow_run_budgets WHERE tenant_id=$1 AND root_run_id=$2 FOR UPDATE',
        [request.tenantId, request.rootRunId],
      );
      const found = await client.query(
        `SELECT steps,llm_calls,tool_calls,settled FROM workflow_budget_reservations
         WHERE tenant_id=$1 AND root_run_id=$2 AND run_id=$3 AND node_id=$4 AND attempt=$5`,
        [request.tenantId, request.rootRunId, request.runId, request.nodeId, request.attempt],
      );
      const foundRow = found.rows[0];
      if (!foundRow) {
        await client.query('COMMIT');
        return;
      }
      // 重复结算是幂等的：已结算过就直接返回（不重复调整计数）。
      if (Number(foundRow.settled) === 1) {
        await client.query('COMMIT');
        return;
      }
      const existing = {
        steps: Number(foundRow.steps), llm_calls: Number(foundRow.llm_calls), tool_calls: Number(foundRow.tool_calls),
      };
      const steps = request.steps - existing.steps;
      const llmCalls = request.llmCalls - existing.llm_calls;
      const toolCalls = request.toolCalls - existing.tool_calls;
      const updated = await client.query(
        `UPDATE workflow_run_budgets SET steps=steps+$3,llm_calls=llm_calls+$4,tool_calls=tool_calls+$5
         WHERE tenant_id=$1 AND root_run_id=$2 AND steps+$3>=0 AND llm_calls+$4>=0 AND tool_calls+$5>=0`,
        [request.tenantId, request.rootRunId, steps, llmCalls, toolCalls],
      );
      if (updated.rowCount !== 1) throw new Error('运行树额度结算会破坏计数一致性');
      // 预留行**保留**并标记已结算：删掉的话，同一 (run,node,attempt) 再来一次预留
      // 会被当成新预留 → 计数被加第二遍（额度凭空少一半）。
      await client.query(
        `UPDATE workflow_budget_reservations
         SET steps=$6,llm_calls=$7,tool_calls=$8,settled=1
         WHERE tenant_id=$1 AND root_run_id=$2 AND run_id=$3 AND node_id=$4 AND attempt=$5`,
        [request.tenantId, request.rootRunId, request.runId, request.nodeId, request.attempt,
          request.steps, request.llmCalls, request.toolCalls],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async getWorkflowBudget(tenantId: string, rootRunId: string): Promise<{
    steps: number; llmCalls: number; toolCalls: number;
  } | undefined> {
    const result = await this.pool.query(
      'SELECT steps,llm_calls,tool_calls FROM workflow_run_budgets WHERE tenant_id=$1 AND root_run_id=$2',
      [tenantId, rootRunId],
    );
    if (!result.rows.length) return undefined;
    const row = result.rows[0];
    return {
      steps: Number(row.steps), llmCalls: Number(row.llm_calls), toolCalls: Number(row.tool_calls),
    };
  }

  async deleteWorkflowBudget(tenantId: string, rootRunId: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM workflow_budget_reservations WHERE tenant_id=$1 AND root_run_id=$2',
        [tenantId, rootRunId]);
      await client.query('DELETE FROM workflow_run_budgets WHERE tenant_id=$1 AND root_run_id=$2',
        [tenantId, rootRunId]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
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
    const result = await this.pool.query(
      `INSERT INTO workflow_step_runs (id,run_id,node_id,attempt,transient_retries,repair_attempts,status,input_json,output_json,error_code,
         error_message,approval_id,idempotency_key,side_effect_unknown,llm_calls,tool_calls,missing_refs,
         started_at,ended_at,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18,$19,$20,$21)
       ON CONFLICT(run_id,node_id) DO UPDATE SET
         attempt=GREATEST(workflow_step_runs.attempt, excluded.attempt),
         transient_retries=GREATEST(COALESCE(workflow_step_runs.transient_retries, GREATEST(workflow_step_runs.attempt - 1, 0)), excluded.transient_retries),
         repair_attempts=GREATEST(COALESCE(workflow_step_runs.repair_attempts, 0), excluded.repair_attempts),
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
         side_effect_unknown=workflow_step_runs.side_effect_unknown OR excluded.side_effect_unknown,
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
      [record.id, record.runId, record.nodeId, record.attempt,
       record.transientRetries ?? Math.max(0, record.attempt - 1), record.repairAttempts ?? 0, record.status,
       record.input === undefined ? null : requireJsonField(record.input, '步骤输入'),
       record.output === undefined ? null : requireJsonField(record.output, '步骤输出'), record.errorCode ?? null,
       record.errorMessage ?? null, record.approvalId ?? null, record.idempotencyKey ?? null,
       record.sideEffectUnknown, record.llmCalls ?? 0, record.toolCalls ?? 0,
       record.missingRefs === undefined ? null : requireJsonField(record.missingRefs, '步骤缺失引用'),
       record.startedAt === undefined ? null : normalizeTimestamp(record.startedAt),
       record.endedAt === undefined ? null : normalizeTimestamp(record.endedAt),
       normalizeTimestamp(record.createdAt), normalizeTimestamp(record.updatedAt)],
    );
    return result.rowCount === 1;
  }

  async getWorkflowStepRun(
    tenantId: string,
    runId: string,
    nodeId: string,
    actor?: WorkflowActor,
  ): Promise<WorkflowStepRunRecord | undefined> {
    const where = ['s.run_id=$1', 's.node_id=$2', 'r.tenant_id=$3'];
    const args: unknown[] = [runId, nodeId, tenantId];
    // 步骤可见性跟随其所属运行（R6）。
    where.push(...buildWorkflowRunVisibilityWhere({ actor }, (value) => {
      args.push(value);
      return `$${args.length}`;
    }));
    const result = await this.pool.query(
      `SELECT s.* FROM workflow_step_runs s JOIN workflow_runs r ON r.id=s.run_id
       WHERE ${where.join(' AND ')}`,
      args,
    );
    return result.rows.length ? mapWorkflowStepRunRow(result.rows[0]) : undefined;
  }

  async listWorkflowStepRuns(
    tenantId: string,
    runId: string,
    options?: { actor?: WorkflowActor; limit?: number; cursor?: string },
  ): Promise<WorkflowStepRunRecord[]> {
    const where = ['s.run_id=$1', 'r.tenant_id=$2'];
    const args: unknown[] = [runId, tenantId];
    // 步骤可见性跟随其所属运行（R6）。
    where.push(...buildWorkflowRunVisibilityWhere({ actor: options?.actor }, (value) => {
      args.push(value);
      return `$${args.length}`;
    }));
    const cursor = parseWorkflowCursor(options?.cursor);
    if (cursor) {
      args.push(cursor.sortKey, cursor.id);
      where.push(`(s.created_at, s.node_id) > ($${args.length - 1}, $${args.length})`);
    }
    args.push(resolveWorkflowListLimit(options?.limit));
    const result = await this.pool.query(
      `SELECT s.* FROM workflow_step_runs s JOIN workflow_runs r ON r.id=s.run_id
       WHERE ${where.join(' AND ')} ORDER BY s.created_at, s.node_id LIMIT $${args.length}`,
      args,
    );
    return result.rows.map(mapWorkflowStepRunRow);
  }

  async upsertTenantWorkflowTemplate(tenantId: string, record: WorkflowTemplateRecord): Promise<boolean> {
    if (record.scope !== 'tenant') return false;
    if (record.tenantId !== undefined && record.tenantId !== null && record.tenantId !== tenantId) return false;
    // 作用域与租户归属互斥先在应用层校验：CHECK 只作最后兜底（见 9.5）。
    assertWorkflowTemplateScope(record.scope, record.tenantId ?? tenantId);
    // 模板状态的 CHECK 先在应用层校验：两端错误类型与文案必须一致（见 9.5）。
    assertWorkflowTemplateStatus(record.status);
    const result = await this.pool.query(
      `INSERT INTO workflow_templates (id,scope,tenant_id,name,description,status,current_draft_version,
         latest_published_version,created_by,created_at,updated_at,deleted_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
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
      [record.id, 'tenant', tenantId, record.name, record.description ?? null,
       record.status, record.currentDraftVersion ?? null, record.latestPublishedVersion ?? null,
       record.createdBy, normalizeTimestamp(record.createdAt), normalizeTimestamp(record.updatedAt),
       record.deletedAt === undefined ? null : normalizeTimestamp(record.deletedAt)],
    );
    return result.rowCount === 1;
  }

  async upsertPlatformWorkflowTemplate(record: WorkflowTemplateRecord): Promise<boolean> {
    if (record.scope !== 'platform') return false;
    // 平台模板不能带租户归属：违反互斥约束时给统一领域错误，而不是驱动原始异常。
    assertWorkflowTemplateScope(record.scope, record.tenantId);
    // 模板状态的 CHECK 先在应用层校验：两端错误类型与文案必须一致（见 9.5）。
    assertWorkflowTemplateStatus(record.status);
    const result = await this.pool.query(
      `INSERT INTO workflow_templates (id,scope,tenant_id,name,description,status,current_draft_version,
         latest_published_version,created_by,created_at,updated_at,deleted_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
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
      [record.id, 'platform', null, record.name, record.description ?? null,
       record.status, record.currentDraftVersion ?? null, record.latestPublishedVersion ?? null,
       record.createdBy, normalizeTimestamp(record.createdAt), normalizeTimestamp(record.updatedAt),
       record.deletedAt === undefined ? null : normalizeTimestamp(record.deletedAt)],
    );
    return result.rowCount === 1;
  }

  async getWorkflowTemplate(tenantId: string, id: string): Promise<WorkflowTemplateRecord | undefined> {
    const result = await this.pool.query(
      `SELECT * FROM workflow_templates WHERE id=$1 AND deleted_at IS NULL
       AND (scope='platform' OR (scope='tenant' AND tenant_id=$2))`,
      [id, tenantId],
    );
    return result.rows.length ? mapWorkflowTemplateRow(result.rows[0]) : undefined;
  }

  async listWorkflowTemplates(
    tenantId: string,
    options?: { limit?: number; cursor?: string; q?: string },
  ): Promise<WorkflowTemplateRecord[]> {
    const where = ["deleted_at IS NULL", "(scope='platform' OR (scope='tenant' AND tenant_id=$1))"];
    const args: unknown[] = [tenantId];
    const cursor = parseWorkflowCursor(options?.cursor);
    if (cursor) {
      args.push(cursor.sortKey, cursor.id);
      where.push(`(updated_at, id) < ($${args.length - 1}, $${args.length})`);
    }
    // 名称 / 描述模糊匹配（大小写不敏感）。搜索词里的 `%` / `_` 不当通配符。
    const q = options?.q?.trim();
    if (q) {
      const pattern = `%${escapeLikePattern(q)}%`;
      args.push(pattern, pattern);
      where.push(`(name ILIKE $${args.length - 1} ESCAPE '\\' OR COALESCE(description,'') ILIKE $${args.length} ESCAPE '\\')`);
    }
    args.push(resolveWorkflowListLimit(options?.limit));
    const result = await this.pool.query(
      `SELECT ${WORKFLOW_TEMPLATE_SELECT_COLUMNS} FROM workflow_templates WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id DESC LIMIT $${args.length}`,
      args,
    );
    return result.rows.map(mapWorkflowTemplateRow);
  }

  // ── 技能（Skills）─────────────────────────────────────────────────
  // 可见性：平台级技能跨租户可见；租户级技能只本租户可见。
  // 管理面（visibility='all'）只有平台管理员会用到（assertAdmin 之后）。

  async listSkills(filter: SkillFilter & { limit?: number; offset?: number }): Promise<SkillRecord[]> {
    const { clause, args } = skillWherePostgres(filter);
    const limit = resolveSkillListLimit(filter.limit);
    const offset = Math.max(0, Math.trunc(filter.offset ?? 0));
    const limitPlaceholder = `$${args.length + 1}`;
    const offsetPlaceholder = `$${args.length + 2}`;
    args.push(limit, offset);
    const sql = `SELECT ${SKILL_SELECT_COLUMNS} FROM skills ${clause.length ? `WHERE ${clause.join(' AND ')}` : ''} ORDER BY updated_at DESC, id DESC LIMIT ${limitPlaceholder} OFFSET ${offsetPlaceholder}`;
    const r = await this.pool.query(sql, args);
    return r.rows.map((row) => skillFromRow(row as Record<string, unknown>));
  }

  // —— 技能触发规则 ——————————————————————————————————————————————

  async listSkillTriggers(filter: SkillTriggerFilter): Promise<SkillTriggerRecord[]> {
    const { clause, args } = skillTriggerWherePostgres(filter);
    const limit = resolveSkillListLimit(filter.limit);
    const limitPlaceholder = `$${args.length + 1}`;
    args.push(limit);
    const sql = `SELECT ${SKILL_TRIGGER_SELECT_COLUMNS} FROM skill_triggers ${clause.length ? `WHERE ${clause.join(' AND ')}` : ''} ORDER BY updated_at DESC, id DESC LIMIT ${limitPlaceholder}`;
    const r = await this.pool.query(sql, args);
    return r.rows.map((row) => skillTriggerFromRow(row as Record<string, unknown>));
  }

  async upsertSkillTrigger(record: SkillTriggerRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO skill_triggers (id,tenant_id,skill_id,keywords,mode,enabled,created_by,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT(id) DO UPDATE SET tenant_id=EXCLUDED.tenant_id, skill_id=EXCLUDED.skill_id,
         keywords=EXCLUDED.keywords, mode=EXCLUDED.mode, enabled=EXCLUDED.enabled, updated_at=EXCLUDED.updated_at`,
      [
        record.id,
        record.tenantId,
        record.skillId,
        JSON.stringify(record.keywords),
        record.mode,
        record.enabled,
        record.createdBy,
        record.createdAt,
        record.updatedAt,
      ],
    );
  }

  async deleteSkillTrigger(id: string): Promise<boolean> {
    const r = await this.pool.query('DELETE FROM skill_triggers WHERE id=$1', [id]);
    return (r.rowCount ?? 0) > 0;
  }

  async recordSkillTriggerHits(ids: readonly string[], now: string): Promise<number> {
    const unique = [...new Set(ids.map((id) => String(id ?? '').trim()).filter((id) => id.length > 0))].slice(0, 50);
    if (unique.length === 0) return 0;
    const placeholders = unique.map((_, index) => `$${index + 2}`).join(',');
    const r = await this.pool.query(
      `UPDATE skill_triggers SET hit_count = hit_count + 1, last_hit_at = $1 WHERE id IN (${placeholders})`,
      [now, ...unique],
    );
    return r.rowCount ?? 0;
  }

  /** 技能条数（与 listSkills 同一套过滤条件）。 */
  async countSkills(filter: SkillFilter): Promise<number> {
    const { clause, args } = skillWherePostgres(filter);
    const sql = `SELECT count(*) AS total FROM skills ${clause.length ? `WHERE ${clause.join(' AND ')}` : ''}`;
    const r = await this.pool.query(sql, args);
    return Number(r.rows[0]?.total ?? 0);
  }

  async getSkill(id: string): Promise<SkillRecord | undefined> {
    const r = await this.pool.query('SELECT * FROM skills WHERE id=$1', [id]);
    const row = r.rows[0] as Record<string, unknown> | undefined;
    return row ? skillFromRow(row) : undefined;
  }

  async listSkillVersions(skillId: string): Promise<SkillRecord[]> {
    const r = await this.pool.query(`SELECT ${SKILL_SELECT_COLUMNS} FROM skills WHERE skill_id=$1 ORDER BY version DESC`, [skillId]);
    return r.rows.map((row) => skillFromRow(row as Record<string, unknown>));
  }

  async createSkill(record: SkillRecord): Promise<SkillRecord> {
    await this.pool.query(
      `INSERT INTO skills (id,skill_id,tenant_id,scope,name,description,version,status,body_md,
         allowed_tools,app_ids,sensitivity,created_by,created_at,updated_at,published_at,published_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [
        record.id, record.skillId, record.tenantId, record.scope, record.name, record.description,
        record.version, record.status, record.bodyMd, JSON.stringify(record.allowedTools),
        JSON.stringify(record.appIds ?? []),
        record.sensitivity, record.createdBy, record.createdAt, record.updatedAt,
        record.publishedAt ?? null, record.publishedBy ?? null,
      ],
    );
    return record;
  }

  /** 发布某个版本：同技能的其它已发布版本自动归档（同一技能同时只有一个 published）。 */
  async publishSkill(id: string, actorId: string, now: string): Promise<SkillRecord | undefined> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const r = await client.query('SELECT * FROM skills WHERE id=$1', [id]);
      const row = r.rows[0] as Record<string, unknown> | undefined;
      if (!row) {
        await client.query('ROLLBACK');
        return undefined;
      }
      const skillId = String(row.skill_id);
      await client.query(
        "UPDATE skills SET status='archived', updated_at=$1 WHERE skill_id=$2 AND status='published' AND id<>$3",
        [now, skillId, id],
      );
      await client.query(
        "UPDATE skills SET status='published', published_at=$1, published_by=$2, updated_at=$3 WHERE id=$4",
        [now, actorId, now, id],
      );
      const updated = await client.query('SELECT * FROM skills WHERE id=$1', [id]);
      await client.query('COMMIT');
      return skillFromRow(updated.rows[0] as Record<string, unknown>);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async archiveSkill(id: string, now: string): Promise<boolean> {
    const r = await this.pool.query(
      "UPDATE skills SET status='archived', updated_at=$1 WHERE id=$2 AND status<>'archived'",
      [now, id],
    );
    return (r.rowCount ?? 0) > 0;
  }

  async deleteSkill(id: string): Promise<boolean> {
    const r = await this.pool.query('DELETE FROM skills WHERE id=$1', [id]);
    return (r.rowCount ?? 0) > 0;
  }

  async upsertTenantWorkflowTemplateVersion(
    tenantId: string,
    record: WorkflowTemplateVersionRecord,
  ): Promise<boolean> {
    // 模板必须是本租户的 tenant 模板：平台模板和他人模板都不给写。
    const template = await this.pool.query(
      `SELECT id FROM workflow_templates WHERE id=$1 AND scope='tenant' AND tenant_id=$2 AND deleted_at IS NULL`,
      [record.templateId, tenantId],
    );
    if (!template.rows.length) return false;
    // 模板版本的 CHECK 先在应用层校验：两端错误类型与文案必须一致（见 9.5）。
    assertWorkflowTemplateStatus(record.status);
    assertWorkflowVersionNumber(record.version);
    const result = await this.pool.query(
      `INSERT INTO workflow_template_versions (template_id,version,definition_json,resource_slots,checksum,
         status,created_by,created_at,published_by,published_at)
       VALUES ($1,$2,$3::jsonb,$4::jsonb,$5,$6,$7,$8,$9,$10)
       ON CONFLICT(template_id,version) DO UPDATE SET definition_json=excluded.definition_json,
         resource_slots=excluded.resource_slots, checksum=excluded.checksum, status=excluded.status,
         published_by=excluded.published_by, published_at=excluded.published_at
       WHERE workflow_template_versions.status <> 'published'`,
      [record.templateId, record.version, requireJsonField(record.definition, '模板定义'), requireJsonField(record.resourceSlots, '资源槽位'),
       record.checksum, record.status, record.createdBy, normalizeTimestamp(record.createdAt),
       record.publishedBy ?? null,
       record.publishedAt === undefined ? null : normalizeTimestamp(record.publishedAt)],
    );
    return result.rowCount === 1;
  }

  async upsertPlatformWorkflowTemplateVersion(record: WorkflowTemplateVersionRecord): Promise<boolean> {
    // 模板必须是 platform 模板（tenant_id 为空）。
    const template = await this.pool.query(
      `SELECT id FROM workflow_templates WHERE id=$1 AND scope='platform' AND tenant_id IS NULL AND deleted_at IS NULL`,
      [record.templateId],
    );
    if (!template.rows.length) return false;
    // 模板版本的 CHECK 先在应用层校验：两端错误类型与文案必须一致（见 9.5）。
    assertWorkflowTemplateStatus(record.status);
    assertWorkflowVersionNumber(record.version);
    const result = await this.pool.query(
      `INSERT INTO workflow_template_versions (template_id,version,definition_json,resource_slots,checksum,
         status,created_by,created_at,published_by,published_at)
       VALUES ($1,$2,$3::jsonb,$4::jsonb,$5,$6,$7,$8,$9,$10)
       ON CONFLICT(template_id,version) DO UPDATE SET definition_json=excluded.definition_json,
         resource_slots=excluded.resource_slots, checksum=excluded.checksum, status=excluded.status,
         published_by=excluded.published_by, published_at=excluded.published_at
       WHERE workflow_template_versions.status <> 'published'`,
      [record.templateId, record.version, requireJsonField(record.definition, '模板定义'), requireJsonField(record.resourceSlots, '资源槽位'),
       record.checksum, record.status, record.createdBy, normalizeTimestamp(record.createdAt),
       record.publishedBy ?? null,
       record.publishedAt === undefined ? null : normalizeTimestamp(record.publishedAt)],
    );
    return result.rowCount === 1;
  }

  async getWorkflowTemplateVersion(
    tenantId: string,
    templateId: string,
    version: number,
  ): Promise<WorkflowTemplateVersionRecord | undefined> {
    const result = await this.pool.query(
      `SELECT v.* FROM workflow_template_versions v JOIN workflow_templates t ON t.id=v.template_id
       WHERE v.template_id=$1 AND v.version=$2 AND t.deleted_at IS NULL
         AND (t.scope='platform' OR (t.scope='tenant' AND t.tenant_id=$3))`,
      [templateId, version, tenantId],
    );
    return result.rows.length ? mapWorkflowTemplateVersionRow(result.rows[0]) : undefined;
  }

  async listWorkflowTemplateVersions(
    tenantId: string,
    templateId: string,
    options?: { limit?: number; cursor?: string },
  ): Promise<WorkflowTemplateVersionRecord[]> {
    const where = ['v.template_id=$1', 't.deleted_at IS NULL',
      "(t.scope='platform' OR (t.scope='tenant' AND t.tenant_id=$2))"];
    const args: unknown[] = [templateId, tenantId];
    const cursor = parseWorkflowVersionCursor(options?.cursor);
    if (cursor !== undefined) {
      args.push(cursor);
      where.push(`v.version > $${args.length}`);
    }
    args.push(resolveWorkflowListLimit(options?.limit));
    const result = await this.pool.query(
      `SELECT v.* FROM workflow_template_versions v JOIN workflow_templates t ON t.id=v.template_id
       WHERE ${where.join(' AND ')} ORDER BY v.version LIMIT $${args.length}`,
      args,
    );
    return result.rows.map(mapWorkflowTemplateVersionRow);
  }

  async upsertKnowledgeDoc(d: KnowledgeDoc): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO knowledge_docs (id,tenant_id,dept_id,title,content,sensitivity,owner_id,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (id) DO UPDATE SET dept_id=excluded.dept_id,
         title=excluded.title, content=excluded.content, sensitivity=excluded.sensitivity,
         owner_id=excluded.owner_id, updated_at=excluded.updated_at
       WHERE knowledge_docs.tenant_id=excluded.tenant_id`,
      [d.id, d.tenantId, d.deptId, d.title, d.content, d.sensitivity, d.ownerId, d.updatedAt],
    );
    return result.rowCount === 1;
  }

  async deleteKnowledgeDoc(id: string, tenantId: string): Promise<boolean> {
    const result = await this.pool.query('DELETE FROM knowledge_docs WHERE id=$1 AND tenant_id=$2', [id, tenantId]);
    if (result.rowCount === 1) {
      await this.pool.query('DELETE FROM knowledge_chunks WHERE tenant_id=$1 AND doc_id=$2', [tenantId, id]);
      await this.pool.query('DELETE FROM knowledge_page_images WHERE tenant_id=$1 AND doc_id=$2', [tenantId, id]);
      await this.pool.query('DELETE FROM knowledge_doc_versions WHERE tenant_id=$1 AND doc_id=$2', [tenantId, id]);
    }
    return result.rowCount === 1;
  }

  async listKnowledgeDocs(tenantId: string, scope?: KnowledgeDocScope): Promise<KnowledgeDoc[]> {
    // —— scope **下推到 SQL**（与 SQLite 端**同一套条件**，见 `knowledgeDocScope`）。
    //    ⚠ 密级在库里是**字符串** ⇒ 必须**枚举**出集合，不能比字符串大小。
    const where: string[] = ['tenant_id=$1'];
    const params: unknown[] = [tenantId];
    if (scope) {
      if (scope.deptIds.length > 0) {
        const placeholders = scope.deptIds.map((_, i) => `$${params.length + i + 1}`);
        where.push(`dept_id IN (${placeholders.join(',')})`);
        params.push(...scope.deptIds);
      }
      const levels = sensitivitiesUpTo(scope.maxSensitivity);
      if (levels.length > 0) {
        const placeholders = levels.map((_, i) => `$${params.length + i + 1}`);
        where.push(`sensitivity IN (${placeholders.join(',')})`);
        params.push(...levels);
      }
    }
    const r = await this.pool.query(
      `SELECT ${KNOWLEDGE_DOC_SELECT_COLUMNS} FROM knowledge_docs WHERE ${where.join(' AND ')} ORDER BY updated_at DESC`,
      params,
    );
    return r.rows.map((row) => knowledgeDocFromRow(row, new Date(row.updated_at).toISOString()));
  }

  async listKnowledgeSummaries(tenantId: string): Promise<KnowledgeDocSummaryRecord[]> {
    const r = await this.pool.query(
      `SELECT id,tenant_id,dept_id,title,sensitivity,owner_id,updated_at,
              char_length(content) AS content_length, substr(content,1,120) AS snippet,
              source_type,page_count,parse_quality,doc_version,effective_date,contextual_status
       FROM knowledge_docs WHERE tenant_id=$1 ORDER BY updated_at DESC`,
      [tenantId],
    );
    return r.rows.map((row: Record<string, unknown>) => {
      const rawType = String(row.source_type ?? 'text');
      const sourceType = rawType === 'pdf' || rawType === 'docx' || rawType === 'xlsx' || rawType === 'pptx' ? rawType : 'text';
      return {
        id: String(row.id ?? ''),
        tenantId: String(row.tenant_id ?? ''),
        deptId: String(row.dept_id ?? ''),
        title: String(row.title ?? ''),
        sensitivity: String(row.sensitivity ?? 'internal') as KnowledgeDoc['sensitivity'],
        ownerId: String(row.owner_id ?? ''),
        updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at ?? ''),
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
    const r = await this.pool.query(
      'SELECT * FROM knowledge_docs WHERE tenant_id=$1 AND id=$2',
      [tenantId, id],
    );
    const row = r.rows[0];
    if (!row) return undefined;
    return knowledgeDocFromRow(row, new Date(row.updated_at).toISOString());
  }

  async listKnowledgeDeptIds(tenantId: string): Promise<string[]> {
    const r = await this.pool.query(
      'SELECT DISTINCT dept_id FROM knowledge_docs WHERE tenant_id=$1',
      [tenantId],
    );
    return r.rows.map((row) => String(row.dept_id ?? '')).filter((d) => d.length > 0);
  }

  async updateKnowledgeDocContextualState(
    tenantId: string,
    docId: string,
    state: { status: KnowledgeDoc['contextualStatus']; error?: string | null; updatedAt: string },
  ): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE knowledge_docs SET contextual_status=$1, contextual_error=$2, contextual_updated_at=$3 WHERE tenant_id=$4 AND id=$5`,
      [state.status ?? null, state.error ?? null, normalizeTimestamp(state.updatedAt), tenantId, docId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async upsertKnowledgeDocWithChunks(d: KnowledgeDoc, chunks: KnowledgeChunkRecord[]): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(
        `INSERT INTO knowledge_docs (id,tenant_id,dept_id,title,content,sensitivity,owner_id,updated_at,
           source_type,source_name,source_mime,source_size,source_sha256,source_object_key,page_count,
           parse_quality,parse_version,chunk_count,doc_version,effective_date)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
         ON CONFLICT (id) DO UPDATE SET dept_id=excluded.dept_id, title=excluded.title,
           content=excluded.content, sensitivity=excluded.sensitivity, owner_id=excluded.owner_id,
           updated_at=excluded.updated_at, source_type=excluded.source_type, source_name=excluded.source_name,
           source_mime=excluded.source_mime, source_size=excluded.source_size,
           source_sha256=excluded.source_sha256, source_object_key=excluded.source_object_key,
           page_count=excluded.page_count, parse_quality=excluded.parse_quality,
           parse_version=excluded.parse_version, chunk_count=excluded.chunk_count,
           doc_version=excluded.doc_version, effective_date=excluded.effective_date
         WHERE knowledge_docs.tenant_id=excluded.tenant_id`,
        [
          d.id, d.tenantId, d.deptId, d.title, d.content, d.sensitivity, d.ownerId, d.updatedAt,
          d.sourceType ?? 'text', d.sourceName ?? null, d.sourceMime ?? null, d.sourceSize ?? null,
          d.sourceSha256 ?? null, d.sourceObjectKey ?? null, d.pageCount ?? null,
          d.parseQuality ?? null, d.parseVersion ?? null, d.chunkCount ?? 0,
          d.docVersion ?? null, d.effectiveDate ?? null,
        ],
      );
      if (result.rowCount !== 1) {
        await client.query('ROLLBACK');
        return false;
      }
      await client.query('DELETE FROM knowledge_chunks WHERE tenant_id=$1 AND doc_id=$2', [d.tenantId, d.id]);
      for (const c of chunks) {
        await client.query(
          `INSERT INTO knowledge_chunks (id,tenant_id,doc_id,level,parent_id,chunk_index,chunk_type,
             section_path,page_no,page_end,bbox,context_summary,content,content_hash,token_count,created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
          [
            c.id, c.tenantId, c.docId, c.level, c.parentId ?? null, c.chunkIndex, c.chunkType,
            c.sectionPath ?? null, c.pageNo ?? null, c.pageEnd ?? null, c.bbox ?? null,
            c.contextSummary ?? null, c.content, c.contentHash, c.tokenCount, c.createdAt,
          ],
        );
      }
      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async listKnowledgeChunks(tenantId: string, docId: string, level?: 'parent' | 'child'): Promise<KnowledgeChunkRecord[]> {
    const r = level
      ? await this.pool.query('SELECT * FROM knowledge_chunks WHERE tenant_id=$1 AND doc_id=$2 AND level=$3 ORDER BY chunk_index', [tenantId, docId, level])
      : await this.pool.query('SELECT * FROM knowledge_chunks WHERE tenant_id=$1 AND doc_id=$2 ORDER BY chunk_index', [tenantId, docId]);
    return r.rows.map((row) => knowledgeChunkFromRow(row));
  }

  async updateKnowledgeChunkContexts(
    tenantId: string,
    updates: readonly { id: string; contextSummary: string }[],
  ): Promise<number> {
    const clean = updates
      .map((item) => ({ id: String(item.id ?? '').trim(), contextSummary: String(item.contextSummary ?? '').trim() }))
      .filter((item) => item.id.length > 0 && item.contextSummary.length > 0);
    if (clean.length === 0) return 0;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      let changed = 0;
      for (const item of clean) {
        const r = await client.query(
          'UPDATE knowledge_chunks SET context_summary=$1 WHERE tenant_id=$2 AND id=$3',
          [item.contextSummary, tenantId, item.id],
        );
        changed += r.rowCount ?? 0;
      }
      await client.query('COMMIT');
      return changed;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async getKnowledgeChunksByIds(tenantId: string, ids: string[]): Promise<KnowledgeChunkRecord[]> {
    const clean = ids.filter((id) => id.length > 0);
    if (clean.length === 0) return [];
    const r = await this.pool.query(
      'SELECT * FROM knowledge_chunks WHERE tenant_id=$1 AND id = ANY($2::text[])',
      [tenantId, clean],
    );
    return r.rows.map((row) => knowledgeChunkFromRow(row));
  }

  async listAllKnowledgeChunks(tenantId: string): Promise<KnowledgeChunkRecord[]> {
    const r = await this.pool.query('SELECT * FROM knowledge_chunks WHERE tenant_id=$1 ORDER BY doc_id, chunk_index', [tenantId]);
    return r.rows.map((row) => knowledgeChunkFromRow(row));
  }

  async createKnowledgeStaging(s: KnowledgeDocStaging): Promise<void> {
    await this.pool.query(
      `INSERT INTO knowledge_doc_staging (id,tenant_id,doc_id,payload,payload_chars,sha256,object_key,created_by,approval_id,created_at,expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [s.id, s.tenantId, s.docId, s.payload, s.payloadChars, s.sha256, s.objectKey, s.createdBy, s.approvalId ?? null, s.createdAt, s.expiresAt],
    );
  }


  async snapshotKnowledgeDocVersion(
    tenantId: string,
    doc: KnowledgeDoc,
    chunks: KnowledgeChunkRecord[],
    createdBy?: string,
  ): Promise<KnowledgeDocVersionSummary> {
    const now = new Date().toISOString();
    const id = randomUUID();
    const maxRows = await this.pool.query(
      'SELECT COALESCE(MAX(version_no), 0) AS m FROM knowledge_doc_versions WHERE tenant_id=$1 AND doc_id=$2',
      [tenantId, doc.id],
    );
    const versionNo = Number((maxRows.rows[0] as { m?: number } | undefined)?.m ?? 0) + 1;
    await this.pool.query(
      `INSERT INTO knowledge_doc_versions (id,tenant_id,doc_id,version_no,title,source_type,doc_version,effective_date,content_length,created_by,created_at,snapshot)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [id, tenantId, doc.id, versionNo, doc.title, doc.sourceType ?? 'text', doc.docVersion ?? null, doc.effectiveDate ?? null, doc.content.length, createdBy ?? null, now, encodeKnowledgeVersionSnapshot(JSON.stringify({ doc, chunks }))],
    );
    if (versionNo > 20) {
      await this.pool.query(
        'DELETE FROM knowledge_doc_versions WHERE tenant_id=$1 AND doc_id=$2 AND version_no <= $3',
        [tenantId, doc.id, versionNo - 20],
      );
    }
    // 体积上限（单文档历史快照合计 20MB）：超出时从最旧版本淘汰（至少保留当前 1 版）。
    const MAX_VERSION_BYTES = 20 * 1024 * 1024;
    for (;;) {
      const stats = await this.pool.query(
        'SELECT COALESCE(SUM(octet_length(snapshot)), 0)::bigint AS bytes, COUNT(*)::int AS n FROM knowledge_doc_versions WHERE tenant_id=$1 AND doc_id=$2',
        [tenantId, doc.id],
      );
      const bytes = Number(stats.rows[0]?.bytes ?? 0);
      const n = Number(stats.rows[0]?.n ?? 0);
      if (bytes <= MAX_VERSION_BYTES || n <= 1) break;
      await this.pool.query(
        'DELETE FROM knowledge_doc_versions WHERE id = (SELECT id FROM knowledge_doc_versions WHERE tenant_id=$1 AND doc_id=$2 ORDER BY version_no ASC LIMIT 1)',
        [tenantId, doc.id],
      );
    }
    return {
      id, tenantId, docId: doc.id, versionNo, title: doc.title, sourceType: doc.sourceType ?? 'text',
      docVersion: doc.docVersion, effectiveDate: doc.effectiveDate, contentLength: doc.content.length,
      createdBy, createdAt: now,
    };
  }

  async listKnowledgeDocVersions(tenantId: string, docId: string): Promise<KnowledgeDocVersionSummary[]> {
    const rows = await this.pool.query(
      'SELECT id,tenant_id,doc_id,version_no,title,source_type,doc_version,effective_date,content_length,created_by,created_at FROM knowledge_doc_versions WHERE tenant_id=$1 AND doc_id=$2 ORDER BY version_no DESC',
      [tenantId, docId],
    );
    return rows.rows.map((row: Record<string, unknown>) => {
      const { snapshot: _snapshot, ...summary } = knowledgeDocVersionFromRow(row);
      return summary;
    });
  }

  async getKnowledgeDocVersion(tenantId: string, docId: string, versionId: string): Promise<KnowledgeDocVersion | undefined> {
    const rows = await this.pool.query(
      'SELECT * FROM knowledge_doc_versions WHERE tenant_id=$1 AND doc_id=$2 AND id=$3',
      [tenantId, docId, versionId],
    );
    return rows.rows[0] ? knowledgeDocVersionFromRow(rows.rows[0]) : undefined;
  }

  async listReferencedObjectKeys(): Promise<string[]> {
    const result = await this.pool.query(
      `SELECT object_key AS k FROM library_items WHERE object_key IS NOT NULL AND object_key <> ''
       UNION SELECT source_object_key FROM knowledge_docs WHERE source_object_key IS NOT NULL AND source_object_key <> ''
       UNION SELECT object_key FROM knowledge_doc_staging WHERE object_key IS NOT NULL AND object_key <> ''
       UNION SELECT object_key FROM knowledge_page_images WHERE object_key IS NOT NULL AND object_key <> ''`,
    );
    return result.rows.map((row: { k: string }) => String(row.k));
  }

  // 运行时设置（平台级键值，迁移 0015）
  async getRuntimeSetting(key: string): Promise<string | undefined> {
    const result = await this.pool.query('SELECT value FROM runtime_settings WHERE setting_key=$1', [key]);
    return result.rows[0]?.value === undefined ? undefined : String(result.rows[0].value);
  }

  async listRuntimeSettings(): Promise<Record<string, string>> {
    const result = await this.pool.query('SELECT setting_key, value FROM runtime_settings');
    return Object.fromEntries(
      result.rows.map((row: { setting_key: string; value: string }) => [String(row.setting_key), String(row.value)]),
    );
  }

  async setRuntimeSetting(key: string, value: string, updatedBy: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO runtime_settings (setting_key, value, updated_by, updated_at) VALUES ($1,$2,$3,$4)
       ON CONFLICT(setting_key) DO UPDATE SET
         value=EXCLUDED.value, updated_by=EXCLUDED.updated_by, updated_at=EXCLUDED.updated_at`,
      [key, value, updatedBy, new Date().toISOString()],
    );
  }

  async deleteRuntimeSetting(key: string): Promise<boolean> {
    const result = await this.pool.query('DELETE FROM runtime_settings WHERE setting_key=$1', [key]);
    return result.rowCount === 1;
  }

  async getKnowledgeStaging(tenantId: string, id: string): Promise<KnowledgeDocStaging | undefined> {
    const r = await this.pool.query('SELECT * FROM knowledge_doc_staging WHERE tenant_id=$1 AND id=$2', [tenantId, id]);
    return r.rows[0] ? knowledgeStagingFromRow(r.rows[0]) : undefined;
  }

  async deleteKnowledgeStaging(tenantId: string, id: string): Promise<boolean> {
    const r = await this.pool.query('DELETE FROM knowledge_doc_staging WHERE tenant_id=$1 AND id=$2', [tenantId, id]);
    return r.rowCount === 1;
  }

  async deleteExpiredKnowledgeStaging(nowIso: string): Promise<number> {
    const r = await this.pool.query('DELETE FROM knowledge_doc_staging WHERE expires_at <= $1', [nowIso]);
    return r.rowCount ?? 0;
  }

  async replaceKnowledgePageImages(tenantId: string, docId: string, rows: KnowledgePageImageRecord[]): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM knowledge_page_images WHERE tenant_id=$1 AND doc_id=$2', [tenantId, docId]);
      for (const r of rows) {
        await client.query(
          `INSERT INTO knowledge_page_images (id,tenant_id,doc_id,page_no,object_key,embedding,embedding_dim,created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [r.id, r.tenantId, r.docId, r.pageNo, r.objectKey, r.embedding ?? null, r.embeddingDim, r.createdAt],
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async listKnowledgePageImages(tenantId: string, docId?: string): Promise<KnowledgePageImageRecord[]> {
    const r = docId
      ? await this.pool.query('SELECT * FROM knowledge_page_images WHERE tenant_id=$1 AND doc_id=$2 ORDER BY page_no', [tenantId, docId])
      : await this.pool.query('SELECT * FROM knowledge_page_images WHERE tenant_id=$1 ORDER BY doc_id, page_no', [tenantId]);
    return r.rows.map((row) => knowledgePageImageFromRow(row));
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
    const r = await this.pool.query('SELECT * FROM auth_epochs WHERE tenant_id=$1 AND user_id=$2', [tenantId, userId]);
    if (!r.rows.length) return undefined;
    return this.toAuthEpoch(r.rows[0]);
  }

  async bumpAuthEpoch(tenantId: string, userId: string): Promise<AuthEpochRecord> {
    const now = Date.now();
    const updatedAt = new Date(now).toISOString();
    // 单条语句完成「不存在则插入、存在则 epoch+1」—— 原子递增。
    // revoked_at 取「旧值与新值的较大者」：时钟回拨也不会让已撤权的令牌复活。
    // 指纹**不在这里写**：指纹属于「观察到的状态」，由 setAuthEpochFingerprint 单独维护。
    const r = await this.pool.query(
      `INSERT INTO auth_epochs (tenant_id,user_id,epoch,revoked_at,fingerprint,updated_at)
       VALUES ($1,$2,1,$3,NULL,$4)
       ON CONFLICT (tenant_id,user_id) DO UPDATE SET
         epoch = auth_epochs.epoch + 1,
         revoked_at = GREATEST(auth_epochs.revoked_at, EXCLUDED.revoked_at),
         updated_at = EXCLUDED.updated_at
       RETURNING tenant_id,user_id,epoch,revoked_at,fingerprint,updated_at`,
      [tenantId, userId, now, updatedAt],
    );
    return this.toAuthEpoch(r.rows[0]);
  }

  async ensureAuthEpoch(tenantId: string, userId: string, fingerprint: string): Promise<AuthEpochRecord> {
    const existing = await this.getAuthEpoch(tenantId, userId);
    if (existing) return existing;
    await this.pool.query(
      `INSERT INTO auth_epochs (tenant_id,user_id,epoch,revoked_at,fingerprint,updated_at)
       VALUES ($1,$2,1,0,$3,$4)
       ON CONFLICT (tenant_id,user_id) DO NOTHING`,
      [tenantId, userId, fingerprint, new Date().toISOString()],
    );
    const row = await this.getAuthEpoch(tenantId, userId);
    if (!row) throw new Error('撤权记录建立失败');
    return row;
  }

  async setAuthEpochFingerprint(tenantId: string, userId: string, fingerprint: string): Promise<void> {
    await this.pool.query(
      'UPDATE auth_epochs SET fingerprint=$1, updated_at=$2 WHERE tenant_id=$3 AND user_id=$4',
      [fingerprint, new Date().toISOString(), tenantId, userId],
    );
  }

  async upsertWorkflowTrigger(record: WorkflowTriggerRecord): Promise<boolean> {
    const workflow = await this.getWorkflow(record.tenantId, record.workflowId);
    if (!workflow || workflow.deletedAt) return false;
    const result = await this.pool.query(
      `INSERT INTO workflow_triggers
        (id,tenant_id,workflow_id,kind,enabled,config_json,secret_hash,temporal_schedule_id,created_by,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11)
       ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,enabled=excluded.enabled,
         config_json=excluded.config_json,secret_hash=excluded.secret_hash,
         temporal_schedule_id=excluded.temporal_schedule_id,updated_at=excluded.updated_at
       WHERE workflow_triggers.tenant_id=$2`,
      [
        record.id, record.tenantId, record.workflowId, record.kind, record.enabled,
        requireJsonField(record.config, '触发器配置'), record.verificationKey ?? null,
        record.temporalScheduleId ?? null, record.createdBy,
        normalizeTimestamp(record.createdAt), normalizeTimestamp(record.updatedAt),
      ],
    );
    return result.rowCount === 1;
  }

  async getWorkflowTrigger(tenantId: string, id: string): Promise<WorkflowTriggerRecord | undefined> {
    const result = await this.pool.query('SELECT * FROM workflow_triggers WHERE id=$1 AND tenant_id=$2', [id, tenantId]);
    return result.rows.length ? mapWorkflowTriggerRow(result.rows[0]) : undefined;
  }

  async listWorkflowTriggers(tenantId: string, workflowId?: string): Promise<WorkflowTriggerRecord[]> {
    const result = await this.pool.query(
      `SELECT * FROM workflow_triggers WHERE tenant_id=$1
       ${workflowId ? 'AND workflow_id=$2' : ''} ORDER BY created_at,id`,
      workflowId ? [tenantId, workflowId] : [tenantId],
    );
    return result.rows.map(mapWorkflowTriggerRow);
  }

  async deleteWorkflowTrigger(tenantId: string, id: string): Promise<boolean> {
    const result = await this.pool.query('DELETE FROM workflow_triggers WHERE id=$1 AND tenant_id=$2', [id, tenantId]);
    return result.rowCount === 1;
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
      await this.pool.query(
        'DELETE FROM workflow_webhook_receipts WHERE tenant_id=$1 AND trigger_id=$2 AND received_at<$3',
        [tenantId, triggerId, cutoff],
      );
    }
    const result = await this.pool.query(
      `INSERT INTO workflow_webhook_receipts (tenant_id,trigger_id,body_hash,received_at)
       VALUES ($1,$2,$3,$4) ON CONFLICT (tenant_id,trigger_id,body_hash) DO NOTHING`,
      [tenantId, triggerId, bodyHash, normalizeTimestamp(receivedAt)],
    );
    return result.rowCount === 1;
  }

  async releaseWebhookReceipt(tenantId: string, triggerId: string, bodyHash: string): Promise<boolean> {
    const result = await this.pool.query(
      'DELETE FROM workflow_webhook_receipts WHERE tenant_id=$1 AND trigger_id=$2 AND body_hash=$3',
      [tenantId, triggerId, bodyHash],
    );
    return result.rowCount === 1;
  }

  async setWorkflowDisabled(tenantId: string, id: string, disabledAt: string | undefined, actor?: WorkflowActor): Promise<boolean> {
    const workflow = await this.getWorkflow(tenantId, id);
    if (!workflow || !canManageWorkflow(workflow, actor)) return false;
    const result = await this.pool.query(
      'UPDATE workflows SET disabled_at=$1,updated_at=$2 WHERE id=$3 AND tenant_id=$4',
      [disabledAt ?? null, new Date().toISOString(), id, tenantId],
    );
    return result.rowCount === 1;
  }

  async listAuthEpochs(): Promise<AuthEpochRecord[]> {
    const r = await this.pool.query('SELECT * FROM auth_epochs ORDER BY tenant_id, user_id');
    return r.rows.map((row) => this.toAuthEpoch(row));
  }

  /** 行 → 记录；两端字段口径必须一致。 */
  private toAuthEpoch(row: Record<string, unknown>): AuthEpochRecord {
    return {
      tenantId: String(row.tenant_id),
      userId: String(row.user_id),
      epoch: Number(row.epoch),
      revokedAt: Number(row.revoked_at),
      fingerprint: row.fingerprint === null || row.fingerprint === undefined ? undefined : String(row.fingerprint),
      updatedAt: new Date(String(row.updated_at)).toISOString(),
    };
  }

  // ── 知识检索证据链（Batch 2 / C1）────────────────────────────

  async createEvidence(record: EvidenceRecord): Promise<EvidenceRecord> {
    // —— 惰性清理：写入时顺手删掉过期记录（**节流**）。
    await this.purgeEvidenceIfDue();
    // 幂等：同 ID 重复签发不报错、不覆盖（证据 ID 不可复用）。
    const r = await this.pool.query(
      `INSERT INTO evidence_records
         (id,tenant_id,user_id,session_id,run_id,tool_call_id,
          doc_id,doc_title,doc_sensitivity,content_hash,snippet,knowledge_version,scope,
          empty_result,tool_error,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       ON CONFLICT (id) DO NOTHING
       RETURNING *`,
      [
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
        record.emptyResult ?? null,
        record.toolError ?? null,
        record.createdAt,
      ],
    );
    if (r.rows.length) return toEvidenceRecord(r.rows[0]);
    // ON CONFLICT 命中 → 取已存在的那条（内容必须一致，否则是 ID 复用）。
    const existing = await this.getEvidence(record.id);
    if (!existing) throw new Error('证据记录写入失败');
    return existing;
  }

  async purgeExpiredAuditEvents(now: number, retentionDays?: number): Promise<number> {
    const cutoff = retentionCutoffIso(now, retentionDays, config.security.auditRetentionDays);
    if (!cutoff) return 0;
    const r = await this.pool.query('DELETE FROM audit_events WHERE ts < $1::timestamptz', [cutoff]);
    return r.rowCount ?? 0;
  }

  async purgeExpiredTraces(now: number, retentionDays?: number): Promise<number> {
    const cutoff = retentionCutoffIso(now, retentionDays, config.security.traceRetentionDays);
    if (!cutoff) return 0;
    const r = await this.pool.query('DELETE FROM traces WHERE ts < $1::timestamptz', [cutoff]);
    return r.rowCount ?? 0;
  }

  async purgeExpiredUsage(now: number, retentionDays?: number): Promise<number> {
    const cutoff = retentionCutoffMonth(now, retentionDays, config.security.usageRetentionDays);
    if (!cutoff) return 0;
    const r = await this.pool.query('DELETE FROM usage WHERE month < $1', [cutoff]);
    return r.rowCount ?? 0;
  }

  async purgeExpiredSessionMessages(now: number, retentionDays?: number): Promise<number> {
    const cutoff = retentionCutoffIso(now, retentionDays, config.security.sessionMessageRetentionDays);
    if (!cutoff) return 0;
    const r = await this.pool.query(
      'DELETE FROM messages WHERE session_id IN (SELECT id FROM sessions WHERE updated_at < $1::timestamptz)',
      [cutoff],
    );
    return r.rowCount ?? 0;
  }

  async purgeExpiredEvidence(now: number, retentionDays?: number): Promise<number> {
    const cutoff = evidenceCutoffIso(now, retentionDays);
    if (!cutoff) return 0;
    const r = await this.pool.query('DELETE FROM evidence_records WHERE created_at < $1', [cutoff]);
    return r.rowCount ?? 0;
  }

  /**
   * 惰性清理的**节流**：距上次自动清理不足间隔就不清。
   *
   * ⚠ 节流状态是**进程内**的 ⇒ 多副本各清各的（删除幂等，无害）。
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

  async getEvidence(id: string): Promise<EvidenceRecord | undefined> {
    const r = await this.pool.query('SELECT * FROM evidence_records WHERE id=$1', [id]);
    if (!r.rows.length) return undefined;
    return toEvidenceRecord(r.rows[0]);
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
      params.push(value);
      where.push(`${column}=$${params.length}`);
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
    const r = await this.pool.query(sql, params);
    return r.rows.map((row) => toEvidenceRecord(row));
  }

  // ── MCP 身份断言的防重放（Batch 2 / C4）─────────────────────

  async claimMcpAssertionJti(audience: string, jti: string, expiresAt: number): Promise<boolean> {
    // 惰性清理：顺手删掉已过期的行（不需要定时任务）。
    await this.pool.query('DELETE FROM mcp_assertion_jti WHERE expires_at < $1', [Date.now()]);
    // ON CONFLICT DO NOTHING + rowCount：并发下同一 jti 只有一个能插进去。
    const r = await this.pool.query(
      `INSERT INTO mcp_assertion_jti (audience, jti, expires_at, created_at)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (audience, jti) DO NOTHING`,
      [audience, jti, expiresAt, new Date().toISOString()],
    );
    return (r.rowCount ?? 0) > 0;
  }

  async purgeExpiredMcpAssertionJti(now: number): Promise<number> {
    const r = await this.pool.query('DELETE FROM mcp_assertion_jti WHERE expires_at < $1', [now]);
    return r.rowCount ?? 0;
  }
}
