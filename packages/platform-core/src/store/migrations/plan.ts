/**
 * **迁移计划：哪些要跑、哪些已经跑过、哪些必须显式失败**（Batch 1 / B6 设计稿 §3.3）。
 *
 * ## 这是整个迁移器里最要紧的一段
 *
 * 迁移器真正危险的时候不是「SQL 报错」—— 那会失败得很响。
 * 危险的是**本该失败却悄悄继续**：
 *
 * - 库里已经应用过 `0002`，但发布包里**没有** `0002` 的文件
 *   → 继续跑 = 版本历史有洞，结构与脚本不再对应；
 * - `0002` 的脚本**被改过**
 *   → 继续跑 = 库里结构与代码里的脚本不对应；
 * - 库里有**代码里没有**的版本（用旧版本代码启动）
 *   → 继续跑 = 旧代码读不了新结构；
 * - 中间**缺版本**（`0002` 缺失但 `0003` 已应用）
 *   → 只比最高版本号会漏掉这一种。
 *
 * 所以本文件是**纯函数**：只读「定义」与「已应用记录」，产出
 * 「要跑的迁移」或**抛错**。它不碰 IO ——
 * 这样同一套判据既能用于单测穷举，也能用于真实启动路径。
 */
import { computeMigrationChecksum } from './checksum.js';
import {
  MigrationError,
  migrationSequence,
  type AppliedMigrationRow,
  type MigrationDefinition,
} from './types.js';

/** 一次迁移的**计划**。 */
export interface MigrationPlan {
  /** 要应用的迁移（按序号升序）。 */
  pending: MigrationDefinition[];
  /**
   * **存量库接管**的迁移：结构**已经符合**，所以**只登记版本、不执行脚本**。
   *
   * 登记与执行脚本的区别很重要：接管的迁移**脚本不会被跑** ——
   * 那张表本来就在库里，再跑一遍 `CREATE TABLE IF NOT EXISTS` 虽无害，
   * 但 `ALTER TABLE` 之类就可能**改坏**已有的数据。
   */
  adopted: MigrationDefinition[];
  /** 已应用且校验通过的记录（本次不动）。 */
  applied: AppliedMigrationRow[];
}

/**
 * 算出迁移计划；**任何不该继续的情况都显式失败**。
 *
 * ## 检查顺序（顺序本身有意义）
 *
 * 1. **库里有的版本，代码里没有** —— 先查这个，因为它是最贴近根因的诊断：
 *    - 若缺的**是最高已应用版本** → `unknown_local_version`（库比代码新）；
 *    - 否则 → `missing_file`（发布包缺了中间的文件）。
 *    先查它，才不会在「发布包缺文件」时被后续的「序号不连续」盖掉。
 * 2. **已应用的序号不连续** → `missing_version`（版本历史有洞 / 乱序）。
 * 3. **定义的序号不连续** → `missing_version`（发布包本身不完整）。
 * 4. **checksum 不一致** → `checksum_mismatch`（已应用的脚本被改）。
 *
 * @param definitions 发布包里的全部迁移定义。
 * @param applied `schema_migrations` 里的已应用记录。
 * @returns 计划。
 * @throws {MigrationError} 任何不该继续的情况。
 */
export function planMigrations(
  definitions: readonly MigrationDefinition[],
  applied: readonly AppliedMigrationRow[],
  options: {
    /** 库里（除了 `schema_migrations` 之外）还有没有表。 */
    databaseHasContent?: boolean;
    /**
     * 可以接管的迁移 ID —— 它们的结构**已经符合**，只登记不执行脚本。
     *
     * 由引擎在**只读 diff** 通过之后给出；这里只负责**放进计划**。
     */
    adopt?: readonly string[];
  } = {},
): MigrationPlan {
  const adoptIds = new Set(options.adopt ?? []);
  const byId = new Map<string, MigrationDefinition>();
  for (const definition of definitions) {
    if (byId.has(definition.id)) {
      throw new MigrationError(
        'invalid_manifest',
        `迁移 ID 重复：${definition.id}。发布包里同一个 ID 出现了两次。`,
      );
    }
    byId.set(definition.id, definition);
  }

  // —— 0) 版本历史被抹掉：库里有表，schema_migrations 却是空的。
  //
  // 这种库**不能**当成空库重跑 baseline ——
  // 现有 DDL 全是 `IF NOT EXISTS`，重跑一遍会把存量库的
  // **缺失与漂移永久掩盖**（路线图点名禁止的做法）。
  if (applied.length === 0 && options.databaseHasContent && adoptIds.size === 0) {
    throw new MigrationError(
      'missing_version',
      '版本历史为空，但库里已经有表 —— schema_migrations 的记录被抹掉了（或走了「重新 baseline」这条危险的路）。' +
        '这种库不能按空库处理：重跑 baseline 会把存量库的缺失与漂移**永久掩盖**。' +
        '请恢复版本记录，或走存量库接管（adopt）流程。',
    );
  }

  // —— 1) 库里有的版本，代码里没有。
  const unknownApplied = applied.filter((row) => !byId.has(row.version));
  if (unknownApplied.length > 0) {
    const highestApplied = applied.reduce((max, row) => Math.max(max, migrationSequence(row.version) ?? 0), 0);
    const unknownIsHighest = unknownApplied.some(
      (row) => (migrationSequence(row.version) ?? 0) === highestApplied,
    );
    const names = unknownApplied.map((row) => row.version).join('、');
    if (unknownIsHighest) {
      throw new MigrationError(
        'unknown_local_version',
        `库里存在本地未知版本：${names}。本版本代码不认识这些迁移，` +
          '用旧版本代码启动会读到不兼容的结构。请改用与该库匹配的版本，或先升级本程序。',
      );
    }
    throw new MigrationError(
      'missing_file',
      `发布包缺少迁移文件：${names}（这些版本已经应用过）。` +
        '发布包不完整 —— 版本历史会出现空洞，库里的结构与代码里的脚本不再对应。',
    );
  }

  // —— 2) 已应用的序号必须连续（否则中间有版本被抹掉了）。
  assertContinuousSequence(
    applied.map((row) => row.version),
    'missing_version',
    (missing, before) =>
      `版本历史有洞：缺少迁移 ${missing}${before ? `（${before} 已经应用）` : ''}。` +
      'schema_migrations 里的记录必须连续 —— 缺行说明有版本被跳过或被抹掉。',
  );

  // —— 3) 发布包里的序号必须连续（否则发布包本身不完整）。
  assertContinuousSequence(
    definitions.map((definition) => definition.id),
    'missing_version',
    (missing, before) =>
      `发布包缺少迁移 ${missing}${before ? `（${before} 已在发布包里）` : ''}。` +
      '迁移 ID 必须是连续的序号 —— 缺一个就意味着这个版本永远不会被应用。',
  );

  // —— 4) checksum：已应用的脚本不能被改过。
  for (const row of applied) {
    const definition = byId.get(row.version)!;
    const checksum = computeMigrationChecksum(definition);
    if (checksum !== row.checksum) {
      throw new MigrationError(
        'checksum_mismatch',
        `迁移 ${row.version} 的脚本已被改动（checksum 不一致）：` +
          '库里记录的是 ' + row.checksum.slice(0, 12) + '…，当前发布包算出的是 ' +
          checksum.slice(0, 12) + '…。' +
          '已发布的迁移不可修改 —— 请新增一个迁移，而不是编辑旧的。',
      );
    }
  }

  const appliedIds = new Set(applied.map((row) => row.version));
  const bySequence = (a: MigrationDefinition, b: MigrationDefinition): number =>
    (migrationSequence(a.id) ?? 0) - (migrationSequence(b.id) ?? 0);
  // 接管的迁移**只登记不执行** → 不在 pending 里。
  const adopted = [...definitions]
    .filter((definition) => adoptIds.has(definition.id) && !appliedIds.has(definition.id))
    .sort(bySequence);
  const pending = [...definitions]
    .filter((definition) => !appliedIds.has(definition.id) && !adoptIds.has(definition.id))
    .sort(bySequence);

  return { pending, adopted, applied: [...applied] };
}

/**
 * 断言一组 ID 的序号**连续**。
 *
 * 连续的定义：排序后相邻两个的序号差恰好为 1，且第一个是 1（或集合为空）。
 *
 * @param ids ID 列表。
 * @param kind 失败类别。
 * @param describe 缺失序号与它的后继的说明文案。
 */
function assertContinuousSequence(
  ids: readonly string[],
  kind: 'missing_version',
  describe: (missing: string, before: string | undefined) => string,
): void {
  const entries: { id: string; sequence: number }[] = [];
  for (const id of ids) {
    const sequence = migrationSequence(id);
    if (sequence === null) {
      throw new MigrationError(
        'invalid_manifest',
        `迁移 ID ${id} 不符合 \`NNNN_名称\` 格式 —— 序号是唯一的顺序依据，不能靠文件名排序。`,
      );
    }
    entries.push({ id, sequence });
  }
  entries.sort((a, b) => a.sequence - b.sequence);

  // —— **首项必须是 1**。
  //
  // 只查「相邻差 1」是不够的：发布包若从 `0002` 开始（打包漏文件 / 合并事故），
  // 相邻差照样是 1 → **baseline 被静默跳过** →
  // 迁移器「成功」执行，而 baseline 的二十来张表**一张都不建**，
  // 版本记录里还写着 `0002` —— 看起来迁移成功过，实际结构是残的。
  //
  // 这条判据必须与本函数的注释一致（注释说「第一个是 1」，实现就得真的查）。
  if (entries.length > 0 && entries[0]!.sequence !== 1) {
    const missing: string[] = [];
    for (let seq = 1; seq < entries[0]!.sequence; seq++) {
      missing.push(String(seq).padStart(4, '0'));
    }
    throw new MigrationError(kind, describe(missing.join('、'), undefined));
  }

  for (let index = 1; index < entries.length; index++) {
    const previous = entries[index - 1];
    const current = entries[index];
    if (current.sequence !== previous.sequence + 1) {
      const missing: string[] = [];
      for (let seq = previous.sequence + 1; seq < current.sequence; seq++) {
        missing.push(String(seq).padStart(4, '0'));
      }
      throw new MigrationError(kind, describe(missing.join('、'), previous.id));
    }
  }
}
