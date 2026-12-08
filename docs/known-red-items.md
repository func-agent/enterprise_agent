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
| `resolved` | 已修复并复验变绿 | **归档到文末**，不要继续占据开放列表 |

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

## R-01 —— 控制台审批与流式对话验收失败（模型 Provider 无可用凭证）

| 字段 | 内容 |
| --- | --- |
| **状态** | `blocked` —— 环境阻断，非产品代码缺陷 |
| **首次观测** | 2026-12-07（`25a9dad` 提交信息记录：approvals 3/6、stream 3/4） |
| **最近观测** | **2026-12-08 02:49–02:52Z**（本次顺序复跑，见「复验记录」） |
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

**同一根因的第三个受害者**：`scripts/e2e-check.sh`（`npm run e2e`）2026-12-08 实测 **31 通过 / 10 失败**，
其中 10 项失败里有 **7 项**属本条（网关返回模型内容 / 平台扩展 / Trace ID / Agent 返回最终答案 /
产生了工具调用 / 记录了迭代轮次 / 生成 trace_id），
另 **3 项**属 R-04（ChatBI 的「返回了 SQL」/「标注了指标口径」/「返回图表规格」）。
修好本条后，`e2e-check.sh` 的失败数应从 10 降到 3。

### 解除阻断的两种方式（都需先确认，未擅自执行）

1. **给 `smart-model` 链上的 provider 配凭证**（控制台写入 → 落 `provider_credentials` 表）。
   需要真实 API key，会产生真实模型调用与费用 —— 需用户确认。
2. **把演示环境的默认模型指向 `minimax-public`**（它已有凭证）。
   需确认该凭证仍有效，且需接受「只走 MiniMax、不再跨厂商 failover」的产品语义变化。

### 首次变绿记录

> 尚未变绿。首次变绿后在此行追加：时间 / 提交 / 命令 / 输出摘要，
> 并把条目从开放列表移到「已归档」。

---

## R-02 —— CI 未在 `feat/workflow-v1` 上实际运行过

| 字段 | 内容 |
| --- | --- |
| **状态** | `resolved`（触发范围与 concurrency 取消语义均已验证；跨 ref 隔离为结构保证、未实测） |
| **首次观测** | 2026-12-08（A3 改造前的现状：`.github/workflows/ci.yml` 的 `push.branches` 只有 `[main]`，功能分支推送完全不触发） |
| **最近观测** | 2026-12-08，A3 已改工作流文件，**但工作流尚未推送，因此没有真实运行结果** |
| **提交** | 待提交（A3 改动目前只在工作区） |
| **环境** | GitHub Actions / `ubuntu-latest` |

### 精确命令

```bash
# 1. 推送后确认触发
git push origin feat/workflow-v1
gh run list --workflow=ci --branch feat/workflow-v1 --limit 5

# 2. 手动触发（workflow_dispatch，A3 已加上）
gh workflow run ci --ref feat/workflow-v1
gh run watch

# 3. 并发语义验证：连续触发同一 ref 两次
gh workflow run ci --ref feat/workflow-v1 && sleep 5 && gh workflow run ci --ref feat/workflow-v1
gh run list --workflow=ci --branch feat/workflow-v1 --limit 5   # 期望：前一次 cancelled，后一次 completed
```

### 实际失败摘要

**尚无运行结果**——工作流文件尚未推送到远端，Actions 端没有任何 run。
这是「没跑过」，不是「跑挂了」。

### 根因证据与假设

**根因证据**：

1. 改动前 `.github/workflows/ci.yml` 的 `on.push.branches` 只有 `[main]` —— 功能分支推送不触发，
   已通过 `git log` + workflow 文件内容确认。
2. A3 改动已落在工作区：`branches: [main, 'feat/**']` + `workflow_dispatch` +
   `jobs.verify.concurrency`（本地 YAML 解析与结构校验通过）。

**假设**：

- GitHub Actions 是否真的按预期触发、Postgres / Redis service 容器能否在 runner 上正常起来、
  `npm run build` 在 runner 的默认堆限制下会不会 OOM —— **都还没验证过**。
  路线图 §A3 的风险条目明确写了「不要无依据加入固定 8 GB Node 堆」，
  所以本次**没有**加 `NODE_OPTIONS`；如果 CI 真在 runner 上 OOM，
  再按真实失败信息调整，而不是提前拍一个数。

### 复验方式

推送后跑上面的命令，判定标准：

| 结果 | 判定 |
| --- | --- |
| `feat/workflow-v1` 上出现 `verify` 且 `completed` 成功 | 转 `resolved` |
| 同 ref 连续两次触发，前一次 `cancelled`、后一次 `completed` | concurrency 语义验证通过 |
| 另一个分支（如 `main`）的运行不受影响 | 分组隔离验证通过 |
| 无 run 记录 | 触发配置未生效，回查 `on.push.branches` 写法 |

### 首次变绿记录

> 尚未变绿。

---

## R-03 —— 默认 `npm test` 少跑 55 个真实 PG / Redis 契约用例（静默跳过，非失败）

| 字段 | 内容 |
| --- | --- |
| **状态** | `open`（属测试基础设施问题：不是红，是**看不见的绿**） |
| **首次观测** | 2026-12-08 |
| **最近观测** | 2026-12-08 |
| **提交** | 现有 `25a9dad`（问题先于本轮存在） |
| **环境** | 本机与 CI runner 均受影响 |

### 精确命令

```bash
cd /opt/agent

# 默认跑法：55 项被静默跳过
npx vitest run 2>&1 | tail -5
# → Tests  674 passed | 55 skipped (729)

# 补齐环境变量后：全部执行
WORKFLOW_TEST_POSTGRES_URL='postgres://eap:eap-local-password@127.0.0.1:5432/eap_workflow_test' \
WORKFLOW_TEST_REDIS_URL='redis://127.0.0.1:6379' \
npx vitest run 2>&1 | tail -5
# → Tests  729 passed (729)
```

### 实际失败摘要

不报错、不失败、**直接不执行**：

- `tests/workflow-store.test.ts:143` —— `const suite = backend.available ? describe : describe.skip;`
  （`available` 取决于 `process.env.WORKFLOW_TEST_POSTGRES_URL`，见 `:1825`）
- `tests/workflow-redis-concurrency.test.ts:9` —— `const suite = url ? describe : describe.skip;`
  （`url` 即 `process.env.WORKFLOW_TEST_REDIS_URL`，见 `:8`）

### 根因证据与假设

**根因证据**：

1. 本地默认跑 `npx vitest run` → 55 skipped；补上两个环境变量 → 729 全过、0 skipped（2026-12-08 实测）。
2. **55 个 skipped 的精确构成**（按文件实测）：

   | 来源 | 数量 | 机制 |
   | --- | --- | --- |
   | `tests/workflow-store.test.ts` 的 PostgreSQL 存储契约套件 | **44** | `describe.skip`（`:143`） |
   | `tests/workflow-redis-concurrency.test.ts` 整个套件 | **11** | `describe.skip`（`:9`） |

   实测对照（同一文件，只变环境变量）：
   ```
   无 PG：Tests  48 passed | 44 skipped (92)
   有 PG：Tests  92 passed (92)
   ```
3. CI 的 `.github/workflows/ci.yml` **确实**设置了这两个变量，且 `services:` 里真的起了
   `postgres:16` 与 `redis:7-alpine` —— 所以 **CI 侧是跑全的**，缺口在本地开发默认路径。
4. 风险面：44 项 PostgreSQL 契约覆盖租户隔离、可见范围、版本状态机、自审禁止、软删除终态等；
   11 项 Redis 套件覆盖分布式并发端口的持有者语义。
   本地默认跑等于**完全没验证**这两块。

**假设**：

- 是否应该在 `package.json` 里加一个 `test:full` 脚本、或在 `vitest.config.ts` 里
  对缺环境变量时**打警告**（而不是静默 skip）—— 属于待决策，未擅自实施。

### 复验方式

跑上面的两条命令，对比 skipped 数：默认应为 55，显式设置环境变量后应为 0。

### 首次变绿记录

> 尚未变绿。修复后在此记录首次「默认跑法不再静默跳过」的时间与提交。

---

## R-04 —— ChatBI Text2SQL 通路 400（dbgpt 侧无任何已注册模型）

| 字段 | 内容 |
| --- | --- |
| **状态** | `open`（**待定位**：失败点已定位在 dbgpt 侧，但「为什么没有模型」尚未查清） |
| **首次观测** | 2026-12-08（`scripts/e2e-check.sh` 跑出 10 项失败，其中 3 项属此类） |
| **最近观测** | 2026-12-08 10:59:38（北京时间） |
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

> 尚未变绿。

---

## R-05 —— 3 个 PostgreSQL 用例在默认环境下「假绿」（断言一条都没跑，却报 passed）

| 字段 | 内容 |
| --- | --- |
| **状态** | `open` |
| **首次观测** | 2026-12-08 |
| **最近观测** | 2026-12-08 |
| **提交** | 现有 `25a9dad`（问题先于本轮存在） |
| **环境** | 本机与 CI runner 均受影响（CI 因设了环境变量而不受影响） |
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
后果：**674 passed 这个数字里，有 3 项是「一条断言都没跑」的绿。**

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

**假设**：

- 是否还**有别的**测试文件用了同样的「提前 return 假装通过」写法 —— **本轮只逐个核对了
  `workflow-store.test.ts` 与 `workflow-redis-concurrency.test.ts` 这两个带环境变量门控的文件**，
  其余 50 个文件不读环境变量，理论上不会有同类问题，但**没有做全量排查**。
  补法：全仓搜 `if (!process.env` / `if (!\w*Url) return` 这类模式，逐个确认。

### 复验方式

跑上面的两条命令。除计数外，还应检查**这 3 个用例在无 PG 时实际执行的断言数**：

| 结果 | 判定 |
| --- | --- |
| 无 PG 时这 3 个用例的断言数为 0 | 仍 `open` |
| 无 PG 时这 3 个用例被计为 skipped（而非 passed） | 转 `resolved` |

### 首次变绿记录

> **2026-12-08 首次变绿**：run `47981772125`（head_sha `99fa9f2`，2026-12-08T03:49:11Z）
> **9/9 步全部 success**。这是本仓库 **72 次 CI run 中的唯一一次 success**——
> 此前 20 次历史 run 全部卡在 `npm test`（R-06）。
> 功能分支推送即可触发 CI 这件事，从这次开始才真正成立。
>
> concurrency 取消语义：见下方「并发语义验证」小节。

### 并发语义验证

`concurrency: { group: ci-${{ github.ref }}, cancel-in-progress: true }` 的行为是：
**同一 ref 的新 push 会取消同组还在跑的旧 run；不同 ref 不互相影响。**

| 验证项 | 做法 | 期望 | 实测（2026-12-08） |
| --- | --- | --- | --- |
| 同 ref 取消 | 连续推送两个提交，间隔短于一次 CI 的耗时（实测一次 CI 约 100 秒） | 先推的那个 run 变成 `cancelled`，后推的正常跑完 | ✅ run `47982335953`（sha `26a323f`）在 `in_progress` 时被新推送取消，结论 `cancelled`；新 run `47982450635`（sha `74a9cb9`）正常执行 |
| 跨 ref 隔离 | 在另一个分支上触发一次 | 不影响本分支的 run | ⚠️ **未实测**——分组键是 `ci-${{ github.ref }}`，不同 ref 必然落到不同组，**这是结构保证而非实测结论**；实测需要往 `main` 推送，本轮不做 |

> `workflow_dispatch` 需要 API token，本机只有 SSH 推送权限，**无法手动触发**，
> 所以只能用「连续两次真实推送」来验证——这也符合 A3「不为了验收制造空提交」的要求：
> 两次推送都带真实内容（一次记 CI 变绿，一次记门禁台账）。

---

## R-06 —— CI 自初始提交起就一直是红的（`npm test` 步骤），根因是本地环境比 CI 宽松

| 字段 | 内容 |
| --- | --- |
| **状态** | `open` → **根因已定位并修复，已验证**（`npm test` 步骤在 CI 上已 success；流水线随后在第 8 步 `npm audit` 失败，见 R-07） |
| **首次观测** | 2026-11-27（仓库初始提交 `d55751cc` 的 CI run 就是失败的） |
| **最近观测** | 2026-12-08 03:26Z（run `47978764356`，功能分支首次触发，同样失败在同一步骤） |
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
gh run list --workflow=ci --branch feat/workflow-v1 --limit 3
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

## R-07 —— `npm audit --omit=dev` 检出 1 个 critical 漏洞（cross-spawn，传递依赖）

| 字段 | 内容 |
| --- | --- |
| **状态** | `open` → **已修复，待复验** |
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

## 已归档

> 已修复并复验变绿的条目移到这里。**不要让已解决项继续占据上面的开放列表**——
> 开放列表只放还需要人做决定或还要写代码的东西。

（暂无。）

## 相关文档

- 门禁清点（哪些检查真的在挡合入、各自盲区）→ `docs/guards.md`
- 界面整改的「刻意不做 / 未执行」逐条记录 → `docs/ui-consistency-fixes.md`
- Batch 0/1/2 的执行顺序与验收门槛 → `docs/implementation-roadmap.md`
