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
  resolveLimits,
  validateDefinition,
  type WorkflowConcurrencyLimits,
  type WorkflowConcurrencyPort,
  type WorkflowDefinition,
  type WorkflowResourceScope,
  type WorkflowStartRequest,
} from '@eap/workflow-core';
import { GatewayRequestError, type GatewayClient } from '../gateway-client.js';
import { findUncertainWriteInChain } from './checkpoint.js';
import { assertUsableValidation } from './http.js';
import { createWorkflowNodeHandlers, type WorkflowApprovalPort } from './nodes.js';

const log = createLogger('agent:workflow');
const ACTIVE_STATUSES: readonly WorkflowRunStatus[] = ['queued', 'running', 'waiting_approval'];

/**
 * 源运行没有 expiresAt 时（本次落库之前创建的运行），按
 * 「源创建时间 + 原定义运行上限」算它的真实截止。
 *
 * 与 Worker 侧子运行的 `parentDeadlineFallback` 同口径：
 * 没有兜底的话，恢复出来的运行会拿到一整段**新的**期限，
 * 源运行已经消耗掉的时间等于白给。
 */
function recoveredDeadlineFallback(source: WorkflowRunRecord, definition: WorkflowDefinition): string {
  const limit = resolveLimits(definition.limits).timeoutMs;
  const created = Date.parse(source.createdAt);
  const deadline = (Number.isFinite(created) ? created : Date.now()) + limit;
  return new Date(deadline).toISOString();
}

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

export async function resolveWorkflowResourceScope(
  store: MetadataStore,
  gateway: GatewayClient,
  identity: Identity,
  accessToken: string,
): Promise<WorkflowResourceScope> {
  const tenant = await store.getTenant(identity.tenantId);
  if (!tenant || !tenant.enabled) {
    throw new WorkflowRuntimeError('tenant_disabled', '租户不存在或已禁用');
  }
  const models = await store.listVirtualModels();
  let tools: ToolSpec[];
  try {
    tools = await gateway.listTools(accessToken);
  } catch (error) {
    if (error instanceof GatewayRequestError && error.status === 401) {
      throw new WorkflowRuntimeError('authentication_expired', '访问令牌已失效，请重新登录');
    }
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
    knowledgeScopes: actor.isAdmin
      ? tenant.knowledgeBases
      : tenant.knowledgeBases.filter((scope) => departmentIds.has(scope)),
  };
}

export abstract class WorkflowService {
  readonly runtime: WorkflowRuntime;
  protected readonly store: MetadataStore;
  protected readonly gateway: GatewayClient;
  protected readonly concurrency: WorkflowConcurrencyPort;

  constructor(options: WorkflowServiceOptions) {
    this.store = options.store;
    this.gateway = options.gateway;
    this.concurrency = options.concurrency ?? new InMemoryWorkflowConcurrencyPort();
    this.runtime = options.runtime ?? new WorkflowRuntime({
      store: options.store,
      handlers: createWorkflowNodeHandlers(options.gateway, options.hitl, options.store),
      concurrency: this.concurrency,
      concurrencyLimits: options.concurrencyLimits,
    });
  }

  async resourceScope(identity: Identity, accessToken: string): Promise<WorkflowResourceScope> {
    return resolveWorkflowResourceScope(this.store, this.gateway, identity, accessToken);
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
      onLease: request.onLease,
    });
    if (run.status === 'queued') this.drive(run);
    return run;
  }

  abstract notifyApprovalDecided(tenantId: string, runId: string): Promise<boolean>;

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
    // 对账收口后会立即按运行表重建计数；重建失败时才由租约 TTL 兜底。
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
    let rebuildLeaseCounts = !run.concurrencyToken;
    try {
      await this.releaseRunLease(run);
    } catch (error) {
      const rejected = error instanceof WorkflowRuntimeError && error.code === 'lease_release_rejected';
      if (!rejected) throw error;
      rebuildLeaseCounts = true;
      log.warn('租约释放被拒，仍收口运行投影并重建并发计数', {
        runId: run.id,
        tenantId: run.tenantId,
        error: String(error),
      });
    }
    await this.runtime.interrupt(run.tenantId, run.id, reason);
    if (rebuildLeaseCounts) {
      await this.rebuildConcurrency().catch((error) => {
        log.error('运行已收口，但并发计数重建失败；请检查 Redis，租约 TTL 仍是最后兜底', {
          runId: run.id, error: String(error),
        });
      });
    }
  }

  async recoverRun(
    tenantId: string,
    runId: string,
    identity: Identity,
    accessToken: string,
  ): Promise<{ run: WorkflowRunRecord; source: WorkflowRunRecord }> {
    const source = await this.store.getWorkflowRun(tenantId, runId, workflowActor(identity));
    if (!source) throw new WorkflowRuntimeError('run_not_found', '运行不存在');
    // 恢复只能由**原发起人**用自己的最新令牌发起：管理员也不能代跑他人的运行
    // （那等于绕过「不使用审批人令牌代跑」）。
    if (source.initiatorId !== identity.userId) {
      throw new WorkflowRuntimeError('resume_identity_mismatch', '只能由原发起人携带最新令牌恢复运行');
    }
    if (source.status !== 'interrupted' && source.status !== 'failed') {
      throw new WorkflowRuntimeError('invalid_run_state', `只有 failed 或 interrupted 状态可以人工恢复，实际为 ${source.status}`);
    }
    // 工作流被软删除时不能恢复：不先查这一步，后面的写运行会因「工作流读不到」
    // 报成 `run_already_exists`（运行 ID 或幂等键已存在），把排障引向错误方向。
    // 这里不传 actor（内部可信读）：只需判断「是否已删除」，
    // 原发起人换部门后不该因为可见范围变化而误报成「工作流已删除」。
    const workflow = await this.store.getWorkflow(tenantId, source.workflowId);
    if (!workflow || workflow.deletedAt) {
      throw new WorkflowRuntimeError('workflow_deleted', '该运行所属的工作流已被删除，无法恢复');
    }
    // 恢复用**原运行当时的那份定义**：调试模式取定义快照，正式模式取对应版本
    // （已发布版本不可变，取回来的就是当初跑的那份）。
    const definition = source.mode === 'debug'
      ? source.definitionSnapshot
      : (await this.store.getWorkflowVersion(tenantId, source.workflowId, source.workflowVersion))?.definition;
    if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
      throw new WorkflowRuntimeError('run_definition_missing', '原运行的定义不可读，无法恢复');
    }
    // 已成功节点由 Temporal 恢复检查点，不重复调用。结果不明的写没有可安全复用的结果，
    // 必须在创建新运行之前拒绝，不能先返回 202 再让 Worker 失败。
    //
    // 必须**沿运行链**查（父运行 + 循环迭代 + 子流程）：结果不明的写可能发生在
    // 循环体/子流程里 —— 父运行只记一条 loop_failed，恢复时那一段的已成功写会被重放。
    const uncertain = await findUncertainWriteInChain(this.store, tenantId, runId);
    if (uncertain) {
      throw new WorkflowRuntimeError(
        'side_effect_unknown',
        `源运行节点 ${uncertain.nodeId} 存在结果不明的写操作，请先核查外部系统状态并另建流程；不能按检查点恢复`,
      );
    }
    if (!source.input || typeof source.input !== 'object' || Array.isArray(source.input)) {
      throw new WorkflowRuntimeError('invalid_input', '原运行输入不是对象，不能按不同输入静默恢复');
    }
    // 资源白名单按**恢复时点**重新解析并重校验定义：角色、部门、密级可能已经变了。
    const resources = await this.resourceScope(identity, accessToken);
    assertUsableValidation(validateDefinition(definition as WorkflowDefinition, { resources }));
    // 幂等键：同一时刻的重复恢复收敛为同一条运行（连点、客户端重试、脚本循环）。
    // 序号只数**已终态**的前序恢复：
    // - 前一次恢复还在跑（queued / running / waiting_approval）→ 序号不变 → 幂等键相同 →
    //   重复请求收敛到同一条运行，不会开出第二条；
    // - 前一次恢复已终态 → 序号 +1 → 幂等键不同 → 允许再试一次。
    // 幂等不等于「永远只能试一次」，否则第一次恢复因外部原因失败后就再也试不了。
    const attempt = await this.countTerminalRecoveries(source);
    // 继承源运行的**剩余期限**：不继承的话，恢复出来的运行会拿到一整段新的 24 小时，
    // 源运行已经消耗掉的时间等于白给（超时运行尤其离谱）。
    //
    // 口径：
    //   · 源运行**还有剩余**（含「没记 expiresAt，但按创建时间推算还没到期」）
    //     ⇒ 继承它，恢复出来的运行只剩那么点时间；
    //   · 源运行**已经到期** ⇒ **不拒绝恢复**（超时正是恢复的典型场景：
    //     操作员显式要求重跑），但也不能把已经过去的期限传下去 ——
    //     那会让恢复出来的运行一出生就秒失败。此时不传 expiresAt，
    //     由运行期按「定义自己的时限」重开一段（超时用例里是 30 秒，不是 24 小时）。
    const sourceDeadline = source.expiresAt ?? recoveredDeadlineFallback(source, definition as WorkflowDefinition);
    const expiresAt = Date.parse(sourceDeadline) > Date.now() ? sourceDeadline : undefined;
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
      expiresAt,
      resources,
    });
    if (run.status === 'queued') this.drive(run);
    return { run, source };
  }

  private async countTerminalRecoveries(source: WorkflowRunRecord): Promise<number> {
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

  abstract initialize(): Promise<void>;

  abstract waitForIdle(tenantId: string, runId: string): Promise<void>;

  protected abstract drive(run: WorkflowRunRecord): void;

  async close(): Promise<void> {
    if (this.isRebuildable(this.concurrency)) await this.concurrency.close?.();
  }

  protected async rebuildConcurrency(): Promise<void> {
    if (this.isRebuildable(this.concurrency)) {
      await this.concurrency.rebuild(() => this.listActiveRuns());
    }
  }

  private isRebuildable(port: WorkflowConcurrencyPort): port is RebuildableWorkflowConcurrencyPort {
    return 'rebuild' in port && typeof port.rebuild === 'function';
  }

  private async listActiveRuns(): Promise<WorkflowRunRecord[]> {
    const tenants = await this.store.listTenants();
    const output: WorkflowRunRecord[] = [];
    for (const tenant of tenants) {
      for (const current of ACTIVE_STATUSES) {
        let cursor: string | undefined;
        do {
          const page = await this.store.listWorkflowRuns({
            tenantId: tenant.id,
            status: current,
            limit: 200,
            cursor,
          });
          // 传**全部**在途运行，由重建脚本按「运行记录里有没有租约令牌」决定是否计数：
          //   · 有令牌 = 真的持有租约 → 计数并按令牌重建标记（Redis 重启后标记丢了也能重建出可释放的租约）；
          //   · 无令牌 = 不占额度（复用父租约的子运行）或租约已释放 → 不计数。
          // 全量传入还有一个好处：脚本能知道这些运行「存在」，
          // 不会在「刚拿到租约、令牌还没落库」的窗口里把它的标记当成陈旧标记清掉。
          output.push(...page);
          const last = page.at(-1);
          cursor = last ? formatWorkflowCursor(last.createdAt, last.id) : undefined;
        } while (cursor);
      }
    }
    return output;
  }
}
