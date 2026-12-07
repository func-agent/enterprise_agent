/**
 * 画布映射 —— DAG 定义 ⇄ React Flow 图模型。
 *
 * 关键约定：**服务端 DAG 是执行的唯一依据**，画布只是它的一种视图。
 * 因此：
 * - 节点 id、边 id 与 DAG 完全一致（不做二次编号），保存时原样回传；
 * - `position` 只用于展示，不参与执行语义（见设计文档节点位置约定）；
 * - 分支出口映射为 React Flow 的 sourceHandle（条件节点 true/false、
 *   人工审核节点 approved/rejected），其余节点只有一个出口。
 */
import { MarkerType, type Edge, type Node } from '@xyflow/react';
import { nodeMeta } from './nodeCatalog';
import type { BranchKind, WorkflowDefinition, WorkflowEdge, WorkflowNode, WorkflowStepStatus } from './types';

/** 画布节点附带的数据。 */
export interface FlowNodeData extends Record<string, unknown> {
  nodeType: WorkflowNode['type'];
  label: string;
  /** 运行态：步骤状态（仅运行详情页有值）。 */
  status?: WorkflowStepStatus;
  /** 运行态：结果不明标记。 */
  sideEffectUnknown?: boolean;
  /** 运行态：挂起的审批单 ID。 */
  approvalId?: string;
  /** 运行态：步骤错误码。 */
  errorCode?: string;
}

export type FlowNode = Node<FlowNodeData>;
export type FlowEdge = Edge;

/** 新节点默认落点：从最后一个节点向右下方错开。 */
export function nextNodePosition(nodes: readonly WorkflowNode[]): { x: number; y: number } {
  if (nodes.length === 0) return { x: 80, y: 160 };
  let maxX = 0;
  let maxY = 0;
  for (const node of nodes) {
    const x = node.position?.x ?? 0;
    const y = node.position?.y ?? 0;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { x: maxX + 280, y: maxY + 40 };
}

/** 生成不与现有节点冲突的新节点 id。 */
export function nextNodeId(nodes: readonly WorkflowNode[], type: string): string {
  const used = new Set(nodes.map((node) => node.id));
  const base = type === 'input' ? 'start' : type === 'output' ? 'output' : type;
  if (!used.has(base)) return base;
  let index = 2;
  while (used.has(`${base}-${index}`)) index += 1;
  return `${base}-${index}`;
}

/** 生成边 id：同源同目标不同分支要有区分。 */
export function nextEdgeId(edges: readonly WorkflowEdge[], source: string, target: string, branch?: BranchKind): string {
  const used = new Set(edges.map((edge) => edge.id));
  const base = `edge-${source}-${target}${branch ? `-${branch}` : ''}`;
  if (!used.has(base)) return base;
  let index = 2;
  while (used.has(`${base}-${index}`)) index += 1;
  return `${base}-${index}`;
}

/** 节点在画布上的展示名：优先自定义名，其次类型标签，最后 id。 */
export function displayName(node: WorkflowNode): string {
  const label = typeof node.name === 'string' ? node.name.trim() : '';
  if (label) return label;
  return nodeMeta(node.type).label || node.id;
}

/** DAG → React Flow。 */
export function definitionToFlow(definition: WorkflowDefinition): { nodes: FlowNode[]; edges: FlowEdge[] } {
  const nodes: FlowNode[] = definition.nodes.map((node, index) => {
    return {
      id: node.id,
      type: 'workflow',
      position: node.position ?? { x: 80 + index * 260, y: 140 },
      data: { nodeType: node.type, label: displayName(node) },
      deletable: true,
    };
  });
  const edges: FlowEdge[] = definition.edges.map((edge) => ({
    id: edge.id,
    source: edge.source,
    target: edge.target,
    sourceHandle: edge.branch ?? null,
    label: edge.branch ?? undefined,
    markerEnd: { type: MarkerType.ArrowClosed },
    // 12px = 平台最小字号档（text-xs）。写死 11 会被 Tailwind 类名扫描漏掉，
    // 所以这里必须显式对齐，不能靠全局样式兜底。
    labelStyle: { fontSize: 12 },
  }));
  return { nodes, edges };
}

/** React Flow → DAG（只回写位置与连线，其余配置在表单里改）。 */
export function flowToDefinition(
  definition: WorkflowDefinition,
  flowNodes: readonly FlowNode[],
  flowEdges: readonly FlowEdge[],
): WorkflowDefinition {
  const positionById = new Map<string, { x: number; y: number }>();
  for (const node of flowNodes) {
    positionById.set(node.id, { x: Math.round(node.position.x), y: Math.round(node.position.y) });
  }
  const edges: WorkflowEdge[] = flowEdges.map((edge) => {
    const branch = edge.sourceHandle && edge.sourceHandle !== '' ? (edge.sourceHandle as BranchKind) : undefined;
    const found = definition.edges.find((item) => item.id === edge.id);
    return { id: edge.id, source: edge.source, target: edge.target, ...(branch ? { branch } : {}), ...(found ? {} : {}) };
  });
  return {
    ...definition,
    nodes: definition.nodes.map((node) => {
      const position = positionById.get(node.id);
      return position ? { ...node, position } : node;
    }),
    edges,
  };
}

/** 把运行步骤状态贴到画布节点上（运行详情页用）。 */
export function applyStepStatus(
  nodes: FlowNode[],
  steps: ReadonlyMap<string, { status: WorkflowStepStatus; sideEffectUnknown?: boolean; approvalId?: string; errorCode?: string }>,
): FlowNode[] {
  return nodes.map((node) => {
    const step = steps.get(node.id);
    if (!step) return node;
    return {
      ...node,
      data: {
        ...node.data,
        status: step.status,
        sideEffectUnknown: step.sideEffectUnknown,
        approvalId: step.approvalId,
        errorCode: step.errorCode,
      },
    };
  });
}

/** 判断两个节点之间是否已有一条同分支的边（避免重复连线）。 */
export function hasEdge(edges: readonly WorkflowEdge[], source: string, target: string, branch?: BranchKind): boolean {
  return edges.some((edge) => edge.source === source && edge.target === target && (edge.branch ?? undefined) === branch);
}
