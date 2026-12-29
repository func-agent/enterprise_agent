/**
 * HITL 审批卡片 —— 审批中心与对话页共用。
 *
 * 本文件同时导出 Trace 调用链弹窗（TraceChainDialog）：审计页、审批卡片、
 * 工作流运行页三处都要「点 traceId 看完整调用链」，集中实现一处，避免三份重复。
 */
import { useEffect, useState } from 'react';
import type { Approval, Identity } from '../types';
import { approvalStatusLabel, auditStatusLabel, formatDateTime, knowledgeApprovalSummary, prettyJson } from '../format';
import { ADMIN_ROLES, APPROVER_ROLES, canDecideApproval } from '../permissions';
import { Badge, EmptyState, ErrorNotice, JsonBlock, Loading } from './ui';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './ui/dialog';
import { Input, Textarea } from './ui/input';
import { cn } from '../lib/utils';
import { errorMessage, fetchAuditTrace, type AuditTrace } from '../api';
import { displayUserName, useUserNames } from '../useUserNames';

/** 审计状态 → 徽标色调 */
const STATUS_TONE: Record<string, 'success' | 'error' | 'warning' | 'neutral'> = {
  ok: 'success',
  error: 'error',
  blocked: 'warning',
};

/**
 * Trace 调用链弹窗 —— 展示一次调用的完整链路（审计事件 + Trace 摘要）。
 *
 * 后端接口已存在（GET /v1/admin/audit/:traceId），此前前端从未调用，
 * 排障时只能靠肉眼翻审计列表 —— 这里把链路直接摊开。
 */
export function TraceChainDialog({
  traceId,
  open,
  onOpenChange,
}: {
  traceId: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [chain, setChain] = useState<AuditTrace | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const userNames = useUserNames([
    ...(chain?.events.map((event) => event.userId) ?? []),
    ...(chain?.traces.map((trace) => trace.userId) ?? []),
  ]);

  useEffect(() => {
    if (!open || !traceId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setChain(null);
    void fetchAuditTrace(traceId)
      .then((result) => {
        if (!cancelled) setChain(result);
      })
      .catch((err) => {
        if (!cancelled) setError(errorMessage(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, traceId]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Trace 调用链</DialogTitle>
          <DialogDescription className="font-mono text-xs break-all">{traceId ?? '—'}</DialogDescription>
        </DialogHeader>

        {loading ? <Loading text="调用链加载中…" /> : null}
        {error ? <ErrorNotice message={error} /> : null}

        {!loading && !error && chain ? (
          <div className="flex max-h-[60vh] flex-col gap-4 overflow-y-auto">
            <section>
              <h3 className="mb-2 text-sm font-semibold">审计事件（{chain.events.length}）</h3>
              {chain.events.length === 0 ? (
                <EmptyState text="该 Trace 没有审计事件" />
              ) : (
                <ul className="flex flex-col gap-2">
                  {chain.events.map((event) => (
                    <li key={event.id} className="border-border rounded-lg border p-2 text-xs">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge tone={STATUS_TONE[event.status] ?? 'neutral'}>{auditStatusLabel(event.status)}</Badge>
                        <span className="text-muted-foreground">{formatDateTime(event.ts)}</span>
                        <span>{event.kind}</span>
                        <span className="text-muted-foreground">用户 {displayUserName(userNames, event.userId)}</span>
                        {event.model ? <span>模型 {event.model}</span> : null}
                        {event.tool ? <span>工具 {event.tool}</span> : null}
                        {event.costUsd !== undefined ? (
                          <span className="text-muted-foreground">成本 ${event.costUsd}</span>
                        ) : null}
                      </div>
                      {event.reason ? <p className="mt-1">{event.reason}</p> : null}
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section>
              <h3 className="mb-2 text-sm font-semibold">Trace 摘要（{chain.traces.length}）</h3>
              {chain.traces.length === 0 ? (
                <EmptyState text="该 Trace 没有 Trace 摘要" />
              ) : (
                <ul className="flex flex-col gap-2">
                  {chain.traces.map((trace) => (
                    <li key={trace.traceId} className="border-border rounded-lg border p-2 text-xs">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{trace.name}</span>
                        <span className="text-muted-foreground">{formatDateTime(trace.ts)}</span>
                        <span className="text-muted-foreground">用户 {displayUserName(userNames, trace.userId)}</span>
                        {trace.model ? <span>模型 {trace.model}</span> : null}
                      </div>
                      {trace.input !== undefined ? (
                        <details className="mt-1">
                          <summary className="text-muted-foreground cursor-pointer">输入摘要</summary>
                          <JsonBlock value={prettyJson(trace.input)} className="mt-1 max-h-none" />
                        </details>
                      ) : null}
                      {trace.output !== undefined ? (
                        <details className="mt-1">
                          <summary className="text-muted-foreground cursor-pointer">输出摘要</summary>
                          <JsonBlock value={prettyJson(trace.output)} className="mt-1 max-h-none" />
                        </details>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

export function ApprovalCard({
  approval,
  identity,
  userNames,
  busy = false,
  onDecide,
  onAssign,
}: {
  approval: Approval;
  identity: Identity;
  /**
   * 用户名解析结果 —— 由**列表层**统一查询后传进来。
   * 卡片自己查目录会让一页 N 张卡片发 N 次请求（每张卡的 ID 集合都不同，
   * 前端缓存也命中不了），后端每次都要扫一遍 Keycloak 用户表。
   */
  userNames: ReadonlyMap<string, string>;
  busy?: boolean;
  onDecide: (id: string, decision: 'approved' | 'rejected', comment?: string) => void;
  /** 补派具名审批人（会签单缺具名审批人时，把投不了票的单子救回来）。 */
  onAssign?: (id: string, usernames: string[]) => Promise<boolean>;
}) {
  const pending = approval.status === 'pending';
  const canDecide = canDecideApproval(identity, approval);
  const [traceId, setTraceId] = useState<string | null>(null);
  const [comment, setComment] = useState('');
  const assignment = approval.args.assignment as { commentRequired?: boolean } | undefined;
  const commentRequired = assignment?.commentRequired === true;
  const knowledgeSummary = knowledgeApprovalSummary(approval.tool, approval.args);
  // 坏掉的会签单（没有具名审批人）：投不了票，但**必须让人看见**，
  // 否则它静静躺在审批中心里，没人知道有这么一张卡死的单子。
  const assignmentIssue = approval.assignmentIssue;
  const [assignees, setAssignees] = useState('');
  // 只有「能审批的人」才显示补派入口（服务端还会再挡一次，这里只是别让人白填）。
  const canAssign = Boolean(onAssign) && (APPROVER_ROLES.has(identity.role) || ADMIN_ROLES.has(identity.role));

  return (
    <article
      className={cn(
        'glass-panel rounded-lg border p-4',
        pending ? 'border-warning-border ring-1 ring-warning-surface' : 'border-border',
      )}
    >
      <header className="mb-2 flex items-center justify-between gap-3">
        <span className="font-mono text-sm font-semibold">{approval.tool}</span>
        <Badge
          tone={
            pending
              ? 'warning'
              : approval.status === 'approved' || approval.status === 'executed'
                ? 'success'
                : approval.status === 'rejected'
                  ? 'error'
                  : approval.status === 'expired'
                    ? 'warning'
                    : 'neutral'
          }
        >
          {approvalStatusLabel(approval.status)}
        </Badge>
      </header>

      <p className="text-muted-foreground mb-3 text-sm">{approval.reason || '（未填写原因）'}</p>

      {assignmentIssue === 'missing_named_assignees' ? (
        <div className="border-destructive/40 bg-destructive/5 text-destructive mb-3 rounded-md border px-3 py-2 text-xs">
          <p>
            这张会签审批缺少具名审批人（assigneeUserIds），任何人都投不了票。
            补上具名审批人后，等待中的运行就能继续跑完（不用重新发起）。
          </p>
          {canAssign ? (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <Input
                type="text"
                aria-label="补派审批人用户名"
                className="min-w-48 flex-1"
                placeholder="审批人用户名，多个用逗号分隔"
                value={assignees}
                disabled={busy}
                onChange={(event) => setAssignees(event.target.value)}
              />
              <button
                type="button"
                className="border-primary text-primary rounded-md border px-2 py-1 text-xs font-medium hover:bg-primary/10 disabled:opacity-50"
                disabled={busy || !assignees.trim()}
                onClick={async () => {
                  const names = assignees.split(/[,，]/).map((item) => item.trim()).filter(Boolean);
                  if (names.length === 0 || !onAssign) return;
                  if (await onAssign(approval.id, names)) setAssignees('');
                }}
              >
                补派审批人
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {knowledgeSummary ? (
        <section className="border-border bg-muted/30 mb-3 rounded-md border px-3 py-2" aria-label="知识库操作摘要">
          <h3 className="mb-1.5 text-xs font-semibold">{knowledgeSummary.title}</h3>
          {knowledgeSummary.fields.length > 0 ? (
            <ul className="text-muted-foreground flex flex-wrap gap-x-4 gap-y-1 text-xs">
              {knowledgeSummary.fields.map((field) => <li key={field}>{field}</li>)}
            </ul>
          ) : null}
        </section>
      ) : null}

      <div className="mb-3">
        <span className="text-muted-foreground mb-1 block text-xs font-medium">调用参数</span>
        <JsonBlock value={prettyJson(approval.args)} compact />
      </div>

      <div className="text-muted-foreground mb-3 grid gap-x-6 gap-y-1 text-xs sm:grid-cols-2">
        <span>
          <em className="not-italic">申请人 </em>
          {displayUserName(userNames, approval.userId)}
        </span>
        <span>
          <em className="not-italic">时间 </em>
          {formatDateTime(approval.createdAt)}
        </span>
        <span className="min-w-0 truncate">
          <em className="not-italic">会话 </em>
          <code className="font-mono">{approval.sessionId || '—'}</code>
        </span>
        <span className="min-w-0 truncate">
          <em className="not-italic">Trace </em>
          {approval.traceId ? (
            <button
              type="button"
              className="text-primary cursor-pointer underline-offset-2 hover:underline"
              title="查看该 Trace 的完整调用链"
              onClick={() => setTraceId(approval.traceId)}
            >
              <code className="font-mono">{approval.traceId.slice(0, 16)}</code>
            </button>
          ) : (
            <code className="font-mono">—</code>
          )}
        </span>
      </div>

      {pending ? (
        canDecide ? (
          <footer className="flex flex-col gap-3">
            <label className="text-muted-foreground flex flex-col gap-1.5 text-xs font-medium">
              审批意见{commentRequired ? '（必填）' : '（可选）'}
              <Textarea
                value={comment}
                onChange={(event) => setComment(event.target.value)}
                placeholder="写明通过或驳回依据"
                disabled={busy}
              />
            </label>
            <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy || (commentRequired && !comment.trim())}
              onClick={() => onDecide(approval.id, 'approved', comment.trim())}
              className="bg-primary text-primary-foreground hover:bg-primary/90 rounded-md px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50"
            >
              批准
            </button>
            <button
              type="button"
              disabled={busy || (commentRequired && !comment.trim())}
              onClick={() => onDecide(approval.id, 'rejected', comment.trim())}
              className="border-destructive/40 text-destructive hover:bg-destructive/10 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50"
            >
              驳回
            </button>
            </div>
          </footer>
        ) : (
          <footer className="text-muted-foreground text-xs">
            {assignmentIssue ? '当前审批配置不完整，无法处理' : '等待其他审批人处理'}
          </footer>
        )
      ) : (
        <footer className="text-muted-foreground text-xs">
          由 {displayUserName(userNames, approval.decidedBy)} 于 {approval.decidedAt ? formatDateTime(approval.decidedAt) : '—'} 处理
        </footer>
      )}

      <TraceChainDialog
        traceId={traceId}
        open={traceId !== null}
        onOpenChange={(open) => {
          if (!open) setTraceId(null);
        }}
      />
    </article>
  );
}
