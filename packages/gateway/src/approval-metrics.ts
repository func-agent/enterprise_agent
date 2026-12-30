/** 审批积压指标（/metrics 使用）：待审批数量与最老待审批已等待秒数。 */
export interface ApprovalBacklogStats {
  pending: number;
  oldestCreatedAt?: string;
}

export function oldestPendingAgeSeconds(oldestCreatedAt: string | undefined, nowMs = Date.now()): number {
  if (!oldestCreatedAt) return 0;
  const started = Date.parse(oldestCreatedAt);
  if (!Number.isFinite(started)) return 0;
  return Math.max(0, Math.floor((nowMs - started) / 1000));
}

export function renderApprovalMetrics(stats: ApprovalBacklogStats, nowMs = Date.now()): string[] {
  const pending = Math.max(0, Math.trunc(Number(stats.pending) || 0));
  const age = oldestPendingAgeSeconds(stats.oldestCreatedAt, nowMs);
  return [
    '# HELP eap_approvals_pending 当前待审批（status=pending）工单数',
    '# TYPE eap_approvals_pending gauge',
    `eap_approvals_pending ${pending}`,
    '# HELP eap_approvals_pending_oldest_age_seconds 最老待审批工单已等待秒数（无待审批为 0）',
    '# TYPE eap_approvals_pending_oldest_age_seconds gauge',
    `eap_approvals_pending_oldest_age_seconds ${age}`,
  ];
}
