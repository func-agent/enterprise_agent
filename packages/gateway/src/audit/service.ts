/**
 * 审计服务（见 8.4 审计要求）。
 *
 * 全链路事件（LLM / 工具 / 管理 / 认证）双写：
 *   - 元数据库：可检索、可查询
 *   - 对象存储：脱敏后归档，保留 90 天以上（MinIO 版本化）
 */
import { createLogger, uuid, type AuditEvent, type AuditListFilter, type Identity, type MetadataStore, type ObjectStore } from '@eap/platform-core';
import type { GuardrailService } from '../guardrails/index.js';

const log = createLogger('gateway:audit');

export interface WorkflowAuditContext {
  workflowId: string;
  runId: string;
  nodeId: string;
}

export interface AuditInput {
  kind: AuditEvent['kind'];
  identity: Identity;
  traceId: string;
  status: AuditEvent['status'];
  reason?: string;
  model?: string;
  provider?: string;
  tool?: string;
  serverId?: string;
  promptTokens?: number;
  completionTokens?: number;
  costUsd?: number;
  sessionId?: string;
  appId?: string;
  workflow?: WorkflowAuditContext;
  detail?: Record<string, unknown>;
}

export class AuditService {
  constructor(
    private readonly store: MetadataStore,
    private readonly objects: ObjectStore,
    private readonly guardrails?: GuardrailService,
  ) {}

  async record(input: AuditInput): Promise<AuditEvent> {
    const event: AuditEvent = {
      id: uuid(),
      ts: new Date().toISOString(),
      kind: input.kind,
      tenantId: input.identity.tenantId,
      userId: input.identity.userId,
      role: input.identity.role,
      deptId: input.identity.deptId,
      appId: input.appId,
      sessionId: input.sessionId,
      traceId: input.traceId,
      model: input.model,
      provider: input.provider,
      tool: input.tool,
      serverId: input.serverId,
      promptTokens: input.promptTokens,
      completionTokens: input.completionTokens,
      costUsd: input.costUsd,
      status: input.status,
      reason: input.reason,
      detail: (input.workflow || input.detail) && this.guardrails
        ? this.guardrails.maskStructured({ ...input.detail, ...input.workflow }).value
        : input.workflow || input.detail
          ? { ...input.detail, ...input.workflow }
          : undefined,
    };

    await this.store.appendAudit(event);

    // 归档到对象存储（脱敏后的结构化 JSON）
    try {
      const day = event.ts.slice(0, 10);
      const key = `audit/${event.tenantId}/${day}/${event.id}.json`;
      await this.objects.put(key, JSON.stringify(event, null, 2), 'application/json');
    } catch (err) {
      log.error('审计归档写入对象存储失败', { eventId: event.id, error: String(err) });
    }

    return event;
  }

  async list(filter: AuditListFilter): Promise<AuditEvent[]> {
    return this.store.listAudit(filter);
  }

  /**
   * 按 trace 还原一次完整调用链（审计要求：审计日志可还原任一次调用）。
   *
   * 直接按 trace_id 查，而不是「取最近 1000 条再在内存里过滤」——
   * 后者在事件量超过 1000 后就还原不出旧 trace 了，而排障往往正是要查更早的那次。
   */
  async reconstruct(traceId: string, tenantId?: string) {
    const events = await this.store.listAudit({ tenantId, traceId, limit: 1000 });
    const traces = await this.store.listTraces({ tenantId, traceId, limit: 1000 });
    return { traceId, events, traces };
  }

  /**
   * 清理超过保留期的审计归档。
   *
   * 保留期之前只是往对象存储塞了一个字段、没有任何地方读取它 ——
   * 归档目录会无限增长，成本与合规风险一起涨。
   * 归档 key 形如 `audit/<tenantId>/<YYYY-MM-DD>/<eventId>.json`，按天分目录，
   * 因此可以直接按日期目录判定是否到期。
   */
  async purgeExpiredArchives(now: Date = new Date()): Promise<number> {
    const retentionDays = this.objects.retentionDays;
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) return 0;
    const cutoffDay = new Date(now.getTime() - retentionDays * 86_400_000).toISOString().slice(0, 10);
    let keys: string[];
    try {
      keys = await this.objects.list('audit/');
    } catch (err) {
      log.error('审计归档清单读取失败', { error: String(err) });
      return 0;
    }
    let removed = 0;
    for (const key of keys) {
      const day = archiveDayOf(key);
      // 日期缺失或未到期都跳过：宁可留得久一点，也不能误删审计证据
      if (!day || day >= cutoffDay) continue;
      try {
        await this.objects.delete(key);
        removed += 1;
      } catch (err) {
        log.error('审计归档删除失败', { key, error: String(err) });
      }
    }
    if (removed > 0) log.info('已清理过期审计归档', { removed, cutoffDay, retentionDays });
    return removed;
  }
}

/** 从归档 key 里取出日期段：`audit/<tenant>/2026-11-30/<id>.json` → `2026-11-30`。 */
function archiveDayOf(key: string): string | undefined {
  const parts = key.split('/');
  if (parts.length < 4) return undefined;
  const day = parts[2];
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : undefined;
}
