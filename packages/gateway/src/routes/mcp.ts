/**
 * MCP 工具治理接口 —— 网关下发工具目录并代理工具调用。
 */
import { Router, type Request, type Response } from 'express';
import {
  asyncHandler,
  createLogger,
} from '@eap/platform-core';
import type { AppContext } from '../context.js';
import { parseWorkflowAuditContext } from './workflow-context.js';
import { requireIdentity } from '@eap/auth-middleware';

const log = createLogger('gateway:route:mcp');

/**
 * 工具失败原因 → HTTP 状态码。
 *
 * 之前所有失败一律返回 400，调用方无法从状态码区分
 * 「请求被拒（重试无用）」与「下游传输失败（可重试）」，
 * 只能靠 body 里的 reason 字段才知道 —— 这也是知识节点
 * 与工具节点对同一只读故障重试口径相反的根因。
 */
const TOOL_FAILURE_STATUS: Record<string, number> = {
  tool_not_allowed: 403,
  policy_denied: 403,
  guardrail_blocked: 400,
  budget_exceeded: 429,
  confirmation_required: 403,
  identity_attributes_unconfirmed: 403,
  approval_replayed: 409,
  mcp_error: 502,
};

function toolFailureStatus(reason?: string): number {
  return (reason && TOOL_FAILURE_STATUS[reason]) || 400;
}

export function mcpRoutes(ctx: AppContext): Router {
  const router = Router();

  /** 租户工具目录（MCP Federation） */
  router.get('/v1/mcp/tools', asyncHandler(async (req: Request, res: Response) => {
    try {
      const identity = requireIdentity(req);
      const all = await ctx.mcp.catalog(identity);
      // 内部流程专用工具（如 knowledge.upsert_pdf_document 审批回放）不下发给 Agent/控制台目录，
      // 但仍保留在 registry.catalog 里供审批回放调用。
      const tools = all.filter((t) => !t.internalOnly);
      res.json({
        object: 'list',
        data: tools.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: t.inputSchema,
          server_id: t.serverId,
          requires_confirmation: t.requiresConfirmation,
          read_only: t.readOnly === true,
          sensitivity: t.sensitivity,
          data_scope: t.dataScope,
        })),
      });
    } catch (err: any) {
      // 内部错误（存储 / MCP 客户端故障）不是 401：之前统一报 401 且原样回显 err.message，
      // 客户端会误以为登录失效，还可能把内部主机名/地址带出去。
      log.error('工具目录获取失败', { error: String(err) });
      res.status(500).json({ error: 'mcp_catalog_unavailable', message: '工具目录获取失败，请稍后重试' });
    }
  }));

  /** 工具调用（受治理） */
  router.post('/v1/mcp/call', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const body = req.body ?? {};
    const serverId = String(body.server_id ?? body.serverId ?? '');
    const toolName = String(body.tool ?? body.name ?? '');
    const args = (body.arguments ?? body.args ?? {}) as Record<string, unknown>;
    const traceId = String(body.trace_id ?? `trace-${Date.now().toString(16)}`);

    if (!serverId || !toolName) {
      res.status(400).json({ error: 'server_id 与 tool 均为必填' });
      return;
    }
    let workflow: ReturnType<typeof parseWorkflowAuditContext>;
    try {
      workflow = parseWorkflowAuditContext({
        workflowId: body.workflow_id,
        runId: body.workflow_run_id,
        nodeId: body.workflow_node_id,
      });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
      return;
    }

    try {
      const outcome = await ctx.mcp.call({
        identity,
        serverId,
        toolName,
        args,
        traceId,
        approvalId: body.approval_id ?? body.approvalId,
        sessionId: body.session_id,
        appId: body.app_id,
        workflow,
      });
      res.status(outcome.ok ? 200 : toolFailureStatus(outcome.reason)).json({
        ok: outcome.ok,
        content: outcome.content,
        structured: outcome.structured,
        reason: outcome.reason,
        trace_id: outcome.traceId,
      });
    } catch (err: any) {
      log.error('工具调用异常', { serverId, toolName, error: String(err) });
      // 原始消息只进日志，回给客户端固定文案
      res.status(500).json({ error: 'mcp_tool_call_failed', message: '工具调用异常' });
    }
  }));

  /** MCP Server 健康检查 */
  router.get('/v1/mcp/health', asyncHandler(async (_req: Request, res: Response) => {
    const health = await ctx.clients.health();
    res.json({ servers: health });
  }));

  return router;
}
