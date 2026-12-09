# 双存储迁移方案与存量库接管设计（Batch 1 / B6）

> **状态**：设计稿，**本批不执行迁移**。
> 路线图 B6 原文：「不得按原方案直接把 `PgMetadataStore.init()` 内现有 DDL / 补列片段
> 改名为 `V1` 后上线。」
>
> 本文所有结论都标了**证据位置**（文件:行），没标的就是假设。

---

## 1. 目标与非目标

### 目标

回答「现有 SQLite / PostgreSQL 的数据，如何**无损失**进入版本化迁移」，
并给出可执行的迁移器设计、回滚方案与测试矩阵。

### 非目标

- **本批不写迁移器**（那是 C7）。
- **不改**任何表结构。
- **不动**存量数据。

---

## 2. 现状盘点（实测）

### 2.1 两套实现，一套逻辑，DDL 重复的方式还是**不对称**的

| 后端 | 实现类 | 证据 |
|---|---|---|
| SQLite | `SqliteMetadataStore implements MetadataStore` | `packages/platform-core/src/store/metadata.ts:311` |
| PostgreSQL | `PgMetadataStore implements MetadataStore` | `packages/platform-core/src/store/pg.ts:160` |

`MetadataStore extends WorkflowStore`（`metadata.ts:168`）——
所以**一个类同时承载元数据表与工作流表**，两端各写一遍。

**重复的方式不对称（这是设计要处理的第一个事实）**：

| 表族 | 表数 | DDL 放在哪 | 证据 |
|---|---|---|---|
| 元数据（12） | 12 | **跨文件重复**：`metadata.ts`（SQLite）与 `pg.ts`（PG）各一份 | `metadata.ts` 12 个 `CREATE TABLE`；`pg.ts` 12 个 |
| 工作流（6） | 6 | **同文件内重复**：`workflow.ts` 同时导出 `SQLITE_WORKFLOW_SCHEMA` 与 `PG_WORKFLOW_SCHEMA` | `workflow.ts:1011` / `workflow.ts:1082` |

即：元数据表的两份 DDL 分居两个文件，工作流表的两份 DDL 同居一个文件。
**这不是风格问题，是「改一处漏一处」的温床** ——
改工作流表时容易只改 `SQLITE_WORKFLOW_SCHEMA` 而漏 `PG_WORKFLOW_SCHEMA`，
反之改元数据表时容易只改 `metadata.ts` 而漏 `pg.ts`。

**每个后端 18 张表，两端合计 36 条 `CREATE TABLE`：**

| 归属 | 表 |
|---|---|
| 元数据（12） | `tenants`、`applications`、`virtual_models`、`provider_credentials`、`provider_definitions`、`sessions`、`messages`、`approvals`、`audit_events`、`traces`、`usage`、`knowledge_docs` |
| 工作流（6） | `workflows`、`workflow_versions`、`workflow_runs`、`workflow_step_runs`、`workflow_templates`、`workflow_template_versions` |

**每个后端 13 个索引**（5 个元数据 + 8 个工作流），其中
`idx_workflow_run_idempotency` 是**唯一索引**（幂等键）。

### 2.2 历史补列：14 处（SQLite）/ 13 处（PG），每次启动都跑

| 引擎 | 机制 | 证据 |
|---|---|---|
| SQLite | `addColumnIfMissing()`：先 `PRAGMA table_info` 查列，存在就跳过 | `metadata.ts:354-359` |
| PG | `ALTER TABLE … ADD COLUMN IF NOT EXISTS` | `pg.ts:230-233` |

补的是这 14 列（PG 少 `messages.tool_call_id`）：

`messages.tool_call_id`、`workflow_runs.missing_refs`、`workflow_runs.recovered_from`、
`workflow_versions.last_modified_by`、`workflow_versions.submitted_at`、
`workflow_step_runs.missing_refs`、`workflow_step_runs.llm_calls`、
`workflow_step_runs.tool_calls`、`workflow_step_runs.transient_retries`、
`workflow_step_runs.repair_attempts`、`workflows.dept_id`、
`workflows.source_template_id`、`workflows.source_template_version`、
`workflows.source_checksum`

### 2.3 两端的方言**确实不同**（这是必须保留方言脚本的原因）

| 列 | SQLite | PostgreSQL |
|---|---|---|
| `workflow_runs.missing_refs` | `TEXT` | `JSONB` |
| `workflow_step_runs.missing_refs` | `TEXT` | `JSONB` |
| `workflow_versions.submitted_at` | `TEXT` | `TIMESTAMPTZ` |

索引也不同：PG 的 `idx_audit_tenant_ts`、`idx_sessions_user`、
`idx_workflows_tenant_owner_updated`、`idx_workflow_runs_tenant_initiator_created`、
`idx_workflow_templates_scope_tenant_updated` 带 `DESC`，SQLite 侧没有。

→ **迁移 ID 必须共享，脚本必须分方言。** 这不是洁癖，是两端结构真的不同。

### 2.4 当前的初始化行为

| 引擎 | 行为 | 证据 |
|---|---|---|
| SQLite | `journal_mode = WAL` → `exec(SCHEMA)`（全部 DDL）→ 逐列补列。**DDL 不在事务里** | `metadata.ts:320-346` |
| PG | `BEGIN` → `set_config(statement_timeout)` → **`pg_advisory_xact_lock(1163155543)`** → 逐条执行 DDL → 逐列补列 → `COMMIT` | `pg.ts:236-260` |

**两个必须记住的差异**：

1. **PG 有事务，SQLite 没有。** PG 失败会整体回滚；SQLite 失败会留下「执行到一半」的库。
2. **PG 的 advisory lock 是事务级的**（`_xact_lock`），只在 COMMIT/ROLLBACK 时释放。
   它能防住「多副本同时迁移」，但**防不住**「迁移执行到一半进程被杀」。

### 2.5 缺什么

| 缺 | 后果 |
|---|---|
| **没有 `schema_migrations` 表** | 不知道库里现在到底是哪个版本；改了 DDL 也没人知道老库和新库是否一致 |
| **没有校验和** | 已应用的迁移文件被改过（手滑改了 SQL）没人发现 |
| **没有「本地未知版本」检测** | 一个由更新版本写过、又用旧版本启动的库，**静默停留在高版本结构上** |
| **没有乱序检测** | 只比最高版本号 → 中间缺了一个版本也发现不了 |
| **SQLite 无启动互斥** | 多个副本同时对同一个 SQLite 文件跑 DDL → `database is locked` 或半初始化 |

---

## 3. 迁移模型

### 3.1 `schema_migrations` 表

```sql
CREATE TABLE schema_migrations (
  version     TEXT PRIMARY KEY,     -- 迁移 ID，形如 '0001_baseline'
  checksum    TEXT NOT NULL,        -- 脚本内容的 sha256
  applied_at  TIMESTAMPTZ NOT NULL, -- 应用时刻
  applied_by  TEXT NOT NULL,        -- 应用者（服务名 / 副本标识）
  duration_ms INTEGER NOT NULL
);
```

`checksum` 覆盖**该版本的全部方言脚本**（两端拼起来算一个值），
这样「改了 SQLite 侧的脚本」也会被发现。

### 3.2 迁移文件组织

```
packages/platform-core/src/store/migrations/
  types.ts            ← 迁移定义、失败类别、ID 序号解析
  checksum.ts         ← 覆盖两端脚本的 sha256
  plan.ts             ← 纯函数：算出「要跑哪些 / 哪些必须显式失败」
  driver.ts           ← driver 接口 + 两端共用的 DDL 与登记语句
  sqlite-driver.ts    ← SQLite 侧执行器
  pg-driver.ts        ← PostgreSQL 侧执行器
  migrate.ts          ← 入口：决策 → 执行
  index.ts            ← 公共导出 + MIGRATIONS 列表
  0001_baseline/
    index.ts          ← 迁移定义（等价于原设计的 manifest.json）
    sqlite.ts         ← SQLite 方言脚本（导出为 SQL 字符串）
    postgres.ts       ← PostgreSQL 方言脚本
```

- **ID 全局共享**：两端用同一套 ID 序列，保证「同一个逻辑变更」在两端是同一步。
- **脚本分方言**：因为 §2.3 的差异是真实存在的。
- **ID 一经发布不可变**：改了脚本就是改了历史 → 必须新增一个迁移，
  而不是编辑旧的（否则 `checksum` 校验会失败）。

#### ⚠ 对原设计的一处**实现偏离**：用 `.ts` 导出 SQL，而不是 `.sql` 文件

原设计写的是 `sqlite.sql` / `postgres.sql` / `manifest.json` 三个文件。
**实现改成了 `.ts`**，理由是**构建形态**：

- 本仓后端构建是**纯 `tsc -b`**（`packages/*/tsconfig.json` → `dist/`），
  **不复制** `.sql` 之类的非 TS 资源到 `dist/`；
- 迁移脚本若以 `.sql` 文件存在，运行时按路径读会在打包形态下**找不到文件**
  （源码目录能跑、`dist/` 里跑不了 → 典型的「本地过、部署炸」）；
- 改成 `.ts` 导出字符串后，**随 `tsc` 一起编译进 `dist/`**，不存在资源缺失；
- `manifest.json` 同样换成 `index.ts` 导出 `DEFINITION`：
  少了运行时 JSON 解析，也少了一个「JSON 写错了但类型检查发现不了」的入口。

**代价**：SQL 不再是纯文本文件，不能被 DBA 用普通工具直接翻看。
**缓解**：每个迁移目录旁保留同名 `.ts`，SQL 以模板字符串形式内联，可读性未降；
`scripts/gen-migration-baseline.mjs` 生成的就是同样的 `.ts`。

#### V1 是**冻结快照**

`0001_baseline` 由 `scripts/gen-migration-baseline.mjs` 从**活 DDL** 生成一次。
该脚本**拒绝覆盖已存在的 V1** —— 改了 V1 的内容就是改了历史
（`checksum` 会立刻不匹配），所以必须新增一个迁移而不是重生成 V1。

**V1 里不含历史补列**：现有 `init()` 里有 14 处（SQLite）/ 13 处（PG）的
`ALTER TABLE ... ADD COLUMN` 补列，那是给**老库**用的；
对**空库**来说那些列本来就在 `CREATE TABLE` 里。
把补列塞进 V1 是错的 —— 老库上跑 `ALTER TABLE ADD COLUMN` 会因为列已存在而报错
（SQLite 直接抛 "duplicate column name"）。
**补列是存量库 adopt 的事**（见 §4.2）。

### 3.3 失败模式（必须**显式失败**，不能静默跳过）

| 情形 | 处理 | 理由 |
|---|---|---|
| 已应用的迁移文件**缺失** | ❌ 启动失败 | 说明发布包不完整或有人删了文件；继续跑等于版本历史有洞 |
| 已应用的迁移文件**checksum 变了** | ❌ 启动失败 | 已应用的脚本被改动 → 库里结构与代码里的脚本不再对应 |
| 库里存在**本地未知版本**（比代码新） | ❌ 启动失败 | 新版本写过的库用旧版本启动 → 结构可能已变，旧代码读不了 |
| **乱序**（中间缺版本） | ❌ 启动失败 | 只比最高版本号会漏掉「0002 缺失但 0003 已应用」 |
| 迁移执行中途中断 | 见 §6 | |
| **发布包本身有问题**（ID 重复 / ID 格式不合法） | ❌ 启动失败 | 原设计的四种之外**补**的一类，理由见下 |
| **版本历史被抹空**（库里有表，`schema_migrations` 是空的） | ❌ 启动失败 | 当成空库重跑 baseline 会把存量库的缺失与漂移**永久掩盖** |

**为什么补 `invalid_manifest`**：原设计列了四种情形，但「迁移 ID 重复」与
「ID 格式不合法」不在其中。这两种如果不显式失败，就会**被静默跳过**
（比如按 Map 去重时后者覆盖前者）—— 而静默跳过正是这一节要消灭的东西。

**为什么补「版本历史被抹空」**：库里明明有表、`schema_migrations` 却是空的，
说明有人删了记录（或走了「重新 baseline」那条**危险**的路）。
现有 DDL 全是 `IF NOT EXISTS`，重跑一遍 baseline 会把存量库的
**缺失与漂移永久掩盖** —— 这正是路线图点名禁止的做法。
所以这种库**必须失败**，逼人去恢复版本记录或走 adopt 流程。

**「未知版本」与「缺文件」怎么区分**：已应用但代码里没有的版本，
若它是**最高**已应用版本 → 库比代码新（`unknown_local_version`）；
否则 → 发布包缺了中间的文件（`missing_file`）。
先查这一条，才不会在「发布包缺文件」时被后续的「序号不连续」盖掉。

**「显式失败」的形态**：进程以非 0 退出 + 明确错误信息（与 B4 的启动失败语义一致）。
**绝不能**「跳���缺失的版本继续跑」——那是最危险的一种静默。

---

## 4. 空库 baseline 与存量库 adopt

### 4.1 空库（fresh install）

空库直接按顺序应用**全部**迁移：`0001_baseline` → `0002` → …
每应用一个，往 `schema_migrations` 写一行。

### 4.2 存量库（adopt）—— 本设计最关键的部分

存量库的表结构是**历史上散落的 DDL + 14 次补列**拼出来的，
它可能匹配 baseline，也可能不匹配。**不能靠 `IF NOT EXISTS` 静默吞掉差异。**

**adopt 流程**：

1. **只读 schema diff**：把库里的实际结构（表、列、类型、索引、约束）
   与目标 baseline 做比对，**只读不写**。
2. **完全符合** → 才登记 `0001_baseline`（不重跑 DDL），继续后续迁移。
3. **不符合** → ❌ **不自动修补**。生成一份**显式的差异报告**
   （哪张表缺哪列、哪个索引缺失、类型对不上），
   由人决定：补一个迁移文件（`000X_adopt_<现场>`），还是重建库。

> **为什么不能自动补**：`IF NOT EXISTS` 会把「缺一列」和「多一列」和
> 「类型不对」和「缺一个索引」全部变成「不报错」。
> 而这四种情况的正确处置完全不同 ——
> 缺列要补、多列要确认无害、类型不对可能要数据转换、缺索引影响性能。
> 自动补 = 把这四种情况混成一种，而其中至少一种（类型不对）会导致**静默的数据损坏**。

### 4.3 差异报告要包含什么

- 表：缺失的 / 多余的
- 列：缺失的 / 多余的 / **类型不一致的** / 可空性不一致的
- 索引：缺失的 / 定义不一致的（含排序方向）
- 约束：缺失的 / 定义不一致的

输出格式建议：机器可读 JSON（供工具消费）+ 人可读表格（供评审）。

### 4.4 实现落地（2026-12-09）

**期望结构用「影子库」生成，不解析 SQL**

「迁移执行完之后应该是什么样」若靠**解析** `CREATE TABLE` 得到，
就要写一个 SQL 解析器；**解析不出来**时很容易被当成「结构一致」——
那是最危险的一种静默。
→ 影子库让**引擎自己**说出答案：

| 端 | 影子 | 采集方式 |
|---|---|---|
| SQLite | 内存库（`:memory:`） | `sqlite_master` + `PRAGMA table_info` / `index_list` / `index_xinfo` |
| PostgreSQL | **临时 schema**（不是临时 database） | `information_schema` + `pg_index` / `pg_attribute` |

**影子与目标同引擎** → 两边都是引擎归一过的类型，**逐字可比**，
不需要「TEXT 算不算等于 VARCHAR」这类跨引擎归一的争论。

**「存量库」与「记录被抹掉」必须分得开**

「库里没有版本记录」有两种**完全不同**的成因：

| 成因 | `schema_migrations` 表 | 正确处置 |
|---|---|---|
| **存量库**：从来没被本系统迁移过 | **不存在** | 走 **adopt**：只读 diff → 符合才登记 |
| **记录被抹掉**：迁移过，但记录被删了 | **存在**（空的） | ❌ **显式失败**（`missing_version`）——那是异常 |

区分办法只有一条：**问表在不在**。
⚠ 这个问题**必须在读记录之前**问 —— 读记录的那一步会**建表**，问晚了就永远是「存在」。

**接管的迁移「只登记、不执行脚本」**

结构既然已经符合，脚本就**不该再跑一遍**：
`CREATE TABLE IF NOT EXISTS` 虽无害，但 `ALTER TABLE` 之类就可能**改坏**已有的数据。
所以接管的那条迁移**只写一行版本记录**，脚本**不执行**。

#### ⚠ 已知边界：**约束（CHECK）不比对**

§4.3 列了「约束」这一项，但**本实现两端都不比对** —— 理由：

- SQLite 的 `PRAGMA` **不暴露** CHECK 约束；PG 有（`information_schema.check_constraints`）；
- 只在 PG 侧比对会造成**两端行为分叉**（同一个库在两端一个能接管、一个不能）；
- 约束的**语义等价**判定很难做对（表达式归一化），
  判错一次就会**误拒**一个其实没问题的存量库。

→ 本批只做**表 / 列 / 索引**（两端都能对齐的部分）。
约束比对作为**已知边界**留档，与「结构 diff 的类型/可空性/索引」分开记。

---

## 5. 锁与并发

| 引擎 | 锁 | 理由 |
|---|---|---|
| PG | **会话级** `pg_advisory_lock`（需配对 `pg_advisory_unlock`） | 已验证有效（`pg.ts:239`），防多副本并发迁移。**⚠ 见下方「一处修正」** |
| PG | 迁移**逐个事务**提交（不是全部塞进一个事务） | 单个迁移失败时只回滚它自己；也避免长事务撑爆 `statement_timeout` |
| PG | 标记**不能进事务的 DDL** | `CREATE INDEX CONCURRENTLY`、`ALTER TYPE` 等在事务里会报错；这些必须单独执行并单独记录 |
| SQLite | `BEGIN IMMEDIATE` 包裹整个迁移批次 | 取得写锁，避免两个进程同时改结构 |
| SQLite | 显式设置 `busy_timeout` | 当前**没有设置**，第二个副本会立刻 `database is locked` 而不是等待 |
| SQLite | 迁移期间用 `PRAGMA journal_mode` 保持 WAL | WAL 下读写不互斥，迁移时读仍可用 |

#### ⚠ 一处修正：PG 用**会话级**锁，不是事务级

原设计写的是 `pg_advisory_xact_lock`（**事务级**），同一张表又写
「迁移**逐个事务**提交」。**这两条互相冲突**：

- 事务级锁在每个迁移 `COMMIT` 之后**就释放**了；
- 于是它**盖不住整个批次** —— 第二个副本会在第一个副本迁到一半时插进来，
  而这正是这把锁要防的事。

→ 实现改用**会话级** `pg_advisory_lock`（同一 session 可重入），
锁住**整个批次**，批末配对 `pg_advisory_unlock`。
锁常量沿用 `pg.ts` 里那个（`1163155543`）—— 迁移与建表**不该**并发，共用一把锁正合适。

**SQLite 侧对应**：没有独立的锁表，靠 `BEGIN IMMEDIATE` **本身**取得写锁；
`busy_timeout` 让第二个副本**等待**而不是立刻失败。

#### ⚠ 第二处修正：互斥区必须盖住「**读状态 → 决定 → 应用**」

原设计只说了「用锁防多副本并发迁移」，**没说锁的边界到哪**。
实现时发现：**如果「读状态」发生在取锁之前，互斥区就白设了** ——
两个副本会各自读到**同一份过期状态**，都认为「这些迁移还没跑」，于是**都去应用**：

- 第二个副本写 `schema_migrations` 时撞上**主键冲突**；
- 更糟的是它可能已经把 DDL 执行了一遍（`CREATE TABLE IF NOT EXISTS` 幂等，
  但 `ALTER TABLE` / `DROP` 不是）；
- 整个平台因为「迁移失败」而**拒绝启动**。

**实测（2026-12-09）**：两个副本并发启动，第二个报
`duplicate key value violates unique constraint "pg_type_typname_nsp_index"` ——
连 PG 的**系统目录**都撞了（两个副本同时建同一张表）。

→ 所以执行顺序必须是：

```
取锁 → 读状态 → 决定要跑什么 → 应用 → 放锁
```

「读状态」在锁**内**，「应用」也在锁**内**。
本仓的实现把这个边界写进了 `MigrationDriver.withLock()` 的契约里 ——
`runMigrations()` 整个跑在 `withLock` 的回调里。

> **为什么 SQLite 侧尤其要这样**：
> SQLite 是**延迟**拿锁的 —— 若先读状态再开事务，两个进程会读到同一份
> 「还没应用」的状态，然后第二个进程在**升级到写锁**时撞 `SQLITE_BUSY`
> （延迟升级写锁时 SQLite **不**走 busy handler，直接报忙 —— `busy_timeout` 救不回来）。
> 先 `BEGIN IMMEDIATE`（直接取写锁）再读，读到的就是**持锁期间**的状态。

**并发副本**的行为：
第 N 个副本启动时发现锁被占 → **等待**（有超时）→ 拿到锁后发现版本已是最新 → 直接放行。
不是「第二个副本失败退出」。

---

## 6. 中断与恢复

| 中断点 | 现象 | 恢复 |
|---|---|---|
| PG：某个迁移的事务内 | 该迁移回滚，`schema_migrations` 无该行 | 下次启动重跑该迁移 |
| PG：不能进事务的 DDL 执行到一半 | 该 DDL 已生效但未登记 | **手工介入**：确认 DDL 是否幂等；不幂等则手工修数据并手工登记 |
| SQLite：`BEGIN IMMEDIATE` 内 | 整个批次回滚 | 下次启动重跑 |
| SQLite：DDL 不在事务内（**改造前的形态**） | **可能停在半途** | 迁移器已把 SQLite DDL **收进事务**，此行不再是迁移器的形态 |

> **迁移器（2026-12-09 实现）后的实际形态**：SQLite 的整批迁移在**一个**
> `BEGIN IMMEDIATE` 里 → 中断只会「全成」或「全不成」，**不会停在半途**。
> PG 侧「不能进事务的 DDL」走**两段式**：能进事务的先 `COMMIT`，
> 不能进事务的在**事务外**单独执行，最后**单独一个事务**登记。
> → 该迁移在「DDL 生效但未登记」时中断，下次启动会**重跑**它，
> 所以这类迁移的脚本**必须幂等**（失败时的错误信息里写明了这一点）。

**演练方案**（进入 C7 前必须各做一遍）：

1. 迁移进行到第 k 步时 `kill -9`，重启，验证恢复到一致状态且不丢数据。
2. 迁移成功后**手工删掉** `schema_migrations` 的最后一行，重启 → 必须失败并指出缺失版本。
3. 迁移成功后**手工改掉**某个已应用脚本，重启 → 必须失败并指出 checksum 不一致。
4. 用新版本写过库，再拿旧版本启动 → 必须失败并指出「本地版本更新」。

**演练的当前状态**（2026-12-09）：

| 演练 | 状态 | 落点 |
|---|---|---|
| ① `kill -9` 中断 | ✅ **已做**（两端） | `tests/storage-migration-interrupt.test.ts` 的「演练 ①」 |
| ② 版本历史被抹掉 | ✅ **已做**（两端） | `tests/storage-migration.test.ts` 的「演练 2」 |
| ③ 已应用脚本被改 | ✅ **已做**（两端） | 同上「演练 3」 |
| ④ 库比代码新 | ✅ **已做**（两端） | 同上「演练 4」 |

> 演练 ② 覆盖的是原设计四条里的第 2 条，但它同时覆盖了 §3.3 新增的
> 「版本历史被抹空」这一类 —— 删掉**最后一行**（历史仍非空）
> 与**删光全部行**（历史被抹空）是两种不同的库，
> 前者由「序号不连续」查出，后者由「库里已有表但记录为空」查出。
>
> **演练 ① 怎么做才算「确定性」**（不靠「等 N 毫秒」）：
>
> - **SQLite**：迁移脚本里调 `SELECT pause_marker()`；子进程注册这个函数，
>   **写下 marker 文件后阻塞**；父进程**轮询**到 marker 出现才 `kill -9`。
> - **PostgreSQL**：迁移脚本里 `SELECT pg_sleep(10)`；父进程**轮询**
>   `pg_stat_activity`，**只在这个查询正在跑时**才 `kill -9`
>   （只看「有查询在跑」的话可能在它执行建表时就下手，
>   「表不存在」就变成了废话）。
>
> 停点必须在 DDL **之后** —— 这样「中断后这张表不存在」才是**事务回滚**的证据，
> 而不是「它压根没执行到」。
> 子进程跑的是**从源码临时编译出来的**迁移模块，不走 dist。

---

## 7. 破坏性改动：expand → backfill → contract

**删除列 / 改列类型 / 改约束**，绝不能一步到位。

| 阶段 | 做什么 | 兼容窗口 |
|---|---|---|
| **expand** | 加新列（新旧并存），写路径同时写新旧两列 | 旧代码可跑 |
| **backfill** | 分批回填历史数据（分批 + 限速 + 可中断续跑） | 旧代码可跑 |
| **contract** | 切换读路径到新列 | 新代码已就位 |
| **（之后）** | 删旧列 | 需再等一个版本的兼容窗口 |

**应用回滚 ≠ 数据库回滚**：expand 阶段回滚应用没问题（多一列无害）；
backfill 之后回滚应用，**旧代码读旧列、新代码读新列**，两列必须始终一致 ——
这要求 backfill 的写入是「以新列为准」而不是「以旧列为准」，否则回滚后数据分叉。

**正式库不得用「重新 baseline」代替迁移**：重建会丢数据。

---

## 8. 回滚方案

| 情形 | 回滚动作 | 数据风险 |
|---|---|---|
| 迁移文件写错，**尚未上线** | 删文件、改 ID | 无 |
| 迁移已上线但未执行 | 删 `schema_migrations` 行 + 回滚代码 | 无（结构还在） |
| 迁移已执行，结构是 expand（只加列） | 回滚代码；列留着无害 | 无 |
| 迁移已执行，结构是 contract（删列） | **不可回滚** | 有 —— 所以 contract 必须单独评审并留兼容窗口 |
| 数据被写坏 | 从备份恢复 | 有 —— 所以必须有恢复点演练 |

**备份与恢复点**：进入 C7 前，必须有「一次真实备份 + 一次真实恢复演练」的记录，
而不是「我们有备份脚本」。

---

## 9. 测试矩阵

**每个迁移场景，SQLite 与 PostgreSQL 两端都要跑。**

| # | 场景 | 期望 |
|---|---|---|
| 1 | 空库 | 全部迁移按序应用，结构与 baseline 一致 |
| 2 | 上一版本库 | 增量迁移到最新，结构一致 |
| 3 | **历史缺列库**（缺 14 个补列里的任意几个） | 走 adopt：只读 diff → 生成差异报告 → **不自动改** |
| 4 | **结构漂移库**（多一列 / 类型对不上） | adopt 拒绝并报出差异 |
| 5 | 已应用文件**被改** | 启动失败，指出 checksum 不一致 |
| 6 | 已应用文件**被删** | 启动失败，指出缺失版本 |
| 7 | 库版本比代码新 | 启动失败，指出「本地版本更新」 |
| 8 | 乱序（中间缺一个版本） | 启动失败，指出缺失版本 |
| 9 | **多副本并发启动** | 一个执行，其余等待后放行；不报错、不重复应用 |
| 10 | 迁移中断（`kill -9`） | 重启后恢复一致，数据不丢 |
| 11 | 不能进事务的 DDL | 被正确标记并单独执行、单独记录 |

**场景 3/4 是本设计的核心** —— 它们对应「存量库接管」，
也是「不得直接把现有 DDL 改名为 V1」的根本原因：
改名会让场景 3 变成「什么都不做」（因为 DDL 都是 `IF NOT EXISTS`），
存量库的缺失与漂移会被**永久掩盖**。

### 9.1 覆盖状态（2026-12-09）

落点：`tests/storage-migration.test.ts`（**27 用例** = SQLite 10 + PG 10 + 纯逻辑 7）
+ `tests/storage-migration-concurrency.test.ts`（场景 9 · PG 端 2 用例）
+ `tests/storage-migration-interrupt.test.ts`（演练 ① 两端 + 场景 9 · SQLite 端 · 3 用例）
+ `tests/storage-migration-schema.test.ts`（场景 3 / 4 · 两端 · 20 用例）。

| # | 场景 | 状态 | 说明 |
|---|---|---|---|
| 1 | 空库 | ✅ **两端已做** | 全部迁移按序应用；比对结构与 baseline 一致 |
| 2 | 上一版本库 | ✅ **两端已做** | 增量迁移到最新；结构一致 |
| 3 | 历史缺列库 → adopt | ✅ **两端已做** | 只读 diff → **拒绝**并出差异报告（指出缺了哪一列）→ **不自动改** |
| 4 | 结构漂移库 → adopt 拒绝 | ✅ **两端已做** | 多列 / 类型漂移 / 缺索引都要报出来 → **不自动改** |
| 5 | 已应用文件被改 | ✅ **两端已做** | 失败并指出 checksum 不一致 |
| 6 | 已应用文件被删 | ✅ **两端已做** | 失败并指出缺失版本 |
| 7 | 库版本比代码新 | ✅ **两端已做** | 失败并指出「本地版本更新」 |
| 8 | 乱序（中间缺一个版本） | ✅ **两端已做** | 失败并指出缺失版本 |
| 9 | 多副本并发启动 | ✅ **两端已做** | PG 端用两个 driver 并发（`pg_sleep` 造窗口）+ SQLite 端用**两个真实子进程** |
| 10 | 迁移中断（`kill -9`） | ✅ **两端已做** | §6 演练 ① —— 真实子进程 + 确定性停点 |
| 11 | 不能进事务的 DDL | ✅ **两端已做** | 被标记并单独执行、单独记录 |

**已覆盖的 9 个场景之外**，还多测了两类**发布包/库自身有问题**的情形
（§3.3 新增的两类失败）：

- **演练 2**：版本历史被抹掉（删光 `schema_migrations` 的记录，但库里已有表）
  → 必须失败，**不能**当成空库重跑 baseline；
- **演练 4**：用新版本写过的库拿旧版本启动 → 必须失败并指出「本地版本更新」。

### 9.2 一个**已知检测缺口**（未修，如实记录）

**前提**：发布包里**有两条以上**迁移（当前只有 V1 一条）。

**缺口**：删掉 `schema_migrations` 里**最高序号那一行**（如 `0002`），剩下的 `0001`：

- 剩余行的序号**仍然连续**（`[1]`）→「序号不连续」查不出；
- 发布包里的序号也连续 → 查不出；
- `0001` 的 checksum 没变 → 查不出；
- → **不失败**，而是**把 `0002` 重跑一遍**。

**为什么现在不修**：要判断「`0002` 到底应用过没有」，光看 `schema_migrations` 不够，
必须比对**库里的实际结构**与「`0001` + `0002` 应有的结构」——
这正是场景 3/4 那块**结构 diff** 的能力。

**这不是数据损坏**：重跑会收敛到一致状态（`0002` 被重新应用，结构补齐）。
它是**漏报** —— 迁移器的显式失败保证在**已知形态**下生效，
但对「尾部版本记录被删」这类形态**暂时漏报**。
若 `0002` 不是幂等的（例如 backfill、`ALTER TYPE`），重跑可能出错或重复改数据。

**当前不构成风险**：发布包里只有 V1 一条 → 删掉「最后一行」= 删光全部行
→ 由「版本历史被抹空」查出（演练 2 已覆盖两端）。
**缺口会在引入第二条迁移时显现** → 修法：随场景 3/4 的结构 diff
一并补上「期望结构 vs 实际结构」的交叉校验。

---

## 10. 进入 C7 的前置条件

C7（存量迁移实施）开工前必须齐备：

- [ ] 本文评审通过 —— **人的动作，未做**
- [x] 迁移文件目录结构与**清单格式**定稿 —— 2026-12-09 定稿为
      `.ts` 导出 SQL + `index.ts` 导出 `DEFINITION`（**偏离**原设计的 `.sql` + `manifest.json`，
      理由见 §3.2）
- [x] §9 测试矩阵的 11 个场景全部有可执行测试 —— **11/11 已做**（见 §9.1）
- [x] §6 的 4 个中断/篡改演练各做一遍并留记录 —— **4/4 已做**（见 §6）
- [ ] 一次**真实的**备份 + 恢复演练记录 —— **未做**（阻塞于外部条件）
- [ ] 有**脱敏的旧库副本**（用于场景 3/4 的回归）—— **未做**（阻塞于外部条件）
- [ ] 迁移期间的行为约定写进 `AGENTS.md`（启动步骤分级里的「必须成功」级）
      —— **未做**（迁移器**尚未接线**到任何启动路径，
      等评审通过 + 场景 3/4/9 与演练 ① 补齐后再写）

### 10.1 迁移器本体的当前边界（**刻意不接线**）

2026-12-09 交付的迁移器**不接进任何启动路径**：

- `SqliteMetadataStore.init()` / `PgMetadataStore.init()` 行为**完全不变**；
- 迁移器只被 `tests/storage-migration.test.ts` 与演练调用；
- 存量库接管（adopt）与接线属于 **C7**，且要先过本文评审。

**为什么先不接线**：路线图原话「未评审不进入 C7」。
先有可执行测试与可判定的失败模式，再谈接线 —— 否则第一个接上去的
就是**真实用户的库**。

### 10.2 §3.3 失败类别的实现落点

| 类别 | 触发条件 | 实现 |
|---|---|---|
| `missing_file` | 已应用的版本在发布包里**不存在**（且不是最高已应用版本） | `plan.ts` 的「库里有、代码里没有」分支 |
| `unknown_local_version` | 已应用的**最高**版本在发布包里不存在 | 同上分支的另一支 |
| `missing_version` | 已应用的序号不连续 · 定义的序号不连续 · **历史被抹空但库里有表** | `assertContinuousSequence` + `databaseHasContent` 检查 |
| `checksum_mismatch` | 已应用迁移的脚本被改（**checksum 覆盖两端**） | `plan.ts` 的 checksum 校验 |
| `invalid_manifest` | ID 重复 · ID 格式不合法 | `plan.ts` 的 `byId` 去重 + `assertContinuousSequence` 的格式检查 |
| `execution_failed` | 脚本执行失败 | driver 的 `wrapExecutionError` |

---

## 11. 风险

| 风险 | 概率 | 后果 | 缓解 |
|---|---|---|---|
| adopt 的 schema diff 漏判（结构其实不符却判为符合） | 中 | 存量库带着漂移进入迁移，后续迁移在此基础上叠加 | diff 只读且**列出全部比对项**；场景 4 用真实漂移库验证 |
| 迁移在正式库执行中断 | 中 | 库停在中间状态 | expand 优先；`schema_migrations` 逐条提交；中断演练 |
| 两端方言漂移（同一 ID 在两端结构不同） | 中 | 同一份代码在两端行为不一致 | 每版迁移的**两端脚本一起评审**；矩阵测试两端都跑 |
| 迁移器引入新的启动期失败路径 | 中 | 平台起不来 | 迁移失败必须**明确失败**（B4 语义），不得静默降级 |
| 把现有 DDL 直接改名 V1 就上线（路线图点名禁止的做法） | **高** | 存量库缺失与漂移被永久掩盖 | §9 场景 3/4 就是为了**证伪**这个做法 |
