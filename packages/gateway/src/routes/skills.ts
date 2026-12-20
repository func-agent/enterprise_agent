/**
 * **技能（Skills）** 的 HTTP 接口。
 *
 * ## 与官方 AgentScope 的对应
 *
 * 官方（`@agentscope-ai/agentscope` 0.0.15）：`Toolkit.getSkillsPrompt()` 生成
 * `<skills-system>` 目录段，内置 `Skill` 工具读取 SKILL.md 全文。
 * 本平台把技能存在**库里**（控制台在线编辑），因此：
 *  · 目录段由 agent-core 用 `renderSkillsSystemPrompt()` 生成（与官方同构）；
 *  · 正文通过 `GET /v1/skills/:id/content` 取（代替官方的 `Skill` 工具）。
 *
 * ## 权限口径（产品决定）
 *
 *  · **写操作（创建 / 编辑 / 发布 / 下线 / 删除）仅平台管理员**；
 *  · 管理面列表（`GET /v1/skills`）也仅平台管理员；
 *  · 运行面（`GET /v1/skills/catalog`、`GET /v1/skills/:id/content`）**登录即可**，
 *    但只看得到**已发布**且**可见**（平台级 + 本租户）的技能；
 *  · 管理操作同样接入策略引擎（service=admin），与其它管理接口一致。
 */
import { Router, type Request, type Response } from 'express';
import {
  asyncHandler,
  createLogger,
  identityIsRestricted,
  identityMissingAttributes,
  identityRestrictionMessage,
  randomId,
  renderSkillDocument,
  renderSkillsSystemPrompt,
  resolveSkillListLimit,
  uuid,
  type Identity,
  type SkillCatalogEntry,
  type SkillRecord,
  type SkillScope,
  type SkillStatus,
  type SkillTriggerMode,
  type SkillTriggerRecord,
} from '@eap/platform-core';
import { requireIdentity } from '@eap/auth-middleware';
import type { AppContext } from '../context.js';

const log = createLogger('gateway:route:skills');

/** 技能名/描述的长度上限（描述会进模型提示，必须有界）。 */
const NAME_MAX = 64;
const DESCRIPTION_MAX = 200;
const BODY_MAX = 32 * 1024;

export function skillRoutes(ctx: AppContext): Router {
  const router = Router();

  const audit = async (
    req: Request,
    action: string,
    detail: Record<string, unknown>,
    status: 'ok' | 'error' | 'blocked' = 'ok',
  ): Promise<void> => {
    const identity = requireIdentity(req);
    await ctx.audit.record({
      kind: 'admin',
      identity,
      traceId: `skill-${uuid()}`,
      status,
      reason: action,
      detail,
    });
  };

  const adminOperation = (req: Request): string => {
    const path = (req.originalUrl ?? req.url).split('?')[0] ?? '';
    return `${req.method} ${path}`;
  };

  /** 管理操作：平台管理员 + 身份属性已确认 + 策略放行。 */
  const assertPlatformAdmin = (req: Request, res: Response): boolean => {
    const identity = requireIdentity(req);
    if (identityIsRestricted(identity)) {
      void audit(req, 'skill.identity_attributes_unconfirmed', {
        operation: adminOperation(req),
        missingAttributes: identityMissingAttributes(identity),
      }, 'blocked').catch((err) => log.error('技能管理审计写入失败', { error: String(err) }));
      res.status(403).json({
        error: 'identity_attributes_unconfirmed',
        message: identityRestrictionMessage(identity),
        missingAttributes: identityMissingAttributes(identity),
      });
      return false;
    }
    if (identity.role !== 'platform-admin') {
      res.status(403).json({ error: 'forbidden', message: '技能管理仅允许平台管理员操作' });
      return false;
    }
    const operation = adminOperation(req);
    const decision = ctx.policy.evaluate({ identity, service: 'admin', operation });
    if (!decision.allowed) {
      void audit(req, 'skill.policy_denied', { operation, matched: decision.matched, reason: decision.reason }, 'blocked')
        .catch((err) => log.error('技能管理审计写入失败', { error: String(err) }));
      res.status(403).json({ error: 'forbidden', message: `策略拒绝该管理操作：${decision.reason}` });
      return false;
    }
    return true;
  };

  const text = (value: unknown, max: number): string => {
    const out = String(value ?? '').trim();
    if (!out) return '';
    return out.length > max ? out.slice(0, max) : out;
  };

  /** 技能对当前身份是否可见：平台级所有人可见；租户级只本租户。 */
  const visibleTo = (record: SkillRecord, identity: Identity): boolean =>
    record.scope === 'platform' || record.tenantId === identity.tenantId;

  const toTriggerView = (record: SkillTriggerRecord) => ({
    id: record.id,
    skillId: record.skillId,
    keywords: record.keywords,
    mode: record.mode,
    enabled: record.enabled,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  });

  const toCatalogEntry = (record: SkillRecord): SkillCatalogEntry => ({
    id: record.id,
    skillId: record.skillId,
    name: record.name,
    description: record.description,
    version: record.version,
    scope: record.scope,
    allowedTools: record.allowedTools,
  });

  // ── 运行面：目录（给模型看）─────────────────────────────────────
  // ⚠ 注册在 '/:id' 之前，否则会被当成 id 命中。
  router.get('/v1/skills/catalog', asyncHandler(async (req: Request, res: Response) => {
    try {
      const identity = requireIdentity(req);
      const records = await ctx.store.listSkills({
        visibility: 'tenant',
        tenantId: identity.tenantId,
        status: 'published',
        limit: resolveSkillListLimit(Number(req.query.limit ?? 100) || undefined),
      });
      res.json({
        data: records.map(toCatalogEntry),
        // 目录段（与官方 Toolkit.getSkillsPrompt() 同构）—— agent-core 直接用这段拼系统提示
        prompt: renderSkillsSystemPrompt(records.map(toCatalogEntry)),
      });
    } catch (err) {
      log.error('技能目录读取失败', { error: String(err) });
      res.status(500).json({ error: 'skill_catalog_failed', message: '技能目录读取失败' });
    }
  }));

  // ── 运行面：正文（只有已发布且可见的能取）───────────────────────
  router.get('/v1/skills/:id/content', asyncHandler(async (req: Request, res: Response) => {
    try {
      const identity = requireIdentity(req);
      const record = await ctx.store.getSkill(String(req.params.id ?? ''));
      if (!record || record.status !== 'published' || !visibleTo(record, identity)) {
        res.status(404).json({ error: 'skill_not_found', message: '技能不存在或未发布' });
        return;
      }
      await audit(req, 'skill.read', {
        skillId: record.skillId,
        version: record.version,
        scope: record.scope,
      });
      res.json({
        data: {
          ...toCatalogEntry(record),
          bodyMd: record.bodyMd,
          // SKILL.md 原文（frontmatter + 正文）—— 与官方格式一致，可直接导出成目录
          document: renderSkillDocument({
            name: record.name,
            description: record.description,
            bodyMd: record.bodyMd,
            allowedTools: record.allowedTools,
          }),
        },
      });
    } catch (err) {
      log.error('技能正文读取失败', { error: String(err) });
      res.status(500).json({ error: 'skill_content_failed', message: '技能正文读取失败' });
    }
  }));

  // ── 运行面：触发规则（登录即可读）────────────────────────────
  //   agent-core 拿它做关键词匹配：命中的规则按 mode 决定
  //   「直接带正文」还是「只推荐给模型」。
  router.get('/v1/skills/triggers', asyncHandler(async (req: Request, res: Response) => {
    try {
      const identity = requireIdentity(req);
      const records = await ctx.store.listSkillTriggers({
        tenantId: identity.tenantId,
        enabled: true,
        limit: resolveSkillListLimit(Number(req.query.limit ?? 100) || undefined),
      });
      res.json({ data: records.map(toTriggerView) });
    } catch (err) {
      log.error('技能触发规则读取失败', { error: String(err) });
      res.status(500).json({ error: 'skill_trigger_list_failed', message: '技能触发规则读取失败' });
    }
  }));

  // ── 管理面：仅平台管理员 ────────────────────────────────────────
  router.get('/v1/skills', asyncHandler(async (req: Request, res: Response) => {
    try {
      const identity = requireIdentity(req);
      const isPlatformAdmin = identity.role === 'platform-admin';
      const scope = typeof req.query.scope === 'string' ? (req.query.scope as SkillScope) : undefined;
      const q = typeof req.query.q === 'string' ? req.query.q : undefined;
      const skillId = typeof req.query.skill_id === 'string' ? req.query.skill_id : undefined;
      // —— **读**与**写**分开的口径（技能人人可读、管理员才能改）：
      //    平台管理员：全部技能（含草稿），可按状态过滤；
      //    普通用户：只看得到**已发布**且**可见**（平台级 + 本租户）的技能。
      const status = isPlatformAdmin
        ? (typeof req.query.status === 'string' ? (req.query.status as SkillStatus) : undefined)
        : 'published';
      const filter = {
        visibility: isPlatformAdmin ? ('all' as const) : ('tenant' as const),
        tenantId: identity.tenantId,
        scope,
        status,
        q,
        skillId,
      };
      // 分页口径与知识库 / 资料空间一致（page + pageSize + total）
      const page = Math.max(1, Math.trunc(Number(req.query.page ?? 1) || 1));
      const pageSize = resolveSkillListLimit(Number(req.query.pageSize ?? 20) || undefined);
      const total = await ctx.store.countSkills(filter);
      const records = await ctx.store.listSkills({
        ...filter,
        limit: pageSize,
        offset: (page - 1) * pageSize,
      });
      res.json({
        data: records.map(toCatalogEntry),
        pagination: {
          page,
          pageSize,
          total,
          totalPages: Math.max(1, Math.ceil(total / pageSize)),
        },
      });
    } catch (err) {
      log.error('技能列表读取失败', { error: String(err) });
      res.status(500).json({ error: 'skill_list_failed', message: '技能列表读取失败' });
    }
  }));

  router.get('/v1/skills/:id', asyncHandler(async (req: Request, res: Response) => {
    // —— **读**与**写**分开：普通用户可以打开**已发布且可见**的技能详情（只读）；
    //    草稿、未发布、以及不可见的技能对普通用户一律 404（不泄露存在性）。
    const identity = requireIdentity(req);
    const record = await ctx.store.getSkill(String(req.params.id ?? ''));
    const isPlatformAdmin = identity.role === 'platform-admin';
    if (!record || (!isPlatformAdmin && (record.status !== 'published' || !visibleTo(record, identity)))) {
      res.status(404).json({ error: 'skill_not_found', message: '技能不存在或未发布' });
      return;
    }
    const versions = isPlatformAdmin ? await ctx.store.listSkillVersions(record.skillId) : [];
    res.json({
      data: {
        ...toCatalogEntry(record),
        bodyMd: record.bodyMd,
        createdBy: record.createdBy,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        publishedAt: record.publishedAt ?? null,
        publishedBy: record.publishedBy ?? null,
        versions: versions.map((item) => ({
          id: item.id,
          version: item.version,
          status: item.status,
          updatedAt: item.updatedAt,
          publishedAt: item.publishedAt ?? null,
          publishedBy: item.publishedBy ?? null,
        })),
      },
    });
  }));

  router.post('/v1/skills', asyncHandler(async (req: Request, res: Response) => {
    if (!assertPlatformAdmin(req, res)) return;
    const identity = requireIdentity(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = text(body.name, NAME_MAX);
    const description = text(body.description, DESCRIPTION_MAX);
    const bodyMd = String(body.bodyMd ?? '');
    if (!name || !description) {
      res.status(400).json({ error: 'invalid_skill', message: '技能名称与描述不能为空' });
      return;
    }
    if (bodyMd.length > BODY_MAX) {
      res.status(400).json({ error: 'invalid_skill', message: `技能正文超过 ${BODY_MAX} 字节上限` });
      return;
    }
    const scope: SkillScope = body.scope === 'tenant' ? 'tenant' : 'platform';
    const allowedTools = Array.isArray(body.allowedTools)
      ? body.allowedTools.map((item) => String(item)).filter(Boolean)
      : [];
    // 工具白名单**只允许引用真实存在的工具**（防止拼错导致技能「看起来绑了工具其实没绑」）
    if (allowedTools.length) {
      const catalog = await ctx.mcp.allTools();
      const known = new Set(catalog.flatMap((tool) => [tool.name, tool.serverId]));
      const unknown = allowedTools.filter((item) => !known.has(item));
      if (unknown.length) {
        res.status(400).json({ error: 'invalid_skill', message: `未知工具：${unknown.join('、')}` });
        return;
      }
    }
    const now = new Date().toISOString();
    const record: SkillRecord = {
      id: randomId(),
      skillId: randomId(),
      tenantId: scope === 'platform' ? '__platform__' : identity.tenantId,
      scope,
      name,
      description,
      version: 1,
      status: 'draft',
      bodyMd,
      allowedTools,
      sensitivity: (body.sensitivity === 'public' || body.sensitivity === 'confidential'
        ? body.sensitivity
        : 'internal') as SkillRecord['sensitivity'],
      createdBy: identity.userId,
      createdAt: now,
      updatedAt: now,
    };
    await ctx.store.createSkill(record);
    await audit(req, 'skill.created', {
      skillId: record.skillId,
      version: record.version,
      scope: record.scope,
      allowedTools: record.allowedTools,
    });
    res.status(201).json({ data: toCatalogEntry(record) });
  }));

  router.put('/v1/skills/:id', asyncHandler(async (req: Request, res: Response) => {
    if (!assertPlatformAdmin(req, res)) return;
    const identity = requireIdentity(req);
    const current = await ctx.store.getSkill(String(req.params.id ?? ''));
    if (!current) {
      res.status(404).json({ error: 'skill_not_found', message: '技能不存在' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = text(body.name ?? current.name, NAME_MAX);
    const description = text(body.description ?? current.description, DESCRIPTION_MAX);
    const bodyMd = body.bodyMd === undefined ? current.bodyMd : String(body.bodyMd);
    if (!name || !description || bodyMd.length > BODY_MAX) {
      res.status(400).json({ error: 'invalid_skill', message: '技能名称/描述不能为空，正文不得超限' });
      return;
    }
    const allowedTools = Array.isArray(body.allowedTools)
      ? body.allowedTools.map((item) => String(item)).filter(Boolean)
      : current.allowedTools;
    const now = new Date().toISOString();
    // 已发布的版本**不可变**：编辑已发布技能 ⇒ 新建一个草稿版本（version+1）。
    // 这样「线上跑的是哪一版」始终有唯一答案，也能回滚。
    const draft: SkillRecord = current.status === 'published'
      ? {
        ...current,
        id: randomId(),
        version: current.version + 1,
        status: 'draft',
        name,
        description,
        bodyMd,
        allowedTools,
        createdBy: identity.userId,
        createdAt: now,
        updatedAt: now,
        publishedAt: undefined,
        publishedBy: undefined,
      }
      : { ...current, name, description, bodyMd, allowedTools, updatedAt: now };
    await ctx.store.createSkill(draft);
    await audit(req, 'skill.updated', {
      skillId: draft.skillId,
      version: draft.version,
      status: draft.status,
      fromVersion: current.version,
    });
    res.json({ data: toCatalogEntry(draft) });
  }));

  router.post('/v1/skills/:id/publish', asyncHandler(async (req: Request, res: Response) => {
    if (!assertPlatformAdmin(req, res)) return;
    const identity = requireIdentity(req);
    const published = await ctx.store.publishSkill(
      String(req.params.id ?? ''),
      identity.userId,
      new Date().toISOString(),
    );
    if (!published) {
      res.status(404).json({ error: 'skill_not_found', message: '技能不存在' });
      return;
    }
    await audit(req, 'skill.published', {
      skillId: published.skillId,
      version: published.version,
      scope: published.scope,
    });
    res.json({ data: toCatalogEntry(published) });
  }));

  router.post('/v1/skills/:id/archive', asyncHandler(async (req: Request, res: Response) => {
    if (!assertPlatformAdmin(req, res)) return;
    const archived = await ctx.store.archiveSkill(String(req.params.id ?? ''), new Date().toISOString());
    if (!archived) {
      res.status(404).json({ error: 'skill_not_found', message: '技能不存在或已归档' });
      return;
    }
    await audit(req, 'skill.archived', { id: String(req.params.id ?? '') });
    res.json({ data: { id: String(req.params.id ?? ''), status: 'archived' } });
  }));

  router.delete('/v1/skills/:id', asyncHandler(async (req: Request, res: Response) => {
    if (!assertPlatformAdmin(req, res)) return;
    const removed = await ctx.store.deleteSkill(String(req.params.id ?? ''));
    if (!removed) {
      res.status(404).json({ error: 'skill_not_found', message: '技能不存在' });
      return;
    }
    await audit(req, 'skill.deleted', { id: String(req.params.id ?? '') });
    res.status(204).end();
  }));

  // ── 管理面：触发规则 CRUD（仅平台管理员）──────────────────────
  const assertTriggerAdmin = (req: Request, res: Response): boolean => {
    const identity = requireIdentity(req);
    if (identity.role !== 'platform-admin') {
      res.status(403).json({ error: 'forbidden', message: '只有平台管理员可以管理技能触发规则' });
      return false;
    }
    return true;
  };

  const triggerInput = (body: unknown): { skillId: string; keywords: string[]; mode: SkillTriggerMode; enabled: boolean } => {
    const raw = (body ?? {}) as Record<string, unknown>;
    const skillId = String(raw.skillId ?? '').trim();
    if (!skillId) throw new Error('必须指定 skillId');
    const keywords = Array.isArray(raw.keywords)
      ? raw.keywords.map((item) => String(item ?? '').trim()).filter((item) => item.length > 0)
      : [];
    if (keywords.length === 0) throw new Error('至少给一个关键词');
    const mode = raw.mode === 'body' ? 'body' : 'recommend';
    return { skillId, keywords, mode, enabled: raw.enabled === undefined ? true : Boolean(raw.enabled) };
  };

  router.get('/v1/admin/skill-triggers', asyncHandler(async (req: Request, res: Response) => {
    if (!assertTriggerAdmin(req, res)) return;
    try {
      const records = await ctx.store.listSkillTriggers({
        tenantId: typeof req.query.tenant_id === 'string' ? req.query.tenant_id : undefined,
        skillId: typeof req.query.skill_id === 'string' ? req.query.skill_id : undefined,
        limit: resolveSkillListLimit(Number(req.query.limit ?? 100) || undefined),
      });
      res.json({ data: records.map(toTriggerView) });
    } catch (err) {
      log.error('技能触发规则列表失败', { error: String(err) });
      res.status(500).json({ error: 'skill_trigger_list_failed', message: '技能触发规则列表失败' });
    }
  }));

  router.post('/v1/admin/skill-triggers', asyncHandler(async (req: Request, res: Response) => {
    if (!assertTriggerAdmin(req, res)) return;
    try {
      const identity = requireIdentity(req);
      const input = triggerInput(req.body);
      const now = new Date().toISOString();
      const record: SkillTriggerRecord = {
        id: randomId(),
        tenantId: identity.tenantId,
        skillId: input.skillId,
        keywords: input.keywords,
        mode: input.mode,
        enabled: input.enabled,
        createdBy: identity.userId,
        createdAt: now,
        updatedAt: now,
      };
      await ctx.store.upsertSkillTrigger(record);
      await audit(req, 'skill.trigger.create', { skillId: record.skillId, mode: record.mode });
      res.status(201).json({ data: toTriggerView(record) });
    } catch (err) {
      const message = String((err as Error)?.message ?? err);
      if (message.includes('skillId') || message.includes('关键词')) {
        res.status(400).json({ error: 'invalid_skill_trigger', message });
        return;
      }
      log.error('技能触发规则创建失败', { error: message });
      res.status(500).json({ error: 'skill_trigger_create_failed', message: '技能触发规则创建失败' });
    }
  }));

  router.put('/v1/admin/skill-triggers/:id', asyncHandler(async (req: Request, res: Response) => {
    if (!assertTriggerAdmin(req, res)) return;
    try {
      const identity = requireIdentity(req);
      const id = String(req.params.id ?? '');
      const input = triggerInput(req.body);
      const now = new Date().toISOString();
      const record: SkillTriggerRecord = {
        id,
        tenantId: identity.tenantId,
        skillId: input.skillId,
        keywords: input.keywords,
        mode: input.mode,
        enabled: input.enabled,
        createdBy: identity.userId,
        createdAt: now,
        updatedAt: now,
      };
      await ctx.store.upsertSkillTrigger(record);
      await audit(req, 'skill.trigger.update', { skillId: record.skillId, mode: record.mode });
      res.json({ data: toTriggerView(record) });
    } catch (err) {
      const message = String((err as Error)?.message ?? err);
      if (message.includes('skillId') || message.includes('关键词')) {
        res.status(400).json({ error: 'invalid_skill_trigger', message });
        return;
      }
      log.error('技能触发规则更新失败', { error: message });
      res.status(500).json({ error: 'skill_trigger_update_failed', message: '技能触发规则更新失败' });
    }
  }));

  router.delete('/v1/admin/skill-triggers/:id', asyncHandler(async (req: Request, res: Response) => {
    if (!assertTriggerAdmin(req, res)) return;
    try {
      const id = String(req.params.id ?? '');
      const ok = await ctx.store.deleteSkillTrigger(id);
      await audit(req, 'skill.trigger.delete', { triggerId: id });
      res.json({ data: { id, deleted: ok } });
    } catch (err) {
      log.error('技能触发规则删除失败', { error: String(err) });
      res.status(500).json({ error: 'skill_trigger_delete_failed', message: '技能触发规则删除失败' });
    }
  }));

  return router;
}
