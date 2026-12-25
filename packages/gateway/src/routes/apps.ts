/**
 * **应用（Applications）接口**：运行面只读列表 + 平台管理员管理（写）。
 *
 * 应用承载预算 / 限流（`qpsLimit` / `perRequestTokenLimit` / `monthlyBudgetUsd`）与
 * 技能应用级绑定（`skill.appIds`）：
 *   - `GET /v1/apps`：登录用户可见的本租户启用应用（控制台应用上下文选择器的数据源）；
 *   - `GET /v1/admin/apps`：管理员（admin / platform-admin）查看全部（含停用）；
 *   - `POST /v1/admin/apps`、`PUT /v1/admin/apps/:id`：仅平台管理员维护，写操作入审计；
 *   - `DELETE /v1/admin/apps/:id`：**先做引用检查** —— 被技能/触发器/工作流运行/会话引用时
 *     拒绝删除（409 `app_in_use` + 引用统计），请改为停用（`enabled=false`，即归档）；
 *     未被任何记录引用时才允许物理删除，并写 `app.deleted` 审计。
 */
import { Router, type Request, type Response } from 'express';
import {
  ADMIN_ROLES,
  asyncHandler,
  createLogger,
  identityIsRestricted,
  identityMissingAttributes,
  identityRestrictionMessage,
  uuid,
  type Identity,
} from '@eap/platform-core';
import { requireIdentity } from '@eap/auth-middleware';
import type { AppContext } from '../context.js';

const log = createLogger('gateway:route:apps');
const APP_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;

interface AppInput {
  id?: string;
  name?: unknown;
  qpsLimit?: unknown;
  perRequestTokenLimit?: unknown;
  monthlyBudgetUsd?: unknown;
  enabled?: unknown;
}

export function appRoutes(ctx: AppContext) {
  const router = Router();

  const audit = async (identity: Identity, reason: string, detail: Record<string, unknown>): Promise<void> => {
    await ctx.audit
      .record({ kind: 'admin', identity, traceId: `app-${uuid()}`, status: 'ok', reason, detail })
      .catch((err) => log.warn('应用管理审计写入失败', { error: String(err) }));
  };

  /** 管理面读：admin / platform-admin + 身份属性已确认 + 策略放行 */
  const assertAdminView = (req: Request, res: Response): boolean => {
    const identity = requireIdentity(req);
    if (identityIsRestricted(identity)) {
      res.status(403).json({
        error: 'identity_attributes_unconfirmed',
        message: identityRestrictionMessage(identity),
        missingAttributes: identityMissingAttributes(identity),
      });
      return false;
    }
    if (!ADMIN_ROLES.has(identity.role)) {
      res.status(403).json({ error: 'forbidden', message: '需要管理员角色' });
      return false;
    }
    return true;
  };

  /** 管理面写：仅平台管理员 + 策略放行 */
  const assertPlatformAdmin = (req: Request, res: Response): boolean => {
    const identity = requireIdentity(req);
    if (identityIsRestricted(identity)) {
      res.status(403).json({
        error: 'identity_attributes_unconfirmed',
        message: identityRestrictionMessage(identity),
        missingAttributes: identityMissingAttributes(identity),
      });
      return false;
    }
    if (identity.role !== 'platform-admin') {
      res.status(403).json({ error: 'forbidden', message: '应用管理仅允许平台管理员操作' });
      return false;
    }
    const operation = `${req.method} ${(req.originalUrl ?? req.url).split('?')[0] ?? ''}`;
    const decision = ctx.policy.evaluate({ identity, service: 'admin', operation });
    if (!decision.allowed) {
      void audit(identity, 'app.policy_denied', { operation, matched: decision.matched, reason: decision.reason });
      res.status(403).json({ error: 'forbidden', message: `策略拒绝该管理操作：${decision.reason}` });
      return false;
    }
    return true;
  };

  const parseLimit = (value: unknown, name: string, max: number, integer: boolean): number => {
    const num = Number(value);
    if (!Number.isFinite(num) || num < 0 || num > max) {
      throw new AppInputError(`${name} 必须在 0–${max} 之间`);
    }
    if (integer && !Number.isInteger(num)) throw new AppInputError(`${name} 必须是整数`);
    return num;
  };

  const parseInput = (raw: AppInput, opts: { requireId: boolean }): {
    id?: string;
    name: string;
    qpsLimit: number;
    perRequestTokenLimit: number;
    monthlyBudgetUsd: number;
    enabled: boolean;
  } => {
    const name = String(raw.name ?? '').trim();
    if (!name || name.length > 50) throw new AppInputError('应用名称必填且不超过 50 字');
    let id: string | undefined;
    if (opts.requireId || raw.id !== undefined) {
      const candidate = String(raw.id ?? '').trim();
      if (!APP_ID_PATTERN.test(candidate)) {
        throw new AppInputError('应用 ID 只能是小写字母/数字/下划线/连字符，1–40 位，且以字母或数字开头');
      }
      id = candidate;
    }
    return {
      id,
      name,
      qpsLimit: parseLimit(raw.qpsLimit ?? 20, 'qpsLimit', 100_000, true),
      perRequestTokenLimit: parseLimit(raw.perRequestTokenLimit ?? 32_000, 'perRequestTokenLimit', 2_000_000, true),
      monthlyBudgetUsd: parseLimit(raw.monthlyBudgetUsd ?? 50, 'monthlyBudgetUsd', 1_000_000, false),
      enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
    };
  };

  class AppInputError extends Error {}

  const handle = (res: Response, err: unknown): void => {
    if (err instanceof AppInputError) {
      res.status(400).json({ error: 'bad_request', message: err.message });
      return;
    }
    throw err;
  };

  router.get('/v1/apps', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const apps = await ctx.store.listApplications(identity.tenantId);
    res.json({
      data: apps
        .filter((app) => app.enabled)
        .map((app) => ({ id: app.id, name: app.name })),
    });
  }));

  router.get('/v1/admin/apps', asyncHandler(async (req: Request, res: Response) => {
    if (!assertAdminView(req, res)) return;
    const identity = requireIdentity(req);
    res.json({ data: await ctx.store.listApplications(identity.tenantId) });
  }));

  router.post('/v1/admin/apps', asyncHandler(async (req: Request, res: Response) => {
    if (!assertPlatformAdmin(req, res)) return;
    const identity = requireIdentity(req);
    try {
      const input = parseInput((req.body ?? {}) as AppInput, { requireId: false });
      const id = input.id ?? `app-${uuid().slice(0, 8)}`;
      const existing = await ctx.store.listApplications(identity.tenantId);
      if (existing.some((app) => app.id === id)) {
        res.status(409).json({ error: 'app_exists', message: `应用 ${id} 已存在` });
        return;
      }
      await ctx.store.upsertApplication({
        id,
        tenantId: identity.tenantId,
        name: input.name,
        qpsLimit: input.qpsLimit,
        perRequestTokenLimit: input.perRequestTokenLimit,
        monthlyBudgetUsd: input.monthlyBudgetUsd,
        enabled: input.enabled,
      });
      await audit(identity, 'app.created', { appId: id, name: input.name, enabled: input.enabled });
      res.status(201).json({
        data: (await ctx.store.listApplications(identity.tenantId)).find((app) => app.id === id),
      });
    } catch (err) {
      handle(res, err);
    }
  }));

  router.put('/v1/admin/apps/:id', asyncHandler(async (req: Request, res: Response) => {
    if (!assertPlatformAdmin(req, res)) return;
    const identity = requireIdentity(req);
    const id = String(req.params.id ?? '').trim();
    const existing = (await ctx.store.listApplications(identity.tenantId)).find((app) => app.id === id);
    if (!existing) {
      res.status(404).json({ error: 'app_not_found', message: `应用 ${id} 不存在` });
      return;
    }
    try {
      const input = parseInput({ ...(req.body ?? {}) as AppInput, id }, { requireId: true });
      await ctx.store.upsertApplication({
        id,
        tenantId: identity.tenantId,
        name: input.name,
        qpsLimit: input.qpsLimit,
        perRequestTokenLimit: input.perRequestTokenLimit,
        monthlyBudgetUsd: input.monthlyBudgetUsd,
        enabled: input.enabled,
      });
      await audit(identity, 'app.updated', {
        appId: id,
        before: {
          name: existing.name, enabled: existing.enabled, qpsLimit: existing.qpsLimit,
          perRequestTokenLimit: existing.perRequestTokenLimit, monthlyBudgetUsd: existing.monthlyBudgetUsd,
        },
        after: {
          name: input.name, enabled: input.enabled, qpsLimit: input.qpsLimit,
          perRequestTokenLimit: input.perRequestTokenLimit, monthlyBudgetUsd: input.monthlyBudgetUsd,
        },
      });
      res.json({
        data: (await ctx.store.listApplications(identity.tenantId)).find((app) => app.id === id),
      });
    } catch (err) {
      handle(res, err);
    }
  }));

  router.delete('/v1/admin/apps/:id', asyncHandler(async (req: Request, res: Response) => {
    if (!assertPlatformAdmin(req, res)) return;
    const identity = requireIdentity(req);
    const id = String(req.params.id ?? '').trim();
    const existing = (await ctx.store.listApplications(identity.tenantId)).find((app) => app.id === id);
    if (!existing) {
      res.status(404).json({ error: 'app_not_found', message: `应用 ${id} 不存在` });
      return;
    }
    const references = await ctx.store.countApplicationReferences(identity.tenantId, id);
    const total = references.skills + references.triggers + references.workflowRuns + references.sessions;
    if (total > 0) {
      await audit(identity, 'app.delete_blocked', { appId: id, references });
      res.status(409).json({
        error: 'app_in_use',
        message: `应用 ${id} 仍被引用（技能 ${references.skills} / 触发器 ${references.triggers} / 工作流运行 ${references.workflowRuns} / 会话 ${references.sessions}），不能删除；请改为停用（归档）`,
        references,
      });
      return;
    }
    const deleted = await ctx.store.deleteApplication(identity.tenantId, id);
    await audit(identity, 'app.deleted', {
      appId: id,
      name: existing.name,
      snapshot: {
        name: existing.name, enabled: existing.enabled, qpsLimit: existing.qpsLimit,
        perRequestTokenLimit: existing.perRequestTokenLimit, monthlyBudgetUsd: existing.monthlyBudgetUsd,
      },
    });
    res.json({ data: { id, deleted } });
  }));

  return router;
}
