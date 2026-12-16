import type { WorkflowEdge, WorkflowNode } from './types.js';

/**
 * 稳定拓扑排序。
 *
 * ## 语义
 *
 * - 结果与边的遍历顺序无关（同一条依赖关系图永远给出同一个顺序）；
 * - **同一时刻可执行的节点按定义顺序推进**：作者把节点写在前面，
 *   它就先跑。
 *
 * 为什么强调第二条：两个互不依赖、但都有副作用的节点（先建单、后通知），
 * 顺序颠倒会改变外部系统的终态。纯 FIFO 的 Kahn 算法做不到这一点 ——
 * 它会把「刚就绪的节点」排到「早就绪但定义在后面」的节点后面。
 * 所以就绪集合按**定义下标**取最小者。
 *
 * 存在环或悬空边导致无法覆盖全部节点时返回 null。
 */
export function legacyTopologicalOrder(nodes: WorkflowNode[], edges: WorkflowEdge[]): WorkflowNode[] | null {
  const indegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const node of nodes) indegree.set(node.id, 0);
  for (const edge of edges) {
    if (!indegree.has(edge.source) || !indegree.has(edge.target)) continue;
    indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1);
    const list = outgoing.get(edge.source) ?? [];
    list.push(edge.target);
    outgoing.set(edge.source, list);
  }
  const queue = nodes.filter((node) => (indegree.get(node.id) ?? 0) === 0).map((node) => node.id);
  const order: WorkflowNode[] = [];
  const byId = new Map(nodes.map((node) => [node.id, node]));
  let cursor = 0;
  while (cursor < queue.length) {
    const id = queue[cursor++];
    const node = byId.get(id);
    if (node) order.push(node);
    const nextNodes = [...(outgoing.get(id) ?? [])]
      .sort((left, right) => nodes.findIndex((node) => node.id === left) - nodes.findIndex((node) => node.id === right));
    for (const next of nextNodes) {
      const left = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, left);
      if (left === 0) queue.push(next);
    }
  }
  return order.length === nodes.length ? order : null;
}

export function topologicalOrder(nodes: WorkflowNode[], edges: WorkflowEdge[]): WorkflowNode[] | null {
  const indegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  const index = new Map(nodes.map((node, i) => [node.id, i]));
  for (const node of nodes) indegree.set(node.id, 0);
  for (const edge of edges) {
    if (!indegree.has(edge.source) || !indegree.has(edge.target)) continue;
    indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1);
    const list = outgoing.get(edge.source) ?? [];
    list.push(edge.target);
    outgoing.set(edge.source, list);
  }
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const ready: string[] = nodes
    .filter((node) => (indegree.get(node.id) ?? 0) === 0)
    .map((node) => node.id);
  const takeReady = (): string | undefined => {
    if (ready.length === 0) return undefined;
    let best = 0;
    for (let i = 1; i < ready.length; i += 1) {
      if ((index.get(ready[i]!) ?? 0) < (index.get(ready[best]!) ?? 0)) best = i;
    }
    return ready.splice(best, 1)[0];
  };
  const order: WorkflowNode[] = [];
  for (;;) {
    const id = takeReady();
    if (id === undefined) break;
    const node = byId.get(id);
    if (node) order.push(node);
    for (const next of outgoing.get(id) ?? []) {
      const left = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, left);
      if (left === 0) ready.push(next);
    }
  }
  return order.length === nodes.length ? order : null;
}
