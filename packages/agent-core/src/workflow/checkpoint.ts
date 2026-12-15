/**
 * 检查点恢复：**沿运行链**收集步骤。
 *
 * ## 为什么必须沿链走
 *
 * 一次运行的步骤不只在它自己身上：循环迭代与子流程都是**独立的子运行**
 * （`workflow_runs.parent_run_id` 指向父运行）。父运行里对应的 `loop` / `subflow`
 * 步骤只是「这一段」的汇总，它 failed 就意味着**子运行里可能已经有成功的写**。
 *
 * 只看源运行自身的步骤 ⇒ 恢复时子运行里的已成功写**不在检查点里** ⇒
 * 恢复运行会重新执行那个循环/子流程 ⇒ **外部系统被二次写入**。
 *
 * 所以两件事都必须沿 `parentRunId` 链递归：
 *   1. 「结果不明」（`sideEffectUnknown`）的判定 —— 漏判就等于没有这道门；
 *   2. 检查点的恢复集合 —— 漏掉就等于重放。
 */
import { formatWorkflowCursor, type MetadataStore, type WorkflowRunRecord, type WorkflowStepRunRecord } from '@eap/platform-core';

/** 单次运行链的最大深度（循环/子流程嵌套层级）。 */
const MAX_CHAIN_DEPTH = 8;
/** 单条链上收集步骤的上限（防爆内存；超出部分按「查不到」处理，不静默放过结果不明）。 */
const MAX_STEPS = 1000;
/** 单页大小（与存储层列表上限一致）。 */
const PAGE_SIZE = 200;
/** 单个运行最多翻几页（子运行 / 步骤）。超过 ⇒ 按「查不到」处理（fail-closed）。 */
const MAX_PAGES = 10;

export interface RunChainSteps {
  /** 链上所有运行的步骤（源运行在前）。 */
  steps: WorkflowStepRunRecord[];
  /** 链是否因为超出上限而被截断（截断 ⇒ 不能宣称「检查点完整」）。 */
  truncated: boolean;
}

/**
 * 列出某个运行的全部步骤（翻页取全）。
 *
 * 只取第一页（200 条）会把后面的步骤**静默丢掉**：链上第 201 条之后的
 * `sideEffectUnknown` 步骤看不见 ⇒ 「结果不明的写」这道闸门形同虚设
 * ⇒ 恢复时把那次写重放一遍（重复扣款 / 重复下单）。
 * 翻到上限仍没取完 ⇒ 置 truncated ⇒ 上层按「查不到」处理（拒绝恢复）。
 */
async function listAllStepRuns(
  store: MetadataStore,
  tenantId: string,
  runId: string,
): Promise<{ rows: WorkflowStepRunRecord[]; truncated: boolean }> {
  const rows: WorkflowStepRunRecord[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const batch = await store.listWorkflowStepRuns(tenantId, runId, { limit: PAGE_SIZE, cursor });
    rows.push(...batch);
    const last = batch.at(-1);
    if (batch.length < PAGE_SIZE || !last) return { rows, truncated: false };
    cursor = formatWorkflowCursor(last.createdAt, last.nodeId);
  }
  return { rows, truncated: true };
}

/**
 * 列出某个父运行的全部子运行（翻页取全）。
 *
 * 同 `listAllStepRuns`：只取第一页会让第 201 个之后的子运行「查不到」，
 * 而子运行里可能已经有成功的写 —— 漏判就等于重放。
 */
async function listAllChildRuns(
  store: MetadataStore,
  tenantId: string,
  parentRunId: string,
): Promise<{ rows: WorkflowRunRecord[]; truncated: boolean }> {
  const rows: WorkflowRunRecord[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const batch = await store.listWorkflowRuns({ tenantId, parentRunId, limit: PAGE_SIZE, cursor });
    rows.push(...batch);
    const last = batch.at(-1);
    if (batch.length < PAGE_SIZE || !last) return { rows, truncated: false };
    cursor = formatWorkflowCursor(last.createdAt, last.id);
  }
  return { rows, truncated: true };
}

/**
 * 收集一条运行链上的全部步骤。
 *
 * @param store 元数据存储
 * @param tenantId 租户
 * @param rootRunId 链的根运行（源运行）
 */
export async function collectRunChainSteps(
  store: MetadataStore,
  tenantId: string,
  rootRunId: string,
): Promise<RunChainSteps> {
  const steps: WorkflowStepRunRecord[] = [];
  const visited = new Set<string>();
  let truncated = false;
  const queue: { runId: string; depth: number }[] = [{ runId: rootRunId, depth: 0 }];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current.runId)) continue;
    visited.add(current.runId);
    if (current.depth > MAX_CHAIN_DEPTH) {
      truncated = true;
      continue;
    }
    const own = await listAllStepRuns(store, tenantId, current.runId);
    if (own.truncated) truncated = true;
    for (const step of own.rows) {
      if (steps.length >= MAX_STEPS) {
        truncated = true;
        break;
      }
      steps.push(step);
    }
    if (steps.length >= MAX_STEPS) {
      truncated = true;
      break;
    }
    const children = await listAllChildRuns(store, tenantId, current.runId);
    if (children.truncated) truncated = true;
    for (const child of children.rows) {
      queue.push({ runId: child.id, depth: current.depth + 1 });
    }
  }
  return { steps, truncated };
}

/**
 * 链上是否存在「结果不明」的写。
 *
 * 查不到全链（被截断）时**按「存在」处理** —— 宁可拦住一次恢复，
 * 也不能让一次结果不明的写被重放。
 */
export async function findUncertainWriteInChain(
  store: MetadataStore,
  tenantId: string,
  rootRunId: string,
): Promise<{ nodeId: string; truncated: boolean } | undefined> {
  const chain = await collectRunChainSteps(store, tenantId, rootRunId);
  const unknown = chain.steps.find((step) => step.sideEffectUnknown);
  if (unknown) return { nodeId: unknown.nodeId, truncated: chain.truncated };
  if (chain.truncated) return { nodeId: '(运行链超出查询上限)', truncated: true };
  return undefined;
}
