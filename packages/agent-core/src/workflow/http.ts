import type { NextFunction, Request, Response } from 'express';
import {
  identityIsRestricted,
  identityMissingAttributes,
  identityRestrictionMessage,
  parseWorkflowCursor,
  uuid,
  type Identity,
  type MetadataStore,
} from '@eap/platform-core';
import { STRUCTURE_LIMITS, type ValidationResult } from '@eap/workflow-core';

export class WorkflowHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly detail?: unknown,
  ) {
    super(message);
    this.name = 'WorkflowHttpError';
  }
}

export function requireObject(value: unknown, field = '请求体'): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new WorkflowHttpError(400, 'invalid_request', `${field}必须是 JSON 对象`);
  }
  return value as Record<string, unknown>;
}

export function positiveInteger(value: unknown, field: string): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new WorkflowHttpError(400, 'invalid_request', `${field} 必须是正整数`);
  }
  return parsed;
}

export function idempotencyKey(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.length > 200) {
    throw new WorkflowHttpError(400, 'invalid_idempotency_key', 'idempotencyKey 必须是 1–200 位非空字符串');
  }
  return value;
}

export function listOptions(query: Record<string, unknown>): { limit: number; cursor?: string } {
  const raw = query.limit;
  const limit = raw === undefined ? 50 : Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new WorkflowHttpError(400, 'invalid_pagination', 'limit 必须是 1–200 的整数');
  }
  const cursor = query.cursor;
  if (cursor !== undefined) {
    if (typeof cursor !== 'string' || !cursor) {
      throw new WorkflowHttpError(400, 'invalid_pagination', 'cursor 必须是非空字符串');
    }
    // 游标来自客户端：结构或时间非法时就在这里拒掉。
    // 不能让存储层抛裸 TypeError —— 那类异常在错误中间件里属于内部错误（500），
    // 客户端输入问题不该被当成服务端故障，更不该被静默降级成「从头开始」。
    try {
      parseWorkflowCursor(cursor);
    } catch {
      throw new WorkflowHttpError(400, 'invalid_pagination', 'cursor 格式非法');
    }
  }
  return { limit, cursor: cursor as string | undefined };
}

export function assertStructuralValidation(result: ValidationResult): void {
  if (!result.ok) {
    throw new WorkflowHttpError(400, 'invalid_definition', '工作流定义校验失败', result.issues);
  }
}

/**
 * 工作流定义的体积上限。
 *
 * 与运行状态上限（`STRUCTURE_LIMITS.maxRunStateBytes`）同源：
 * 调试运行会把定义快照整个写进运行状态，定义比运行状态还大时必然在启动时
 * 以 `state_limit_exceeded` 失败 —— 与其等到那时，不如在入口就拒掉。
 */
export function assertDefinitionSize(definition: unknown): void {
  const bytes = Buffer.byteLength(JSON.stringify(definition) ?? '', 'utf8');
  if (bytes > STRUCTURE_LIMITS.maxRunStateBytes) {
    throw new WorkflowHttpError(
      413,
      'definition_too_large',
      `工作流定义体积超过上限 ${STRUCTURE_LIMITS.maxRunStateBytes} 字节`,
    );
  }
}

export function assertUsableValidation(result: ValidationResult): void {
  if (!result.ok) {
    const forbidden = result.issues.some((issue) => [
      'model_not_allowed', 'tool_not_allowed', 'knowledge_scope_not_allowed',
    ].includes(issue.code));
    throw new WorkflowHttpError(forbidden ? 403 : 400, forbidden ? 'resource_forbidden' : 'invalid_definition',
      forbidden ? '定义使用了当前身份不可用的资源' : '工作流定义校验失败', result.issues);
  }
  const skipped = Object.entries(result.resourceCheck)
    .filter(([, status]) => status === 'skipped')
    .map(([resource]) => resource);
  if (skipped.length) {
    throw new WorkflowHttpError(403, 'resource_check_required', `以下资源尚未按当前身份校验：${skipped.join(', ')}`);
  }
}

/** 工作流的配置、模板和运行变更都要求已确认身份；读取仍按资源可见性处理。 */
export function workflowMutationGuard(req: Request, _res: Response, next: NextFunction): void {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    next();
    return;
  }
  const identity = req.identity;
  // ⚠ 用 `next(err)` 而不是 `throw`：
  // Express 4 **只接得住同步异常** —— 将来谁把这个中间件改成 `async`
  // （或中间加了 `await`），`throw` 就变成 rejected promise，
  // Express **不接管** ⇒ 请求一路挂到客户端超时（而不是 403）。
  // `next(err)` 这条路与同步/异步都无关。
  if (!identity) {
    next(new WorkflowHttpError(401, 'unauthorized', '未认证请求'));
    return;
  }
  if (identityIsRestricted(identity)) {
    next(
      new WorkflowHttpError(
        403,
        'identity_attributes_unconfirmed',
        identityRestrictionMessage(identity),
        { missingAttributes: identityMissingAttributes(identity) },
      ),
    );
    return;
  }
  next();
}

export async function recordWorkflowAudit(
  store: MetadataStore,
  identity: Identity,
  action: string,
  detail: Record<string, unknown>,
  options: { traceId?: string; sessionId?: string } = {},
): Promise<void> {
  await store.appendAudit({
    id: uuid(),
    ts: new Date().toISOString(),
    kind: 'admin',
    tenantId: identity.tenantId,
    userId: identity.userId,
    role: identity.role,
    deptId: identity.deptId,
    traceId: options.traceId ?? uuid().replace(/-/g, ''),
    sessionId: options.sessionId,
    status: 'ok',
    reason: action,
    detail,
  });
}
