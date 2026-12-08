# 门控契约

**这份文档回答一个问题：哪些门控，在哪些执行路径上，必须存在。**

写它的理由和 `docs/guards.md` 一样：**一次 `grep` 只能告诉你「现在有什么」，
不能告诉你「该有什么」**。本仓的门控散落在
`policy/`、`guardrails/`、`mcp/registry.ts`、`router.ts`、`knowledge.ts`、`nodes.ts` 等十几处，
谁也说不清「少了哪一道会出事」。这份文档把门控与路径的关系写成一张表，
并让**表与代码互相校验**（见 §6 与 `tests/gating-contract.test.ts`）。

## 0. 范围与不做什么

**做**：
- 五条执行路径 × 八类门控的矩阵（§2）；
- 每条路径的当前已知边界（§4）；
- 契约条款 → 测试文件的映射（§5）；
- 新增 / 修改门控时必须遵守的验收规则（§6）。

**不做**：
- 不追求覆盖全部路径 —— 第一批只覆盖 5 条路径（路线图原文：「第一批只覆盖 5 条路径，不求全」）。
- **不替门控的优先级排座次** —— 矩阵只回答「在不在」，不回答「谁先谁后」。
- 不重复写门控的**实现细节** —— 实现看代码，契约只写「这条路径上必须有它」。

## 1. 路径与门控类别的定义

### 1.1 五条执行路径

| 路径 | 含义 | 主要入口 |
|---|---|---|
| 工作流节点执行 | 工作流定义里一个节点被执行（LLM 节点 / 工具节点 / 审批节点） | `packages/agent-core/src/workflow/nodes.ts` |
| 工具调用读 | Agent 或工作流调用一个**只读**工具 | `packages/gateway/src/mcp/registry.ts` |
| 工具调用写 | Agent 或工作流调用一个**有副作用**的工具 | 同上 |
| 知识检索 | `knowledge.search` 召回文档 | `packages/mcp-hub/src/servers/knowledge.ts` |
| 出站调用 | 平台向外部服务发请求（商业模型 / 检索后端 / 对象存储） | `packages/gateway/src/llm/egress.ts` |

### 1.2 八类门控

| 类别 | 回答的问题 |
|---|---|
| 路由意图 | 这次该走哪个模型 / 目标，由谁决定、能不能被绕过 |
| 工具权限 | 能不能调这个工具（租户白名单、策略） |
| HITL | 要不要人工确认（写操作审批） |
| 数据密级 | 这份数据能不能出这一层（分级与路由） |
| 部门可见性 | 能看到哪些数据（部门范围） |
| 出站策略 | 能不能出网、出给谁 |
| 证据真实性 | 结果能不能被当成事实引用 |
| 中断恢复 | 中断后恢复时**重算什么** |

### 1.3 状态词

| 状态 | 含义 |
|---|---|
| `必须` | 该门控在这条路径上**必须存在**，绕过去会出事；**且已有直接测试** |
| `当前缺口` | 该门控**必须存在**（代码里已经在了），但**没有直接测试**——没测到就等于没有契约。升级为 `必须` 的唯一方式是补上对应测试 |
| `不适用` | 这条路径上**本来就不需要**这类门控（不是「忘了做」） |
| `弱` | 有实现但不完整：能挡住大部分情况，挡不住全部 |
| `会话可选` | 门控的效果取决于会话上下文（例如只在有会话时才有审批单可查） |
| `外部自管` | 由平台之外的系统负责（如 Keycloak 内部的会话管理） |

> **`不适用` 与 `当前缺口` 是一等公民。** 把缺口写成「不适用」等于把风险藏起来；
> 把「不适用」写成「必须」等于假装门控存在。

## 2. 门控矩阵

> 格子格式：`<状态> · 实现 <位置> · 测试 <文件>`。
> 「当前缺口」的格子写清**缺哪一条断言**，而不是留空。

| 执行路径 | 路由意图 | 工具权限 | HITL | 数据密级 | 部门可见性 | 出站策略 | 证据真实性 | 中断恢复 |
|---|---|---|---|---|---|---|---|---|
| 必须 · 实现 `packages/agent-core/src/workflow/nodes.ts:482`（`allowedTools` 圈定 Agent 节点工具子集；点名了却不在目录里 = 越权直接拒）+ `packages/gateway/src/llm/router.ts:255`（租户模型白名单）· 测试 `tests/workflow-nodes.test.ts` · 模型白名单那半边**缺直接断言**（见 §3） | 当前缺口 · 实现 `packages/gateway/src/llm/router.ts:255`（租户模型白名单，工作流节点经网关调用时生效）· 缺「模型不在租户白名单即被拒」的断言 · 旁证 `tests/workflow-dag.test.ts` | 必须 · 实现 `packages/gateway/src/mcp/registry.ts:220`（写工具必须先有匹配审批）+ `packages/agent-core/src/workflow/nodes.ts:185`（审批单与运行 / 身份 / 工具 / 参数绑定校验）· 测试 `tests/data-protection.test.ts` · 审批由 `ToolSpec.requiresConfirmation` 兜底；内置策略 `deny-write-tools-without-approval` **默认关闭**（`packages/gateway/src/policy/engine.ts:80`） | 必须 · 实现 `packages/gateway/src/mcp/registry.ts:220`（写工具必须先有匹配审批）+ `packages/agent-core/src/workflow/nodes.ts:185`（审批单与运行 / 身份 / 工具 / 参数绑定校验）· 测试 `tests/data-protection.test.ts` | 必须 · 实现 `packages/agent-core/src/workflow/service.ts:105`（每次运行都重算资源范围）+ `packages/platform-core/src/identity.ts`（部门范围口径同源）· 测试 `tests/workflow-hardening.test.ts` | 会话可选 · 实现 `packages/platform-core/src/identity.ts`（部门范围由 `identityDepartmentIds` 交给下游工具消费）· 测试 `tests/workflow-hardening.test.ts` | 弱 · 实现 `packages/gateway/src/mcp/registry.ts:311`（回传 `structured` / `isError` / `traceId`）+ `packages/agent-core/src/workflow/nodes.ts:396`（知识节点只暴露 `text` + `sources`）· 测试 `tests/data-protection.test.ts` · Agent 节点只回灌文本，无签名 / 内容 hash 绑定（C1 处理） | 必须 · 实现 `packages/workflow-core/src/runtime.ts:922`（步骤不完整 → 禁止产生副作用）+ `packages/workflow-core/src/runtime.ts:925`（副作用结果不明 → **禁止自动重放**）+ `packages/agent-core/src/workflow/service.ts:166`（恢复时重算资源范围）· 测试 `tests/workflow-recovery.test.ts` | 必须 · 实现 `packages/agent-core/src/workflow/service.ts:166`（恢复时重算资源范围）+ `packages/agent-core/src/workflow/nodes.ts:424`（审批未完成不许恢复）· 测试 `tests/workflow-hardening.test.ts` |
| 工具调用读 | 不适用 · 读工具由调用方显式指定，不做意图路由 | 必须 · 实现 `packages/gateway/src/mcp/registry.ts:127`（不在租户工具白名单即拒绝）· 测试 `tests/data-protection.test.ts` | 不适用 · 只读工具不要求确认（`requiresConfirmation` 为假）；写工具见「工具调用写」一列 | 必须 · 实现 `packages/gateway/src/mcp/registry.ts:195`（`dept_ids` 按部门并集透传）+ `packages/mcp-hub/src/servers/knowledge.ts:129`（部门越权直接拒）· 测试 `tests/mcp-ctx-passthrough.test.ts` · business server 的行级过滤（`packages/mcp-hub/src/servers/business.ts:33`）**无直接断言**（见 §3） | 当前缺口 · 实现 `packages/mcp-hub/src/servers/business.ts:33`（按 `dept_ids` 过滤数据行）· 缺「跨部门读不到别人的行」的断言 · 旁证 `tests/knowledge.test.ts` | 弱 · 实现 `packages/gateway/src/mcp/registry.ts:313`（`structured` + `isError` + `traceId` 随结果回传）· 测试 `tests/data-protection.test.ts` · `structured` 由 MCP Server 自填，无签名 / hash 绑定（C1 处理） | 必须 · 实现 `packages/gateway/src/mcp/registry.ts:313`（`structured` + `isError` + `traceId` 随结果回传）· 测试 `tests/data-protection.test.ts` | 不适用 · 同步调用没有「恢复」语义；重试归 Agent 运行时管 |
| 工具调用写 | 不适用 · 写工具由调用方显式指定，不做意图路由 | 必须 · 实现 `packages/gateway/src/mcp/registry.ts:127` + `packages/gateway/src/policy/engine.ts:75`（写工具无审批不许调用）· 测试 `tests/data-protection.test.ts` | 必须 · 实现 `packages/gateway/src/mcp/registry.ts:220` + `packages/platform-core/src/types.ts:195`（`requiresConfirmation` 契约）· 测试 `tests/data-protection.test.ts` | 必须 · 实现 `packages/gateway/src/mcp/registry.ts:195` + `packages/mcp-hub/src/servers/knowledge.ts:267`（只能写本部门、不能抬高密级）· 测试 `tests/knowledge.test.ts` · 控制台写入路径用提权身份，**这半边二次校验被跳过**（见 §3） | 当前缺口 · 实现 `packages/mcp-hub/src/servers/business.ts:33` · 缺「跨部门写不进别人的数据」的断言 · 旁证 `tests/knowledge.test.ts` | 弱 · 实现 `packages/gateway/src/mcp/registry.ts:313`（写结果同样带结构化证据与 `traceId`）· 测试 `tests/data-protection.test.ts` · 同读路径：`structured` 可被 Server 自填 | 必须 · 实现 `packages/gateway/src/mcp/registry.ts:244`（审批单消费后不可重放）+ `packages/workflow-core/src/runtime.ts:925`（副作用结果不明 → 禁止自动重放）· 测试 `tests/workflow-nodes.test.ts` · **没有幂等键**（`packages/platform-core/src/types.ts:187`），无法区分「已写未记」与「未写」（C8 处理） | 会话可选 · 实现 `packages/gateway/src/mcp/registry.ts:244`（审批单消费后不可重放）· 测试 `tests/data-protection.test.ts` |
| 知识检索 | 不适用 · 检索后端由部署配置决定，不按意图分流 | 必须 · 实现 `packages/mcp-hub/src/servers/knowledge.ts:110`（知识工具走租户工具白名单）· 测试 `tests/knowledge.test.ts` | 不适用 · 检索是只读操作 | 必须 · 实现 `packages/mcp-hub/src/servers/knowledge.ts:23`（密级准入 `CLEARANCE`）+ `packages/mcp-hub/src/servers/knowledge.ts:183`（召回前按密级过滤）· 测试 `tests/knowledge.test.ts` | 必须 · 实现 `packages/mcp-hub/src/servers/knowledge.ts:131`（部门范围）+ `packages/mcp-hub/src/servers/knowledge.ts:183`（召回前过滤，**不可见文档不参与排序**）· 测试 `tests/knowledge.test.ts` | 弱 · 实现 `packages/mcp-hub/src/servers/knowledge.ts:356`（命中带 `docId` / 密级 / `score`）· 测试 `tests/knowledge.test.ts` · 无内容 hash、无知识版本绑定（C1 处理） | 弱 · 实现 `packages/mcp-hub/src/servers/knowledge.ts:356`（命中渲染 + 文档 ID）· 测试 `tests/knowledge.test.ts` | 不适用 · 检索无中断恢复语义 |
| 不适用 · 出站目标由模型路由决定，不在出站这一层做意图判定 | 必须 · 实现 `packages/gateway/src/llm/router.ts:374`（涉密目标只保留本地 provider）· 测试 `tests/guardrails.test.ts` | 不适用 · 出站调用不是工具调用 | 必须 · 实现 `packages/gateway/src/policy/engine.ts:67`（`deny-confidential-egress`）+ `packages/gateway/src/llm/router.ts:374`（涉密主体只保留本地目标，**这层不可配置**）+ `packages/gateway/src/guardrails/index.ts:228`（可被 `GUARDRAILS_BLOCK_CONFIDENTIAL_EGRESS` 关掉）· 测试 `tests/guardrails.test.ts` | 必须 · 实现 `packages/gateway/src/policy/engine.ts:67`（`deny-confidential-egress`）· 测试 `tests/guardrails.test.ts` | 必须 · 实现 `packages/gateway/src/llm/egress.ts:81`（生产必须配出网代理）+ `packages/gateway/src/main.ts:49`（启动守卫）+ `packages/gateway/src/llm/providers.ts:208`（域名白名单）· 测试 `tests/egress-proxy.test.ts` · **两条旁路**：OTLP 导出走裸 `fetch`（`packages/gateway/src/observability/tracing.ts:233`）、自定义 Provider 的 `dynamicHost` 绕过静态白名单（`packages/gateway/src/llm/providers.ts:210`） | 必须 · 实现 `packages/gateway/src/llm/egress.ts:81`（生产必须配出网代理）+ `packages/gateway/src/main.ts:49`（启动守卫）· 测试 `tests/egress-proxy.test.ts` | 不适用 · 出站响应不是可引用的事实 | 不适用 · 出站调用无恢复语义 |

## 3. 当前缺口清单

矩阵里的「当前缺口」和这一节就是待办，**每条都写清缺的是「一条断言」还是「一段代码」**：

| # | 路径 × 门控 | 位置 | 缺什么 | 性质 |
|---|---|---|---|---|
| 1 | 工作流节点执行 × 路由意图 | `packages/gateway/src/llm/router.ts:255` | 「模型不在租户白名单 → 调用被拒」的断言 | 缺测试 |
| 2 | 工具调用读 × 部门可见性 | `packages/mcp-hub/src/servers/business.ts:33` | 「跨部门读不到别人的行」的断言 | 缺测试 |
| 3 | 工具调用写 × 部门可见性 | 同上 | 「跨部门写不进别人的数据」的断言 | 缺测试 |
| 4 | 工具调用写 × 部门可见性 | `packages/gateway/src/routes/knowledge.ts:92` | 控制台写入路径用**提权身份**（`platform-admin` + `confidential`）构造 identity → MCP 侧 `packages/mcp-hub/src/servers/knowledge.ts:267` 的部门 / 密级二次校验被整段跳过 | **缺代码**（守卫在，但这条路径绕过它） |
| 5 | 知识检索 × 出站策略 | `packages/mcp-hub/src/retrieval/http-json.ts` | 检索后端可以指向任意外部地址，**不过出网守卫** | **缺代码** |
| 6 | 出站调用 × 出站策略 | `packages/gateway/src/observability/tracing.ts:233` | OTLP / Langfuse 导出走裸 `fetch`，不过代理与域名白名单 | **缺代码**（出网旁路） |
| 7 | 出站调用 × 出站策略 | `packages/gateway/src/llm/providers.ts:210` | 自定义 Provider 走 `dynamicHost` 分支时只校验「主机名等于配置里那一个」，**绕过静态白名单** | **缺代码** |
| 8 | 出站调用 × 数据密级 | `packages/gateway/src/guardrails/index.ts:228` | `GUARDRAILS_BLOCK_CONFIDENTIAL_EGRESS` 关掉后护栏这层失效（`router.ts:374` 的本地目标过滤不可关，仍是兜底） | 可配置的门控 |

> **「缺测试」与「缺代码」不是一回事**：前三条补断言就行；
> 第 4–7 条**光补测试补不出来** —— 守卫要么被绕过，要么根本不存在，
> 得改代码（属于 Batch 2 的实施项，不是本文档能解决的）。

## 4. 每条路径的当前已知边界

### 4.1 工作流节点执行
- 节点执行**经网关**完成（`packages/agent-core/src/workflow/nodes.ts:292`、`:322` 用用户的
  `accessToken` 调网关），所以网关那道门控**同样生效** —— 但这也意味着
  **工作流路径的授权强度 = 网关路径的授权强度**，没有额外加固。
- 恢复（`resume` / `recover`）会**重算资源范围**（`packages/agent-core/src/workflow/service.ts:105`），
  但**不重新校验审批单以外的用户当前状态**（撤权 epoch 只在**建立连接**时判，见
  `docs/security.md` 的「撤权 epoch」一节）—— **已建立的流不掐断**。
- Agent 层的模型额度与运行级额度是**另一套**门控（`tests/workflow-nodes.test.ts`），
  与租户级白名单并存。

### 4.2 工具调用读 / 工具调用写
- 门控集中在**网关的 `McpRegistry.call`** 一处；工具自身的 `meta.sensitivity` /
  `dataScope` 由 **MCP 服务器自己**执行（`packages/mcp-hub/src/servers/business.ts:33`），
  **网关管不到** —— 这正是缺口 2、3 的来源。
- 审批单**消费后不可重放**（`packages/gateway/src/mcp/registry.ts:244`），
  这是幂等的一半；另一半（下游真实写入的幂等键）尚未实现（路线图 C8）。
- `readOnly` 目前**只用于声明**（`packages/gateway/src/routes/mcp.ts:50`），
  **不参与门控判定** —— B5 的工具契约设计稿要处理这件事（待评审）。
- **部门可见性只在网关侧与知识 server 侧被测过**：business server 的行级过滤
  （`packages/mcp-hub/src/servers/business.ts:33`）没有直接断言（§3 第 2、3 条）。
- **控制台写入路径绕过了二次校验**（§3 第 4 条）：它用提权身份构造 identity，
  MCP 侧的部门 / 密级校验因此被整段跳过。

### 4.3 知识检索
- 过滤发生在**召回之前**（`packages/mcp-hub/src/servers/knowledge.ts:183`），
  不可见文档不参与排序 —— 这比「召回后再过滤」强，但也意味着
  **过滤条件本身成了信息侧信道**（不同部门看到的候选集不同）。
- 检索后端的出网**没有守卫**（缺口 4）。

### 4.4 出站调用
- 守卫是**启动期**的（`packages/gateway/src/main.ts:49` → `packages/gateway/src/llm/egress.ts:81`）：
  生产环境没配出网代理就**启动失败**，不会带着裸连上线。
- **但有两条旁路**（§3 第 6、7 条）：OTLP 导出裸 `fetch`、
  自定义 Provider 的 `dynamicHost` 绕过静态白名单。
  写「必须」是因为主路径的守卫确实在且有测试，**不是说所有出网都被管住了**。
- `mcp-hub` 是**独立进程**，它自己的出网（检索后端）不在网关这道守卫里。
- 涉密出网有**三层**：护栏层（可配关闭）、策略层（`deny-confidential-egress`）、
  路由层（只保留本地目标，**不可配置**）—— 最底那层才是真兜底。

## 5. 测试映射

| 契约条款 | 测试文件 | 关键用例 |
|---|---|---|
| 租户工具白名单 / 写工具审批消费不可重放 / 出口脱敏 | `tests/data-protection.test.ts` | 「直接调用写工具必须带匹配审批，审批消费后不能重放」 |
| 策略 CEL 评估与默认策略 | `tests/policy.test.ts` | 「策略引擎默认策略」「自定义策略」 |
| PII 脱敏 / 注入检测 / 密级与出网路由 | `tests/guardrails.test.ts` | 「数据分级与出网路由」「出网分级对护栏的影响」 |
| 出网代理与启动守卫 | `tests/egress-proxy.test.ts` | 「出网代理启动守卫 assertEgressProxyConfigured」 |
| 召回前过滤（租户 / 部门 / 密级） | `tests/knowledge.test.ts` | 「召回前过滤」 |
| 知识文档可见性与写操作授权 | `tests/knowledge-api.test.ts`、`tests/knowledge.test.ts` | 「知识文档可见性」「知识库写操作的部门与密级授权」 |
| HITL 中断收口 / 部门范围口径 | `tests/workflow-hardening.test.ts` | 「HITL 中断收口」「部门范围口径」 |
| 节点超时与重试 | `tests/workflow-resilience.test.ts` | 「节点级超时与重试策略可配」 |
| 预算三级体系 | `tests/budget.test.ts` | 「预算三级体系」 |
| 撤权 epoch（停用 / 改密 / 降权后旧令牌失效） | `tests/auth-epoch.test.ts` | 「撤权后旧令牌被拒，新令牌放行」「权威源不可用时 fail-closed」 |
| 直接改 Keycloak 的对账 | `tests/epoch-reconciliation.test.ts` | 「授权状态被外部改动 → 撤权并记下新基线」「Keycloak 不可达 → 不撤权」 |
| 审计与追踪留痕 | `tests/audit-query.test.ts`、`tests/observability.test.ts` | 「审计检索维度与游标分页」「Trace → Langfuse 属性映射」 |
| Agent 节点的工具集合收敛 / 审批点缺失即拒 / 副作用不明不重放 | `tests/workflow-nodes.test.ts` | 「Agent 节点拒绝需人工确认的工具」「模型请求了允许集合外的工具时直接拒绝，不执行」 |
| 恢复时的副作用判定与重放边界 | `tests/workflow-recovery.test.ts` | 「已落地的写拒绝重放」「不确定副作用需人工确认」 |
| `__ctx` 透传与缺失时的最小权限兜底 | `tests/mcp-ctx-passthrough.test.ts` | 「`__ctx` 完整传下去命中 d-east」「`__ctx` 缺失按最小权限」 |
| 出网分级（本地 / 外部混合目标） | `tests/provider-security.test.ts` | 「混合本地与外部按外部级别执行护栏」 |

## 6. 验收规则

**新增或修改一条门控时，必须同时做完这四件事**：

1. **同步矩阵** —— 在 §2 的对应格子里写清状态、实现位置与测试文件；
   没有落进任何格子的门控等于不存在。
2. **归类** —— 每条门控必须归入 §1.3 的一个状态词。
   `不适用` 与 `当前缺口` 都**要写理由**，不能只写状态。
3. **两条测试** —— 每条 `必须` 的门控必须有**正向与拦截两条路径**的测试：
   正向（该放行时放行）+ 拦截（该拒绝时拒绝）。
   只测一条等于没测 —— 这正是本仓反复踩的坑（R-02）。
4. **过守卫** —— `npx vitest run tests/gating-contract.test.ts` 必须全绿：
   矩阵无空格子、状态词合法、`必须` 的门控都引用了**真实存在**的测试文件、
   文档里出现的每个 `tests/*.test.ts` 路径都存在。

**把「当前缺口」升级为「必须」的唯一方式是补上对应测试** ——
不允许只改文档里的状态词。

## 7. 本文档的局限

| 局限 | 说明 |
|---|---|
| 只覆盖 5 条路径 | 路线图明确「第一批只覆盖 5 条路径，不求全」。审批恢复、对象存储、审计写入等路径尚未进矩阵 |
| 矩阵只回答「在不在」 | 不回答门控之间的先后顺序，也不回答「绕过会怎样」的定量影响 |
| 状态是**人工判定** | 「必须 / 弱 / 会话可选」的判定基于代码阅读与既有文档，**没有自动推导**；机器只能校验格式与引用是否存在 |
| 测试映射只到**文件级** | 没有逐条用例级映射 —— 用例名会变，文件路径相对稳定 |
| 引用的是**当前 HEAD** | 门控位置会随重构漂移；守卫只校验「文件存在」，**不校验行号仍然指向同一段代码** |

> 最后一条是已知盲区，写在这里而不是藏起来：
> 引用带行号是为了可核对，但行号会漂 —— 真正的长期解法是**用符号名而不是行号**，
> 本轮还没做到。
