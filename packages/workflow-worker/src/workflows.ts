import { ActivityFailure, ApplicationFailure, CancellationScope, CancelledFailure, ChildWorkflowFailure, condition, defineSignal, executeChild, patched, proxyActivities, setHandler, sleep } from '@temporalio/workflow';
import { legacyTopologicalOrder, topologicalOrder } from '@eap/workflow-core/topology';
import { evaluateCondition } from '@eap/workflow-core/condition';
import { validateValue } from '@eap/workflow-core/schema';
import { getEffectiveOutputSchema } from '@eap/workflow-core/validate';
import type { BranchKind, ConditionContext, WorkflowDefinition, WorkflowNode } from '@eap/workflow-core/types';
import { resolveLimits } from '@eap/workflow-core/limits';
import { resolveTemplate } from '@eap/workflow-core/template';
import type { WorkflowActivities } from './activities.js';
import type { ApprovalView, NodeActivityResult, NodeFailureResult, TemporalRunArgs, TriggeredRunArgs } from './contracts.js';
import { APPROVAL_POLL_INTERVALS_MS, APPROVAL_POLL_INTERVAL_MAX_MS, approvalPollIntervalMs } from './approval-poll.js';

const control = proxyActivities<Omit<WorkflowActivities, 'execute'>>({
  startToCloseTimeout: '30 seconds',
  retry: { maximumAttempts: 5, initialInterval: '1 second', backoffCoefficient: 2 },
});
const nodes = proxyActivities<Pick<WorkflowActivities, 'execute'>>({
  startToCloseTimeout: '1 hour',
  heartbeatTimeout: '15 seconds',
  retry: { maximumAttempts: 1 },
});

export const resumeWorkflow = defineSignal<[string]>('resumeWorkflow');

export function workflowSettlementFailure(error: unknown): unknown {
  let current = error;
  const visited = new Set<unknown>();
  while ((current instanceof ChildWorkflowFailure || current instanceof ActivityFailure) && current.cause && !visited.has(current)) {
    visited.add(current);
    current = current.cause;
  }
  return current;
}

function workflowRunFailure(code: string, message: string): ApplicationFailure {
  return ApplicationFailure.nonRetryable(message, code);
}

function callReservation(node: WorkflowNode, kind: 'llm' | 'tool'): number {
  if (kind === 'llm' && node.type === 'llm') return 1;
  if (kind === 'tool' && (node.type === 'tool' || node.type === 'knowledge')) return 1;
  return node.type === 'agent' ? Number((node.config as Record<string, unknown> | undefined)?.maxIterations ?? 5) : 0;
}

export function otherCallReservations(batch: WorkflowNode[], node: WorkflowNode): { llm: number; tool: number } {
  return {
    llm: batch.reduce((sum, item) => sum + callReservation(item, 'llm'), 0) - callReservation(node, 'llm'),
    tool: batch.reduce((sum, item) => sum + callReservation(item, 'tool'), 0) - callReservation(node, 'tool'),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function selectOutgoing(
  definition: WorkflowDefinition,
  nodeId: string,
  succeeded: boolean,
  branch: BranchKind | undefined,
  selected: Map<string, boolean>,
): void {
  for (const edge of definition.edges.filter((item) => item.source === nodeId)) {
    selected.set(edge.id, succeeded && edge.branch !== 'error' && (branch === undefined || edge.branch === branch));
  }
}

function selectError(definition: WorkflowDefinition, nodeId: string, selected: Map<string, boolean>): boolean {
  let found = false;
  for (const edge of definition.edges.filter((item) => item.source === nodeId)) {
    const enabled = edge.branch === 'error';
    selected.set(edge.id, enabled);
    if (enabled) found = true;
  }
  return found;
}

export async function eapWorkflowRun(args: TemporalRunArgs): Promise<Record<string, unknown>> {
  let resumeVersion = 0;
  setHandler(resumeWorkflow, () => {
    resumeVersion += 1;
  });
  let finalCode = 'temporal_workflow_failed';
  let finalMessage = 'Temporal 工作流执行失败';
  try {
    const loaded = await control.load(args);
    await control.begin(args);
    const definition = loaded.definition;
    const enforceRunDeadline = patched('v2-run-deadline');
    // 审批轮询改成「按剩余时间摊开」（事件预算口径）。
    // 必须用 patched 门控：改了间隔就改了 Timer 的时序，
    // 存量工作流回放时若走新逻辑 ⇒ 与历史里的 Timer 对不上 ⇒ 非确定性报错。
    const budgetedApprovalPolling = patched('v2-approval-poll-budget');
    const runLimits = resolveLimits(definition.limits);
    const runDeadline = loaded.run.expiresAt
      ? Date.parse(loaded.run.expiresAt)
      : Date.parse(loaded.run.createdAt) + runLimits.timeoutMs;
    const ordered = patched('v2-definition-ready-order')
      ? topologicalOrder(definition.nodes, definition.edges)
      : legacyTopologicalOrder(definition.nodes, definition.edges);
    if (!ordered) throw workflowRunFailure('invalid_dag', '工作流拓扑无效');
    const selected = new Map<string, boolean>();
    let context: ConditionContext = { input: loaded.run.input as Record<string, unknown>, nodes: {} };
    const stepById = new Map(loaded.steps.map((step) => [step.nodeId, step]));
    const outputs: Record<string, unknown> = {};
    const recoveredSteps = loaded.run.recoveredFrom
      ? await control.restoreRecoveredSteps({ ...args, sourceRunId: loaded.run.recoveredFrom })
      : [];
    const recoveredById = new Map(recoveredSteps.map((step) => [step.nodeId, step]));

    /**
     * 节点失败后的走向 —— 由 `onError` 决定（见设计文档 §3）：
     *   · `fail`（默认）→ 运行失败；
     *   · `continue` → 非分支节点走普通出边；条件/分支审批失败关闭；
     *   · `branch` → **只**走 `branch:'error'` 的出边（没有 error 出边 → 运行失败）。
     *
     * 以前是「只要有 error 出边就走 error 边」，`onError` 形同虚设 ——
     * 声明了错误分支却不生效，比不声明更坑。现在口径与设计文档、校验层完全一致。
     */
    const continueAfterFailure = (node: WorkflowNode): boolean => {
      const hasLabelledBranches = node.type === 'condition'
        || (node.type === 'approval' && definition.edges.some((edge) => edge.source === node.id && edge.branch !== undefined));
      // 失败续跑不能把 true/false 或 approved/rejected 同时打开。旧定义也在这里失败关闭。
      if (hasLabelledBranches) return false;
      selectOutgoing(definition, node.id, true, undefined, selected);
      return true;
    };
    const failAndSelect = async (node: WorkflowNode, code: string, message: string): Promise<boolean> => {
      const failedStep = await control.failStep({ ...args, nodeId: node.id, code, message });
      stepById.set(node.id, failedStep);
      const onError = isRecord(node.config) ? node.config.onError : undefined;
      if (onError === 'branch') {
        return selectError(definition, node.id, selected);
      }
      if (onError === 'continue') return continueAfterFailure(node);
      return false;
    };

    const completeComposite = async (node: WorkflowNode, output: Record<string, unknown>): Promise<void> => {
      const completed = await control.completeCompositeStep({ ...args, nodeId: node.id, output });
      stepById.set(node.id, completed);
      context = { ...context, nodes: { ...context.nodes, [node.id]: { output } } };
      selectOutgoing(definition, node.id, true, undefined, selected);
    };

    const runLoop = async (node: WorkflowNode): Promise<void> => {
      // body 是**子图**，它的 $ref（input.item / input.index / nodes.<body 内节点>.output.*）
      // 要在**迭代自己的上下文**里解析，不能拿父运行的 context 解析 ——
      // 父 context 里没有 item/index，resolveTemplate 会把取不到的键**整个丢掉**，
      // 循环就会「成功」但每轮输出恒为空。
      const rawConfig = isRecord(node.config) ? node.config : {};
      const { body: rawBody, ...loopConfig } = rawConfig;
      const config = resolveTemplate(loopConfig, context).value;
      const body = isRecord(rawBody) ? rawBody : undefined;
      if (!isRecord(config) || !Array.isArray(config.items) || !body) {
        throw workflowRunFailure('invalid_input', `循环节点 ${node.id} 的 items/body 解析结果不合法`);
      }
      const maxIterations = typeof config.maxIterations === 'number' ? Math.min(100, config.maxIterations) : 20;
      if (config.items.length > maxIterations) {
        throw workflowRunFailure('loop_limit_exceeded', `循环节点 ${node.id} 超过 ${maxIterations} 次上限`);
      }
      const bodyDefinition = body as unknown as WorkflowDefinition;
      const sharedInput = isRecord(config.input) ? config.input : {};
      // 预填 null：失败的迭代**显式占位**（留空洞的话，JSON 序列化会把它变成 null，
      // 下游 $ref 取到 null 而不是「这一轮没有结果」，语义被静默改写）。
      const results: unknown[] = new Array(config.items.length).fill(null);
      const errors: unknown[] = [];
      const concurrency = typeof config.concurrency === 'number' ? Math.max(1, Math.min(10, config.concurrency)) : 1;
      for (let start = 0; start < config.items.length; start += concurrency) {
        if (enforceRunDeadline && Date.now() >= runDeadline) {
          throw workflowRunFailure('run_timeout', '运行总时限已耗尽');
        }
        const batch = config.items.slice(start, start + concurrency);
        await Promise.all(batch.map(async (item, offset) => {
          const index = start + offset;
          try {
            const iteration = await control.createLoopIteration({
              ...args,
              nodeId: node.id,
              index,
              definition: bodyDefinition,
              input: { ...sharedInput, item, index },
            });
            const output = await executeChild(eapWorkflowRun, {
              workflowId: `eap-run-${iteration.runId}`,
              args: [iteration],
            });
            results[index] = output;
          } catch (error) {
            if (!config.continueOnError) throw error;
            errors.push({ index, error: error instanceof Error ? error.message : String(error) });
          }
        }));
      }
      await completeComposite(node, { items: results, errors });
    };

    const runSubflow = async (node: WorkflowNode): Promise<void> => {
      const config = resolveTemplate(node.config ?? {}, context).value;
      if (!isRecord(config) || typeof config.workflowId !== 'string' || typeof config.version !== 'number') {
        throw workflowRunFailure('invalid_input', `子流程节点 ${node.id} 的目标与版本不合法`);
      }
      const child = await control.createSubflowRun({
        ...args,
        nodeId: node.id,
        targetWorkflowId: config.workflowId,
        version: config.version,
        input: isRecord(config.input) ? config.input : {},
      });
      const output = await executeChild(eapWorkflowRun, {
        workflowId: `eap-run-${child.runId}`,
        args: [child],
      });
      await completeComposite(node, output);
    };

    /**
     * 执行一个节点。返回 **true = 已完成**，**false = 挂起等待审批**。
     *
     * 挂起的语义：审批节点**不占批次** —— 其它并行分支继续跑。
     * 以前审批等待写在节点里 `await`，整批 `Promise.all` 都要等它，
     * 一个分支的审批会把其它分支一起冻住（"并行"退化成"串行到审批点"）。
     */
    const runNode = async (
      node: WorkflowNode,
      reservedLlmCalls = 0,
      reservedToolCalls = 0,
      resuming = false,
    ): Promise<boolean> => {
      const mock = loaded.definition.debugMocks?.[node.id];
      if (mock !== undefined) {
        const errors = validateValue(mock, getEffectiveOutputSchema(node, definition), `debugMocks.${node.id}`);
        if (errors.length > 0) {
          if (!await failAndSelect(node, 'invalid_mock_output', errors.join('；'))) {
            throw workflowRunFailure('invalid_mock_output', errors.join('；'));
          }
        } else {
          await completeComposite(node, mock);
        }
        return true;
      }
      if (node.type === 'loop') {
        try {
          await runLoop(node);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          // 步骤级也要带**业务错误码**：写死 loop_failed 会把子运行真正的失败原因
          // （如 insufficient_balance）丢掉，排障只看到一句通用文案。
          const failure = workflowSettlementFailure(error);
          const failureCode = failure instanceof ApplicationFailure && failure.type ? failure.type : 'loop_failed';
          const failureMessage = failure instanceof Error ? failure.message : message;
          if (!await failAndSelect(node, failureCode, failureMessage)) throw error;
        }
        return true;
      }
      if (node.type === 'subflow') {
        try {
          await runSubflow(node);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const failure = workflowSettlementFailure(error);
          const failureCode = failure instanceof ApplicationFailure && failure.type ? failure.type : 'subflow_failed';
          const failureMessage = failure instanceof Error ? failure.message : message;
          if (!await failAndSelect(node, failureCode, failureMessage)) throw error;
        }
        return true;
      }
      const config = isRecord(node.config) ? node.config : {};
      const maxRetries = typeof config.maxRetries === 'number'
        ? Math.max(0, Math.min(10, Math.floor(config.maxRetries)))
        : 2;
      let retries = 0;
      let outcome: NodeActivityResult;
      for (;;) {
        outcome = await nodes.execute({
          ...args, nodeId: node.id, retry: retries > 0, resuming, reservedLlmCalls, reservedToolCalls,
        });
        if (outcome.kind === 'waiting_approval') {
          const approvalId = outcome.step.approvalId;
          if (!approvalId) throw workflowRunFailure('invalid_node_result', `节点 ${node.id} 缺少审批单 ID`);
          // **挂起**这个节点：它不占批次，别的并行分支继续推进。
          // 等审批的决定由主循环统一处理（waitParkedApprovals）。
          const approvalDeadline = Date.now() + runLimits.approvalTimeoutMs;
          const deadline = enforceRunDeadline ? Math.min(approvalDeadline, runDeadline) : approvalDeadline;
          parked.set(node.id, { nodeId: node.id, approvalId, deadline });
          return false;
        }
        if (outcome.kind !== 'failed' || !outcome.retryable || outcome.step.sideEffectUnknown || retries >= maxRetries) break;
        retries += 1;
        const retryDelay = typeof config.retryDelayMs === 'number'
          ? Math.max(0, Math.min(60_000, Math.floor(config.retryDelayMs)))
          : 1000;
        await sleep(Math.min(60_000, retryDelay * 2 ** Math.max(0, retries - 1)));
      }
      if (outcome.kind === 'success') {
        // **合并**而不是整体替换：并行批次里各 Activity 从各自的库快照构造 context，
        // 整体替换会把兄弟节点的输出丢掉（后写的那份不含先写的那份）。
        context = {
          ...context,
          ...outcome.context,
          nodes: { ...context.nodes, ...(outcome.context?.nodes ?? {}) },
        };
        stepById.set(node.id, outcome.step);
        if (node.type === 'output') Object.assign(outputs, outcome.step.output);
        selectOutgoing(definition, node.id, true, outcome.branch, selected);
        return true;
      }
      const failure: NodeFailureResult = outcome;
      const failedStep = await control.failStep({
        ...args, nodeId: node.id, code: failure.code, message: failure.message,
      });
      stepById.set(node.id, failedStep);
      const onError = config.onError;
      if (onError === 'branch') {
        if (selectError(definition, node.id, selected)) return true;
        throw workflowRunFailure(failure.code, failure.message);
      }
      if (onError === 'continue') {
        if (!continueAfterFailure(node)) {
          throw workflowRunFailure('invalid_error_route', `节点 ${node.id} 失败后不能同时继续到互斥分支`);
        }
        return true;
      }
      throw workflowRunFailure(failure.code, failure.message);
    };

    const pending = new Set(ordered.map((node) => node.id));
    const parallel = definition.execution?.mode === 'parallel';
    const maxParallelism = Math.max(1, Math.min(10, definition.execution?.maxParallelism ?? 5));
    /** 挂在审批上的节点：它们不占批次，别的并行分支照跑。 */
    const parked = new Map<string, { nodeId: string; approvalId: string; deadline: number }>();
    let approvalPollIndex = 0;

    /**
     * 等挂起的审批有结论。
     *
     * 等待上限取**两条线里更早的**：
     *   · limits.approvalTimeoutMs（平台默认 24 小时）；
     *   · 审批单自己的 dueAt（节点上的 dueInMinutes）。
     * 网关在 dueAt 之后会拒收决定（approval_expired），worker 若还按 24 小时等，
     * 审批人批不了、运行却要再挂十几小时，租约全程占着。
     */
    const failParkedApproval = async (
      info: { nodeId: string },
      code: string,
      message: string,
    ): Promise<void> => {
      parked.delete(info.nodeId);
      const node = ordered.find((item) => item.id === info.nodeId);
      if (!node) throw workflowRunFailure('invalid_node_result', `挂起节点 ${info.nodeId} 不存在`);
      const continued = await failAndSelect(node, code, message);
      pending.delete(node.id);
      if (!continued) throw workflowRunFailure(code, message);
    };

    const waitParkedApprovals = async (): Promise<void> => {
      // `condition(fn, timeout)` 超时后 resolve(false)，**不留孤儿 timer**。
      // 原来用 `Promise.race([condition(...), sleep(2000)])`：race 的输家 timer 不会被取消，
      // 每轮漏一个 2 秒 Timer 事件 —— 审批默认等待 24 小时就是 4 万多个事件，
      // Temporal 事件历史（5 万上限）会被打爆，服务端终止工作流，
      // 而业务运行永远停在 waiting_approval（没人收口）。
      //
      // 间隔**先快后慢**：刚发起的审批通常几秒内就有结论（延迟低），
      // 长时间挂着的审批越查越稀（历史省），两头都不吃亏。
      const observedVersion = resumeVersion;
      const earliestDeadline = Math.min(...[...parked.values()].map((info) => info.deadline));
      const remaining = earliestDeadline - Date.now();
      const interval = budgetedApprovalPolling
        ? approvalPollIntervalMs(approvalPollIndex, remaining, parked.size)
        : (APPROVAL_POLL_INTERVALS_MS[approvalPollIndex] ?? APPROVAL_POLL_INTERVAL_MAX_MS);
      await condition(() => resumeVersion > observedVersion, interval);
      approvalPollIndex += 1;
      for (const info of [...parked.values()]) {
        let approval: ApprovalView | undefined;
        let queryFailed = false;
        try {
          approval = await control.getApproval({ ...args, approvalId: info.approvalId });
        } catch (error) {
          // 查询审批状态偶发失败（DB 抖动）不该杀掉一个正在等待的运行：下一轮再查。
          // workflow 代码里不能用平台 logger（非确定性）；用 console 走 SDK 的工作流日志。
          queryFailed = true;
          console.warn('查询审批状态失败，继续等待', { runId: args.runId, nodeId: info.nodeId, error: String(error) });
        }
        // 审批单自己的 dueAt 是更紧的一条线（网关在 dueAt 之后会拒收决定）：
        // 拿到审批单时用它收紧截止时间。
        if (!queryFailed && approval?.dueAt) {
          const dueAt = Date.parse(approval.dueAt);
          if (Number.isFinite(dueAt)) info.deadline = Math.min(info.deadline, dueAt);
        }
        // 超时判定**不受查询结果影响**：
        // 查询失败只是「这一轮拿不到结论」，不能把「已经超时了」一起跳过 ——
        // 否则查询一直失败时审批永远不超时，运行挂到租约 TTL。
        const runExpired = enforceRunDeadline && Date.now() >= runDeadline;
        const deadlinePassed = Date.now() >= info.deadline;
        if (queryFailed) {
          // 拿不到结论：只能按超时收口（否则这一轮永远挂着，运行占着租约）。
          if (runExpired || deadlinePassed) {
            await failParkedApproval(
              info,
              runExpired ? 'run_timeout' : 'approval_timeout',
              runExpired ? '运行总时限已耗尽' : '审批等待超时',
            );
          }
          continue;
        }
        if (!approval) continue;
        if (approval.status === 'pending') {
          if (runExpired || deadlinePassed) {
            await failParkedApproval(
              info,
              runExpired ? 'run_timeout' : 'approval_timeout',
              runExpired ? '运行总时限已耗尽' : '审批等待超时',
            );
          }
          continue;
        }
        // 已有结论 → 回来把这个节点跑完（resuming：复用已决审批，不再新建审批单）。
        parked.delete(info.nodeId);
        const node = ordered.find((item) => item.id === info.nodeId);
        if (!node) continue;
        if (approval.status === 'expired' || approval.status === 'cancelled') {
          await failParkedApproval(
            info,
            approval.status === 'expired' ? 'approval_timeout' : 'run_cancelled',
            approval.status === 'expired' ? '审批已过期' : '审批已取消',
          );
          continue;
        }
        const done = await runNode(node, 0, 0, true);
        if (done) pending.delete(node.id);
      }
    };

    while (pending.size > 0) {
      if (enforceRunDeadline && Date.now() >= runDeadline) {
        throw workflowRunFailure('run_timeout', '运行总时限已耗尽');
      }
      const ready = ordered.filter((node) => {
        if (!pending.has(node.id)) return false;
        if (parked.has(node.id)) return false;   // 挂在审批上的节点不参与调度
        const incoming = definition.edges.filter((edge) => edge.target === node.id);
        return incoming.every((edge) => {
          const status = stepById.get(edge.source)?.status;
          return status === 'succeeded' || status === 'failed' || status === 'skipped';
        });
      });
      if (ready.length === 0) {
        // 没有可推进的节点：如果还有挂着的审批，就等决定（**不阻塞其它分支** ——
        // 它们已经在之前的批次里跑完了）；否则是真的收敛不了。
        if (parked.size === 0) throw workflowRunFailure('invalid_dag', '工作流存在无法收敛的节点');
        await waitParkedApprovals();
        continue;
      }
      const batch = parallel ? ready.slice(0, maxParallelism) : ready.slice(0, 1);
      // 历史用量由 Activity 侧从库里的步骤统计；这里只预留其他并行节点的用量。
      // 当前节点自己的额度在处理器调用前再占，不能提前重复扣减。
      //
      // 预留只算**本批次里真的会执行**的节点：
      // 恢复命中的（已成功）和分支没选中的（被跳过）根本不会发起调用，
      // 把它们算进去会凭空多占额度 ⇒ 假性的 `llm_call_limit_exceeded`。
      const activeBatch = batch.filter((node) => {
        const recovered = recoveredById.get(node.id);
        if (recovered?.status === 'succeeded' || recovered?.status === 'skipped') return false;
        const incoming = definition.edges.filter((edge) => edge.target === node.id);
        return node.type === 'input' || incoming.some((edge) => selected.get(edge.id) === true);
      });
      await Promise.all(batch.map(async (node) => {
        const recovered = recoveredById.get(node.id);
        if (recovered?.status === 'succeeded' || recovered?.status === 'skipped') {
          stepById.set(node.id, recovered);
          if (recovered.status === 'skipped') {
            selectOutgoing(definition, node.id, false, undefined, selected);
            pending.delete(node.id);
            return;
          }
          const output = (recovered.output ?? {}) as Record<string, unknown>;
          context = { ...context, nodes: { ...context.nodes, [node.id]: { output } } };
          let branch: BranchKind | undefined;
          if (node.type === 'condition') {
            const expression = isRecord(node.config) ? node.config.condition : undefined;
            const evaluation = evaluateCondition(expression as never, context);
            if (evaluation.issues.length > 0) {
              throw workflowRunFailure('condition_evaluation', evaluation.issues.map((issue) => issue.message).join('；'));
            }
            branch = evaluation.value ? 'true' : 'false';
          } else if (node.type === 'approval' && definition.edges.some((edge) => edge.source === node.id && edge.branch)) {
            branch = output.approved === true ? 'approved' : 'rejected';
          }
          if (node.type === 'output') Object.assign(outputs, output);
          selectOutgoing(definition, node.id, true, branch, selected);
          pending.delete(node.id);
          return;
        }
        const incoming = definition.edges.filter((edge) => edge.target === node.id);
        const selectedNode = node.type === 'input' || incoming.some((edge) => selected.get(edge.id) === true);
        if (!selectedNode) {
          const skipped = await control.skip({ ...args, nodeId: node.id });
          stepById.set(node.id, skipped);
          selectOutgoing(definition, node.id, false, undefined, selected);
          pending.delete(node.id);
          return;
        }
        const reservations = otherCallReservations(activeBatch, node);
        const done = await runNode(node, reservations.llm, reservations.tool);
        // 挂起（等待审批）的节点**留在 pending 里** —— 它还没完成，
        // 删掉的话它的下游会被当成「前置已完成」而错误推进。
        if (done) pending.delete(node.id);
      }));
    }
    if (enforceRunDeadline && Date.now() >= runDeadline) {
      throw workflowRunFailure('run_timeout', '运行总时限已耗尽');
    }
    await control.finish({ ...args, target: 'succeeded' });
    return outputs;
  } catch (error) {
    const failure = workflowSettlementFailure(error);
    if (failure instanceof ApplicationFailure && failure.type) {
      finalCode = failure.type;
      finalMessage = failure.message;
    } else {
      finalMessage = failure instanceof Error ? failure.message : String(failure);
      if (finalMessage.toLowerCase().includes('cancel')) finalCode = 'run_cancelled';
    }
    const propagated = failure instanceof ApplicationFailure || failure instanceof CancelledFailure
      ? failure
      : ApplicationFailure.fromError(failure, { type: finalCode, nonRetryable: true });
    // 收尾必须**不可被取消打断**：
    // 取消时 Temporal 会把取消异常抛进工作流，如果收尾 Activity 跟着被取消，
    // 并发租约就没人释放了 —— 额度一直被占到租约 TTL（现在 30 天）为止。
    // Worker 可从 Temporal 参数或运行记录取得持有者令牌，收尾时必须在这里释放。
    await CancellationScope.nonCancellable(async () => {
      await control.finish({
        ...args, target: 'failed', code: finalCode, message: finalMessage.slice(0, 2000),
      });
    });
    throw propagated;
  }
}


export async function eapTriggeredRun(args: TriggeredRunArgs): Promise<Record<string, unknown>> {
  const settleFailedChild = patched('v2-trigger-child-settlement');
  const run = await control.createTriggeredRun({
    ...args,
    eventId: args.eventId === 'scheduled' ? String(Date.now()) : args.eventId,
  });
  try {
    return await executeChild(eapWorkflowRun, {
      workflowId: `eap-run-${run.runId}`,
      args: [run],
    });
  } catch (error) {
    if (!settleFailedChild) throw error;
    // 子工作流起不来（Temporal 不可达 / 工作流 ID 冲突等）：运行行已经落库、
    // 并发租约已经占了，却没人收尾 ⇒ 运行一直挂在 queued，额度一直被占，
    // 只能等对账按 staleMs 之后当「孤儿」收口。
    // 这里主动收掉：运行判失败、租约释放。
    // （子工作流跑过再失败的情况：子工作流自己已经 finish 过，这里是幂等收尾。）
    const failure = workflowSettlementFailure(error);
    const code = failure instanceof ApplicationFailure && failure.type ? failure.type : 'trigger_start_failed';
    const message = failure instanceof Error ? failure.message : String(failure);
    await CancellationScope.nonCancellable(async () => {
      await control.finish({
        ...run, target: 'failed', code, message: message.slice(0, 2000),
      });
    });
    throw error;
  }
}
