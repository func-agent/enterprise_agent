import { createHash } from 'node:crypto';
import {
  getEffectiveOutputSchema,
  type WorkflowDefinition,
  type WorkflowNode,
} from '@eap/workflow-core';
import { WorkflowHttpError } from './http.js';

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(',')}}`;
  }
  throw new WorkflowHttpError(400, 'invalid_definition', '工作流定义必须是可序列化的 JSON 值');
}

export function workflowChecksum(definition: WorkflowDefinition): string {
  return createHash('sha256').update(canonicalJson(definition)).digest('hex');
}

export function defaultWorkflowDefinition(name: string): WorkflowDefinition {
  return {
    schemaVersion: 1,
    name,
    inputSchema: { type: 'object', properties: {} },
    nodes: [
      { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
      { id: 'done', type: 'output', implVersion: 1, config: { fields: {} } },
    ],
    edges: [{ id: 'edge-start-done', source: 'start', target: 'done' }],
  };
}

export function definitionThroughNode(definition: WorkflowDefinition, nodeId?: string): WorkflowDefinition {
  if (!nodeId) return definition;
  const target = definition.nodes.find((node) => node.id === nodeId);
  if (!target) throw new WorkflowHttpError(404, 'workflow_node_not_found', `调试节点不存在：${nodeId}`);
  const selected = new Set<string>();
  const visit = (id: string) => {
    if (selected.has(id)) return;
    selected.add(id);
    for (const edge of definition.edges) {
      if (edge.target === id) visit(edge.source);
    }
  };
  visit(nodeId);
  const nodes = definition.nodes.filter((node) => selected.has(node.id));
  let output = nodes.find((node) => node.type === 'output');
  if (!output) {
    const fields: Record<string, unknown> = {};
    const schema = getEffectiveOutputSchema(target, definition);
    for (const field of Object.keys(schema?.properties ?? {})) {
      fields[field] = { $ref: `nodes.${target.id}.output.${field}` };
    }
    let id = 'debug-output';
    while (definition.nodes.some((node) => node.id === id)) id = `debug-${id}`;
    output = {
      id,
      type: 'output',
      implVersion: 1,
      name: '调试输出',
      config: { fields },
    } satisfies WorkflowNode;
    nodes.push(output);
  }
  const nodeIds = new Set(nodes.map((node) => node.id));
  const edges = definition.edges.filter((edge) => nodeIds.has(edge.source) && nodeIds.has(edge.target));
  if (target.id !== output.id) {
    edges.push({ id: `debug-edge-${target.id}-${output.id}`, source: target.id, target: output.id });
  }
  return { ...definition, nodes, edges };
}
