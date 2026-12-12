/**
 * 运行详情页 —— 画布状态 + 步骤时间线 + 错误定位 + 审批入口。
 *
 * 事件流用 SSE 实时刷新：Agent 内核每 250ms 比对一次运行与步骤快照，
 * 有变化才推帧（见 packages/agent-core/src/workflow/events.ts）。
 * 终态（done）后服务端主动收尾，前端据此停止订阅。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Ban, Check, PlayCircle, RefreshCw } from 'lucide-react';
import { ApiError, decideApproval, errorMessage } from '../api';
import type { Identity } from '../types';
import { canApproveRequests, isIdentityRestricted } from '../permissions';
import { Badge, DetailGrid, DetailItem, EmptyState, ErrorNotice, JsonBlock, Loading, NavToggle, Panel } from '../components/ui';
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
  resumeRun,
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
  /**
   * 人工恢复中断运行时的外部状态确认。
   *
   * 原运行存在结果不明的写操作时，服务端要求显式确认才肯重放（见 8.3）——
   * 这一条勾选必须由人来做，不能默认打勾。
   */
  const [confirmExternalState, setConfirmExternalState] = useState(false);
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
    // 确认勾选必须**按运行重置**：这一条勾选代表「人已确认这条运行涉及的外部系统状态」，
    // 带到另一条运行上去就等于替别人做了确认。组件切换运行时不会重新挂载
    // （WorkflowsPage 渲染 WorkflowRunPage 时没有 key），所以只能在这里重置。
    setConfirmExternalState(false);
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
  const refresh = useCallback(async (): Promise<WorkflowRun | undefined> => {
    setError(null);
    try {
      const [current, stepList] = await Promise.all([getRun(runId), listRunSteps(runId)]);
      setRun(current);
      setSteps(stepList);
      return current;
    } catch (err) {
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

  const doResume = useCallback(async (): Promise<void> => {
    setBusy('resume');
    try {
      const next = await resumeRun(runId);
      setRun(next);
      toast.push('已请求恢复运行', 'success');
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
   * 人工恢复中断运行。
   *
   * 中断是终态、不重开：服务端做的是重放 —— 以原发起人身份新建一条运行，
   * 沿用原运行的定义、输入与版本。成功后直接跳到新运行，旧运行保持终态留痕。
   */
  const doRecover = useCallback(async (): Promise<void> => {
    setBusy('recover');
    try {
      const next = await recoverRun(runId, { confirmExternalState });
      toast.push('已按原流程重新执行', 'success');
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
  }, [runId, workflowId, confirmExternalState, onUnauthorized, toast]);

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
        // 批准**不会**让运行自动继续：服务端 resume 只允许原发起人发起，
        // 管理员代为恢复会被 403 挡下。这里如实说明，不写「运行将自动继续」。
        toast.push(
          decision === 'approved' ? '已批准，请通知运行发起人恢复运行' : '已驳回',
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

  /**
   * 原运行有没有**已完成**的写操作。
   *
   * 有的话不能重放：重放是以原定义新建一条运行、整条流程从头再跑一遍，
   * 那些结果确定、已经落地的写会被执行第二次（重复下单/付款/建单）。
   * 这与「结果不明」不同 —— 结果不明的可以由人确认外部系统状态后放行，
   * 已落地的写确认了也一样会重复写。服务端同样会拒（`replay_write_already_succeeded`）。
   *
   * 判定口径与运行期一致：`tool` 与 `agent` 节点都可能有写副作用。
   *
   * 这个 useMemo 必须留在**所有早退之前** —— 放到 `if (loading) return` 后面就是条件 hook，
   * 首帧渲染的 hook 数比后续帧少，React 直接抛 #310（运行详情页整个白屏）。
   */
  const writeNodeIds = useMemo(
    () => new Set(
      (definition?.nodes ?? [])
        .filter((node) => node.type === 'tool' || node.type === 'agent')
        .map((node) => node.id),
    ),
    [definition],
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
  /** 原运行有没有结果不明的写操作：有的话重放前必须人工确认外部系统状态。 */
  const hasUncertainSideEffect = steps.some((step) => step.sideEffectUnknown);
  const succeededWriteCount = steps.filter(
    (step) => step.status === 'succeeded' && writeNodeIds.has(step.nodeId),
  ).length;

  return (
    <div className="flex h-full min-h-0 flex-col">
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
          {/*
            恢复入口：waiting_approval 同样要能恢复。
            服务端 resume 只允许**原发起人**发起（审批人是别人，恢复是发起人的事），
            所以非发起人不显示按钮，而不是让他点了撞 403。
          */}
          {!restricted && run.status === 'waiting_approval' ? (
            isInitiator ? (
              <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={() => void doResume()}>
                <PlayCircle className="size-3.5" aria-hidden="true" />
                恢复
              </button>
            ) : (
              <span className="text-muted-foreground text-xs">等待运行发起人恢复</span>
            )
          ) : null}
          {!restricted && run.status === 'interrupted' ? (
            /*
              中断是终态、不重开：恢复的做法是「重新执行」—— 以原发起人身份
              新建一条运行。服务端只认原发起人，所以别人只看到提示文案，
              不给一个点了必然 403 的按钮。
            */
            isInitiator ? (
              succeededWriteCount > 0 ? (
                // 有已落地的写 → 明确告诉用户不能重放，而不是给一个点了必然 409 的按钮。
                <span className="text-warning text-xs">
                  该运行有 {succeededWriteCount} 个已完成的写操作，重放会再次执行它们；请另建流程重新发起。
                </span>
              ) : (
                <div className="flex items-center gap-2">
                  {hasUncertainSideEffect ? (
                    <label className="text-muted-foreground flex items-center gap-1 text-xs">
                      <input
                        type="checkbox"
                        checked={confirmExternalState}
                        onChange={(event) => setConfirmExternalState(event.target.checked)}
                      />
                      我已确认外部系统状态
                    </label>
                  ) : null}
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={busy !== null || (hasUncertainSideEffect && !confirmExternalState)}
                    onClick={() => void doRecover()}
                  >
                    <PlayCircle className="size-3.5" aria-hidden="true" />
                    重新执行
                  </button>
                </div>
              )
            ) : (
              <span className="text-muted-foreground text-xs">运行已中断，等待运行发起人重新执行</span>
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
                  <DetailItem label="重放来源" mono>
                    {run.recoveredFrom}
                  </DetailItem>
                ) : null}
              </DetailGrid>
              {run.status === 'interrupted' ? (
                <p className="text-muted-foreground mt-3 text-xs">
                  运行已中断（进程重启、身份过期或可恢复执行中断）。中断是终态，不会被重开；
                  恢复的做法是「重新执行」—— 由原发起人新建一次运行，沿用本次的流程、输入与版本。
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
                      <li key={ref} className="border-warning-border bg-warning-surface text-warning rounded border px-1.5 py-0.5 font-mono text-xs">
                        {ref}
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
                    <li key={step.id} className="border-warning-border bg-warning-surface rounded-lg border p-2.5">
                      <p className="text-xs font-medium">
                        {nodeNames.get(step.nodeId) ?? step.nodeId}{' '}
                        {decisions[step.approvalId!]
                          ? `审批结论：${decisions[step.approvalId!].status === 'approved' ? '已批准' : '已驳回'}`
                          : '等待批准'}
                      </p>
                      <p className="text-muted-foreground mt-0.5 font-mono text-xs">审批单 {step.approvalId}</p>
                      {decisions[step.approvalId!] ? (
                        /*
                         * 已经有结论时，文案要按身份分：
                         * - 发起人：结论归他行动（批准→去恢复运行；驳回→不会继续）；
                         * - 其他人：只是别再重复点一次。
                         * 统一写「已处理，请勿重复审批」会把发起人最需要的
                         * 「下一步该我做什么」这句话吞掉。
                         */
                        <p className="text-muted-foreground mt-1.5 text-xs">
                          {isInitiator
                            ? (decisions[step.approvalId!].status === 'approved'
                              ? '审批已通过，请恢复运行继续执行。'
                              : '审批已驳回，运行不会继续执行。')
                            : `${displayUserName(userNames, decisions[step.approvalId!].decidedBy ?? '审批人')}已${decisions[step.approvalId!].status === 'approved' ? '批准' : '驳回'}，请勿重复审批。`}
                        </p>
                      ) : canDecide ? (
                        <div className="mt-2 flex gap-2">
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
                        <p className="text-muted-foreground mt-1.5 text-xs">
                          {isInitiator
                            ? '发起人不能审批自己发起的申请，需要另一位管理员处理。'
                            : '需要管理员在「审批中心」处理。'}
                        </p>
                      )}
                      <p className="text-muted-foreground mt-1.5 text-xs">
                        审批通过后不会自动继续：运行由发起人恢复，管理员无权代为恢复。
                      </p>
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
                          <span className="text-xs font-medium">{nodeNames.get(step.nodeId) ?? step.nodeId}</span>
                          {step.attempt > 1 ? <span className="text-muted-foreground text-xs">第 {step.attempt} 次</span> : null}
                          {step.sideEffectUnknown ? (
                            <Badge tone="warning">结果不明</Badge>
                          ) : null}
                        </div>
                        {step.errorMessage ? (
                          <p className="text-destructive mt-1.5 whitespace-pre-line text-xs">
                            {step.errorCode ? `[${step.errorCode}] ` : ''}
                            {step.errorMessage}
                          </p>
                        ) : null}
                        {step.missingRefs && step.missingRefs.length > 0 ? (
                          <p className="text-muted-foreground mt-1 font-mono text-xs">
                            未解析引用：{step.missingRefs.join('、')}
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
                          {step.startedAt && step.endedAt ? (
                            <span className="text-muted-foreground text-xs">
                              {new Date(step.endedAt).getTime() - new Date(step.startedAt).getTime()} ms
                            </span>
                          ) : null}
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
  );
}
