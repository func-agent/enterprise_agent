import type { WorkflowDefinition, WorkflowStepRun } from './types';

function topologicalRanks(definition: WorkflowDefinition | null): Map<string, number> {
  const ranks = new Map<string, number>();
  if (!definition) return ranks;
  const incoming = new Map<string, number>(definition.nodes.map((node) => [node.id, 0]));
  const outgoing = new Map<string, string[]>();
  for (const edge of definition.edges) {
    if (!incoming.has(edge.source) || !incoming.has(edge.target)) continue;
    incoming.set(edge.target, incoming.get(edge.target)! + 1);
    outgoing.set(edge.source, [...(outgoing.get(edge.source) ?? []), edge.target]);
  }
  const queue = definition.nodes.filter((node) => incoming.get(node.id) === 0).map((node) => node.id);
  for (let index = 0; index < queue.length; index += 1) {
    const id = queue[index];
    if (ranks.has(id)) continue;
    ranks.set(id, ranks.size);
    for (const target of outgoing.get(id) ?? []) {
      incoming.set(target, incoming.get(target)! - 1);
      if (incoming.get(target) === 0) queue.push(target);
    }
  }
  return ranks;
}

function timestamp(value: string | undefined): number {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

export function sortWorkflowSteps(
  definition: WorkflowDefinition | null,
  steps: readonly WorkflowStepRun[],
): WorkflowStepRun[] {
  const ranks = topologicalRanks(definition);
  return [...steps].sort((left, right) => {
    const leftStarted = timestamp(left.startedAt);
    const rightStarted = timestamp(right.startedAt);
    if (leftStarted !== rightStarted) return leftStarted - rightStarted;
    const rank = (ranks.get(left.nodeId) ?? Number.MAX_SAFE_INTEGER)
      - (ranks.get(right.nodeId) ?? Number.MAX_SAFE_INTEGER);
    return rank || left.nodeId.localeCompare(right.nodeId);
  });
}
