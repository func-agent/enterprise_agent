import { Router, type Request, type Response } from 'express';
import { requireIdentity } from '@eap/auth-middleware';
import {
  asyncHandler,
  canManageWorkflow,
  canReviewWorkflowVersion,
  formatWorkflowCursor,
  resolveWorkflowDepartment,
  type Identity,
  type MetadataStore,
  type WorkflowRecord,
  type WorkflowVersionRecord,
  type WorkflowVisibility,
  uuid,
} from '@eap/platform-core';
import {
  validateDefinition,
  type WorkflowDefinition,
  type WorkflowResourceScope,
} from '@eap/workflow-core';
import { defaultWorkflowDefinition, definitionThroughNode, workflowChecksum } from './definition.js';
import {
  WorkflowHttpError,
  assertDefinitionSize,
  workflowMutationGuard,
  assertStructuralValidation,
  assertUsableValidation,
  idempotencyKey,
  listOptions,
  positiveInteger,
  recordWorkflowAudit,
  requireObject,
} from './http.js';
import { WorkflowService, workflowActor } from './service.js';

interface WorkflowRouteOptions {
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

function visibility(value: unknown): WorkflowVisibility {
  const result = value ?? 'private';
  if (result !== 'private' && result !== 'department' && result !== 'tenant') {
    throw new WorkflowHttpError(400, 'invalid_visibility', 'visibility 只能是 private、department 或 tenant');
  }
  return result;
}

function definition(value: unknown, name: string): WorkflowDefinition {
  const raw = requireObject(value, 'definition ');
  return { ...raw, name } as unknown as WorkflowDefinition;
}

function versionNumber(value: unknown, fallback?: number): number {
  return positiveInteger(value ?? fallback, 'version');
}

/**
 * 部门归属预检：**写库之前**判定归属是否合法。
 *
 * 与存储层 `resolveWorkflowDepartment` 同源 —— 预检与写入必须用同一套规则，
 * 否则预检通过、写入被拒，「版本已落库、元数据没落库」的半写入依旧会发生。
 */
function assertDepartmentResolvable(
  record: { deptId?: string; visibility: WorkflowVisibility },
  identity: Identity,
  options: { updating: boolean; existingDeptId: string | null },
): void {
  const resolution = resolveWorkflowDepartment(record, workflowActor(identity), options);
  if (resolution.allowed) return;
  throw new WorkflowHttpError(
    400,
    'workflow_department_invalid',
    record.visibility === 'department'
      ? '部门可见的工作流必须绑定部门：管理员需显式指定部门，多部门用户需显式选择所属部门'
      : '无权把工作流归属到该部门',
  );
}

async function getWorkflow(store: MetadataStore, identity: Identity, id: string): Promise<WorkflowRecord> {
  const workflow = await store.getWorkflow(identity.tenantId, id, workflowActor(identity));
  if (!workflow) throw new WorkflowHttpError(404, 'workflow_not_found', '工作流不存在');
  return workflow;
}

async function getVersion(
  store: MetadataStore,
  identity: Identity,
  workflowId: string,
  version: number,
): Promise<WorkflowVersionRecord> {
  const record = await store.getWorkflowVersion(identity.tenantId, workflowId, version, workflowActor(identity));
  if (!record) throw new WorkflowHttpError(404, 'workflow_version_not_found', '工作流版本不存在');
  return record;
}

async function validateWithResources(
  service: WorkflowService,
  identity: Identity,
  token: string,
  value: WorkflowDefinition,
): Promise<WorkflowResourceScope> {
  const resources = await service.resourceScope(identity, token);
  assertUsableValidation(validateDefinition(value, { resources }));
  return resources;
}

export function workflowRoutes(options: WorkflowRouteOptions): Router {
  const { store, service } = options;
  const router = Router();
  router.use(workflowMutationGuard);

  router.get('/', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const page = listOptions(req.query);
    const owner = req.query.mine === 'true' ? identity.userId : undefined;
    const data = await store.listWorkflows({
      tenantId: identity.tenantId,
      actor: workflowActor(identity),
      ownerId: owner,
      ...page,
    });
    const last = data.at(-1);
    res.json({
      data,
      nextCursor: data.length === page.limit && last ? formatWorkflowCursor(last.updatedAt, last.id) : undefined,
    });
  }));

  router.post('/', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const body = requireObject(req.body);
    const name = text(body.name, 'name', 200, true)!.trim();
    const visible = visibility(body.visibility);
    const draft = body.definition === undefined
      ? defaultWorkflowDefinition(name)
      : definition(body.definition, name);
    assertDefinitionSize(draft);
    assertStructuralValidation(validateDefinition(draft));
    const now = new Date().toISOString();
    const record: WorkflowRecord = {
      id: uuid(),
      tenantId: identity.tenantId,
      ownerId: identity.userId,
      deptId: body.deptId === undefined ? undefined : text(body.deptId, 'deptId', 128, true),
      name,
      description: text(body.description, 'description', 2000),
      visibility: visible,
      currentDraftVersion: 1,
      createdAt: now,
      updatedAt: now,
    };
    // 归属预检与写库同源：命中即给出明确原因，不让调用方去猜
    // 「部门归属不合法」到底指部门不匹配还是根本没选部门。
    assertDepartmentResolvable(
      { deptId: record.deptId, visibility: record.visibility },
      identity,
      { updating: false, existingDeptId: null },
    );
    if (!await store.upsertWorkflow(record, workflowActor(identity))) {
      throw new WorkflowHttpError(400, 'workflow_write_rejected', '工作流部门归属或写入参数不合法');
    }
    const inserted = await store.upsertWorkflowVersion({
      workflowId: record.id,
      version: 1,
      tenantId: identity.tenantId,
      definition: draft,
      checksum: workflowChecksum(draft),
      status: 'draft',
      createdBy: identity.userId,
      createdAt: now,
    }, workflowActor(identity));
    if (!inserted) throw new WorkflowHttpError(409, 'workflow_version_conflict', '无法创建初始草稿');
    await recordWorkflowAudit(store, identity, 'workflow.create', {
      workflowId: record.id, version: 1, visibility: visible, actorId: identity.userId,
    });
    res.status(201).json({ data: await getWorkflow(store, identity, record.id) });
  }));

  /**
   * 待审队列（管理员专属）。
   *
   * 必须注册在 `/:id` **之前** —— Express 按注册顺序匹配，
   * 放在后面的话 '/review-queue' 会被当成工作流 id 读，返回 404。
   *
   * 权限：审核是管理员专属动作（见 10.1）。队列还会暴露他人草稿的存在、
   * 作者与送审时间，普通成员连队列都不该看见，所以直接 403 而不是返回空列表。
   */
  router.get('/review-queue', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const actor = workflowActor(identity);
    if (!actor.isAdmin) {
      throw new WorkflowHttpError(403, 'forbidden', '只有管理员可以查看待审队列');
    }
    const page = listOptions(req.query);
    const items = await store.listWorkflowReviewQueue({
      tenantId: identity.tenantId,
      actor,
      ...page,
    });
    const data = items.map((item) => ({
      ...item,
      // 自审保护：作者与最后修改人都不能审自己的版本（存储层同样会拒）。
      canDecide: canReviewWorkflowVersion(item, identity.userId),
    }));
    const last = data.at(-1);
    res.json({
      data,
      nextCursor: data.length === page.limit && last
        ? formatWorkflowCursor(last.submittedAt, last.workflowId)
        : undefined,
    });
  }));

  router.post('/import', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const body = requireObject(req.body);
    const draft = definition(body.definition, '导入的工作流');
    if (!draft.name?.trim()) throw new WorkflowHttpError(400, 'invalid_definition', '导入定义必须包含 name');
    assertDefinitionSize(draft);
    assertStructuralValidation(validateDefinition(draft));
    const visible = visibility(body.visibility);
    const now = new Date().toISOString();
    const record: WorkflowRecord = {
      id: uuid(), tenantId: identity.tenantId, ownerId: identity.userId,
      deptId: body.deptId === undefined ? undefined : text(body.deptId, 'deptId', 128, true),
      name: draft.name,
      description: text(body.description, 'description', 2000) ?? draft.description,
      visibility: visible, currentDraftVersion: 1, createdAt: now, updatedAt: now,
    };
    assertDepartmentResolvable(record, identity, { updating: false, existingDeptId: null });
    if (!await store.upsertWorkflow(record, workflowActor(identity))) {
      throw new WorkflowHttpError(400, 'workflow_write_rejected', '导入定义无法写入');
    }
    const inserted = await store.upsertWorkflowVersion({
      workflowId: record.id, version: 1, tenantId: identity.tenantId, definition: draft,
      checksum: workflowChecksum(draft), status: 'draft', createdBy: identity.userId, createdAt: now,
    }, workflowActor(identity));
    if (!inserted) throw new WorkflowHttpError(409, 'workflow_version_conflict', '无法创建导入草稿');
    await recordWorkflowAudit(store, identity, 'workflow.import', { workflowId: record.id, version: 1 });
    res.status(201).json({ data: await getWorkflow(store, identity, record.id) });
  }));

  router.get('/:id', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    res.json({ data: await getWorkflow(store, identity, String(req.params.id)) });
  }));

  router.put('/:id/draft', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const workflow = await getWorkflow(store, identity, String(req.params.id));
    if (workflow.ownerId !== identity.userId && !workflowActor(identity).isAdmin) {
      throw new WorkflowHttpError(403, 'workflow_edit_forbidden', '只能修改自己维护的草稿');
    }
    const body = requireObject(req.body);
    if (body.definition === undefined) {
      throw new WorkflowHttpError(400, 'invalid_request', 'definition 不能为空');
    }
    const name = body.name === undefined ? workflow.name : text(body.name, 'name', 200, true)!.trim();
    const draft = definition(body.definition, name);
    assertDefinitionSize(draft);
    assertStructuralValidation(validateDefinition(draft));
    const current = workflow.currentDraftVersion
      ? await getVersion(store, identity, workflow.id, workflow.currentDraftVersion)
      : undefined;
    if (current?.status === 'in_review') {
      throw new WorkflowHttpError(409, 'workflow_review_locked', '审核中的草稿已锁定，请先等待审核结论');
    }
    const targetVersion = current && (current.status === 'draft' || current.status === 'rejected')
      ? current.version
      : (workflow.currentDraftVersion ?? workflow.latestPublishedVersion ?? 0) + 1;
    const now = new Date().toISOString();
    const nextVisibility: WorkflowVisibility = body.visibility === undefined
      ? workflow.visibility
      : visibility(body.visibility);
    const nextDeptId = body.deptId === undefined ? undefined : text(body.deptId, 'deptId', 128);
    // 部门归属必须**先判后写**：写完草稿版本再写工作流元数据，
    // 一旦归属被拒就会出现「版本已落库、元数据没落库」的半写入，
    // 客户端只看到一个语焉不详的 409，却留下一条孤儿草稿版本。
    assertDepartmentResolvable({
      deptId: nextDeptId,
      visibility: nextVisibility,
    }, identity, { updating: true, existingDeptId: workflow.deptId ?? null });
    const saved = await store.upsertWorkflowVersion({
      workflowId: workflow.id,
      version: targetVersion,
      tenantId: identity.tenantId,
      definition: draft,
      checksum: workflowChecksum(draft),
      status: 'draft',
      createdBy: current?.createdBy ?? identity.userId,
      createdAt: current?.createdAt ?? now,
    }, workflowActor(identity));
    if (!saved) throw new WorkflowHttpError(409, 'workflow_version_conflict', '草稿已被其他操作更新');
    const updated: WorkflowRecord = {
      ...workflow,
      name,
      description: text(body.description, 'description', 2000) ?? workflow.description,
      visibility: nextVisibility,
      deptId: nextDeptId,
      currentDraftVersion: targetVersion,
      updatedAt: now,
    };
    if (!await store.upsertWorkflow(updated, workflowActor(identity))) {
      throw new WorkflowHttpError(409, 'workflow_update_conflict', '工作流元数据已被更新或部门归属不合法');
    }
    await recordWorkflowAudit(store, identity, 'workflow.update', {
      workflowId: workflow.id, version: targetVersion, visibility: updated.visibility, actorId: identity.userId,
    });
    res.json({ data: await getVersion(store, identity, workflow.id, targetVersion) });
  }));

  router.post('/:id/validate', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const workflow = await getWorkflow(store, identity, String(req.params.id));
    const body = requireObject(req.body ?? {});
    const current = workflow.currentDraftVersion
      ? await getVersion(store, identity, workflow.id, workflow.currentDraftVersion)
      : undefined;
    if (body.definition === undefined && !current) {
      throw new WorkflowHttpError(404, 'workflow_draft_not_found', '当前没有可校验的草稿');
    }
    const draft = body.definition === undefined
      ? current!.definition as WorkflowDefinition
      : definition(body.definition, workflow.name);
    const resources = await service.resourceScope(identity, req.rawToken!);
    const result = validateDefinition(draft, { resources });
    res.json({ data: { ...result, checksum: workflowChecksum(draft) } });
  }));

  router.post('/:id/submit-review', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const workflow = await getWorkflow(store, identity, String(req.params.id));
    const body = requireObject(req.body ?? {});
    const target = versionNumber(body.version, workflow.currentDraftVersion);
    const draft = await getVersion(store, identity, workflow.id, target);
    if (draft.status !== 'draft') {
      throw new WorkflowHttpError(409, 'invalid_version_state', `只有 draft 可以送审，当前为 ${draft.status}`);
    }
    await validateWithResources(service, identity, req.rawToken!, draft.definition as WorkflowDefinition);
    // 送审时刻由路由层统一生成：待审队列的排序键就是它，时间戳来源只能有一处。
    const now = new Date().toISOString();
    if (!await store.submitWorkflowVersionForReview(
      identity.tenantId, workflow.id, target, workflowActor(identity), now,
    )) {
      throw new WorkflowHttpError(409, 'workflow_submit_rejected', '草稿不能送审；管理员自己的草稿请使用直接发布');
    }
    await recordWorkflowAudit(store, identity, 'workflow.submit_review', {
      workflowId: workflow.id, version: target, actorId: identity.userId,
    });
    res.json({ data: await getVersion(store, identity, workflow.id, target) });
  }));

  router.post('/:id/review', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    if (!workflowActor(identity).isAdmin) throw new WorkflowHttpError(403, 'forbidden', '只有管理员可以审核');
    const workflow = await getWorkflow(store, identity, String(req.params.id));
    const body = requireObject(req.body);
    const target = versionNumber(body.version, workflow.currentDraftVersion);
    const draft = await getVersion(store, identity, workflow.id, target);
    if (draft.status !== 'in_review') {
      throw new WorkflowHttpError(409, 'invalid_version_state', `只有 in_review 可以审核，当前为 ${draft.status}`);
    }
    const decision = body.decision;
    if (decision !== 'approved' && decision !== 'rejected') {
      throw new WorkflowHttpError(400, 'invalid_request', 'decision 必须是 approved 或 rejected');
    }
    const now = new Date().toISOString();
    if (decision === 'rejected') {
      const comment = text(body.comment, 'comment', 4000, true)!;
      if (!await store.rejectWorkflowVersion(identity.tenantId, workflow.id, target, {
        reviewer: identity.userId, comment, at: now,
      }, workflowActor(identity))) {
        throw new WorkflowHttpError(409, 'workflow_review_rejected', '审核未生效，不能审核自己修改的版本或版本状态已变化');
      }
    } else {
      await validateWithResources(service, identity, req.rawToken!, draft.definition as WorkflowDefinition);
      if (!await store.publishWorkflowVersion(identity.tenantId, workflow.id, target, {
        reviewer: identity.userId, at: now,
      }, workflowActor(identity))) {
        throw new WorkflowHttpError(409, 'workflow_review_rejected', '发布未生效，不能审核自己修改的版本或版本状态已变化');
      }
      await recordWorkflowAudit(store, identity, 'workflow.publish', {
        workflowId: workflow.id, version: target, visibility: workflow.visibility, actorId: identity.userId, review: true,
      });
    }
    await recordWorkflowAudit(store, identity, `workflow.review.${decision}`, {
      workflowId: workflow.id, version: target, actorId: identity.userId,
    });
    res.json({ data: await getVersion(store, identity, workflow.id, target) });
  }));

  router.post('/:id/publish', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    if (!workflowActor(identity).isAdmin) throw new WorkflowHttpError(403, 'forbidden', '只有管理员可以直接发布');
    const workflow = await getWorkflow(store, identity, String(req.params.id));
    if (workflow.ownerId !== identity.userId) {
      throw new WorkflowHttpError(403, 'publish_requires_review', '他人的草稿必须经提交审核后发布');
    }
    const body = requireObject(req.body ?? {});
    const target = versionNumber(body.version, workflow.currentDraftVersion);
    const draft = await getVersion(store, identity, workflow.id, target);
    if (draft.status !== 'draft') {
      throw new WorkflowHttpError(409, 'invalid_version_state', `只有 draft 可以直接发布，当前为 ${draft.status}`);
    }
    await validateWithResources(service, identity, req.rawToken!, draft.definition as WorkflowDefinition);
    if (!await store.publishWorkflowVersion(identity.tenantId, workflow.id, target, {
      reviewer: identity.userId, at: new Date().toISOString(),
    }, workflowActor(identity))) {
      throw new WorkflowHttpError(409, 'workflow_publish_rejected', '直接发布未生效');
    }
    await recordWorkflowAudit(store, identity, 'workflow.publish', {
      workflowId: workflow.id, version: target, visibility: workflow.visibility, actorId: identity.userId, review: false,
    });
    res.json({ data: await getVersion(store, identity, workflow.id, target) });
  }));

  router.get('/:id/versions', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const workflow = await getWorkflow(store, identity, String(req.params.id));
    const page = listOptions(req.query);
    const data = await store.listWorkflowVersions(identity.tenantId, workflow.id, {
      actor: workflowActor(identity), ...page,
    });
    const last = data.at(-1);
    res.json({
      data,
      nextCursor: data.length === page.limit && last ? String(last.version) : undefined,
    });
  }));

  router.post('/:id/versions/:version/copy', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const workflow = await getWorkflow(store, identity, String(req.params.id));
    if (!canManageWorkflow(workflow, workflowActor(identity))) {
      throw new WorkflowHttpError(403, 'workflow_forbidden', '只有所有者或管理员可以复制历史版本');
    }
    const source = await getVersion(store, identity, workflow.id, versionNumber(req.params.version));
    const nextVersion = Math.max(workflow.currentDraftVersion ?? 0, workflow.latestPublishedVersion ?? 0, source.version) + 1;
    const now = new Date().toISOString();
    const copied: WorkflowVersionRecord = {
      workflowId: workflow.id,
      version: nextVersion,
      tenantId: identity.tenantId,
      definition: source.definition,
      checksum: workflowChecksum(source.definition as WorkflowDefinition),
      status: 'draft',
      createdBy: identity.userId,
      createdAt: now,
    };
    if (!await store.insertWorkflowVersion(copied, workflowActor(identity))) {
      throw new WorkflowHttpError(409, 'workflow_version_conflict', '无法复制为新草稿');
    }
    const updated = await store.upsertWorkflow({
      ...workflow, currentDraftVersion: nextVersion, updatedAt: now,
    }, workflowActor(identity));
    if (!updated) throw new WorkflowHttpError(409, 'workflow_write_rejected', '草稿指针更新失败');
    await recordWorkflowAudit(store, identity, 'workflow.version.copy', {
      workflowId: workflow.id, sourceVersion: source.version, version: nextVersion,
    });
    res.status(201).json({ data: copied });
  }));

  router.get('/:id/export', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const workflow = await getWorkflow(store, identity, String(req.params.id));
    const version = await getVersion(store, identity, workflow.id, versionNumber(req.query.version));
    res.setHeader('Content-Disposition', `attachment; filename="workflow-${workflow.id}-v${version.version}.json"`);
    res.json(version.definition);
  }));

  router.get('/:id/versions/:version', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    // 这里**不能**先用「默认过滤软删除」的工作流单条读当闸门：
    // 软删除只移除工作流本身，不删除版本证据 —— 已发布版本仍然必须可读（见 9.2）。
    // 版本的可见性由存储层按 actor 判定（已发布版本对有权限者可见，草稿版本只对所有者与管理员可见）。
    res.json({
      data: await getVersion(store, identity, String(req.params.id), positiveInteger(req.params.version, 'version')),
    });
  }));

  router.post('/:id/disable', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const workflow = await getWorkflow(store, identity, String(req.params.id));
    if (!canManageWorkflow(workflow, workflowActor(identity))) {
      throw new WorkflowHttpError(403, 'workflow_forbidden', '只有所有者或管理员可以停用工作流');
    }
    const triggers = await store.listWorkflowTriggers(identity.tenantId, workflow.id);
    for (const trigger of triggers.filter((item) => item.enabled)) {
      // 记一笔「是随工作流停用而关的」，启用工作流时才能**只恢复这些**：
      // 用户自己关掉的触发器不该被顺手打开。
      const next = {
        ...trigger,
        enabled: false,
        config: { ...trigger.config, disabledByWorkflow: true },
        updatedAt: new Date().toISOString(),
      };
      await (service as unknown as import('./temporal-service.js').TemporalWorkflowService).syncTrigger(next);
      await store.upsertWorkflowTrigger(next);
    }
    if (!await store.setWorkflowDisabled(identity.tenantId, workflow.id, new Date().toISOString(), workflowActor(identity))) {
      throw new WorkflowHttpError(409, 'workflow_write_rejected', '工作流停用失败');
    }
    await recordWorkflowAudit(store, identity, 'workflow.disable', { workflowId: workflow.id });
    res.json({ data: { ...workflow, disabledAt: new Date().toISOString() } });
  }));

  router.post('/:id/enable', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const workflow = await getWorkflow(store, identity, String(req.params.id));
    if (!canManageWorkflow(workflow, workflowActor(identity))) {
      throw new WorkflowHttpError(403, 'workflow_forbidden', '只有所有者或管理员可以启用工作流');
    }
    if (!await store.setWorkflowDisabled(identity.tenantId, workflow.id, undefined, workflowActor(identity))) {
      throw new WorkflowHttpError(409, 'workflow_write_rejected', '工作流启用失败');
    }
    // 恢复「随工作流一起被关掉」的触发器 —— 原来只关不恢复，工作流再启用后
    // 定时与 Webhook 永远不再触发。
    const triggers = await store.listWorkflowTriggers(identity.tenantId, workflow.id);
    for (const trigger of triggers.filter((item) => item.config?.disabledByWorkflow === true)) {
      const { disabledByWorkflow: _ignored, ...restConfig } = trigger.config;
      const next = { ...trigger, enabled: true, config: restConfig, updatedAt: new Date().toISOString() };
      await (service as unknown as import('./temporal-service.js').TemporalWorkflowService).syncTrigger(next);
      await store.upsertWorkflowTrigger(next);
    }
    await recordWorkflowAudit(store, identity, 'workflow.enable', { workflowId: workflow.id });
    res.json({ data: { ...workflow, disabledAt: undefined } });
  }));

  router.delete('/:id', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const workflow = await getWorkflow(store, identity, String(req.params.id));
    // 归属预判放在存储层之前：非属主删除是**权限问题**，不能返回成「状态问题」，
    // 否则排障会被误导（对照 PUT /draft 的 403 workflow_edit_forbidden）。
    if (workflow.ownerId !== identity.userId && !workflowActor(identity).isAdmin) {
      throw new WorkflowHttpError(403, 'workflow_delete_forbidden', '只有所有者或管理员可以删除工作流');
    }
    if (!await store.deleteWorkflow(identity.tenantId, workflow.id, new Date().toISOString(), workflowActor(identity))) {
      throw new WorkflowHttpError(409, 'workflow_delete_rejected', '工作流不能删除或已被删除');
    }
    await recordWorkflowAudit(store, identity, 'workflow.delete', {
      workflowId: workflow.id, actorId: identity.userId,
    });
    res.status(204).end();
  }));

  return router;
}

export function workflowRunRoutes(options: WorkflowRouteOptions): Router {
  const { store, service } = options;
  const router = Router();
  router.use(workflowMutationGuard);

  const start = async (
    req: Request,
    res: Response,
    mode: 'debug' | 'published',
  ): Promise<void> => {
    const identity = requireIdentity(req);
    const workflow = await getWorkflow(store, identity, String(req.params.id));
    if (workflow.disabledAt) throw new WorkflowHttpError(409, 'workflow_disabled', '工作流已停用，不能启动新运行');
    // 调试运行的归属校验必须**先于**版本读取：
    // 草稿版本对非属主本就不可见，先读版本会让「无权调试」表现成 404，
    // 调用方永远看不到真正的原因（对照 review / publish 的 403 口径）。
    if (mode === 'debug' && workflow.ownerId !== identity.userId) {
      throw new WorkflowHttpError(403, 'debug_forbidden', '只有草稿所有者可以调试');
    }
    const body = requireObject(req.body);
    const target = versionNumber(
      body.version,
      mode === 'debug' ? workflow.currentDraftVersion : workflow.latestPublishedVersion,
    );
    const version = await getVersion(store, identity, workflow.id, target);
    if (mode === 'debug') {
      if (version.status !== 'draft' && version.status !== 'rejected') {
        throw new WorkflowHttpError(409, 'invalid_version_state', '调试运行要求 draft 或 rejected 版本');
      }
    } else if (version.status !== 'published') {
      throw new WorkflowHttpError(409, 'invalid_version_state', '正式运行只能使用已发布版本');
    }
    const input = requireObject(body.input ?? {}, 'input ');
    // 本次运行的应用上下文（可选）：用于节点技能的应用级绑定过滤。
    const appId = body.appId !== undefined && body.appId !== null && body.appId !== ''
      ? text(body.appId, 'appId', 64, true)
      : undefined;
    const key = idempotencyKey(body.idempotencyKey);
    const original = version.definition as WorkflowDefinition;
    const nodeId = mode === 'debug' && body.nodeId !== undefined ? text(body.nodeId, 'nodeId', 128, true) : undefined;
    const mockOutputs: Record<string, Record<string, unknown>> | undefined = mode === 'debug' && body.mockOutputs !== undefined
      ? requireObject(body.mockOutputs, 'mockOutputs ') as Record<string, Record<string, unknown>>
      : undefined;
    if (mockOutputs && Object.keys(mockOutputs).length > 50) {
      throw new WorkflowHttpError(400, 'invalid_request', 'Mock 节点数不能超过 50');
    }
    for (const output of Object.values(mockOutputs ?? {})) requireObject(output, 'mockOutputs 节点输出 ');
    const executable = mode === 'debug'
      ? { ...definitionThroughNode(original, nodeId), ...(mockOutputs ? { debugMocks: mockOutputs } : {}) }
      : original;
    await validateWithResources(service, identity, req.rawToken!, executable);
    const run = await service.start({
      tenantId: identity.tenantId,
      workflowId: workflow.id,
      workflowVersion: version.version,
      initiatorId: identity.userId,
      ...(appId ? { appId } : {}),
      input,
      mode,
      definition: executable,
      definitionChecksum: workflowChecksum(executable),
      idempotencyKey: key,
    }, identity, req.rawToken!);
    await recordWorkflowAudit(store, identity, 'workflow.run.start', {
      workflowId: workflow.id, version: version.version, runId: run.id, mode, nodeId, actorId: identity.userId,
      ...(appId ? { appId } : {}),
    }, { traceId: run.traceId, sessionId: run.id });
    res.status(202).json({ data: run });
  };

  router.post('/:id/debug-runs', asyncHandler((req: Request, res: Response) => start(req, res, 'debug')));
  router.post('/:id/runs', asyncHandler((req: Request, res: Response) => start(req, res, 'published')));

  return router;
}

