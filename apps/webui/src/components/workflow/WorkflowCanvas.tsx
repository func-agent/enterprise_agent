/**
 * 工作流画布 —— React Flow 渲染，与编辑器、运行详情共用。
 *
 * 画布只是 DAG 定义的视图：节点 id、边 id 与服务端定义一一对应，
 * 运行时状态通过 `data.status` 贴到节点上（见 applyStepStatus）。
 *
 * 注意 @xyflow/react v13 的类型口径：泛型参数是**节点类型**（不是 data），
 * 变更集合用 `NodeChangeset` / `EdgeChangeset`（不再是数组）。
 */
import { memo, useEffect, useMemo, useRef } from 'react';
import {
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  MiniMap,
  Position,
  ReactFlow,
  useReactFlow,
  type Connection,
  type Edge,
  type EdgeChangeset,
  type Node,
  type NodeChangeset,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { nodeMeta } from '../../workflow/nodeCatalog';
import type { FlowNode, FlowNodeData } from '../../workflow/canvas';
import type { WorkflowStepStatus } from '../../workflow/types';

/** 步骤状态 → 徽标色调。 */
const STATUS_TONE: Record<WorkflowStepStatus, { tone: string; label: string }> = {
  pending: { tone: 'border-border bg-muted text-muted-foreground', label: '未执行' },
  running: { tone: 'border-blue-200 bg-blue-50 text-blue-700', label: '执行中' },
  succeeded: { tone: 'border-emerald-200 bg-emerald-50 text-emerald-700', label: '成功' },
  failed: { tone: 'border-red-200 bg-red-50 text-red-700', label: '失败' },
  skipped: { tone: 'border-border bg-muted text-muted-foreground', label: '已跳过' },
  waiting_approval: { tone: 'border-amber-200 bg-amber-50 text-amber-700', label: '待审批' },
};

/** 节点类型 → 边框色。 */
const TYPE_RING: Record<string, string> = {
  emerald: 'border-emerald-400',
  violet: 'border-violet-400',
  sky: 'border-sky-400',
  amber: 'border-amber-400',
  rose: 'border-rose-400',
  orange: 'border-orange-400',
  indigo: 'border-indigo-400',
  slate: 'border-slate-400',
};

function WorkflowNodeCard({ data, selected }: NodeProps<FlowNode>) {
  const meta = nodeMeta(data.nodeType);
  const status = data.status ? STATUS_TONE[data.status] : undefined;
  const ring = TYPE_RING[meta.tone] ?? TYPE_RING.slate;
  const branches = meta.branches;
  return (
    <div
      className={`bg-card min-w-[11rem] rounded-xl border-2 px-3 py-2 shadow-sm ${ring} ${
        selected ? 'ring-primary/40 ring-2' : ''
      }`}
    >
      {data.nodeType !== 'input' ? (
        <Handle type="target" position={Position.Left} className="!size-2.5 !border-2 !border-white !bg-slate-400" />
      ) : null}
      <div className="flex items-center gap-1.5">
        <span className="text-muted-foreground text-[11px]">{meta.label}</span>
        {status ? (
          <span className={`rounded-full border px-1.5 py-px text-[10px] ${status.tone}`}>{status.label}</span>
        ) : null}
        {data.sideEffectUnknown ? (
          <span className="rounded-full border border-amber-200 bg-amber-50 px-1.5 py-px text-[10px] text-amber-700">
            结果不明
          </span>
        ) : null}
      </div>
      <p className="mt-0.5 truncate text-sm font-medium">{data.label}</p>
      {data.nodeType !== 'output' ? (
        branches.length === 0 ? (
          <Handle type="source" position={Position.Right} className="!size-2.5 !border-2 !border-white !bg-slate-400" />
        ) : (
          branches.map((branch) => (
            <Handle
              key={branch}
              id={branch}
              type="source"
              position={Position.Right}
              className="!size-2.5 !border-2 !border-white !bg-slate-400"
              style={{ top: branch === branches[0] ? '38%' : '72%' }}
            />
          ))
        )
      ) : null}
    </div>
  );
}

const nodeTypes = { workflow: memo(WorkflowNodeCard) };

/**
 * 画布当前是否可见。
 *
 * 控制台页签是「保持挂载 + hidden 隐藏」的：切到别的页签后画布仍在 DOM 里，
 * 只是 display:none。这时按删除键会改到**看不见**的画布上 ——
 * 用户在聊天页按个键，工作流草稿里就少了个节点。
 */
function isVisible(element: HTMLElement | null): boolean {
  if (!element) return false;
  if (element.offsetParent !== null) return true;
  return element.getClientRects().length > 0;
}

/**
 * 画布不可见时清掉选中态。
 *
 * 只做「不可见时不响应」还不够：React Flow 自己的键盘处理挂在 document 上，
 * 它只看「有没有选中节点」，不看画布可见不可见。所以这里在页签切走时
 * 把选中态清空，隐藏画布里就没有可删的东西。
 *
 * 必须渲染在 `<ReactFlow>` **内部** —— v13 的 `useReactFlow()` 要求
 * ReactFlowProvider 祖先，挂在外面会直接抛「not used ReactFlowProvider」。
 */
function HiddenSelectionGuard({ containerRef }: { containerRef: React.RefObject<HTMLDivElement | null> }): null {
  const { setNodes } = useReactFlow();
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const clearIfHidden = (): void => {
      if (isVisible(containerRef.current)) return;
      setNodes((current) => {
        if (!current.some((node) => node.selected)) return current;
        return current.map((node) => (node.selected ? { ...node, selected: false } : node));
      });
    };
    // 页签容器（画布的直接父级）的 class 变化 = 页签切换
    const pane = container.parentElement;
    const observer = new MutationObserver(clearIfHidden);
    if (pane) observer.observe(pane, { attributes: true, attributeFilter: ['class', 'style'] });
    // 兜底：焦点回到页面时也检查一次（用户可能用快捷键直接切页签）
    document.addEventListener('focusin', clearIfHidden);
    return () => {
      observer.disconnect();
      document.removeEventListener('focusin', clearIfHidden);
    };
  }, [containerRef, setNodes]);
  return null;
}

/**
 * Backspace 删除快捷键。
 *
 * React Flow v13 的默认删除键只有 `Backspace` —— Windows / Linux 用户按
 * `Delete` 什么都不会发生（macOS 键盘主键区的「删除」实际发的是 Backspace，
 * 所以只有 macOS 用户觉得顺手）。这里显式把 `Delete` 设为主键，
 * 并额外接管 `Backspace`，两个键都能删。
 */
function DeleteShortcut({ containerRef }: { containerRef: React.RefObject<HTMLDivElement | null> }): null {
  const { deleteElements } = useReactFlow();
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Backspace') return;
      const target = event.target as HTMLElement | null;
      // 输入框 / 富文本里按 Backspace 是正常删字，不能抢
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return;
      }
      // 画布不可见（页签切走）时不响应：别去改用户看不见的那张图
      if (!isVisible(containerRef.current)) return;
      event.preventDefault();
      void deleteElements({});
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [deleteElements, containerRef]);
  return null;
}

/**
 * 节点数量变化后自动贴合视图。
 *
 * 编辑器的草稿是**异步加载**的：先渲染空画布，节点到位后才出现。
 * 只靠 `fitView` 初始属性会对着空画布算缩放，结果是节点堆在视野外 ——
 * 所以这里在节点数量变化时重新贴合一次。
 */
function AutoFit({ nodeCount }: { nodeCount: number }) {
  const { fitView } = useReactFlow();
  useEffect(() => {
    if (nodeCount === 0) return;
    // 等节点量测完成再贴合，否则算出来的缩放不对。
    const timer = window.setTimeout(() => {
      void fitView({ padding: 0.2, maxZoom: 1 });
    }, 80);
    return () => window.clearTimeout(timer);
  }, [nodeCount, fitView]);
  return null;
}

export interface WorkflowCanvasProps {
  nodes: Node<FlowNodeData>[];
  edges: Edge[];
  onNodesChange?: (changes: NodeChangeset<FlowNode>) => void;
  onEdgesChange?: (changes: EdgeChangeset<Edge>) => void;
  onConnect?: (connection: Connection) => void;
  onNodeClick?: (event: React.MouseEvent, node: Node<FlowNodeData>) => void;
  onPaneClick?: () => void;
  /**
   * 删除前的拦截点。
   *
   * 返回 false 取消本次删除；返回 `{nodes, edges}` 只删除给定的那部分
   * （用于「开始/结束节点不可删，但同批选中的其它节点仍要删掉」）。
   */
  onBeforeDelete?: (params: {
    nodes: Node<FlowNodeData>[];
    edges: Edge[];
  }) => Promise<boolean | { nodes: Node<FlowNodeData>[]; edges: Edge[] }>;
  readonly?: boolean;
  fitView?: boolean;
}

export function WorkflowCanvas({
  nodes,
  edges,
  onNodesChange,
  onEdgesChange,
  onConnect,
  onNodeClick,
  onPaneClick,
  onBeforeDelete,
  readonly = false,
  fitView = false,
}: WorkflowCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  /**
   * 只读模式下把节点与边标记为不可删除。
   *
   * 用 `useMemo` 固定引用：每次渲染都重建数组的话，React Flow 内部 store
   * 每次都会收到「新的」节点集合，运行详情页 SSE 高频刷新时会白白重渲染。
   */
  const renderedNodes = useMemo(
    () => (readonly ? nodes.map((node) => ({ ...node, deletable: false })) : nodes),
    [readonly, nodes],
  );
  const renderedEdges = useMemo(
    () => (readonly ? edges.map((edge) => ({ ...edge, deletable: false })) : edges),
    [readonly, edges],
  );
  return (
    <div ref={containerRef} className="h-full w-full">
      <ReactFlow<FlowNode, Edge>
        nodes={renderedNodes}
        edges={renderedEdges}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onConnect={onConnect}
        onNodeClick={onNodeClick}
        onPaneClick={onPaneClick}
        onBeforeDelete={onBeforeDelete}
        deleteKeyCode={readonly ? null : 'Delete'}
        nodesDraggable={!readonly}
        nodesConnectable={!readonly}
        elementsSelectable
        fitView={fitView}
        fitViewOptions={{ padding: 0.2, maxZoom: 1 }}
        minZoom={0.2}
        maxZoom={1.8}
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={18} size={1} className="!bg-transparent" />
        {!readonly ? <Controls showInteractive={false} /> : null}
        <MiniMap pannable zoomable className="!bg-card !border-border" />
        <AutoFit nodeCount={nodes.length} />
        {!readonly ? <DeleteShortcut containerRef={containerRef} /> : null}
        <HiddenSelectionGuard containerRef={containerRef} />
      </ReactFlow>
    </div>
  );
}
