/**
 * **存量库接管的判定**（Batch 1 / B6 设计稿 §4.2）。
 *
 * ## 三步 adopt 流程
 *
 * 1. **只读 schema diff**：把库里的实际结构与目标 baseline 做比对，**只读不写**；
 * 2. **完全符合** → 才登记 `0001_baseline`（**不重跑 DDL**），继续后续迁移；
 * 3. **不符合** → ❌ **不自动修补**，生成一份**显式的差异报告**。
 *
 * 本模块负责第 1 步与第 3 步的**判定**；
 * 第 2 步（登记但不执行脚本）由迁移引擎负责（`plan.ts` / `migrate.ts`）。
 *
 * ## 为什么「不符合」必须**失败**而不是「跳过」
 *
 * 跳过 = 当成「已经迁移过了」= 把存量库的**缺失与漂移永久掩盖**
 * —— 这正是路线图点名禁止的做法（「不得把现有 DDL 改名为 V1 就上线」）。
 */
import { diffSchemas, formatDiffReport, isEmptyDiff } from './diff.js';
import type { SchemaDiff, SchemaSnapshot } from './types.js';

/** 接管判定的结果。 */
export interface AdoptionEvaluation {
  /** 是否可以接管（结构**完全**符合）。 */
  ok: boolean;
  /** 差异（`ok` 为 false 时有内容；`ok` 为 true 时是空差异）。 */
  diff: SchemaDiff;
  /** 人可读的报告（设计稿 §4.3 要求「JSON + 人可读表格」两样都有）。 */
  report: string;
}

/**
 * 判定一个存量库能否被接管。
 *
 * @param expected 期望结构（影子库跑完迁移后的结构）。
 * @param actual 实际结构（库里现在的结构，只读采集）。
 */
export function evaluateAdoption(expected: SchemaSnapshot, actual: SchemaSnapshot): AdoptionEvaluation {
  const diff = diffSchemas(expected, actual);
  return {
    ok: isEmptyDiff(diff),
    diff,
    report: formatDiffReport(diff),
  };
}
