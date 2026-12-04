/**
 * 全局错误中间件 —— 与网关同构。
 *
 * 异步路由抛出（如会话删除时的数据库写入失败）若没有它，Express 4 不会
 * 接管 rejected promise，请求会一直挂起直到客户端超时。
 */
import type { NextFunction, Request, Response } from 'express';
import { createLogger } from '@eap/platform-core';
import { WorkflowRuntimeError, WorkflowStateError } from '@eap/workflow-core';
import { WorkflowHttpError } from './workflow/http.js';

const log = createLogger('agent:http');

const REQUEST_ERRORS = new Map<string, { status: number; error: string; message: string }>([
  ['entity.parse.failed', { status: 400, error: 'invalid_json', message: '请求体 JSON 格式错误' }],
  ['entity.too.large', { status: 413, error: 'payload_too_large', message: '请求体超过大小限制' }],
]);

export function agentErrorHandler(err: any, _req: Request, res: Response, _next: NextFunction): void {
  const requestError = REQUEST_ERRORS.get(err?.type);
  const expectedError = requestError || err instanceof WorkflowHttpError || err instanceof WorkflowRuntimeError
    || err instanceof WorkflowStateError;
  if (requestError) {
    log.warn('请求体校验失败', { type: err.type, status: requestError.status });
  } else if (!expectedError) {
    // TypeError 不算「预期错误」：客户端输入问题在各自的入口已经转成 WorkflowHttpError，
    // 走到这里的 TypeError 基本都是代码缺陷（例如访问了 undefined 的属性），
    // 必须按内部错误记录完整堆栈，不能当成 400 静默吞掉。
    log.error('未捕获异常', { error: String(err?.stack ?? err) });
  }
  if (res.headersSent) {
    // SSE 等已写出头部的场景只能中断响应，不能再改状态码
    res.end();
    return;
  }
  if (err instanceof WorkflowHttpError) {
    res.status(err.status).json({ error: err.code, message: err.message, detail: err.detail });
    return;
  }
  if (err instanceof WorkflowRuntimeError) {
    const status = err.code === 'run_not_found' ? 404
      : err.code === 'authentication_expired' ? 401
      : err.code === 'too_many_running_runs' ? 429
      : err.code === 'resource_scope_unavailable' ? 503
      : ['tenant_disabled', 'resource_check_required', 'run_identity_mismatch', 'resume_identity_mismatch', 'cancel_forbidden'].includes(err.code) ? 403
      : ['invalid_run_state', 'invalid_step_state', 'run_transition_conflict', 'run_already_active', 'run_already_exists', 'idempotency_conflict', 'approval_binding_mismatch', 'external_state_confirmation_required', 'run_definition_missing', 'replay_write_already_succeeded', 'workflow_deleted'].includes(err.code) ? 409
      : 400;
    res.status(status).json({ error: err.code, message: err.message });
    return;
  }
  if (err instanceof WorkflowStateError) {
    res.status(409).json({ error: err.code, message: err.message });
    return;
  }
  if (requestError) {
    res.status(requestError.status).json({ error: requestError.error, message: requestError.message });
    return;
  }
  res.status(500).json({ error: 'internal_error', message: '服务内部错误' });
}
