/**
 * 引用辅助 —— 列出当前节点**可以引用**的上游值。
 *
 * 引用只允许指向 `input.*` 与上游节点的已声明输出字段（见设计文档 R3）。
 * 前端把可引用项列出来给用户选，而不是让用户手写 `$ref` 再等服务端报错。
 */
import type { WorkflowDefinition, WorkflowNode } from './types';

export interface RefChoice {
  ref: string;
  label: string;
}

/** 输入节点的表单字段名（来自工作流的 inputSchema）。 */
export function inputFields(definition: WorkflowDefinition): string[] {
  const properties = definition.inputSchema?.properties ?? {};
  return Object.keys(properties);
}

/**
 * 列出可引用项。
 *
 * - `input.<field>`：工作流输入表单字段；
 * - `nodes.<nodeId>.output.<field>`：上游节点声明的输出字段。
 *
 * 只列出**上游**节点（拓扑序在当前节点之前的），避免引用下游造成死循环。
 */
export function availableRefs(definition: WorkflowDefinition, currentNodeId: string): RefChoice[] {
  const choices: RefChoice[] = [];
  for (const field of inputFields(definition)) {
    choices.push({ ref: `input.${field}`, label: `输入 · ${field}` });
  }
  const upstream = upstreamNodeIds(definition, currentNodeId);
  for (const node of definition.nodes) {
    if (!upstream.has(node.id)) continue;
    for (const field of outputFields(node, definition)) {
      choices.push({ ref: `nodes.${node.id}.output.${field}`, label: `${node.name ?? node.id} · ${field}` });
    }
  }
  return choices;
}

/**
 * 各节点类型的**内置**输出字段。
 *
 * 与服务端 `BUILTIN_OUTPUT_PROPERTIES` 一一对应（见 packages/workflow-core/src/validate.ts）。
 * 前端列出的可引用项必须是服务端认得的，否则用户选了就存不进去。
 */
const BUILTIN_OUTPUT_FIELDS: Partial<Record<WorkflowNode['type'], string[]>> = {
  llm: ['text', 'structured', 'promptTokens', 'completionTokens', 'model', 'traceId'],
  knowledge: ['text', 'sources'],
  tool: ['ok', 'content', 'structured', 'reason', 'traceId'],
  agent: ['content', 'toolCalls', 'traceId'],
};

/**
 * 节点声明的输出字段名。
 *
 * 与服务端 `getEffectiveOutputSchema` 同口径：**内置字段与自定义字段合并**，
 * 不是二选一。只列自定义字段会让内置的 `text` 引用不了，
 * 只列内置字段又会让用户看不到自己声明的字段。
 */
export function outputFields(node: WorkflowNode, definition?: WorkflowDefinition): string[] {
  const fields = new Set<string>();
  // 输入节点的产出就是工作流的输入表单（服务端按 inputSchema 判定）
  if (node.type === 'input' && definition) {
    for (const key of Object.keys(definition.inputSchema?.properties ?? {})) fields.add(key);
  }
  for (const key of BUILTIN_OUTPUT_FIELDS[node.type] ?? []) fields.add(key);
  for (const key of Object.keys(node.outputSchema?.properties ?? {})) fields.add(key);
  return [...fields];
}

/**
 * 上游节点集合 —— 与服务端 `ancestorsOf` 同源：**反向可达**（能到达当前节点的节点）。
 *
 * 不能用「除下游以外的都是上游」这种取补集的写法：
 * 图不连通时（比如某个节点还没连线），取补集会把**旁支**节点也当成上游，
 * 用户就能选到一个服务端会以 `non_upstream_ref` 拒掉的引用。
 */
export function upstreamNodeIds(definition: WorkflowDefinition, currentNodeId: string): Set<string> {
  const incoming = new Map<string, string[]>();
  for (const edge of definition.edges) {
    const list = incoming.get(edge.target) ?? [];
    list.push(edge.source);
    incoming.set(edge.target, list);
  }
  const upstream = new Set<string>();
  const stack = [...(incoming.get(currentNodeId) ?? [])];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (upstream.has(current)) continue;
    upstream.add(current);
    for (const parent of incoming.get(current) ?? []) stack.push(parent);
  }
  return upstream;
}

/** 判断一个值是不是引用对象。 */
export function isRefValue(value: unknown): value is { $ref: string } {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    && typeof (value as { $ref?: unknown }).$ref === 'string';
}

/** 取引用的路径文本（非引用时返回空串）。 */
export function refText(value: unknown): string {
  return isRefValue(value) ? value.$ref : '';
}

/** 把用户输入解析成引用或字面量：空串按字面量空串处理。 */
export function parseTemplateValue(text: string, mode: 'literal' | 'ref'): unknown {
  if (mode === 'ref') return text.trim() ? { $ref: text.trim() } : '';
  return text;
}
