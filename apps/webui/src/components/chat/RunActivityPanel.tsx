import { useState, type ComponentType } from 'react';
import { useAuiState } from '@assistant-ui/react';
import {
  Activity,
  BrainCircuit,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CircleDot,
  Clock3,
  Cpu,
  ListChecks,
  PanelRightClose,
  PanelRightOpen,
  ShieldCheck,
  Sparkles,
  UsersRound,
  Wrench,
  XCircle,
} from 'lucide-react';
import type { Approval, Identity } from '../../types';
import {
  formatDurationMs,
  formatTokenCount,
  isRunLive,
  readRunState,
  runPhaseLabel,
  runPhaseTone,
  stepKindLabel,
  stepStatusLabel,
  type RunTone,
} from '../../runtime/run-state';
import { PendingApprovals } from './PendingApprovals';

interface RunActivityPanelProps {
  approvals: Approval[];
  identity: Identity;
  deciding: string | null;
  onDecide: (id: string, decision: 'approved' | 'rejected') => void;
  /** 尚未产生 token_usage 时展示的模型名（当前选择/默认模型） */
  modelLabel?: string;
}

const PHASE_TONE_CLASS: Record<RunTone, string> = {
  running: 'border-primary/35 bg-primary/12 text-primary',
  success: 'border-success-border bg-success-surface text-success',
  warning: 'border-warning-border bg-warning-surface text-warning',
  error: 'border-destructive-border bg-destructive-surface text-destructive',
  idle: 'border-border bg-muted text-muted-foreground',
};

const STEP_STATUS_CLASS: Record<string, string> = {
  pending: 'text-warning',
  running: 'text-primary',
  succeeded: 'text-success',
  failed: 'text-destructive',
  approved: 'text-success',
  rejected: 'text-destructive',
};

const STEP_ICON: Record<string, ComponentType<{ className?: string; 'aria-hidden'?: boolean | 'true' | 'false' }>> = {
  reasoning: BrainCircuit,
  tool: Wrench,
  approval: ShieldCheck,
  subagent: UsersRound,
};

function PanelBody({
  approvals,
  identity,
  deciding,
  onDecide,
  modelLabel,
  onCollapse,
}: RunActivityPanelProps & { onCollapse: () => void }) {
  const rawState = useAuiState((state) => state.thread.state);
  const running = useAuiState((state) => state.thread.isRunning);
  const runState = readRunState(rawState);
  const live = running || (runState ? isRunLive(runState.phase) : false);
  const tone: RunTone = runState ? runPhaseTone(runState.phase) : running ? 'running' : 'idle';
  const phaseLabel = runState ? runPhaseLabel(runState.phase) : running ? '准备中' : '空闲';
  const tokens = runState?.tokens ?? { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  const steps = runState?.steps ?? [];
  const subagents = runState?.subagents ?? [];
  const model = runState?.model ?? modelLabel;

  return (
    <>
      <div className="border-border flex h-12 shrink-0 items-center gap-2 border-b px-3">
        <Activity className="text-primary size-4 shrink-0" aria-hidden="true" />
        <h2 className="text-sm font-medium">任务动态</h2>
        <span
          className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-medium ${PHASE_TONE_CLASS[tone]}`}
        >
          <span className={`run-status-dot ${live ? 'is-live' : ''}`} aria-hidden="true" />
          {phaseLabel}
        </span>
        <button
          type="button"
          onClick={onCollapse}
          aria-label="收起任务动态"
          title="收起任务动态"
          className="text-muted-foreground hover:bg-accent hover:text-foreground ms-auto inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors"
        >
          <PanelRightClose className="size-4" aria-hidden="true" />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        <div className="flex flex-col gap-3">
          <section className="run-panel-card rounded-lg p-3" aria-label="运行概览">
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground inline-flex items-center gap-1.5 text-xs">
                <Clock3 className="size-3.5" aria-hidden="true" />
                运行耗时
              </span>
              <span className="text-sm font-semibold tabular-nums">
                {runState ? formatDurationMs(runState.elapsedMs) : '—'}
              </span>
            </div>
            <div className="text-muted-foreground mt-2 flex items-center justify-between gap-2 text-xs">
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <Cpu className="size-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">{model || '默认模型'}</span>
              </span>
              {runState ? <span className="shrink-0 tabular-nums">第 {runState.iteration} 轮</span> : null}
            </div>
            <div className="mt-3 grid grid-cols-3 gap-2">
              <div className="border-border/70 bg-muted/25 rounded-md border px-2 py-2">
                <p className="text-muted-foreground text-xs">输入</p>
                <p className="mt-0.5 text-sm font-semibold tabular-nums">{formatTokenCount(tokens.promptTokens)}</p>
              </div>
              <div className="border-border/70 bg-muted/25 rounded-md border px-2 py-2">
                <p className="text-muted-foreground text-xs">输出</p>
                <p className="mt-0.5 text-sm font-semibold tabular-nums">{formatTokenCount(tokens.completionTokens)}</p>
              </div>
              <div className="border-border/70 bg-muted/25 rounded-md border px-2 py-2">
                <p className="text-muted-foreground text-xs">总计</p>
                <p className="text-primary mt-0.5 text-sm font-semibold tabular-nums">{formatTokenCount(tokens.totalTokens)}</p>
              </div>
            </div>
          </section>

          <section aria-label="执行步骤">
            <div className="mb-2 flex items-center justify-between gap-2 px-1">
              <h3 className="text-muted-foreground inline-flex items-center gap-1.5 text-xs font-medium">
                <ListChecks className="size-3.5" aria-hidden="true" />
                执行步骤
              </h3>
              {runState ? (
                <span className="text-muted-foreground text-xs tabular-nums">
                  工具 {runState.tools.succeeded + runState.tools.failed}/{runState.tools.total}
                </span>
              ) : null}
            </div>
            {steps.length === 0 ? (
              <div className="run-panel-card text-muted-foreground rounded-lg px-3 py-4 text-xs leading-5">
                {running ? '正在准备本轮运行…' : '发送消息后，这里会实时显示思考、工具调用与用量。'}
              </div>
            ) : (
              <ol className="flex flex-col gap-1.5">
                {steps.map((step) => {
                  const Icon = STEP_ICON[step.kind] ?? CircleDot;
                  const duration = step.endedAt !== undefined
                    ? formatDurationMs(Math.max(0, step.endedAt - step.startedAt))
                    : step.status === 'running'
                      ? '进行中'
                      : '';
                  return (
                    <li key={step.id} className="run-step rounded-md px-2.5 py-2">
                      <div className="flex items-center gap-2">
                        <span className="bg-secondary text-secondary-foreground flex size-6 shrink-0 items-center justify-center rounded-md">
                          <Icon className="size-3.5" aria-hidden="true" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-xs font-medium" title={step.name}>{step.name}</p>
                          <p className="text-muted-foreground mt-0.5 flex items-center gap-1.5 text-xs">
                            <span>{stepKindLabel(step.kind)}</span>
                            <span aria-hidden="true">·</span>
                            <span className={STEP_STATUS_CLASS[step.status] ?? ''}>{stepStatusLabel(step.status)}</span>
                            {duration ? (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="tabular-nums">{duration}</span>
                              </>
                            ) : null}
                          </p>
                        </div>
                        {step.status === 'succeeded' || step.status === 'approved' ? (
                          <CheckCircle2 className="text-success size-4 shrink-0" aria-hidden="true" />
                        ) : step.status === 'failed' || step.status === 'rejected' ? (
                          <XCircle className="text-destructive size-4 shrink-0" aria-hidden="true" />
                        ) : step.status === 'running' ? (
                          <Sparkles className="text-primary size-4 shrink-0 animate-pulse" aria-hidden="true" />
                        ) : null}
                      </div>
                      {step.detail ? (
                        <p className="text-muted-foreground mt-1.5 truncate font-mono text-xs" title={step.detail}>
                          {step.detail}
                        </p>
                      ) : null}
                    </li>
                  );
                })}
              </ol>
            )}
          </section>

          {subagents.length > 0 ? (
            <section aria-label="子任务">
              <h3 className="text-muted-foreground mb-2 px-1 text-xs font-medium">子任务</h3>
              <div className="flex flex-col gap-1.5">
                {subagents.map((sub) => (
                  <div key={sub.id} className="run-panel-card rounded-lg px-3 py-2">
                    <div className="flex items-center gap-2">
                      <UsersRound className="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate text-xs font-medium">{sub.name}</span>
                      <span className="text-muted-foreground text-xs">
                        {sub.status === 'running' ? '运行中' : sub.status === 'succeeded' ? '完成' : '失败'}
                      </span>
                    </div>
                    {sub.task ? <p className="text-muted-foreground mt-1 text-xs leading-5">{sub.task}</p> : null}
                    {sub.summary ? <p className="mt-1 text-xs leading-5">{sub.summary}</p> : null}
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          <section aria-label="待审批操作">
            <div className="mb-2 flex items-center justify-between gap-2 px-1">
              <h3 className="text-muted-foreground inline-flex items-center gap-1.5 text-xs font-medium">
                <ShieldCheck className="size-3.5" aria-hidden="true" />
                待审批
              </h3>
              <span className="bg-primary/10 text-primary rounded-full px-2 py-0.5 text-xs tabular-nums">
                {approvals.length}
              </span>
            </div>
            {approvals.length > 0 ? (
              <PendingApprovals
                approvals={approvals}
                identity={identity}
                deciding={deciding}
                onDecide={onDecide}
              />
            ) : (
              <p className="run-panel-card text-muted-foreground rounded-lg px-3 py-3 text-xs">暂无待审批操作</p>
            )}
          </section>
        </div>
      </div>
    </>
  );
}

/** 右侧任务动态栏：常驻可折叠，展示运行阶段/步骤/用量/子任务与待审批。 */
export function RunActivityPanel(props: RunActivityPanelProps) {
  const [collapsed, setCollapsed] = useState(false);

  if (collapsed) {
    return (
      <aside
        className="chat-run-panel hidden w-12 shrink-0 flex-col items-center gap-2 py-3 min-[1120px]:flex"
        aria-label="待审批操作"
      >
        <button
          type="button"
          onClick={() => setCollapsed(false)}
          aria-label="展开任务动态"
          title="展开任务动态"
          className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex size-8 items-center justify-center rounded-md transition-colors"
        >
          <PanelRightOpen className="size-4" aria-hidden="true" />
        </button>
        {props.approvals.length > 0 ? (
          <span className="bg-warning-surface text-warning border-warning-border inline-flex size-6 items-center justify-center rounded-full border text-xs font-medium">
            {props.approvals.length}
          </span>
        ) : null}
        <ChevronLeft className="text-muted-foreground mt-auto size-3.5" aria-hidden="true" />
      </aside>
    );
  }

  return (
    <aside
      className="chat-run-panel hidden w-72 shrink-0 flex-col min-[1120px]:flex min-[1440px]:w-80"
      aria-label="待审批操作"
    >
      <PanelBody {...props} onCollapse={() => setCollapsed(true)} />
      <div className="border-border text-muted-foreground flex shrink-0 items-center gap-1 border-t px-3 py-2 text-xs">
        <ChevronRight className="size-3" aria-hidden="true" />
        运行状态实时同步 · 可随时收起
      </div>
    </aside>
  );
}
