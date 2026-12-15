import {
  createLogger,
  formatWorkflowCursor,
  identityDepartmentIds,
  identityIsRestricted,
  identityMissingAttributes,
  type Identity,
  type MetadataStore,
  type WorkflowActor,
  type WorkflowRunRecord,
  type WorkflowRunStatus,
  type ToolSpec,
} from '@eap/platform-core';
import {
  InMemoryWorkflowConcurrencyPort,
  TERMINAL_RUN_STATUSES,
  WorkflowRuntime,
  WorkflowRuntimeError,
  validateDefinition,
  type WorkflowConcurrencyLimits,
  type WorkflowConcurrencyPort,
  type WorkflowDefinition,
  type WorkflowResourceScope,
  type WorkflowStartRequest,
} from '@eap/workflow-core';
import { GatewayRequestError, type GatewayClient } from '../gateway-client.js';
import { assertUsableValidation } from './http.js';
import { createWorkflowNodeHandlers, type WorkflowApprovalPort, type WorkflowExecutionContext } from './nodes.js';

const log = createLogger('agent:workflow');
const ACTIVE_STATUSES: readonly WorkflowRunStatus[] = ['queued', 'running', 'waiting_approval'];

export interface RebuildableWorkflowConcurrencyPort extends WorkflowConcurrencyPort {
  rebuild(loadRuns: () => Promise<WorkflowRunRecord[]>): Promise<number>;
  close?(): Promise<void>;
}

export interface WorkflowServiceOptions {
  store: MetadataStore;
  gateway: GatewayClient;
  hitl: WorkflowApprovalPort;
  runtime?: WorkflowRuntime;
  concurrency?: WorkflowConcurrencyPort;
  /** 并发限额覆盖（见 7.5 R5）；平台上限不可突破，业务侧只能收紧。 */
  concurrencyLimits?: Partial<WorkflowConcurrencyLimits>;
  /** 启动巡检：等待审批超过该时长的运行要告警。 */
  waitingApprovalWarnMs?: number;
  /** 单节点默认超时（毫秒）；节点级 `config.timeoutMs` 可单独覆盖。 */
  nodeTimeoutMs?: number;
  /** 只读节点的重试次数（0–2）。 */
  maxRetries?: number;
  /** 重试退避基数（毫秒）：实际退避按指数增长并叠加抖动。 */
  retryDelayMs?: number;
  /** 结构化输出校验失败后的修复次数（0–2）。 */
  maxRepairs?: number;
}

export function workflowActor(identity: Identity): WorkflowActor {
  const restricted = identityIsRestricted(identity);
  return {
    userId: identity.userId,
    // 属性未确认时不信任角色与部门声明，只保留本人及租户级资源的只读范围。
    departmentIds: restricted ? [] : identityDepartmentIds(identity),
    isAdmin: !restricted && (identity.role === 'admin' || identity.role === 'platform-admin'),
  };
}

export function workflowIdentitySnapshot(identity: Identity): Record<string, unknown> {
  return {
    role: identity.role,
    deptId: identity.deptId,
    sensitivity: identity.sensitivity,
    scopes: identity.scopes,
    // 受限状态也进快照 —— 事后审计要能看出「这条运行发起时属性未确认」。
    // 少了这一项，快照里的 role/deptId 看起来与正常身份一样，
    // 事后翻记录会误判成「当时是个正常管理员」。
    missingAttributes: identityMissingAttributes(identity),
  };
}

export class WorkflowService {
  readonly runtime: WorkflowRuntime;
  protected readonly store: MetadataStore;
  protected readonly gateway: GatewayClient;
  protected readonly concurrency: WorkflowConcurrencyPort;
  private readonly waitingApprovalWarnMs: number;
  private readonly active = new Map<string, {
    tenantId: string;
    runId: string;
    promise: Promise<WorkflowRunRecord | undefined>;
  }>();

  constructor(options: WorkflowServiceOptions) {
    this.store = options.store;
    this.gateway = options.gateway;
    this.concurrency = options.concurrency ?? new InMemoryWorkflowConcurrencyPort();
    this.waitingApprovalWarnMs = options.waitingApprovalWarnMs ?? 900_000;
    this.runtime = options.runtime ?? new WorkflowRuntime({
      store: options.store,
      handlers: createWorkflowNodeHandlers(options.gateway, options.hitl, options.store),
      concurrency: this.concurrency,
      concurrencyLimits: options.concurrencyLimits,
      // 超时与重试策略从部署配置下来：换模型、调重试不必改代码发版。
      nodeTimeoutMs: options.nodeTimeoutMs,
      maxRetries: options.maxRetries,
      retryDelayMs: options.retryDelayMs,
      maxRepairs: options.maxRepairs,
    });
  }

  async resourceScope(identity: Identity, accessToken: string): Promise<WorkflowResourceScope> {
    const tenant = await this.store.getTenant(identity.tenantId);
    if (!tenant || !tenant.enabled) {
      throw new WorkflowRuntimeError('tenant_disabled', '租户不存在或已禁用');
    }
    const models = await this.store.listVirtualModels();
    let tools: ToolSpec[];
    try {
      tools = await this.gateway.listTools(accessToken);
    } catch (error) {
      if (error instanceof GatewayRequestError && error.status === 401) {
        throw new WorkflowRuntimeError('authentication_expired', '访问令牌已失效，请重新登录');
      }
      // 工具目录来自网关：网关不可达或令牌失效都要归一成明确的领域错误，
      // 否则调用方只能看到一个没有语义的 500。
      throw new WorkflowRuntimeError(
        'resource_scope_unavailable',
        `拉取工具目录失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const actor = workflowActor(identity);
    const departmentIds = new Set(actor.departmentIds ?? []);
    return {
      models: models
        .filter((model) => model.enabled && (tenant.models.length === 0 || tenant.models.includes(model.name)))
        .map((model) => model.name),
      tools: tools.map((tool) => `${tool.serverId}/${tool.name}`),
      // 当前实现把 knowledgeScope 绑定为部门范围；非管理员不能借租户目录跨部门。
      knowledgeScopes: actor.isAdmin
        ? tenant.knowledgeBases
        : tenant.knowledgeBases.filter((scope) => departmentIds.has(scope)),
    };
  }

  async start(
    request: Omit<WorkflowStartRequest, 'identitySnapshot' | 'resources'>,
    identity: Identity,
    accessToken: string,
  ): Promise<WorkflowRunRecord> {
    if (request.tenantId !== identity.tenantId || request.initiatorId !== identity.userId) {
      throw new WorkflowRuntimeError('run_identity_mismatch', '运行身份必须来自当前令牌');
    }
    // 资源白名单在**创建运行之前**解析：解析失败时直接报错，
    // 不能先建出一个永远跑不起来的运行（见 8.3 恢复时点重校验权限）。
    const resources = await this.resourceScope(identity, accessToken);
    const run = await this.runtime.start({
      ...request,
      identitySnapshot: workflowIdentitySnapshot(identity),
      resources,
      onLease: (lease, run) => {
        this.captureLease(lease, run);
        request.onLease?.(lease, run);
      },
    });
    if (run.status === 'queued') this.drive(run, identity, accessToken, false, resources);
    return run;
  }

  async resume(tenantId: string, runId: string, identity: Identity, accessToken: string): Promise<WorkflowRunRecord> {
    const run = await this.store.getWorkflowRun(tenantId, runId, workflowActor(identity));
    if (!run) throw new WorkflowRuntimeError('run_not_found', '运行不存在');
    if (run.initiatorId !== identity.userId) {
      throw new WorkflowRuntimeError('resume_identity_mismatch', '只能由原发起人携带最新令牌恢复运行');
    }
    if (run.status === 'queued') {
      const resources = await this.resourceScope(identity, accessToken);
      this.drive(run, identity, accessToken, false, resources);
      return run;
    }
    if (run.status !== 'waiting_approval') {
      throw new WorkflowRuntimeError('invalid_run_state', `只有 queued 或 waiting_approval 状态可以恢复，实际为 ${run.status}`);
    }
    const steps = await this.store.listWorkflowStepRuns(tenantId, runId, { limit: 50 });
    const waiting = steps.filter((step) => step.status === 'waiting_approval');
    if (waiting.length !== 1 || !waiting[0].approvalId) {
      throw new WorkflowRuntimeError('invalid_step_state', '运行缺少唯一的待审批节点或审批单 ID');
    }
    const approval = await this.store.getApproval(waiting[0].approvalId);
    if (!approval || approval.tenantId !== tenantId || approval.userId !== identity.userId ||
        approval.sessionId !== run.id || approval.traceId !== run.traceId) {
      throw new WorkflowRuntimeError('approval_binding_mismatch', '审批单与运行身份或根 Trace 不一致');
    }
    if (approval.status === 'pending') return run;
    // 恢复前的资源白名单解析必须**同步失败**：令牌失效、租户停用或网关不可达时，
    // 接口要如实报错，不能回一个 202 让调用方以为恢复已经受理。
    const resources = await this.resourceScope(identity, accessToken);
    this.drive(run, identity, accessToken, true, resources);
    return run;
  }

  /**
   * 人工恢复被中断的运行 —— 以原发起人身份**新建一条重放运行**。
   *
   * 中断是终态、不重开（见 8.3 安全恢复）：所以「恢复」不是把旧运行拉回 running，
   * 而是用原运行的定义、输入与版本重跑一次，并把重放来源记在新运行上。
   * 这么定的三个理由：
   * - 终态不可变：旧运行的步骤、错误与留痕是证据，不能被后续执行覆盖；
   * - 权限要重新校验：恢复时点的角色、部门、密级可能已经变了；
   * - 有不确定写副作用时不能自动重放，必须人工确认外部系统状态。
   */
  protected supportsCheckpointRecovery(): boolean {
    return false;
  }

  /**
   * 审批已决 → 唤醒等待中的执行。
   *
   * 默认不支持（进程内执行底座靠自己的审批定时器）；Temporal 底座覆写成发 Signal。
   */
  async notifyApprovalDecided(tenantId: string, runId: string): Promise<boolean> {
    return false;
  }

  /**
   * 释放某次运行的并发租约（**跨副本**）。
   *
   * 令牌在运行记录里（`concurrencyToken`）—— 持有租约的可能是另一个副本
   * （多副本部署、Worker 侧收尾、对账收尾），没有令牌就释放不掉，
   * 并发额度会被占到租约 TTL（现在 30 天）为止。
   */
  async releaseRunLease(run: WorkflowRunRecord): Promise<void> {
    // 没有令牌 = 这条运行**不是我们持有的**（本次落库之前创建的运行没有令牌）。
    // 这种情况跳开发放即可 —— **不算失败**：令牌我们根本没有，
    // 硬去释放必然被拒（Redis 按令牌校验），把它当成故障会让调用方一直重试。
    // 额度由下次启动的租约重建（或租约 TTL）纠正。
    if (!run.concurrencyToken) return;
    const released = await this.concurrency.release?.(`${run.tenantId}:${run.id}`, run.concurrencyToken);
    if (released === false) {
      throw new WorkflowRuntimeError('lease_release_rejected', '租约释放被并发端口拒绝');
    }
  }

  async settleReconciledRun(
    run: WorkflowRunRecord,
    reason: { code: string; message: string },
  ): Promise<void> {
    // 先释放再写终态：释放**临时失败**时保留非终态，下一轮对账还能重试；
    // 若先写终态再释放，失败后将永远扫不到这条运行，只能等 30 天 TTL。
    try {
      await this.releaseRunLease(run);
    } catch (error) {
      // 但「释放被拒」（并发端口说我们不是持有者）**不是临时故障** ——
      // 再重试一万次也是同样的结果。这种情况下必须**照样把投影收口**，
      // 否则这条运行永远停在非终态（正是对账要消灭的僵尸），
      // 额度只能等租约 TTL 或下次启动的重建来纠正。
      const rejected = error instanceof WorkflowRuntimeError && error.code === 'lease_release_rejected';
      if (!rejected) throw error;
      log.warn('租约释放被拒（不是持有者），仍收口运行投影；额度由租约重建或 TTL 纠正', {
        runId: run.id,
        tenantId: run.tenantId,
        error: String(error),
      });
    }
    await this.runtime.interrupt(run.tenantId, run.id, reason);
  }

  async replayInterruptedRun(
    tenantId: string,
    runId: string,
    identity: Identity,
    accessToken: string,
    options: { confirmExternalState?: boolean } = {},
  ): Promise<{ run: WorkflowRunRecord; source: WorkflowRunRecord }> {
    const source = await this.store.getWorkflowRun(tenantId, runId, workflowActor(identity));
    if (!source) throw new WorkflowRuntimeError('run_not_found', '运行不存在');
    // 恢复只能由**原发起人**用自己的最新令牌发起：管理员也不能代跑他人的运行
    // （那等于绕过「不使用审批人令牌代跑」）。
    if (source.initiatorId !== identity.userId) {
      throw new WorkflowRuntimeError('resume_identity_mismatch', '只能由原发起人携带最新令牌恢复运行');
    }
    if (source.status !== 'interrupted' && !(this.supportsCheckpointRecovery() && source.status === 'failed')) {
      throw new WorkflowRuntimeError('invalid_run_state', `只有 failed 或 interrupted 状态可以人工恢复，实际为 ${source.status}`);
    }
    // 工作流被软删除时不能重放：不先查这一步，后面的写运行会因「工作流读不到」
    // 报成 `run_already_exists`（运行 ID 或幂等键已存在），把排障引向错误方向。
    // 这里不传 actor（内部可信读）：只需判断「是否已删除」，
    // 原发起人换部门后不该因为可见范围变化而误报成「工作流已删除」。
    const workflow = await this.store.getWorkflow(tenantId, source.workflowId);
    if (!workflow || workflow.deletedAt) {
      throw new WorkflowRuntimeError('workflow_deleted', '该运行所属的工作流已被删除，无法重放');
    }
    // 重放用**原运行当时的那份定义**：调试模式取定义快照，正式模式取对应版本
    // （已发布版本不可变，取回来的就是当初跑的那份）。
    const definition = source.mode === 'debug'
      ? source.definitionSnapshot
      : (await this.store.getWorkflowVersion(tenantId, source.workflowId, source.workflowVersion))?.definition;
    if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
      throw new WorkflowRuntimeError('run_definition_missing', '原运行的定义不可读，无法重放');
    }
    const steps = await this.store.listWorkflowStepRuns(tenantId, runId, { limit: 200 });
    // **已完成的写操作不能重放**（见设计文档 8.3「已成功节点不重复执行」）。
    //
    // 重放是以原定义新建一条运行、整条流程从头再跑一遍，所以那些**结果确定、
    // 已经落地**的写会被执行第二次（重复下单/付款/建单）。
    // 这与「结果不明」是两类：结果不明的可以由人确认外部系统状态后放行，
    // 而已落地的写**确认了也一样会重复写** —— 所以只能拒绝重放，请用户另建流程。
    //
    // 判定口径与运行期一致：`tool` 与 `agent` 节点都可能有写副作用
    // （见 runtime 的 abortReason：mayWrite = tool || agent）。
    const writeNodeIds = new Set(
      ((definition as WorkflowDefinition).nodes ?? [])
        .filter((node) => node.type === 'tool' || node.type === 'agent')
        .map((node) => node.id),
    );
    const succeededWrites = steps.filter(
      (step) => step.status === 'succeeded' && writeNodeIds.has(step.nodeId),
    );
    if (!this.supportsCheckpointRecovery() && succeededWrites.length > 0) {
      throw new WorkflowRuntimeError(
        'replay_write_already_succeeded',
        `该运行有 ${succeededWrites.length} 个已完成的写操作，重放会再次执行它们；`
        + '请另建流程重新发起，不要重放这条运行',
      );
    }
    // 已确定落地的写优先于人工确认：两条证据同时存在时，确认也不能让重放变合法。
    const uncertain = steps.filter((step) => step.sideEffectUnknown).length;
    if (uncertain > 0 && !options.confirmExternalState) {
      throw new WorkflowRuntimeError(
        'external_state_confirmation_required',
        `该运行有 ${uncertain} 个结果不明的写操作，必须人工确认外部系统状态后才能重放`,
      );
    }
    if (!source.input || typeof source.input !== 'object' || Array.isArray(source.input)) {
      throw new WorkflowRuntimeError('invalid_input', '原运行输入不是对象，不能按不同输入静默重放');
    }
    // 资源白名单按**恢复时点**重新解析并重校验定义：角色、部门、密级可能已经变了。
    const resources = await this.resourceScope(identity, accessToken);
    assertUsableValidation(validateDefinition(definition as WorkflowDefinition, { resources }));
    // 幂等键：同一时刻的重复重放收敛为同一条运行（连点、客户端重试、脚本循环）。
    // 序号只数**已终态**的前序重放：
    // - 前一次重放还在跑（queued / running / waiting_approval）→ 序号不变 → 幂等键相同 →
    //   重复请求收敛到同一条运行，不会开出第二条；
    // - 前一次重放已终态 → 序号 +1 → 幂等键不同 → 允许再试一次。
    // 幂等不等于「永远只能试一次」，否则第一次重放因外部原因失败后就再也试不了。
    const attempt = await this.countTerminalReplays(source);
    const run = await this.runtime.start({
      tenantId,
      workflowId: source.workflowId,
      workflowVersion: source.workflowVersion,
      initiatorId: identity.userId,
      identitySnapshot: workflowIdentitySnapshot(identity),
      input: source.input as Record<string, unknown>,
      mode: source.mode,
      definition: definition as WorkflowDefinition,
      definitionChecksum: source.definitionChecksum,
      recoveredFrom: source.id,
      idempotencyKey: `recover:${source.id}:${attempt}`,
      resources,
      onLease: (lease, run) => this.captureLease(lease, run),
    });
    if (run.status === 'queued') this.drive(run, identity, accessToken, false, resources);
    return { run, source };
  }

  private async countTerminalReplays(source: WorkflowRunRecord): Promise<number> {
    let count = 0;
    let cursor: string | undefined;
    do {
      const page = await this.store.listWorkflowRuns({
        tenantId: source.tenantId,
        workflowId: source.workflowId,
        initiatorId: source.initiatorId,
        recoveredFrom: source.id,
        limit: 200,
        cursor,
      });
      count += page.filter((run) => TERMINAL_RUN_STATUSES.includes(run.status)).length;
      const last = page.at(-1);
      cursor = page.length === 200 && last ? formatWorkflowCursor(last.createdAt, last.id) : undefined;
    } while (cursor);
    return count;
  }

  async cancel(tenantId: string, runId: string, identity: Identity): Promise<WorkflowRunRecord> {
    const run = await this.store.getWorkflowRun(tenantId, runId, workflowActor(identity));
    if (!run) throw new WorkflowRuntimeError('run_not_found', '运行不存在');
    if (run.initiatorId !== identity.userId && !workflowActor(identity).isAdmin) {
      throw new WorkflowRuntimeError('cancel_forbidden', '只有运行发起人或管理员可以取消');
    }
    return this.runtime.cancel(tenantId, runId);
  }

  async initialize(): Promise<void> {
    const running = await this.listActiveRuns('running');
    for (const run of running) {
      await this.runtime.interrupt(run.tenantId, run.id);
    }
    if (running.length > 0) {
      // 中断运行巡检（见 15 阶段 R11）：服务重启会把遗留的 running 打成 interrupted，
      // 用户只会看到「卡住」却不知道为什么 —— 启动时必须留下告警痕迹。
      log.warn('检测到遗留运行，已标记为中断，需要人工确认外部系统状态', {
        count: running.length,
        runIds: running.slice(0, 20).map((run) => run.id),
      });
    }
    await this.rebuildConcurrency();
    const waiting = await this.listActiveRuns('waiting_approval');
    for (const run of waiting) {
      try {
        await this.runtime.restoreWaiting(run.tenantId, run.id);
      } catch (error) {
        log.error('审批等待状态恢复失败，运行已标记为中断', {
          runId: run.id,
          error: error instanceof Error ? error.message : String(error),
        });
        await this.runtime.interrupt(run.tenantId, run.id);
      }
    }
    this.reportStaleWaitingRuns(waiting);
  }

  /** 长时间等待审批的运行要告警：审批一直没人处理时用户只会看到「卡住」。 */
  private reportStaleWaitingRuns(waiting: WorkflowRunRecord[]): void {
    const stale = waiting.filter((run) => {
      const startedAt = Date.parse(run.updatedAt ?? run.createdAt);
      return Number.isFinite(startedAt) && Date.now() - startedAt >= this.waitingApprovalWarnMs;
    });
    if (stale.length === 0) return;
    log.warn('存在长时间等待人工审批的工作流运行', {
      count: stale.length,
      runIds: stale.slice(0, 20).map((run) => run.id),
      thresholdMs: this.waitingApprovalWarnMs,
    });
  }

  async close(): Promise<void> {
    const active = [...this.active.values()];
    for (const item of active) {
      await this.runtime.interrupt(item.tenantId, item.runId).catch(() => undefined);
    }
    await Promise.all(active.map((item) => item.promise));
    this.runtime.dispose();
    if (this.isRebuildable(this.concurrency)) await this.concurrency.close?.();
  }

  async waitForIdle(tenantId: string, runId: string): Promise<void> {
    await this.active.get(`${tenantId}:${runId}`)?.promise;
  }

  protected captureLease(_lease: unknown, _run: WorkflowRunRecord): void {}

  protected drive(
    run: WorkflowRunRecord,
    identity: Identity,
    accessToken: string,
    resuming: boolean,
    resolvedResources?: WorkflowResourceScope,
  ): void {
    const key = `${run.tenantId}:${run.id}`;
    if (this.active.has(key)) return;
    const executionContext: WorkflowExecutionContext = { identity, accessToken };
    const operation = (async () => {
      // 资源白名单正常路径下已在 start / resume 里同步解析过；
      // 这里再兜底解析一次只为防御。解析失败必须把运行收敛到终态：
      // 这条路径上没有任何节点被触发，但 `start()` 已经占用了并发租约 ——
      // 不收敛就会让运行永久卡在 `queued`，并发额度也会一直被占着。
      let resources = resolvedResources;
      if (!resources) {
        try {
          resources = await this.resourceScope(identity, accessToken);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          log.error('工作流资源白名单解析失败，运行已标记为失败', {
            runId: run.id,
            error: message,
          });
          return this.runtime.failBeforeExecution(
            run.tenantId, run.id, 'resource_scope_unavailable', message,
          );
        }
      }
      const options = { resources, executionContext };
      return resuming
        ? this.runtime.resume(run.tenantId, run.id, options)
        : this.runtime.execute(run.tenantId, run.id, options);
    })().catch(async (error) => {
      log.error('工作流后台执行失败', {
        runId: run.id,
        code: error instanceof WorkflowRuntimeError ? error.code : 'runtime_error',
        error: error instanceof Error ? error.message : String(error),
      });
      return this.store.getWorkflowRun(run.tenantId, run.id);
    });
    const tracked = operation.finally(() => this.active.delete(key));
    this.active.set(key, { tenantId: run.tenantId, runId: run.id, promise: tracked });
  }

  protected async rebuildConcurrency(): Promise<void> {
    if (this.isRebuildable(this.concurrency)) {
      await this.concurrency.rebuild(() => this.listActiveRuns());
    }
  }

  private isRebuildable(port: WorkflowConcurrencyPort): port is RebuildableWorkflowConcurrencyPort {
    return 'rebuild' in port && typeof port.rebuild === 'function';
  }

  private async listActiveRuns(status?: WorkflowRunStatus): Promise<WorkflowRunRecord[]> {
    const tenants = await this.store.listTenants();
    const output: WorkflowRunRecord[] = [];
    for (const tenant of tenants) {
      for (const current of status ? [status] : ACTIVE_STATUSES) {
        let cursor: string | undefined;
        do {
          const page = await this.store.listWorkflowRuns({
            tenantId: tenant.id,
            status: current,
            limit: 200,
            cursor,
          });
          output.push(...page);
          const last = page.at(-1);
          cursor = last ? formatWorkflowCursor(last.createdAt, last.id) : undefined;
        } while (cursor);
      }
    }
    return output;
  }
}
