/**
 * **迁移会创建哪些对象**（Batch 1 / B6 · 设计稿 §9.2 检测缺口的修补）。
 *
 * ## 要补的是哪个缺口
 *
 * > 发布包里**有两条以上**迁移时，删掉 `schema_migrations` 里**最高序号那一行**
 * > → 剩余行序号仍连续 → **查不出** → 只会把那条迁移**重跑一遍**。
 *
 * 这不是数据损坏（重跑会收敛到一致状态），是**漏报**。
 * 但重跑**不一定**无害：`ALTER TABLE` / backfill / `ALTER TYPE` 这类迁移
 * **不是幂等**的，重跑可能**重复改数据**或直接失败。
 *
 * ## 为什么用「对象名」而不是「结构 diff」
 *
 * 结构 diff（期望 vs 实际）**太贵**：要给期望结构建一个影子库
 * （PG 端一次约 8–10 秒），而且**比对全部结构**会把「多出来的无关对象」
 * 也算成不一致 → 误拒一个其实没问题的库。
 *
 * → 本模块只问一个**精确**的问题：
 *
 * > **「还没登记的迁移，它要建的对象是不是已经在库里了？」**
 *
 * - 在库里 → 它**应用过、记录被删了** → 显式失败，让人恢复记录；
 * - 不在 → 正常，走正常的应用流程。
 *
 * ## 为什么只从脚本里取**对象名**
 *
 * 只解析 `CREATE TABLE` / `CREATE INDEX` 的**名字**——
 * 这是本仓 DDL 的固定形态（由 `scripts/gen-migration-baseline.mjs` 生成），
 * 一个正则就够；**不**去比对结构、**不**去判断语义。
 *
 * **解析不出来时怎么办**：返回空数组 → 这个迁移**检不出**，
 * 与本模块上线前的行为一致（**不是**更差）。
 * 「只查创建了对象的迁移」这条限制已写进设计稿 §9.2。
 */
import type { MigrationDefinition } from '../types.js';

/** 取出脚本里 `CREATE TABLE` / `CREATE INDEX` 的对象名。 */
const CREATE_OBJECT = /\bCREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX)\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"([^"]+)"|`([^`]+)`|([A-Za-z_][A-Za-z0-9_]*))/gi;

/**
 * 一条迁移会创建的对象名。
 *
 * @param definition 迁移定义。
 * @param dialect 用哪一端的脚本（两端对象名目前一致，但按方言取更稳）。
 * @returns 对象名（去重，保持出现顺序）。
 */
export function migrationObjectNames(
  definition: MigrationDefinition,
  dialect: 'sqlite' | 'postgres',
): string[] {
  const script = dialect === 'sqlite' ? definition.scripts.sqlite : definition.scripts.postgres;
  const names: string[] = [];
  const seen = new Set<string>();
  CREATE_OBJECT.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CREATE_OBJECT.exec(script)) !== null) {
    const name = match[1] ?? match[2] ?? match[3];
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}
