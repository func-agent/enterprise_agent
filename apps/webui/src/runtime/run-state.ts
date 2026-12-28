/**
 * 运行状态快照（AG-UI STATE_SNAPSHOT）的前端读取与格式化工具。
 * 类型契约在 `@eap/platform-core/types`（agent-core agui.ts 写入，webui 读取）。
 */
import type {
  RunStatePhase,
  RunStateSnapshot,
  RunStateStep,
  RunStateStepStatus,
  RunStateSubagent,
} from '@eap/platform-core/types';

const PHASES = new Set<RunStatePhase>([
  'starting',
  'thinking',
  'reasoning',
  'streaming',
  'tool',
  'approval',
  'done',
  'error',
]);

const STEP_KINDS = new Set<RunStateStep['kind']>(['reasoning', 'tool', 'approval', 'subagent']);
const STEP_STATUSES = new Set<RunStateStepStatus>([
  'pending',
  'running',
  'succeeded',
  'failed',
  'approved',
  'rejected',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function num(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function readStep(value: unknown): RunStateStep | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== 'string' || !value.id) return null;
  if (typeof value.name !== 'string' || !value.name) return null;
  if (typeof value.kind !== 'string' || !STEP_KINDS.has(value.kind as RunStateStep['kind'])) return null;
  if (typeof value.status !== 'string' || !STEP_STATUSES.has(value.status as RunStateStepStatus)) return null;
  return {
    id: value.id,
    kind: value.kind as RunStateStep['kind'],
    name: value.name,
    status: value.status as RunStateStepStatus,
    startedAt: num(value.startedAt),
    ...(typeof value.endedAt === 'number' ? { endedAt: value.endedAt } : {}),
    ...(typeof value.iteration === 'number' ? { iteration: value.iteration } : {}),
    ...(typeof value.detail === 'string' ? { detail: value.detail } : {}),
  };
}

function readSubagent(value: unknown): RunStateSubagent | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== 'string' || !value.id) return null;
  if (typeof value.name !== 'string' || !value.name) return null;
  const status = value.status === 'running' || value.status === 'succeeded' || value.status === 'failed'
    ? value.status
    : null;
  if (!status) return null;
  return {
    id: value.id,
    name: value.name,
    status,
    startedAt: num(value.startedAt),
    ...(typeof value.task === 'string' ? { task: value.task } : {}),
    ...(typeof value.endedAt === 'number' ? { endedAt: value.endedAt } : {}),
    ...(typeof value.summary === 'string' ? { summary: value.summary } : {}),
  };
}

/** 校验并规范化 STATE_SNAPSHOT 载荷；形状不合法时返回 null（不信任任意 JSON）。 */
export function readRunState(value: unknown): RunStateSnapshot | null {
  if (!isRecord(value)) return null;
  if (typeof value.runId !== 'string' || !value.runId) return null;
  if (typeof value.phase !== 'string' || !PHASES.has(value.phase as RunStatePhase)) return null;

  const steps = Array.isArray(value.steps)
    ? value.steps.map(readStep).filter((step): step is RunStateStep => step !== null)
    : [];
  const subagents = Array.isArray(value.subagents)
    ? value.subagents.map(readSubagent).filter((sub): sub is RunStateSubagent => sub !== null)
    : [];
  const toolsRaw = isRecord(value.tools) ? value.tools : {};
  const tokensRaw = isRecord(value.tokens) ? value.tokens : {};
  const startedAt = num(value.startedAt);
  const updatedAt = num(value.updatedAt, startedAt);
  const elapsedMs = num(value.elapsedMs, Math.max(0, updatedAt - startedAt));

  return {
    runId: value.runId,
    phase: value.phase as RunStatePhase,
    iteration: num(value.iteration),
    startedAt,
    updatedAt,
    elapsedMs: Math.max(0, elapsedMs),
    steps,
    tools: {
      total: num(toolsRaw.total),
      running: num(toolsRaw.running),
      succeeded: num(toolsRaw.succeeded),
      failed: num(toolsRaw.failed),
    },
    tokens: {
      promptTokens: num(tokensRaw.promptTokens),
      completionTokens: num(tokensRaw.completionTokens),
      totalTokens: num(tokensRaw.totalTokens),
    },
    ...(typeof value.model === 'string' && value.model ? { model: value.model } : {}),
    subagents,
  };
}

export function runPhaseLabel(phase: RunStatePhase): string {
  switch (phase) {
    case 'starting':
      return '准备中';
    case 'thinking':
      return '思考中';
    case 'reasoning':
      return '推理中';
    case 'streaming':
      return '生成中';
    case 'tool':
      return '调用工具';
    case 'approval':
      return '等待审批';
    case 'done':
      return '已完成';
    case 'error':
      return '已失败';
  }
}

export type RunTone = 'running' | 'success' | 'warning' | 'error' | 'idle';

export function runPhaseTone(phase: RunStatePhase): RunTone {
  if (phase === 'starting' || phase === 'thinking' || phase === 'reasoning' || phase === 'streaming' || phase === 'tool') {
    return 'running';
  }
  if (phase === 'approval') return 'warning';
  if (phase === 'done') return 'success';
  if (phase === 'error') return 'error';
  return 'idle';
}

export function isRunLive(phase: RunStatePhase): boolean {
  return runPhaseTone(phase) === 'running';
}

export function stepStatusLabel(status: RunStateStepStatus): string {
  switch (status) {
    case 'pending':
      return '等待';
    case 'running':
      return '进行中';
    case 'succeeded':
      return '完成';
    case 'failed':
      return '失败';
    case 'approved':
      return '已批准';
    case 'rejected':
      return '已驳回';
  }
}

export function stepKindLabel(kind: RunStateStep['kind']): string {
  switch (kind) {
    case 'reasoning':
      return '思考';
    case 'tool':
      return '工具';
    case 'approval':
      return '审批';
    case 'subagent':
      return '子任务';
  }
}

export function formatDurationMs(ms: number): string {
  const safe = Number.isFinite(ms) && ms >= 0 ? Math.round(ms) : 0;
  if (safe < 1000) return `${safe}ms`;
  if (safe < 60_000) return `${(safe / 1000).toFixed(1)}s`;
  const minutes = Math.floor(safe / 60_000);
  const seconds = Math.round((safe % 60_000) / 1000);
  return `${minutes}m${seconds}s`;
}

export function formatTokenCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  return Math.round(value).toLocaleString('en-US');
}
