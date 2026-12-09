/**
 * **V1 baseline** —— 把「今天的结构」固化下来。
 *
 * ## 这条迁移是什么
 *
 * 它**不是**一个新设计，只是**把现状照抄一份**：
 * 空库（fresh install）按顺序应用全部迁移，`0001_baseline` 建出完整结构。
 *
 * ## 为什么现状里那些「补列」不在里面
 *
 * 现有 `init()` 里有 14 处（SQLite）/ 13 处（PG）的
 * `ALTER TABLE ... ADD COLUMN` 补列 —— 那是给**老库**用的。
 * 对**空库**来说，补的列本来就在 `CREATE TABLE` 里
 * （本仓的 DDL 已经包含了 `llm_calls` / `missing_refs` 等列）。
 * 所以：
 *
 * - **V1 = 建表 + 索引**（空库需要的一切）；
 * - **补列 = 存量库的事** → 走 **adopt** 路径（只读 diff → 差异报告 → **不自动改**）。
 *
 * 把补列塞进 V1 是错的：老库上跑 `ALTER TABLE ADD COLUMN` 会因为列已存在而报错
 * （SQLite 直接抛 "duplicate column name"）。
 *
 * ## ⚠ 为什么**不能**直接把现有 DDL 改名为 V1 就上线
 *
 * 现有 DDL 全是 `IF NOT EXISTS`。改名后接进启动路径，存量库的**缺失与漂移
 * 会被永久掩盖** —— 这正是路线图点名禁止的做法。
 * 本仓的 V1 目前**没有接进任何启动路径**（只被测试与演练调用），
 * 存量库接管留给 C7。
 */
import type { MigrationDefinition } from '../types.js';
import { SQL as POSTGRES_SQL } from './postgres.js';
import { SQL as SQLITE_SQL } from './sqlite.js';

export const DEFINITION: MigrationDefinition = {
  id: '0001_baseline',
  description: '空库 baseline：把当前的元数据表 + 工作流表结构固化下来',
  scripts: {
    sqlite: SQLITE_SQL,
    postgres: POSTGRES_SQL,
  },
};
