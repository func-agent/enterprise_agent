/**
 * 审批等待的**轮询间隔**。
 *
 * ## 要同时满足两件事
 *
 * 1. **审批决定后的恢复延迟可接受** —— 决定到达时网关会发 `resumeWorkflow` 信号，
 *    轮询只是「信号没送达」时的兜底，间隔大一点**不影响正常路径**的延迟；
 * 2. **Temporal 事件历史不被打爆** —— 每轮至少产生 1 个 Timer（起 + 落）
 *    加每个挂起审批 1 次 Activity（排 + 起 + 完），单个工作流的历史只有 5 万事件上限。
 *
 * ## 为什么不能固定间隔
 *
 * 固定 30 秒 + 平台允许的 30 天审批时限 = 8.6 千轮 ≈ 4.3 万事件，
 * 再加几个并行挂起的审批就直接打爆 5 万上限 ⇒ 服务端终止工作流
 * （**不会执行工作流的 catch**）⇒ 运行永远停在 waiting_approval，
 * 没人收口，租约占到 30 天 TTL。
 *
 * 所以间隔按「剩余时间 ÷ 剩余可用轮次」摊开：
 * 轮次由**事件预算**决定 ⇒ 总轮数恒定 ⇒ 事件数有界。
 */

/** 前几轮用短间隔（新发起的审批通常几秒内就有结论）。 */
export const APPROVAL_POLL_INTERVALS_MS = [2_000, 2_000, 5_000, 5_000, 10_000, 10_000] as const;
/** 摊开后的单轮间隔下限。 */
export const APPROVAL_POLL_INTERVAL_MAX_MS = 30_000;
/** 审批等待的事件预算（5 万上限留足余量）。 */
export const APPROVAL_POLL_EVENT_BUDGET = 30_000;
/** 每轮固定的事件开销（Timer 起 + 落）。 */
export const APPROVAL_POLL_EVENTS_BASE = 2;
/** 每轮每个挂起审批的事件开销（Activity 排 + 起 + 完 + 工作流任务）。 */
export const APPROVAL_POLL_EVENTS_PER_APPROVAL = 5;

/**
 * 第 n 次轮询的间隔（毫秒）。
 *
 * @param index 已经轮询的次数（0 起）
 * @param remainingMs 距离最早那条挂起审批截止还剩多久
 * @param parkedCount 当前挂起的审批数（越多，每轮的事件开销越大）
 */
export function approvalPollIntervalMs(index: number, remainingMs: number, parkedCount: number): number {
  const fast = APPROVAL_POLL_INTERVALS_MS[index];
  if (fast !== undefined) return fast;
  const perRound = APPROVAL_POLL_EVENTS_BASE + APPROVAL_POLL_EVENTS_PER_APPROVAL * Math.max(1, parkedCount);
  const roundsBudget = Math.max(1, Math.floor(APPROVAL_POLL_EVENT_BUDGET / perRound));
  const roundsLeft = Math.max(1, roundsBudget - index);
  const spread = Math.ceil(Math.max(0, remainingMs) / roundsLeft);
  return Math.max(APPROVAL_POLL_INTERVAL_MAX_MS, spread);
}
