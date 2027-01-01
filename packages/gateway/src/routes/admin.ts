/**
 * 管理接口 —— 租户、配额、策略、审计、审批、Trace。
 * 管理操作全部记录审计（见 8.4 审计要求：租户开通 / 配额变更 / Key 轮换全记录）。
 */
import { Router, type Request, type Response } from 'express';
import { renderKnowledgeParseMetrics } from '../knowledge/parse-metrics.js';
import { renderHttpMetrics } from '../http-metrics.js';
import { renderApprovalMetrics } from '../approval-metrics.js';
import { recordRateLimitDegraded, renderRateLimitMetrics } from '../rate-limit-metrics.js';
import {
  ADMIN_ROLES,
  APPROVER_ROLES,
  asyncHandler,
  buildRateLimiter,
  config,
  createLogger,
  formatWorkflowCursor,
  identityIsRestricted,
  identityMissingAttributes,
  identityRestrictionMessage,
  parseWorkflowCursor,
  approvalAssignmentOf,
  canAccessAssignedApproval,
  type ApprovalRequest,
  type AuditEvent,
  type TraceRecord,
  uuid,
} from '@eap/platform-core';
import type { AppContext } from '../context.js';
import { requireIdentity } from '@eap/auth-middleware';
import type { Tenant } from '@eap/platform-core';
import { KB_DELETE_TOOL, KB_UPSERT_PDF_TOOL, KB_UPSERT_TOOL, cleanupRejectedKnowledgeStaging, executeApprovedKnowledgeWrite } from './knowledge.js';
import { CredentialError } from '../llm/credentials.js';
import { ModelConfigError, parseVirtualModel } from '../llm/model-config.js';
import { ProviderConfigError, parseProviderDefinition } from '../llm/provider-config.js';
import {
  KeycloakUserError,
  type ManagedUser,
  type ManagedUserInput,
  type ManagedUserUpdate,
} from '../identity/user-admin.js';
import { buildReadinessReport } from '../production/collect.js';
import type { Policy } from '../policy/engine.js';
import { DEFAULT_POLICIES } from '../policy/engine.js';
import { getMaintenanceCounters, getMaintenanceStatus, refreshMaintenanceOverrides } from '../maintenance-status.js';
import {
  EXTERNAL_IDPS_SETTING_KEY,
  normalizeExternalIdpInput,
  parseStoredExternalIdps,
} from '../external-idps.js';

const log = createLogger('gateway:route:admin');

/* ADMIN_ROLES / APPROVER_ROLES 取自 @eap/platform-core —— 与 auth-middleware、
   控制台共用同一份。原来这里各写一个 Set，是角色契约的第三份副本：
   后端收紧角色集合后控制台仍会渲染出入口，用户点进去吃 403。 */

/** 审计导出表头（中文，Excel 直接可读） */
const AUDIT_CSV_HEADER = [
  '时间',
  '类型',
  '租户',
  '用户',
  '角色',
  '部门',
  '应用',
  '会话',
  'Trace',
  '模型',
  'Provider',
  '工具',
  'Server',
  '输入Token',
  '输出Token',
  '成本USD',
  '状态',
  '原因',
  '明细',
];

/**
 * CSV 单元格转义。
 *
 * - 含逗号/引号/换行时用双引号包裹，内部引号翻倍；
 * - 文本以 = + - @ 开头的按公式处理会被 Excel 执行，这里加前缀单引号挡住
 *   （审计内容来自模型输入，属不可信数据）；
 * - 数字不做公式防护，否则成本列会被 Excel 当成文本。
 */
const csvCell = (value: unknown): string => {
  if (value === undefined || value === null) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

/** 单条审计事件 → CSV 行 */
const auditCsvRow = (event: AuditEvent): string => [
  event.ts, event.kind, event.tenantId, event.userId, event.role, event.deptId,
  event.appId, event.sessionId, event.traceId, event.model, event.provider,
  event.tool, event.serverId, event.promptTokens, event.completionTokens,
  event.costUsd, event.status, event.reason,
  event.detail ? JSON.stringify(event.detail) : '',
].map(csvCell).join(',');

/** 审计事件数组 → CSV 文本（小批量测试/引用用；导出接口走逐行流式写出） */
const toAuditCsv = (events: AuditEvent[]): string =>
  [AUDIT_CSV_HEADER.map(csvCell).join(','), ...events.map(auditCsvRow)].join('\r\n');

/** Trace 导出表头 */
const TRACE_CSV_HEADER = [
  'trace_id', 'name', 'tenant_id', 'user_id', 'session_id', 'ts', 'model',
  'prompt_tokens', 'completion_tokens', 'cost_usd', 'input', 'output', 'metadata',
];

/** Trace 记录数组 → CSV 文本（不可信字段转义 + 防公式注入） */
const toTraceCsv = (traces: TraceRecord[]): string => {
  const lines: string[] = [TRACE_CSV_HEADER.map(csvCell).join(',')];
  for (const trace of traces) {
    lines.push(
      [
        trace.traceId,
        trace.name,
        trace.tenantId,
        trace.userId,
        trace.sessionId,
        trace.ts,
        trace.model,
        trace.promptTokens,
        trace.completionTokens,
        trace.costUsd,
        trace.input !== undefined ? JSON.stringify(trace.input) : '',
        trace.output !== undefined ? JSON.stringify(trace.output) : '',
        JSON.stringify(trace.metadata ?? {}),
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return lines.join('\r\n');
};

/** 审批导出表头 */
const APPROVAL_CSV_HEADER = [
  'id', 'status', 'tenant_id', 'user_id', 'session_id', 'trace_id', 'tool', 'reason',
  'created_at', 'decided_at', 'decided_by', 'votes', 'args',
];

/** 单条审批记录 → CSV 行（含票型明细与业务载荷） */
const approvalCsvRow = (approval: ApprovalRequest): string => [
  approval.id, approval.status, approval.tenantId, approval.userId, approval.sessionId,
  approval.traceId, approval.tool, approval.reason, approval.createdAt, approval.decidedAt,
  approval.decidedBy, JSON.stringify(approval.votes ?? []), JSON.stringify(approval.args ?? {}),
].map(csvCell).join(',');

/** 审批记录数组 → CSV 文本（小批量测试/引用用；导出接口走逐页流式写出） */
const toApprovalCsv = (approvals: ApprovalRequest[]): string =>
  [APPROVAL_CSV_HEADER.map(csvCell).join(','), ...approvals.map(approvalCsvRow)].join('\r\n');

/** 流式 CSV 写入工具：背压等待 + 客户端断开后停止（避免大导出整块堆在内存）。 */
async function writeCsvChunk(res: Response, chunk: string): Promise<boolean> {
  if (res.destroyed) return false;
  if (res.write(chunk)) return true;
  return await new Promise<boolean>((resolve) => {
    const onDrain = (): void => { cleanup(); resolve(true); };
    const onClose = (): void => { cleanup(); resolve(false); };
    const cleanup = (): void => {
      res.off('drain', onDrain);
      res.off('close', onClose);
    };
    res.once('drain', onDrain);
    res.once('close', onClose);
  });
}

/** 审批导出条数上限 */
const APPROVAL_EXPORT_MAX_ROWS = 5000;

/**
 * 通知 agent-core：这条审批已经定了，去把等待中的工作流叫醒。
 *
 * 为什么要跨服务通知：worker 是靠轮询发现审批决定的，间隔最长 30 秒；
 * 决定即刻通知 → 运行立刻续跑。
 * 失败**不阻断**审批决定（worker 的轮询是兜底路径）。
 */
async function notifyApprovalDecided(
  runId: string,
  approvalId: string,
  accessToken: string | undefined,
): Promise<void> {
  const base = config.gateway.agentApiRoot?.trim();
  if (!base) return;
  try {
    const response = await fetch(`${base}/api/workflow-runs/${encodeURIComponent(runId)}/approval-decided`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        // 用**审批人自己的令牌**调：agent-core 侧会核对"调用者是不是这张单的指派审批人"
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
      },
      body: JSON.stringify({ approvalId }),
      signal: AbortSignal.timeout(config.workflow.approvalNotifyTimeoutMs),
    });
    if (!response.ok) {
      log.warn('agent-core 未接受工作流唤醒请求（worker 轮询会兜底）', {
        runId, approvalId, status: response.status,
      });
    }
  } catch (error) {
    log.warn('通知 agent-core 唤醒工作流失败（worker 轮询会兜底）', { runId, error: String(error) });
  }
}

export function adminRoutes(ctx: AppContext): Router {
  const router = Router();
  const exportLimiter = buildRateLimiter({
    limit: config.rateLimit.exportPerMinute,
    redisUrl: config.rateLimit.redisUrl,
    keyPrefix: 'eap:export:rate-limit',
    onDegraded: () => recordRateLimitDegraded('export'),
  });
  const checkExportRate = async (
    res: Response,
    identity: ReturnType<typeof requireIdentity>,
  ): Promise<boolean> => {
    const rate = await exportLimiter.check(`${identity.tenantId}:${identity.userId}`);
    if (rate.allowed) return true;
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil((rate.retryAfterMs ?? 1000) / 1000))));
    res.status(429).json({ error: 'export_rate_limited', message: '导出请求过于频繁，请稍后重试' });
    return false;
  };

  /** 管理操作审计包装 */
  const auditAdmin = async (
    req: Request,
    action: string,
    detail: Record<string, unknown>,
    status: 'ok' | 'error' | 'blocked' = 'ok',
  ) => {
    const identity = requireIdentity(req);
    await ctx.audit.record({
      kind: 'admin',
      identity,
      traceId: `admin-${uuid()}`,
      status,
      reason: action,
      detail,
    });
  };

  /**
   * 管理操作在策略里的「操作名」= 方法 + 路径。
   *
   * 策略可以按接口粒度收紧，例如只允许平台管理员改策略：
   * `action: { service: 'admin', operation: 'PUT /v1/admin/policies' }`。
   */
  const adminOperation = (req: Request): string => {
    const path = (req.originalUrl ?? req.url).split('?')[0] ?? '';
    return `${req.method} ${path}`;
  };

  /**
   * 管理操作接入策略引擎（service=admin）。
   *
   * 之前管理接口只有硬编码角色集，策略文件里的 admin 分支是**死代码** ——
   * 运维在控制台把策略改成「某角色不得改模型」，接口行为一点没变，
   * 看着收紧了其实没生效。现在角色集是基线（必须是管理员），
   * 策略再叠加一层：可以按接口粒度放行或拒绝。
   */
  const evaluateAdminPolicy = (req: Request, res: Response): boolean => {
    const identity = requireIdentity(req);
    const operation = adminOperation(req);
    const decision = ctx.policy.evaluate({ identity, service: 'admin', operation });
    if (decision.allowed) return true;
    // 被策略拒绝的管理操作同样要留痕（见 8.4 管理操作需全记录）
    void auditAdmin(req, 'admin.policy_denied', {
      operation,
      matched: decision.matched,
      reason: decision.reason,
    }, 'blocked').catch((err) => {
      log.error('管理操作被策略拒绝，但审计写入失败', { operation, error: String(err) });
    });
    res.status(403).json({ error: 'forbidden', message: `策略拒绝该管理操作：${decision.reason}` });
    return false;
  };

  const assertConfirmedIdentity = (req: Request, res: Response): boolean => {
    const identity = requireIdentity(req);
    if (!identityIsRestricted(identity)) return true;
    const message = identityRestrictionMessage(identity);
    void auditAdmin(req, 'admin.identity_attributes_unconfirmed', {
      operation: adminOperation(req),
      missingAttributes: identityMissingAttributes(identity),
    }, 'blocked').catch((err) => {
      log.error('受限管理操作审计写入失败', { error: String(err) });
    });
    res.status(403).json({
      error: 'identity_attributes_unconfirmed',
      message,
      missingAttributes: identityMissingAttributes(identity),
    });
    return false;
  };

  const assertAdmin = (req: Request, res: Response): boolean => {
    const identity = requireIdentity(req);
    if (!assertConfirmedIdentity(req, res)) return false;
    if (!ADMIN_ROLES.has(identity.role)) {
      res.status(403).json({ error: 'forbidden', message: '需要管理员角色' });
      return false;
    }
    return evaluateAdminPolicy(req, res);
  };

  const assertPlatformAdmin = (req: Request, res: Response): boolean => {
    const identity = requireIdentity(req);
    if (!assertConfirmedIdentity(req, res)) return false;
    if (identity.role !== 'platform-admin') {
      res.status(403).json({ error: 'forbidden', message: '用户与权限管理仅允许平台管理员操作' });
      return false;
    }
    return evaluateAdminPolicy(req, res);
  };

  const handleUserError = async (
    req: Request,
    res: Response,
    action: string,
    detail: Record<string, unknown>,
    err: unknown,
  ): Promise<void> => {
    const message = err instanceof Error ? err.message : '用户管理操作失败';
    await auditAdmin(req, `${action}.error`, { ...detail, message }, 'error');
    if (err instanceof KeycloakUserError) {
      res.status(err.status).json({ error: err.code, message: err.message });
      return;
    }
    throw err;
  };

  const assertTenantAvailable = async (tenantId: string): Promise<void> => {
    const tenant = await ctx.store.getTenant(tenantId);
    if (!tenant || !tenant.enabled) {
      throw new KeycloakUserError(400, 'invalid_tenant', `租户 '${tenantId}' 不存在或已停用`);
    }
  };

  const assertNotLastPlatformAdmin = async (target: ManagedUser): Promise<void> => {
    if (target.role !== 'platform-admin' || !target.enabled) return;
    const users = await ctx.userAdmin.list();
    const enabledAdmins = users.filter((user) => user.role === 'platform-admin' && user.enabled);
    if (enabledAdmins.length <= 1) {
      throw new KeycloakUserError(409, 'last_platform_admin', '不能移除最后一个启用中的平台管理员');
    }
  };

  const userInput = (body: Record<string, unknown>, username = ''): ManagedUserInput => ({
    username: String(body.username ?? username),
    email: String(body.email ?? ''),
    firstName: String(body.firstName ?? ''),
    lastName: String(body.lastName ?? ''),
    role: String(body.role ?? ''),
    tenantId: String(body.tenantId ?? ''),
    deptId: String(body.deptId ?? ''),
    sensitivity: String(body.sensitivity ?? ''),
  });

  // —— 租户
  router.get('/v1/admin/tenants', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    res.json({ data: await ctx.store.listTenants() });
  }));

  router.post('/v1/admin/tenants', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    const b = req.body ?? {};
    const tenant: Tenant = {
      id: String(b.id ?? `t-${uuid().slice(0, 8)}`),
      name: String(b.name ?? '未命名租户'),
      models: Array.isArray(b.models) ? b.models : [],
      tools: Array.isArray(b.tools) ? b.tools : [],
      knowledgeBases: Array.isArray(b.knowledgeBases) ? b.knowledgeBases : [],
      monthlyBudgetUsd: Number(b.monthlyBudgetUsd ?? 0),
      monthlyTokenBudget: Number(b.monthlyTokenBudget ?? 0),
      enabled: b.enabled !== false,
    };
    await ctx.store.upsertTenant(tenant);
    await auditAdmin(req, 'tenant.upsert', { tenantId: tenant.id, name: tenant.name, budget: tenant.monthlyBudgetUsd });
    res.json({ data: tenant });
  }));

  // —— 预算看板
  router.get('/v1/admin/budget', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    const identity = requireIdentity(req);
    const scope = identity.role === 'platform-admin' ? undefined : identity.tenantId;
    res.json(await ctx.budget.summary(scope));
  }));

  // —— 审计
  /**
   * 审计查询参数 —— 列表与导出共用同一套过滤条件。
   *
   * 所有过滤项都是可选的：不传即不过滤（保持既有调用方的语义不变）。
   */
  interface AuditQuery {
    tenantId?: string;
    kind?: string;
    userId?: string;
    status?: string;
    tool?: string;
    model?: string;
    appId?: string;
    reason?: string;
    traceId?: string;
    from?: string;
    to?: string;
    limit: number;
    cursor?: { ts: string; id: string };
  }

  /** 单页条数上限（存储层硬上限同为 1000） */
  const AUDIT_MAX_LIMIT = 1000;
  /** 导出条数上限 —— 防止一次性拉爆内存 */
  const AUDIT_EXPORT_MAX_ROWS = 20000;

  /** 读取查询参数里的单个字符串（空串视为未传） */
  const queryText = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  };

  /**
   * 归一化时间参数 —— 统一成 ISO 字符串（UTC）。
   *
   * 必须归一：SQLite 里 ts 是文本，字典序比较才等于时间比较；
   * 只给日期（YYYY-MM-DD）时，上界取当天 23:59:59.999。
   */
  class AuditQueryError extends Error {
    constructor(readonly code: 'invalid_request' | 'invalid_pagination', message: string) {
      super(message);
    }
  }

  const queryTime = (value: unknown, endOfDay = false): string | undefined => {
    const raw = queryText(value);
    if (!raw) return undefined;
    const normalized = /^\d{4}-\d{2}-\d{2}$/.test(raw)
      ? `${raw}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`
      : raw;
    const date = new Date(normalized);
    if (Number.isNaN(date.getTime())) {
      throw new AuditQueryError('invalid_request', 'from/to 必须是合法日期或 ISO 时间');
    }
    return date.toISOString();
  };

  /** 分页条数必须是非负整数；上限 1000，0 仍表示返回空列表。 */
  const queryLimit = (value: unknown): number => {
    if (value === undefined || value === null || value === '') return 200;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 0) {
      throw new AuditQueryError('invalid_pagination', 'limit 必须是非负整数');
    }
    return Math.min(parsed, AUDIT_MAX_LIMIT);
  };

  /** 游标编码 —— base64url(JSON)，不暴露内部时间戳格式 */
  const encodeAuditCursor = (event: { ts: string; id: string }): string =>
    Buffer.from(JSON.stringify({ ts: event.ts, id: event.id }), 'utf8').toString('base64url');

  /** 游标无效时明确 400，避免客户端回到首页后拿到重复数据。 */
  const decodeAuditCursor = (value: unknown): { ts: string; id: string } | undefined => {
    const raw = queryText(value);
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as {
        ts?: unknown;
        id?: unknown;
      };
      if (typeof parsed.ts === 'string' && typeof parsed.id === 'string' && parsed.id
        && Number.isFinite(Date.parse(parsed.ts))) {
        return { ts: new Date(parsed.ts).toISOString(), id: parsed.id };
      }
    } catch {
      // 统一转成下面的客户端输入错误。
    }
    throw new AuditQueryError('invalid_pagination', 'cursor 格式非法');
  };

  /**
   * 构造审计查询条件。
   *
   * 租户隔离：平台管理员可传 tenant_id 跨租户查询；普通管理员强制收敛到自己的租户。
   */
  const buildAuditQuery = (req: Request, identity: { role: string; tenantId: string }): AuditQuery => {
    const tenantId =
      identity.role === 'platform-admin' ? queryText(req.query.tenant_id) : identity.tenantId;
    const cursor = decodeAuditCursor(req.query.cursor);
    const from = queryTime(req.query.from);
    const to = queryTime(req.query.to, true);
    if (from && to && from > to) throw new AuditQueryError('invalid_request', 'from 不能晚于 to');
    return {
      tenantId,
      kind: queryText(req.query.kind),
      userId: queryText(req.query.user_id),
      status: queryText(req.query.status),
      tool: queryText(req.query.tool),
      model: queryText(req.query.model),
      appId: queryText(req.query.app_id),
      reason: queryText(req.query.reason),
      traceId: queryText(req.query.trace_id),
      from,
      to,
      limit: queryLimit(req.query.limit),
      cursor,
    };
  };

  const parseAuditQuery = (
    req: Request,
    res: Response,
    identity: { role: string; tenantId: string },
  ): AuditQuery | undefined => {
    try {
      return buildAuditQuery(req, identity);
    } catch (error) {
      if (!(error instanceof AuditQueryError)) throw error;
      res.status(400).json({ error: error.code, message: error.message });
      return undefined;
    }
  };

  router.get('/v1/admin/audit', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    const identity = requireIdentity(req);
    const query = parseAuditQuery(req, res, identity);
    if (!query) return;
    // 多取一条判断是否还有下一页；limit 顶到上限时取不满，退化为「可能还有」。
    const probe = query.limit + 1 <= AUDIT_MAX_LIMIT ? query.limit + 1 : query.limit;
    const rows = await ctx.store.listAudit({ ...query, limit: probe });
    const hasMore = rows.length > query.limit;
    const events = hasMore ? rows.slice(0, query.limit) : rows;
    const last = events[events.length - 1];
    const nextCursor = last && (hasMore || rows.length === query.limit) ? encodeAuditCursor(last) : null;
    // data 字段保持不变（旧调用方仍按数组解析），nextCursor 为新增的游标
    res.json({ data: events, nextCursor });
  }));

  /**
   * 审计导出 —— CSV（带 UTF-8 BOM，Excel 直接双击打开不乱码）。
   *
   * 过滤条件与列表接口完全一致；平台管理员同样可传 tenant_id 跨租户导出。
   */
  router.get('/v1/admin/audit/export', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    const identity = requireIdentity(req);
    if (!(await checkExportRate(res, identity))) return;
    const query = parseAuditQuery(req, res, identity);
    if (!query) return;
    // 导出总量上限：显式传 limit 表示「最多导多少行」；不传则导出全部命中记录
    // （受导出上限保护）。不能用列表接口那个默认 200 —— 「导出」给的是全量口径。
    const rawLimit = queryText(req.query.limit);
    const parsedLimit = rawLimit === undefined ? undefined : Number(rawLimit);
    if (parsedLimit !== undefined && (!Number.isInteger(parsedLimit) || parsedLimit < 0)) {
      res.status(400).json({ error: 'invalid_pagination', message: '导出 limit 必须是非负整数' });
      return;
    }
    const totalCap = parsedLimit === undefined
      ? AUDIT_EXPORT_MAX_ROWS
      : Math.min(parsedLimit, AUDIT_EXPORT_MAX_ROWS);
    // 流式导出：逐页拉取 → 逐行写出（背压等待），不在内存里攒整份 CSV。
    const filename = `audit-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    // UTF-8 BOM —— Excel 靠它识别编码，否则中文全是乱码
    if (!(await writeCsvChunk(res, `\uFEFF${AUDIT_CSV_HEADER.map(csvCell).join(',')}\r\n`))) return;
    let cursor = query.cursor;
    let written = 0;
    while (written < totalCap) {
      const pageSize = Math.min(AUDIT_MAX_LIMIT, totalCap - written);
      const page = await ctx.store.listAudit({ ...query, limit: pageSize, cursor });
      if (page.length === 0) break;
      if (page.length > 0) {
        if (!(await writeCsvChunk(res, `${written === 0 ? '' : '\r\n'}${page.map(auditCsvRow).join('\r\n')}`))) return;
        written += page.length;
      }
      if (page.length < pageSize) break;
      const last = page[page.length - 1];
      cursor = { ts: last.ts, id: last.id };
    }
    res.end();
  }));

  /** 按 trace 还原完整调用链 */
  router.get('/v1/admin/audit/:traceId', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    const identity = requireIdentity(req);
    const tenantId = identity.role === 'platform-admin' ? undefined : identity.tenantId;
    res.json(await ctx.audit.reconstruct(String(req.params.traceId), tenantId));
  }));

  // —— 策略
  router.get('/v1/admin/policies', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    res.json({ data: ctx.policy.list() });
  }));

  /**
   * 外部身份接入（OIDC / 企业 IdP）登录快捷入口管理 —— 控制台「用户与权限」页入口。
   * 只管理平台侧按钮（alias=Keycloak identityProvider alias、显示名），不保存任何
   * IdP 客户端密钥；真正的 IdP 信任配置在 Keycloak realm（见 docs/external-idp-integration.md）。
   */
  const externalIdpState = async () => {
    const env = config.auth.externalIdps;
    const raw = await ctx.store.getRuntimeSetting(EXTERNAL_IDPS_SETTING_KEY);
    const managed = parseStoredExternalIdps(raw);
    return {
      effective: managed ?? env,
      managed,
      env,
      source: managed === null ? 'env' as const : 'managed' as const,
    };
  };

  router.get('/v1/admin/auth/external-idps', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    res.json({ data: await externalIdpState() });
  }));

  router.put('/v1/admin/auth/external-idps', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    let idps;
    try {
      idps = normalizeExternalIdpInput(req.body?.idps);
    } catch (err) {
      res.status(400).json({
        error: 'invalid_external_idps',
        message: err instanceof Error ? err.message : '外部身份源配置非法',
      });
      return;
    }
    const identity = requireIdentity(req);
    await ctx.store.setRuntimeSetting(EXTERNAL_IDPS_SETTING_KEY, JSON.stringify(idps), identity.userId);
    await auditAdmin(req, 'admin.external_idps.updated', {
      aliases: idps.map((item) => item.alias),
    });
    res.json({ data: await externalIdpState() });
  }));

  router.delete('/v1/admin/auth/external-idps', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    await ctx.store.deleteRuntimeSetting(EXTERNAL_IDPS_SETTING_KEY);
    await auditAdmin(req, 'admin.external_idps.reset', {});
    res.json({ data: await externalIdpState() });
  }));

  router.put('/v1/admin/policies', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    const raw: unknown[] = Array.isArray(req.body?.policies) ? req.body.policies : [];
    // 策略格式校验：非法策略写进去会让整个网关的行为变得不可预期
    const invalid = raw.find((item) => {
      if (!item || typeof item !== 'object') return true;
      const p = item as Record<string, unknown>;
      return (
        typeof p.id !== 'string' ||
        p.id.length === 0 ||
        (p.effect !== 'allow' && p.effect !== 'deny') ||
        typeof p.enabled !== 'boolean'
      );
    });
    if (invalid) {
      res.status(400).json({
        error: 'invalid_policy',
        message: '每条策略都必须包含非空 id、effect（allow/deny）与布尔 enabled',
      });
      return;
    }
    const policies = raw as Policy[];
    // 条件表达式必须能编译：写错语法的 deny 规则落盘后会静默永不命中
    // （以前求值失败按「不命中」处理）⇒ 写入前直接拒收。
    const conditionIssues = ctx.policy.validate(policies);
    if (conditionIssues.length > 0) {
      res.status(400).json({
        error: 'invalid_policy',
        message: `策略条件表达式无法编译：${conditionIssues.map((i) => `${i.id}（${i.error}）`).join('；')}`,
        issues: conditionIssues,
      });
      return;
    }
    // 删除内置策略必须**显式声明**：只提交自定义策略不再等于「把内置策略全删了」。
    // 内置策略里包含涉密出网拦截这类护栏，静默删除是最难发现的安全事故。
    const declared = Array.isArray(req.body?.deletedBuiltinIds)
      ? (req.body.deletedBuiltinIds as unknown[]).map((item) => String(item))
      : [];
    const submittedIds = new Set(policies.map((p) => p.id));
    const omitted = DEFAULT_POLICIES.filter((d) => !submittedIds.has(d.id)).map((d) => d.id);
    const unknownDeleted = declared.filter((id) => !DEFAULT_POLICIES.some((d) => d.id === id));
    if (unknownDeleted.length > 0) {
      res.status(400).json({
        error: 'invalid_policy',
        message: `deletedBuiltinIds 只接受内置策略 id，未知 id：${unknownDeleted.join('、')}`,
      });
      return;
    }
    const contradictory = declared.filter((id) => submittedIds.has(id));
    if (contradictory.length > 0) {
      res.status(400).json({
        error: 'invalid_policy',
        message: `deletedBuiltinIds 里的策略同时出现在 policies 中：${contradictory.join('、')}`,
      });
      return;
    }
    const undeclared = omitted.filter((id) => !declared.includes(id));
    if (undeclared.length > 0) {
      res.status(400).json({
        error: 'invalid_policy',
        message: `策略集缺少内置策略 ${undeclared.join('、')}：内置策略只能通过 deletedBuiltinIds 显式删除`,
      });
      return;
    }
    // 自锁保护：按这套新策略，你自己还能不能继续操作管理接口？
    // 否则一次误操作就能把整个管理面锁死，只能上机器改文件才能救回来。
    const identity = requireIdentity(req);
    const operation = adminOperation(req);
    const preview = ctx.policy.evaluate({ identity, service: 'admin', operation }, policies);
    if (!preview.allowed) {
      await auditAdmin(req, 'policy.replace.rejected', {
        operation,
        reason: preview.reason,
        matched: preview.matched,
      }, 'blocked');
      res.status(400).json({
        error: 'policy_self_lock',
        message: `该策略会把你自己挡在门外（${preview.reason}），已拒绝`,
      });
      return;
    }
    // 意图审计先行：安全策略变更一旦生效就影响所有请求，先留痕再落库
    try {
      await auditAdmin(req, 'policy.replace.intent', {
        count: policies.length,
        deletedBuiltinIds: declared,
      });
    } catch (error) {
      log.error('策略变更意图审计写入失败，拒绝本次变更', { error: String(error) });
      res.status(503).json({ error: 'audit_unavailable', message: '审计服务不可用，本次策略变更未执行，请稍后重试' });
      return;
    }
    let persistence: 'object-store' | 'object-store+file';
    try {
      ({ persistence } = await ctx.policy.replaceAndPersist(policies, declared, ctx.objects));
    } catch (err) {
      // 持久化失败 ⇒ 不切内存、不回 200：宁可拒绝这次修改，也不留「重启就丢」的假生效
      log.error('策略持久化失败', { error: String(err) });
      res.status(500).json({
        error: 'policy_persist_failed',
        message: '策略持久化失败，本次修改未生效；请检查对象存储后重试',
      });
      return;
    }
    await auditAdmin(req, 'policy.replace', {
      count: policies.length,
      deletedBuiltinIds: declared,
      persistence,
    });
    res.json({ data: ctx.policy.list(), persistence });
  }));

  // —— 虚拟模型与路由
  const assertRouteTargets = (targets: { provider: string; account?: string }[]): void => {
    const providers = ctx.providers.describe();
    for (const target of targets) {
      const provider = providers.find((item) => item.name === target.provider);
      if (!provider) throw new ModelConfigError(`Provider '${target.provider}' 未注册，请先配置其 BASE_URL`);
      if (target.account && !provider.accounts.includes(target.account)) {
        throw new ModelConfigError(`Provider '${target.provider}' 不存在账号 '${target.account}'，请先在网关环境变量中配置对应账号的 API Key`);
      }
    }
  };

  router.get('/v1/admin/models', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    res.json({
      data: await ctx.store.listVirtualModels(),
      providers: ctx.providers.describe(),
      defaultModel: config.agent.defaultModel,
    });
  }));

  router.post('/v1/admin/models', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    try {
      const model = parseVirtualModel(req.body);
      assertRouteTargets(model.targets);
      if (await ctx.store.getVirtualModel(model.name)) {
        res.status(409).json({ error: 'model_exists', message: `虚拟模型 '${model.name}' 已存在` });
        return;
      }
      // 与编辑/启停/删除保持一致：默认模型一旦存在就必须处于可用状态
      if (model.name === config.agent.defaultModel && !model.enabled) {
        res.status(409).json({ error: 'default_model_in_use', message: '当前默认对话模型必须保持启用，请先通过 AGENT_DEFAULT_MODEL 更换默认模型' });
        return;
      }
      await ctx.store.upsertVirtualModel(model);
      await auditAdmin(req, 'model.create', { model });
      res.status(201).json({ data: model });
    } catch (err) {
      if (!(err instanceof ModelConfigError)) throw err;
      res.status(400).json({ error: 'invalid_model', message: err.message, issues: err.issues });
    }
  }));

  router.put('/v1/admin/models/:name', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    try {
      const name = String(req.params.name);
      const previous = await ctx.store.getVirtualModel(name);
      if (!previous) {
        res.status(404).json({ error: 'model_not_found', message: `虚拟模型 '${name}' 不存在` });
        return;
      }
      const model = parseVirtualModel(req.body, name);
      if (name === config.agent.defaultModel && !model.enabled) {
        res.status(409).json({ error: 'default_model_in_use', message: '当前默认对话模型必须保持启用，请先通过 AGENT_DEFAULT_MODEL 更换默认模型' });
        return;
      }
      assertRouteTargets(model.targets);
      await ctx.store.upsertVirtualModel(model);
      await auditAdmin(req, 'model.update', { model: name, previous, current: model });
      res.json({ data: model });
    } catch (err) {
      if (!(err instanceof ModelConfigError)) throw err;
      res.status(400).json({ error: 'invalid_model', message: err.message, issues: err.issues });
    }
  }));

  router.patch('/v1/admin/models/:name', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    if (typeof req.body?.enabled !== 'boolean') {
      res.status(400).json({ error: 'invalid_model', message: 'enabled 必须为布尔值' });
      return;
    }
    const name = String(req.params.name);
    const previous = await ctx.store.getVirtualModel(name);
    if (!previous) {
      res.status(404).json({ error: 'model_not_found', message: `虚拟模型 '${name}' 不存在` });
      return;
    }
    if (name === config.agent.defaultModel && !req.body.enabled) {
      res.status(409).json({ error: 'default_model_in_use', message: '当前默认对话模型不能禁用，请先通过 AGENT_DEFAULT_MODEL 更换默认模型' });
      return;
    }
    const model = { ...previous, enabled: req.body.enabled as boolean };
    await ctx.store.upsertVirtualModel(model);
    await auditAdmin(req, model.enabled ? 'model.enable' : 'model.disable', { model: name });
    res.json({ data: model });
  }));

  router.delete('/v1/admin/models/:name', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    const name = String(req.params.name);
    if (!(await ctx.store.getVirtualModel(name))) {
      res.status(404).json({ error: 'model_not_found', message: `虚拟模型 '${name}' 不存在` });
      return;
    }
    if (name === config.agent.defaultModel) {
      res.status(409).json({ error: 'default_model_in_use', message: '当前默认对话模型不能删除，请先通过 AGENT_DEFAULT_MODEL 更换默认模型' });
      return;
    }
    const referencedBy = (await ctx.store.listTenants())
      .filter((tenant) => tenant.models.includes(name))
      .map((tenant) => tenant.id);
    if (referencedBy.length) {
      res.status(409).json({
        error: 'model_in_use',
        message: `模型仍被租户 ${referencedBy.join('、')} 的白名单引用，请先移除引用`,
        tenants: referencedBy,
      });
      return;
    }
    await ctx.store.deleteVirtualModel(name);
    await auditAdmin(req, 'model.delete', { model: name });
    res.json({ data: { name, deleted: true } });
  }));

  // 兼容已有 Agent 管理查询；写操作统一走 /v1/admin/models。
  router.get('/v1/admin/agents', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    res.json({ data: await ctx.router.listVirtualModels() });
  }));

  // —— 自定义 Provider 连接配置
  router.get('/v1/admin/provider-definitions', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    res.json({ data: ctx.providers.describe() });
  }));

  router.post('/v1/admin/provider-definitions', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    try {
      const parsed = parseProviderDefinition(req.body);
      if (parsed.name === 'tei' || ctx.providers.has(parsed.name)) {
        res.status(409).json({ error: 'provider_exists', message: `Provider '${parsed.name}' 已存在` });
        return;
      }
      const now = new Date().toISOString();
      const identity = requireIdentity(req);
      const definition = { ...parsed, createdAt: now, updatedAt: now, updatedBy: identity.userId };
      await ctx.providers.saveDefinition(definition);
      await auditAdmin(req, 'provider.create', { provider: definition });
      res.status(201).json({ data: ctx.providers.getDefinition(parsed.name) });
    } catch (err) {
      if (!(err instanceof ProviderConfigError)) throw err;
      res.status(400).json({ error: 'invalid_provider', message: err.message, issues: err.issues });
    }
  }));

  router.put('/v1/admin/provider-definitions/:name', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    try {
      const name = String(req.params.name);
      const previous = ctx.providers.getDefinition(name);
      if (!previous || previous.source !== 'console') {
        res.status(400).json({ error: 'provider_managed_by_env', message: '内置 Provider 由环境变量管理，不能在控制台覆盖' });
        return;
      }
      const parsed = parseProviderDefinition(req.body, name);
      const removedAccounts = previous.accounts.filter((account) => !parsed.accounts.includes(account));
      if (removedAccounts.length) {
        const referencedBy = (await ctx.store.listVirtualModels())
          .filter((model) => model.targets.some((target) =>
            target.provider === name && removedAccounts.includes(target.account ?? 'default'),
          ))
          .map((model) => model.name);
        if (referencedBy.length) {
          res.status(409).json({ error: 'provider_account_in_use', message: `待移除账号仍被模型 ${referencedBy.join('、')} 引用，请先调整路由`, models: referencedBy });
          return;
        }
      }
      const identity = requireIdentity(req);
      const definition = {
        ...parsed,
        createdAt: previous.createdAt ?? new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        updatedBy: identity.userId,
      };
      await ctx.providers.saveDefinition(definition);
      for (const account of removedAccounts) await ctx.credentials.remove(name, account);
      await auditAdmin(req, 'provider.update', { provider: name, previous, current: definition, removedAccounts });
      res.json({ data: ctx.providers.getDefinition(name) });
    } catch (err) {
      if (!(err instanceof ProviderConfigError)) throw err;
      res.status(400).json({ error: 'invalid_provider', message: err.message, issues: err.issues });
    }
  }));

  router.patch('/v1/admin/provider-definitions/:name', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    if (typeof req.body?.enabled !== 'boolean') {
      res.status(400).json({ error: 'invalid_provider', message: 'enabled 必须为布尔值' });
      return;
    }
    const name = String(req.params.name);
    const previous = ctx.providers.getDefinition(name);
    if (!previous || previous.source !== 'console') {
      res.status(400).json({ error: 'provider_managed_by_env', message: '只有自定义 Provider 可以在控制台启停' });
      return;
    }
    const definition = await ctx.store.getProviderDefinition(name);
    if (!definition) {
      res.status(404).json({ error: 'provider_not_found', message: `Provider '${name}' 不存在` });
      return;
    }
    const updated = { ...definition, enabled: req.body.enabled as boolean, updatedAt: new Date().toISOString(), updatedBy: requireIdentity(req).userId };
    await ctx.providers.saveDefinition(updated);
    await auditAdmin(req, updated.enabled ? 'provider.enable' : 'provider.disable', { provider: name });
    res.json({ data: ctx.providers.getDefinition(name) });
  }));

  router.delete('/v1/admin/provider-definitions/:name', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    const name = String(req.params.name);
    const previous = ctx.providers.getDefinition(name);
    if (!previous || previous.source !== 'console') {
      res.status(400).json({ error: 'provider_managed_by_env', message: '内置 Provider 不能从控制台删除' });
      return;
    }
    const referencedBy = (await ctx.store.listVirtualModels())
      .filter((model) => model.targets.some((target) => target.provider === name))
      .map((model) => model.name);
    if (referencedBy.length) {
      res.status(409).json({ error: 'provider_in_use', message: `Provider 仍被模型 ${referencedBy.join('、')} 引用，请先调整路由`, models: referencedBy });
      return;
    }
    if (!(await ctx.providers.removeDefinition(name))) {
      res.status(404).json({ error: 'provider_not_found', message: `Provider '${name}' 不存在` });
      return;
    }
    let removedCredentials = 0;
    for (const account of previous.accounts) {
      if (await ctx.credentials.remove(name, account)) removedCredentials++;
    }
    await auditAdmin(req, 'provider.delete', { provider: name, removedCredentials });
    res.json({ data: { name, deleted: true, removedCredentials } });
  }));

  router.post('/v1/admin/provider-definitions/:name/test', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    const name = String(req.params.name);
    const account = String(req.body?.account ?? 'default');
    const provider = ctx.providers.getDefinition(name);
    if (!provider) {
      res.status(404).json({ error: 'provider_not_found', message: `Provider '${name}' 不存在` });
      return;
    }
    if (!provider.accounts.includes(account)) {
      res.status(400).json({ error: 'unknown_account', message: `Provider '${name}' 不存在账号 '${account}'` });
      return;
    }
    const result = await ctx.providers.test(name, account);
    await auditAdmin(req, 'provider.test', { provider: name, account, ok: result.ok, status: result.status, latencyMs: result.latencyMs });
    res.json({ data: result });
  }));

  // —— 厂商凭证（控制台管理商业大模型 key，见 4.4 Key 治理 / 8.5 凭证安全）
  //
  // 读：仅管理员可见，且**只返回掩码** —— 明文永不回传浏览器。
  // 平台级厂商/账号清单属于平台配置，普通业务用户没有理由看到（前端菜单同样按管理员限定）。
  // 写/删：仅 admin / platform-admin，且每次变更都写审计（Key 轮换全记录）。
  router.get('/v1/admin/providers', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    res.json({
      data: ctx.credentials.list(),
      // 主密钥不可用时禁止写入 —— 界面据此禁用输入框并给出原因
      masterKeyConfigured: ctx.masterKey.status === 'ok',
      // 只给**原因类别**，不给密钥、也不给密钥的长度或前缀
      masterKeyProblem: ctx.masterKey.status === 'ok' ? undefined : ctx.masterKey.problem,
    });
  }));

  router.put('/v1/admin/providers/:provider', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    const identity = requireIdentity(req);
    const provider = String(req.params.provider ?? '').trim();
    const account = String(req.body?.account ?? 'default').trim();
    const apiKey = String(req.body?.apiKey ?? '').trim();

    if (!provider || !apiKey) {
      res.status(400).json({ error: 'invalid_request', message: 'provider 与 apiKey 均为必填' });
      return;
    }
    const definition = ctx.providers.getDefinition(provider);
    if (!definition || !definition.accounts.includes(account)) {
      res.status(400).json({
        error: 'unknown_provider_account',
        message: `未知 Provider 或账号：${provider}/${account}`,
        allowed: ctx.providers.describe().map((item) => ({ provider: item.name, accounts: item.accounts })),
      });
      return;
    }

    try {
      const view = await ctx.credentials.set(provider, apiKey, identity.userId, account);
      // 审计只记掩码 —— 明文绝不能进审计流水
      await auditAdmin(req, 'provider.credential.set', {
        provider,
        account,
        masked: view.masked,
        source: view.source,
      });
      res.json({ data: view });
    } catch (err) {
      const status = err instanceof CredentialError ? err.status : 500;
      const message = err instanceof Error ? err.message : String(err);
      await auditAdmin(req, 'provider.credential.set', { provider, account, error: message }, 'error');
      res.status(status).json({ error: 'credential_write_failed', message });
    }
  }));

  router.delete('/v1/admin/providers/:provider', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    const provider = String(req.params.provider ?? '').trim();
    const account = String(req.query.account ?? 'default').trim();
    const definition = ctx.providers.getDefinition(provider);
    if (!definition || !definition.accounts.includes(account)) {
      res.status(400).json({ error: 'unknown_provider_account', message: `未知 Provider 或账号：${provider}/${account}` });
      return;
    }
    const removed = await ctx.credentials.remove(provider, account);
    // 删除后回落到环境变量 / OAuth 凭证文件 —— 审计要记回落来源
    const view = ctx.credentials.view(account === 'default' ? provider : `${provider}#${account}`);
    await auditAdmin(req, 'provider.credential.delete', {
      provider,
      account,
      removed,
      fallbackSource: view.source,
    });
    res.json({ data: view, removed });
  }));

  // —— HITL 审批
  /** 校验访问控制与通用过滤条件（列表与导出共用，保证「看到的 = 导出的」）。 */
  const parseApprovalFilter = (
    req: Request,
    res: Response,
    identity: ReturnType<typeof requireIdentity>,
  ): { status?: string; userId?: string; access: { userId: string; roles: string[] } } | undefined => {
    const status = typeof req.query.status === 'string' && req.query.status ? req.query.status : undefined;
    if (status && !['pending', 'approved', 'executed', 'rejected', 'expired', 'cancelled'].includes(status)) {
      res.status(400).json({ error: 'invalid_status', message: '审批状态过滤值不合法' });
      return undefined;
    }
    return {
      status,
      // 审批角色看本租户全部；普通用户只看自己发起的工单。
      // 对话页据此展示只读等待状态，审批操作仍由 decide 接口单独授权。
      userId: !identityIsRestricted(identity) && APPROVER_ROLES.has(identity.role)
        ? (typeof req.query.user_id === 'string' ? req.query.user_id : undefined)
        : identity.userId,
      access: { userId: identity.userId, roles: [identity.role, ...identity.scopes] },
    };
  };

  const parseApprovalCursor = (value: unknown, res: Response): { cursor?: string } | undefined => {
    const cursor = typeof value === 'string' && value ? value : undefined;
    if (value !== undefined && !cursor) {
      res.status(400).json({ error: 'invalid_pagination', message: 'cursor 必须是非空字符串' });
      return undefined;
    }
    if (cursor) {
      try {
        parseWorkflowCursor(cursor);
      } catch {
        res.status(400).json({ error: 'invalid_pagination', message: 'cursor 格式非法' });
        return undefined;
      }
    }
    return { cursor };
  };

  /**
   * 审批导出 —— CSV（UTF-8 BOM，Excel 友好）。
   * 过滤条件与权限判定与列表接口完全一致；limit 表示导出上限（默认 5000，最大 5000）。
   */
  router.get('/v1/admin/approvals/export', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    if (!(await checkExportRate(res, identity))) return;
    const base = parseApprovalFilter(req, res, identity);
    if (!base) return;
    const cursorParsed = parseApprovalCursor(req.query.cursor, res);
    if (!cursorParsed) return;
    const rawLimit = queryText(req.query.limit);
    let cap = APPROVAL_EXPORT_MAX_ROWS;
    if (rawLimit !== undefined) {
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed < 0) {
        res.status(400).json({ error: 'invalid_pagination', message: '导出 limit 必须是非负整数' });
        return;
      }
      cap = Math.min(parsed, APPROVAL_EXPORT_MAX_ROWS);
    }
    // 流式导出：逐页拉取 → 逐行写出（背压等待），上限仍由 limit 控制。
    const filename = `approvals-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    if (!(await writeCsvChunk(res, `\uFEFF${APPROVAL_CSV_HEADER.map(csvCell).join(',')}\r\n`))) return;
    let cursor = cursorParsed.cursor;
    let written = 0;
    while (written < cap) {
      const pageSize = Math.min(200, cap - written);
      const page = await ctx.store.listApprovals({
        tenantId: identity.tenantId,
        ...base,
        cursor,
        limit: pageSize,
      });
      if (page.length === 0) break;
      if (page.length > 0) {
        if (!(await writeCsvChunk(res, `${written === 0 ? '' : '\r\n'}${page.map(approvalCsvRow).join('\r\n')}`))) return;
        written += page.length;
      }
      if (page.length < pageSize) break;
      const last = page[page.length - 1]!;
      cursor = formatWorkflowCursor(last.createdAt, last.id);
    }
    res.end();
  }));

  router.get('/v1/admin/approvals', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const filterBase = parseApprovalFilter(req, res, identity);
    if (!filterBase) return;
    const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      res.status(400).json({ error: 'invalid_pagination', message: 'limit 必须是 1–200 的整数' });
      return;
    }
    const cursorParsed = parseApprovalCursor(req.query.cursor, res);
    if (!cursorParsed) return;
    const cursor = cursorParsed.cursor;
    const filter = {
      tenantId: identity.tenantId,
      ...filterBase,
    };
    // 先按指派人过滤再分页：不可见记录不能占用当前用户的页大小或把老审批挤出列表。
    const rows = await ctx.store.listApprovals({ ...filter, cursor, limit: limit + 1 });
    const hasNext = rows.length > limit;
    const list = rows.slice(0, limit).map((approval) => {
      const assignment = approvalAssignmentOf(approval);
      return {
        ...approval,
        assignmentIssue: assignment?.mode === 'all' && assignment.userIds.length === 0
          ? 'missing_named_assignees'
          : undefined,
      };
    });
    const last = list.at(-1);
    res.json({
      data: list,
      hasNext,
      nextCursor: hasNext && last ? formatWorkflowCursor(last.createdAt, last.id) : null,
    });
  }));

  /**
   * **补派具名审批人** —— 修「会签审批没有具名审批人」这类投不了票的单子。
   *
   * ## 为什么要有这个动作
   *
   * 存量会签单（`mode='all'` 但 `assigneeUserIds` 为空）**谁都投不了票**：
   * 关单只是收敛（工作白做了），重发则要作者重新发起（可能重复副作用）。
   * 补上具名审批人后，**当前运行可以继续跑完** —— 这是唯一不丢工作的路径。
   *
   * ## 边界
   *
   *   · 只能改 **pending** 的会签单，且它必须**还没有**具名审批人；
   *   · 调用者要有审批角色或管理员角色；
   *   · 被指派的人必须是**本租户内真实存在且启用**的用户，且**不是申请人本人**
   *     （不能自批）；至于他有没有审批角色，决定接口会再挡一次（fail closed）。
   *
   * 写入后 worker 的下一次轮询就会拿到新指派 —— 不需要重启，也不需要改运行。
   */
  router.patch('/v1/admin/approvals/:id/assignees', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    if (!assertConfirmedIdentity(req, res)) return;
    if (!APPROVER_ROLES.has(identity.role)) {
      res.status(403).json({ error: 'approval_assign_forbidden', message: '只有审批人或管理员可以补派审批人' });
      return;
    }
    const id = String(req.params.id);
    const body = (req.body ?? {}) as { usernames?: unknown };
    const usernames = Array.isArray(body.usernames) && body.usernames.length <= 50
      ? [...new Set(body.usernames.map((item: unknown) => typeof item === 'string' ? item.trim() : '').filter(Boolean))]
      : [];
    if (usernames.length === 0) {
      res.status(400).json({ error: 'invalid_request', message: 'usernames 必须是 1–50 个非空用户名组成的数组' });
      return;
    }
    const approval = await ctx.store.getApproval(id);
    if (!approval || approval.tenantId !== identity.tenantId) {
      res.status(404).json({ error: 'approval_not_found', message: '审批单不存在' });
      return;
    }
    const users = await ctx.userAdmin.list();
    const byName = new Map(users
      .filter((user) => user.tenantId === identity.tenantId && APPROVER_ROLES.has(user.role))
      .map((user) => [user.username, user]));
    const userIds: string[] = [];
    for (const username of usernames) {
      const user = byName.get(username);
      if (!user || !user.enabled) {
        res.status(400).json({
          error: 'approval_assignee_unknown',
          message: `审批人 ${username} 不存在、已停用、不属于当前租户或不具备审批角色`,
        });
        return;
      }
      if (approval.userId && user.id === approval.userId) {
        res.status(400).json({ error: 'approval_assignee_is_applicant', message: '不能把申请人自己指派为审批人' });
        return;
      }
      if (!userIds.includes(user.id)) userIds.push(user.id);
    }
    const updated = await ctx.store.assignApprovalUsers(identity.tenantId, id, userIds);
    if (!updated.ok) {
      const failures = {
        not_found: [404, 'approval_not_found', '审批单不存在'],
        not_pending: [409, 'approval_not_pending', '审批单已结束，不能补派'],
        assignment_missing: [409, 'approval_assignment_missing', '该审批没有指派配置，无法补派'],
        not_all_mode: [409, 'approval_not_all_mode', '只有会签审批需要补具名审批人'],
        already_assigned: [409, 'approval_already_assigned', '该审批已有具名审批人'],
        assignee_is_applicant: [400, 'approval_assignee_is_applicant', '不能把申请人自己指派为审批人'],
      } as const;
      const [status, error, message] = failures[updated.reason];
      res.status(status).json({ error, message });
      return;
    }
    const saved = await ctx.store.getApproval(id);
    if (!saved) throw new Error('补派审批人后读取审批单失败');
    await auditAdmin(req, 'approval.assignees_updated', {
      approvalId: id, tool: approval.tool, userIds, usernames,
    });
    res.json({ data: saved });
  }));

  // —— 批量审批：一次请求处理多张待审批单（逐单校验、逐单执行知识库写入/清理，返回逐项结果）——
  router.post('/v1/admin/approvals/batch-decide', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    if (!assertConfirmedIdentity(req, res)) return;
    const decision = String(req.body?.decision ?? '');
    if (!['approved', 'rejected'].includes(decision)) {
      res.status(400).json({ error: 'decision 必须为 approved 或 rejected' });
      return;
    }
    if (!APPROVER_ROLES.has(identity.role)) {
      res.status(403).json({ error: 'forbidden', message: `当前角色 ${identity.role} 无审批权限` });
      return;
    }
    const rawIds: unknown[] = Array.isArray((req.body as { ids?: unknown[] } | undefined)?.ids)
      ? ((req.body as { ids?: unknown[] }).ids ?? [])
      : [];
    const ids: string[] = [...new Set(rawIds.map((v) => String(v ?? '').trim()).filter(Boolean))].slice(0, 50);
    if (ids.length === 0) {
      res.status(400).json({ error: 'bad_request', message: '请提供 1-50 个审批单 ID' });
      return;
    }
    const comment = typeof req.body?.comment === 'string' ? req.body.comment.trim().slice(0, 2000) : '';
    const results: Array<{ id: string; ok: boolean; status?: string; error?: string; executed?: { ok: boolean; message: string } }> = [];
    for (const id of ids) {
      try {
        const approval = await ctx.store.getApproval(id);
        if (!approval || approval.tenantId !== identity.tenantId) {
          results.push({ id, ok: false, error: 'not_found' });
          continue;
        }
        if (approval.userId === identity.userId) {
          results.push({ id, ok: false, error: 'self_approval_forbidden' });
          continue;
        }
        if (approval.status !== 'pending') {
          results.push({ id, ok: false, error: `already_${approval.status}` });
          continue;
        }
        const workflowRun = await ctx.store.getWorkflowRun(approval.tenantId, approval.sessionId);
        if (workflowRun && !['running', 'waiting_approval'].includes(workflowRun.status)) {
          results.push({ id, ok: false, error: `workflow_run_${workflowRun.status}` });
          continue;
        }
        const assignment = approvalAssignmentOf(approval);
        if (assignment?.mode === 'all' && assignment.userIds.length === 0) {
          results.push({ id, ok: false, error: 'approval_assignment_incomplete' });
          continue;
        }
        if (!canAccessAssignedApproval(identity, approval)) {
          results.push({ id, ok: false, error: 'approval_not_assigned' });
          continue;
        }
        if (assignment?.commentRequired && !comment) {
          results.push({ id, ok: false, error: 'approval_comment_required' });
          continue;
        }
        if (assignment?.dueAt && Date.parse(assignment.dueAt) <= Date.now()) {
          await ctx.store.transitionApproval(id, identity.tenantId, 'pending', {
            status: 'expired', decidedAt: new Date().toISOString(),
          });
          results.push({ id, ok: false, error: 'approval_expired' });
          continue;
        }
        const now = new Date().toISOString();
        const vote = {
          userId: identity.userId,
          decision: decision as 'approved' | 'rejected',
          ...(comment ? { comment } : {}),
          at: now,
        };
        const { recorded, transitioned } = await ctx.store.recordApprovalVoteAndTransition(
          identity.tenantId,
          id,
          'pending',
          vote,
          { decidedBy: identity.userId, decidedAt: now },
        );
        if (!recorded) { results.push({ id, ok: false, error: 'approval_vote_duplicate' }); continue; }
        if (!transitioned) { results.push({ id, ok: false, error: 'approval_already_decided' }); continue; }
        if (workflowRun) await notifyApprovalDecided(workflowRun.id, approval.id, req.rawToken);
        const saved = await ctx.store.getApproval(id);
        if (!saved) throw new Error('审批记票后读取失败');
        const approvedCount = new Set((saved.votes ?? []).filter((item) => item.decision === 'approved').map((item) => item.userId)).size;
        const required = approvalAssignmentOf(saved)?.requiredApprovals ?? 1;
        const finalStatus = saved.status;
        await auditAdmin(req, `approval.${decision}`, {
          approvalId: id, tool: approval.tool, approvedCount, required, finalStatus, commentProvided: Boolean(comment), batch: true,
        }).catch((error) => log.warn('批量审批审计写入失败，但决定已生效', { approvalId: id, error: String(error) }));
        let executed: { ok: boolean; message: string } | undefined;
        if (finalStatus !== 'approved' && !workflowRun && approval.tool === KB_UPSERT_PDF_TOOL) {
          await cleanupRejectedKnowledgeStaging(ctx, approval).catch((error) => {
            log.warn('批量审批未通过后的暂存清理失败', { approvalId: id, error: String(error) });
          });
        }
        if (finalStatus === 'approved' && !workflowRun &&
            (approval.tool === KB_UPSERT_TOOL || approval.tool === KB_DELETE_TOOL || approval.tool === KB_UPSERT_PDF_TOOL)) {
          executed = await executeApprovedKnowledgeWrite(ctx, approval, identity.userId);
          await auditAdmin(req, executed.ok ? 'knowledge.write.executed' : 'knowledge.write.failed', {
            approvalId: id, tool: approval.tool, ok: executed.ok, message: executed.message, batch: true,
          }).catch((error) => log.error('批量审批知识库写入审计失败', { approvalId: id, error: String(error) }));
        }
        results.push({ id, ok: true, status: finalStatus, ...(executed ? { executed } : {}) });
      } catch (err) {
        results.push({ id, ok: false, error: String(err).slice(0, 160) });
      }
    }
    const decided = results.filter((r) => r.ok).length;
    await auditAdmin(req, `approval.batch.${decision}`, {
      total: ids.length, decided, failed: ids.length - decided, results: results.map((r) => ({ id: r.id, ok: r.ok, error: r.error })),
    }).catch(() => undefined);
    res.json({ data: { total: ids.length, decided, failed: ids.length - decided, results } });
  }));

  router.post('/v1/admin/approvals/:id/decide', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    if (!assertConfirmedIdentity(req, res)) return;
    const id = String(req.params.id);
    const decision = String(req.body?.decision ?? '');
    if (!['approved', 'rejected'].includes(decision)) {
      res.status(400).json({ error: 'decision 必须为 approved 或 rejected' });
      return;
    }
    // 审批权限：仅管理员 / 主管，且不得审批自己发起的申请
    if (!APPROVER_ROLES.has(identity.role)) {
      res.status(403).json({ error: 'forbidden', message: `当前角色 ${identity.role} 无审批权限` });
      return;
    }
    const approval = await ctx.store.getApproval(id);
    if (!approval) {
      res.status(404).json({ error: '审批单不存在' });
      return;
    }
    if (approval.tenantId !== identity.tenantId) {
      res.status(404).json({ error: '审批单不存在' });
      return;
    }
    if (approval.userId === identity.userId) {
      res.status(403).json({ error: 'forbidden', message: '不得审批自己发起的申请' });
      return;
    }
    if (approval.status !== 'pending') {
      res.status(409).json({ error: 'approval_already_decided', message: `审批单当前状态为 ${approval.status}` });
      return;
    }
    const workflowRun = await ctx.store.getWorkflowRun(approval.tenantId, approval.sessionId);
    // 关联运行只有在「停在审批点」或「正在停到审批点的路上」时才能继续审批。
    // `running` 也要放行：节点先建审批单、运行时随后才把运行转成 waiting_approval，
    // 这中间存在一个窗口，只认 waiting_approval 会把审批人正常的决策误判成 409。
    // 终态运行（succeeded / failed / cancelled / interrupted）必须拒绝，
    // 否则僵尸待办会被继续批准（见 8.1）。
    if (workflowRun && !['running', 'waiting_approval'].includes(workflowRun.status)) {
      res.status(409).json({
        error: 'workflow_run_not_waiting',
        message: `关联工作流运行状态为 ${workflowRun.status}，不能继续审批`,
      });
      return;
    }
    const assignment = approvalAssignmentOf(approval);
    // 存量会签单（mode='all' 但没有具名审批人）：**谁都投不了票**。
    // 之前会返回 403「不在处理范围内」——把人引向"权限不够"的错误方向，
    // 实际是这张单子本身坏了。给一条说人话的提示，并把它指到该修的地方。
    if (assignment?.mode === 'all' && assignment.userIds.length === 0) {
      res.status(409).json({
        error: 'approval_assignment_incomplete',
        message: '该会签审批缺少具名审批人（assigneeUserIds），请先补派具有审批权限的具名审批人',
      });
      return;
    }
    if (!canAccessAssignedApproval(identity, approval)) {
      res.status(403).json({ error: 'approval_not_assigned', message: '当前用户不在该审批任务的处理范围内' });
      return;
    }
    const comment = typeof req.body?.comment === 'string' ? req.body.comment.trim().slice(0, 2000) : '';
    if (assignment?.commentRequired && !comment) {
      res.status(400).json({ error: 'approval_comment_required', message: '该审批要求填写处理意见' });
      return;
    }
    if (assignment?.dueAt && Date.parse(assignment.dueAt) <= Date.now()) {
      await ctx.store.transitionApproval(id, identity.tenantId, 'pending', {
        status: 'expired', decidedAt: new Date().toISOString(),
      });
      res.status(409).json({ error: 'approval_expired', message: '审批已超过处理时限' });
      return;
    }
    const now = new Date().toISOString();
    const vote = {
      userId: identity.userId,
      decision: decision as 'approved' | 'rejected',
      ...(comment ? { comment } : {}),
      at: now,
    };
    // ⚠ 这里**不做**「意图审计先行」：
    //    审批决定的**主痕迹**是 `approval_votes` 与审批单本身（始终落库、不可丢），
    //    审计事件表只是次级日志；把审计失败变成 500 只会让审批人以为没生效
    //    （重试还会撞 409 重复计票），两边对不上账。既有语义保留。

    // 票数与终态必须在持锁事务里计算，不能使用事务外的旧快照。
    const { recorded, transitioned } = await ctx.store.recordApprovalVoteAndTransition(
      identity.tenantId,
      id,
      'pending',
      vote,
      { decidedBy: identity.userId, decidedAt: now },
    );
    if (!recorded) {
      res.status(409).json({ error: 'approval_vote_duplicate', message: '当前用户已处理过该审批，不能重复计票' });
      return;
    }
    if (!transitioned) {
      res.status(409).json({ error: 'approval_already_decided', message: '审批单已被其他审批人处理' });
      return;
    }
    // 通知 agent-core 立刻唤醒等待中的工作流（不等 worker 的轮询周期）。
    // 失败不阻断决定 —— worker 的轮询本来就是兜底路径。
    if (workflowRun) {
      await notifyApprovalDecided(workflowRun.id, approval.id, req.rawToken);
    }
    const saved = await ctx.store.getApproval(id);
    if (!saved) throw new Error('审批记票后读取失败');
    const approvedCount = new Set((saved.votes ?? [])
      .filter((item) => item.decision === 'approved').map((item) => item.userId)).size;
    const required = approvalAssignmentOf(saved)?.requiredApprovals ?? 1;
    const finalStatus = saved.status;
    // **审计失败不能把「已生效的决定」变成 500**：
    // 票已经落库、审批单已经终态，这时返回失败会让审批人以为没生效，
    // 重试只会拿到 409「重复计票」，两边对不上账。
    // 审计写失败只记 WARN（审计本身有对象存储归档兜底，见 audit/service.ts）。
    try {
      await auditAdmin(req, `approval.${decision}`, {
        approvalId: id, tool: approval.tool, approvedCount, required, finalStatus, commentProvided: Boolean(comment),
      });
    } catch (error) {
      log.warn('审批审计写入失败，但决定已生效', { approvalId: id, error: String(error) });
    }

    // 普通知识库写操作：审批通过后才真正落库。工作流审批不在这里执行，
    // 必须留给工作流节点按原身份与参数经网关恢复，避免提前消费审批或双执行。
    let executed: { ok: boolean; message: string } | undefined;
    // PDF 上传被驳回/过期/取消：立刻清理暂存（解析结果 + PDF 对象 + 页图），
    // 不再只等 TTL 惰性清理。失败只记日志，不推翻已经生效的审批结论。
    if (finalStatus !== 'approved' && !workflowRun && approval.tool === KB_UPSERT_PDF_TOOL) {
      try {
        await cleanupRejectedKnowledgeStaging(ctx, approval);
      } catch (error) {
        log.warn('审批未通过后的 PDF 暂存清理失败', { approvalId: id, error: String(error) });
      }
    }
    if (finalStatus === 'approved' && !workflowRun &&
        (approval.tool === KB_UPSERT_TOOL || approval.tool === KB_DELETE_TOOL || approval.tool === KB_UPSERT_PDF_TOOL)) {
      // ⚠ 这里**不做**「意图审计先行」：
      //    审批决定此时**已经生效**（approval_votes + 审批单本身是主痕迹），
      //    审计事件表只是次级日志。把审计失败变成 503 会让审批人以为没生效
      //    （重试还会撞 409 重复计票）—— 与既有语义一致：审计失败只记日志。
      executed = await executeApprovedKnowledgeWrite(ctx, approval, identity.userId);
      try {
        await auditAdmin(req, executed.ok ? 'knowledge.write.executed' : 'knowledge.write.failed', {
          approvalId: id,
          tool: approval.tool,
          ok: executed.ok,
          message: executed.message,
        });
      } catch (error) {
        log.error('知识库写入审计写入失败，但写入已执行（主痕迹在审批单与 votes 表）', { approvalId: id, error: String(error) });
      }
    }

    res.json({
      data: await ctx.store.getApproval(id),
      ...(executed ? { executed } : {}),
    });
  }));

  // —— Trace
  /** 游标编码 —— base64url(JSON)，携 (ts, traceId) 作为倒序翻页界标 */
  const encodeTraceCursor = (trace: { ts: string; traceId: string }): string =>
    Buffer.from(JSON.stringify({ ts: trace.ts, traceId: trace.traceId }), 'utf8').toString('base64url');

  /** 游标无效时明确 400，避免客户端拿到重复或缺失页。 */
  const decodeTraceCursor = (value: unknown): { ts: string; traceId: string } | undefined => {
    const raw = queryText(value);
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as {
        ts?: unknown;
        traceId?: unknown;
      };
      if (typeof parsed.ts === 'string' && typeof parsed.traceId === 'string' && parsed.traceId
        && Number.isFinite(Date.parse(parsed.ts))) {
        return { ts: new Date(parsed.ts).toISOString(), traceId: parsed.traceId };
      }
    } catch {
      // 统一转成下面的客户端输入错误。
    }
    throw new AuditQueryError('invalid_pagination', 'cursor 格式非法');
  };

  const parseTraceFilter = (
    req: Request,
    res: Response,
    identity: ReturnType<typeof requireIdentity>,
    defaultLimit: number,
  ): { tenantId?: string; traceId?: string; limit: number; cursor?: { ts: string; traceId: string } } | undefined => {
    // tenant_id 只接受字符串（数组形态 `?tenant_id=a&tenant_id=b` 会让 PG 参数绑定报错）
    const tenantId =
      identity.role === 'platform-admin'
        ? queryText(req.query.tenant_id)
        : identity.tenantId;
    // limit 必须校验：NaN / 小数会让存储层报错（500），负数在 SQLite 上等于「不限制」
    const limit = req.query.limit === undefined ? defaultLimit : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
      res.status(400).json({ error: 'invalid_pagination', message: 'limit 必须是 1–1000 的整数' });
      return undefined;
    }
    let cursor: { ts: string; traceId: string } | undefined;
    try {
      cursor = decodeTraceCursor(req.query.cursor);
    } catch (error) {
      if (!(error instanceof AuditQueryError)) throw error;
      res.status(400).json({ error: error.code, message: error.message });
      return undefined;
    }
    // 支持按 trace 精确定位：审计页点开一条 Trace 后要能只捞出这一条链路
    const traceId = queryText(req.query.trace_id);
    return { tenantId, traceId, limit, cursor };
  };

  /** Trace 导出 —— CSV（UTF-8 BOM）；默认导出最近 1000 条（与存储层上限一致）。 */
  router.get('/v1/admin/traces/export', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    const identity = requireIdentity(req);
    if (!(await checkExportRate(res, identity))) return;
    const filter = parseTraceFilter(req, res, identity, 1000);
    if (!filter) return;
    const rows = await ctx.store.listTraces(filter);
    const filename = `traces-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(`\uFEFF${toTraceCsv(rows)}`);
  }));

  router.get('/v1/admin/traces', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    const identity = requireIdentity(req);
    const filter = parseTraceFilter(req, res, identity, 100);
    if (!filter) return;
    const { cursor, ...query } = filter;
    // 多取一条探测是否还有下一页；limit=1000 时已被存储层上限截断，退回「满页即提示可能还有下一页」
    const probed = query.limit < 1000;
    const probeLimit = probed ? query.limit + 1 : query.limit;
    const rows = await ctx.store.listTraces({ ...query, limit: probeLimit, cursor });
    const hasMore = rows.length > query.limit;
    const data = hasMore ? rows.slice(0, query.limit) : rows;
    const last = data[data.length - 1];
    const nextCursor = last && (hasMore || (!probed && rows.length === query.limit))
      ? encodeTraceCursor(last)
      : null;
    res.json({ data, nextCursor });
  }));

  router.get('/v1/users/lookup', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const ids = [...new Set(
      String(req.query.ids ?? '')
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean),
    )];
    if (ids.length > 100 || ids.some((id) => id.length > 128)) {
      res.status(400).json({ error: 'invalid_user_ids', message: '每次最多查询 100 个用户 ID，单个 ID 最长 128 字符' });
      return;
    }
    if (ids.length === 0) {
      res.json({ data: [] });
      return;
    }
    const requested = new Set(ids);
    let users: ManagedUser[];
    try {
      // 用带缓存的目录：这一层只把 ID 显示成用户名，不值得每次都翻整个 realm。
      users = await ctx.userAdmin.listCached();
    } catch (err) {
      // Keycloak 不可用不是 500：它有明确的错误码与排障信息，
      // 按 KeycloakUserError 的既定约定回传（前端降级为保留原 ID）。
      // 不走 handleUserError —— 那是写操作路径，会给只读查询记审计流水。
      if (err instanceof KeycloakUserError) {
        log.warn('用户目录查询失败，降级为保留原始 ID', { code: err.code, message: err.message });
        res.status(err.status).json({ error: err.code, message: err.message });
        return;
      }
      throw err;
    }
    res.json({
      data: users
        .filter((user) => user.tenantId === identity.tenantId && requested.has(user.id))
        .map((user) => ({ id: user.id, username: user.username })),
    });
  }));

  // —— Keycloak 人员用户与权限（仅平台管理员；身份数据以 Keycloak 为准）
  // 说明：这些路由必须用 asyncHandler 包起来 —— Express 4 不会接管 async
  // handler 抛出的 rejected promise，未包装时请求会一直挂起，且 Node ≥15
  // 默认让网关进程直接退出。
  router.get('/v1/admin/users', asyncHandler(async (req: Request, res: Response) => {
    if (!assertPlatformAdmin(req, res)) return;
    try {
      res.json({ data: await ctx.userAdmin.list() });
    } catch (err) {
      await handleUserError(req, res, 'user.list', {}, err);
    }
  }));

  router.post('/v1/admin/users', asyncHandler(async (req: Request, res: Response) => {
    if (!assertPlatformAdmin(req, res)) return;
    const input = userInput(req.body ?? {});
    try {
      await assertTenantAvailable(input.tenantId);
      const result = await ctx.userAdmin.create(input);
      await auditAdmin(req, 'user.create', {
        userId: result.user.id,
        username: result.user.username,
        role: result.user.role,
        tenantId: result.user.tenantId,
        deptId: result.user.deptId,
        sensitivity: result.user.sensitivity,
      });
      res.status(201).json({ data: result.user, password: result.password });
    } catch (err) {
      await handleUserError(req, res, 'user.create', { username: input.username, tenantId: input.tenantId }, err);
    }
  }));

  router.put('/v1/admin/users/:id', asyncHandler(async (req: Request, res: Response) => {
    if (!assertPlatformAdmin(req, res)) return;
    const id = String(req.params.id);
    const actor = requireIdentity(req);
    try {
      const target = await ctx.userAdmin.get(id);
      const input = userInput(req.body ?? {}, target.username);
      await assertTenantAvailable(input.tenantId);
      if (id === actor.userId && (input.role !== target.role || input.tenantId !== target.tenantId)) {
        throw new KeycloakUserError(409, 'self_privilege_change', '不能修改自己的平台角色或所属租户');
      }
      if (input.role !== target.role) await assertNotLastPlatformAdmin(target);
      const update: ManagedUserUpdate = {
        email: input.email,
        firstName: input.firstName,
        lastName: input.lastName,
        role: input.role,
        tenantId: input.tenantId,
        deptId: input.deptId,
        sensitivity: input.sensitivity,
      };
      const emailChanged = target.email.toLowerCase() !== update.email.toLowerCase();
      const result = await ctx.userAdmin.update(id, update);
      await auditAdmin(req, 'user.update', {
        userId: id,
        username: target.username,
        before: { email: target.email, role: target.role, tenantId: target.tenantId, deptId: target.deptId, sensitivity: target.sensitivity },
        after: update,
        emailChanged,
        sessionRevoked: result.sessionRevoked,
      });
      res.json({ data: result.user, sessionRevoked: result.sessionRevoked });
    } catch (err) {
      await handleUserError(req, res, 'user.update', { userId: id }, err);
    }
  }));

  router.patch('/v1/admin/users/:id', asyncHandler(async (req: Request, res: Response) => {
    if (!assertPlatformAdmin(req, res)) return;
    const id = String(req.params.id);
    const actor = requireIdentity(req);
    const enabled = req.body?.enabled;
    try {
      if (typeof enabled !== 'boolean') {
        throw new KeycloakUserError(400, 'invalid_enabled', 'enabled 必须是布尔值');
      }
      const target = await ctx.userAdmin.get(id);
      if (id === actor.userId && !enabled) {
        throw new KeycloakUserError(409, 'self_disable', '不能停用当前登录账号');
      }
      if (!enabled) await assertNotLastPlatformAdmin(target);
      const result = await ctx.userAdmin.setEnabled(id, enabled);
      await auditAdmin(req, enabled ? 'user.enable' : 'user.disable', {
        userId: id,
        username: target.username,
        sessionRevoked: result.sessionRevoked,
      });
      res.json({ data: result.user, sessionRevoked: result.sessionRevoked });
    } catch (err) {
      await handleUserError(req, res, enabled ? 'user.enable' : 'user.disable', { userId: id }, err);
    }
  }));

  router.post('/v1/admin/users/:id/reset-password', asyncHandler(async (req: Request, res: Response) => {
    if (!assertPlatformAdmin(req, res)) return;
    const id = String(req.params.id);
    try {
      const target = await ctx.userAdmin.get(id);
      const result = await ctx.userAdmin.resetPassword(id);
      await auditAdmin(req, 'user.password.reset', { userId: id, username: target.username, sessionRevoked: result.sessionRevoked });
      res.json({ data: target, password: result.password, sessionRevoked: result.sessionRevoked });
    } catch (err) {
      await handleUserError(req, res, 'user.password.reset', { userId: id }, err);
    }
  }));

  router.delete('/v1/admin/users/:id', asyncHandler(async (req: Request, res: Response) => {
    if (!assertPlatformAdmin(req, res)) return;
    const id = String(req.params.id);
    const actor = requireIdentity(req);
    try {
      const target = await ctx.userAdmin.get(id);
      if (id === actor.userId) {
        throw new KeycloakUserError(409, 'self_delete', '不能删除当前登录账号');
      }
      await assertNotLastPlatformAdmin(target);
      await ctx.userAdmin.remove(id);
      await auditAdmin(req, 'user.delete', {
        userId: target.id,
        username: target.username,
        role: target.role,
        tenantId: target.tenantId,
      });
      res.json({ data: target });
    } catch (err) {
      await handleUserError(req, res, 'user.delete', { userId: id }, err);
    }
  }));

  // —— 指标（见 11.1 监控：网关内置 metrics 端点，临时抓取排查）
  // 注意：存活探针 `/healthz` 由 server.ts 统一注册（免鉴权，带 authMode 与缓存降级状态），
  // 这里不再重复注册，避免同一路径出现两套返回结构。
  router.get('/metrics', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    const month = new Date().toISOString().slice(0, 7);
    const platform = await ctx.store.getUsage('platform', config.platformId, month);
    const approvalBacklog = await ctx.store.pendingApprovalStats();
    // 多副本一致：/metrics 反映控制台最新维护开关（10s TTL，避免每次抓取都打库）。
    await refreshMaintenanceOverrides(ctx.store).catch(() => undefined);
    const maintenance = getMaintenanceStatus();
    const counters = getMaintenanceCounters();
    const timestampSeconds = (at?: string): number => {
      if (!at) return 0;
      const ms = Date.parse(at);
      return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
    };
    const trashLastRun = maintenance.trash.lastRun;
    const orphanLastRun = maintenance.orphanGc.lastRun;
    const metrics: string[] = [
      '# HELP eap_requests_total 本月平台请求总数',
      `# TYPE eap_requests_total counter`,
      `eap_requests_total ${platform.requests}`,
      '# HELP eap_prompt_tokens_total 本月输入 token 总数',
      `# TYPE eap_prompt_tokens_total counter`,
      `eap_prompt_tokens_total ${platform.promptTokens}`,
      '# HELP eap_completion_tokens_total 本月输出 token 总数',
      `# TYPE eap_completion_tokens_total counter`,
      `eap_completion_tokens_total ${platform.completionTokens}`,
      '# HELP eap_cost_usd_total 本月成本（USD）',
      `# TYPE eap_cost_usd_total counter`,
      `eap_cost_usd_total ${platform.costUsd}`,
      '# HELP eap_unhandled_rejections_total 本进程未处理的 Promise rejection 累计次数',
      `# TYPE eap_unhandled_rejections_total counter`,
      `eap_unhandled_rejections_total ${ctx.rejections.stats().total}`,
      '# HELP eap_storage_trash_retention_days 回收站保留期（天，0=关闭；控制台覆盖后可不同于环境配置）',
      '# TYPE eap_storage_trash_retention_days gauge',
      `eap_storage_trash_retention_days ${maintenance.trash.retentionDays}`,
      '# HELP eap_storage_trash_config_retention_days 环境变量配置的回收站保留期（天）',
      '# TYPE eap_storage_trash_config_retention_days gauge',
      `eap_storage_trash_config_retention_days ${maintenance.trash.configRetentionDays}`,
      '# HELP eap_storage_trash_last_run_timestamp_seconds 回收站清理最近一次运行时间（Unix 秒，0=尚未运行）',
      '# TYPE eap_storage_trash_last_run_timestamp_seconds gauge',
      `eap_storage_trash_last_run_timestamp_seconds ${timestampSeconds(trashLastRun?.at)}`,
      '# HELP eap_storage_trash_last_run_purged 回收站清理最近一次彻底删除的条目数',
      '# TYPE eap_storage_trash_last_run_purged gauge',
      `eap_storage_trash_last_run_purged ${trashLastRun?.purged ?? 0}`,
      '# HELP eap_storage_trash_last_run_objects_deleted 回收站清理最近一次删除的对象数',
      '# TYPE eap_storage_trash_last_run_objects_deleted gauge',
      `eap_storage_trash_last_run_objects_deleted ${trashLastRun?.objectsDeleted ?? 0}`,
      '# HELP eap_storage_trash_runs_total 本进程回收站清理运行次数',
      '# TYPE eap_storage_trash_runs_total counter',
      `eap_storage_trash_runs_total ${counters.trash.runsTotal}`,
      '# HELP eap_storage_trash_purged_total 本进程回收站清理彻底删除的条目总数',
      '# TYPE eap_storage_trash_purged_total counter',
      `eap_storage_trash_purged_total ${counters.trash.purgedTotal}`,
      '# HELP eap_storage_trash_objects_deleted_total 本进程回收站清理删除的对象总数',
      '# TYPE eap_storage_trash_objects_deleted_total counter',
      `eap_storage_trash_objects_deleted_total ${counters.trash.objectsDeletedTotal}`,
      '# HELP eap_storage_orphan_gc_mode 孤儿 GC 当前生效模式（1=当前生效）',
      '# TYPE eap_storage_orphan_gc_mode gauge',
      ...(['off', 'observe', 'apply'] as const).map((mode) =>
        `eap_storage_orphan_gc_mode{mode="${mode}"} ${maintenance.orphanGc.mode === mode ? 1 : 0}`),
      '# HELP eap_storage_orphan_gc_config_mode 环境变量配置的孤儿 GC 模式（1=配置值）',
      '# TYPE eap_storage_orphan_gc_config_mode gauge',
      ...(['off', 'observe', 'apply'] as const).map((mode) =>
        `eap_storage_orphan_gc_config_mode{mode="${mode}"} ${maintenance.orphanGc.configMode === mode ? 1 : 0}`),
      '# HELP eap_storage_orphan_gc_alert_threshold 孤儿 GC 告警阈值（孤儿数达到该值触发告警）',
      '# TYPE eap_storage_orphan_gc_alert_threshold gauge',
      `eap_storage_orphan_gc_alert_threshold ${maintenance.orphanGc.alertThreshold}`,
      '# HELP eap_storage_orphan_gc_interval_seconds 孤儿 GC 自动巡检周期（秒）',
      '# TYPE eap_storage_orphan_gc_interval_seconds gauge',
      `eap_storage_orphan_gc_interval_seconds ${Math.round(maintenance.orphanGc.intervalMs / 1000)}`,
      '# HELP eap_storage_orphan_gc_min_age_seconds 孤儿对象最小年龄阈值（秒）',
      '# TYPE eap_storage_orphan_gc_min_age_seconds gauge',
      `eap_storage_orphan_gc_min_age_seconds ${Math.round(maintenance.orphanGc.minAgeMs / 1000)}`,
      '# HELP eap_storage_orphan_gc_max_delete_per_run 孤儿 GC 单轮最多删除数',
      '# TYPE eap_storage_orphan_gc_max_delete_per_run gauge',
      `eap_storage_orphan_gc_max_delete_per_run ${maintenance.orphanGc.maxDeletePerRun}`,
      '# HELP eap_storage_orphan_gc_max_delete_per_tenant 孤儿 GC 每租户最多删除数',
      '# TYPE eap_storage_orphan_gc_max_delete_per_tenant gauge',
      `eap_storage_orphan_gc_max_delete_per_tenant ${maintenance.orphanGc.maxDeletePerTenant}`,
      '# HELP eap_storage_orphan_gc_last_run_timestamp_seconds 孤儿 GC 最近一次运行时间（Unix 秒，0=尚未运行）',
      '# TYPE eap_storage_orphan_gc_last_run_timestamp_seconds gauge',
      `eap_storage_orphan_gc_last_run_timestamp_seconds ${timestampSeconds(orphanLastRun?.at)}`,
      '# HELP eap_storage_orphan_gc_last_run_orphan_count 孤儿 GC 最近一次扫描到的孤儿对象数',
      '# TYPE eap_storage_orphan_gc_last_run_orphan_count gauge',
      `eap_storage_orphan_gc_last_run_orphan_count ${orphanLastRun?.orphanCount ?? 0}`,
      '# HELP eap_storage_orphan_gc_last_run_deleted_count 孤儿 GC 最近一次删除的对象数',
      '# TYPE eap_storage_orphan_gc_last_run_deleted_count gauge',
      `eap_storage_orphan_gc_last_run_deleted_count ${orphanLastRun?.deletedCount ?? 0}`,
      '# HELP eap_storage_orphan_gc_last_run_alert 孤儿 GC 最近一次运行是否触发告警（1=是）',
      '# TYPE eap_storage_orphan_gc_last_run_alert gauge',
      `eap_storage_orphan_gc_last_run_alert ${orphanLastRun?.alert ? 1 : 0}`,
      '# HELP eap_storage_orphan_gc_runs_total 本进程孤儿 GC 按模式累计运行次数',
      '# TYPE eap_storage_orphan_gc_runs_total counter',
      ...(['off', 'observe', 'apply'] as const).map((mode) =>
        `eap_storage_orphan_gc_runs_total{mode="${mode}"} ${counters.orphanGc.runsByMode[mode]}`),
      '# HELP eap_storage_orphan_gc_deleted_total 本进程孤儿 GC 删除的对象总数',
      '# TYPE eap_storage_orphan_gc_deleted_total counter',
      `eap_storage_orphan_gc_deleted_total ${counters.orphanGc.deletedTotal}`,
      ...renderApprovalMetrics(approvalBacklog),
      ...renderRateLimitMetrics(),
      ...renderKnowledgeParseMetrics(),
      ...renderHttpMetrics(),
    ];
    res.type('text/plain').send(metrics.join('\n'));
  }));

  // —— 生产准入 / readiness 报告（B7）
  // 与 /healthz 的分工：/healthz 是**存活**探针（免鉴权、恒定 ok、只给数字），
  // readiness 回答的是「能不能上生产」——逐项给结论与理由，需要鉴权。
  //
  // 路径跟随管理面既有的 `/v1/admin/*` 约定（与 `/v1/admin/models` 等一致）。
  router.get('/v1/admin/readiness', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdmin(req, res)) return;
    const report = await buildReadinessReport(ctx);
    // 有 blocker 时用 503：让探针/编排能直接据此判定「暂时别把流量打进来」。
    res.status(report.ready ? 200 : 503).json(report);
  }));

  return router;
}
