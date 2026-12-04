/**
 * HITL —— 人工确认（见 4.1：敏感操作（写库、发通知、调外部系统）注册为需人工确认的工具）。
 *
 * 流程：Agent 触发需确认工具 → 生成审批单（pending）→ 等待控制台审批
 *      → approved 执行 / rejected 跳过并回告模型。
 */
import { createLogger, uuid, type ApprovalRequest, type Identity, type MetadataStore } from '@eap/platform-core';

const log = createLogger('agent:hitl');

export type HitlDecision = 'approved' | 'rejected' | 'expired' | 'cancelled';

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
