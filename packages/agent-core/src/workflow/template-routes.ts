/**
 * 工作流模板接口 —— 平台 / 租户模板的浏览、发布与安装。
 *
 * 契约见设计文档 10.3 与第 12 章：
 * - 模板只含结构与资源槽位，**不含租户物理资源**（12.1）；
 * - 安装即复制：装到调用者租户内的一份**新草稿**，绑定本地资源后才算可用（12.2）；
 * - 升级只生成新草稿，已发布版本与正在运行的流程一律不动（12.3）；
 * - V1 只开放平台模板 + 租户模板，不开放第三方市场（12.4）。
 */
import { Router, type Request, type Response } from 'express';
import { requireIdentity } from '@eap/auth-middleware';
import {
  asyncHandler,
  formatWorkflowCursor,
  type Identity,
  type MetadataStore,
  type WorkflowRecord,
  type WorkflowTemplateRecord,
  type WorkflowTemplateScope,
  type WorkflowTemplateVersionRecord,
  type WorkflowVersionRecord,
  uuid,
} from '@eap/platform-core';
import { validateDefinition, type WorkflowDefinition } from '@eap/workflow-core';
import { workflowChecksum } from './definition.js';
import {
  WorkflowHttpError,
  assertStructuralValidation,
  workflowMutationGuard,
  listOptions,
  positiveInteger,
  recordWorkflowAudit,
  requireObject,
} from './http.js';
import { WorkflowService, workflowActor } from './service.js';
import {
  bindTemplateDefinition,
  extractTemplateDefinition,
  parseTemplateSlots,
  type WorkflowTemplateBinding,
} from './templates.js';

interface WorkflowTemplateRouteOptions {
  store: MetadataStore;
  service: WorkflowService;
}

function text(value: unknown, field: string, maxLength: number, required = false): string | undefined {
  if (value === undefined && !required) return undefined;
  if (typeof value !== 'string' || (required && !value.trim()) || value.length > maxLength) {
    throw new WorkflowHttpError(400, 'invalid_request', `${field} 必须是${required ? '非空' : ''}字符串，且不超过 ${maxLength} 字`);
  }
  return value;
}

/** 平台模板只有平台管理员能管；租户模板本租户管理员能管。 */
function canManagePlatformTemplates(identity: Identity): boolean {
  return identity.role === 'platform-admin';
}

function canManageTenantTemplates(identity: Identity): boolean {
  return identity.role === 'admin' || identity.role === 'platform-admin';
}

/**
 * 读模板 —— 目录查询只返回平台模板与调用者本租户模板。
 *
 * 跨租户的租户模板读不到（存储层按 tenant_id 过滤），这里统一按 404 处理：
 * 「存在但你不该知道」和「不存在」对调用者没有区别。
 */
async function getTemplate(
  store: MetadataStore,
  identity: Identity,
  id: string,
): Promise<WorkflowTemplateRecord> {
  const template = await store.getWorkflowTemplate(identity.tenantId, id);
  if (!template) throw new WorkflowHttpError(404, 'template_not_found', '模板不存在');
  return template;
}

/** 作用域写权限判定 —— 平台与租户两条写路径分开（见 9.5）。 */
function assertTemplateWritable(identity: Identity, template: WorkflowTemplateRecord): void {
  if (template.scope === 'platform') {
    if (!canManagePlatformTemplates(identity)) {
      throw new WorkflowHttpError(403, 'forbidden', '只有平台管理员可以发布平台模板');
    }
    return;
  }
  if (!canManageTenantTemplates(identity)) {
    throw new WorkflowHttpError(403, 'forbidden', '只有租户管理员可以发布租户模板');
  }
}

/** 模板对外的目录形态 —— 不暴露内部版本细节。 */
function templateSummary(template: WorkflowTemplateRecord): Record<string, unknown> {
  return {
    id: template.id,
    scope: template.scope,
    tenantId: template.tenantId,
    name: template.name,
    description: template.description,
    status: template.status,
    currentDraftVersion: template.currentDraftVersion,
    latestPublishedVersion: template.latestPublishedVersion,
    createdBy: template.createdBy,
    createdAt: template.createdAt,
    updatedAt: template.updatedAt,
  };
}

/** 模板版本的对外形态 —— 带上资源槽位，安装界面要靠它渲染绑定表单。 */
function templateVersionSummary(version: WorkflowTemplateVersionRecord): Record<string, unknown> {
  return {
    templateId: version.templateId,
    version: version.version,
    checksum: version.checksum,
    status: version.status,
    createdBy: version.createdBy,
    createdAt: version.createdAt,
    publishedBy: version.publishedBy,
    publishedAt: version.publishedAt,
    resourceSlots: parseTemplateSlots(version.resourceSlots),
  };
}

/** 解析绑定列表 —— 每项是 `{ slot, value }`。 */
function parseBindings(value: unknown): WorkflowTemplateBinding[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new WorkflowHttpError(400, 'invalid_request', 'bindings 必须是数组');
  }
  return value.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new WorkflowHttpError(400, 'invalid_request', 'bindings 的每一项必须是对象');
    }
    const record = item as Record<string, unknown>;
    const slot = text(record.slot, 'bindings[].slot', 200, true)!;
    const bound = text(record.value, 'bindings[].value', 500, true)!;
    return { slot, value: bound };
  });
}

/**
 * 取该工作流已有的最大版本号。
 *
 * 新草稿的版本号必须**严格大于**已有的最大版本号（见 9.2 的版本号单调递增），
 * 否则写入会被存储层直接拒掉。指针字段（`currentDraftVersion` / `latestPublishedVersion`）
 * 在正常路径上就等于最大版本号，但升级装模板这类操作不该把「指针恰好落后」当成安装失败的理由，
 * 所以这里直接按版本列表取最大值。
 */
async function allWorkflowTemplateVersions(
  store: MetadataStore,
  tenantId: string,
  templateId: string,
): Promise<WorkflowTemplateVersionRecord[]> {
  const output: WorkflowTemplateVersionRecord[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.listWorkflowTemplateVersions(tenantId, templateId, { limit: 200, cursor });
    output.push(...page);
    cursor = page.length === 200 ? String(page[page.length - 1].version) : undefined;
  } while (cursor !== undefined);
  return output;
}

async function templateDetailVersions(
  store: MetadataStore,
  template: WorkflowTemplateRecord,
  tenantId: string,
): Promise<WorkflowTemplateVersionRecord[]> {
  const versions = await store.listWorkflowTemplateVersions(tenantId, template.id, { limit: 50 });
  const present = new Set(versions.map((item) => item.version));
  for (const version of new Set([template.currentDraftVersion, template.latestPublishedVersion])) {
    if (version === undefined || present.has(version)) continue;
    const record = await store.getWorkflowTemplateVersion(tenantId, template.id, version);
    if (record) versions.push(record);
  }
  return versions.sort((a, b) => a.version - b.version);
}

async function maxWorkflowVersion(
  store: MetadataStore,
  tenantId: string,
  workflowId: string,
): Promise<number> {
  let cursor: string | undefined;
  let max = 0;
  do {
    const page = await store.listWorkflowVersions(tenantId, workflowId, { limit: 200, cursor });
    for (const item of page) max = Math.max(max, item.version);
    // 版本游标是纯数字版本号（见 parseWorkflowVersionCursor）。
    cursor = page.length === 200 ? String(page[page.length - 1].version) : undefined;
  } while (cursor !== undefined);
  return max;
}

/**
 * 解析模板来源 —— 一个**已发布**的工作流版本。
 *
 * 两条规则对「创建模板」和「为模板新建版本」是同一条，所以抽出来共用：
 * - 来源必须是已发布版本：模板是给别人用的，未审草稿不该外流；
 * - 源工作流若是「仅自己」且创建者不是所有者，一律拒绝 ——
 *   把别人的私有流程变成全租户可见的模板是一次可见范围扩张。
 */
async function resolveTemplateSource(
  store: MetadataStore,
  identity: Identity,
  body: Record<string, unknown>,
): Promise<{ workflow: WorkflowRecord; version: number; source: WorkflowVersionRecord }> {
  const workflowId = text(body.workflowId, 'workflowId', 200, true)!;
  const workflow = await store.getWorkflow(identity.tenantId, workflowId, workflowActor(identity));
  if (!workflow) throw new WorkflowHttpError(404, 'workflow_not_found', '工作流不存在');
  if (workflow.visibility === 'private' && workflow.ownerId !== identity.userId) {
    throw new WorkflowHttpError(403, 'template_source_forbidden', '「仅自己」的工作流不能作为模板来源');
  }
  const requestedVersion = body.version ?? workflow.latestPublishedVersion;
  if (requestedVersion === undefined) {
    throw new WorkflowHttpError(409, 'template_source_not_published', '工作流还没有已发布版本，不能作为模板来源');
  }
  const version = positiveInteger(requestedVersion, 'version');
  const source = await store.getWorkflowVersion(identity.tenantId, workflow.id, version, workflowActor(identity));
  if (!source) throw new WorkflowHttpError(404, 'workflow_version_not_found', '工作流版本不存在');
  if (source.status !== 'published') {
    throw new WorkflowHttpError(409, 'template_source_not_published', '只有已发布的工作流版本才能作为模板来源');
  }
  return { workflow, version, source };
}

export function workflowTemplateRoutes(options: WorkflowTemplateRouteOptions): Router {
  const { store, service } = options;
  const router = Router();
  router.use(workflowMutationGuard);

  /** 模板目录 —— 平台模板 + 调用者本租户模板。 */
  router.get('/', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const page = listOptions(req.query);
    // 名称 / 描述模糊匹配（可选）。搜索词里的 `%` / `_` 由存储层转义。
    const rawQuery = req.query.q;
    const q = rawQuery === undefined ? undefined : String(rawQuery).trim();
    if (q !== undefined && q.length > 200) {
      throw new WorkflowHttpError(400, 'invalid_request', '搜索词过长');
    }
    const data = await store.listWorkflowTemplates(identity.tenantId, { ...page, q: q || undefined });
    const last = data.at(-1);
    res.json({
      data: data.map(templateSummary),
      nextCursor: data.length === page.limit && last
        ? formatWorkflowCursor(last.updatedAt, last.id)
        : undefined,
    });
  }));

  /** 模板详情 —— 含版本列表与各版本的资源槽位。 */
  router.get('/:id', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const template = await getTemplate(store, identity, String(req.params.id));
    const versions = await templateDetailVersions(store, template, identity.tenantId);
    res.json({
      data: {
        ...templateSummary(template),
        versions: versions.map(templateVersionSummary),
      },
    });
  }));

  /**
   * 从**已发布**的工作流版本创建模板。
   *
   * 来源必须是已发布版本：模板是给别人用的，未审草稿不该外流。
   * 源工作流若是「仅自己」且创建者不是所有者，一律拒绝 ——
   * 把别人的私有流程变成全租户可见的模板是一次可见范围扩张。
   */
  router.post('/', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const body = requireObject(req.body);
    const name = text(body.name, 'name', 200, true)!.trim();
    const description = text(body.description, 'description', 2000);
    const scope = (body.scope ?? 'tenant') as WorkflowTemplateScope;
    if (scope !== 'tenant' && scope !== 'platform') {
      throw new WorkflowHttpError(400, 'invalid_request', 'scope 只能是 tenant 或 platform');
    }
    if (scope === 'platform' && !canManagePlatformTemplates(identity)) {
      throw new WorkflowHttpError(403, 'forbidden', '只有平台管理员可以发布平台模板');
    }
    if (scope === 'tenant' && !canManageTenantTemplates(identity)) {
      throw new WorkflowHttpError(403, 'forbidden', '只有租户管理员可以发布租户模板');
    }
    const { workflow, version, source } = await resolveTemplateSource(store, identity, body);
    // 抽走租户物理资源：模板里只留结构与槽位（见 12.1）。
    const extracted = extractTemplateDefinition(source.definition as WorkflowDefinition);
    const now = new Date().toISOString();
    const templateId = uuid();
    const template: WorkflowTemplateRecord = {
      id: templateId,
      scope,
      tenantId: scope === 'tenant' ? identity.tenantId : undefined,
      name,
      description,
      status: 'draft',
      currentDraftVersion: 1,
      createdBy: identity.userId,
      createdAt: now,
      updatedAt: now,
    };
    const inserted = scope === 'platform'
      ? await store.upsertPlatformWorkflowTemplate(template)
      : await store.upsertTenantWorkflowTemplate(identity.tenantId, template);
    if (!inserted) {
      throw new WorkflowHttpError(409, 'template_write_rejected', '模板写入被拒绝：作用域或归属不合法');
    }
    const versionRecord: WorkflowTemplateVersionRecord = {
      templateId,
      version: 1,
      definition: extracted.definition,
      resourceSlots: extracted.slots,
      checksum: workflowChecksum(extracted.definition),
      status: 'draft',
      createdBy: identity.userId,
      createdAt: now,
    };
    const discardIncomplete = async (): Promise<void> => {
      const deleted = { ...template, deletedAt: now, updatedAt: now };
      if (scope === 'platform') await store.upsertPlatformWorkflowTemplate(deleted);
      else await store.upsertTenantWorkflowTemplate(identity.tenantId, deleted);
    };
    let versionInserted = false;
    try {
      versionInserted = scope === 'platform'
        ? await store.upsertPlatformWorkflowTemplateVersion(versionRecord)
        : await store.upsertTenantWorkflowTemplateVersion(identity.tenantId, versionRecord);
    } catch (error) {
      await discardIncomplete();
      throw error;
    }
    if (!versionInserted) {
      await discardIncomplete();
      throw new WorkflowHttpError(409, 'template_version_conflict', '模板版本写入失败');
    }
    await recordWorkflowAudit(store, identity, 'workflow.template.create', {
      templateId, scope, version: 1, sourceWorkflowId: workflow.id, sourceVersion: version,
      actorId: identity.userId,
    });
    res.status(201).json({
      data: { ...templateSummary(template), versions: [templateVersionSummary(versionRecord)] },
    });
  }));

  /**
   * 为模板准备一个**新的草稿版本** —— 模板版本迭代的写入口。
   *
   * 模板版本一经发布不可变，所以「改模板」不是改已发布版本，
   * 而是生成一份新的草稿版本；发布之后它才成为新的可安装版本（见 12.3）。
   * 来源仍然只接受**已发布**的工作流版本 —— 与创建模板同一条规则。
   *
   * 已有草稿版本就覆盖它（不重置创建时间），否则在已发布版本之后新建一个。
   */
  router.put('/:id/draft', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const template = await getTemplate(store, identity, String(req.params.id));
    assertTemplateWritable(identity, template);
    const body = requireObject(req.body);
    const { source } = await resolveTemplateSource(store, identity, body);
    const extracted = extractTemplateDefinition(source.definition as WorkflowDefinition);
    const now = new Date().toISOString();
    const versions = await allWorkflowTemplateVersions(store, identity.tenantId, template.id);
    const drafts = versions.filter((item) => item.status === 'draft');
    const existingDraft = drafts[drafts.length - 1];
    const targetVersion = existingDraft?.version
      ?? Math.max(
        template.latestPublishedVersion ?? 0,
        template.currentDraftVersion ?? 0,
        ...versions.map((item) => item.version),
      ) + 1;
    const versionRecord: WorkflowTemplateVersionRecord = {
      templateId: template.id,
      version: targetVersion,
      definition: extracted.definition,
      resourceSlots: extracted.slots,
      checksum: workflowChecksum(extracted.definition),
      status: 'draft',
      createdBy: identity.userId,
      createdAt: existingDraft?.createdAt ?? now,
    };
    const ok = template.scope === 'platform'
      ? await store.upsertPlatformWorkflowTemplateVersion(versionRecord)
      : await store.upsertTenantWorkflowTemplateVersion(identity.tenantId, versionRecord);
    if (!ok) throw new WorkflowHttpError(409, 'template_version_conflict', '模板草稿版本写入失败');
    const updated: WorkflowTemplateRecord = {
      ...template,
      currentDraftVersion: targetVersion,
      updatedAt: now,
    };
    const updatedOk = template.scope === 'platform'
      ? await store.upsertPlatformWorkflowTemplate(updated)
      : await store.upsertTenantWorkflowTemplate(identity.tenantId, updated);
    if (!updatedOk) throw new WorkflowHttpError(409, 'template_write_rejected', '模板草稿指针更新失败');
    await recordWorkflowAudit(store, identity, 'workflow.template.update_draft', {
      templateId: template.id, scope: template.scope, version: targetVersion, actorId: identity.userId,
    });
    res.json({
      data: { ...templateSummary(updated), versions: [templateVersionSummary(versionRecord)] },
    });
  }));

  /**
   * 发布模板版本 —— 发布后不可变。
   *
   * 发布前重校验模板定义：结构（拓扑、引用、Schema）必须仍然成立。
   * 资源槽位占位符是模板的正常形态，所以这一轮放行占位符（见 12.1）。
   */
  router.post('/:id/publish', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const template = await getTemplate(store, identity, String(req.params.id));
    assertTemplateWritable(identity, template);
    const body = requireObject(req.body ?? {});
    const version = positiveInteger(body.version ?? template.currentDraftVersion ?? 1, 'version');
    const record = await store.getWorkflowTemplateVersion(identity.tenantId, template.id, version);
    if (!record) throw new WorkflowHttpError(404, 'template_version_not_found', '模板版本不存在');
    const alreadyPublished = record.status === 'published';
    if (alreadyPublished && (template.latestPublishedVersion ?? 0) >= version) {
      throw new WorkflowHttpError(409, 'template_version_published', '模板版本已发布，不能重复发布');
    }
    if (!alreadyPublished && record.status !== 'draft') {
      throw new WorkflowHttpError(409, 'invalid_version_state', `只有 draft 可以发布，当前为 ${record.status}`);
    }
    const now = new Date().toISOString();
    const published: WorkflowTemplateVersionRecord = alreadyPublished
      ? record
      : {
        ...record,
        status: 'published',
        publishedBy: identity.userId,
        publishedAt: now,
      };
    if (!alreadyPublished) {
      const definition = record.definition as WorkflowDefinition;
      assertStructuralValidation(validateDefinition(definition, { allowTemplateSlots: true }));
      const ok = template.scope === 'platform'
        ? await store.upsertPlatformWorkflowTemplateVersion(published)
        : await store.upsertTenantWorkflowTemplateVersion(identity.tenantId, published);
      if (!ok) {
        throw new WorkflowHttpError(409, 'template_publish_rejected', '模板版本发布未生效');
      }
    }
    // 版本已发布但目录指针落后，说明上次请求死在两次写入之间；允许重试把指针补齐。
    const updated: WorkflowTemplateRecord = {
      ...template,
      status: 'published',
      latestPublishedVersion: version,
      updatedAt: now,
    };
    const updatedOk = template.scope === 'platform'
      ? await store.upsertPlatformWorkflowTemplate(updated)
      : await store.upsertTenantWorkflowTemplate(identity.tenantId, updated);
    if (!updatedOk) {
      throw new WorkflowHttpError(409, 'template_publish_rejected', '模板状态更新未生效');
    }
    await recordWorkflowAudit(store, identity, 'workflow.template.publish', {
      templateId: template.id, scope: template.scope, version, actorId: identity.userId,
    });
    res.json({ data: templateVersionSummary(published) });
  }));

  /**
   * 下架模板 —— **软删除**目录条目。
   *
   * 已发布版本与来源校验和一律保留（见 10.3）：已安装的副本与历史审计不受影响，
   * 别人已经装走的流程不会因为模板下架就失效。
   */
  router.delete('/:id', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const template = await getTemplate(store, identity, String(req.params.id));
    assertTemplateWritable(identity, template);
    const now = new Date().toISOString();
    const deleted: WorkflowTemplateRecord = { ...template, deletedAt: now, updatedAt: now };
    const ok = template.scope === 'platform'
      ? await store.upsertPlatformWorkflowTemplate(deleted)
      : await store.upsertTenantWorkflowTemplate(identity.tenantId, deleted);
    if (!ok) {
      throw new WorkflowHttpError(409, 'template_delete_rejected', '模板下架未生效');
    }
    await recordWorkflowAudit(store, identity, 'workflow.template.delete', {
      templateId: template.id, scope: template.scope, actorId: identity.userId,
    });
    res.status(204).end();
  }));

  /**
   * 安装模板 —— 复制为调用者租户内的一份**草稿**（见 12.2）。
   *
   * 两种落点：
   * - 不带 workflowId：新建一个工作流草稿；
   * - 带 workflowId：在该工作流下**生成一份新草稿**（升级语义，见 12.3），
   *   已发布版本与正在运行的流程一律不动。
   *
   * 绑定必须给全：缺槽位直接报错并列出未绑定的槽位名，
   * 而不是给出一份跑不起来的定义。
   */
  router.post('/:id/install', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const template = await getTemplate(store, identity, String(req.params.id));
    const body = requireObject(req.body ?? {});
    const version = positiveInteger(body.version ?? template.latestPublishedVersion ?? 1, 'version');
    const record = await store.getWorkflowTemplateVersion(identity.tenantId, template.id, version);
    if (!record) throw new WorkflowHttpError(404, 'template_version_not_found', '模板版本不存在');
    // 只有已发布的模板版本可安装：草稿版本还在改，装了也说不清是哪一版。
    if (record.status !== 'published') {
      throw new WorkflowHttpError(409, 'template_version_not_published', '只有已发布的模板版本可以安装');
    }
    const slots = parseTemplateSlots(record.resourceSlots);
    // 资源白名单按**安装者**身份解析：模板里的资源不能替安装者授权（见 12.2 第 3 点）。
    const resources = await service.resourceScope(identity, req.rawToken!);
    const bound = bindTemplateDefinition(
      record.definition as WorkflowDefinition,
      slots,
      parseBindings(body.bindings),
      resources,
    );
    const now = new Date().toISOString();
    const targetWorkflowId = text(body.workflowId, 'workflowId', 200);

    if (targetWorkflowId) {
      // 升级：只在目标工作流下生成**新的草稿**，不动已发布版本（见 12.3）。
      const workflow = await store.getWorkflow(identity.tenantId, targetWorkflowId, workflowActor(identity));
      if (!workflow) throw new WorkflowHttpError(404, 'workflow_not_found', '工作流不存在');
      if (workflow.ownerId !== identity.userId && !workflowActor(identity).isAdmin) {
        throw new WorkflowHttpError(403, 'workflow_edit_forbidden', '只能在自己维护的工作流上安装模板');
      }
      const current = workflow.currentDraftVersion
        ? await store.getWorkflowVersion(identity.tenantId, workflow.id, workflow.currentDraftVersion, workflowActor(identity))
        : undefined;
      if (current?.status === 'in_review') {
        throw new WorkflowHttpError(409, 'workflow_review_locked', '审核中的草稿已锁定，请先等待审核结论');
      }
      // 新版本号永远递增：旧草稿留着，升级不会抹掉用户正在写的东西。
      const targetVersion = Math.max(
        workflow.currentDraftVersion ?? 0,
        workflow.latestPublishedVersion ?? 0,
        await maxWorkflowVersion(store, identity.tenantId, workflow.id),
      ) + 1;
      const installedDefinition = { ...bound, name: workflow.name };
      const saved = await store.insertWorkflowVersion({
        workflowId: workflow.id,
        version: targetVersion,
        tenantId: identity.tenantId,
        definition: installedDefinition,
        checksum: workflowChecksum(installedDefinition),
        status: 'draft',
        createdBy: current?.createdBy ?? identity.userId,
        createdAt: now,
      }, workflowActor(identity));
      if (!saved) throw new WorkflowHttpError(409, 'workflow_version_conflict', '新草稿版本写入失败');
      const updated: WorkflowRecord = {
        ...workflow,
        currentDraftVersion: targetVersion,
        sourceTemplateId: template.id,
        sourceTemplateVersion: version,
        sourceChecksum: record.checksum,
        updatedAt: now,
      };
      if (!await store.upsertWorkflow(updated, workflowActor(identity))) {
        throw new WorkflowHttpError(409, 'workflow_update_conflict', '工作流元数据更新失败');
      }
      await recordWorkflowAudit(store, identity, 'workflow.template.install', {
        templateId: template.id, templateVersion: version, workflowId: workflow.id,
        version: targetVersion, mode: 'upgrade', actorId: identity.userId,
      });
      const stored = await store.getWorkflowVersion(identity.tenantId, workflow.id, targetVersion, workflowActor(identity));
      res.status(201).json({
        data: {
          workflow: await store.getWorkflow(identity.tenantId, workflow.id, workflowActor(identity)),
          version: stored,
          templateId: template.id,
          templateVersion: version,
          sourceChecksum: record.checksum,
          mode: 'upgrade',
        },
      });
      return;
    }

    // 全新安装：新建工作流 + v1 草稿，默认「仅自己」可见。
    const name = text(body.name, 'name', 200, true)!.trim();
    const installedDefinition = { ...bound, name };
    const workflow: WorkflowRecord = {
      id: uuid(),
      tenantId: identity.tenantId,
      ownerId: identity.userId,
      name,
      description: template.description,
      visibility: 'private',
      currentDraftVersion: 1,
      sourceTemplateId: template.id,
      sourceTemplateVersion: version,
      sourceChecksum: record.checksum,
      createdAt: now,
      updatedAt: now,
    };
    if (!await store.upsertWorkflow(workflow, workflowActor(identity))) {
      throw new WorkflowHttpError(400, 'workflow_write_rejected', '工作流写入被拒绝：部门归属或写入参数不合法');
    }
    let saved = false;
    try {
      saved = await store.insertWorkflowVersion({
        workflowId: workflow.id,
        version: 1,
        tenantId: identity.tenantId,
        definition: installedDefinition,
        checksum: workflowChecksum(installedDefinition),
        status: 'draft',
        createdBy: identity.userId,
        createdAt: now,
      }, workflowActor(identity));
    } catch (error) {
      await store.deleteWorkflow(identity.tenantId, workflow.id, now, workflowActor(identity));
      throw error;
    }
    if (!saved) {
      await store.deleteWorkflow(identity.tenantId, workflow.id, now, workflowActor(identity));
      throw new WorkflowHttpError(409, 'workflow_version_conflict', '初始草稿版本写入失败');
    }
    await recordWorkflowAudit(store, identity, 'workflow.template.install', {
      templateId: template.id, templateVersion: version, workflowId: workflow.id,
      version: 1, mode: 'install', actorId: identity.userId,
    });
    res.status(201).json({
      data: {
        workflow,
        version: await store.getWorkflowVersion(identity.tenantId, workflow.id, 1, workflowActor(identity)),
        templateId: template.id,
        templateVersion: version,
        sourceChecksum: record.checksum,
        mode: 'install',
      },
    });
  }));

  return router;
}
