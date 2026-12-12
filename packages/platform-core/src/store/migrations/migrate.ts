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
import { evaluateAdoption, migrationAddedColumns, migrationObjectNames } from './schema/index.js';
import {
  MigrationError,
  migrationSequence,
  type MigrationDefinition,
  type MigrationId,
} from './types.js';

/** 一次迁移的结果。 */
export interface MigrationRunResult {
  /** 本次推进到的迁移 ID（按序）—— 含**接管**的那些。 */
  applied: string[];
  /** 本次之前就已应用、本次未动的迁移 ID。 */
  alreadyApplied: string[];
  /**
   * 本次**接管**的迁移 ID（结构已符合，**只登记不执行脚本**）。
   *
   * 单列出来，是因为它们与「正常执行」的迁移**语义不同**：
   * 它们的 DDL **没有**被跑过。
   */
  adopted: string[];
  /** 本次的计划（便于调用方记日志 / 出报告）。 */
  plan: MigrationPlan;
}

/**
 * 判定一个存量库能否被接管。
 *
 * ## 只做**只读**的事
 *
 * 1. 在**影子**上跑一遍基线迁移 → 期望结构；
 * 2. 读出目标库的结构 → 实际结构；
 * 3. 比对 —— 按发布顺序找出**完全符合的最长迁移前缀**；
 *    不符合任何前缀就**抛错**并带上差异报告，**绝不自动修补**。
 *    老库可以只接管基线再执行后续迁移，已经含后续结构的库则一并接管，避免把新增表误判成漂移。
 *
 * @param driver 两端各自的执行器。
 * @param definitions 发布包里的全部迁移。
 * @returns 与存量结构完全一致的最长迁移前缀。
 * @throws {MigrationError} 结构与基线不一致 → `adopt_rejected`。
 */
async function resolveAdoption(
  driver: MigrationDriver,
  definitions: readonly MigrationDefinition[],
): Promise<MigrationId[]> {
  const ordered = [...definitions].sort((a, b) => (migrationSequence(a.id) ?? 0) - (migrationSequence(b.id) ?? 0));
  const baseline = ordered.find((definition) => migrationSequence(definition.id) === 1);
  if (!baseline) {
    throw new MigrationError(
      'invalid_manifest',
      '发布包里没有序号为 1 的基线迁移 —— 无法判定存量库能不能接管。',
    );
  }
  const actual = await driver.introspectSchema();
  const baselineEvaluation = evaluateAdoption(await driver.buildExpectedSchema([baseline]), actual);
  let matched: MigrationId[] | undefined;
  for (let length = 1; length <= ordered.length; length += 1) {
    const prefix = ordered.slice(0, length);
    const evaluation = evaluateAdoption(await driver.buildExpectedSchema(prefix), actual);
    if (evaluation.ok) matched = prefix.map((definition) => definition.id);
  }
  if (matched) return matched;
  throw new MigrationError(
    'adopt_rejected',
    `存量库的结构与基线不一致，**不能自动接管**：\n${baselineEvaluation.report}`,
  );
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
    // ⚠ 这几步必须整体待在互斥区里 —— 见上面「执行顺序」的说明。

    // ⚠ `migrationTableExists()` 必须在 `listApplied()` **之前**问 ——
    //    `listApplied()` 会**建表**，问晚了就永远是「存在」，
    //    「存量库」与「记录被抹掉」就再也分不开。
    const migrationTableExists = await driver.migrationTableExists();
    const applied = await driver.listApplied();
    const hasContent = await driver.hasSchemaContent();

    // —— 存量库接管：**只读** diff，符合才登记，不符合就出报告并失败。
    // 「记录被抹掉」（表在、记录空）**不走**这条路 —— 那是异常，不是存量库。
    const adopt: MigrationId[] =
      applied.length === 0 && hasContent && !migrationTableExists
        ? await resolveAdoption(driver, definitions)
        : [];

    const plan = planMigrations(definitions, applied, {
      databaseHasContent: hasContent,
      adopt,
    });

    // —— 「还没登记的迁移，它要建的对象是不是已经在库里了？」（设计稿 §9.2 的检测缺口）
    //
    // 只在**已经有版本历史、且还有待应用的迁移**时才问：
    // 那是「尾部那条记录被删掉」唯一可能发生的形态。
    // 代价只是一次只读结构采集（SQLite ~5ms · PG ~60ms），
    // 比「建影子库做完整结构 diff」（PG ~8–10 秒）便宜得多，
    // 也不会把「多出来的无关对象」误判成不一致。
    const knownPrefix = applied.length > 0 || plan.adopted.length > 0;
    if (knownPrefix && plan.pending.length > 0) {
      const actual = await driver.introspectSchema();
      const existing = new Set([
        ...Object.keys(actual.tables),
        ...Object.keys(actual.indexes),
      ]);
      for (const definition of plan.pending) {
        for (const name of migrationObjectNames(definition, driver.dialect)) {
          if (existing.has(name)) {
            throw new MigrationError(
              'missing_version',
              `迁移 ${definition.id} **还没登记**，但它创建的对象 ${name} 已经在库里了 —— ` +
                '说明它**应用过、记录被删了**。' +
                '请恢复版本记录，**不要**直接重跑：这类迁移不一定幂等，重跑可能重复改数据。',
            );
          }
        }
        // —— **只加列**的迁移不建任何表/索引 → 上面那道检查看不见它。
        //    记录被删时它会被重跑：加列会报错（吵但安全），
        //    同一迁移里的 backfill 会**重复改数据**（静默损坏）→ 也要挡。
        for (const { table, column } of migrationAddedColumns(definition, driver.dialect)) {
          if (actual.tables[table]?.columns[column]) {
            throw new MigrationError(
              'missing_version',
              `迁移 ${definition.id} **还没登记**，但它要加的列 ${table}.${column} 已经在库里了 —— ` +
                '说明它**应用过、记录被删了**。' +
                '请恢复版本记录，**不要**直接重跑：这类迁移不一定幂等，重跑可能重复改数据。',
            );
          }
        }
      }
    }

    await driver.runBatch(plan, options);
    return {
      applied: [
        ...plan.adopted.map((definition) => definition.id),
        ...plan.pending.map((definition) => definition.id),
      ],
      alreadyApplied: plan.applied.map((row) => row.version),
      adopted: plan.adopted.map((definition) => definition.id),
      plan,
    };
  });
}
