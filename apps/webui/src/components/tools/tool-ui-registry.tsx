import type { ToolCallMessagePartComponent } from "@assistant-ui/react";

import { DefaultToolResult } from "./DefaultToolResult";
import { KnowledgeToolCard } from "./KnowledgeToolCard";

/**
 * Tool-name → renderer registry. Add an entry here to give a specific tool a
 * bespoke UI; everything else falls back to {@link DefaultToolResult}.
 *
 * This mirrors the AgentScope native web UI's `tool-renderers` pattern: known
 * tools get tailored cards, unknown tools render generically (never red-boxed).
 */
export const toolRenderers: Record<string, ToolCallMessagePartComponent> = {
  'knowledge.search': KnowledgeToolCard,
  knowledge_search: KnowledgeToolCard,
};

const KNOWLEDGE_TOOL_PATTERN = /^knowledge[._-]|mcp__knowledge__/i;

export function getToolRenderer(toolName: string): ToolCallMessagePartComponent {
  if (toolRenderers[toolName]) return toolRenderers[toolName];
  if (KNOWLEDGE_TOOL_PATTERN.test(toolName)) return KnowledgeToolCard;
  return DefaultToolResult;
}

/** Components map for `MessagePrimitive.Parts` (`tools` slot). */
export const toolUIComponents = {
  by_name: toolRenderers,
  Fallback: DefaultToolResult,
};
