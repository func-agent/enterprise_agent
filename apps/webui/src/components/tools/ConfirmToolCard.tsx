import { useMemo, useState } from "react";
import { ShieldAlertIcon } from "lucide-react";

import { Button } from "../ui/button";
import { cn } from "../../lib/utils";

/**
 * A write-tool call awaiting confirmation, as carried by AG-UI interrupt
 * metadata on an assistant message that requires action.
 */
export type ConfirmToolCall = {
  id: string;
  name: string;
  input?: string;
};

export type ConfirmDecision = {
  toolCallId: string;
  confirmed: boolean;
};

export type ConfirmToolCardProps = {
  replyId: string;
  toolCalls: ConfirmToolCall[];
  /** Resolve every awaiting tool call with one approve/reject choice. */
  onResolve: (replyId: string, decisions: ConfirmDecision[]) => void;
  disabled?: boolean;
  className?: string;
};

function formatInput(input?: string): string {
  if (!input) return "";
  try {
    return JSON.stringify(JSON.parse(input), null, 2);
  } catch {
    return input;
  }
}

export function ConfirmToolCard({
  replyId,
  toolCalls,
  onResolve,
  disabled = false,
  className,
}: ConfirmToolCardProps) {
  const [resolved, setResolved] = useState<boolean | null>(null);

  const decisions = useMemo(
    () => (confirmed: boolean): ConfirmDecision[] =>
      toolCalls.map((tc) => ({ toolCallId: tc.id, confirmed })),
    [toolCalls],
  );

  const resolve = (confirmed: boolean) => {
    if (disabled || resolved !== null) return;
    setResolved(confirmed);
    onResolve(replyId, decisions(confirmed));
  };

  return (
    <div
      className={cn(
        "flex flex-col gap-3 rounded-lg border border-warning-border bg-warning-surface/70 p-4 text-sm backdrop-blur-sm",
        className,
      )}
    >
      <div className="flex flex-wrap items-center gap-2 font-medium text-warning">
        <ShieldAlertIcon className="size-4" aria-hidden="true" />
        需要确认写操作
        <span className="border-warning-border bg-background/60 text-warning inline-flex rounded-full border px-2 py-0.5 text-xs font-medium">
          人工审批
        </span>
      </div>

      <ul className="flex flex-col gap-2">
        {toolCalls.map((tc) => (
          <li key={tc.id} className="border-warning-border/50 bg-background/55 rounded-md border p-2.5">
            <div className="font-mono text-xs font-semibold">{tc.name}</div>
            {tc.input ? (
              <pre className="tool-json text-muted-foreground mt-1.5 max-h-56 overflow-x-auto rounded-md p-2 text-xs leading-5 whitespace-pre-wrap break-all">
                {formatInput(tc.input)}
              </pre>
            ) : null}
          </li>
        ))}
      </ul>

      {resolved === null ? (
        <div className="flex gap-2">
          <Button
            size="sm"
            onClick={() => resolve(true)}
            disabled={disabled}
            className="min-h-8"
          >
            批准
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => resolve(false)}
            disabled={disabled}
            className="min-h-8"
          >
            拒绝
          </Button>
        </div>
      ) : (
        <div className="text-muted-foreground text-xs">
          {resolved ? "已批准" : "已拒绝"}
        </div>
      )}
    </div>
  );
}
