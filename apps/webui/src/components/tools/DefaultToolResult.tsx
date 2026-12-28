import type { ToolCallMessagePartComponent } from "@assistant-ui/react";
import { WrenchIcon } from "lucide-react";
import { stringifyToolValue, toolOutcomeState } from "../../lib/tool-card-utils";
import { ToolCardFrame } from "./ToolCardFrame";

/**
 * Stable fallback renderer for any tool call without a dedicated UI. Keeps
 * unknown tools from producing a broken / red-boxed message part.
 */
export const DefaultToolResult: ToolCallMessagePartComponent = ({
  toolName,
  args,
  result,
  status,
}) => {
  const state = toolOutcomeState(result, status?.type);
  const resultText = result !== undefined ? stringifyToolValue(result) : '';
  const argsText = stringifyToolValue(args);
  const body = resultText || argsText;
  return (
    <ToolCardFrame
      toolName={toolName}
      state={state}
      icon={<WrenchIcon className="size-3.5" aria-hidden="true" />}
      copyText={resultText || undefined}
      meta={resultText && argsText ? '参数与结果可在消息中展开查看' : undefined}
    >
      {body ? (
        <pre className="tool-json max-h-72 overflow-x-auto rounded-md p-2.5 text-xs leading-5 whitespace-pre-wrap break-words">
          {body}
        </pre>
      ) : (
        <p className="text-muted-foreground text-xs">工具正在执行，稍后显示结果…</p>
      )}
    </ToolCardFrame>
  );
};
