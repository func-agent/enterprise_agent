/**
 * 工作流编辑器 —— 左节点栏 / 中间画布 / 右侧配置栏。
 *
 * 数据流约定：**定义（definition）是唯一事实来源**，画布只是它的视图。
 * - 表单改配置 → 写回 definition.nodes；
 * - 画布拖拽 / 连线 → 写回 definition.nodes[].position 与 definition.edges；
 * - 保存时整份 definition 提交给服务端，服务端再校验一遍。
 *
 * 这样做的理由：前端画布状态与后端执行语义分离，任何一次保存都不会
 * 把「连线」和「配置」互相覆盖（两者共用一份状态时必然出现这类问题）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  type Connection,
  type EdgeChangeset,
  type NodeChangeset,
} from '@xyflow/react';
import { ArrowLeft, CheckCircle2, Play, Rocket, Save, Send, ShieldCheck, XCircle } from 'lucide-react';
import { ApiError, errorMessage, listApps, type AppOption } from '../api';
import type { Identity } from '../types';
import { canViewAdminPages, isIdentityRestricted } from '../permissions';
import { Badge, ErrorNotice, Loading, NavToggle } from '../components/ui';
import { Input, Textarea } from '../components/ui/input';
import { Select } from '../components/ui/select';
import { useToast } from '../components/Toast';
import { WorkflowCanvas } from '../components/workflow/WorkflowCanvas';
import { VersionHistoryPanel } from '../components/workflow/VersionHistoryPanel';
import { WorkflowTriggersDialog } from '../components/workflow/WorkflowTriggersDialog';
import { AppSelector } from '../components/AppSelector';
import { NodeConfigForm } from '../components/workflow/NodeConfigForm';
import {
  allowsBranch,
  createNode,
  latestImplVersion,
  latestSchemaVersion,
  NODE_TYPES,
  nodeMeta,
} from '../workflow/nodeCatalog';
import {
  definitionToFlow,
  displayName,
  hasEdge,
  nextEdgeId,
  nextNodeId,
  nextNodePosition,
  type FlowEdge,
  type FlowNode,
} from '../workflow/canvas';
import {
  getVersion,
  getWorkflow,
  publish,
  review,
  saveDraft,
  startDebugRun,
  startPublishedRun,
  submitReview,
  validateDefinition,
} from '../workflow/api';
import { useWorkflowResources } from '../workflow/resources';
import { navigateWorkflow, workflowHref } from '../workflow/router';
import { identityDepartmentIds } from '../workflow/departments';
import type {
  BranchKind,
  DefinitionValidation,
  JsonSchema,
  WorkflowDefinition,
  WorkflowNode,
  WorkflowNodeType,
  WorkflowSummary,
  WorkflowVersion,
  WorkflowVisibility,
} from '../workflow/types';

/** 「清空部门归属」选项的哨兵值 —— 不能与真实部门 id 撞车。 */
const CLEAR_DEPT = '__clear__';

/**
 * 构造保存草稿时的 deptId 字段。
 *
 * 省略 = 保留库中原值；空串 = 显式清空。
 * 两种语义服务端不同，混为一谈会让「部门可见」的工作流悄悄失去归属。
 */
function deptIdPayload(deptId: string, clearDept: boolean): { deptId?: string } {
  if (clearDept) return { deptId: '' };
  return deptId ? { deptId } : {};
}

/**
 * 空定义 —— 与服务端 `defaultWorkflowDefinition` 同构（无草稿版本时使用）。
 *
 * schemaVersion 与 implVersion 都取服务端支持列表，不再写死 1：
 * 服务端升版本后前端仍写 1 的话，这份空定义一存就会被判为不支持的版本。
 */
function emptyDefinition(name: string): WorkflowDefinition {
  return {
    schemaVersion: latestSchemaVersion(),
    name,
    inputSchema: { type: 'object', properties: {} },
    nodes: [
      { id: 'start', type: 'input', implVersion: latestImplVersion('input'), config: { fields: [] } },
      { id: 'done', type: 'output', implVersion: latestImplVersion('output'), config: { fields: {} } },
    ],
    edges: [{ id: 'edge-start-done', source: 'start', target: 'done' }],
  };
}

/** 从 source 出发能否走到 target（用于连线时的环检测）。 */
function hasPath(edges: readonly { source: string; target: string }[], from: string, to: string): boolean {
  const visited = new Set<string>();
  const stack = [from];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === to) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    for (const edge of edges) {
      if (edge.source === current) stack.push(edge.target);
    }
  }
  return false;
}

/**
 * 读取一个版本；**404 表示当前身份看不到它**，返回 null 而不是抛错。
 *
 * 为什么不能把 404 当错误：草稿版本只对属主与管理员可见，
 * 普通用户打开一个已发布的（租户可见的）工作流时，草稿版本必然 404。
 * 抛错会让整个页面变成「无法打开工作流」—— 已发布的工作流就此用不了。
 */
async function loadVersionSafe(
  workflowId: string,
  version: number | undefined,
  signal?: AbortSignal,
): Promise<WorkflowVersion | null> {
  if (!version) return null;
  try {
    return await getVersion(workflowId, version, signal);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

export interface WorkflowEditorPageProps {
  workflowId: string;
  identity: Identity;
  onUnauthorized: () => void;
}

export function WorkflowEditorPage({
  workflowId,
  identity,
  onUnauthorized,
}: WorkflowEditorPageProps) {
  const toast = useToast();
  const { tools, models } = useWorkflowResources(onUnauthorized);

  const [summary, setSummary] = useState<WorkflowSummary | null>(null);
  // 应用上下文：决定节点技能下拉能看到哪些技能，并在发起运行/调试时随请求下发。
  const [apps, setApps] = useState<AppOption[]>([]);
  const [appsLoading, setAppsLoading] = useState(false);
  const [appId, setAppId] = useState<string>(() => {
    try {
      return window.localStorage.getItem('eap-workflow-app-id') ?? '';
    } catch {
      return '';
    }
  });
  const [definition, setDefinition] = useState<WorkflowDefinition | null>(null);
  /** 当前草稿版本（含状态与作者）——审核、送审、发布都按它判定。 */
  const [draftVersion, setDraftVersion] = useState<WorkflowVersion | null>(null);
  /** 最新已发布版本 —— 正式运行跑的是它。 */
  const [publishedVersion, setPublishedVersion] = useState<WorkflowVersion | null>(null);
  const [flowNodes, setFlowNodes] = useState<FlowNode[]>([]);
  const [flowEdges, setFlowEdges] = useState<FlowEdge[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [visibility, setVisibility] = useState<WorkflowVisibility>('private');
  const [deptId, setDeptId] = useState('');
  /**
   * 是否显式清空部门归属。
   *
   * 两种「没有部门」必须分开：
   * - 省略 deptId 字段 = 保留库中原值（服务端口径，见设计文档 14.1）；
   * - deptId 传空串 = 显式清空（部门可见时服务端会拒）。
   * 只有一个下拉框时靠哨兵值区分。
   */
  const [clearDept, setClearDept] = useState(false);

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const [validation, setValidation] = useState<DefinitionValidation | null>(null);
  const [triggersOpen, setTriggersOpen] = useState(false);

  const isAdmin = canViewAdminPages(identity);
  const restricted = isIdentityRestricted(identity);
  /** 是否是这张工作流的属主 —— 调试运行只有属主能发起。 */
  const isOwner = summary?.ownerId === identity.user_id;
  /** 草稿在审核中：服务端锁定草稿，此时任何改动都存不进去。 */
  const draftLocked = draftVersion?.status === 'in_review';
  /**
   * 能不能改这张图。
   *
   * - 草稿不可见（非属主且非管理员）→ 只能看已发布版本；
   * - 草稿在审核中 → 锁定；
   * - 受限身份只读；
   * - 其余要求属主或管理员（与服务端 PUT /draft 的口径一致）。
   */
  const canEdit = !restricted && Boolean(draftVersion) && !draftLocked && (isOwner || isAdmin);
  const editingDisabled = !canEdit || busy !== null;
  /** 当前展示的是已发布版本（草稿看不见）——整页只读。 */
  const viewingPublished = !draftVersion && Boolean(publishedVersion);
  /** 送审：服务端要求版本是 draft，且「自己维护的草稿的管理员」要走直接发布。 */
  const canSubmitReview = canEdit && draftVersion?.status === 'draft' && !(isAdmin && isOwner);
  /** 直接发布：管理员 + 自己维护的草稿 + 版本状态 draft。 */
  const canPublish = isAdmin && isOwner && draftVersion?.status === 'draft';
  /** 审核：管理员 + 版本在审 + 审核人不是作者也不是最后改动人（服务端禁止自审）。 */
  const canReview =
    isAdmin &&
    draftVersion?.status === 'in_review' &&
    draftVersion.createdBy !== identity.user_id &&
    draftVersion.lastModifiedBy !== identity.user_id;
  /** 调试运行：只有已确认身份的属主能调试，且版本必须是 draft / rejected。 */
  const canDebug =
    !restricted && isOwner && (draftVersion?.status === 'draft' || draftVersion?.status === 'rejected');
  /**
   * 正式运行的可用条件 —— 逐条对齐服务端 `POST /:id/runs` 的前置检查：
   * 能打开本页说明「可见」已满足；剩下三条缺一条按钮就必须置灰：
   *   1. 身份属性已确认（受限身份会被服务端拒）；
   *   2. 存在已发布版本（正式运行只跑 published 版本）；
   *   3. 工作流未停用（`disabledAt` 为空，停用期间服务端返回 409 workflow_disabled）。
   * 不满足时把原因写进按钮 `title`，让人知道为什么点不了。
   */
  const runPublishedBlockedReason =
    restricted
      ? '身份属性未确认，暂不能正式运行'
      : !publishedVersion || publishedVersion.status !== 'published'
        ? '尚未发布：先发布一个版本才能正式运行'
        : summary?.disabledAt
          ? '工作流已停用，启用后才能正式运行'
          : null;
  const canRunPublished = runPublishedBlockedReason === null;
  /** 停用期间调试运行同样会被服务端拒（409 workflow_disabled），按钮一并置灰。 */
  const debugRunBlockedReason = summary?.disabledAt ? '工作流已停用，启用后才能调试' : null;

  /**
   * 最新定义的引用 —— 自动校验要用**当前**定义，
   * 而定时器回调捕获的是它创建那一刻的闭包。
   */
  const definitionRef = useRef<WorkflowDefinition | null>(null);
  definitionRef.current = definition;
  const nameRef = useRef('');
  nameRef.current = name;
  const validateTimer = useRef<number | null>(null);
  /**
   * 校验请求序号 —— 自动校验是节流后**并发**发出的，
   * 先发的请求可能后到，没有序号守卫就会用旧结果覆盖新结果，
   * 右侧面板显示过期问题（verifier 复核发现 10）。
   */
  const validateSeq = useRef(0);
  const workflowIdRef = useRef(workflowId);
  workflowIdRef.current = workflowId;

  /* ---------------- 加载工作流与草稿 ---------------- */

  useEffect(() => {
    let cancelled = false;
    setAppsLoading(true);
    void listApps()
      .then((items) => {
        if (!cancelled) setApps(items);
      })
      .catch(() => {
        /* 应用列表拉不到不阻塞编辑 —— 只是没有应用上下文可选。 */
      })
      .finally(() => {
        if (!cancelled) setAppsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const selectApp = useCallback((nextAppId: string): void => {
    setAppId(nextAppId);
    try {
      if (nextAppId) window.localStorage.setItem('eap-workflow-app-id', nextAppId);
      else window.localStorage.removeItem('eap-workflow-app-id');
    } catch {
      /* 存不了就只在内存里生效。 */
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setSummary(null);
    setDefinition(null);
    setDraftVersion(null);
    setPublishedVersion(null);
    setFlowNodes([]);
    setFlowEdges([]);
    setSelectedId(null);
    setValidation(null);
    dirtyRef.current = false;
    setDirty(false);
    void (async () => {
      try {
        const workflow = await getWorkflow(workflowId, controller.signal);
        setSummary(workflow);
        setName(workflow.name);
        setDescription(workflow.description ?? '');
        setVisibility(workflow.visibility);
        setDeptId(workflow.deptId ?? '');
        setClearDept(false);
        // 草稿版本对非属主不可见（服务端只放 published 版本与属主自己的草稿）。
        // 读不到草稿就回退到已发布版本只读展示，而不是让整页报错。
        const [draft, published] = await Promise.all([
          loadVersionSafe(workflowId, workflow.currentDraftVersion, controller.signal),
          loadVersionSafe(workflowId, workflow.latestPublishedVersion, controller.signal),
        ]);
        setDraftVersion(draft);
        setPublishedVersion(published);
        const view = draft?.definition ?? published?.definition ?? emptyDefinition(workflow.name);
        setDefinition(view);
        const flow = definitionToFlow(view);
        setFlowNodes(flow.nodes);
        setFlowEdges(flow.edges);
      } catch (err) {
        if (controller.signal.aborted) return;
        if (err instanceof ApiError && err.status === 401) {
          onUnauthorized();
          return;
        }
        setError(errorMessage(err));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [workflowId, onUnauthorized]);

  useEffect(() => {
    if (!dirty) return;
    const message = '当前工作流有未保存的改动，确定离开吗？';
    const beforeUnload = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
      event.returnValue = message;
    };
    const hashGuard = (): void => {
      const current = workflowHref({ kind: 'editor', workflowId });
      if (window.location.hash === current || !dirtyRef.current) return;
      if (window.confirm(message)) {
        dirtyRef.current = false;
        setDirty(false);
        return;
      }
      window.location.hash = current;
    };
    window.addEventListener('beforeunload', beforeUnload);
    window.addEventListener('hashchange', hashGuard);
    return () => {
      window.removeEventListener('beforeunload', beforeUnload);
      window.removeEventListener('hashchange', hashGuard);
    };
  }, [dirty, workflowId]);

  const selectedNode = useMemo(
    () => (definition?.nodes.find((node) => node.id === selectedId) ?? null),
    [definition, selectedId],
  );

  /** 用定义重建画布 —— 增删节点或连线后调用。 */
  const rebuildFlow = useCallback((next: WorkflowDefinition): void => {
    const flow = definitionToFlow(next);
    setFlowNodes(flow.nodes);
    setFlowEdges(flow.edges);
  }, []);

  /**
   * 结构改动后自动校验一次（节流 800ms）。
   *
   * 为什么要自动：**草稿保存带结构校验**，不合法就存不进去。
   * 如果只在「保存」后才看问题，用户会反复撞墙却不知道错在哪。
   * 校验规则只以服务端为准 —— 前端不复制一份规则，只做节流后的**请求**。
   */
  const scheduleValidate = useCallback((): void => {
    if (validateTimer.current !== null) window.clearTimeout(validateTimer.current);
    validateTimer.current = window.setTimeout(() => {
      validateTimer.current = null;
      const current = definitionRef.current;
      if (!current) return;
      const seq = ++validateSeq.current;
      void validateDefinition(workflowIdRef.current, { ...current, name: nameRef.current })
        .then((result) => {
          // 只有最后一次请求的结果算数：旧响应晚到也不能覆盖新结论。
          if (seq !== validateSeq.current) return;
          setValidation(result);
        })
        .catch(() => {
          /* 校验失败不打扰用户：保存时还会再报一次 */
        });
    }, 800);
  }, []);

  useEffect(() => () => {
    if (validateTimer.current !== null) window.clearTimeout(validateTimer.current);
  }, []);

  const patchDefinition = useCallback((next: WorkflowDefinition): void => {
    setDefinition(next);
    setDirty(true);
    scheduleValidate();
  }, [scheduleValidate]);

  /* ---------------- 节点增删改 ---------------- */
  const addNode = useCallback(
    (type: WorkflowNodeType): void => {
      if (!definition) return;
      // 输入节点与输出节点各**恰好一个**（服务端硬约束）。
      // 前端先拦一道：等服务端拒了再改，用户要白白改一轮。
      if (type === 'input' || type === 'output') {
        const exists = definition.nodes.some((node) => node.type === type);
        if (exists) {
          toast.push(
            type === 'input' ? '流程只能有一个「开始」节点' : '流程只能有一个「结束」节点',
            'warning',
          );
          return;
        }
      }
      const id = nextNodeId(definition.nodes, type);
      // 默认配置里的引用要指向真实存在的输入字段，否则新建即被服务端拒。
      const inputFields = Object.keys(definition.inputSchema?.properties ?? {});
      const node = createNode(type, id, nextNodePosition(definition.nodes), { inputFields });
      const next: WorkflowDefinition = { ...definition, nodes: [...definition.nodes, node] };
      patchDefinition(next);
      rebuildFlow(next);
      setSelectedId(id);
    },
    [definition, patchDefinition, rebuildFlow, toast],
  );

  const removeNode = useCallback(
    (nodeId: string): void => {
      if (!definition) return;
      const node = definition.nodes.find((item) => item.id === nodeId);
      if (!node) return;
      if (node.type === 'input' || node.type === 'output') {
        toast.push('开始与结束节点不可删除（流程必须有且只有一个）', 'warning');
        return;
      }
      const next: WorkflowDefinition = {
        ...definition,
        nodes: definition.nodes.filter((item) => item.id !== nodeId),
        edges: definition.edges.filter((edge) => edge.source !== nodeId && edge.target !== nodeId),
      };
      patchDefinition(next);
      rebuildFlow(next);
      setSelectedId(null);
    },
    [definition, patchDefinition, rebuildFlow, toast],
  );

  const updateNode = useCallback(
    (node: WorkflowNode): void => {
      // 函数式更新：基于**最新**定义改节点，避免与同一次交互里的其它改动互相覆盖
      // （例如输入节点既要改 inputSchema 又要改自己的 config）。
      setDefinition((prev) =>
        prev ? { ...prev, nodes: prev.nodes.map((item) => (item.id === node.id ? node : item)) } : prev,
      );
      setDirty(true);
      // 节点显示名变了要同步到画布，否则画布上还是旧名字。
      setFlowNodes((nodes) =>
        nodes.map((item) => (item.id === node.id ? { ...item, data: { ...item.data, label: displayName(node) } } : item)),
      );
      scheduleValidate();
    },
    [scheduleValidate],
  );

  /**
   * 删除前的拦截 —— 开始 / 结束节点不可删。
   *
   * 放在 React Flow 的 `onBeforeDelete` 而不是变更回调里：
   * 删除键、实例方法 deleteElements 等所有删除路径都走这个闸口，
   * 在变更回调里挑拣 remove 变更则要靠对象引用，不可靠。
   *
   * 拦的是**受保护的那几个**，不是整批：多选时把开始节点和普通节点一起删掉，
   * 整批拒绝会让普通节点也删不掉。返回子集 = 只删可删的部分。
   */
  const beforeDelete = useCallback(
    async ({
      nodes: removed,
      edges: removedEdges,
    }: {
      nodes: FlowNode[];
      edges: FlowEdge[];
    }): Promise<boolean | { nodes: FlowNode[]; edges: FlowEdge[] }> => {
      const protectedIds = new Set(
        (definition?.nodes ?? [])
          .filter((node) => node.type === 'input' || node.type === 'output')
          .map((node) => node.id),
      );
      const deletable = removed.filter((node) => !protectedIds.has(node.id));
      if (deletable.length === removed.length) return true;
      toast.push('开始与结束节点不可删除（流程必须有且只有一个），其余选中节点已删除', 'warning');
      // removedEdges 也包含受保护节点的关联边；只删除与普通被删节点相连、
      // 或用户显式选中的边，避免多选时把开始 → 结束的边一并误删。
      const deletableIds = new Set(deletable.map((node) => node.id));
      return {
        nodes: deletable,
        edges: removedEdges.filter((edge) =>
          deletableIds.has(edge.source) || deletableIds.has(edge.target) || edge.selected),
      };
    },
    [definition, toast],
  );

  /* ---------------- 画布交互 ---------------- */
  const handleNodesChange = useCallback(
    (changes: NodeChangeset<FlowNode>): void => {
      if (!definition) {
        setFlowNodes((nodes) => changes.applyTo(nodes));
        return;
      }

      // 开始 / 结束节点不可删（流程必须有且只有一个）。
      // 这里不依赖 changeset 的 remove()（它按对象引用摘除，对外部构造的变更集不可靠），
      // 而是在应用变更后按**原顺序**把受保护节点补回去。
      const protectedIds = new Set(
        definition.nodes.filter((node) => node.type === 'input' || node.type === 'output').map((node) => node.id),
      );
      const removed = changes.getByType('remove');
      const blocked = removed.filter((change) => protectedIds.has(change.id));
      setFlowNodes((nodes) => {
        const applied = changes.applyTo(nodes);
        if (blocked.length === 0) return applied;
        // 受保护节点回到原位置，删除结果保持不变
        return nodes.filter((node) => applied.some((item) => item.id === node.id) || protectedIds.has(node.id));
      });
      if (blocked.length > 0) {
        toast.push('开始与结束节点不可删除（流程必须有且只有一个）', 'warning');
      }

      // 删除节点：同时摘掉挂在它上面的边
      const removable = removed.filter((change) => !protectedIds.has(change.id));
      if (removable.length > 0) {
        const removedIds = new Set(removable.map((change) => change.id));
        setDefinition((prev) =>
          prev
            ? {
                ...prev,
                nodes: prev.nodes.filter((node) => !removedIds.has(node.id)),
                edges: prev.edges.filter((edge) => !removedIds.has(edge.source) && !removedIds.has(edge.target)),
              }
            : prev,
        );
        setDirty(true);
        setFlowEdges((edges) => edges.filter((edge) => !removedIds.has(edge.source) && !removedIds.has(edge.target)));
        setSelectedId((current) => (current && removedIds.has(current) ? null : current));
        scheduleValidate();
        return;
      }

      // 拖拽结束（dragging === false）才把坐标写回定义 —— 拖拽过程中的中间值不落库
      const settled = changes
        .getByType('position')
        .filter((change) => change.dragging === false && change.position !== undefined);
      if (settled.length === 0) return;
      const positions = new Map(settled.map((change) => [change.id, change.position!]));
      setDefinition((prev) =>
        prev
          ? {
              ...prev,
              nodes: prev.nodes.map((node) => {
                const position = positions.get(node.id);
                return position
                  ? { ...node, position: { x: Math.round(position.x), y: Math.round(position.y) } }
                  : node;
              }),
            }
          : prev,
      );
      setDirty(true);
    },
    [definition, toast, scheduleValidate],
  );

  const handleEdgesChange = useCallback(
    (changes: EdgeChangeset<FlowEdge>): void => {
      setFlowEdges((edges) => changes.applyTo(edges));
      if (!definition) return;
      const removed = changes.getByType('remove');
      if (removed.length === 0) return;
      const removedIds = new Set(removed.map((change) => change.id));
      setDefinition((prev) =>
        prev ? { ...prev, edges: prev.edges.filter((edge) => !removedIds.has(edge.id)) } : prev,
      );
      setDirty(true);
      scheduleValidate();
    },
    [definition, scheduleValidate],
  );

  const handleConnect = useCallback(
    (connection: Connection): void => {
      if (!definition) return;
      const source = connection.source;
      const target = connection.target;
      if (!source || !target) return;
      if (source === target) {
        toast.push('不允许节点自连', 'warning');
        return;
      }
      const sourceNode = definition.nodes.find((node) => node.id === source);
      const targetNode = definition.nodes.find((node) => node.id === target);
      if (!sourceNode || !targetNode) return;
      if (sourceNode.type === 'output' || targetNode.type === 'input') {
        toast.push('开始节点不能作为目标，结束节点不能作为起点', 'warning');
        return;
      }
      const branch = connection.sourceHandle ? (connection.sourceHandle as BranchKind) : undefined;
      if (branch && !allowsBranch(sourceNode.type, branch)) {
        toast.push(`${nodeMeta(sourceNode.type).label} 节点没有「${branch}」出口`, 'warning');
        return;
      }
      if (hasEdge(definition.edges, source, target, branch)) {
        toast.push('这条连线已经存在', 'warning');
        return;
      }
      if (hasPath(definition.edges, target, source)) {
        toast.push('这样连会形成循环，工作流必须是 DAG', 'warning');
        return;
      }
      const id = nextEdgeId(definition.edges, source, target, branch);
      const next: WorkflowDefinition = {
        ...definition,
        edges: [...definition.edges, { id, source, target, ...(branch ? { branch } : {}) }],
      };
      patchDefinition(next);
      rebuildFlow(next);
    },
    [definition, patchDefinition, rebuildFlow, toast],
  );

  /* ---------------- 顶部动作 ---------------- */
  const save = useCallback(async (): Promise<void> => {
    if (!definition || busy) return;
    setBusy('save');
    setError(null);
    setNotice(null);
    try {
      const version = await saveDraft(workflowId, {
        definition: { ...definition, name },
        name,
        // 描述必须**显式发字符串**：省略字段在服务端是「保留原值」，
        // 用 undefined 表达清空会导致删不掉描述。
        description: description.trim(),
        visibility,
        // 省略 deptId = 保留库中原值；给空串 = 显式清空（部门可见时会被拒）。
        ...(deptIdPayload(deptId, clearDept)),
      });
      dirtyRef.current = false;
      setDirty(false);
      setDraftVersion(version);
      setValidation(null);
      setSummary((current) =>
        current ? {
          ...current,
          name,
          description: description.trim(),
          visibility,
          deptId: clearDept ? undefined : deptId || current.deptId,
          currentDraftVersion: version.version,
        } : current,
      );
      setNotice(`草稿已保存（版本 v${version.version}）`);
      toast.push('草稿已保存', 'success');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setError(errorMessage(err));
      // 保存被结构校验拒了 → 立刻拉一次校验结果，把问题逐条摆到右侧面板，
      // 否则用户只看到一句「校验失败」，还得自己猜是哪个节点没连上。
      try {
        const seq = ++validateSeq.current;
        const result = await validateDefinition(workflowId, { ...definition, name });
        if (seq === validateSeq.current) setValidation(result);
      } catch {
        /* 校验拉不到就算了，错误提示里已经有服务端给的明细 */
      }
    } finally {
      setBusy(null);
    }
  }, [definition, busy, name, description, visibility, deptId, clearDept, workflowId, onUnauthorized, toast]);

  const runValidate = useCallback(async (): Promise<void> => {
    if (!definition || busy) return;
    setBusy('validate');
    setError(null);
    try {
      const seq = ++validateSeq.current;
      const result = await validateDefinition(workflowId, { ...definition, name });
      if (seq !== validateSeq.current) return;
      setValidation(result);
      if (result.ok) toast.push('校验通过', 'success');
      else toast.push(`发现 ${result.issues.length} 个问题`, 'warning');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }, [definition, busy, workflowId, name, onUnauthorized, toast]);

  const doSubmitReview = useCallback(async (): Promise<void> => {
    if (busy || dirty) return;
    setBusy('review');
    setError(null);
    try {
      const version = await submitReview(workflowId);
      // 版本状态变了：草稿进入「审核中」，画布要立刻转只读。
      setDraftVersion(version);
      toast.push('已提交审核，等待管理员处理', 'success');
      // 送审后草稿被锁定（服务端 workflow_review_locked），继续编辑会存不进去 —— 说清楚
      setNotice('已送审，等待管理员审核结论；审核期间草稿锁定，不能再修改。');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }, [busy, dirty, workflowId, onUnauthorized, toast]);

  /**
   * 审核草稿 —— 管理员对「审核中」的版本给出结论。
   *
   * 这一步以前**没有界面入口**：送审之后版本停在 in_review，
   * 直接发布接口只接受 draft 状态，于是非管理员送审的流程永远发布不出去。
   */
  const doReview = useCallback(
    async (decision: 'approved' | 'rejected', comment: string): Promise<void> => {
      if (busy) return;
      setBusy('review');
      setError(null);
      try {
        const version = await review(workflowId, decision, comment);
        setDraftVersion(version);
        if (decision === 'approved') {
          // 审核通过 = 发布：已发布版本号要跟着更新，正式运行才跑得到这一版。
          setPublishedVersion(version);
          setSummary((current) =>
            current ? { ...current, latestPublishedVersion: version.version } : current,
          );
          toast.push(`审核通过，已发布 v${version.version}`, 'success');
          setNotice(`审核通过，版本 v${version.version} 已发布。`);
        } else {
          toast.push('已驳回，草稿回到可编辑状态', 'success');
          setNotice('已驳回：草稿可以继续修改，修改后重新送审。');
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          onUnauthorized();
          return;
        }
        setError(errorMessage(err));
      } finally {
        setBusy(null);
      }
    },
    [busy, workflowId, onUnauthorized, toast],
  );

  const doPublish = useCallback(async (): Promise<void> => {
    if (busy || dirty) return;
    setBusy('publish');
    setError(null);
    try {
      const version = await publish(workflowId);
      // 发布后这一版状态变成 published：它同时是「当前草稿版本」和「已发布版本」。
      setDraftVersion(version);
      setPublishedVersion(version);
      setSummary((current) =>
        current ? { ...current, latestPublishedVersion: version.version } : current,
      );
      toast.push(`已发布（版本 v${version.version}）`, 'success');
      setNotice(`已发布 v${version.version}。继续修改会另存为新草稿版本。`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }, [busy, dirty, workflowId, onUnauthorized, toast]);

  const startDebug = useCallback(
    async (input: Record<string, unknown>, nodeId?: string, mockOutputs?: Record<string, Record<string, unknown>>): Promise<void> => {
      if (!definition || busy) return;
      setBusy('debug');
      setError(null);
      try {
        // 调试跑的是**草稿**，必须先落库 —— 否则服务端跑的还是旧定义。
        const version = await saveDraft(workflowId, {
          definition: { ...definition, name },
          name,
          // 同上：描述清空要显式发空串，省略等于「保留原值」。
          description: description.trim(),
          visibility,
          ...(deptIdPayload(deptId, clearDept)),
        });
        dirtyRef.current = false;
        setDirty(false);
        setDraftVersion(version);
        setSummary((current) =>
          current ? {
            ...current,
            name,
            description: description.trim(),
            visibility,
            deptId: clearDept ? undefined : deptId || current.deptId,
            currentDraftVersion: version.version,
          } : current,
        );
        const run = await startDebugRun(workflowId, {
          input,
          ...(appId ? { appId } : {}),
          ...(nodeId ? { nodeId } : {}),
          ...(mockOutputs ? { mockOutputs } : {}),
        });
        toast.push('调试运行已启动', 'success');
        navigateWorkflow({ kind: 'run', workflowId, runId: run.id });
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          onUnauthorized();
          return;
        }
        setError(errorMessage(err));
      } finally {
        setBusy(null);
      }
    },
    [definition, busy, workflowId, name, description, visibility, deptId, clearDept, appId, onUnauthorized, toast],
  );

  /**
   * 正式运行 —— 跑**已发布版本**。
   *
   * 与调试的区别是致命的：调试只有属主能发起，跑的是草稿；
   * 正式运行跑的是 published 版本，任何看得见这个工作流的人都能发起。
   * 没有这个入口，发布出去的工作流对普通用户等于不存在。
   */
  const startPublished = useCallback(
    async (input: Record<string, unknown>): Promise<void> => {
      if (!publishedVersion || busy) return;
      setBusy('run');
      setError(null);
      try {
        const run = await startPublishedRun(workflowId, {
          input,
          ...(appId ? { appId } : {}),
          version: publishedVersion.version,
        });
        toast.push('正式运行已启动', 'success');
        navigateWorkflow({ kind: 'run', workflowId, runId: run.id });
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          onUnauthorized();
          return;
        }
        setError(errorMessage(err));
      } finally {
        setBusy(null);
      }
    },
    [publishedVersion, busy, workflowId, appId, onUnauthorized, toast],
  );

  /* ---------------- 渲染 ---------------- */
  if (loading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loading text="正在加载工作流…" />
      </div>
    );
  }

  if (!definition) {
    return (
      <div className="p-4">
        <ErrorNotice title="无法打开工作流" message={error ?? '工作流不存在或没有访问权限'} />
        <button type="button" className="btn btn-ghost mt-3" onClick={() => navigateWorkflow({ kind: 'list' })}>
          返回列表
        </button>
      </div>
    );
  }

  const inputProperties = definition.inputSchema?.properties ?? {};
  const inputFieldNames = Object.keys(inputProperties);
  const inputRequired = definition.inputSchema?.required ?? [];
  // 正式运行的输入表单按**已发布版本**的 inputSchema 生成 ——
  // 草稿改了字段但没发布时，拿草稿的字段去喂已发布版本会被服务端判 invalid_input。
  const publishedInputProperties = publishedVersion?.definition.inputSchema?.properties ?? {};
  const publishedInputFieldNames = Object.keys(publishedInputProperties);
  const publishedInputRequired = publishedVersion?.definition.inputSchema?.required ?? [];
  const deptOptions = Array.from(
    new Set([...identityDepartmentIds(identity), summary?.deptId ?? ''].filter((item) => item.length > 0)),
  );

  return (
    <div className="page-gutter mx-auto flex h-full min-h-0 w-full max-w-[90rem] flex-col px-4 py-5 sm:px-6 lg:px-8">
      <div className="glass-panel flex h-full min-h-0 flex-col overflow-hidden rounded-lg border">
      {/* ---------- 顶部操作栏 ---------- */}
      <header className="border-border flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2">
        <NavToggle />
        {/* 页面标题是可编辑输入框，不是标题元素 —— 用一个仅供读屏器使用的 h1
            补上页面级标题，右侧分区（h2）才有正确的上级。 */}
        <h1 className="sr-only">{name || '工作流编辑器'}</h1>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          title="返回工作流列表"
          onClick={() => navigateWorkflow({ kind: 'list' })}
        >
          <ArrowLeft className="size-3.5" aria-hidden="true" />
          列表
        </button>
        <Input
          className="h-8 w-56 px-2"
          value={name}
          maxLength={200}
          aria-label="工作流名称"
          disabled={editingDisabled}
          onChange={(event) => {
            setName(event.target.value);
            setDirty(true);
          }}
        />
        {summary?.currentDraftVersion ? <Badge tone="primary">草稿 v{summary.currentDraftVersion}</Badge> : null}
        {summary?.latestPublishedVersion ? (
          <Badge tone="success">已发布 v{summary.latestPublishedVersion}</Badge>
        ) : null}
        {draftVersion?.status === 'in_review' ? <Badge tone="warning">审核中</Badge> : null}
        {draftVersion?.status === 'rejected' ? <Badge tone="warning">已驳回</Badge> : null}
        {summary?.disabledAt ? <Badge tone="warning">已停用</Badge> : null}
        {dirty ? <Badge tone="warning">有未保存的改动</Badge> : null}

        <div className="ml-auto flex flex-wrap items-center gap-2">
          {!restricted ? (
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={() => void runValidate()}>
              <CheckCircle2 className="size-3.5" aria-hidden="true" />
              {busy === 'validate' ? '校验中…' : '校验'}
            </button>
          ) : null}
          {canEdit ? (
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={() => void save()}>
              <Save className="size-3.5" aria-hidden="true" />
              {busy === 'save' ? '保存中…' : '保存草稿'}
            </button>
          ) : null}
          {/* 送审只对「草稿状态是 draft 且不是自己维护的草稿的管理员」开放 —— 服务端 otherwise 直接拒。 */}
          {canSubmitReview ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={busy !== null || dirty}
              title={dirty ? '请先保存草稿，再送审' : undefined}
              onClick={() => void doSubmitReview()}
            >
              <Send className="size-3.5" aria-hidden="true" />
              送审
            </button>
          ) : null}
          {canPublish ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={busy !== null || dirty}
              title={dirty ? '请先保存草稿，再发布' : undefined}
              onClick={() => void doPublish()}
            >
              <ShieldCheck className="size-3.5" aria-hidden="true" />
              {busy === 'publish' ? '发布中…' : '直接发布'}
            </button>
          ) : null}
          <AppSelector
            apps={apps}
            value={appId}
            loading={appsLoading}
            onChange={selectApp}
            ariaLabel="工作流应用上下文"
            title="应用上下文：节点技能下拉按该应用过滤，发起运行/调试时随请求下发 appId"
          />
          {!restricted && (isOwner || isAdmin) ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              title="管理定时（cron）与 Webhook 触发器"
              onClick={() => setTriggersOpen(true)}
            >
              <Rocket className="size-3.5" aria-hidden="true" />
              触发器
            </button>
          ) : null}
          {canDebug ? (
            <RunInputButton
              mode="debug"
              fields={inputFieldNames}
              schema={inputProperties}
              required={inputRequired}
              busy={busy !== null}
              disabled={debugRunBlockedReason !== null}
              title={debugRunBlockedReason ?? undefined}
              onRun={(input) => void startDebug(input)}
            />
          ) : null}
          {/* 正式运行按钮常显：状态不满足时置灰并给出原因，而不是直接消失让人以为没有入口。 */}
          <RunInputButton
            mode="published"
            fields={publishedInputFieldNames}
            schema={publishedInputProperties}
            required={publishedInputRequired}
            busy={busy !== null}
            disabled={!canRunPublished}
            title={runPublishedBlockedReason ?? undefined}
            onRun={(input) => void startPublished(input)}
          />
        </div>
      </header>

      {workflowId ? (
        <WorkflowTriggersDialog
          open={triggersOpen}
          workflowId={workflowId}
          workflowName={name || summary?.name || workflowId}
          onOpenChange={setTriggersOpen}
          onUnauthorized={onUnauthorized}
        />
      ) : null}

      {error ? (
        <div className="px-3 pt-2">
          <ErrorNotice title="操作失败" message={error} />
        </div>
      ) : null}
      {notice ? (
        <p className="text-muted-foreground px-3 pt-2 text-xs">{notice}</p>
      ) : null}
      {viewingPublished ? (
        <p className="text-muted-foreground px-3 pt-2 text-xs">
          当前展示的是已发布版本 v{publishedVersion?.version}（草稿只对属主与管理员可见），本页只读。
        </p>
      ) : null}
      {draftLocked ? (
        <p className="text-warning px-3 pt-2 text-xs">
          草稿正在审核中，服务端已锁定该版本，暂不能修改。
        </p>
      ) : null}
      {restricted ? (
        <p className="text-muted-foreground px-3 pt-2 text-xs">
          当前身份属性未确认，工作流仅供查看，不能校验、修改或运行。
        </p>
      ) : !canEdit && !viewingPublished && !draftLocked ? (
        <p className="text-muted-foreground px-3 pt-2 text-xs">
          当前身份对该工作流只读：只有草稿属主与管理员可以修改并调试它。
        </p>
      ) : null}

      {/* ---------- 主体 ---------- */}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto md:flex-row md:overflow-hidden">
        {/* 左：节点栏 */}
        <aside className="border-border w-full shrink-0 overflow-y-auto border-b p-2 md:w-44 md:border-r md:border-b-0">
          <p className="text-muted-foreground px-1 pb-2 text-xs font-medium">添加节点</p>
          <div className="grid grid-cols-2 gap-1.5 md:flex md:flex-col">
            {NODE_TYPES.map((meta) => {
              // 开始 / 结束各只能有一个，已有同类节点时按钮置灰
              const singleton = meta.type === 'input' || meta.type === 'output';
              const disabled = singleton && definition.nodes.some((node) => node.type === meta.type);
              return (
                <button
                  key={meta.type}
                  type="button"
                  disabled={editingDisabled || disabled}
                  title={!canEdit ? '当前工作流为只读' : disabled ? '流程只能有一个该类型节点' : undefined}
                  className="border-border bg-card hover:border-primary/50 hover:bg-accent rounded-lg border px-2.5 py-2 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:border-border disabled:hover:bg-card"
                  onClick={() => addNode(meta.type)}
                >
                  <span className="block text-xs font-medium">{meta.label}</span>
                  <span className="text-muted-foreground block text-xs leading-tight">{meta.description}</span>
                </button>
              );
            })}
          </div>
          <p className="text-muted-foreground mt-3 px-1 text-xs leading-relaxed">
            拖动节点调整位置，从右侧圆点拉出连线。条件与人工审核节点有两个出口。
          </p>
          <KeyboardConnectionForm definition={definition} disabled={editingDisabled} onConnect={handleConnect} />
        </aside>

        {/* 中：画布 */}
        <div className="bg-muted/30 h-72 min-h-72 w-full shrink-0 md:h-auto md:min-h-0 md:min-w-0 md:flex-1">
          <WorkflowCanvas
            nodes={flowNodes}
            edges={flowEdges}
            onNodesChange={handleNodesChange}
            onEdgesChange={handleEdgesChange}
            onConnect={handleConnect}
            onNodeClick={(_event, node) => setSelectedId(node.id)}
            onPaneClick={() => setSelectedId(null)}
            onBeforeDelete={beforeDelete}
            readonly={editingDisabled}
          />
        </div>

        {/* 右：配置栏 */}
        <aside className="border-border w-full shrink-0 overflow-y-auto border-t p-3 md:w-80 md:border-t-0 md:border-l">
          {draftVersion?.status === 'in_review' ? (
            <section className="mb-4">
              <h2 className="mb-2 text-xs font-semibold">审核</h2>
              {canReview ? (
                <ReviewPanel
                  busy={busy !== null}
                  onDecide={(decision, comment) => void doReview(decision, comment)}
                />
              ) : (
                <p className="text-muted-foreground text-xs leading-relaxed">
                  该草稿正在等待管理员审核。
                  {draftVersion.createdBy === identity.user_id ||
                  draftVersion.lastModifiedBy === identity.user_id
                    ? '你是本版本的作者或最后修改人，服务端禁止自审，需要另一位管理员处理。'
                    : '审核通过后即发布为正式版本。'}
                </p>
              )}
            </section>
          ) : null}

          {validation ? (
            <section className="mb-4">
              <h2 className="mb-2 text-xs font-semibold">
                校验结果
                <span className={validation.ok ? 'text-success ml-1.5' : 'text-destructive ml-1.5'}>
                  {validation.ok ? '通过' : `${validation.issues.length} 个问题`}
                </span>
              </h2>
              {validation.issues.length === 0 ? (
                <p className="text-muted-foreground text-xs">定义结构合法，可以送审或发布。</p>
              ) : (
                <ul className="flex flex-col gap-1.5">
                  {validation.issues.map((issue, index) => (
                    <li key={`${issue.code}-${index}`} className="border-destructive/30 bg-destructive/5 rounded-md border px-2 py-1.5">
                      <p className="text-destructive text-xs leading-snug">{issue.message}</p>
                      <p className="text-muted-foreground mt-0.5 font-mono text-xs">
                        {issue.code}
                        {issue.nodeId ? ` · ${issue.nodeId}` : ''}
                        {issue.path ? ` · ${issue.path}` : ''}
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          ) : null}

          <VersionHistoryPanel
            workflowId={workflowId}
            currentDefinition={definition}
            disabled={summary?.disabledAt !== undefined}
            canEdit={canEdit}
            onCopied={() => window.location.reload()}
            onDisabledChange={() => window.location.reload()}
          />

          {selectedNode ? (
            <section>
              <div className="mb-2 flex items-center gap-2">
                <h2 className="shrink-0 text-xs font-semibold whitespace-nowrap">{nodeMeta(selectedNode.type).label}节点</h2>
                <div className="ml-auto flex items-center gap-1">
                  {canDebug ? (
                    <RunInputButton
                      mode="debug"
                      label="单节点调试"
                      fields={inputFieldNames}
                      schema={inputProperties}
                      required={inputRequired}
                      busy={busy !== null}
                      onRun={(input, mockOutputs) => void startDebug(input, selectedNode.id, mockOutputs)}
                      mockNodeId={selectedNode.id}
                    />
                  ) : null}
                  {canEdit ? (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => removeNode(selectedNode.id)}
                    >
                      删除节点
                    </button>
                  ) : null}
                </div>
              </div>
              {/* 只读时用 fieldset[disabled] 整体禁用所有表单控件 ——
                  逐个给子组件加 disabled 容易漏，漏一个就变成「看着能改其实存不进去」。 */}
              <fieldset disabled={editingDisabled} className="contents">
                <NodeConfigForm
                  node={selectedNode}
                  definition={definition}
                  appId={appId || undefined}
                  tools={tools}
                  models={models}
                  onChange={updateNode}
                  onChangeDefinition={patchDefinition}
                />
              </fieldset>
            </section>
          ) : (
            <section>
              <h2 className="mb-2 text-xs font-semibold">工作流属性</h2>
              <div className="flex flex-col gap-2.5">
                <fieldset disabled={editingDisabled} className="contents">
                  <label className="flex flex-col gap-1.5">
                    <span className="text-muted-foreground text-xs font-medium">描述</span>
                    <Textarea
                      className="min-h-16"
                      value={description}
                      maxLength={2000}
                      onChange={(event) => {
                        setDescription(event.target.value);
                        setDirty(true);
                      }}
                    />
                  </label>
                  <label className="flex flex-col gap-1.5">
                    <span className="text-muted-foreground text-xs font-medium">可见范围</span>
                    <Select
                      aria-label="可见范围"

                      value={visibility}
                      onChange={(event) => {
                        setVisibility(event.target.value as WorkflowVisibility);
                        setDirty(true);
                      }}
                    >
                      <option value="private">仅自己</option>
                      <option value="department">本部门</option>
                      <option value="tenant">全租户</option>
                    </Select>
                  </label>
                  <label className="flex flex-col gap-1.5">
                    <span className="text-muted-foreground text-xs font-medium">归属部门</span>
                    <Select
                      aria-label="归属部门"

                      value={clearDept ? CLEAR_DEPT : deptId}
                      onChange={(event) => {
                        const value = event.target.value;
                        if (value === CLEAR_DEPT) setClearDept(true);
                        else {
                          setClearDept(false);
                          setDeptId(value);
                        }
                        setDirty(true);
                      }}
                    >
                      {/* 空串 = 省略字段 = 服务端保留库中原值（设计文档 14.1「部门归属的省略语义」） */}
                      <option value="">不指定（保留当前归属）</option>
                      <option value={CLEAR_DEPT}>清空部门归属</option>
                      {deptOptions.map((item) => (
                        <option key={item} value={item}>
                          {item}
                        </option>
                      ))}
                    </Select>
                    <span className="text-muted-foreground text-xs">
                      「部门可见」必须绑定部门；多部门身份需要在此显式选择所属部门。
                    </span>
                    {visibility === 'department' && (clearDept || (!deptId && !summary?.deptId)) ? (
                      <span className="text-warning text-xs">
                        {clearDept
                          ? '已选择「清空部门归属」：部门可见的工作流必须有部门归属，保存时会被服务端拒绝。'
                          : '当前可见范围是「本部门」但未指定部门，保存时会被服务端拒绝。'}
                      </span>
                    ) : null}
                  </label>
                </fieldset>
                <p className="text-muted-foreground text-xs leading-relaxed">
                  {canEdit
                    ? '点击画布上的节点可编辑该节点的配置。保存草稿后即可调试运行。'
                    : '当前工作流只读：草稿只对属主与管理员可见，或草稿正在审核中。'}
                </p>
              </div>
            </section>
          )}
        </aside>
      </div>
      </div>
    </div>
  );
}

function KeyboardConnectionForm({
  definition,
  disabled,
  onConnect,
}: {
  definition: WorkflowDefinition;
  disabled: boolean;
  onConnect: (connection: Connection) => void;
}) {
  const [source, setSource] = useState('');
  const [target, setTarget] = useState('');
  const [branch, setBranch] = useState('');
  const sourceNode = definition.nodes.find((node) => node.id === source);
  const branches = sourceNode ? nodeMeta(sourceNode.type).branches : [];
  const sources = definition.nodes.filter((node) => node.type !== 'output');
  const targets = definition.nodes.filter((node) => node.type !== 'input' && node.id !== source);
  const validSource = sources.some((node) => node.id === source) ? source : '';
  const validTarget = targets.some((node) => node.id === target) ? target : '';
  const selectClass = 'h-8 w-full px-2';

  return (
    <div className="border-border mt-3 flex flex-col gap-2 border-t pt-3">
      <p className="text-muted-foreground px-1 text-xs font-medium">用表单连接节点</p>
      <Select
        aria-label="连接起点"
        className={selectClass}
        disabled={disabled}
        value={validSource}
        onChange={(event) => {
          setSource(event.target.value);
          setTarget('');
          setBranch('');
        }}
      >
        <option value="">选择起点</option>
        {sources.map((node) => <option key={node.id} value={node.id}>{displayName(node)}</option>)}
      </Select>
      {branches.length > 0 ? (
        <Select
          aria-label="连接分支"
          className={selectClass}
          disabled={disabled}
          value={branch}
          onChange={(event) => setBranch(event.target.value)}
        >
          <option value="">选择分支</option>
          {branches.map((item) => <option key={item} value={item}>{item}</option>)}
        </Select>
      ) : null}
      <Select
        aria-label="连接目标"
        className={selectClass}
        disabled={disabled || !validSource}
        value={validTarget}
        onChange={(event) => setTarget(event.target.value)}
      >
        <option value="">选择目标</option>
        {targets.map((node) => <option key={node.id} value={node.id}>{displayName(node)}</option>)}
      </Select>
      <button
        type="button"
        className="btn btn-ghost btn-sm self-start"
        disabled={disabled || !validSource || !validTarget || (branches.length > 0 && !branch)}
        onClick={() => onConnect({
          source: validSource,
          target: validTarget,
          sourceHandle: branch || null,
          targetHandle: null,
        })}
      >
        连接节点
      </button>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * 运行输入（调试 / 正式两种模式共用）
 * ------------------------------------------------------------------ */

/**
 * 运行输入表单。
 *
 * 按 `inputSchema` 的类型给控件，并在提交前按同一份 Schema 做**基础**校验：
 * 服务端会用 `validateValue(input, inputSchema)` 校验运行输入，
 * 空数字被当成 0、布尔只能手打 "true" 之类的表单问题，
 * 最终都表现为运行刚启动就 `invalid_input` 失败 —— 在提交前拦下更省事。
 *
 * 这里只做类型/必填/取值范围的基础检查，**不复制服务端的完整 Schema 校验**：
 * 复杂结构（对象、数组）交给服务端判定，前端只保证 JSON 能解析。
 */
function RunInputButton({
  mode,
  label: actionLabel,
  fields,
  schema,
  required,
  busy,
  disabled = false,
  title,
  onRun,
  mockNodeId,
}: {
  mode: 'debug' | 'published';
  label?: string;
  fields: string[];
  schema: Record<string, JsonSchema>;
  required: string[];
  busy: boolean;
  /** 状态不满足时置灰（与 busy 的禁用叠加）；原因由 title 说明。 */
  disabled?: boolean;
  title?: string;
  onRun: (input: Record<string, unknown>, mockOutputs?: Record<string, Record<string, unknown>>) => void;
  mockNodeId?: string;
}) {
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState<Record<string, string>>({});
  const [inputError, setInputError] = useState<string | null>(null);
  const [mockText, setMockText] = useState('');

  const toggle = (): void => {
    setInputError(null);
    setOpen((prev) => !prev);
  };

  const submit = (): void => {
    const input: Record<string, unknown> = {};
    for (const field of fields) {
      const spec = schema[field] ?? {};
      const raw = (values[field] ?? '').trim();
      const isRequired = required.includes(field);
      if (raw === '') {
        // 必填缺值：服务端会以 invalid_input 拒掉整次运行。
        if (isRequired) {
          setInputError(`「${field}」是必填项，不能为空`);
          return;
        }
        // 可选字段留空 = 不传这个键（传空串会被服务端的 minLength 之类规则挑出来）。
        continue;
      }
      if (spec.type === 'number' || spec.type === 'integer') {
        const value = Number(raw);
        if (!Number.isFinite(value)) {
          setInputError(`「${field}」必须是数字`);
          return;
        }
        if (spec.type === 'integer' && !Number.isInteger(value)) {
          setInputError(`「${field}」必须是整数`);
          return;
        }
        if (typeof spec.minimum === 'number' && value < spec.minimum) {
          setInputError(`「${field}」不能小于 ${spec.minimum}`);
          return;
        }
        if (typeof spec.maximum === 'number' && value > spec.maximum) {
          setInputError(`「${field}」不能大于 ${spec.maximum}`);
          return;
        }
        input[field] = value;
      } else if (spec.type === 'boolean') {
        input[field] = raw === 'true';
      } else if (spec.type === 'object' || spec.type === 'array') {
        try {
          const value = JSON.parse(raw) as unknown;
          if (spec.type === 'object' && (!value || typeof value !== 'object' || Array.isArray(value))) {
            setInputError(`「${field}」必须是 JSON 对象`);
            return;
          }
          if (spec.type === 'array' && !Array.isArray(value)) {
            setInputError(`「${field}」必须是 JSON 数组`);
            return;
          }
          input[field] = value;
        } catch {
          setInputError(`「${field}」必须是合法 JSON`);
          return;
        }
      } else {
        if (typeof spec.minLength === 'number' && raw.length < spec.minLength) {
          setInputError(`「${field}」至少需要 ${spec.minLength} 个字符`);
          return;
        }
        if (typeof spec.maxLength === 'number' && raw.length > spec.maxLength) {
          setInputError(`「${field}」不能超过 ${spec.maxLength} 个字符`);
          return;
        }
        input[field] = raw;
      }
      if (spec.enum && !spec.enum.some((value) => JSON.stringify(value) === JSON.stringify(input[field]))) {
        setInputError(`「${field}」不在允许的取值范围内`);
        return;
      }
    }
    let mockOutputs: Record<string, Record<string, unknown>> | undefined;
    if (mockNodeId && mockText.trim()) {
      try {
        const parsed = JSON.parse(mockText) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Mock 必须是按节点 ID 索引的 JSON 对象');
        for (const output of Object.values(parsed)) {
          if (!output || typeof output !== 'object' || Array.isArray(output)) throw new Error('每个节点的 Mock 输出都必须是对象');
        }
        mockOutputs = parsed as Record<string, Record<string, unknown>>;
      } catch (error) {
        setInputError(error instanceof Error ? error.message : String(error));
        return;
      }
    }
    setInputError(null);
    onRun(input, mockOutputs);
    setOpen(false);
  };

  const label = actionLabel ?? (mode === 'debug' ? '调试运行' : '正式运行');

  return (
    /* title 放在包裹层：按钮禁用时 `.btn:disabled` 带 pointer-events-none，挂在按钮上的 title 悬停不显示。 */
    <div className="relative" title={title}>
      <button type="button" className="btn btn-primary btn-sm" disabled={busy || disabled} onClick={toggle}>
        {mode === 'debug' ? <Play className="size-3.5" aria-hidden="true" /> : <Rocket className="size-3.5" aria-hidden="true" />}
        {label}
      </button>
      {open ? (
        <div className="border-border bg-card absolute right-0 z-20 mt-2 w-80 rounded-lg border p-3 shadow-lg">
          <p className="mb-2 text-xs font-semibold">
            {label}输入
            {mode === 'published' ? '（按已发布版本的输入定义）' : ''}
          </p>
          {fields.length === 0 ? (
            <p className="text-muted-foreground text-xs">该流程没有输入字段，直接开始即可。</p>
          ) : (
            <div className="flex flex-col gap-2">
              {fields.map((field) => {
                const spec = schema[field] ?? {};
                const isRequired = required.includes(field);
                const hint = [spec.description, isRequired ? '必填' : null].filter(Boolean).join(' · ');
                return (
                  <label key={field} className="flex flex-col gap-1">
                    <span className="text-muted-foreground text-xs">
                      {field}
                      {hint ? ` · ${hint}` : ''}
                    </span>
                    {spec.type === 'boolean' ? (
                      <Select
                        aria-label={field}
                        className="h-8 px-2"
                        value={values[field] ?? ''}
                        onChange={(event) =>
                          setValues((prev) => ({ ...prev, [field]: event.target.value }))
                        }
                      >
                        <option value="">{isRequired ? '请选择' : '不传'}</option>
                        <option value="true">是（true）</option>
                        <option value="false">否（false）</option>
                      </Select>
                    ) : spec.type === 'number' || spec.type === 'integer' ? (
                      <Input
                        type="number"
                        className="h-8 px-2"
                        value={values[field] ?? ''}
                        min={spec.minimum}
                        max={spec.maximum}
                        step={spec.type === 'integer' ? 1 : undefined}
                        onChange={(event) =>
                          setValues((prev) => ({ ...prev, [field]: event.target.value }))
                        }
                      />
                    ) : spec.type === 'object' || spec.type === 'array' ? (
                      <Textarea
                        className="min-h-16 px-2 py-1 font-mono"
                        value={values[field] ?? ''}
                        placeholder={spec.type === 'array' ? '[]' : '{}'}
                        onChange={(event) =>
                          setValues((prev) => ({ ...prev, [field]: event.target.value }))
                        }
                      />
                    ) : (
                      <Input
                        className="h-8 px-2"
                        value={values[field] ?? ''}
                        onChange={(event) =>
                          setValues((prev) => ({ ...prev, [field]: event.target.value }))
                        }
                      />
                    )}
                  </label>
                );
              })}
            </div>
          )}
          {mockNodeId ? (
            <label className="mt-2 flex flex-col gap-1 text-xs">
              <span className="text-muted-foreground">Mock 输出（按节点 ID 的 JSON 对象，可选）</span>
              <Textarea
                className="min-h-20 px-2 py-1 font-mono"
                value={mockText}
                placeholder={`{"${mockNodeId}":{"text":"模拟结果"}}`}
                onChange={(event) => setMockText(event.target.value)}
              />
              <span className="text-muted-foreground">同时模拟目标节点与上游即可隔离调试，不调用真实模型或工具。</span>
            </label>
          ) : null}
          {inputError ? <p className="text-destructive mt-2 text-xs">{inputError}</p> : null}
          <div className="mt-3 flex justify-end gap-2">
            <button type="button" className="btn btn-ghost btn-sm" onClick={toggle}>
              取消
            </button>
            <button type="button" className="btn btn-primary btn-sm" onClick={submit}>
              开始运行
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * 草稿审核
 * ------------------------------------------------------------------ */

/**
 * 审核面板 —— 管理员对「审核中」的草稿给出结论。
 *
 * 驳回必须带意见（服务端要求 comment 非空），批准也允许附言。
 */
function ReviewPanel({
  busy,
  onDecide,
}: {
  busy: boolean;
  onDecide: (decision: 'approved' | 'rejected', comment: string) => void;
}) {
  const [comment, setComment] = useState('');
  const [error, setError] = useState<string | null>(null);

  const decide = (decision: 'approved' | 'rejected'): void => {
    if (decision === 'rejected' && !comment.trim()) {
      setError('驳回必须写明原因');
      return;
    }
    setError(null);
    onDecide(decision, comment.trim());
  };

  return (
    <div className="flex flex-col gap-2">
      <Textarea
        className="min-h-16 px-2 py-1.5"
        placeholder="审核意见（驳回时必填）"
        maxLength={4000}
        value={comment}
        onChange={(event) => setComment(event.target.value)}
      />
      {error ? <p className="text-destructive text-xs">{error}</p> : null}
      <div className="flex gap-2">
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={busy}
          onClick={() => decide('rejected')}
        >
          <XCircle className="size-3.5" aria-hidden="true" />
          驳回
        </button>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={busy}
          onClick={() => decide('approved')}
        >
          <CheckCircle2 className="size-3.5" aria-hidden="true" />
          批准并发布
        </button>
      </div>
    </div>
  );
}
