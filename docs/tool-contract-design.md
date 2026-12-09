# 工具副作用、审批与拒绝策略契约设计（Batch 1 / B5）

> **状态**：设计稿，**评审通过前不改生产工具元数据**。
> 路线图 B5 明确：「风险：高。错误默认值可能让写操作跳过审批或被自动重试；
> 未评审前不得改生产工具元数据。」
>
> 本文所有结论都标了**证据位置**（文件:行），没标的就是假设。

---

## 1. 目标与非目标

### 目标

把「这个工具会不会写东西 / 要不要人批 / 能不能被拒」这三件**正交**的事
用一份可审计的契约表达清楚，并给出演进路径。

### 非目标

- **不实施** `read / write / ask / dangerous` 四值枚举替换（见 §4 的理由）。
- **不改**任何存量工具的元数据取值。
- **不改** API 的字段名与状态码。

---

## 2. 现状基线（实测）

### 2.1 `ToolSpec` 现在承载什么

`packages/platform-core/src/types.ts:187-202`：

| 字段 | 类型 | 当前语义 |
|---|---|---|
| `requiresConfirmation` | `boolean`（**必填**） | 是否需要人工确认（HITL） |
| `readOnly` | `boolean?`（**可选**） | 「只有明确声明只读的工具才允许自动重试；缺省按可能有写副作用处理」 |
| `sensitivity` | `SensitivityLevel` | 产出数据密级 |
| `dataScope` | `string?` | 数据范围说明（审计用） |

### 2.2 三个维度**已经**是正交的

关键事实：`requiresConfirmation` 与 `readOnly` **互相独立**，
代码里有显式注释承认这一点（`packages/agent-core/src/workflow/nodes.ts:255-258`）：

> `requiresConfirmation` 只决定是否需要审批，不代表工具是否只读。

实际执行口径：

| 位置 | 行为 | 证据 |
|---|---|---|
| 网关执行闸门 | `requiresConfirmation` → 必须带**匹配**的人工审批（tenant / user / tool / session / traceId / args 逐项比对） | `packages/gateway/src/mcp/registry.ts:284-300` |
| 工作流工具节点 | `readOnly !== true` → 按「有写副作用」处理：失败记为**结果不明**，不自动重放 | `packages/agent-core/src/workflow/nodes.ts:266-275` |
| 工作流 Agent 节点 | 只允许 `readOnly === true` **且** `requiresConfirmation === false` 的工具 | `packages/agent-core/src/workflow/nodes.ts:497-511` |
| 策略引擎 | `deny` 优先于 `allow`，无命中按 `defaultDecision` | `packages/gateway/src/policy/engine.ts:294-310` |

### 2.3 全部 11 个存量工具的当前分类

证据：`packages/mcp-hub/src/servers/{business,chatbi,knowledge}.ts` 的 `meta` 字段。

| 工具 | requiresConfirmation | readOnly | 密级 | dataScope | 审批路径 | 重试策略 |
|---|---|---|---|---|---|---|
| `business.query_todo` | false | **true** | internal | dept | 不需要 | 只读瞬时失败可重试 |
| `business.query_contract` | false | **true** | confidential | dept | 不需要 | 只读瞬时失败可重试 |
| `business.write.submit_expense` | **true** | 缺省 | internal | write | 需匹配审批 | **不重试** |
| `business.write.approve_task` | **true** | 缺省 | internal | write | 需匹配审批 | **不重试** |
| `chatbi.query` | false | **true** | internal | sales.* | 不需要 | 只读瞬时失败可重试 |
| `chatbi.list_metrics` | false | **true** | internal | metadata | 不需要 | 只读瞬时失败可重试 |
| `chatbi.run_sql` | false | **true** | internal | sales.* | 不需要 | 只读瞬时失败可重试 ⚠️ |
| `knowledge.search` | false | **true** | internal | tenant+dept+sensitivity | 不需要 | 只读瞬时失败可重试 |
| `knowledge.list_documents` | false | **true** | internal | tenant+dept | 不需要 | 只读瞬时失败可重试 |
| `knowledge.upsert_document` | **true** | 缺省 | internal | write | 需匹配审批 | **不重试** |
| `knowledge.delete_document` | **true** | 缺省 | internal | write | 需匹配审批 | **不重试** |

**两个必须记下的事实**：

1. ⚠️ **`chatbi.run_sql` 声明了 `readOnly: true`，但它执行的是 SQL。**
   它的只读性**不是**由声明保证的，而是由 SQL 沙箱保证
   （`tests/sandbox.test.ts` 校验只允许 `SELECT`）。
   这意味着：**如果沙箱放行了一条写语句，这个 `readOnly: true` 就变成了谎言**，
   而谎言的代价是「自动重试」——写语句被执行两次。
   这是「只读标记被伪造」的**真实实例**，不是假想。
2. **「只读但需确认」当前一个实例都没有**。
   B5 的验收样例要求覆盖它，说明契约必须能表达它 ——
   现有 `ToolSpec` 能（两个字段独立），但没有任何工具用它。

### 2.4 缺口：平台对工具元数据**没有收紧能力**

现在 `readOnly` / `requiresConfirmation` 全部来自 **MCP Server 自声明**
（`packages/mcp-hub/src/client.ts:343`、`packages/gateway/src/mcp/registry.ts:325`）。
平台**只能信任远端**，不能收紧。

后果：一个配置错误的远端 MCP Server 把写工具声明成 `readOnly: true`，
平台就会给它开自动重试；把写工具声明成 `requiresConfirmation: false`，
平台就会跳过审批。**远端元数据能放宽平台的门控**。

---

## 3. 目标契约：三个正交维度

```
副作用（会不会写外部世界）  ×  审批（要不要人批）  ×  拒绝（允不允许调）
```

### 3.1 维度一：副作用 `sideEffect`

三值：**`read` / `write` / `unknown`**。

| 值 | 含义 | 失败后是否可自动重试 |
|---|---|---|
| `read` | 确定不写外部世界 | 瞬时失败**可**重试 |
| `write` | 确定会写外部世界 | **一律不重试**（可能已落地，结果不明） |
| `unknown` | 说不准 | **一律不重试**（与 `write` 同等对待） |

**`unknown` 保持「不自动重试」的现有保守语义** —— 这是本设计最重要的一条。
`unknown` 不是「未知所以随便」，而是「未知所以按最坏情况处理」。

**与现状的对应**（保证向后兼容）：

| 现状 | 目标 `sideEffect` |
|---|---|
| `readOnly === true` | `read` |
| `readOnly` 缺省或 `false` | `write`（当前行为）**或** `unknown`（更保守，见 §5） |

### 3.2 维度二：审批 `requiresConfirmation`

**继续沿用现字段，不改语义。** 平台注册表**可以收紧，不能放宽**（§3.4）。

### 3.3 维度三：拒绝

最终决定权在**网关白名单 + CEL 策略**，不在工具元数据。

若引入 `dangerous` 标签，它**只能触发 deny，不生成审批单** ——
理由：审批是「让人看一眼再执行」，而 `dangerous` 的语义是「根本不该执行」。
把危险工具送进审批流，等于给审批人制造「点了就能跑」的错觉。

### 3.4 平台注册表 vs 远端元数据（**收紧方向**）

设计目标：**平台声明的效力 ≥ 远端声明**，任何情况下远端不能放宽平台。

```
effective.sideEffect      = 最保守(platform.sideEffect, remote.sideEffect)
effective.requiresConfirmation = platform.requiresConfirmation || remote.requiresConfirmation
effective.dangerous       = platform.dangerous || remote.dangerous
```

「最保守」的合并规则：

| 维度 | 合并规则 | 理由 |
|---|---|---|
| `sideEffect` | `read` < `unknown` < `write`（取**更保守**的一个） | 远端说「只读」但平台说「可能是写」→ 按写处理 |
| `requiresConfirmation` | 逻辑 **OR** | 远端说「要审批」而平台说「不要」→ 要审批 |
| `dangerous` | 逻辑 **OR** | 任一方标危险就危险 |

**副作用**：平台侧要新增一张「工具注册表」（工具名 → 平台侧声明）。
这张表是**收紧闸门**，不是元数据源；未登记的工具按**最保守**处理
（`sideEffect: unknown` + `requiresConfirmation: true`）。

> **注意这会改变现状行为**：现在未登记/远端声明 `readOnly:true` 的工具是按只读重试的。
> 加了平台注册表之后，**平台注册表里没登记的工具一律按 `unknown` 处理**。
> 这会让现有 11 个工具全部失去自动重试能力，直到逐个登记。
> → 所以 §6 的演进路径是「先双读、再逐工具切写」，**不能一步到位**。

---

## 4. 为什么不直接换成 `read / write / ask / dangerous` 四值枚举

NanZi 的分类思路（§依据）把**副作用、人工决策、风险等级**放在同一根轴上。
本仓库不能无损地由它派生：

| NanZi 四值 | 本仓库需要表达的 | 能否无损派生 |
|---|---|---|
| `read` | 副作用 = read | ✅ |
| `write` | 副作用 = write | ✅ |
| `ask` | 审批 = 需要人批 | ❌ `ask` 同时暗示「副作用未知」，但本仓库里「只读但也要人批」是合法组合 |
| `dangerous` | 拒绝（直接 deny） | ❌ 本仓库的 deny 由 CEL 策略决定，不由工具自己声明 |

**具体反例**（必须能在契约里表达，但四值枚举表达不了）：

1. **只读但需确认**：`knowledge.search` 某天要加「导出前人工确认」。
   四值枚举里没有这个格子（`read` 说不清要人批，`ask` 说不清不写）。
2. **写入但自动放行**（白名单内的幂等写）：`usage` 计量写入。
   四值枚举里 `write` 必然触发审批。
3. **危险但非写**：`public_web` 类的外部只读检索（危险是因为出网，不是因为写）。

所以：**三个维度分开表达，不合并**。

---

## 5. 演进路径（先双读，再逐工具切写）

**任何 schema 演进先双读旧元数据，再逐工具切写。**

| 阶段 | 做什么 | 判据 |
|---|---|---|
| **S1 观测**（只读，不改行为） | 新字段 `sideEffect` / `platformDeclarations` 上线；**双读**旧 `readOnly` 与新 `sideEffect`；把两者的判定差异写进审计日志 | 审计日志里能看到「同一个工具，按旧口径算 read、按新口径算 write」的次数；**这个数必须收敛到 0** |
| **S2 逐工具登记** | 平台注册表里**逐个**登记工具（从 `chatbi.query` 这种最安全的开始）；登记一个，切换一个 | 每个工具切换后，它的判定结果与 S1 观测一致 |
| **S3 收紧生效** | 未登记工具按最保守处理（`unknown` + 需审批） | 全量工具已登记；S1 差异数持续为 0 |
| **S4 旧字段退役** | 移除 `readOnly` 的判定用途（**字段保留**以兼容外部 MCP 客户端） | 所有测试与审计口径一致 |

**S1→S2 之间不能跳**：直接上 S3 会让全部 11 个工具失去自动重试，
在没人注意到的地方制造一次「平台突然变慢 / 突然要审批」的行为变更。

---

## 6. 验收样例（六个，全部要写成测试）

| # | 样例 | 期望 | 落在哪 |
|---|---|---|---|
| 1 | **只读但需确认** | 工具可被标 `sideEffect: read` + `requiresConfirmation: true`；调用时**必须**带匹配审批，否则拒绝 | 网关执行闸门 |
| 2 | **写入需审批** | 现有 4 个写工具行为不变：缺审批 → `confirmation_required` | `registry.ts:284` |
| 3 | **策略直接 deny** | CEL 命中 deny → 直接拒绝，**不生成审批单** | `policy/engine.ts:294` |
| 4 | **未知副作用不重试** | `sideEffect: unknown` 的工具失败后 `retryable: false` | `workflow/nodes.ts:266` |
| 5 | **远端伪造只读标记** | 远端声明 `readOnly: true`、平台声明 `write` → 生效值是 `write`，**不重试** | §3.4 合并规则 |
| 6 | **审批重放** | 已用过的审批单不能复用（tenant/user/tool/session/traceId/args 任一不符即拒） | `registry.ts:285-299` 已有逐项比对，需补**重放**用例 |

**样例 5 的现成实例**：`chatbi.run_sql`（§2.3）。
它的只读性靠沙箱而非声明 —— 平台注册表应把它登记为
「只读，但**依赖沙箱保证**」，并给沙箱放行写语句时补一条联动测试。

**样例 6 当前没有专门用例** —— 现有比对逻辑存在，但「同一个审批单用两次」
这个场景没有测试兜住。

---

## 7. 风险与回滚

| 风险 | 概率 | 后果 | 缓解 |
|---|---|---|---|
| 新字段默认值不当 → 写操作跳过审批 | **高** | 越权写入 | 默认值一律取**最保守**；`unknown` 永不自动重试 |
| 平台注册表漏登记 → 工具能力被过度收紧 | 中 | 正常功能被拦 | S2 逐个登记；S3 之前不全量生效 |
| 远端元数据与平台声明长期不一致 | 中 | 审计口径分裂 | S1 差异计数必须收敛到 0 才进 S3 |
| 旧字段退役时机不对 → 外部 MCP 客户端崩 | 低 | 集成方报错 | **S4 只退役「判定用途」，字段本身保留** |

**回滚**：S1–S3 全部是**加法**（新增字段 + 新增注册表），
回滚 = 停用注册表、回到 `readOnly` 单一来源，**不需要数据迁移**。
S4 是唯一有不可逆性的步骤，因此把它排在最后并单独评审。

---

## 8. 与其它项的关系

- **B6（双存储迁移）**：平台工具注册表若要落库，其迁移节奏必须并入 B6 的
  `schema_migrations` 体系，**不要**再开一张手工补列的表 —— 那正是 B6 要消灭的模式。
- **C1（知识证据链）**：C1 明确「扩展到其他工具前还需 B5 的副作用与审批分类」，
  所以 B5 必须在 C1 扩展到 `knowledge.*` 之前完成评审。
- **C2（门控契约）**：本文 §3 的三个维度应作为 C2 门控矩阵的「工具权限」列的依据。
