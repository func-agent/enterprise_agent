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

/**
 * 取出脚本里 `CREATE TABLE` / `CREATE INDEX` 的对象名。
 *
 * ⚠ **`CONCURRENTLY` 必须显式排除**（PG 的 `CREATE INDEX CONCURRENTLY`）：
 * 它是**修饰词**，不是名字 —— 漏掉它的话，索引名会被解析成 `CONCURRENTLY`
 * （实测过），于是这道检查去比对一个**根本不存在的名字** → 守卫等于没修。
 */
const CREATE_OBJECT_SOURCE =
  '\\bCREATE\\s+(?:UNIQUE\\s+)?(?:TABLE|INDEX)\\s+' +
  '(?:CONCURRENTLY\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?' +
  '(?:"([^"]+)"|`([^`]+)`|([A-Za-z_][A-Za-z0-9_]*))';

/**
 * `ALTER TABLE ... ADD COLUMN` 的**表与列**。
 *
 * 用**字符串源码**而不是共享一个带 `g` 标志的正则对象 ——
 * `g` 正则带 `lastIndex`，共享就是共享可变状态，
 * 两次调用之间若有一次抛错，下次就会**从上次的位置继续**（静默漏匹配）。
 */
const ALTER_ADD_COLUMN_SOURCE =
  '\\bALTER\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:"([^"]+)"|`([^`]+)`|([A-Za-z_][A-Za-z0-9_]*))' +
  '\\s+ADD\\s+COLUMN\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:"([^"]+)"|`([^`]+)`|([A-Za-z_][A-Za-z0-9_]*))';

/** 一条迁移会**加**的列。 */
export interface AddedColumn {
  /** 表名。 */
  table: string;
  /** 列名。 */
  column: string;
}

/**
 * 一条迁移在某一方言下的**全部脚本**。
 *
 * ## 为什么要把 `nonTransactional` 也算进去
 *
 * `CREATE INDEX CONCURRENTLY` 这类语句**不能进事务**，所以它们被放在
 * `definition.nonTransactional.<dialect>` 里，**不在** `scripts` 里。
 *
 * 只看 `scripts` 的话：一条「全部 DDL 都在 `nonTransactional` 里」的迁移
 * （`CREATE INDEX CONCURRENTLY` 正是 `nonTransactional` 存在的**标准理由**）
 * 会被解析成「这条迁移不创建任何对象」→
 * 尾部版本记录被删时**检测不到** → 它被**静默重跑** →
 * 同批的 backfill 会**重复改数据**（静默损坏）。
 *
 * → 两类脚本都要看。
 */
function definitionScripts(
  definition: MigrationDefinition,
  dialect: 'sqlite' | 'postgres',
): string[] {
  const scripts = [dialect === 'sqlite' ? definition.scripts.sqlite : definition.scripts.postgres];
  const extra = definition.nonTransactional?.[dialect];
  if (extra && extra.length > 0) scripts.push(...extra);
  return scripts;
}

/**
 * 一条迁移会加哪些列（`ALTER TABLE ... ADD COLUMN`）。
 *
 * ## 为什么还要看**列**
 *
 * 「待应用迁移的对象已在库里 → `missing_version`」那道检查只看
 * `CREATE TABLE` / `CREATE INDEX` 建出来的**表与索引**。
 * 但**只加列**的迁移（`ALTER TABLE ... ADD COLUMN`）**不建任何对象** →
 * 那道检查**看不见它** → 记录被删时它会被**重跑**：
 *
 * - 加列本身：重跑会**报错**（列已存在）→ 平台拒绝启动（吵，但安全）；
 * - 同一迁移里的 backfill（`UPDATE`）：重跑会**重复改数据** → **静默损坏**。
 *
 * → 列也要进这道检查。
 *
 * ## 边界（如实记录）
 *
 * - 只认 `ALTER TABLE ... ADD COLUMN` 这一种形态 ——
 *   `ADD CONSTRAINT` / `DROP COLUMN` / `ALTER COLUMN TYPE` / `RENAME` 都**提取不到**；
 * - `RENAME` 类迁移重跑会**报错**（源对象已不在），属于「吵但安全」，
 *   不会静默损坏 —— 所以不提取它，代价可接受；
 * - 提取不到就**当没有证据** → 与本模块上线前的行为一致（不是更差）。
 *
 * @param definition 迁移定义。
 * @param dialect 用哪一端的脚本。
 * @returns 表名与列名（按出现顺序，可重复 —— 同一条迁移给同一张表加两次列是合法的）。
 */
export function migrationAddedColumns(
  definition: MigrationDefinition,
  dialect: 'sqlite' | 'postgres',
): AddedColumn[] {
  const pattern = new RegExp(ALTER_ADD_COLUMN_SOURCE, 'gi');
  const columns: AddedColumn[] = [];
  for (const script of definitionScripts(definition, dialect)) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(script)) !== null) {
      const table = match[1] ?? match[2] ?? match[3];
      const column = match[4] ?? match[5] ?? match[6];
      if (!table || !column) continue;
      columns.push({ table, column });
    }
  }
  return columns;
}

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
  const pattern = new RegExp(CREATE_OBJECT_SOURCE, 'gi');
  const names: string[] = [];
  const seen = new Set<string>();
  for (const script of definitionScripts(definition, dialect)) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(script)) !== null) {
      const name = match[1] ?? match[2] ?? match[3];
      if (!name || seen.has(name)) continue;
      seen.add(name);
      names.push(name);
    }
  }
  return names;
}
