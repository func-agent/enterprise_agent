import { useState, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';
import type { ToolVisualState } from '../../lib/tool-card-utils';

const STATUS_LABEL: Record<ToolVisualState, string> = {
  running: '运行中',
  succeeded: '已完成',
  failed: '失败',
};

const STATUS_CLASS: Record<ToolVisualState, string> = {
  running: 'border-primary/35 bg-primary/10 text-primary',
  succeeded: 'border-success-border bg-success-surface text-success',
  failed: 'border-destructive-border bg-destructive-surface text-destructive',
};

export function ToolCardFrame({
  toolName,
  state,
  icon,
  copyText,
  meta,
  children,
}: {
  toolName: string;
  state: ToolVisualState;
  icon: ReactNode;
  copyText?: string;
  meta?: ReactNode;
  children?: ReactNode;
}) {
  const [copied, setCopied] = useState(false);

  const copy = async (): Promise<void> => {
    if (!copyText) return;
    try {
      await navigator.clipboard.writeText(copyText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      /* 剪贴板不可用（非安全上下文）时保持静默 */
    }
  };

  return (
    <div
      data-slot="aui-tool-result"
      data-tool-name={toolName}
      data-state={state}
      className="tool-card relative my-1 rounded-lg p-3 text-sm"
    >
      <div className="flex items-center gap-2">
        <span
          className={`flex size-7 shrink-0 items-center justify-center rounded-md border ${
            state === 'running'
              ? 'border-primary/30 bg-primary/10 text-primary'
              : state === 'failed'
                ? 'border-destructive-border bg-destructive-surface text-destructive'
                : 'border-glass-border bg-secondary text-secondary-foreground'
          }`}
        >
          {icon}
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate font-mono text-xs font-semibold" title={toolName}>{toolName}</p>
          {meta ? <div className="text-muted-foreground mt-0.5 text-xs">{meta}</div> : null}
        </div>
        <span className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium ${STATUS_CLASS[state]}`}>
          {state === 'running' ? <span className="run-status-dot is-live" aria-hidden="true" /> : null}
          {STATUS_LABEL[state]}
        </span>
        {copyText ? (
          <button
            type="button"
            onClick={() => void copy()}
            aria-label={copied ? '已复制工具结果' : '复制工具结果'}
            title="复制结果"
            className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors"
          >
            {copied ? <Check className="text-success size-3.5" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
          </button>
        ) : null}
      </div>
      {children ? <div className="mt-2.5">{children}</div> : null}
    </div>
  );
}
