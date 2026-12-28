import { ShieldCheck } from 'lucide-react';
import type { Approval, Identity } from '../../types';
import { canDecideApproval } from '../../permissions';

export interface PendingApprovalsProps {
  approvals: Approval[];
  identity: Identity;
  deciding: string | null;
  onDecide: (id: string, decision: 'approved' | 'rejected') => void;
}

function argsPreview(args: Record<string, unknown>): string {
  try {
    const text = JSON.stringify(args ?? {});
    if (!text || text === '{}') return '';
    return text.length > 160 ? `${text.slice(0, 160)}…` : text;
  } catch {
    return '';
  }
}

/** 待审批列表 —— 聊天右侧任务动态与审批中心共用同一套卡片样式。 */
export function PendingApprovals({ approvals, identity, deciding, onDecide }: PendingApprovalsProps) {
  return (
    <ul className="flex flex-col gap-2">
      {approvals.map((approval) => {
        const preview = argsPreview(approval.args);
        return (
          <li
            key={approval.id}
            className="border-warning-border/60 bg-background/55 relative overflow-hidden rounded-lg border p-3 shadow-sm"
          >
            <span className="bg-warning pointer-events-none absolute inset-y-0 start-0 w-0.5 opacity-70" aria-hidden="true" />
            <div className="flex items-start gap-2">
              <span className="bg-warning-surface text-warning mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md">
                <ShieldCheck className="size-3.5" aria-hidden="true" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="break-words font-mono text-xs font-semibold">{approval.tool}</p>
                <p className="text-muted-foreground mt-1 text-xs leading-5">
                  {approval.reason || '该操作需要人工确认后继续。'}
                </p>
                {preview ? (
                  <pre className="tool-json text-muted-foreground mt-2 max-h-20 overflow-auto rounded-md p-2 font-mono text-xs whitespace-pre-wrap break-all">
                    {preview}
                  </pre>
                ) : null}
              </div>
            </div>
            <div className="mt-3">
              {canDecideApproval(identity, approval) ? (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={deciding === approval.id}
                    onClick={() => onDecide(approval.id, 'approved')}
                    className="btn btn-primary btn-sm min-h-8"
                  >
                    批准
                  </button>
                  <button
                    type="button"
                    disabled={deciding === approval.id}
                    onClick={() => onDecide(approval.id, 'rejected')}
                    className="btn btn-ghost btn-sm min-h-8"
                  >
                    驳回
                  </button>
                </div>
              ) : (
                <span className="text-muted-foreground text-xs">等待其他审批人处理</span>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
