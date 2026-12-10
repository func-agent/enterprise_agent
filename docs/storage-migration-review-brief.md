# 迁移器评审简报（B6 · 一页纸）

> **这份文件是给评审人看的**，不是给实现者看的。
> 目标：**10 分钟**读懂「这是什么、现在什么状态、要你拍板什么、哪些没做、为什么」。
> 想知道细节 → [设计稿 §10](storage-migration-design.md)（现状地图 / 独立复核记录 / 已知边界）
> 与 [路线图 B6 节](implementation-roadmap.md)（每一批的方案、交付记录、反向验证）。

---

## 1. 一句话

把「启动时偷偷改表结构」换成「**有版本记录的、可判定成败的、可演练的**迁移器」。
**它现在还没有接线** —— 现有 `init()` 行为**逐字未变**，生产路径一行没动。

## 2. 要你拍板的**三件事**

| # | 决策点 | 为什么需要你拍板 | 不拍板的后果 |
|---|---|---|---|
| **D1** | **迁移器要不要在启动时自动跑？** 还是只提供命令、由发布流程显式调用？ | 路线图原话「未评审不进入 C7」。自动跑 = 第一个接上去的就是**真实用户的库** | 迁移器继续**闲置**（现在的状态） |
| **D2** | **`dataSafety` 声明要不要成为**发布包的**硬要求**？ | 这条**契约**会写进每个迁移文件，不做则「改数据的迁移悄悄进包」无人拦 | 新迁移**不能**统一写法；backfill 类迁移**不可控** |
| **D3** | **adopt（存量库接管）**只允许「结构**完全**符合才登记」，还是允许「部分符合 → 人工修补后再登记」？ | 现在的实现是**完全符合才登记，不符合就出报告并拒绝**（**绝不自动改**）。放宽 = 引入自动改库的风险 | 维持现状：**只登记、不自动改** |

## 3. 现在**已经**做到的（都有可复现的证据）

| 能力 | 证据 | 状态 |
|---|---|---|
| 两端（SQLite / PostgreSQL）一致的迁移执行器 | `packages/platform-core/src/store/migrations/`（19 文件 / 3315 行） | ✅ |
| **8 类失败模式**全部**显式失败**（不静默跳过） | `missing_file` · `unknown_local_version` · `missing_version` · `checksum_mismatch` · `invalid_manifest` · `adopt_rejected` · `execution_failed` · `lock_timeout` | ✅ |
| **版本记录**（`schema_migrations`）+ checksum 覆盖**两端**脚本 | `checksum.ts` | ✅ |
| **V1 是冻结快照**（生成脚本**拒绝覆盖**已存在的 V1） | `scripts/gen-migration-baseline.mjs` + `migration-baseline.test.ts` | ✅ |
| 存量库接管：**只读 diff → 完全符合才登记 → 不符合出报告** | `schema/adopt.ts` · 25 用例 | ✅ |
| 多副本并发（互斥 + **取锁有上限**） | `storage-migration-concurrency.test.ts` | ✅ |
| 中断与恢复（4 个演练，含 `kill -9`） | `storage-migration-interrupt.test.ts` | ✅ |
| 旧库升级演练（用**现有 `init()`** 造出的库跑接管） | `storage-migration-legacy.test.ts`（两端） | ✅ |
| **真实备份 + 恢复演练**（备份 → 灾难 → 恢复 → 迁移器行为正确） | `storage-migration-backup.test.ts` | ✅ |
| 改数据的迁移**必须显式声明 `dataSafety`**（守卫**不依赖切分器的语句边界**） | `plan.ts` 的 `definitionChangesData()` | ✅ |
| 认引号的**语句切分器**（带触发器函数 / 带分号字符串的迁移能写了） | `driver.ts` 的 `splitSqlStatements()` + `sql-lex.ts`（**共用词法**） | ✅ |

**可验证的规模**：**83 个测试文件 / 1260 用例全绿**（真实 PG / Redis，0 skipped）；
迁移相关 **9 个测试文件 / 143 条用例**；**42 组反向验证**
（每组都「注入缺陷 → 实测变红 → 改回转绿」才算完）。

## 4. **明确不做**的（以及为什么）—— 评审时不必反复问

| 不做什么 | 为什么 | 代价 |
|---|---|---|
| **不接线**到任何启动路径 | 路线图原话「未评审不进入 C7」 | 迁移器现在**不产生任何效果** |
| **不**自动修补存量库的漂移 | 「自动改库」是最危险的失败方向 | 不符合就得**人工**处理 |
| **不做完整结构交叉校验** | 要建影子库（PG 一次 8–10 秒），且会把「多出来的无关对象」算成不一致 → **误拒** | 漏掉「对象改名」这类漂移 |
| **不做 CHECK 约束比对** | 同引擎可比，但**误拒的代价 > 漏报** | CHECK 漂移查不出 |
| **不**验证 `dataSafety` 声明**是否属实** | 工具**判不出**一条 backfill 到底幂不幂等 | 那是**写迁移的人**的责任 |
| **不**做增量备份 / PITR / 备份窗口 | 属**运维**，不属迁移器 | — |
| **不**支持 MySQL 语法（`#` 注释、反引号） | 本仓只支持 SQLite 与 PostgreSQL | — |

## 5. 已知风险 / 边界（按严重度）

| 严重度 | 风险 | 现状 |
|---|---|---|
| 中 | **改形态的迁移**（`ADD CONSTRAINT` / `DROP COLUMN` / `ALTER COLUMN TYPE` / `RENAME`）**检测不出** | 重跑会**报错**（吵但安全），**不是静默损坏** |
| 中 | 一条**已应用**的迁移，它的 `dataSafety` 声明可被**静默翻转**而查不出来 | 工具**不验证**声明是否属实（§4 已写明） |
| 中 | 动态 SQL（`EXECUTE 'UPDATE …'`）**漏判** | 与本模块其它提取器同一口径：**认不到就当没有证据** |
| 低 | PG 接管时**影子库在锁内构建**（实测 3.9 秒）→ 锁被按住近 4 秒 | `PG_LOCK_TIMEOUT_MS` 默认 30 秒，够用但余量不大；挪出锁外是**设计变更**，另起一批 |
| 低 | **真实生产库的非标准漂移**未覆盖 | 那是「脱敏旧库副本」的事（**外部条件**） |
| 低 | 「解锁失败 → 销毁连接」那条路径**没有端到端测试** | 触发条件**无法稳定复现** |

## 6. 进入 C7 的**入口条件**（设计稿 §10，8 项，5 ✅ / 3 ❌）

| # | 条件 | 状态 |
|---|---|---|
| 1 | 迁移文件目录结构与**清单格式**定稿 | ✅ |
| 2 | §9 测试矩阵的 **11 个场景**全部有可执行测试 | ✅ 11/11 |
| 3 | §6 的 **4 个中断/篡改演练**各做一遍并留记录 | ✅ 4/4 |
| 4 | 一次**真实的**备份 + 恢复演练记录 | ✅ |
| 5 | **旧库升级演练**（用现有 `init()` 造的库跑接管） | ✅ |
| 6 | **本文评审通过** | ❌ **你的动作** |
| 7 | **脱敏的旧库副本** | ❌ **外部条件**（需要真实生产库） |
| 8 | 接线时把 `MigrationPlan.requiresManualCare` **暴露出来** | ❌ 等接线（**第 4 条**的信号，靠它传出去） |

## 7. 怎么自己验（10 分钟）

```bash
# ① 全量（需要真实 PG / Redis）
WORKFLOW_TEST_POSTGRES_URL='postgres://<user>:<pass>@127.0.0.1:5432/eap_workflow_test' \
WORKFLOW_TEST_REDIS_URL='redis://127.0.0.1:6379' \
npx vitest run

# ② 只看迁移器这 9 个文件（9 文件 / 143 用例）
WORKFLOW_TEST_POSTGRES_URL='postgres://<user>:<pass>@127.0.0.1:5432/eap_workflow_test' \
npx vitest run tests/storage-migration.test.ts tests/storage-migration-schema.test.ts \
  tests/storage-migration-concurrency.test.ts tests/storage-migration-interrupt.test.ts \
  tests/storage-migration-legacy.test.ts tests/storage-migration-backup.test.ts \
  tests/migration-baseline.test.ts tests/sql-statement-splitting.test.ts \
  tests/sql-splitting-pg-oracle.test.ts

# ③ 门禁登记表与磁盘逐个核对（应为零遗漏）
grep -o '^| `tests/[^`]*`' docs/guards.md | sort -u | wc -l   # 登记的 → 83
ls tests/*.test.ts | wc -l                                  # 磁盘上的 → 83
comm -13 \
  <(grep -o '^| `tests/[^`]*`' docs/guards.md | tr -d '|` ' | sort -u) \
  <(ls tests/*.test.ts | sort -u)                            # 未登记的 → 空
```

> ⚠ **每个测试文件用独立数据库**；共用会互相 DROP 表。
> ⚠ 迁移测试**刻意从源码路径导入**（不走 `dist`），所以改源码后**不必** `tsc -b`；
> 但导入 `@eap/platform-core` 包根的测试**必须**先 `npx tsc -b packages/platform-core`，否则会**假绿**。

## 8. 怎么找到「哪些地方曾经是错的」

- **四轮独立复核**的记录：设计稿 §10.5（第一轮）、§10.8（第三轮）、§10.9（第四轮）+ 路线图 B6「第九批」（第二轮）。
  前两轮各找出 **5 个真缺陷**，第三轮 **7 条**、第四轮 **10 条**（含一条**静默的数据安全绕过**）—— **全部已修并留痕**。
- 每一批都有 **9 字段交付记录**（需求来源 / 根因 / 改法 / **刻意不做** / 行为变化 / 验证 / **未执行** / 状态 / 日期），
  在路线图 B6 节里（已 **15** 批）。
- **自曝的问题**也写在里面：本批里我自己写错过三处（`requiresManualCare` 的口径、
  「`MERGE` 没认」的说法、advisory lock 的作用域），**都是被复核或实测纠正的**。

## 9. 一句话总结

> 迁移器**能做事了**，但**故意还没接上**。
> 它能**判定成败**（8 类失败显式失败）、**演练过**（备份恢复 / 中断 / 并发 / 旧库升级）、
> **被独立复核过三轮**（每轮都找出真缺陷并修掉）。
> 剩下的只有两件事：**你评审**，以及**一份真实生产库的脱敏副本**。
