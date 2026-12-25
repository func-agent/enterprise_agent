import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { generateWebhookKeyPair, isAsymmetricVerificationKey, verifyWebhookPayload } from './webhook-signature.js';
import { Router, type Request, type Response } from 'express';
import {
  asyncHandler,
  canManageWorkflow,
  config,
  uuid,
  type Identity,
  type MetadataStore,
  type WorkflowTriggerRecord,
} from '@eap/platform-core';
import { requireIdentity } from '@eap/auth-middleware';
import {
  WorkflowHttpError,
  recordWorkflowAudit,
  requireObject,
  workflowMutationGuard,
} from './http.js';
import { workflowActor, workflowIdentitySnapshot } from './service.js';
import type { TemporalWorkflowService as TemporalService } from './temporal-service.js';

interface TriggerRouteOptions {
  store: MetadataStore;
  service: TemporalService;
}

function text(value: unknown, field: string, required = true): string {
  if (value === undefined && !required) return '';
  if (typeof value !== 'string' || (required && !value.trim())) {
    throw new WorkflowHttpError(400, 'invalid_request', `${field} 必须是非空字符串`);
  }
  return value.trim();
}

/**
 * 可选的请求头（发送方自带的事件身份）。
 *
 * 只接受**短的可打印字符串**：这个值会参与事件身份的计算，
 * 太长或带控制字符的都要挡掉（避免日志/存储被污染）。
 */
function optionalHeader(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 200) return undefined;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  return trimmed;
}

function workflowForTrigger(store: MetadataStore, identity: Identity, id: string) {
  return store.getWorkflow(identity.tenantId, id, workflowActor(identity)).then((workflow) => {
    if (!workflow || !canManageWorkflow(workflow, workflowActor(identity))) {
      throw new WorkflowHttpError(404, 'workflow_not_found', '工作流不存在或无权管理');
    }
    return workflow;
  });
}

function triggerSummary(record: WorkflowTriggerRecord): Record<string, unknown> {
  const config = { ...record.config };
  delete config.identitySnapshot;
  return {
    id: record.id,
    workflowId: record.workflowId,
    kind: record.kind,
    enabled: record.enabled,
    config,
    temporalScheduleId: record.temporalScheduleId,
    createdBy: record.createdBy,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

async function loadTrigger(options: TriggerRouteOptions, identity: Identity, id: string): Promise<WorkflowTriggerRecord> {
  const record = await options.store.getWorkflowTrigger(identity.tenantId, id);
  if (!record) throw new WorkflowHttpError(404, 'trigger_not_found', '触发器不存在');
  await workflowForTrigger(options.store, identity, record.workflowId);
  return record;
}

export function workflowTriggerRoutes(options: TriggerRouteOptions): Router {
  const { store, service } = options;
  const router = Router();
  router.use(workflowMutationGuard);

  router.get('/', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const workflowId = typeof req.query.workflowId === 'string' ? req.query.workflowId : undefined;
    const records = await store.listWorkflowTriggers(identity.tenantId, workflowId);
    const allowed = [];
    for (const record of records) {
      try {
        await workflowForTrigger(store, identity, record.workflowId);
        const info = await service.triggerScheduleInfo(record);
        const lastRun = await store.latestTriggeredRun(identity.tenantId, record.id).catch(() => undefined);
        allowed.push({
          ...triggerSummary(record),
          ...info,
          ...(lastRun ? { lastRunId: lastRun.id, lastRunStatus: lastRun.status, lastRunAt: lastRun.createdAt } : {}),
        });
      } catch {
        // 无权限的工作流及其触发器一并隐藏。
      }
    }
    res.json({ data: allowed });
  }));

  router.post('/', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const body = requireObject(req.body);
    const workflowId = text(body.workflowId, 'workflowId');
    await workflowForTrigger(store, identity, workflowId);
    const kind = text(body.kind, 'kind');
    if (kind !== 'schedule' && kind !== 'webhook') {
      throw new WorkflowHttpError(400, 'invalid_request', '触发器类型只支持 schedule / webhook');
    }
    const config = requireObject(body.config ?? {}, 'config ');
    const enabled = body.enabled === true;
    if (kind === 'schedule') {
      const cron = text(config.cron, 'config.cron');
      if (cron.trim().split(/\s+/).length < 5) {
        throw new WorkflowHttpError(400, 'invalid_request', 'cron 表达式不完整');
      }
      text(config.timezone ?? 'UTC', 'config.timezone');
    }
    // 可选的应用上下文：触发器拉起的运行按该 appId 过滤节点技能（与手动运行同口径）。
    if (config.appId !== undefined) {
      const appId = text(config.appId, 'config.appId');
      if (appId.length > 64) throw new WorkflowHttpError(400, 'invalid_request', 'config.appId 不能超过 64 字符');
      const apps = await store.listApplications(identity.tenantId);
      if (!apps.some((app) => app.id === appId)) {
        throw new WorkflowHttpError(400, 'invalid_request', `config.appId 指向不存在的应用：${appId}`);
      }
    }
    const now = new Date().toISOString();
    // 非对称密钥对：**私钥只发给客户端一次**，服务端只存公钥 ——
    // 库里只有公钥，数据库/备份泄露也伪造不了 webhook 请求。
    const keyPair = kind === 'webhook' ? generateWebhookKeyPair() : undefined;
    const record: WorkflowTriggerRecord = {
      id: uuid(),
      tenantId: identity.tenantId,
      workflowId,
      kind,
      enabled,
      config: { ...config, identitySnapshot: workflowIdentitySnapshot(identity) },
      verificationKey: keyPair?.publicKey,
      temporalScheduleId: kind === 'schedule' ? `eap-trigger-${uuid()}` : undefined,
      createdBy: identity.userId,
      createdAt: now,
      updatedAt: now,
    };
    if (!await store.upsertWorkflowTrigger(record)) {
      throw new WorkflowHttpError(409, 'trigger_write_rejected', '触发器写入失败');
    }
    try {
      await service.syncTrigger(record);
    } catch (error) {
      await store.upsertWorkflowTrigger({ ...record, enabled: false });
      throw error;
    }
    await recordWorkflowAudit(store, identity, 'workflow.trigger.create', {
      triggerId: record.id, workflowId, kind, enabled,
    });
    res.status(201).json({
      data: {
        ...triggerSummary(record),
        // `secret` 是**私钥**（base64 PKCS#8）：调用方用它对 `${timestamp}.${body}` 做 Ed25519 签名。
        ...(kind === 'webhook' ? { secret: keyPair?.privateKey, webhookPath: `/api/workflow-hooks/${record.id}` } : {}),
      },
    });
  }));

  const setEnabled = async (req: Request, res: Response, enabled: boolean) => {
    const identity = requireIdentity(req);
    const record = await loadTrigger(options, identity, String(req.params.id));
    // 手动启停要**清掉「随工作流停用」的标记**：
    // 否则用户手动关掉的触发器，在工作流重新启用时会被「顺手打开」
    // （启用逻辑按这个标记恢复），用户明确关掉的东西又活了过来。
    const { disabledByWorkflow: _ignored, ...restConfig } = record.config ?? {};
    const next = { ...record, enabled, config: restConfig, updatedAt: new Date().toISOString() };
    await options.service.syncTrigger(next);
    if (!await options.store.upsertWorkflowTrigger(next)) {
      throw new WorkflowHttpError(409, 'trigger_write_rejected', '触发器状态更新失败');
    }
    await recordWorkflowAudit(options.store, identity, enabled ? 'workflow.trigger.enable' : 'workflow.trigger.disable', {
      triggerId: record.id, workflowId: record.workflowId,
    });
    res.json({ data: triggerSummary(next) });
  };
  router.post('/:id/enable', asyncHandler((req, res) => setEnabled(req, res, true)));
  router.post('/:id/disable', asyncHandler((req, res) => setEnabled(req, res, false)));

  // 手动「立即触发一次」：仅属主/管理员可触发；停用中的触发器拒绝（与 worker 的
  // createTriggeredRun 口径一致 —— 停用就真的不跑）。
  router.post('/:id/trigger', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const record = await loadTrigger(options, identity, String(req.params.id));
    if (!record.enabled) {
      throw new WorkflowHttpError(409, 'trigger_disabled', '触发器已停用，请先启用再触发');
    }
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
      ? req.body as Record<string, unknown>
      : {};
    const input = body.input === undefined ? undefined : requireObject(body.input, 'input ');
    const eventId = await service.fireTriggerNow(record, input);
    // 手动触发经 Temporal 异步拉起运行：短暂轮询 ~3s（拿到立刻返回）拿到 run 便于前端直接跳转；
    // 若 worker 较慢尚未落库，前端会继续轮询列表里的 lastRunId（避免把 HTTP 请求拖到十几秒）。
    let run: { id: string; status: string } | undefined;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const found = await store
        .getWorkflowRunByIdempotencyKey(identity.tenantId, record.workflowId, record.createdBy, `trigger:${record.id}:${eventId}`)
        .catch(() => undefined);
      if (found) {
        run = { id: found.id, status: found.status };
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await recordWorkflowAudit(store, identity, 'workflow.trigger.manual_fire', {
      triggerId: record.id, workflowId: record.workflowId, eventId, ...(run ? { runId: run.id } : {}),
    });
    res.status(202).json({
      data: { fired: true, triggerId: record.id, eventId, ...(run ? { runId: run.id, runStatus: run.status } : {}) },
    });
  }));

  router.post('/:id/rotate-secret', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const record = await loadTrigger(options, identity, String(req.params.id));
    if (record.kind !== 'webhook') throw new WorkflowHttpError(409, 'invalid_trigger_kind', '只有 Webhook 可以轮换密钥');
    // 轮换 = 换一对新密钥：旧私钥立刻失效，库里换存新公钥。
    const keyPair = generateWebhookKeyPair();
    const next = { ...record, verificationKey: keyPair.publicKey, updatedAt: new Date().toISOString() };
    if (!await options.store.upsertWorkflowTrigger(next)) {
      throw new WorkflowHttpError(409, 'trigger_write_rejected', '密钥轮换失败');
    }
    await recordWorkflowAudit(options.store, identity, 'workflow.trigger.rotate_secret', {
      triggerId: record.id, workflowId: record.workflowId,
    });
    res.json({ data: { ...triggerSummary(next), secret: keyPair.privateKey } });
  }));

  router.delete('/:id', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const record = await loadTrigger(options, identity, String(req.params.id));
    await options.service.removeTrigger(record);
    if (!await options.store.deleteWorkflowTrigger(identity.tenantId, record.id)) {
      throw new WorkflowHttpError(409, 'trigger_delete_rejected', '触发器删除失败');
    }
    await recordWorkflowAudit(options.store, identity, 'workflow.trigger.delete', {
      triggerId: record.id, workflowId: record.workflowId,
    });
    res.status(204).end();
  }));

  return router;
}

export function workflowWebhookRoutes(options: TriggerRouteOptions): Router {
  const router = Router();
  router.post('/:id', asyncHandler(async (req: Request, res: Response) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body ?? {}));
    const id = String(req.params.id);
    const record = await findWebhookTrigger(options.store, id);
    if (!record || record.kind !== 'webhook' || !record.enabled || !record.verificationKey) {
      throw new WorkflowHttpError(404, 'webhook_not_found', 'Webhook 不存在或已停用');
    }
    const workflow = await options.store.getWorkflow(record.tenantId, record.workflowId);
    if (!workflow || workflow.disabledAt) throw new WorkflowHttpError(409, 'workflow_disabled', '工作流已停用');
    const timestamp = text(req.headers['x-eap-timestamp'], 'x-eap-timestamp');
    const timestampSeconds = Number(timestamp);
    if (!Number.isFinite(timestampSeconds) || Math.abs(Date.now() / 1000 - timestampSeconds) > 300) {
      throw new WorkflowHttpError(401, 'webhook_timestamp_expired', 'Webhook 时间戳无效或超出时间窗');
    }
    const signature = text(req.headers['x-eap-signature'], 'x-eap-signature').replace(/^sha256=/, '');
    const payload = Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), raw]);
    if (isAsymmetricVerificationKey(record.verificationKey)) {
      // 新口径：Ed25519 验签（服务端只存公钥，库泄露伪造不了）。
      if (!verifyWebhookPayload(record.verificationKey, payload.toString('utf8'), signature)) {
        throw new WorkflowHttpError(401, 'webhook_signature_invalid', 'Webhook 签名不正确');
      }
    } else {
      // 存量触发器：老的 HMAC(摘要) 口径，保持兼容（轮换密钥后自动升级为非对称）。
      const expected = createHmac('sha256', Buffer.from(record.verificationKey, 'hex'))
        .update(`${timestamp}.`).update(raw).digest('hex');
      const actualBuffer = Buffer.from(signature, 'hex');
      const expectedBuffer = Buffer.from(expected, 'hex');
      if (actualBuffer.length !== expectedBuffer.length || !timingSafeEqual(actualBuffer, expectedBuffer)) {
        throw new WorkflowHttpError(401, 'webhook_signature_invalid', 'Webhook 签名不正确');
      }
    }
    const input = JSON.parse(raw.toString('utf8') || '{}') as Record<string, unknown>;
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new WorkflowHttpError(400, 'invalid_request', 'Webhook 正文必须是 JSON 对象');
    }
    // —— 事件身份 ——
    //
    // 用正文摘要当事件身份 ⇒ **正文相同的后续投递会被永久丢弃**
    // （状态没变化的事件再发一次，平台当成了重投）。
    // 口径：
    //   · 发送方带 `x-eap-event-id`（它自己知道事件身份）⇒ 用它；
    //     没有这个头的存量发送方仍按正文摘要（重投保护不变）；
    //   · 回执有 TTL（默认 24h）：同一份正文超过 TTL 之后可以再次触发。
    const senderEventId = optionalHeader(req.headers['x-eap-event-id']);
    const eventId = senderEventId
      ? createHash('sha256').update(`eap-eid:${senderEventId}`).digest('hex')
      : createHash('sha256').update(raw).digest('hex');
    const claimed = await options.store.claimWebhookReceipt(
      record.tenantId,
      record.id,
      eventId,
      new Date().toISOString(),
      config.workflow.webhookReceiptTtlMs,
    );
    if (!claimed) {
      res.status(200).json({ data: { accepted: true, duplicate: true, eventId } });
      return;
    }
    try {
      await options.service.startTrigger(record, input, eventId);
    } catch (error) {
      // 启动失败必须释放回执；释放失败要显式报错，不能把原始故障和回执故障一起吞掉。
      try {
        await options.store.releaseWebhookReceipt(record.tenantId, record.id, eventId);
      } catch (releaseError) {
        throw new WorkflowHttpError(
          500,
          'webhook_receipt_release_failed',
          `Webhook 启动失败且回执撤回失败：${String(releaseError)}；原始错误：${String(error)}`,
        );
      }
      throw error;
    }
    await recordWorkflowAudit(options.store, {
      tenantId: record.tenantId,
      userId: `webhook-${record.id}`,
      role: 'service-account',
      deptId: '',
      sensitivity: 'internal',
      scopes: ['workflow-webhook'],
      claims: { service_account: true },
    }, 'workflow.trigger.webhook', { triggerId: record.id, workflowId: record.workflowId, eventId });
    res.status(202).json({ data: { accepted: true, duplicate: false, eventId } });
  }));
  return router;
}

async function findWebhookTrigger(store: MetadataStore, id: string): Promise<WorkflowTriggerRecord | undefined> {
  const tenants = await store.listTenants();
  for (const tenant of tenants) {
    const record = await store.getWorkflowTrigger(tenant.id, id);
    if (record) return record;
  }
  return undefined;
}
