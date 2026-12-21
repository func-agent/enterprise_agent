# 已知红项台账

这份台账记录**当前确实是红的**东西，以及它们为什么红。
目的是让「已知红」变成有出处的记录，而不是每次都从零排查一遍。

## 怎么读这份台账

**状态取值**：

| 状态 | 含义 | 该做什么 |
| --- | --- | --- |
| `open` | 产品缺陷，代码问题，代码可以修 | 排期修复 |
| `blocked` | 环境阻断——代码没错，缺的是凭证 / 依赖服务 / 外部条件 | 先解环境，不要改代码 |
| `待复验` | 历史观测过，但最近一次没有复跑，结论未经本次确认 | 按「复验方式」重跑，再改状态 |
| `resolved` | 已修复并复验变绿 | 标题标记「已归档」，并登记到文末索引；保留证据但不计入开放项 |

**每条 open / blocked / 待复验 项都必须写清**：

1. 首次观测与最近观测的时间、提交与环境
2. **精确命令**（别人照抄就能复现）
3. **实际失败摘要**（贴真实输出，不转述）
4. **根因证据**与**假设**分栏两列——证据是能指向具体文件 / 行号 / 日志的事实，
   假设是还没被证实的那部分。两者混在一起写，就会把猜测当结论传下去。
5. 复验方式

> 这份台账**不替代测试本身**。它只回答「哪些红是已知的、为什么红、修没修」。
> 门禁本身清点见 `docs/guards.md`。

---

## R-01（已归档）—— 控制台审批与流式对话验收失败（模型 Provider 无可用凭证）

| 字段 | 内容 |
| --- | --- |
| **状态** | `resolved` —— Coding Plan OAuth 链路已恢复并完成真实页面验收 |
| **首次观测** | 2026-12-07（`25a9dad` 提交信息记录：approvals 3/6、stream 3/4） |
| **最近观测** | **2026-12-12 02:37Z**（approvals 19/19、stream 18/18；见「首次变绿记录」） |
| **提交** | `25a9dad`（HEAD `25a9dad`） |
| **环境** | 本机全栈：webui 5173 / gateway 8080 / agent-core 8090 / Keycloak 8082 / PG 5432 / Redis 6379 / TEI 6380 |
| **是否本次引入** | 否。`25a9dad` 与 `0b0f936` 的 stash 基线对照已确认两条提交都不引入该失败（见 commit message） |

### 精确命令

```bash
cd /opt/agent
export LD_LIBRARY_PATH=/opt/agent/.cache/chromium-libs

# 两脚本必须顺序跑，不要并发——并发会互相干扰账号与临时数据
node scripts/verify-console-approvals.mjs   # 期望 6 项中 3 项通过
node scripts/verify-console-stream.mjs       # 期望 4 项中 3 项通过

# 服务端证据
tail -f data/logs/gateway.log | grep -E 'Failover|route:chat'
```

### 实际失败摘要（2026-12-08 02:52Z 顺序复跑）

`verify-console-approvals.mjs` —— 通过 3 项，失败 3 项：

```
  ✅ 普通员工 OIDC 登录成功
  ❌ 普通员工对话真实触发生成审批单（需人工确认的写工具） —— status=200
  ❌ 对话页：普通员工只读，无批准/驳回按钮 —— approve=false reject=false readonly=false
  ✅ 审批列表提供分页且每页最多 10 条
  ❌ 验收脚本执行完成 —— locator.waitFor: Timeout 15000ms exceeded.
  ✅ 临时数据兜底清理
```

`verify-console-stream.mjs` —— 通过 3 项，失败 1 项：

```
  ❌ 验收流程未抛异常 —— 对话运行失败：模型服务暂不可用
    当前没有可用的模型 Provider，请联系管理员检查凭证、网络连接与 Failover 配置。
```

### 根因证据与假设

**根因证据**（每条都能定位到具体文件 / 行号 / 日志）：

1. 网关日志 `data/logs/gateway.log`，2026-12-08T02:49:55.549Z–.655Z（approvals 复跑窗口）
   与 02:52:17.579Z–.668Z（stream 复跑窗口）：

   ```json
   {"scope":"gateway:router","message":"Failover 触发","from":"minimax/MiniMax-M3.1-Flash","to":"minimax/MiniMax-M3","reason":"minimax 账号 default 未配置可用凭证"}
   {"scope":"gateway:router","message":"Failover 触发","from":"minimax/MiniMax-M3","to":"deepseek/DeepSeek-chat","reason":"minimax 账号 default 未配置可用凭证"}
   {"scope":"gateway:router","message":"Failover 触发","from":"deepseek/DeepSeek-chat","to":"openai/gpt-4o","reason":"deepseek 账号 default 未配置可用凭证"}
   {"scope":"gateway:router","message":"Failover 触发","from":"openai/gpt-4o","to":"none","reason":"openai 账号 default 未配置可用凭证"}
   {"scope":"gateway:route:chat","message":"所有 Failover 目标均失败：openai 账号 default 未配置可用凭证","model":"smart-model","status":500}
   ```

2. `packages/gateway/src/llm/providers.ts:130-136` —— 凭证三级来源
   （控制台 DB → 环境变量 → OAuth 凭证文件）在本机全部落空：

   ```ts
   resolve(provider: string, staticKey: string, account = 'default'): ResolvedCredential {
     const dynamic = this.dynamic?.(provider, account);   // 优先级 1：控制台 DB
     if (dynamic?.key) return { key: dynamic.key, ... };
     if (staticKey) return { key: staticKey, ... };        // 优先级 2：环境变量
     // 优先级 3：OAuth 凭证文件
   ```

3. `packages/gateway/src/llm/providers.ts:991` —— 没有环境变量 key 时，
   代码会补一个**空 key 的 `default` 账号**，所以账号存在但 key 为空：

   ```ts
   if (!defaultKey) accounts.push({ alias: 'default', apiKey: '' });
   ```

4. `packages/gateway/src/llm/providers.ts:551-553` / `:773-776` —— key 为空即抛
   「账号 default 未配置可用凭证」，与日志文案逐字一致。

5. 数据库实测（2026-12-08）：
   - `provider_credentials` 表**共 1 行**：`minimax-public`（`source=console`，2026-11-25 写入）
   - `provider_definitions` 表**共 1 行**：`minimax-coding`
   - `minimax` / `deepseek` / `openai` **两条表里都没有记录**，环境变量也没有 key

6. `packages/gateway/src/llm/router.ts:43-48` —— `smart-model` 的 failover 链是代码里写死的
   4 个云厂商，**不含** `minimax-public`：

   ```ts
   targets: [
     { provider: 'minimax',  model: 'MiniMax-M3.1-Flash', role: 'primary', weight: 100 },
     { provider: 'minimax',  model: 'MiniMax-M3',         role: 'fallback' },
     { provider: 'deepseek', model: 'DeepSeek-chat',       role: 'fallback' },
     { provider: 'openai',   model: 'gpt-4o',              role: 'fallback' },
   ],
   ```

**假设**（尚未证实，不要当结论用）：

- `minimax-public` 那条已存凭证**是否仍然有效**，本轮**没有验证**——
  验证需要向 `api.minimax.cn` 发一次真实外部请求，按路线图「不能为了填表直接跑生产」的纪律，
  本轮不执行。
- `minimax-public` 的凭证若有效，是否可以把演示环境切到 `minimax-public` 虚拟模型以让这两个脚本变绿——
  这属于**产品配置决策**，不是本台账能单方面定的。

### 失败链条

两个脚本的失败不是 4 个独立问题，是**一条链**：

```
无任何可用凭证
  → /v1/chat/completions 对 smart-model 返回 500
    → stream 脚本：对话运行失败 → 3/4
    → approvals 脚本：①「对话真实触发生成审批单」失败（status=200 但没生成审批单）
                     → ②「普通员工只读，无批准/驳回按钮」失败（审批单不存在，按钮自然不存在）
                     → ③「等待审批单 article 可见」超时
                    → 3/6
```

### 为什么不是产品缺陷

`smart-model` 走的是**云厂商**通道，需要真实凭证；本机只有嵌入用的本地 TEI
（`router.ts:107`，`embedding-model` 用它，不需要凭证）。
「没有配置凭证」是部署状态，不是代码错误。
**但有一个产品层观察**（不是缺陷，是待决策项）：本机唯一有凭证的 `minimax-public`
不在 `smart-model` 的链里，所以即使有可用凭证，默认对话模型也够不着它。

### 复验方式

按上面的「精确命令」顺序跑。判定标准：

| 结果 | 判定 |
| --- | --- |
| approvals 3/6、stream 3/4，且 `gateway.log` 出现 `所有 Failover 目标均失败` | 仍 `blocked`，环境未变 |
| approvals 6/6、stream 4/4 | 转 `resolved`，把记录归档到文末并注明首次变绿时间与提交 |

### 复验记录

**2026-12-08 05:33–05:42Z**（改动 5 项 review 问题后重跑 9 个浏览器验收脚本）：

| 脚本 | 结果 | 判定 |
|---|---|---|
| `verify-console-approvals.mjs` | 通过 3 项 / 失败 3 项 | 与基线一致 → 仍 `blocked` |
| `verify-console-stream.mjs` | 通过 3 项 / 失败 1 项 | 与基线一致 → 仍 `blocked` |
| `verify-console-login.mjs` | 21/21 | ✅ |
| `verify-console-workflows.mjs` | 153/153 | ✅ |
| `verify-console-knowledge.mjs` | 26/26 | ✅ |
| `verify-console-management-pages.mjs` / `model-selector` / `composer-shortcuts` / `user-admin` | 全部通过 | ✅ |

服务端佐证：`data/logs/gateway.log` 在 05:37:14 / 05:40:14 / 05:42:23 连续出现
`所有 Failover 目标均失败：openai 账号 default 未配置可用凭证`（model=`smart-model`，status=500），
与「根因证据」一致 —— **环境未变，不是代码回归**。

**同一根因的第三个受害者**：`scripts/e2e-check.sh`（`npm run e2e`）2026-12-08 实测 **33 通过 / 10 失败**
（基线 31/10；新增的 2 条是存储后端断言，都通过，失败项构成不变），
其中 10 项失败里有 **7 项**属本条（网关返回模型内容 / 平台扩展 / Trace ID / Agent 返回最终答案 /
产生了工具调用 / 记录了迭代轮次 / 生成 trace_id），
另 **3 项**属 R-04（ChatBI 的「返回了 SQL」/「标注了指标口径」/「返回图表规格」）。
修好本条后，`e2e-check.sh` 的失败数应从 10 降到 3（总数会随新增断言变化）。

### 解除阻断的两种方式（都需先确认，未擅自执行）

1. **给 `smart-model` 链上的 provider 配凭证**（控制台写入 → 落 `provider_credentials` 表）。
   需要真实 API key，会产生真实模型调用与费用 —— 需用户确认。
2. **把演示环境的默认模型指向 `minimax-public`**（它已有凭证）。
   需确认该凭证仍有效，且需接受「只走 MiniMax、不再跨厂商 failover」的产品语义变化。

### 首次变绿记录

**2026-12-12T02:37:24Z 首次变绿。**

| 字段 | 内容 |
| --- | --- |
| 需求来源 | 用户确认 Coding Plan 本身可用，要求修复平台模型调用 |
| 根因 | `CredentialResolver.readOAuthToken()` 只读取 `records` 第一条；首条过期或缺令牌时直接返回空凭证，不尝试后续有效记录。MCode 能正常使用 OAuth，平台却报「未配置可用凭证」。控制台另配置过普通按量 Key，真实调用返回 402，不能替代 Coding Plan OAuth |
| 改法 | `packages/gateway/src/llm/providers.ts` 逐条解析并跳过损坏、过期、缺令牌记录，选择第一条有效记录；`smart-model` 在线恢复为内置 `minimax` OAuth 的 M3.1-Flash → M3 路由 |
| 刻意不做 | 不充值、不改 API Key、不放宽涉密出网策略、不修改 MCode 或其凭证文件；不把普通 `minimax-public` 设为缺省 |
| 行为变化 | 平台复用 MCode 维护的 OAuth 活文件，Coding Plan 可用于网关和页面真实对话 |
| 验证 | 新用例先在旧实现 1 红，修复后 `provider-credentials.test.ts` 16/16；构建与类型检查通过；默认全量 96 文件 / 1331 用例通过，2 文件 / 125 用例跳过；真实网关 HTTP 200 返回「连接正常」；审批浏览器 19/19、流式对话浏览器 18/18 |
| 未执行 | 真实 PostgreSQL/Redis 存储契约与 CI；默认全量的 125 项跳过仍在。OAuth 真实刷新未做故障注入，由 MCode 维护活文件；`minimax` 的 `/models` 探测与对话可用性不是同一契约，不能用该探测替代真实对话验收 |
| 状态 | `resolved` |
| 日期 | 2026-12-12 |

---

## R-02（已归档）—— CI 未在 `feat/workflow-v1` 上实际运行过

| 字段 | 内容 |
| --- | --- |
| **状态** | `resolved` |
| **首次观测** | 2026-12-08：push 仅触发 `main`，功能分支没有 CI |
| **变绿记录** | run `47981772125`（head `99fa9f2`）9/9 步全部 success |
| **修复提交** | `120e5b1` 起扩大触发范围并加入 job concurrency；后续提交完成复验 |

验证结论：

- 推送功能分支可以触发 `verify`，不再只是本地配置。
- 同 ref 连续推送时，run `47982335953` 被新 run `47982450635` 取消，`cancel-in-progress` 生效。
- 不同 ref 使用不同的 `ci-${{ github.ref }}` 分组；这是结构保证，未向 `main` 额外推送做隔离实测。
- `workflow_dispatch` 配置已保留；首轮验证使用真实推送，没有为了测试制造空提交。

复验命令：`gh run list --workflow=ci --branch roadMap --limit 5`（分支已于 2026-12-11 改名为 `roadMap`）。

---

## R-03 —— 默认 `npm test` 少跑 125 个真实 PG / Redis 契约用例（静默跳过，非失败）

| 字段 | 内容 |
| --- | --- |
| **状态** | ✅ `resolved`（2026-12-17 结案，见下方「结案记录」） |
| **首次观测** | 2026-12-08（当时 56 项） |
| **最近观测** | 2026-12-17 结案：默认路径改为**自动探测本机 PG/Redis 并显式告警**，不再静默跳过 |
| **环境** | 本机默认路径受影响；CI 已显式提供两个依赖 URL，不受此缺口影响 |

### 精确命令

```bash
cd /opt/agent

npx vitest run 2>&1 | tail -5
# → Test Files  95 passed | 2 skipped (97)
# → Tests  1277 passed + 125 skipped (1402)

WORKFLOW_TEST_POSTGRES_URL='postgres://eap:eap-local-password@127.0.0.1:5432/eap_workflow_test' \
WORKFLOW_TEST_REDIS_URL='redis://127.0.0.1:6379' \
npx vitest run 2>&1 | tail -5
# → Test Files  97 passed (97)
# → Tests  1402 passed (1402)
```

### 根因证据与影响

125 个 skipped 的构成（114 项 PG 契约 + 11 项 Redis 并发端口）：

| 来源 | 数量 | 机制 |
| --- | ---: | --- |
| `tests/workflow-store.test.ts` 的 PostgreSQL 存储契约 | 44 | 缺 `WORKFLOW_TEST_POSTGRES_URL` 时 `describe.skip` |
| `tests/workflow-redis-concurrency.test.ts` | 11 | 缺 `WORKFLOW_TEST_REDIS_URL` 时整套 `describe.skip` |
| `tests/storage-migration.test.ts` 的 PostgreSQL 迁移契约（B6） | 19 | 同上 —— 独立库 `eap_migration_test` |
| `tests/storage-migration-concurrency.test.ts` 的 PostgreSQL 并发契约（B6） | 1 | 同上 —— 独立库 `eap_migration_concurrency_test` |
| `tests/storage-migration-interrupt.test.ts` 的 PostgreSQL 中断契约（B6） | 1 | 同上 —— 独立库 `eap_migration_interrupt_test` |
| `tests/storage-migration-schema.test.ts` 的 PostgreSQL 结构 diff 与 adopt 契约（B6） | 5 | 同上 —— 独立库 `eap_migration_schema_test` |
| `tests/storage-migration-legacy.test.ts` 的 PostgreSQL 旧库升级演练（B6） | 5 | 同上 —— 独立库 `eap_migration_legacy_test` |
| `tests/storage-migration.test.ts` 的 **非 public schema** 契约（B6） | 4 | 同上 —— 独立库 `eap_migration_pg_schema_test` |
| `tests/storage-migration.test.ts` 的 **取锁超时** 契约（B6） | 2 | 同上 —— 独立库 `eap_migration_lock_test` |
| `tests/storage-migration-backup.test.ts` 的 PostgreSQL 备份恢复契约（B6） | 4 | 同上 —— 独立库 `eap_migration_backup_source_test` + `eap_migration_backup_restore_test` |
| `tests/sql-splitting-pg-oracle.test.ts` 的 PostgreSQL 切分差分契约（B6） | 2 | 同上 —— 独立库 `eap_migration_pg_oracle_test` |
| `tests/evidence.test.ts` 的 PostgreSQL 存储契约（C1） | 7 | 同上 —— 独立库 `eap_evidence_test` |
| `tests/master-key-rotation.test.ts` 的 PostgreSQL 轮换契约（C3） | 7 | 同上 —— 独立库 `eap_rotation_test` |
| `tests/mcp-external-identity.test.ts` 的 PostgreSQL jti 契约（C4） | 4 | 同上 —— 独立库 `eap_mcp_assertion_test` |
| `tests/auth-epoch.test.ts` 的 PostgreSQL 存储契约（C5） | 6 | 同上 —— 独立库 `eap_epoch_test` |
| `tests/approval-write-scope.test.ts` 的 PostgreSQL 审批身份范围与 epoch 往返 | 1 | 同上 —— 独立库 `eap_approval_scope_test` |
| `tests/evidence-retention.test.ts` 的 PostgreSQL 证据保留期与清理契约 | 1 | 同上 —— 独立库 `eap_evidence_retention_test` |
| `tests/startup-dependencies.test.ts` 的真实 PG 锁等待 | 1 | 缺 PG URL 时仅该服务端语句预算用例 `describe.skip`；其余 7 项故障测试照常执行 |

114 项 PG 契约覆盖租户隔离、可见范围、版本状态机、软删除、撤权 epoch、审批身份范围、证据记录与保留期清理、主密钥轮换三态判定
MCP 断言的 jti 一次性占用，以及**版本化迁移的两端执行 · 多副本并发 · 中断恢复 · 存量库结构 diff 与接管**契约；
11 项 Redis 契约覆盖分布式并发持有者语义；1 项覆盖真实 `statement_timeout`。
本地默认跑不会验证这些行为，另外 R-05 的 3 个 PG 用例仍会被空跑计为 passed。

CI 的 `.github/workflows/ci.yml` 设置了两个变量并启动对应 service 容器，因此 CI 能跑满 1402 项。
是否增加 `test:full` 或缺变量警告仍是待决策项，不能把本次新增显式 skip 当作该问题已解决。

### 复验与首次变绿记录

跑上面的两条命令：默认应为 125 skipped，显式提供依赖后应为 0。
本条只有在**默认路径不再静默跳过**时才能转 resolved —— **已于 2026-12-17 达成，见下方「结案记录」**。

---

### 结案记录（2026-12-17）

**修法**（不是「加个 `test:full` 就完事」——那仍然允许默认路径悄悄少跑）：

1. `tests/setup.ts` 在**模块加载前探测本机** PG / Redis（连接超时 1.5s，不阻塞）：
   探测到就把 `WORKFLOW_TEST_POSTGRES_URL` / `WORKFLOW_TEST_REDIS_URL` 注入环境变量
   ⇒ **默认路径也会真的执行**这些契约（各测试文件自己派生独立库名，行为与 CI 一致）。
2. 探测不到时打印**醒目告警**（明确说哪些契约被跳过）⇒ 不再是「看不见的绿」。
3. `npm run test:full`（`EAP_REQUIRE_EXTERNAL_DEPS=true`）在缺依赖时**直接失败**
   —— 「这个命令本该跑真实契约」的场景不允许它悄悄变绿。
4. 新增 `tests/no-fake-green.test.ts` 守卫：扫描全部用例文件，禁止「提前 return」式门控（见 R-05）。

**证据（同一命令，只改代码，不带任何环境变量）**：

```bash
cd /opt/agent
npx vitest run tests/workflow-store.test.ts 2>&1 | grep -aE "\[tests\]|Tests "
```

- 修复前：`Tests  48 passed | 44 skipped (92)`（其中 3 项是 R-05 的假绿）
- 修复后：
  ```
  [tests] 已自动启用真实 PostgreSQL 契约：postgres://eap:***@127.0.0.1:5432/eap_workflow_test
  [tests] 已自动启用真实 Redis 契约：redis://127.0.0.1:6379
  Test Files  1 passed (1)
       Tests  106 passed (106)
  ```
  ⇒ **0 skipped**：114 项 PG 契约 + 11 项 Redis 契约在默认路径下**真实执行**。

**默认全量**（`npm test`，本机，2026-12-17）：113 passed / 1607 passed（1603 → 1607 是本轮新增的 4 条防假绿守卫）、**0 skipped**（修复前是 1470 passed + 133 skipped）；耗时 611s（本机 load 3–8，含真实 PG/Redis 契约）

**剩余边界**：探测只覆盖**本机**可达的实例；CI 一直显式提供两个变量（行为不变）。

## R-04 —— ChatBI Text2SQL 通路 400（dbgpt 侧无任何已注册模型）

| 字段 | 内容 |
| --- | --- |
| **状态** | ✅ `resolved`（2026-12-17 结案；范围说明见下方「结案记录」） |
| **首次观测** | 2026-12-08（`scripts/e2e-check.sh` 跑出 10 项失败，其中 3 项属此类） |
| **最近观测** | 2026-12-17：自研 ChatBI 通路端到端跑通（HTTP 200，真实数据） |
| **提交** | 现有 `25a9dad`（问题先于本轮存在） |
| **环境** | 本机全栈；ChatBI 走 `eapheavy-dbgpt` 容器（宿主端口 8097） |
| **与 R-01 的关系** | **不同的失败模式**。R-01 是网关侧凭证缺失导致 500；本条是 dbgpt 侧 **400 Bad Request**，与凭证无关 |

### 精确命令

```bash
cd /opt/agent
source scripts/demo-credentials.sh
PW="$(demo_password_for eap-demo)"
TOKEN=$(curl -s --max-time 20 -X POST \
  "http://127.0.0.1:8082/realms/enterprise/protocol/openid-connect/token" \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  -d 'grant_type=password' -d 'client_id=eap-webui' \
  -d "username=eap-demo" -d "password=$PW" \
  | python3 -c 'import sys,json;print(json.load(sys.stdin).get("access_token",""))')

# 触发 ChatBI
curl -s -X POST "http://127.0.0.1:8080/v1/mcp/call" \
  -H 'content-type: application/json' -H "Authorization: Bearer $TOKEN" \
  -d '{"server_id":"chatbi","tool":"chatbi.query","arguments":{"question":"2024年11月华东区销售额是多少"}}'

# 看 dbgpt 侧注册了哪些模型（关键）
curl -s "http://127.0.0.1:8096/api/controller/models"          # 期望有模型，实际返回 []
curl -s "http://127.0.0.1:8096/api/controller/models?model_name=smart-model%40llm"

# 容器日志
docker logs --tail 30 eapheavy-dbgpt 2>&1 | grep -E "chat/completions|controller/models"
```

### 实际失败摘要

ChatBI 返回（`ok:true` 但内容是错误对象——**外层 ok 与内层 ok 不一致，容易被误判为成功**）：

```json
{"ok":true,
 "content":"{\n  \"ok\": false,\n  \"error\": \"Text2SQL 调用失败：HTTP Error 400: Bad Request\"\n}",
 "structured":{"ok":false,"error":"Text2SQL 调用失败：HTTP Error 400: Bad Request"},
 "trace_id":"trace-1a2539878f8"}
```

dbgpt 容器日志（北京时间）：

```
2026-12-01 08:40:10  HTTP Request: POST http://172.18.0.11:8093/api/worker/generate "HTTP/1.1 200 OK"
2026-12-01 08:40:10  INFO: 127.0.0.1 - "POST /api/v1/chat/completions HTTP/1.1" 200 OK      ← 当时是好的
2026-12-08 10:59:38  HTTP Request: POST http://127.0.0.1:8001/api/worker/generate "HTTP/1.1 200 OK"
2026-12-08 10:59:38  INFO: 127.0.0.1 - "POST /api/v1/chat/completions HTTP/1.1" 400 Bad Request   ← 现在坏的
```

### 根因证据与假设

**根因证据**：

1. **dbgpt 侧一个模型都没注册**：
   ```
   GET http://127.0.0.1:8096/api/controller/models                       → []
   GET http://127.0.0.1:8096/api/controller/models?model_name=smart-model%40llm            → []
   GET http://127.0.0.1:8096/api/controller/models?model_name=smart-model%40llm&healthy_only=true → []
   ```
   带不带 `healthy_only` 都是空数组 —— 说明**不是「模型不健康被过滤掉」，而是根本没注册**。
2. worker 的 `/api/worker/generate` 返回 **200**，而对外的 `/api/v1/chat/completions` 返回 **400** ——
   说明请求在**模型选择阶段**就被拒了，没有走到推理。
3. ChatBI 的 MCP 入口 `8097` 由 `eapheavy-dbgpt` 容器提供，错误文案
   「Text2SQL 调用失败：%s」出自 `deploy/compose/dbgpt/mcp_adapter.py:368`（Python `urllib` 的异常串）。
4. **本仓库的 compose 并不管理这个容器**：`deploy/compose/docker-compose.yml` 里的 `db-gpt` 服务
   名为 `eap-db-gpt`、映射宿主端口 **8099**；运行中的容器叫 **`eapheavy-dbgpt`**、
   映射 **8094/8096/8097**，且 `Up 2 weeks`（未重启）。
   → ChatBI 实际依赖的是**外部遗留的 dbgpt 实例**，它的模型注册不由本仓库配置。

**假设**（未证实，不要当结论）：

- `smart-model@llm` 这个模型注册是由**运行时 API 调用**或某个**未被本仓库纳管的初始化步骤**写入的；
  容器没重启却丢了注册，说明注册可能存在**易失性**（如注册写进了 dbgpt 自己的元数据库并被清理，
  或注册依赖一个已失效的外部进程）。
- 也可能该模型本来就应由本平台在启动时通过 dbgpt 的模型管理 API 注册，
  而**本仓库里没有这一步**（`deploy/compose/dbgpt/mcp_adapter.py` 里只见到调用方，没有注册方）。
  **本轮没有逐一排查完这条路径**，不下结论。

### 影响面

- `scripts/e2e-check.sh` 的 ChatBI 段 3 项断言失败（返回了 SQL / 标注了指标口径 / 返回图表规格）。
- `tests/chatbi-seed.test.ts` **不会因此变红**——它只测「重启不重复 DROP/SEED」的幂等性，
  不碰 Text2SQL 链路。**这正是一个「看不见的盲区」**（已登记进 `docs/guards.md` §三）。
- 控制台的知识库与工作流功能不受影响（走的是本仓库自研的 mcp-hub，不经 dbgpt）。

### 复验方式

跑上面的「精确命令」，判定标准：

| 结果 | 判定 |
| --- | --- |
| `/api/controller/models` 仍返回 `[]`，chatbi 仍 400 | 仍 `open`，无进展 |
| 模型列表非空但 chatbi 仍 400 | 根因下移一层（模型已注册但请求格式或鉴权不匹配） |
| chatbi 返回 `ok:true` 且含 `SELECT` / `口径` / `chart` | 转 `resolved`，记录首次变绿 |

### 首次变绿记录

> 已于 2026-12-17 变绿（自研通路）：`/v1/mcp/call` 的 `chatbi.query` 返回 `ok:true`，
> 正文含生成的 `SELECT`、`口径：下单口径` 与图表规格，聚合值 `sales_amount = 267921.87`。
> 详见下方「结案记录」。

---

### 结案记录（2026-12-17）

**结论**：平台维护的 ChatBI 实现是**自研 mcp-hub 的 TS 通路**（仓库默认 `.env.example:164` 即指向 `chatbi=http://127.0.0.1:8092/mcp`）。
重型栈里的 `eapheavy-dbgpt` 是**可选变体**，它返回 400 的原因是**它自己没注册任何模型**
（`GET /api/controller/models` 返回 `[]`）—— 那是**该变体的部署前置条件**，不是平台代码缺陷。
本机栈此前指向 8097（dbgpt 变体），所以复现出 400。

**处理**：
1. 本机栈切回自研通路（`.env` 的 `MCP_SERVERS` chatbi → 8092；`.env` 不入库）；
2. 第三轮给 ChatBI 加的两个开关显式打开：`CHATBI_ENABLED=true`（注册 chatbi 服务器）、
   `CHATBI_SEED_DEMO=true`（播种演示数据）—— 默认仍是关闭（共享库无租户隔离）。

**端到端复验（真实链路，真实数据）**：

```bash
cd /opt/agent
node /tmp/chatbi-repro.mjs    # 取 demo 令牌 → POST /v1/mcp/call
```

实际输出（截断）：

```
HTTP 200
{"ok":true,"content":"口径：下单口径\nSQL：SELECT SUM(amount) AS sales_amount\nFROM orders\nWHERE order_date >= '2024-11-01'\n  AND order_date < '2024-12-01'\n  AND region = '华东'\n  AND status <> 'refunded'\n列：sales_amount\n\nsales_amount\n267921.87", ... }
```

⇒ 模型生成 SQL → **只读沙箱**执行（`validateReadOnly` + worker 资源上限 + 5s 超时）→ 返回真实聚合值、
口径标注与图表规格。台账里「ChatBI Text2SQL 通路 400」这条**在自研通路上不复现**。

**给运维的说明（写进本条，不另开新条目）**：若要用重型栈的 dbgpt 变体，
需**在 dbgpt 侧注册模型**（`/api/controller/models` 非空）——那是 dbgpt 自己的部署前置条件。

## R-05 —— 3 个 PostgreSQL 用例在默认环境下「假绿」（断言一条都没跑，却报 passed）

| 字段 | 内容 |
| --- | --- |
| **状态** | ✅ `resolved`（2026-12-17 结案，见下方「结案记录」） |
| **首次观测** | 2026-12-08 |
| **最近观测** | 2026-12-17：3 处改为 `it.skipIf`（可见跳过）且默认路径下**真实执行** |
| **提交** | 现有 `25a9dad`（问题先于本轮存在） |
| **环境** | 本机默认路径受影响；CI 已设置 PG URL，这 3 项会真实执行 |
| **与 R-03 的关系** | 同一个根因（缺环境变量），但**更隐蔽**：R-03 是**静默跳过**（至少在计数里看得见），本条是**静默通过**（看不见） |

### 精确命令

```bash
cd /opt/agent

# 同一个文件，只变环境变量
npx vitest run tests/workflow-store.test.ts 2>&1 | grep -E "Tests "
# → Tests  48 passed | 44 skipped (92)

WORKFLOW_TEST_POSTGRES_URL='postgres://eap:eap-local-password@127.0.0.1:5432/eap_workflow_test' \
npx vitest run tests/workflow-store.test.ts 2>&1 | grep -E "Tests "
# → Tests  92 passed (92)
```

### 实际失败摘要

**不失败**——这正是问题所在。

`tests/workflow-store.test.ts` 的「老库补列迁移」段里，3 个 PostgreSQL 用例用的是
**函数体内的提前 return**，而不是 `it.skip`：

- `:2006` `it('PostgreSQL：init() 补列后可以正常写入缺失引用')` → `:2007` `if (!postgresUrl) return;`
- `:2028` `it('PostgreSQL：多副本并发及重复 init() 均成功，幂等约束仍然有效')` → `:2029` `if (!postgresUrl) return;`
- `:2052` `it('PostgreSQL：幂等唯一索引建不上时 init() 必须报错，不能静默吞掉 23505')` → `:2053` `if (!postgresUrl) return;`

注释写着「未提供专用测试库时跳过」——但 vitest 看到的是**一个正常结束的用例**，于是计为 **passed**。
后果：**默认 passed 数字（最新为 681）里，有 3 项是「一条断言都没跑」的绿。**

### 根因证据与假设

**根因证据**：

1. 源码：三处 `if (!postgresUrl) return;`（`:2007` / `:2029` / `:2053`），位于 `it()` 回调体内。
2. 计数对照（2026-12-08 实测，同一文件、只变环境变量）：
   ```
   无 PG：Tests  48 passed | 44 skipped (92)
   有 PG：Tests  92 passed (92)
   ```
   44 → 0 是 `describe.skip` 那一批（可见的 skipped）；
   48 → 92 的差额里，这 3 个 PG 迁移用例在无 PG 时「通过」但断言数为 0。
3. 对照组：`registerContract` 的 PostgreSQL 分支用的是 `describe.skip`（`:143`），
   **同一文件里两种写法并存**——一处把跳过显式化，另一处把跳过伪装成通过。

**补充排查**：

- 已全仓检索 `if (!process.env...)` 以及带 URL / Url / postgres / redis 条件的提前 `return`，
  相同的环境门控空跑模式只命中上述 3 处。这个结论只覆盖所检索的代码形态，不能据此证明
  其他测试一定包含有效断言；R-05 仍需通过修正这 3 处并复验默认 skipped 计数来关闭。

### 复验方式

跑上面的两条命令。除计数外，还应检查**这 3 个用例在无 PG 时实际执行的断言数**：

| 结果 | 判定 |
| --- | --- |
| 无 PG 时这 3 个用例的断言数为 0 | 仍 `open` |
| 无 PG 时这 3 个用例被计为 skipped（而非 passed） | 转 `resolved` |

### 首次变绿记录

> 已于 2026-12-17 结案：3 个 PG 用例改为 `it.skipIf`（**可见**跳过），且默认路径下**真实执行**；
> 另加 `tests/no-fake-green.test.ts` 守卫防止这类「假绿」再出现。CI 触发与并发证据见已归档的 R-02。

---

### 结案记录（2026-12-17）

**修法**：

1. 三处 `if (!ownPgUrl()) return;` 改为 **`it.skipIf(!ownPgUrl())(...)`**
   —— 缺依赖时**可见地**跳过（进 skipped 计数），依赖可用时**真的会跑**。
2. 配合 R-03 的自动探测：本机有 PG 时这三项**直接执行**（不再是「断言数为 0 的绿」）。
3. 新增守卫 `tests/no-fake-green.test.ts`：扫描 `tests` 下所有 `.test.ts`，
   在 `it(...)` / `test(...)` 回调体里禁止「条件含 URL 变量就 return」的门控
   （辅助函数里的提前 return 不算 —— 那是正常业务分支）。

**证据**：

```bash
cd /opt/agent
npx vitest run tests/workflow-store.test.ts 2>&1 | grep -aE "\[tests\]|Tests "
# → [tests] 已自动启用真实 PostgreSQL 契约：postgres://eap:***@127.0.0.1:5432/eap_workflow_test
# → Tests  106 passed (106)      ← 0 skipped，这 3 项在跑
```

**守卫自证**：`tests/no-fake-green.test.ts` 4 条用例全过；把任一 `it.skipIf` 改回
`if (...) return;` 会被守卫扫出来（反向验证见第三十七节交付记录）。

## R-06（已归档）—— CI 自初始提交起就一直是红的（`npm test` 步骤），根因是本地环境比 CI 宽松

| 字段 | 内容 |
| --- | --- |
| **状态** | `resolved` —— `.cache` 由测试自行创建，真实 CI 的 `npm test` 已 success |
| **首次观测** | 2026-11-27（仓库初始提交 `d55751cc` 的 CI run 就是失败的） |
| **最近观测** | 2026-12-08 03:49Z：run `47981772125` 的 `npm test` success；03:26Z 的失败为修复前历史证据 |
| **提交** | 问题先于本轮存在；修复见「修复内容」 |
| **环境** | GitHub Actions / `ubuntu-latest` / node 22 / `postgres:16` + `redis:7-alpine` |

### 精确命令

```bash
# 看这个仓库的 CI 历史（公开仓库，无需 token）
curl -s "https://api.github.com/repos/func-agent/enterprise_agent/actions/runs?per_page=20" \
  | python3 -c "import sys,json;[print(r['head_branch'], r['head_sha'][:8], r.get('conclusion'), r['created_at']) for r in json.load(sys.stdin)['workflow_runs']]"

# 看某次 run 失败在哪一步
curl -s "https://api.github.com/repos/func-agent/enterprise_agent/actions/runs/<run_id>/jobs" \
  | python3 -c "import sys,json;[print(s['name'], s.get('conclusion')) for j in json.load(sys.stdin)['jobs'] for s in j['steps']]"

# 拿失败注解（这个不需要 token，日志需要）
curl -s "https://api.github.com/repos/func-agent/enterprise_agent/check-runs/<check_run_id>/annotations"

# 本地复现「CI 条件」：把 .cache/ 藏起来（它是 gitignore 的，CI 全新 checkout 没有）
cd /opt/agent && mv .cache /tmp/.cache-backup
npx vitest run tests/sandbox.test.ts tests/chatbi-seed.test.ts   # → 2 failed (ENOENT)
mv /tmp/.cache-backup .cache
```

### 实际失败摘要

CI 的 **20 次历史 run（2026-11-27 起）全部失败，且全部卡在同一个步骤 `Run npm test`**——
包括仓库的初始提交 `d55751cc`。也就是说这个仓库的 CI **从来没有绿过**。

失败注解（run `47978764356`）：

```
tests/sandbox.test.ts:61
  SQL worker 资源上限 > 调用方超大 LIMIT 也不能突破 maxRows，空结果仍返回列信息
  Error: ENOENT: no such file or directory, mkdtemp '/home/runner/work/enterprise_agent/enterprise_agent/.cache/sandbox-test-XXXXXX'

tests/chatbi-seed.test.ts:9
  ChatBI 演示数据初始化 > 服务重启保留已有数据，不重复 DROP/SEED
  Error: ENOENT: no such file or directory, mkdtemp '/home/runner/work/enterprise_agent/enterprise_agent/.cache/chatbi-seed-XXXXXX'
```

### 根因证据与假设

**根因证据**：

1. 两个失败用例都调用 `mkdtempSync(join(process.cwd(), '.cache', ...))`
   （`tests/sandbox.test.ts:61`、`tests/chatbi-seed.test.ts:9`）。
   `mkdtemp` **要求父目录已存在**。
2. `.cache/` 在 `.gitignore:17` 里 → **CI 的全新 checkout 里没有这个目录**。
3. 本机**有** `.cache/`（我为了 Chromium 的 `LD_LIBRARY_PATH` 建过），
   所以同一个用例**本地一直绿**——这正是「本地绿、CI 红」的成因。
4. 本地复现：把 `.cache/` 移走再跑这两个文件 →
   ```
   × SQL worker 资源上限 > ... → ENOENT: no such file or directory, mkdtemp '/opt/agent/.cache/sandbox-test-XXXXXX'
   × ChatBI 演示数据初始化 > ... → ENOENT: no such file or directory, mkdtemp '/opt/agent/.cache/chatbi-seed-XXXXXX'
   Test Files  2 failed (2)
   ```
   与 CI 的报错**逐字一致**（只有路径前缀不同）。
5. 排除项（都实测过，均不是原因）：
   - PostgreSQL 版本：本地 `16.16` 与 CI 的 `postgres:16` 同版本；
   - Redis 版本：本地 `7.4.12` 与 CI 的 `redis:7-alpine` 同代；
   - 依赖版本：`redis` npm 包 `6.3.1`，与 `package-lock.json` 一致；
   - 用 `postgres:16` + `redis:7-alpine` 容器（CI 同款镜像）跑全套：**52 文件 / 729 用例全过**——
     只要 `.cache/` 还在就绿。

**假设**：

- 「本地环境比 CI 宽松」这类差异**可能还有别的实例**（例如本地多出来的工具、缓存目录、
  环境变量）。本轮只定位到 `.cache/` 这一处，**没有做全量排查**。
  补法：B1 加一条「在干净 checkout（`git clone` 到临时目录）里跑测试」的 CI 步骤，
  从结构上消除「本地多出来的东西」。

### 影响面

- **CI 作为门禁一直是失效的**：20 次 run 全红，但因为 workflow 只在 `main` 上触发
  （功能分支推送根本不跑，见 A3），且没人盯，红色状态被长期忽略。
- 本地开发的「测试全过」**不能**作为 CI 绿的证据——这正是本条最值得记下的一点。

### 修复内容

两个文件各加一行 `mkdirSync(join(process.cwd(), '.cache'), { recursive: true });`，
让测试自己保证临时目录存在，并在注释里写明「删了这行本地照样绿、CI 才红」。

**红-绿验证**：

| 步骤 | 结果 |
| --- | --- |
| 红：`.cache/` 移走 + 未修复 | `2 failed` — `ENOENT: ... mkdtemp '/opt/agent/.cache/sandbox-test-XXXXXX'`（与 CI 逐字一致） |
| 绿：`.cache/` 仍不存在 + 已修复 | `2 passed (12)`，且 `.cache/` 被测试自己建出来 |
| 绿：全套 + CI 同款容器 | 52 文件 / 729 用例全过 |

### 复验方式

```bash
# 推送后确认 CI 变绿
gh run list --workflow=ci --branch roadMap --limit 3
gh run watch
```

| 结果 | 判定 |
| --- | --- |
| `npm test` 步骤 success，整体 completed/success | 转 `resolved` |
| 仍有失败步骤 | 看新的失败注解，继续登记新条目 |

### 首次变绿记录

> **2026-12-08 已变绿**：run `47981772125`（head_sha `99fa9f2`，2026-12-08T03:49:11Z）
> 第 7 步 `npm test` **success**。本条根因确已消除。
> 该 run 此前那次（`47980538251`）虽已让 `npm test` success，却在第 8 步 `npm audit` 失败（见 R-07），
> **不属本条**。

---

## R-07（已归档）—— `npm audit --omit=dev` 检出 1 个 critical 漏洞（cross-spawn，传递依赖）

| 字段 | 内容 |
| --- | --- |
| **状态** | `resolved` —— 生产依赖已固定到 cross-spawn 7.1.2，CI audit 步骤 success |
| **首次观测** | 2026-12-08 03:39Z（run `47980538251`，第 8 步 `npm audit --omit=dev`） |
| **最近观测** | 2026-12-08 |
| **提交** | 问题先于本轮存在（自初始提交起就在依赖树里） |
| **环境** | GitHub Actions / `ubuntu-latest` / node 22 |

### 为什么现在才暴露

**这 20 次历史 run 全部先死在第 7 步 `npm test`**，第 8 步 `npm audit` **一次都没跑到过**。
是 R-06 的修复让流水线往前走了一步，才把这层暴露出来。

> 这是一条通用教训：**流水线里靠后的步骤可能从来没被执行过**，
> 所以「前一步修好了」不等于「整条流水线是好的」——后面还可能压着别的坑。

### 精确命令

```bash
cd /opt/agent
npm audit --omit=dev --json | python3 -c "
import sys, json
d = json.load(sys.stdin)
print(d['metadata']['vulnerabilities'])
for name, v in d.get('vulnerabilities', {}).items():
    print(name, v.get('severity'), v.get('range'), 'fixAvailable=', v.get('fixAvailable'))
"
npm ls cross-spawn --omit=dev --all
```

### 实际失败摘要

```
cross-spawn  7.0.0 - 7.1.0
Severity: critical
cross-spawn: Command injection on Windows when spawning batch files - https://github.com/advisories/GHSA-ghv9-86vm-4v8m
cross-spawn: Argument injection on Windows via backslashes before a double quote - https://github.com/advisories/GHSA-m6qr-m48x-3xhh
cross-spawn: Command injection on Windows when the command is not a plain program name or path - https://github.com/advisories/GHSA-w3gc-668g-rf8f
1 critical severity vulnerability
```

### 根因证据与假设

**根因证据**：

1. 依赖链（`npm ls cross-spawn --omit=dev --all`）：
   ```
   enterprise-ai-agent-platform@1.0.0
   └─┬ @eap/mcp-hub@1.0.0 -> ./packages/mcp-hub
     └─┬ @modelcontextprotocol/sdk@1.32.2
       └── cross-spawn@7.0.6
   ```
2. 安装版本 `7.0.6` 落在三条公告的受影响区间内（`>=7.0.0 <7.1.0` / `>=7.0.4 <7.1.0` / `>=7.0.0 <7.1.1`），
   修复版本为 **≥ 7.1.1**。
3. 三条公告都是 **Windows 专属**（命令注入 / 参数注入），本平台运行在 Linux——
   **但 CI 的门禁不看平台**，任何 critical 都会让 `npm audit` 退出码非 0、步骤失败。
4. 本仓库**已经用 `overrides` 做安全钉版本**（`decode-uri-component: 0.5.1`、
   `fast-xml-parser: 5.12.1` 都是同类），所以本次沿用同一约定而不是另起机制。

**假设**：

- 三条公告虽为 Windows 专属，但 `cross-spawn` 也被用于本平台运行时的子进程调用，
  升级到 7.1.2 的行为变化（若有）**没有单独验证**——只验证了「全套测试仍全过」。
- `npm audit` 本身**会因网络抖动而失败**：本轮实测连续 3 次调用里，前 2 次报
  `npm error audit endpoint returned an error`（退出码 1），第 3 次才正常返回。
  **这意味着 CI 的第 8 步存在「因端点不可达而假红」的风险**，本条无法区分 CI 那次失败
  到底是真漏洞还是端点抖动。修掉真漏洞后该风险仍在，属 Batch 1 的 B7（生产准入）议题。

### 修复内容

根 `package.json` 的 `overrides` 增加 `"cross-spawn": "7.1.2"`，并用 `npm update cross-spawn`
刷新 lockfile。

**验证**：

| 检查 | 结果 |
| --- | --- |
| `npm ls cross-spawn --omit=dev --all` | `cross-spawn@7.1.2 overridden` |
| `npm ci`（CI 的安装路径） | 退出码 0，815 packages，lockfile 与 package.json 一致 |
| `npm audit --omit=dev` | **found 0 vulnerabilities**（退出码 0） |
| `npx vitest run`（真实 PG + 真实 Redis） | 52 文件 / 729 用例全过 |
| `helm lint deploy/helm` / `helm template eap deploy/helm` | 均退出码 0 |

### 复验方式

```bash
npm audit --omit=dev          # 期望 exit 0 + found 0 vulnerabilities
```

| 结果 | 判定 |
| --- | --- |
| 审计 0 漏洞且流水线全绿 | 转 `resolved` |
| 报 `audit endpoint returned an error` | 端点抖动，不是漏洞问题；按 Batch 1 的 B7 处理（给该步骤加重试或降级为告警） |

### 首次变绿记录

> **2026-12-08 已变绿**：run `47981772125`（head_sha `99fa9f2`，2026-12-08T03:49:11Z）
> 第 8 步 `npm audit --omit=dev` **success**。

---

## R-08（已归档）—— 存储后端「配了 PG 却静默回落 SQLite」

| 字段 | 内容 |
| --- | --- |
| **状态** | `resolved` —— 错配现在**启动直接失败**，且日志与健康接口都报实际引擎 |
| **首次观测** | 2026-12-08（代码复审时发现，不是 CI 跑出来的红） |
| **最近观测** | 2026-12-08 07:27Z（三个服务均实测 exit 1） |
| **提交** | 工作区未提交 |
| **环境** | 本机全栈：webui 5173 / gateway 8080 / agent-core 8090 / PG 5432 / Redis 6379 |

### 为什么登记

这类问题**不会让任何测试变红**，所以它不在 CI 的视野里 ——
但它比红更危险：服务照常启动、健康检查照常返回 ok、数据落到别处，
问题要到跨副本查询对不上时才暴露。

### 根因证据

**根因证据**（每条都能定位到具体文件 / 行号）：

1. 三处服务入口各自内联同一段选择逻辑：
   `packages/gateway/src/context.ts:55`、`packages/agent-core/src/main.ts:38`、
   `packages/mcp-hub/src/main.ts:127`，原文都是
   `config.store.kind === 'postgres' && config.store.postgresUrl ? Pg : Sqlite`。
2. 条件里带了 `&& config.store.postgresUrl` —— **连接串缺失时不是报错，而是静默走 SQLite**。
3. 启动日志打的是**请求值**而不是实际值：
   `packages/gateway/src/context.ts:141` 记 `store: config.store.kind`，
   于是配 `postgres` 但连接串为空时，日志会写 `"store":"postgres"` —— **日志在骗人**。
4. 全仓没有任何地方校验 `POSTGRES_URL` 是否为空（`grep -rn "postgresUrl"` 只有上述选择逻辑与配置读取）。

**假设**（未实测的部分）：

- 本机与 compose 形态下这条路径**实际不可达**（compose 恒注入 `POSTGRES_URL`；
  Helm 的 secret 缺失会让 Pod 起不来）。可达的是根 `.env.example` 里
  `POSTGRES_URL` **默认是注释掉的**那种自建部署，以及本轮把 `STORE_KIND`
  提升为三个服务的正式开关之后的所有新部署面。
- 真实生产里「配了 PG 却漏了连接串」的实际发生率未统计。

### 影响面

- 单副本：数据静默落到本地 SQLite 文件，备份与迁移策略全部失效。
- 多副本：各副本各写各的本地文件 —— 数据分裂，且**没有任何外部信号**。
- 诊断：启动日志与 `/healthz` 都无法看出实际跑的是 SQLite（修复前的 `/healthz` 根本没有存储字段）。

### 修复内容

1. 新增 `packages/platform-core/src/store/factory.ts` 的 `createMetadataStore()`：
   `STORE_KIND=postgres` 且 `POSTGRES_URL` 为空时**抛错**；三个服务入口全部改用它，
   守卫只写一次。
2. `MetadataStore` 接口新增 `readonly kind: 'sqlite' | 'postgres'`，
   报**实际**引擎；启动日志改打 `store.kind`（网关 / Agent Core / MCP Hub 三处）。
3. `/healthz` 新增 `eap.store = { configured, backend }`，与 `eap.cache` 同一套
   「请求值 vs 实际值」口径。
4. `tests/store-backend.test.ts` 守卫行为（错配抛错、后端选对）
   **与源码结构**（三个入口必须走工厂、旧的内联写法不得复活）。

### 验证

| 检查 | 结果 |
| --- | --- |
| `STORE_KIND=postgres POSTGRES_URL= node packages/gateway/dist/main.js` | **exit 1** + 明确报错（三个服务均实测） |
| `GET /healthz` | `eap.store = { configured: "postgres", backend: "postgres" }` |
| 三个服务的启动日志 | 一致为 `"store":"postgres"`（实际值，非请求值） |
| `npx vitest run`（真实 PG + 真实 Redis） | 61 文件 / 819 用例全过 |
| `scripts/e2e-check.sh` | 新增 2 条存储后端断言均通过 |

### 复验方式

**已固化为可复用探针**：`scripts/probe-startup-failure.mjs`（2026-12-08 新增，已进 CI）。
它把「必须失败即退出」与「可降级继续」两类语义都钉住，5 项断言：

```bash
cd /opt/agent
npm run build                     # 探针跑的是 dist 产物
node scripts/probe-startup-failure.mjs
```

| 探针 | 覆盖 | 期望 |
|---|---|---|
| P1 ×3 | 网关 / Agent Core / MCP Hub：`STORE_KIND=postgres` 且 `POSTGRES_URL` 为空 | 三个服务都**非零退出**且输出含 `POSTGRES_URL` |
| P2 | PG 指向不可达黑洞地址 | 在建连预算内失败退出（不挂死） |
| P3 | Redis 不可达 | 网关**降级为进程内缓存并继续运行**，`/healthz` 报 `cache=memory/degraded` |

**反向验证已实测**：临时把 `packages/platform-core/dist/store/factory.js` 里的抛错分支去掉
（模拟守卫被拆掉）→ P1 三项立刻变红、探针退出码 1；还原后 5/5 转绿。

手动单点复验：

```bash
cd /opt/agent
# 红：错配必须启动失败
STORE_KIND=postgres POSTGRES_URL= node packages/gateway/dist/main.js; echo "exit=$?"
# 绿：健康接口必须报出实际引擎
curl -s http://127.0.0.1:8080/healthz | python3 -c "import sys,json;print(json.load(sys.stdin)['eap']['store'])"
```

| 结果 | 判定 |
| --- | --- |
| 错配时 exit 1 且报 `STORE_KIND=postgres 但 POSTGRES_URL 为空` | 保持 `resolved` |
| 错配时服务照常启动 | 守卫被绕过，重新打开本条 |

---

## R-09（已归档）—— 守卫断言了「按设计不入库」的文件，本地绿 / CI 红

| 字段 | 内容 |
| --- | --- |
| **状态** | `resolved` —— 断言改为「`AGENTS.local.md` 被 `.gitignore` 排除」，不再断言它存在 |
| **首次观测** | 2026-12-08 12:13Z（CI run `48057687155` 的 `npm test` 步失败，**由 CI 跑出来的红**） |
| **最近观测** | 2026-12-08 12:19Z（真干净 checkout 里全量 61 文件 / 819 用例全过） |
| **提交** | 见「修复内容」 |
| **环境** | 本机全栈：webui 5173 / gateway 8080 / agent-core 8090 / PG 5432 / Redis 6379 |

### 为什么登记

这是 **G-9 盲区（「本地环境比 CI 宽松」）的第二次犯案**，第一次是 R-06。
两次的形态不同，但根子一样：**有一条判据只在开发机上成立**。

R-06 是「测试依赖了 gitignore 的 `.cache/`」；
R-09 是「守卫断言了 gitignore 的 `AGENTS.local.md`」。
**凡是把「开发机上有什么」当成「仓库里有什么」的判据，都会在 CI 上翻车。**

### 根因证据

**根因证据**（每条都能定位到具体文件 / 行号）：

1. `tests/agents-doc.test.ts`（修复前）断言
   `expect(existsSync(repo('AGENTS.local.md'))).toBe(true)`。
2. 但 `AGENTS.local.md` 是 B3 **按设计不入库**的本机专属文件，
   已被写进 `.gitignore`（`AGENTS.md` 的本机信息分层）。
3. 于是：**开发机上它存在 → 守卫绿；CI 的干净 checkout 里它不存在 → 守卫红**。
4. 同一文件里还有第二条判据（`AGENTS.md` 引用的每个路径都存在）
   把 `AGENTS.local.md` 也算进去了 —— 同样只在本地成立。
5. 本地全量测试跑的是**开发机的工作区**，所以本地永远绿 —— 这正是它没被本地发现的原因。

**假设**（未实测的部分）：

- 本轮只发现这一处。本地全量绿 + CI 红，说明**可能还有别的「只在开发机成立」的判据**，
  只是恰好没被本轮触及（见「未闭合」）。

### 影响面

- 本地：全绿，看不出任何问题。
- CI：`npm test` 红 → **后面 3 个 step 全部 skipped**
  （故障注入探针、`npm audit`、`helm lint` 都没跑）。
  这是 G-10 记的那条教训的又一次实例：**一个步骤红了，靠后的步骤根本没执行**。

### 修复内容

1. 断言改为「`AGENTS.local.md` **被 `.gitignore` 排除**」——
   这才是真正该守的性质（它**不该**入库），而不是「它存在」（那是机器属性）。
2. 路径存在性检查里**显式排除**本地专属文件，并把这个排除写成
   常量 `LOCAL_ONLY_PATHS` + 注释说明为什么。
3. **用真干净 checkout 复跑全量**验证：`git clone` 到临时目录
   （不含 `.cache/`、`data/`、`AGENTS.local.md`）→ 61 文件 / 819 用例全过。
4. **新增第 5 条形态守卫**（`tests/agents-doc.test.ts`）：
   扫全部 `tests/*.test.ts`，任何**断言了被 `.gitignore` 排除的路径存在**的写法
   都会被判为违规。
   —— 这条守卫不依赖任何具体文件名，**同类写法再出现一次就会被抓住**，
   而不是等下一次 CI 红了才知道。

   | 盲区 | 说明 |
   | --- | --- |
   | 变量拼装的写法无法静态判定 | 只认字面量形式 `existsSync(repo('…'))`；写成 `existsSync(repo(p))` 抓不到 |
   | `git check-ignore` 依赖仓库根 | 守卫只在仓库内运行（CI 与本地都满足） |
   | 只扫 `tests/` 顶层 | `tests/**` 的子目录本轮不存在，将来新增需扩 `listTestFiles()` |

### 复验方式

```bash
# 真干净 checkout（复现 CI 的环境）
rm -rf /tmp/clean && git clone --depth 1 --branch roadMap file:///opt/agent /tmp/clean
cd /tmp/clean && ln -s /opt/agent/node_modules node_modules
WORKFLOW_TEST_POSTGRES_URL='postgres://eap:eap-local-password@127.0.0.1:5432/eap_workflow_test' \
WORKFLOW_TEST_REDIS_URL='redis://127.0.0.1:6379' npx vitest run
```

| 结果 | 判定 |
| --- | --- |
| 干净 checkout 里全量通过 | 保持 `resolved` |
| 干净 checkout 里仍有失败 | 说明还有「只在开发机成立」的判据，本条重开 |

### 未闭合

- **G-9 的结构性补法仍未做**：CI 里没有「`git clone` 到临时目录再 `npm ci && npm test`」这一步。
  本轮是**人工**做了干净 checkout 复跑才发现的 ——
  下一次可能还是靠人工。已在 `docs/guards.md` G-9 记明。
- **形态守卫的盲区见上表**：变量拼装的 `existsSync(repo(p))` 形式仍能绕过它。
  这条盲区**写在文件顶部**，不是靠「守卫足够好」的自满掩盖过去的。

---

## R-10（已归档）—— 判据用「固定 100ms」同步进程状态，本地绿 / CI 红

| 字段 | 内容 |
| --- | --- |
| **状态** | `resolved` —— 改成轮询到状态成立为止，并补上「慢机器」确定性用例与形态守卫 |
| **首次观测** | 2026-12-08 12:51Z（CI run `48063633965`（SHA `6f84d8b`）的 `npm test` 步失败） |
| **最近观测** | 2026-12-08 13:12Z（本机全量通过；反向验证：把同步方式改回固定等待 → 守卫与用例同时变红） |
| **提交** | 见「修复内容」 |
| **环境** | CI：ubuntu-latest / Node 22 / PG 16 + Redis 7；本机：Node 24.22.3 |

### 为什么登记

R-09 修好后 CI **仍然红**在同一个 step（`npm test`）——
这说明「本地绿 / CI 红」不是一次性的意外，而是**一类判据缺陷**：
**判据只在某个环境下成立**。

R-09 的轴是「开发机上有、干净 checkout 里没有」；
R-10 的轴是「**开发机够快、CI runner 不够快**」。

### 根因证据

**怎么拿到 CI 的失败详情**（本次新发现，值得记住）：

GitHub 的 **check-run annotations API 匿名可读**（公开仓库不需要 admin）：

```bash
curl -s "https://api.github.com/repos/func-agent/enterprise_agent/check-runs/<check_run_id>/annotations"
```

它直接给出失败断言的**文件、行号与断言文本**。
（日志下载 `/actions/jobs/<id>/logs` 仍需 admin，本机拿到的是 403。）

本次它给出的内容是：

```
tests/start-all.test.ts 80 | tests/start-all.test.ts > start-all 启动就绪契约
  > 带空格的进程名也不能掩盖僵尸状态 | AssertionError: expected +0 to be 1
```

**根因证据**（每条都能定位到具体文件 / 行号）：

1. `tests/start-all.test.ts`（修复前）用一个**固定 100ms 的等待**去同步
   「子进程从启动到变成僵尸」这件**由机器速度决定**的事：
   ```ts
   await new Promise((resolve) => setTimeout(resolve, 100));
   const result = shell(dir, file, `process_alive ${pid}`);
   expect(result.status).toBe(1);   // 期望「是僵尸」
   ```
2. 若 100ms 还没到，子进程状态是 `S`（还在跑），
   `scripts/start-all.sh` 的 `process_alive`（`:105-114`）**正确地**判定它「还活着」→ 返回 0。
3. 断言期望 1、实得 0 → 红。**与 CI 报告的 `expected +0 to be 1` 完全一致。**
4. **实测「变僵尸」要多久**（本机 12 次采样，`/proc/<pid>/stat` 轮询到状态为 `Z`）：
   **84ms – 215ms**，其中 **8/12 次超过 100ms**。
   也就是说：**这条判据在本机就已经是概率性翻车**（只是刚好这次采样都过了），
   在更慢的 CI runner 上是**大概率翻车**。

**假设**（未实测的部分）：

- 本轮只发现这一处「用固定等待同步系统状态」的判据。
  其余测试里的固定等待（如 `tests/workflow-api.test.ts:587` 的 1100ms）
  **同步的是本进程内的定时器**，不依赖机器速度，暂不判定为同类缺陷。

### 影响面

- 本地：多数时候绿，**偶尔翻车**（低于 100ms 的那次采样窗口刚好够）。
- CI：`npm test` 红 → **后面 3 个 step 全部 skipped**
  （故障注入探针、`npm audit`、`helm lint` 都没跑）—— G-10 的又一次实例。

### 修复内容

1. **判据改成轮询**：新增 `waitForZombie(pid)`，轮询 `/proc/<pid>/stat` 的状态位，
   直到状态为 `Z` / `X`（或超时）。机器快慢**不再影响结论**。
2. **补上确定性用例**：新增「慢机器上子进程还没退出，僵尸判据也必须成立」——
   子进程退出前多睡 1 秒，模拟比开发机慢的 CI runner。
   **旧写法在这条用例上必然变红**（反向验证已实测，见下）。
3. **补上判据的另一面**：新增「真正活着的进程必须判为存活」与
   「不存在的 pid 必须判为不存活」——
   避免「僵尸判为不存活」是因为**什么都判不存活**。
4. **新增形态守卫** `tests/timing-guards.test.ts`：
   凡观察进程状态的测试，不得用「固定时长的等待」同步状态变化（阈值 50ms，
   轮询间隔 10ms 不算违规）。已知盲区写在文件顶部。
5. **顺带补上 `tests/start-all.test.ts` 缺的判据自检**：
   「少一个 MCP 端口预检时，计数判据必须变红」——
   该文件此前在 `docs/guards.md` §二 记为 ❌，现可升为 ✅。

### 反向验证（红-绿闭环）

| 注入的缺陷 | 实测结果 |
| --- | --- |
| 把 `waitForZombie(pid)` 换回「等固定 100ms」 | ❌ 变红：`expected [ 'Z', 'X' ] to include 'S'`（与 CI 的失败形态一致） |
| 换回旧文件后跑新的形态守卫 | ❌ 变红，并指名：`tests/start-all.test.ts → 第 78 行：固定等待 100ms 之后立刻观察进程状态` |
| 恢复修复版 | ✅ 全绿 |

### 复验方式

```bash
npx vitest run tests/start-all.test.ts tests/timing-guards.test.ts
```

| 结果 | 判定 |
| --- | --- |
| 两个文件都通过 | 保持 `resolved` |
| 慢机器那条用例变红 | 说明同步方式又被改回固定等待，本条重开 |

### 未闭合

- **形态守卫的阈值是启发式的**（50ms）：低于 50ms 的一次性同步等待抓不到，
  ≥50ms 的轮询间隔会被误伤。盲区写在 `tests/timing-guards.test.ts` 文件顶部。
- **CI 里没有「让机器变慢」的步骤** —— 慢机器的情形目前只在测试内部用
  「子进程多睡 1 秒」模拟，**真实的 CI runner 速度差异没有被门禁覆盖**。

---

## 已归档索引

> 已解决项在标题中标记「已归档」，保留原 ID 和证据，不计入开放项。

- R-01：Coding Plan OAuth 只读首条记录导致平台误判无凭证 —— 有效记录选择已修复，真实网关与浏览器验收变绿。
- R-02：功能分支 CI 触发与同 ref 并发取消 —— run `47981772125` 首次全绿，后续完成取消语义验证。
- R-06：干净 checkout 缺 `.cache` 导致测试失败 —— 测试自行创建目录，CI `npm test` 已 success。
- R-07：cross-spawn critical 漏洞 —— 固定 7.1.2，CI `npm audit --omit=dev` 已 success。
- R-08：存储后端静默回落 SQLite —— 收敛到统一工厂，错配启动失败，日志与 `/healthz` 报实际引擎。
- R-09：守卫断言了按设计不入库的 `AGENTS.local.md` —— 本地绿 / CI 红（run `48057687155`），
  改为断言「被 `.gitignore` 排除」，并用真干净 checkout 复跑全量验证。
- R-10：判据用「固定 100ms」同步子进程变僵尸 —— 本地绿 / CI 红（run `48063633965`），
  改为轮询到状态成立为止，并补「慢机器」确定性用例与形态守卫。

## 相关文档

- 门禁清点（哪些检查真的在挡合入、各自盲区）→ `docs/guards.md`
- 界面整改的「刻意不做 / 未执行」逐条记录 → `docs/ui-consistency-fixes.md`
- Batch 0/1/2 的执行顺序与验收门槛 → `docs/implementation-roadmap.md`
