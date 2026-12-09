/**
 * **迁移入口** —— 把「决策」与「执行」串起来。
 *
 * ## 显式失败的语义（B4 语义）
 *
 * 任何不该继续的情况都**抛错**，由调用方决定怎么退出。
 * 本仓的约定是：**启动期失败 → 进程非 0 退出**，不做静默降级
 * （设计稿 §3.3 的最后一句）。
 *
 * ⚠ **本模块目前没有接进任何启动路径** ——
 * 现有 `SqliteMetadataStore.init()` / `PgMetadataStore.init()` 行为**完全不变**。
 * 存量库接管（adopt）与接线属于 **C7**，且要先过 B6 的评审。
 */
import type { MigrationDriver } from './driver.js';
import { planMigrations, type MigrationPlan } from './plan.js';
import type { MigrationDefinition } from './types.js';

/** 一次迁移的结果。 */
export interface MigrationRunResult {
  /** 本次实际应用的迁移 ID（按序）。 */
  applied: string[];
  /** 本次之前就已应用、本次未动的迁移 ID。 */
  alreadyApplied: string[];
  /** 本次的计划（便于调用方记日志 / 出报告）。 */
  plan: MigrationPlan;
}

/**
 * 跑一次迁移。
 *
 * ## 执行顺序：**取锁 → 读状态 → 决定 → 应用**
 *
 * 「读状态」必须在**锁内** —— 否则两个副本会各自读到同一份过期状态、
 * 都去应用同一批迁移，第二个副本写版本记录时撞主键冲突，
 * **迁移失败、平台拒绝启动**（场景 9）。
 *
 * @param driver 两端各自的执行器。
 * @param definitions 发布包里的全部迁移（按序号升序更稳妥，但本函数会自己排序）。
 * @param options `appliedBy` —— 谁在应用（服务名 / 副本标识），会写进 `schema_migrations`。
 * @returns 结果。
 * @throws {import('./types.js').MigrationError} 任何不该继续的情况（缺版本 / checksum 不一致 / …）。
 */
export async function runMigrations(
  driver: MigrationDriver,
  definitions: readonly MigrationDefinition[],
  options: { appliedBy: string },
): Promise<MigrationRunResult> {
  return driver.withLock(async () => {
    // ⚠ 这三步必须整体待在互斥区里 —— 见上面「执行顺序」的说明。
    const applied = await driver.listApplied();
    const plan = planMigrations(definitions, applied, {
      databaseHasContent: await driver.hasSchemaContent(),
    });
    await driver.runBatch(plan, options);
    return {
      applied: plan.pending.map((definition) => definition.id),
      alreadyApplied: plan.applied.map((row) => row.version),
      plan,
    };
  });
}
