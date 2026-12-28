/**
 * 运行详情页 —— 画布状态 + 步骤时间线 + 错误定位 + 审批入口。
 *
 * 事件流用 SSE 实时刷新：Agent 内核每 250ms 比对一次运行与步骤快照，
 * 有变化才推帧（见 packages/agent-core/src/workflow/events.ts）。
 * 终态（done）后服务端主动收尾，前端据此停止订阅。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Ban, Check, PlayCircle, RefreshCw } from 'lucide-react';
import { ApiError, decideApproval, errorMessage } from '../api';
import type { Identity } from '../types';
import { canApproveRequests, isIdentityRestricted } from '../permissions';
import { Badge, DetailGrid, DetailItem, EmptyState, ErrorNotice, JsonBlock, Loading, NavToggle, Panel, WarningNotice } from '../components/ui';
import { TraceChainDialog } from '../components/ApprovalCard';
import { formatDateTime, prettyJson } from '../format';
import { useToast } from '../components/Toast';
import { WorkflowCanvas } from '../components/workflow/WorkflowCanvas';
import { applyStepStatus, definitionToFlow, displayName, type FlowNode } from '../workflow/canvas';
import {
  cancelRun,
  getRun,
  getVersion,
  getWorkflow,
  listRunSteps,
  recoverRun,
  subscribeRunEvents,
} from '../workflow/api';
import { navigateWorkflow } from '../workflow/router';
import { sortWorkflowSteps } from '../workflow/timeline';
import { displayUserName, useUserNames } from '../useUserNames';
import type { WorkflowDefinition, WorkflowRun, WorkflowStepRun } from '../workflow/types';

/** 运行状态 → 徽标色调。 */
const RUN_TONE: Record<string, 'neutral' | 'primary' | 'success' | 'warning' | 'error'> = {
  queued: 'neutral',
  running: 'primary',
  waiting_approval: 'warning',
  succeeded: 'success',
  failed: 'error',
  cancelled: 'neutral',
  interrupted: 'warning',
};

const RUN_LABEL: Record<string, string> = {
  queued: '排队中',
  running: '执行中',
  waiting_approval: '待审批',
  succeeded: '成功',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '已中断',
};

const STEP_TONE: Record<string, 'neutral' | 'primary' | 'success' | 'warning' | 'error'> = {
  pending: 'neutral',
  running: 'primary',
  succeeded: 'success',
  failed: 'error',
  skipped: 'neutral',
  waiting_approval: 'warning',
};

const STEP_LABEL: Record<string, string> = {
  pending: '未执行',
  running: '执行中',
  succeeded: '成功',
  failed: '失败',
  skipped: '已跳过',
  waiting_approval: '待审批',
};

/** 终态运行：画布与步骤不再变化，服务端也会主动结束事件流。 */
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'interrupted']);

interface ApprovalDecision {
  status: string;
  decidedBy?: string;
  decidedAt?: string;
}

export interface WorkflowRunPageProps {
  workflowId: string;
  runId: string;
  identity: Identity;
  onUnauthorized: () => void;
}

export function WorkflowRunPage({
  workflowId,
  runId,
  identity,
  onUnauthorized,
}: WorkflowRunPageProps) {
  const toast = useToast();
  const [run, setRun] = useState<WorkflowRun | null>(null);
  const [workflowAccess, setWorkflowAccess] = useState<'unknown' | 'available' | 'unavailable'>('unknown');
  const [steps, setSteps] = useState<WorkflowStepRun[]>([]);
  const [definition, setDefinition] = useState<WorkflowDefinition | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [decisions, setDecisions] = useState<Record<string, ApprovalDecision>>({});
  const [polling, setPolling] = useState(false);
  /**
   * 事件流中断的提示 —— 与 `error` 分开存。
   *
   * `refresh()` 每次都会清 `error`（那是「本次操作失败」的提示），
   * 降级轮询每 2 秒调一次 refresh，混在一起的话这条提示活不过 2 秒，
   * 用户根本不知道页面已经退化成定时刷新。
   */
  const [streamNotice, setStreamNotice] = useState<string | null>(null);
  /** Trace 调用链弹窗 —— 点 Trace 就能还原这次运行的完整链路（排障入口） */
  const [traceId, setTraceId] = useState<string | null>(null);

  const canApprove = canApproveRequests(identity);
  const restricted = isIdentityRestricted(identity);
  const userNames = useUserNames([
    run?.initiatorId,
    ...Object.values(decisions).map((decision) => decision.decidedBy),
  ]);

  /* ---------------- 初始加载 ---------------- */
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setRun(null);
    setWorkflowAccess('unknown');
    setSteps([]);
    setDefinition(null);
    setDecisions({});
    setPolling(false);
    setStreamNotice(null);
    void (async () => {
      try {
        const current = await getRun(runId, controller.signal);
        setRun(current);
        const workflowLookup = getWorkflow(current.workflowId, controller.signal)
          .then(() => 'available' as const)
          .catch((err: unknown) => {
            if (err instanceof ApiError && err.status === 404) return 'unavailable' as const;
            if (controller.signal.aborted || (err instanceof ApiError && err.status === 401)) throw err;
            return 'unknown' as const;
          });
        const [stepList, workflowAccess] = await Promise.all([
          listRunSteps(runId, controller.signal),
          workflowLookup,
        ]);
        setSteps(stepList);
        setWorkflowAccess(workflowAccess);
        // 调试运行必须读启动时固化的快照：当前草稿可能已经被后续编辑改过。
        // 正式运行读取不可变的已发布版本；读不到时仍保留步骤时间线。
        if (current.mode === 'debug') {
          setDefinition(current.definitionSnapshot ?? null);
        } else {
          try {
            const version = await getVersion(current.workflowId, current.workflowVersion, controller.signal);
            setDefinition(version.definition);
          } catch {
            setDefinition(null);
          }
        }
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
  }, [runId, workflowId, onUnauthorized]);

  /* ---------------- 事件流订阅 ---------------- */
  /**
   * 订阅只跟 runId 走，**不跟 run.status 走**。
   *
   * 状态一变就重订阅的话，queued → running → waiting_approval 会连着断开重连三次；
   * 而且 SSE 断开的瞬间正好可能漏掉状态帧。终态由服务端主动发 `done` 收尾，
   * 客户端收到就断开，不必依赖状态变化来触发重订阅。
   */
  useEffect(() => {
    const controller = new AbortController();
    void subscribeRunEvents(runId, {
      signal: controller.signal,
      onEvent: (frame) => {
        if (frame.type === 'snapshot' || frame.type === 'run_status') {
          const next = frame.data.run as WorkflowRun | undefined;
          if (next) setRun(next);
        }
        if (frame.type === 'snapshot') {
          const nextSteps = frame.data.steps as WorkflowStepRun[] | undefined;
          if (Array.isArray(nextSteps)) setSteps(nextSteps);
        }
        if (frame.type === 'step_status') {
          const step = frame.data.step as WorkflowStepRun | undefined;
          if (!step) return;
          setSteps((prev) => {
            const index = prev.findIndex((item) => item.nodeId === step.nodeId);
            if (index === -1) return [...prev, step];
            const copy = [...prev];
            copy[index] = step;
            return copy;
          });
        }
        if (frame.type === 'approval_decided') {
          const approvalId = frame.data.approvalId;
          const decision = frame.data.decision;
          if (typeof approvalId === 'string' && typeof decision === 'string') {
            setDecisions((prev) => ({
              ...prev,
              [approvalId]: {
                status: decision,
                decidedBy: typeof frame.data.decidedBy === 'string' ? frame.data.decidedBy : undefined,
                decidedAt: typeof frame.data.decidedAt === 'string' ? frame.data.decidedAt : undefined,
              },
            }));
          }
        }
      },
      onError: (err) => {
        if (controller.signal.aborted) return;
        if (err instanceof ApiError && err.status === 401) {
          onUnauthorized();
          return;
        }
        // 只写 streamNotice：写进 error 的话，下一次 refresh 就会把它清掉
        // （降级轮询每 2 秒调一次 refresh，提示活不过 2 秒）。
        setStreamNotice(`事件流中断，已切换为定时刷新：${errorMessage(err)}`);
        setPolling(true);
      },
    });
    return () => {
      controller.abort();
    };
    // 运行状态变化不重订阅（见上方说明）。
  }, [runId, onUnauthorized]);

  /* ---------------- 步骤状态贴到画布 ---------------- */
  const flowNodes = useMemo<FlowNode[]>(() => {
    if (!definition) return [];
    const flow = definitionToFlow(definition);
    const statusMap = new Map(
      steps.map((step) => [
        step.nodeId,
        {
          status: step.status,
          sideEffectUnknown: step.sideEffectUnknown,
          approvalId: step.approvalId,
          errorCode: step.errorCode,
        },
      ]),
    );
    return applyStepStatus(flow.nodes, statusMap);
  }, [definition, steps]);

  const flowEdges = useMemo(() => (definition ? definitionToFlow(definition).edges : []), [definition]);
  const timelineSteps = useMemo(() => sortWorkflowSteps(definition, steps), [definition, steps]);

  const nodeNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const node of definition?.nodes ?? []) map.set(node.id, displayName(node));
    return map;
  }, [definition]);

  /* ---------------- 动作 ---------------- */
  // 请求序号：并发刷新（轮询 + 手动刷新）或已切到另一次运行时，过期响应不得覆盖新状态
  const refreshSeq = useRef(0);
  const refresh = useCallback(async (): Promise<WorkflowRun | undefined> => {
    const seq = ++refreshSeq.current;
    setError(null);
    try {
      const [current, stepList] = await Promise.all([getRun(runId), listRunSteps(runId)]);
      if (seq !== refreshSeq.current) return undefined;
      setRun(current);
      setSteps(stepList);
      return current;
    } catch (err) {
      if (seq !== refreshSeq.current) return undefined;
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return undefined;
      }
      setError(errorMessage(err));
      return undefined;
    }
  }, [runId, onUnauthorized]);

  useEffect(() => {
    if (!polling) return;
    let stopped = false;
    let running = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    const poll = async (): Promise<void> => {
      if (running) return;
      running = true;
      try {
        const current = await refresh();
        if (stopped) return;
        if (current && TERMINAL.has(current.status)) {
          stopped = true;
          if (timer) clearInterval(timer);
          setPolling(false);
          // 运行已终态、轮询也停了，「已切换为定时刷新」这句已经不成立
          setStreamNotice(null);
        }
      } finally {
        running = false;
      }
    };
    void poll();
    timer = setInterval(() => void poll(), 2000);
    return () => {
      stopped = true;
      if (timer) clearInterval(timer);
    };
  }, [polling, refresh]);

  const doCancel = useCallback(async (): Promise<void> => {
    setBusy('cancel');
    try {
      const next = await cancelRun(runId);
      setRun(next);
      toast.push('已请求取消运行', 'success');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }, [runId, onUnauthorized, toast]);

  /**
   * 创建一条检查点恢复运行；原运行保持终态，成功节点输出由 Worker 恢复。
   */
  const doRecover = useCallback(async (): Promise<void> => {
    setBusy('recover');
    try {
      const next = await recoverRun(runId);
      toast.push('已创建检查点恢复运行，已成功节点不会重复执行', 'success');
      navigateWorkflow({ kind: 'run', workflowId, runId: next.id });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }, [runId, workflowId, onUnauthorized, toast]);

  const decide = useCallback(
    async (approvalId: string, decision: 'approved' | 'rejected'): Promise<void> => {
      setBusy(`approval:${approvalId}`);
      try {
        const approval = await decideApproval(approvalId, decision);
        setDecisions((prev) => ({
          ...prev,
          [approvalId]: {
            status: approval.status,
            decidedBy: approval.decidedBy,
            decidedAt: approval.decidedAt,
          },
        }));
        toast.push(
          decision === 'approved' ? '已记录批准，审批完成后运行将自动继续' : '已驳回',
          'success',
        );
        await refresh();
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
    [refresh, onUnauthorized, toast],
  );

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loading text="正在加载运行…" />
      </div>
    );
  }

  if (!run) {
    return (
      <div className="p-4">
        <ErrorNotice title="无法打开运行" message={error ?? '运行不存在或没有访问权限'} />
        <button type="button" className="btn btn-ghost mt-3" onClick={() => navigateWorkflow({ kind: 'list' })}>
          返回列表
        </button>
      </div>
    );
  }

  const pendingApprovals = steps.filter(
    (step) => step.status === 'waiting_approval' && step.approvalId,
  );
  /** 恢复只能由原发起人发起；审批也不能自批（服务端两处都会拒）。 */
  const isInitiator = run.initiatorId === identity.user_id;
  const canDecide = canApprove && !isInitiator;
  /** 结果不明的写不能安全恢复；已成功写节点则由检查点直接复用。 */
  const hasUncertainSideEffect = steps.some((step) => step.sideEffectUnknown);

  return (
    <div className="page-gutter mx-auto flex h-full min-h-0 w-full max-w-[90rem] flex-col px-4 py-5 sm:px-6 lg:px-8">
      <div className="glass-panel flex h-full min-h-0 flex-col overflow-hidden rounded-lg border">
      <header className="border-border flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2">
        <NavToggle />
        {/* 同上：顶栏没有标题元素，补一个仅读屏可见的 h1 作为页面级标题。 */}
        <h1 className="sr-only">工作流运行详情</h1>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          title="返回工作流列表"
          onClick={() => navigateWorkflow({ kind: 'list' })}
        >
          <ArrowLeft className="size-3.5" aria-hidden="true" />
          列表
        </button>
        {workflowAccess === 'unavailable' ? (
          <span
            className="text-muted-foreground text-xs"
            title="原工作流已删除或当前账号无权访问；本次运行的快照、步骤和审计信息仍可查看"
          >
            原工作流已删除或不可访问
          </span>
        ) : (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => navigateWorkflow({ kind: 'editor', workflowId: run.workflowId })}
          >
            编辑器
          </button>
        )}
        <span className="font-mono text-xs">运行 {run.id}</span>
        <Badge tone={RUN_TONE[run.status] ?? 'neutral'}>{RUN_LABEL[run.status] ?? run.status}</Badge>
        <Badge>{run.mode === 'debug' ? '调试运行' : '正式运行'}</Badge>
        <span className="text-muted-foreground text-xs">版本 v{run.workflowVersion}</span>

        <div className="ml-auto flex items-center gap-2">
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void refresh()}>
            <RefreshCw className="size-3.5" aria-hidden="true" />
            刷新
          </button>
          {!restricted && run.status === 'waiting_approval' ? (
            <span className="text-muted-foreground text-xs">审批完成后自动续跑</span>
          ) : null}
          {!restricted && (run.status === 'interrupted' || run.status === 'failed') ? (
            isInitiator ? (
              hasUncertainSideEffect ? (
                <span className="text-warning text-xs">
                  存在结果不明的写操作，请先核查外部系统状态并另建流程，不能从检查点恢复。
                </span>
              ) : (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={busy !== null}
                  onClick={() => void doRecover()}
                >
                  <PlayCircle className="size-3.5" aria-hidden="true" />
                  从检查点恢复
                </button>
              )
            ) : (
              <span className="text-muted-foreground text-xs">仅运行发起人可以从检查点恢复</span>
            )
          ) : null}
          {!restricted && !TERMINAL.has(run.status) ? (
            <button type="button" className="btn btn-danger btn-sm" disabled={busy !== null} onClick={() => void doCancel()}>
              <Ban className="size-3.5" aria-hidden="true" />
              取消运行
            </button>
          ) : null}
        </div>
      </header>

      {error ? (
        <div className="px-3 pt-2">
          <ErrorNotice title="提示" message={error} />
        </div>
      ) : null}
      {streamNotice ? (
        <p className="text-warning px-3 pt-2 text-xs">{streamNotice}</p>
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto md:flex-row md:overflow-hidden">
        <div className="bg-muted/30 h-72 min-h-72 w-full shrink-0 md:h-auto md:min-h-0 md:min-w-0 md:flex-1">
          {definition ? (
            <WorkflowCanvas nodes={flowNodes} edges={flowEdges} readonly fitView />
          ) : (
            <div className="text-muted-foreground flex h-full items-center justify-center text-sm">
              无法读取该运行对应的流程定义（草稿仅所有者可见），但步骤时间线仍可查看。
            </div>
          )}
        </div>

        <aside className="border-border w-full shrink-0 overflow-y-auto border-t p-3 md:w-96 md:border-t-0 md:border-l">
          <div className="flex flex-col gap-4">
            <Panel title="运行信息">
              <DetailGrid>
                <DetailItem label="发起人">{displayUserName(userNames, run.initiatorId)}</DetailItem>
                <DetailItem label="Trace" mono>
                  <button
                    type="button"
                    className="text-primary cursor-pointer underline-offset-2 hover:underline"
                    title="查看该 Trace 的完整调用链"
                    onClick={() => setTraceId(run.traceId)}
                  >
                    {run.traceId}
                  </button>
                </DetailItem>
                <DetailItem label="创建时间">{formatDateTime(run.createdAt)}</DetailItem>
                <DetailItem label="结束时间">{run.endedAt ? formatDateTime(run.endedAt) : '—'}</DetailItem>
                <DetailItem label="定义校验和" mono>
                  {run.definitionChecksum}
                </DetailItem>
                {run.recoveredFrom ? (
                  <DetailItem label="恢复来源" mono>
                    {run.recoveredFrom}
                  </DetailItem>
                ) : null}
              </DetailGrid>
              {run.status === 'interrupted' || run.status === 'failed' ? (
                <p className="text-muted-foreground mt-3 text-xs">
                  可由原发起人从检查点恢复：已成功和已跳过节点直接复用，不重复执行；
                  存在结果不明的写操作时必须先核查外部系统并另建流程。
                </p>
              ) : null}
              {run.errorMessage ? (
                <p className="text-destructive mt-3 whitespace-pre-line text-xs">{run.errorMessage}</p>
              ) : null}
              {run.missingRefs && run.missingRefs.length > 0 ? (
                <div className="mt-3">
                  <p className="text-muted-foreground mb-1 text-xs">未解析的引用</p>
                  <ul className="flex flex-wrap gap-1">
                    {run.missingRefs.map((ref) => (
                      /* 未解析引用是「标签」语义 —— 统一用共享的 Badge（warning 色位），
                         不再手搓一份只有 warning token 的 chip 样式。 */
                      <li key={ref}>
                        <Badge tone="warning" className="font-mono">{ref}</Badge>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </Panel>

            {pendingApprovals.length > 0 ? (
              <Panel title="等待人工审批">
                <ul className="flex flex-col gap-2">
                  {pendingApprovals.map((step) => (
                    <li key={step.id}>
                      {/* 待审批是「等人工处理」的告警语义 —— 统一走共享 WarningNotice（紧凑形态），
                          不再手搓一份只有 warning token 的卡片样式。 */}
                      <WarningNotice
                        compact
                        className="text-foreground"
                        title={`${nodeNames.get(step.nodeId) ?? step.nodeId} ${
                          decisions[step.approvalId!]
                            ? `审批状态：${decisions[step.approvalId!].status === 'approved'
                              ? '已批准'
                              : decisions[step.approvalId!].status === 'rejected' ? '已驳回' : '等待其他审批人'}`
                            : '等待批准'
                        }`}
                      >
                        <p className="text-muted-foreground font-mono text-xs">审批单 {step.approvalId}</p>
                        {decisions[step.approvalId!] ? (
                          <p className="text-muted-foreground text-xs">
                            {decisions[step.approvalId!].status === 'approved'
                              ? '审批已通过，运行将自动继续。'
                              : decisions[step.approvalId!].status === 'rejected'
                                ? '审批已驳回，运行不会继续执行。'
                                : '已记录审批意见，等待其他审批人处理。'}
                          </p>
                        ) : canDecide ? (
                          <div className="mt-1 flex gap-2">
                            <button
                              type="button"
                              className="btn btn-success btn-sm"
                              disabled={busy !== null}
                              onClick={() => void decide(step.approvalId!, 'approved')}
                            >
                              <Check className="size-3.5" aria-hidden="true" />
                              批准
                            </button>
                            <button
                              type="button"
                              className="btn btn-danger btn-sm"
                              disabled={busy !== null}
                              onClick={() => void decide(step.approvalId!, 'rejected')}
                            >
                              驳回
                            </button>
                          </div>
                        ) : (
                          <p className="text-muted-foreground text-xs">
                            {isInitiator
                              ? '发起人不能审批自己发起的申请，需要另一位管理员处理。'
                              : '需要管理员在「审批中心」处理。'}
                          </p>
                        )}
                        <p className="text-muted-foreground text-xs">
                          审批结论由 Temporal 自动接收；全部必需审批完成后，运行会自动继续。
                        </p>
                      </WarningNotice>
                    </li>
                  ))}
                </ul>
              </Panel>
            ) : null}

            <Panel title={`步骤时间线（${steps.length}）`}>
              {steps.length === 0 ? (
                <EmptyState text="还没有步骤记录。" />
              ) : (
                <ul className="flex flex-col gap-2">
                  {timelineSteps.map((step) => (
                      <li key={step.id} className="border-border rounded-lg border p-2.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge tone={STEP_TONE[step.status] ?? 'neutral'}>
                            {STEP_LABEL[step.status] ?? step.status}
                          </Badge>
                          {step.sideEffectUnknown ? (
                            <Badge tone="warning">结果不明</Badge>
                          ) : null}
                        </div>
                        {/* 字段区统一走共享 DetailGrid —— 与「运行信息」面板、审计页行内详情、
                            知识库文档详情是同一形态，不再各页手搓一套 <p> 列表。 */}
                        <DetailGrid className="mt-2">
                          <DetailItem label="节点">{nodeNames.get(step.nodeId) ?? step.nodeId}</DetailItem>
                          {step.attempt > 1 ? <DetailItem label="尝试">第 {step.attempt} 次</DetailItem> : null}
                          {step.startedAt && step.endedAt ? (
                            <DetailItem label="耗时">
                              {new Date(step.endedAt).getTime() - new Date(step.startedAt).getTime()} ms
                            </DetailItem>
                          ) : null}
                          {step.errorCode ? (
                            <DetailItem label="错误码" mono>
                              {step.errorCode}
                            </DetailItem>
                          ) : null}
                          {step.missingRefs && step.missingRefs.length > 0 ? (
                            <DetailItem label="未解析引用">{step.missingRefs.join('、')}</DetailItem>
                          ) : null}
                        </DetailGrid>
                        {step.errorMessage ? (
                          <p className="text-destructive mt-1.5 whitespace-pre-line text-xs">
                            {step.errorMessage}
                          </p>
                        ) : null}
                        <div className="mt-1.5 flex items-center gap-2">
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => setExpanded(expanded === step.id ? null : step.id)}
                          >
                            {expanded === step.id ? '收起' : '查看输入输出'}
                          </button>
                        </div>
                        {expanded === step.id ? (
                          <div className="mt-2 flex flex-col gap-2">
                            <div>
                              <p className="text-muted-foreground mb-1 text-xs">输入</p>
                              <JsonBlock value={prettyJson(step.input ?? null)} compact />
                            </div>
                            <div>
                              <p className="text-muted-foreground mb-1 text-xs">输出</p>
                              <JsonBlock value={prettyJson(step.output ?? null)} compact />
                            </div>
                          </div>
                        ) : null}
                      </li>
                    ))}
                </ul>
              )}
            </Panel>
          </div>
        </aside>
      </div>

      <TraceChainDialog
        traceId={traceId}
        open={traceId !== null}
        onOpenChange={(open) => {
          if (!open) setTraceId(null);
        }}
      />
      </div>
    </div>
  );
}
