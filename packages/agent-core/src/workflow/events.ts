import type { MetadataStore, WorkflowRunRecord, WorkflowStepRunRecord } from '@eap/platform-core';

export type WorkflowStreamEvent = {
  type: 'snapshot' | 'run_status' | 'step_status' | 'approval_pending' | 'approval_decided' | 'error' | 'done';
  data: Record<string, unknown>;
};

interface Subscription {
  close(): void;
}

export class WorkflowEventBroker {
  private readonly subscriptions = new Map<string, Set<Subscription>>();
  private readonly intervalMs: number;
  /**
   * 审批单状态的轮询下限（毫秒）。
   *
   * 事件泵每 `intervalMs`（默认 250ms）转一次，如果每次都去查审批单，
   * 有审批节点在等的运行会把存储层查询量翻倍。审批是人做的动作，
   * 1 秒的感知延迟完全够用。
   */
  private readonly approvalPollIntervalMs: number;

  constructor(
    private readonly store: MetadataStore,
    options: { intervalMs?: number; approvalPollIntervalMs?: number } = {},
  ) {
    this.intervalMs = options.intervalMs ?? 250;
    this.approvalPollIntervalMs = options.approvalPollIntervalMs ?? 1000;
  }

  subscribe(
    run: WorkflowRunRecord,
    emit: (event: WorkflowStreamEvent) => void,
  ): (() => void) | undefined {
    const key = `${run.tenantId}:${run.id}`;
    const subscriptions = this.subscriptions.get(key) ?? new Set<Subscription>();
    if (subscriptions.size >= 5) return undefined;
    this.subscriptions.set(key, subscriptions);
    let closed = false;
    let pumping = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    let previousRun = '';
    const previousSteps = new Map<string, string>();
    /**
     * 审批单判定用的步骤快照 —— **只在真正查过审批单的那一轮更新**。
     *
     * 用 `previousSteps` 的话，节流掉的那些轮次会把它推进，
     * 「步骤已离开 waiting_approval」这一条就再也匹配不上了。
     */
    const previousApprovalSteps = new Map<string, string>();
    const previousApprovals = new Map<string, string>();
    let lastApprovalPollAt = 0;
    const subscription: Subscription = {
      close: () => {
        if (closed) return;
        closed = true;
        if (timer) clearInterval(timer);
        subscriptions.delete(subscription);
        if (subscriptions.size === 0) this.subscriptions.delete(key);
      },
    };
    subscriptions.add(subscription);

    const pump = async () => {
      if (closed || pumping) return;
      pumping = true;
      try {
        const current = await this.store.getWorkflowRun(run.tenantId, run.id);
        if (!current) {
          emit({ type: 'error', data: { code: 'run_not_found', message: '运行不存在' } });
          subscription.close();
          return;
        }
        const steps = await this.store.listWorkflowStepRuns(run.tenantId, run.id, { limit: 50 });
        if (closed) return;
        if (!previousRun) {
          emit({ type: 'snapshot', data: { run: current, steps } });
        } else {
          const fingerprint = `${current.lockVersion}:${current.updatedAt}:${current.status}`;
          if (fingerprint !== previousRun) emit({ type: 'run_status', data: { run: current } });
          for (const step of steps) await this.emitStep(current, step, previousSteps, emit);
        }
        // 审批单状态单独节流：事件泵 250ms 一次，审批单 1 秒一次就够 ——
        // 有审批节点在等的运行不该把存储层查询量翻倍。
        const now = Date.now();
        if (now - lastApprovalPollAt >= this.approvalPollIntervalMs) {
          lastApprovalPollAt = now;
          await this.emitApprovalChanges(current, steps, previousApprovalSteps, previousApprovals, emit);
          // 快照只在真正查过审批单的那一轮推进，节流掉的轮次不能推进它
          previousApprovalSteps.clear();
          for (const step of steps) previousApprovalSteps.set(step.nodeId, stepFingerprint(step));
        }
        previousRun = `${current.lockVersion}:${current.updatedAt}:${current.status}`;
        previousSteps.clear();
        for (const step of steps) previousSteps.set(step.nodeId, stepFingerprint(step));
        if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(current.status)) {
          emit({ type: 'done', data: { run: current } });
          subscription.close();
        }
      } catch {
        if (!closed) emit({ type: 'error', data: { code: 'event_stream_unavailable', message: '运行事件暂时不可用' } });
      } finally {
        pumping = false;
      }
    };
    void pump();
    timer = setInterval(() => void pump(), this.intervalMs);
    timer.unref?.();
    return subscription.close;
  }

  subscriberCount(tenantId: string, runId: string): number {
    return this.subscriptions.get(`${tenantId}:${runId}`)?.size ?? 0;
  }

  close(): void {
    for (const subscriptions of [...this.subscriptions.values()]) {
      for (const subscription of [...subscriptions]) subscription.close();
    }
  }

  private async emitApprovalChanges(
    run: WorkflowRunRecord,
    steps: WorkflowStepRunRecord[],
    previousApprovalSteps: Map<string, string>,
    previousApprovals: Map<string, string>,
    emit: (event: WorkflowStreamEvent) => void,
  ): Promise<void> {
    const candidates = steps.filter((step) => step.approvalId && (
      step.status === 'waiting_approval'
      || previousApprovalSteps.get(step.nodeId)?.startsWith('waiting_approval:')
    ));
    const active = new Set<string>();
    for (const step of candidates) {
      const approvalId = step.approvalId!;
      const approval = await this.store.getApproval(approvalId);
      if (!approval) continue;
      active.add(approvalId);
      if (previousApprovals.get(approvalId) !== approval.status && approval.status !== 'pending') {
        emit({
          type: 'approval_decided',
          data: {
            runId: run.id,
            nodeId: step.nodeId,
            approvalId: approval.id,
            decision: approval.status,
            decidedBy: approval.decidedBy,
            decidedAt: approval.decidedAt,
          },
        });
      }
      previousApprovals.set(approvalId, approval.status);
    }
    for (const approvalId of previousApprovals.keys()) {
      if (!active.has(approvalId)) previousApprovals.delete(approvalId);
    }
  }

  private async emitStep(
    run: WorkflowRunRecord,
    step: WorkflowStepRunRecord,
    previous: Map<string, string>,
    emit: (event: WorkflowStreamEvent) => void,
  ): Promise<void> {
    const before = previous.get(step.nodeId);
    const fingerprint = stepFingerprint(step);
    if (before === fingerprint) return;
    emit({ type: 'step_status', data: { runId: run.id, step } });
    if (step.status === 'waiting_approval' && before !== undefined) {
      emit({ type: 'approval_pending', data: { runId: run.id, nodeId: step.nodeId, approvalId: step.approvalId } });
    }
  }
}

function stepFingerprint(step: WorkflowStepRunRecord): string {
  return `${step.status}:${step.attempt}:${step.updatedAt}:${step.approvalId ?? ''}`;
}
