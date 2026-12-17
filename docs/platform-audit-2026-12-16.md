# 平台整体潜藏问题排查（2026-12-16）

> 本轮**只读审查**，未改动任何代码。目的是找出此前多轮（集中在工作流子系统）**没有注意到的**平台级问题。
> 每条标注验证状态：**实测**（跑起来复现过）/ **读码**（代码层面确认，未复现）/ **未复核**（子代理静态推导，我未逐条验证）。
>
> **2026-12-17 更新**：本文档第二～五节的条目已**全部修复**，交付记录见 `docs/ui-consistency-fixes.md` 第三十四节，
> 回归用例在 `tests/platform-audit-fixes.test.ts`（16 条）。第六节列出的「未覆盖」范围仍属未审。

## 一、范围与方法

| 面 | 规模 | 覆盖情况 |
|---|---|---|
| `packages/mcp-hub` + `auth-middleware` | 3.2k 行 | 身份断言链路**实测**；服务令牌/epoch 未展开 |
| `packages/gateway` | 11k 行 | **只覆盖高风险切片**（策略引擎、出网、审计/Trace 路由、管理员守卫矩阵）；路由逐条业务逻辑未通读 |
| `packages/platform-core` | 16k 行 | **只覆盖切片**（SQL 方言互串、列表上限、加密 nonce、归档清理）；迁移/知识库/证据留存未通读 |
| `packages/agent-core`（非工作流） | 2.1k 行 | 通读 + 跨包取证 |
| `apps/webui` | 20k 行 | 按风险排序精读（api 客户端、鉴权、聊天流、审批、工作流、大列表） |
| 部署 / 启动 / 观测 / CI | — | compose、Helm、4 个 `main.ts`、healthz、CI workflow、生产就绪判据 |
| `packages/workflow-core` / `workflow-worker` | 6.4k 行 | 上一轮已深入，本轮只补了 activity 取消链路 |

**为什么有三个面只做了切片**：本轮派出的子代理在 gateway / platform-core / mcp-hub 上撞到 Token Plan 用量上限（错误码 2056）中途失败，
剩余部分由我本人按「便宜且高命中」优先做了横向检查。**未覆盖部分见第六节，不要把本文件当成全平台已审完。**

---

## 二、已实测坐实的高危（3 条）

### A-1 MCP 身份断言可被 JSON-RPC 批量数组整条绕过（实测）

- **证据**：`packages/mcp-hub/src/server-base.ts:167-168`
  ```ts
  const envelope = (req.body ?? {}) as Record<string, unknown>;
  if (envelope.method === 'tools/call') {   // ← body 是数组时 envelope.method 恒为 undefined
  ```
  断言校验只看**单个** JSON-RPC 信封；而 SDK 1.32.2 明确支持批量数组
  （`node_modules/@modelcontextprotocol/sdk/dist/esm/server/webStandardStreamableHttp.js:511` `if (Array.isArray(rawMessage))` → 逐条分发）。
- **实测**：起一个配了断言密钥的 MCP Server（`assertion: 'required'`），
  - 单条 `tools/call`（无断言）→ **401** `mcp_assertion_rejected / missing`
  - 批量 `[{tools/call}]`（无断言）→ **200**，工具被执行，且收到的是**请求方自己伪造的明文 `__ctx`**：
    `{"tenant_id":"t-victim","user_id":"u-victim","role":"admin","dept_id":"dept-secret","sensitivity":"confidential"}`
- **危害**：断言是外部信任域 MCP 的**唯一**身份来源。绕过它 = 任何能连到该端口的一方都能以任意租户/用户/角色/密级调用任意工具 ——
  知识检索的部门与密级过滤、受限写入、机密门控全部失效。
- **最小修复**：断言校验前先归一化 `const messages = Array.isArray(req.body) ? req.body : [req.body]`，
  对**每一条** `method === 'tools/call'` 都校验（缺断言即整批 401）；或直接拒绝数组请求体。
- **验证状态**：**实测**（探针脚本已删除，未入库）。

### A-2 Helm（K8s 生产路径）整体跑在「非生产口径」，生产守卫与准入判据全部失效（读码）

- **证据**：`deploy/helm/` 全目录 grep `EAP_ENVIRONMENT` 与 `MCP_INTERNAL_ASSERTION_KEYS_FILE` **零命中**；`values.yaml` 无 environment 字段，chart 也没有 `extraEnv`/`envFrom` 逃生口。
  而所有守卫都以该变量为键、默认 `'local'`：
  - `packages/platform-core/src/mcp-assertion.ts:117-121`（非 prod 直接 `return`，内部 MCP 保持明文 `__ctx` 信任）
  - `packages/platform-core/src/egress.ts:49-51`（非 prod 不要求出网代理）
  - `packages/gateway/src/production/collect.ts` + `readiness.ts`（按非生产口径判 blocker/warning）
- **触发**：`helm install` 起来的集群 → `EAP_ENVIRONMENT` 未定义 → 落 `'local'`。
- **危害**：① 内部 MCP 以明文 `__ctx` 信任启动，同网络容器可伪造身份（`mcp-hub/src/main.ts` 自述的正是这个绕过）；
  ② 出网唯一出口校验被跳过；③ `scripts/check-production-readiness.mjs` 在该部署上给出 `ready:true` 的**假结论**。
  `docs/operations.md` 只给了 Compose 的配置步骤，未覆盖 Helm。
- **最小修复**：chart 增加 `environment` 值并注入 `EAP_ENVIRONMENT`；同时注入 `MCP_INTERNAL_ASSERTION_KEYS_FILE`（Secret 挂载）；
  CI 加一条「生产 values 渲染结果必须包含这两个变量」的判据。
- **验证状态**：**读码**（grep + 守卫源码）。未做 `helm install` 实测。

### A-3 策略条件求值失败按「不命中」处理 ⇒ deny 规则 fail-open（读码）

- **证据**：`packages/gateway/src/policy/engine.ts:317-321`
  ```ts
  } catch (err) {
    // 条件求值失败 —— 保守处理：不命中
    log.error('策略条件求值失败，按不命中处理', { policy: p.id, error: String(err) });
    return false;
  }
  ```
  注释说的「保守」只对 **allow** 策略成立（不命中 allow ⇒ enforce 模式下默认拒绝）。
  对 **deny** 策略恰好相反：条件一抛错，这条 deny 就**永远不生效**，请求继续往下走 allow / 默认放行。
- **加重情节**：写入路径不校验表达式。`PUT /v1/admin/policies` 先 `ctx.policy.evaluate(..., policies)` 预览
  （`admin.ts:580`，同样把错误吞成「不命中」），再 `replaceAll` 落盘（`engine.ts:230-238`）。
  ⇒ 一条写错语法的 deny 规则会被**持久化**，并且在预览里看起来「没命中」而不是「坏了」，管理员无从察觉。
- **危害**：安全策略静默失效，只在日志里留一行 error。
- **最小修复**：deny 策略的条件求值失败必须按**命中**处理（或整条策略加载失败即拒绝启动）；
  `replaceAll` 前对每条 `condition` 做一次编译校验，编译失败直接 400，不落盘。
- **验证状态**：**读码**。

---

## 三、中等（10 条）

### B-1 `/v1/admin/traces` 的 limit 完全未校验（实测）

- **证据**：`packages/gateway/src/routes/admin.ts:1225` `limit: Number(req.query.limit ?? 100)`；
  存储层 `metadata.ts:1256` / `pg.ts:991` 只有 `Math.min(filter.limit ?? 100, 1000)`，**没有下限、没有 NaN 防护**。
  同仓的审计列表早就有 `clampAuditLimit`，其注释写明「SQLite 里负数 LIMIT 等于不限制，PostgreSQL 直接报错，必须挡住」—— Trace 这条路径没复用它。
- **实测（SQLite）**：`LIMIT -1` → 返回**全部行**；`LIMIT NaN` / `1.5` / `Infinity` / `NULL` → `SqliteError: datatype mismatch`。
- **触发**：`GET /v1/admin/traces?limit=-1`（SQLite 后端）⇒ 把整张 traces 表（含 `input`/`output` JSON 正文）一次性读进内存并回给客户端；
  平台管理员不传 `tenant_id` 时是**跨租户**的。`?limit=abc` ⇒ 500。
- **最小修复**：改用 `clampAuditLimit`；顺带把 `req.query.tenant_id` 的数组形态（`?tenant_id=a&tenant_id=b`）也挡掉。
- **验证状态**：**实测**（SQLite 语义用内存库验证）。

### B-2 `/api/chat` 没有客户端断开取消（读码）

- **证据**：`packages/agent-core/src/main.ts:176-203` 未建 AbortController、未监听 `req.on('close')`；
  `runtime.run({...})` 不传 `signal`（`runtime.ts:292-299` 的 `opts.signal?.aborted` 因此恒为 undefined）。
  对照流式路径 `agui.ts:397-401` 是有的。
- **危害**：用户关页面后，ReAct 循环仍会跑满 `maxIterations`、每次工具调用照常发生、模型额度照常消耗；
  会话一直被 `acquireRun` 占着（此时删除会话返回 409）。
- **最小修复**：照 agui 的写法 `res.on('close') → controller.abort()`，把 signal 传进 `runtime.run`。
- **验证状态**：**读码**。

### B-3 流式异常路径不发 `TOOL_CALL_END`，前端工具调用永久悬挂（读码）

- **证据**：`packages/agent-core/src/runtime.ts:337-342` 只在 `streamChat` **正常返回后**补发 END；
  `agui.ts:437-445` 的 catch 只调 `mapper.finish()`，而 `finish()` 只收口文本消息（`agui.ts:228-237`），随后直接 `RUN_ERROR`。
- **触发**：网关 SSE 错误帧、工具参数 `safeParse` 失败、读流异常 —— 任何一次上游抖动。
- **危害**：AG-UI 客户端不会给未收口的 action execution 补全，界面停在「工具执行中」。
- **最小修复**：catch 里对本轮已 `announced` 的 `toolCallAcc` 补发 END，或在 emit 侧维护「已开未收」集合，RUN_ERROR 前统一收口。
- **验证状态**：**读码**。

### B-4 SSE 写出完全忽略背压（读码）

- **证据**：`packages/agent-core/src/agui.ts:100-112` 的 `write()` 丢弃 `res.write()` 的返回值，恒 `return true`；`agui.ts:409-414` 的 emit 只在 writer 关闭时停。
- **触发**：客户端弱网/挂起，而模型高速吐字或工具返回大结果（`MAX_TOOL_RESULT_CHARS`）。
- **危害**：帧在 Node 侧缓冲区无上限堆积，单连接即可放大进程内存，且不会反压上游读流。
- **最小修复**：`write` 返回 `res.write()` 的布尔值，false 时 `await once(res, 'drain')` 再继续。
- **验证状态**：**读码**。

### B-5 失败与客户端中断的模型用量完全不记账（读码）

- **证据**：`packages/gateway/src/llm/router.ts:596-611` 的 `budget.record` 只在 `if (result)` 成功分支；
  `router.ts:561-576` 的 catch（含「已吐过增量后中断」直接上抛）与 `router.ts:665-679` 全链失败分支都不落账，
  尽管 `attemptUsage`（`router.ts:450-456`）已经在累计。
- **危害**：台账系统性少于厂商账单，且缺口恰好集中在故障时段 —— 与该文件 444-449 行自己写的设计意图相反。
- **最小修复**：两个失败出口按 `attemptUsage` 补记（`requests: 0`）。
- **验证状态**：**读码**。

### B-6 证据链在对话路径上没有「本次运行」绑定（读码）

- **证据**：`packages/agent-core/src/runtime.ts:185-190` 调 `verifyAnswerCitations` 只传 `sessionId`、**不传 runId**；
  签发侧 `packages/gateway/src/mcp/registry.ts:433` 用 `params.workflow?.runId`（对话无 workflow ⇒ undefined）；
  判定规则 `packages/platform-core/src/evidence.ts:170-176` 是「**有值才比对**」⇒ 两边都空，`run_mismatch` 这条拒绝原因在对话路径上永远不会出现。
  而核验块（含 `evidence:<id> 引用有效 片段：…`）被 `runtime.ts:356-363` 原样落库，下一轮经 `runtime.ts:236-255` 回到模型上下文。
- **触发**：第 1 轮检索签发 ID E → 第 2 轮问一个不需要检索的问题 → 模型从历史里抄 `evidence:E` → 核验只比 tenant/user/session（同会话全中）→ 用户看到「引用有效 + 真实片段」。
- **危害**：证据链宣称「伪造一定被抓住」，实际同会话内可跨轮洗白。
- **最小修复**：agent-core 把本次 `traceId` 作为 runId 同时下发给 `callTool` 与 `verifyAnswerCitations`（`registry.ts:433` 用 `params.traceId` 兜底）；
  或从历史窗口里剥掉【来源核验】块。
- **验证状态**：**读码**。

### B-7 Worker activity 在取消信号「已中止」时不会中止节点执行（读码，时序需实测）

- **证据**：`packages/workflow-worker/src/activities.ts:150-152`
  ```ts
  const cancellation = deps.activityContext?.cancellationSignal ?? Context.current().cancellationSignal;
  const abort = () => controller.abort(cancellation.reason);
  cancellation.addEventListener('abort', abort);   // ← 信号若已 aborted，监听器永不触发
  ```
  下游 `invokeWithTimeout`（`workflow-core/src/runtime.ts:414`）只在入口检查 `parentSignal.aborted`，
  而这里传下去的 `controller.signal` 从未被中止过。
- **触发**：activity 任务已派发给 Worker、函数尚未开始时工作流被取消（取消与派发之间的竞态）；或取消后的重试。
- **危害**：已取消的工作流仍会把节点跑完 —— 对 HTTP 写节点就是**取消后仍然发出外部写请求**。
- **最小修复**：`addEventListener` 之后补 `if (cancellation.aborted) abort();`（一行）。
- **验证状态**：**读码**；「Temporal 是否会在 activity 启动时给出已中止信号」这一时序未实测，
  但代码层面的缺口是确定的（现有测试 `tests/workflow-temporal.test.ts` 用的都是未中止的 signal，没有覆盖这条）。

### B-8 网关内部错误正文被原样回给终端用户（读码）

- **证据**：`packages/agent-core/src/gateway-client.ts:231-235` 把网关响应体前 300 字符拼进 `Error.message`；
  `agui.ts:439-444` 把 `err.message` 写进 `RUN_ERROR`；`main.ts:198-200` 同样作为 500 JSON 回出。
- **危害**：泄露内部拓扑与凭据状态，实测文案形如「所有 Failover 目标均失败：openai 账号 default 未配置可用凭证」、
  「TEI 嵌入服务不可达（TEI_BASE_URL=…）」、上游厂商 4xx 正文。
- **最小修复**：agent-core 侧对网关错误只回 `code` + 固定文案，原始 body 只进日志（`log.warn` 已有）。
- **验证状态**：**读码**。

### B-9 前端 5 个页面的 401 靠「错误文案匹配」，实际永不触发重新登录（读码）

- **证据**：`ApprovalsPage.tsx:67`、`KnowledgePage.tsx:199`、`BudgetPage.tsx:24`、`AuditPage.tsx:233/253`、`ToolsPage.tsx:27`
  写的是 `message.includes('登录') || message.includes('失效')`；
  而 `api.ts:66-74` 的 `CODE_TEXT` 没有 `missing_token`/`invalid_token`，
  网关实际返回的是 `缺少 Authorization: Bearer <token>` / `令牌无效或已过期`（`auth-middleware/src/index.ts:372/391`）—— 两条都不含「登录」「失效」。
- **危害**：令牌过期或被撤销后，这 5 个页面永久停在错误态，既不刷新令牌也不跳登录。
- **最小修复**：统一改成 `err instanceof ApiError && err.status === 401`（其余 10 个页面已是此写法）。
- **验证状态**：**读码**（我复核了后端文案与前端匹配串）。

### B-10 对话页附件功能必然失败且完全静默（读码）

- **证据**：UI 渲染了入口 `thread.tsx:201`（`ComposerAddAttachment`）与 `thread.tsx:175`（dropzone），
  但全仓 `AttachmentAdapter` / `adapters` **零命中**；库侧 `react-ag-ui/dist/useAgUiRuntime.js:53` 传 `undefined` →
  `base-composer-runtime-core.js:161-164` 抛 `Attachments are not supported`，且调用处未 `.catch`。
- **加重**：即使补上 adapter，后端 `agent-core/src/agui.ts:71-79` 的 `pickUserMessage` 只接受 `typeof content === 'string'`，
  而库在有附件时返回**数组** content ⇒ 必然 400。
- **危害**：用户点「+」或拖拽文件 → 文件消失、什么都不发生。
- **最小修复**：未接 adapter 前隐藏按钮与 dropzone；要支持则两端同时改。
- **验证状态**：**读码**（我复核了 adapter 缺失）。

---

## 四、低（8 条）

| # | 问题 | 证据 | 危害 | 最小修复 |
|---|---|---|---|---|
| C-1 | 审计归档保留期清理失败**完全静默** | `gateway/src/context.ts:148-152`：`setInterval(6h)` + 启动各一次，两处都是 `.catch(() => undefined)`，无日志 | 对象存储不可达时保留期永不执行（合规风险），且无人知晓 | catch 里 `log.warn` 并计数，暴露到 `/healthz` |
| C-2 | `listKnowledgeDocs` 无任何上限 | `platform-core/src/store/metadata.ts:2290` / `pg.ts:2125`（无 limit）；调用点 `agent-core/src/evidence.ts:76`（每次引用核验全量拉）、`gateway/src/routes/knowledge.ts:255/285/307/366`、`mcp-hub/src/servers/knowledge.ts:270/332/412` | 租户文档量大时，每次回答核验与每次知识路由都把整表读进内存 | 加 limit + 游标；引用核验改成按 id 批量取 |
| C-3 | 内网自建 provider 直连时仍跟随重定向 | `gateway/src/llm/egress.ts:67`：`allowPrivateDirect && isPrivateProviderHost` ⇒ 直接 `fetch(url, init)`，未设 `redirect: 'manual'`；应用层白名单只校验**初始** URL（`providers.ts:229-232`） | 内网端点返回 302 到外部地址时，请求不经出网代理、不经白名单直连出去 | 直连分支强制 `redirect: 'manual'`，或对重定向目标重跑一次白名单 |
| C-4 | CEL 解析无深度上限 | `gateway/src/policy/cel.ts:185-262` 四处 `for(;;)` 本身会推进 token（无死循环），但 `parseNot`/`parseUnary`/`parseTernary` 递归无深度计数 | 管理员提交深层嵌套表达式会打爆调用栈（RangeError 被 `engine.ts:317` 吞成「不命中」⇒ 与 A-3 叠加） | 加深度计数上限，超限抛错并**拒绝落盘** |
| C-5 | `start-all.sh` 失败路径不回收本次已启动的进程 | `scripts/start-all.sh:285-290` 直接 `exit 1`，却打印「整个栈现在处于停止状态」 | 残留进程占端口，下次 `start` 被 `require_port_free` 拒绝，排查方向被误导 | 失败分支调 `stop_all` 或明确打印残留进程 |
| C-6 | 开发登录的代码默认值是「开」 | `platform-core/src/config.ts:162-163`（`AUTH_DEV_MODE` 默认 `true`、`AUTH_DEV_SECRET` 有硬编码默认）；`.env.example:44` 也是 `true`（compose 与 Helm 均显式 `false`） | 仅在「手工起进程且漏配」时暴露 | 代码默认改 `false` |
| C-7 | workflow-worker Deployment 缺 securityContext / serviceAccount | `deploy/helm/templates/temporal.yaml:124-191`，对比 `gateway-deployment.yaml:32/222` | 只靠镜像内 `USER eap` 兜底，Pod 级 `runAsNonRoot` 不生效 | 补齐与网关一致的 securityContext |
| C-8 | mcp-hub 无 SIGTERM/SIGINT 处理、无 unhandledRejection 兜底 | `packages/mcp-hub/src/main.ts` 全文无信号与进程级兜底；`server-base.ts:209-212` 有浮动 promise | 滚动更新时在途工具调用被硬切、PG 连接不 close；一次未处理 rejection 会让三个 server 同时下线 | 加 `process.once('SIGTERM'/'SIGINT')` 关闭 httpServer 与 store + 进程级 rejection 兜底 |

---

## 五、其它已确认但影响有限 / 属既定设计

- **`/v1/admin/approvals*` 与 `/v1/users/lookup` 没有 `assertAdmin`**：这是**有意的** —— 审批单按指派可见性过滤（上一轮刚修），lookup 供普通用户解析用户名。用户管理 6 条路由用的是更严的 `assertPlatformAdmin`（`admin.ts:237-245`）。
- **`/healthz` 恒 200 且被同时当作 liveness 与 readiness**（`gateway/src/server.ts:38-66`，Helm 两个探针都指它）：依赖降级只体现在 body 字段里，不影响就绪。与 AGENTS.md 1.3「能力标记为不可用并暴露在 `/healthz`」相比，只做到了「暴露字段」，没做到「影响就绪」。**建议**改 readiness 指向能反映依赖的端点（liveness 保留恒 200）。
- **网关 / agent-core 关停不排空**：`gateway/src/main.ts:100`、`agent-core/src/main.ts:215` 丢弃了 `app.listen()` 返回的 server，SIGTERM 时在途请求与流式对话被硬切；关停链任一 `close()` 抛错会让进程挂到 SIGKILL。建议保留 server 引用先 `close()` + 排空，关停链加总超时兜底。
- **compose 默认让 4 个容器共享同一个 SQLite 文件**（`STORE_KIND` 默认 `metadata`，都挂 `platform-data`），而 Helm 强制 postgres ⇒ 两处口径漂移；`POSTGRES_URL` 已注入却不用。跨容器 `SQLITE_BUSY` 是否实际发生**未实测**。
- **CI 门禁缺口**：`ci.yml:88-91` 只有 `helm lint` + 默认 values 的 `helm template`；全 workflow 无 `docker compose config`、无镜像构建；`check-production-readiness.mjs` 需要运行中的网关，CI 不跑。
- **前端竞态类**（未复核，静态推导）：生成中切换会话导致流式内容串号；审批面板在当前会话无待审批时回退显示「其它会话」的待审批；工作流运行页刷新无过期保护、旧 run 覆盖新 run；审计/知识页文本筛选每键一次请求且无中止；多标签页不同账号串号；对话页审批轮询在后台标签页持续请求且吞掉 401。
- **前端低危**（未复核）：OIDC nonce 存了不校验（身份取自 access_token，风险有限）；`restoreAuth` 遇过期令牌不清残留键。

---

## 六、未覆盖（明确不要当成已审完）

1. **gateway 业务路由逐条逻辑**（知识库、会话、MCP 桥接、chat、library 共 13+ 路由文件）—— 只审了鉴权守卫矩阵与策略/出网/审计切片。
2. **platform-core 的大部分**：迁移引擎与 live DDL 的一致性、证据留存与保留期、知识库存储、SQLite/PG 双实现的逐方法语义比对（只做了方言函数互串的 grep，未发现互串）。
3. **mcp-hub 的服务令牌 / epoch / 外部身份**、工具暴露范围过滤。
4. **运维脚本**：`rotate-master-key.ts`、`purge-evidence.ts`、`cleanup-orphan-volumes.sh`、备份恢复、nginx/envoy 配置。
5. **门禁契约文档**与 `tests/gating-contract.test.ts` 等守卫测试本身是否可能假绿。
6. 所有**未复核**条目（第五节后半、前端竞态类）都还没有浏览器或运行时复现。

## 七、建议修复顺序

1. **A-1**（断言批量绕过）—— 一处归一化 + 补一条「批量必须逐条校验」的用例；这是本轮唯一的可远程利用身份绕过。
2. **A-3**（deny 规则 fail-open）+ **C-4**（CEL 深度）—— 同一处策略引擎，改判据要同时做反向验证。
3. **A-2**（Helm 生产口径）—— 补 chart 值 + CI 判据；同时把 **B-1**（traces limit）这种「已有工具没复用」的一并扫掉。
4. **B-7**（取消后仍执行写节点）—— 一行修复 + 一条「信号已中止」的用例。
5. 其余按面分批：agent-core（**B-2/B-3/B-4/B-5/B-6/B-8**）、webui（**B-9/B-10** + 竞态类）、运维（**C-1/C-5/C-6/C-7/C-8** + healthz 就绪语义）。
