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
import { splitSqlStatements } from './driver.js';
import { stripSqlNoise } from './sql-lex.js';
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
  /**
   * **需要人工留意**的迁移 ID —— 本次**待应用**、且声明为 `dataSafety: 'not-idempotent'` 的那些。
   *
   * 它们的危害（记录被删时被重跑 → **重复改数据**）在结构上**查不出来**，
   * 工具能做的只有**把它列出来**，让发布的人知道「这次发布含不可重复执行的数据变更」。
   *
   * ⚠ **只含本次待应用的**：已经应用过的本次不会重跑 → 不报；
   *   接管的只登记不执行脚本 → 没改数据 → 也不报。
   */
  requiresManualCare: string[];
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

  // —— **改数据的迁移必须显式声明数据安全**（**只管本次真的会跑的那些**）。
  //
  // 「尾部版本记录被删」那道检测看的是**结构**；
  // 只改数据的迁移（backfill）在结构上**不可见** → 记录被删时**检测不到**
  // → 被重跑 → **重复改数据** → 静默损坏。
  //
  // 工具**不能**替你判断一条 backfill 幂不幂等（那是写迁移的人的责任），
  // 但它能保证：**不许一条改数据的迁移悄悄进发布包**。
  //
  // ⚠ **只查 pending**：
  //   已经应用过的（`applied`）本次**不会重跑** → 不该被拦；
  //   接管的（`adopted`）**只登记不执行脚本** → 压根没改数据 → 也不该被拦。
  //   把这道守卫套在**全部**迁移上，会让「老版本代码（在守卫存在之前）应用过的
  //   backfill」在新代码上**直接拒绝启动** —— 而它**永远不会再跑一次**。
  for (const definition of pending) {
    if (definition.dataSafety === undefined && definitionChangesData(definition)) {
      throw new MigrationError(
        'invalid_manifest',
        `迁移 ${definition.id} 的脚本里有改数据的语句（INSERT / UPDATE / DELETE），` +
          '但**没有声明** `dataSafety`。' +
          '这类迁移在结构上查不出「是否已被应用过」——版本记录一旦丢失，' +
          '它会被重跑并**重复改数据**。' +
          '请显式声明 `dataSafety: \'idempotent\'`（重跑安全）或 ' +
          '`dataSafety: \'not-idempotent\'`（重跑可能重复改数据）。',
      );
    }
  }

  // —— 「需要人工留意」= **这次发布**要应用的、且声明为不可重复执行的改数据迁移。
  //
  // ⚠ **只算 pending**：已经应用过的（`applied`）本次**不会重跑** → 不该报；
  //   接管的（`adopted`）**只登记不执行脚本** → 压根没改数据 → 也不该报。
  //   把「包里所有 not-idempotent」都列出来会在第二次发布时**误报**，
  //   误报多了这个信号就没人看了。
  const requiresManualCare = pending
    .filter((definition) => definition.dataSafety === 'not-idempotent')
    .map((definition) => definition.id);

  return { pending, adopted, applied: [...applied], requiresManualCare };
}

/**
 * 这条迁移的脚本里**有没有改数据的操作**。
 *
 * ## ⚠ **刻意不依赖切分器的语句边界**（2026-12-09 第十四批 · 第四轮独立复核）
 *
 * 第四轮复核查出一条**静默失效**：切分器把 PG 词法里**不是**美元引号的 `$` 序列
 * 当成美元引号起点 → 未闭合时**吞掉脚本剩余全部内容** → 多条语句被**合并成一条**；
 * 而「按语句 + 只看每条的**第一个关键字**」的判据 →
 * 合并段之后的 `INSERT` / `UPDATE` / `DELETE` **完全不可见** →
 * **改数据的迁移不声明 `dataSafety` 也放行**，数据**真的被改了**、版本**照常登记**。
 *
 * → 所以这里扫**整段脚本**（去注释、去字符串字面量），
 * 判据是**关键字 + 操作数形态**，与切分器**完全无关**：
 * 切分器任何一处漏判，都**不可能**再变成数据安全守卫的静默放行。
 *
 * ## 判据：关键字 + **操作数形态**（不是裸关键字）
 *
 * 用裸关键字会**误伤**：外键级联 `ON DELETE CASCADE`、触发器 `AFTER INSERT ON t`、
 * 锁定读 `SELECT … FOR UPDATE` —— 全都含关键字，但**都不改数据**。
 * 加上**操作数形态**（`INSERT INTO` / `UPDATE … SET` / `DELETE FROM` / …）之后，
 * 这三类**都不再命中**。
 *
 * ## 仍然会**保守命中**的（故意的）
 *
 * 触发器**体里**真的写数据（`CREATE TRIGGER … BEGIN INSERT INTO audit … END`）→
 * 命中。代价：这条迁移要**多声明一次** `dataSafety`。
 * 换来的好处：守卫**不再依赖切分器** → 切分器的任何一处漏判都**不会**静默放行。
 * 方向一致：**宁可多要一次声明，不漏**。
 */
function definitionChangesData(definition: MigrationDefinition): boolean {
  for (const dialect of ['sqlite', 'postgres'] as const) {
    const scripts = [definition.scripts[dialect], ...(definition.nonTransactional?.[dialect] ?? [])];
    for (const script of scripts) {
      if (scriptChangesData(script)) return true;
    }
  }
  return false;
}

/**
 * 会**改数据**的操作形态。
 *
 * ⚠ 每一条都带**操作数** —— 裸关键字会误伤外键级联 / 触发器 / 锁定读。
 */
const DATA_OPERATION_PATTERNS: readonly RegExp[] = [
  /\bINSERT\s+INTO\b/i,
  /\bMERGE\s+INTO\b/i,
  /\bUPDATE\s+(?:ONLY\s+)?\S+\s+SET\b/i,
  /\bDELETE\s+FROM\b/i,
  /\bTRUNCATE\s+(?:TABLE\s+)?\S+/i,
  /\bCOPY\s+\S+[^;]*\bFROM\b/i,
];

/**
 * 整段脚本里**有没有改数据的操作**。
 *
 * 去注释（**嵌套感知**）与字符串字面量后，匹配上面的**操作数形态**。
 */
function scriptChangesData(script: string): boolean {
  const code = stripSqlNoise(script);
  return DATA_OPERATION_PATTERNS.some((pattern) => pattern.test(code));
}


/** 去掉**注释**与**字符串字面量**（双引号标识符一并去掉，免得列名叫 update）。 */
function stripCommentsAndLiterals(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"(?:[^"]|"")*"/g, '""');
}

/**
 * 会**改数据**的语句主关键字。
 *
 * `MERGE` / `COPY` 也在这里 —— 它们各自的主关键字**就是**自己，
 * 所以加上它们**不会**带来误伤（而旧版「整段扫关键字」的写法只靠
 * `MERGE … WHEN MATCHED THEN UPDATE` 里那个 `UPDATE` 顺带命中，很脆）。
 */
const DATA_STATEMENT_KEYWORDS = ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'MERGE', 'COPY'];

/**
 * 判断一条（已剥掉注释与字符串的）语句**改不改数据**。
 */
function statementChangesData(statement: string): boolean {
  const trimmed = statement.trim();
  if (trimmed.length === 0) return false;

  const firstWord = (trimmed.match(/^[A-Za-z_]+/)?.[0] ?? '').toUpperCase();

  if (firstWord === 'WITH') {
    // —— CTE 列表在括号里 → 主语句在**顶层**。
    //    `WITH c AS (SELECT 1) INSERT INTO t SELECT * FROM c` → 顶层有 INSERT ✓
    //    `WITH c AS (SELECT 1) SELECT * FROM c` → 顶层没有 → 不改数据 ✓
    return hasDataKeywordAtTopLevel(trimmed);
  }

  if (DATA_STATEMENT_KEYWORDS.includes(firstWord)) return true;

  // —— **代码体**（DO / CREATE FUNCTION / CREATE PROCEDURE）：
  //    体里有没有 DML 取决于运行时 → 静态判不准 → **保守要求声明**。
  if (
    firstWord === 'DO' ||
    /\bCREATE\s+(OR\s+REPLACE\s+)?(FUNCTION|PROCEDURE)\b/i.test(trimmed)
  ) {
    return hasDataKeyword(trimmed);
  }

  // —— 其它（CREATE / ALTER / DROP / SELECT / GRANT …）：**不改数据**。
  //    注意 `CREATE TRIGGER … AFTER INSERT` 也归到这里 ——
  //    触发器**要等 DML 发生时才跑**，创建它本身不改数据 ✓
  return false;
}

/** 语句里有没有数据关键字（不限位置）。 */
function hasDataKeyword(statement: string): boolean {
  return new RegExp(`\\b(${DATA_STATEMENT_KEYWORDS.join('|')})\\b`, 'i').test(statement);
}

/**
 * 语句里有没有数据关键字**出现在括号外**（顶层）。
 *
 * 用于 `WITH …` 的主语句判定：CTE 的子查询在括号里，不算数。
 */
function hasDataKeywordAtTopLevel(statement: string): boolean {
  const upper = statement.toUpperCase();
  let depth = 0;
  for (let i = 0; i < upper.length; i += 1) {
    const ch = upper[i];
    if (ch === '(') {
      depth += 1;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth !== 0) continue;
    for (const keyword of DATA_STATEMENT_KEYWORDS) {
      if (!upper.startsWith(keyword, i)) continue;
      const before = i === 0 ? ' ' : upper[i - 1] ?? ' ';
      const after = upper[i + keyword.length] ?? ' ';
      if (!/[A-Z0-9_]/.test(before) && !/[A-Z0-9_]/.test(after)) return true;
    }
  }
  return false;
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
