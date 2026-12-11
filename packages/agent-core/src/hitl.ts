/**
 * HITL —— 人工确认（见 4.1：敏感操作（写库、发通知、调外部系统）注册为需人工确认的工具）。
 *
 * 流程：Agent 触发需确认工具 → 生成审批单（pending）→ 等待控制台审批
 *      → approved 执行 / rejected 跳过并回告模型。
 */
import {
  createLogger,
  identityDepartmentIds,
  identityIsRestricted,
  identityMissingAttributes,
  snapshotApprovalAuthorizationEpoch,
  uuid,
  type ApprovalRequest,
  type Identity,
  type MetadataStore,
} from '@eap/platform-core';

const log = createLogger('agent:hitl');

export type HitlDecision = 'approved' | 'rejected' | 'expired' | 'cancelled';

/**
 * 受限身份（属性未确认）是否为**写工具**的受限原因；不是则返回 `null`。
 *
 * ⚠ Batch 2 / C6：控制台写入口已经拒了受限身份
 * （`packages/gateway/src/routes/knowledge.ts` 的 `assertWriter`），
 * 这里补上 **Agent / 工作流**这条路径 ——
 * 否则受限身份仍能为写工具生成审批单，管理员一批准，
 * 写就以受限身份执行了，「只读公开资源」的契约就破了。
 *
 * 为什么不放在 `HitlManager.request()` 里统一拦：
 * `workflow.review`（工作流的人工复核节点）也走同一个入口，
 * 但它**不是写业务数据**，只是请人来看一眼 ——
 * 拦掉它会让受限身份的流程**卡死**，而不是安全收口。
 *
 * @returns 拒绝原因；`null` 表示放行。
 */
export function restrictedWriteReason(identity: Identity, tool: string): string | null {
  if (!identityIsRestricted(identity)) return null;
  const missing = identityMissingAttributes(identity);
  return (
    `身份属性未确认（缺失或无效：${missing.join('、')}），禁止发起写操作 ${tool}。` +
    '请联系管理员补齐或修正身份属性后重试。'
  );
}

export class HitlManager {
  constructor(private readonly store: MetadataStore) {}

  /** 生成审批单并返回 */
  async request(params: {
    identity: Identity;
    sessionId: string;
    traceId: string;
    tool: string;
    args: Record<string, unknown>;
    reason: string;
  }): Promise<ApprovalRequest> {
    const authorizationEpoch = await snapshotApprovalAuthorizationEpoch(
      this.store,
      params.identity.tenantId,
      params.identity.userId,
    );
    const approval: ApprovalRequest = {
      id: uuid(),
      tenantId: params.identity.tenantId,
      userId: params.identity.userId,
      sessionId: params.sessionId,
      traceId: params.traceId,
      tool: params.tool,
      args: params.args,
      reason: params.reason,
      status: 'pending',
      createdAt: new Date().toISOString(),
      // —— **记录申请人的身份范围**（Batch 2 / C2 第十九批 · 门控契约 §3 第 4 条）。
      //
      // 审批通过后平台要**代申请人**执行这次写入；平台**没有** `userId → 身份`
      // 的存储（身份来自令牌）→ 执行时（可能几天后、由**另一个**管理员点批准）
      // **无法**重建申请人的部门与密级。
      //
      // 而审批绑定要求 `approval.userId === identity.userId`
      // （`packages/gateway/src/mcp/registry.ts`）→ 执行身份**必须**是申请人本人
      // → 申请时的范围**必须**存下来。
      //
      // 存的是**真实**范围，**不**提权 —— 审批**只**解除「需要人工确认」那道门，
      // **不**抬高申请人的权限范围。
      identityScope: {
        role: params.identity.role,
        deptId: params.identity.deptId,
        deptIds: identityDepartmentIds(params.identity),
        sensitivity: params.identity.sensitivity,
      },
      authorizationEpoch,
    };
    await this.store.createApproval(approval);
    log.info('已生成人工确认请求', { id: approval.id, tool: params.tool, sessionId: params.sessionId });
    return approval;
  }

  /** 轮询等待审批结果 */
  async wait(id: string, timeoutMs: number, signal?: AbortSignal): Promise<HitlDecision> {
    const deadline = Date.now() + timeoutMs;
    const interval = 1000;
    let tenantId: string | undefined;
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        // 客户端断开：审批单必须收口，不能永远停在 pending。
        // 否则审批列表里会留下一条永远等不到结果的僵尸待办，
        // 而且没有任何接口能把它推进到终态。
        await this.cancelPending(id);
        throw new Error('请求已取消（客户端已断开）');
      }
      const approval = await this.store.getApproval(id);
      if (!approval) return 'expired';
      tenantId = approval.tenantId;
      if (approval.status === 'approved') return 'approved';
      if (approval.status === 'rejected') return 'rejected';
      if (approval.status === 'expired') return 'expired';
      if (approval.status === 'cancelled') return 'cancelled';
      await new Promise((r) => setTimeout(r, interval));
    }
    if (tenantId) {
      await this.store.transitionApproval(id, tenantId, 'pending', {
        status: 'expired',
        decidedAt: new Date().toISOString(),
      });
    }
    log.warn('人工确认超时', { id });
    return 'expired';
  }

  /**
   * 把仍然挂起的审批单收口为 `cancelled`。
   *
   * 尽力而为：收口失败不改变中断语义（请求本来就要中止），
   * 但必须留痕，否则审批单会一直挂在 pending 上。
   */
  private async cancelPending(id: string): Promise<void> {
    try {
      const approval = await this.store.getApproval(id);
      if (!approval || approval.status !== 'pending') return;
      const transitioned = await this.store.transitionApproval(id, approval.tenantId, 'pending', {
        status: 'cancelled',
        decidedAt: new Date().toISOString(),
      });
      if (transitioned) {
        log.info('请求中断，审批单已收口为 cancelled', { id, tool: approval.tool });
      }
    } catch (error) {
      log.warn('中断时收口审批单失败', { id, error: String(error) });
    }
  }
}
