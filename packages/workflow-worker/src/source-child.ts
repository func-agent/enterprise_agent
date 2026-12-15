import {
  formatWorkflowCursor,
  type MetadataStore,
  type WorkflowRunRecord,
} from '@eap/platform-core';
import { WorkflowRuntimeError } from '@eap/workflow-core';

/** 子运行列表的单页大小（与存储层列表上限一致）。 */
export const CHILD_PAGE_SIZE = 200;
/** 找源子运行最多翻几页（200 × 10 = 2000 个子运行）。 */
export const MAX_CHILD_PAGES = 10;

/**
 * 在**源父运行**的子运行里，按幂等键找出对应的那一条。
 *
 * 恢复出来的父运行会新建迭代/子流程（幂等键带新的 parent.id ⇒ 是新运行），
 * 必须让它接着**源那一条**跑：把 `recoveredFrom` 指过去，Worker 才会把
 * 源迭代里已成功的步骤恢复成检查点 ⇒ 那些写不会被重放。
 *
 * **必须翻页取全**：子运行列表一页只有 200 条（存储层上限），而一个父运行
 * 可以有几百个子运行（每个循环节点最多 100 轮）。只取第一页时，
 * 「最老的」那一批迭代正好被截掉 —— 源迭代找不到 ⇒ `recoveredFrom` 为空
 * ⇒ 这一轮从头跑 ⇒ 源迭代里已成功的写**整套重放**。
 *
 * 翻到上限还没找到 ⇒ 不能当成「没有源」（那正是重放的入口）：
 * 按「查不到」处理，直接拒绝继续。
 */
export async function findSourceChildRun(
  store: MetadataStore,
  tenantId: string,
  sourceParentId: string | undefined,
  idempotencyKey: string,
  maxPages: number = MAX_CHILD_PAGES,
): Promise<string | undefined> {
  if (!sourceParentId) return undefined;
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const children = await store.listWorkflowRuns({
      tenantId,
      parentRunId: sourceParentId,
      limit: CHILD_PAGE_SIZE,
      cursor,
    });
    const hit = children.find((child) => child.idempotencyKey === idempotencyKey);
    if (hit) return hit.id;
    const last = children.at(-1);
    if (children.length < CHILD_PAGE_SIZE || !last) return undefined;
    cursor = formatWorkflowCursor(last.createdAt, last.id);
  }
  throw new WorkflowRuntimeError(
    'side_effect_unknown',
    `源父运行的子运行超过 ${maxPages * CHILD_PAGE_SIZE} 条，无法定位幂等键 ${idempotencyKey} 对应的源迭代；`
    + '为避免把源迭代里已成功的写重放一遍，拒绝继续',
  );
}

/** 仅供类型检查用的占位（避免打包器摇掉类型导入）。 */
export type SourceChildRun = WorkflowRunRecord;
