/**
 * **版本化迁移的类型与失败类别**（Batch 1 / B6 设计稿 §3）。
 *
 * ## 为什么要有这一层
 *
 * 迁移是**历史**。历史一旦发布就不能改 ——
 * 改了脚本就等于改了历史，库里结构与代码里的脚本不再对应。
 * 所以这里的类型把「发布后不可变」这件事**写进类型系统**：
 * 迁移的 ID 与脚本内容参与 checksum，校验不过就**显式失败**。
 *
 * ## 失败类别（设计稿 §3.3 的四种情形 + 执行失败）
 *
 * 四种情形**都必须显式失败**，不能静默跳过：
 *
 * | 类别 | 情形 |
 * |---|---|
 * | `missing_file` | 已应用的迁移在发布包里**缺失**（中间的文件被人删了） |
 * | `checksum_mismatch` | 已应用的迁移**脚本被改**（checksum 变了） |
 * | `unknown_local_version` | 库里有**代码里没有**的版本（库比代码新） |
 * | `missing_version` | 中间**缺版本**（乱序：0002 缺失但 0003 已应用） |
 * | `invalid_manifest` | 发布包本身有问题（ID 重复 / 格式不对）—— 设计稿的四种之外补的，理由见下 |
 * | `adopt_rejected` | 存量库的结构**与基线不一致** → **不自动修补**，只出差异报告 |
 * | `execution_failed` | 脚本执行失败（SQL 报错等） |
 *
 * 「跳过缺失的版本继续跑」是最危险的一种静默 —— 绝不。
 *
 * ## 为什么多了 `invalid_manifest`
 *
 * 设计稿 §3.3 列了四种情形，但「迁移 ID 重复」与「ID 格式不合法」不在其中。
 * 这两种如果不显式失败，就会**被静默跳过**（比如按 Map 去重时后者覆盖前者）——
 * 而静默跳过正是这一节要消灭的东西。所以补一个类别，
 * 让发布包本身的问题也**响亮地失败**。
 */

/** 迁移 ID —— 形如 `0001_baseline`。**一经发布不可变。 */
export type MigrationId = string;

/** 一条迁移的定义（两端脚本 + 元信息）。 */
export interface MigrationDefinition {
  /** 迁移 ID（全局共享，两端用同一套序列）。 */
  id: MigrationId;
  /** 面向人的说明（进 `schema_migrations` 之外的文档与日志）。 */
  description: string;
  /** 两端的 SQL 脚本。**两端内容不同是正常的**（方言差异真实存在）。 */
  scripts: {
    sqlite: string;
    postgres: string;
  };
  /**
   * **不能进事务**的语句（`CREATE INDEX CONCURRENTLY` / `ALTER TYPE` 等）。
   *
   * 这些在事务里会报错，必须**单独执行、单独记录**（设计稿 §5）。
   * 按方言给，因为「哪种 DDL 不能进事务」本身就是方言差异。
   */
  nonTransactional?: {
    sqlite?: string[];
    postgres?: string[];
  };
  /**
   * **数据安全声明** —— 只在迁移**会改数据**（脚本里有 DML）时必填。
   *
   * ## 为什么要有它
   *
   * 「尾部版本记录被删」那道检测看的是**结构**（建了哪些表 / 索引 / 列）。
   * 一条**只改数据**的迁移（backfill：`UPDATE t SET ...`）在结构上**不可见** →
   * 记录被删时**检测不到** → 它会被**重跑** → **重复改数据** → 静默损坏。
   *
   * 这类危害**结构上查不出来**，只能靠**声明 + 纪律**：
   * 工具能保证的是「**不许一条改数据的迁移悄悄发布**」——
   * 脚本里有 DML 却不声明 → **发布包本身有问题** → `invalid_manifest`，显式失败。
   *
   * ## 两个取值
   *
   * - `'idempotent'`：**重跑是安全的**（例如 `UPDATE ... SET status = 'x' WHERE status IS NULL`）。
   *   这种迁移即使记录被删、被重跑，也不会重复改数据。
   * - `'not-idempotent'`：**重跑可能重复改数据**（例如 `UPDATE ... SET hits = hits + 1`）。
   *   这种迁移会被**计划**单独列出来（`requiresManualCare`），
   *   操作者必须知道「这次发布含不可重复执行的数据变更」。
   *
   * ## 工具**不做**什么
   *
   * 它**不能**替你判断一条 backfill 到底幂不幂等 —— 那是**写迁移的人**的责任。
   * 工具只保证：**不许它悄悄进发布包**。
   */
  dataSafety?: 'idempotent' | 'not-idempotent';
}

/** `schema_migrations` 里的一行。 */
export interface AppliedMigrationRow {
  /** 迁移 ID。 */
  version: string;
  /** 脚本内容的 sha256（**覆盖两端**）。 */
  checksum: string;
  /** 应用时刻（ISO 字符串）。 */
  appliedAt: string;
  /** 应用者（服务名 / 副本标识）。 */
  appliedBy: string;
  /** 应用耗时（毫秒）。 */
  durationMs: number;
}

/** 迁移失败的**类别**。 */
export type MigrationFailureKind =
  | 'missing_file'
  | 'checksum_mismatch'
  | 'unknown_local_version'
  | 'missing_version'
  | 'invalid_manifest'
  | 'adopt_rejected'
  | 'execution_failed'
  /**
   * **取锁超时** —— 另一个副本正在迁移，或写锁被别人占着。
   *
   * 单列一类而不是塞进 `execution_failed`：
   * 调用方能据此**重试**（这是暂时性的），而不必去查「哪条 SQL 跑挂了」。
   */
  | 'lock_timeout';

/**
 * 迁移失败 —— **显式失败**（进程非 0 退出 + 明确信息）。
 *
 * 只带**类别**与面向人的说明，**不带任何 SQL 内容或密钥**。
 */
export class MigrationError extends Error {
  readonly kind: MigrationFailureKind;
  /** 面向人的说明（不含密钥）。 */
  readonly detail: string;

  constructor(kind: MigrationFailureKind, detail: string, options?: { cause?: unknown }) {
    super(`迁移失败（${kind}）：${detail}`, options);
    this.name = 'MigrationError';
    this.kind = kind;
    this.detail = detail;
  }
}

/**
 * 迁移 ID 的**序号前缀**。
 *
 * 设计稿 §3.2 规定 ID 形如 `0001_baseline` —— 序号前缀是**唯一**的顺序依据，
 * 不能靠文件名排序（`0010` 会排在 `0009` 前面吗？会，但靠字符串排序是脆的）。
 *
 * @returns 序号（`0001_baseline` → 1）；格式不对返回 `null`。
 */
export function migrationSequence(id: string): number | null {
  const matched = /^(\d+)_/.exec(id);
  if (!matched) return null;
  const value = Number.parseInt(matched[1], 10);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}
