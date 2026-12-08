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
  0001_baseline/
    sqlite.sql
    postgres.sql
    manifest.json      ← { "id": "0001_baseline", "description": "…" }
  0002_workflow_step_run_counters/
    sqlite.sql
    postgres.sql
    manifest.json
```

- **ID 全局共享**：两端用同一套 ID 序列，保证「同一个逻辑变更」在两端是同一步。
- **脚本分方言**：因为 §2.3 的差异是真实存在的。
- **ID 一经发布不可变**：改了脚本就是改了历史 → 必须新增一个迁移，
  而不是编辑旧的（否则 `checksum` 校验会失败）。

### 3.3 失败模式（必须**显式失败**，不能静默跳过）

| 情形 | 处理 | 理由 |
|---|---|---|
| 已应用的迁移文件**缺失** | ❌ 启动失败 | 说明发布包不完整或有人删了文件；继续跑等于版本历史有洞 |
| 已应用的迁移文件**checksum 变了** | ❌ 启动失败 | 已应用的脚本被改动 → 库里结构与代码里的脚本不再对应 |
| 库里存在**本地未知版本**（比代码新） | ❌ 启动失败 | 新版本写过的库用旧版本启动 → 结构可能已变，旧代码读不了 |
| **乱序**（中间缺版本） | ❌ 启动失败 | 只比最高版本号会漏掉「0002 缺失但 0003 已应用」 |
| 迁移执行中途中断 | 见 §6 | |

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

---

## 5. 锁与并发

| 引擎 | 锁 | 理由 |
|---|---|---|
| PG | **保留** `pg_advisory_xact_lock`（建议换成带迁移 ID 的常量，从 `1163155543` 换成命名常量） | 已验证有效（`pg.ts:239`），防多副本并发迁移 |
| PG | 迁移**逐个事务**提交（不是全部塞进一个事务） | 单个迁移失败时只回滚它自己；也避免长事务撑爆 `statement_timeout` |
| PG | 标记**不能进事务的 DDL** | `CREATE INDEX CONCURRENTLY`、`ALTER TYPE` 等在事务里会报错；这些必须单独执行并单独记录 |
| SQLite | `BEGIN IMMEDIATE` 包裹整个迁移批次 | 取得写锁，避免两个进程同时改结构 |
| SQLite | 显式设置 `busy_timeout` | 当前**没有设置**，第二个副本会立刻 `database is locked` 而不是等待 |
| SQLite | 迁移期间用 `PRAGMA journal_mode` 保持 WAL | WAL 下读写不互斥，迁移时读仍可用 |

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
| SQLite：DDL 不在事务内（当前形态） | **可能停在半途** | 这正是要把 SQLite DDL 收进事务的理由 |

**演练方案**（进入 C7 前必须各做一遍）：

1. 迁移进行到第 k 步时 `kill -9`，重启，验证恢复到一致状态且不丢数据。
2. 迁移成功后**手工删掉** `schema_migrations` 的最后一行，重启 → 必须失败并指出缺失版本。
3. 迁移成功后**手工改掉**某个已应用脚本，重启 → 必须失败并指出 checksum 不一致。
4. 用新版本写过库，再拿旧版本启动 → 必须失败并指出「本地版本更新」。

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

---

## 10. 进入 C7 的前置条件

C7（存量迁移实施）开工前必须齐备：

- [ ] 本文评审通过
- [ ] 迁移文件目录结构与 `manifest.json` 格式定稿
- [ ] §9 测试矩阵的 11 个场景全部有可执行测试
- [ ] §6 的 4 个中断/篡改演练各做一遍并留记录
- [ ] 一次**真实的**备份 + 恢复演练记录
- [ ] 有**脱敏的旧库副本**（用于场景 3/4 的回归）
- [ ] 迁移期间的行为约定写进 `AGENTS.md`（启动步骤分级里的「必须成功」级）

---

## 11. 风险

| 风险 | 概率 | 后果 | 缓解 |
|---|---|---|---|
| adopt 的 schema diff 漏判（结构其实不符却判为符合） | 中 | 存量库带着漂移进入迁移，后续迁移在此基础上叠加 | diff 只读且**列出全部比对项**；场景 4 用真实漂移库验证 |
| 迁移在正式库执行中断 | 中 | 库停在中间状态 | expand 优先；`schema_migrations` 逐条提交；中断演练 |
| 两端方言漂移（同一 ID 在两端结构不同） | 中 | 同一份代码在两端行为不一致 | 每版迁移的**两端脚本一起评审**；矩阵测试两端都跑 |
| 迁移器引入新的启动期失败路径 | 中 | 平台起不来 | 迁移失败必须**明确失败**（B4 语义），不得静默降级 |
| 把现有 DDL 直接改名 V1 就上线（路线图点名禁止的做法） | **高** | 存量库缺失与漂移被永久掩盖 | §9 场景 3/4 就是为了**证伪**这个做法 |
