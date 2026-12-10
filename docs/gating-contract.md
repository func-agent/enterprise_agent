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
| 必须 · 实现 `packages/agent-core/src/workflow/nodes.ts:491`（`allowedTools` 圈定 Agent 节点工具子集；点名了却不在目录里 = 越权直接拒）+ `packages/gateway/src/llm/router.ts:257`（租户模型白名单）· 测试 `tests/workflow-nodes.test.ts` · 模型白名单那半边**已有直接断言**（**第十七批**）：`tests/tenant-model-allowlist.test.ts` —— 不在白名单即 **403** 且**上游一次都没被调用**（门在发请求**之前**）；在白名单里放行；白名单**为空 = 不限制**（既有语义）；租户停用 / 虚拟模型不存在同样被拒；**同一道守卫在 `chat` 与 `embed` 两处实现，两处都钉住** | 必须 · 实现 `packages/gateway/src/llm/router.ts:257`（租户模型白名单，工作流节点经网关调用时生效）· 测试 `tests/tenant-model-allowlist.test.ts`（**第十七批**补上直接断言）：模型不在租户白名单 → **403** 且**上游 Provider 一次都没被调用** · 旁证 `tests/workflow-dag.test.ts` | 必须 · 实现 `packages/gateway/src/mcp/registry.ts:288`（写工具必须先有匹配审批）+ `packages/agent-core/src/workflow/nodes.ts:186`（审批单与运行 / 身份 / 工具 / 参数绑定校验）· 测试 `tests/data-protection.test.ts` · 审批由 `ToolSpec.requiresConfirmation` 兜底；内置策略 `deny-write-tools-without-approval` **默认关闭**（`packages/gateway/src/policy/engine.ts:115`） | 必须 · 实现 `packages/gateway/src/mcp/registry.ts:288`（写工具必须先有匹配审批）+ `packages/agent-core/src/workflow/nodes.ts:186`（审批单与运行 / 身份 / 工具 / 参数绑定校验）· 测试 `tests/data-protection.test.ts` | 必须 · 实现 `packages/agent-core/src/workflow/service.ts:105`（每次运行都重算资源范围）+ `packages/platform-core/src/identity.ts`（部门范围口径同源）· 测试 `tests/workflow-hardening.test.ts` | 会话可选 · 实现 `packages/platform-core/src/identity.ts`（部门范围由 `identityDepartmentIds` 交给下游工具消费）· 测试 `tests/workflow-hardening.test.ts` | 必须 · 实现 `packages/gateway/src/llm/egress.ts:81`（生产必须配出网代理）+ `packages/gateway/src/main.ts:49`（启动守卫）· 测试 `tests/egress-proxy.test.ts` · 工作流节点调模型 / 调工具都经网关，出网门控与其它路径同源 · **身份准入（Batch 2 / C6）**：受限身份经网关出网同样被拒（策略 `deny-unconfirmed-identity-egress` **默认开**，`packages/gateway/src/policy/engine.ts:102`）· 测试 `tests/identity-admission.test.ts` | 必须 · 实现 `packages/gateway/src/mcp/registry.ts:370`（检索成功签发证据记录）+ `packages/agent-core/src/runtime.ts`（输出层按 `evidence:<ID>` 重新校验并下钻真实片段）· 测试 `tests/evidence.test.ts` · **工作流节点的输出层（`packages/agent-core/src/workflow/nodes.ts:397`）尚未接引用校验**（见 §3 第 9 条）· 默认关闭（`EVIDENCE_ENABLED=false`） | 必须 · 实现 `packages/workflow-core/src/runtime.ts:922`（步骤不完整 → 禁止产生副作用）+ `packages/workflow-core/src/runtime.ts:925`（副作用结果不明 → **禁止自动重放**）+ `packages/agent-core/src/workflow/service.ts:166`（恢复时重算资源范围）+ `packages/agent-core/src/workflow/nodes.ts:425`（审批未完成不许恢复）· 测试 `tests/workflow-recovery.test.ts` / `tests/workflow-hardening.test.ts` |
| 工具调用读 | 不适用 · 读工具由调用方显式指定，不做意图路由 | 必须 · 实现 `packages/gateway/src/mcp/registry.ts:175`（不在租户工具白名单即拒绝）· 测试 `tests/data-protection.test.ts` | 不适用 · 只读工具不要求确认（`requiresConfirmation` 为假）；写工具见「工具调用写」一列 | 必须 · 实现 `packages/gateway/src/mcp/registry.ts:256`（`dept_ids` 按部门并集透传）+ `packages/mcp-hub/src/servers/knowledge.ts:170`（部门越权直接拒）· 测试 `tests/mcp-ctx-passthrough.test.ts` · **外部 MCP 的身份断言**（Batch 2 / C4）：外部收不到明文 `__ctx`，只收签名断言，服务端校验后覆盖 `__ctx` · 测试 `tests/mcp-external-identity.test.ts` · **内部 MCP 的身份断言**（第十六批）：内部也要求签名断言（audience `eap-internal-mcp`），收不到即 401，断言身份**覆盖**明文 `__ctx` · 测试 `tests/mcp-internal-identity.test.ts` · business server 的行级过滤（`packages/mcp-hub/src/servers/business.ts:33`）**无直接断言**（见 §3） | 必须 · 实现 `packages/mcp-hub/src/servers/business.ts`（按部门范围过滤数据行 · **第十八批把实现修好了** —— 原来的过滤**恒真放行**，见 §3 第 2 条）· 测试 `tests/business-dept-scope.test.ts`（**第十八批**补上直接断言）· 旁证 `tests/knowledge.test.ts` · **身份准入（Batch 2 / C6）**：无有效部门的受限身份**只放行 `deptId='all'`** 的非涉密文档（`packages/gateway/src/routes/knowledge.ts:57`）· 测试 `tests/identity-admission.test.ts` | 必须 · 实现 `packages/gateway/src/llm/egress.ts:81`（生产必须配出网代理）· 测试 `tests/egress-proxy.test.ts` · 内部工具在域内执行；**外部 MCP 是跨信任域**（Batch 2 / C4）：目标必须 https + 主机白名单（`packages/platform-core/src/mcp-assertion.ts` 的 `assertExternalMcpTargetAllowed`）· 测试 `tests/mcp-external-identity.test.ts` · **检索后端可指向任意外部地址**是「知识检索」那一行的缺口（见 §3 第 5 条） | 必须 · 实现 `packages/gateway/src/mcp/registry.ts:370`（知识检索签发 `evidence:<ID>`，模型只能引用服务端签发的 ID）· 测试 `tests/evidence-gateway.test.ts` · **只覆盖 `knowledge.search`** —— 其它只读工具（`chatbi.query` 等）不签发证据，其返回值仍可被模型当事实引用 | 不适用 · 同步调用没有「恢复」语义；重试归 Agent 运行时管 |
| 工具调用写 | 不适用 · 写工具由调用方显式指定，不做意图路由 | 必须 · 实现 `packages/gateway/src/mcp/registry.ts:175` + `packages/gateway/src/policy/engine.ts:110`（写工具无审批不许调用）· 测试 `tests/data-protection.test.ts` | 必须 · 实现 `packages/gateway/src/mcp/registry.ts:288` + `packages/platform-core/src/types.ts:214`（`requiresConfirmation` 契约）· 测试 `tests/data-protection.test.ts` · **身份准入（Batch 2 / C6）**：受限身份**禁止任何写入**（路由层 403 `identity_attributes_unconfirmed`，`packages/gateway/src/routes/knowledge.ts:146`；MCP 侧再拦一道，`packages/mcp-hub/src/servers/knowledge.ts:322`）· 测试 `tests/identity-admission.test.ts` | 必须 · 实现 `packages/gateway/src/mcp/registry.ts:256` + `packages/mcp-hub/src/servers/knowledge.ts:337`（只能写本部门、不能抬高密级）· 测试 `tests/knowledge.test.ts` · 审批后的写入**不再提权**（**第十九批**收口，见 §3 第 4 条）：执行身份 = **申请人本人**（审批绑定本来就要求 `approval.userId === identity.userId`），其角色 / 部门 / 密级取**申请时记录的真实范围** → 非管理员申请人**真的**受这半边校验约束 · 测试 `tests/approval-write-scope.test.ts` | 必须 · 实现 `packages/mcp-hub/src/servers/business.ts`（写侧的**部门范围校验**：受限身份 / 无有效部门 / 目标部门越权 → 拒绝 · **第十八批补上的**，原来**根本没有**这道校验）· 测试 `tests/business-dept-scope.test.ts` · 旁证 `tests/knowledge.test.ts` | 必须 · 实现 `packages/gateway/src/llm/egress.ts:81`（生产必须配出网代理）· 测试 `tests/egress-proxy.test.ts` · 内部写工具在域内执行；**外部 MCP 是跨信任域**（Batch 2 / C4，同上：https + 主机白名单）· 测试 `tests/mcp-external-identity.test.ts` · **内部 MCP 的身份断言**（第十六批）：内部也要求签名断言，收不到即 401（**写工具同样进不来**）· 测试 `tests/mcp-internal-identity.test.ts` · 外部副作用由被调服务自己负责出网 | 弱 · 实现 `packages/gateway/src/mcp/registry.ts:395`（写结果带 `traceId`，与审批单绑定）· 测试 `tests/data-protection.test.ts` · **写工具不签发证据**（首版明确不做「写工具自动签事实」）—— 写结果的真实性仍只靠审批单与审计 | 会话可选 · 实现 `packages/gateway/src/mcp/registry.ts:312`（审批单消费后不可重放）+ `packages/workflow-core/src/runtime.ts:925`（副作用结果不明 → 禁止自动重放）· 测试 `tests/workflow-nodes.test.ts` / `tests/data-protection.test.ts` · **没有幂等键**（`packages/platform-core/src/types.ts:206`），无法区分「已写未记」与「未写」（C8 处理） |
| 知识检索 | 不适用 · 检索后端由部署配置决定，不按意图分流 | 必须 · 实现 `packages/mcp-hub/src/servers/knowledge.ts:141`（知识工具走租户工具白名单）· 测试 `tests/knowledge.test.ts` | 不适用 · 检索是只读操作 | 必须 · 实现 `packages/mcp-hub/src/servers/knowledge.ts:8`（密级准入 `CLEARANCE`）+ `packages/mcp-hub/src/servers/knowledge.ts:214`（召回前按密级过滤）· 测试 `tests/knowledge.test.ts` | 必须 · 实现 `packages/mcp-hub/src/servers/knowledge.ts:160`（部门范围）+ `packages/mcp-hub/src/servers/knowledge.ts:214`（召回前过滤，**不可见文档不参与排序**）· 测试 `tests/knowledge.test.ts` · **身份准入（Batch 2 / C6）**：受限身份的检索范围收窄到 `deptId='all'`（与控制台列表同口径，`packages/platform-core/src/identity.ts:16`）· 测试 `tests/identity-admission.test.ts` | 当前缺口 · 实现 `packages/mcp-hub/src/retrieval/http-json.ts`（检索后端可指向任意外部地址）· 缺「检索后端地址过出网守卫」的断言**与实现**（见 §3 第 5 条） | 必须 · 实现 `packages/platform-core/src/evidence.ts`（服务端签发 + 按 ID 重新校验 + 十种拒绝原因）+ `packages/gateway/src/mcp/registry.ts:370`（签发）+ `packages/agent-core/src/evidence.ts`（输出层核验 + 下钻片段）· 测试 `tests/evidence.test.ts` · 评测集 `tests/evidence-eval.test.ts`：17 条样本 / 9 类别，误报 **0** · 漏报 **0** · **默认关闭**（`EVIDENCE_ENABLED=false`，待评测的保守选择）· 首版只提示、不硬阻断 | 不适用 · 检索无中断恢复语义 |
| 不适用 · 出站目标由模型路由决定，不在出站这一层做意图判定 | 必须 · 实现 `packages/gateway/src/llm/router.ts:376`（涉密目标只保留本地 provider）· 测试 `tests/guardrails.test.ts` | 不适用 · 出站调用不是工具调用 | 必须 · 实现 `packages/gateway/src/policy/engine.ts:71`（`deny-confidential-egress`）+ `packages/gateway/src/llm/router.ts`（涉密主体**与涉密文本**都只保留本地目标，**这层不可配置** · **第二十批**把文本级判定也提上来了）+ `packages/gateway/src/guardrails/index.ts:228`（可被 `GUARDRAILS_BLOCK_CONFIDENTIAL_EGRESS` 关掉，但**关掉只改「怎么反应」不改「能不能保护」** —— 关掉后涉密文本**改走本地目标**，没有本地目标则**拒绝**）· 测试 `tests/guardrails.test.ts` + `tests/confidential-egress-gate.test.ts` | 必须 · 实现 `packages/gateway/src/policy/engine.ts:71`（`deny-confidential-egress`）· 测试 `tests/guardrails.test.ts` · **身份准入（Batch 2 / C6）**：受限身份**禁一切商业模型外发**（策略 `deny-unconfirmed-identity-egress`，`packages/gateway/src/policy/engine.ts:102`，**默认开** + 路由层只保留本地目标 `packages/gateway/src/llm/router.ts:386`）· 测试 `tests/identity-admission.test.ts` | 必须 · 实现 `packages/gateway/src/llm/egress.ts:81`（生产必须配出网代理）+ `packages/gateway/src/main.ts:49`（启动守卫）+ `packages/gateway/src/llm/providers.ts:208`（域名白名单）· 测试 `tests/egress-proxy.test.ts` · **两条旁路**：OTLP 导出走裸 `fetch`（`packages/gateway/src/observability/tracing.ts:233`）、自定义 Provider 的 `dynamicHost` 绕过静态白名单（`packages/gateway/src/llm/providers.ts:210`） | 必须 · 实现 `packages/gateway/src/llm/egress.ts:81`（生产必须配出网代理）+ `packages/gateway/src/main.ts:49`（启动守卫）· 测试 `tests/egress-proxy.test.ts` | 不适用 · 出站响应不是可引用的事实 · 首版明确不覆盖无工具支撑的 `public_web` 类型 | 不适用 · 出站调用无恢复语义 |

## 3. 当前缺口清单

矩阵里的「当前缺口」和这一节就是待办，**每条都写清缺的是「一条断言」还是「一段代码」**：

| # | 路径 × 门控 | 位置 | 缺什么 | 性质 |
|---|---|---|---|---|
| 1 | 工作流节点执行 × 路由意图 | `packages/gateway/src/llm/router.ts:257`（`chat`）与 `:687`（`embed`） | ✅ **已收口**（2026-12-10 第十七批）：「模型不在租户白名单 → 调用被拒」的断言已补上 —— 不在白名单 → **403** 且**上游 Provider 一次都没被调用**（门在发请求**之前**）；在白名单里放行（正向对照）；白名单**为空 = 不限制**（既有语义）；租户停用 / 虚拟模型不存在同样被拒 · ⚠ 同一道守卫在 **`chat` 与 `embed` 两处各写了一份** → **两处都钉了**（反向验证：只废掉其中一处，另一处仍绿 → 两条用例互相独立） | ~~**缺测试**~~ → 已补 |
| 2 | 工具调用读 × 部门可见性 | `packages/mcp-hub/src/servers/business.ts` | ✅ **已收口**（2026-12-10 第十八批）：**这一条原先被归成「缺测试」，实际是「缺代码」** —— 写断言的过程把三个真缺陷逼了出来：① mock 的**待办行压根没有 `dept` 字段** → 过滤里「没有部门归属就放行」那一支**恒真** → **跨部门读得到别人的行**；② mock 的**合同 `dept` 用中文名**（`华东`）而上下文里是**部门 id**（`dept-east`）→ 两套口径**对不上** → 非管理员**一条合同都看不到**（过度过滤，与本条门控的目标相反）；③ 过滤对「没有部门归属」的记录**默认放行**（fail-open）→ 现在改成 **fail-closed**（非管理员不可见）· 判据已补（`tests/business-dept-scope.test.ts`）：跨部门读不到别人的行 · 自己提的单据可见 · 多部门用户可见并集 · admin 全见 · 无部门归属的记录非 admin 不可见 | ~~**缺测试**~~ → 实为**缺代码**，已补代码 + 补断言 |
| 3 | 工具调用写 × 部门可见性 | 同上 | ✅ **已收口**（2026-12-10 第十八批）：**同样是「缺代码」而不是「缺测试」** —— 两个写工具（`business.write.submit_expense` / `business.write.approve_task`）**根本没有部门校验**：只判**角色**（admin/manager），不判**部门** → 部门外的 manager 能审批**别的部门**的待办 · 现在补上（口径与知识库**同源**）：受限身份（`missing_attributes` 非空）拒绝 · 无有效部门拒绝 · 目标部门必须在调用者的部门范围内 · 判据已补（`tests/business-dept-scope.test.ts`）：指定别的部门拒绝 · 审批别的部门的待办拒绝 · 本部门放行 | ~~**缺测试**~~ → 实为**缺代码**，已补代码 + 补断言 |
| 4 | 工具调用写 × 部门可见性 | `packages/gateway/src/routes/knowledge.ts`（审批后执行） | ✅ **已收口**（2026-12-10 第十九批）：审批通过后的执行**不再用硬编码的提权身份**（原来 `role: 'platform-admin'` + `sensitivity: 'confidential'` + 目标部门）—— 那次执行让 MCP 侧的部门 / 密级二次校验**对着一个虚构身份**跑，**永远不可能失败** → 那是装饰品。现在：① 审批单**记录申请时的身份范围**（`ApprovalIdentityScope`）—— 平台**没有** `userId → 身份` 的存储（身份来自令牌），执行时**无法**事后重建申请人的部门与密级，而审批绑定又要求 `approval.userId === identity.userId`（`packages/gateway/src/mcp/registry.ts`）→ 执行身份**必须**是申请人本人 → 范围**必须**随审批单存下来；② 执行时用它构造 identity（**不**提权）；③ **老审批单**没有这个字段 → **fail-closed**（拒绝执行）· ⚠ **剩余边界（如实记录）**：**管理员**申请人走这条路时，MCP 侧的 admin 逃逸口**仍然生效**（管理员跨部门写是**平台的能力**，不是漏洞）；收口的是「**非管理员**的请求被提权执行」这条洞 | ~~**缺代码**~~ → 已补 |
| 5 | 知识检索 × 出站策略 | `packages/mcp-hub/src/retrieval/http-json.ts` | ✅ **已收口**（2026-12-10 第十四批）：请求**发出前**过出网守卫（`platform-core` 的 `isEgressTargetAllowed`）—— 公网主机**既不在 `EGRESS_ALLOWED_HOSTS` 里、也不是内网/集群服务名** → 直接拒绝。⚠ mcp-hub **不能**用网关的 `egressFetch`（依赖方向 gateway → mcp-hub）→ 这条路径**只**有应用层判定，**不经 Envoy** | ~~**缺代码**~~ → 已补 |
| 6 | 出站调用 × 出站策略 | `packages/gateway/src/observability/tracing.ts:233` | ✅ **已收口**（2026-12-10 第十四批）：导出**前**过出网守卫（拒绝时**不构造 OTLP body**、**不发任何请求**），并改走 `egressFetch` → **经 Envoy 唯一出口**（SNI 白名单在那一层） | ~~**缺代码**~~ → 已补 |
| 7 | 出站调用 × 出站策略 | `packages/gateway/src/llm/providers.ts:210` | ✅ **已收口**（2026-12-10 第十四批）：`dynamicHost` 分支原来判「hostname **等于**它」→ **恒真**（主机名就来自同一个 `baseUrl`）→ 白名单形同虚设。现在自定义 Provider 的主机必须**要么**在 `EGRESS_ALLOWED_HOSTS` 里、**要么**是内网/集群服务名；内置商业 Provider 仍**只认白名单**（两套规则互斥） | ~~**缺代码**~~ → 已补 |
| 8 | 出站调用 × 数据密级 | `packages/gateway/src/guardrails/index.ts:228` + `packages/gateway/src/llm/router.ts` | ✅ **已收口**（2026-12-10 第二十批）：⚠ **原判断有误** —— 「路由层兜底仍在」**不成立**：路由层的本地目标过滤只按 **`identity.sensitivity`** 判，**管不到「文本被判为涉密」这一路** → **声明为 internal、但文本含机密标记**的请求，在护栏那层关掉之后**就能出网**（实测：商业 Provider 被调用）。改法：把**文本级密级判定**提升到**不可关**的**路由层** —— 文本被判为涉密 → 同样**只保留本地目标**；没有本地目标 → **拒绝**。⇒ 开关**不再是**「能不能保护」的开关，只是「护栏那层是**直接拦截**还是**改走本地**」的开关 | ~~**可配置的门控**~~ → 已补（保护本身**不可关**） |
| 9 | 工作流节点执行 × 证据真实性 | `packages/agent-core/src/workflow/nodes.ts` 的 `llm:1` | ✅ **已收口**（2026-12-10 第十五批）：工作流的 **LLM 节点输出层**现在也按 `evidence:<ID>` **重新校验**（与 Agent 运行时**同一个**判定、同一个开关 `config.evidence.enabled`、同一条「无效引用不附加任何内容 · 核验失败不阻断」的约定）。核验用的 `sessionId` / `runId` 是 `context.run.id` —— 与证据**签发时**用的是同一组值，否则会被判成 `session_mismatch` **误报** | ~~**缺代码**~~ → 已补 |
| 10 | 工具调用读 / 写 × 工具权限 | `packages/mcp-hub/src/server-base.ts`（内部 MCP 监听 `0.0.0.0`） | ✅ **已收口**（2026-12-10 第十六批）：内部 MCP 也走**签名断言** —— 网关调内部 MCP 时带上 `__assertion`（audience `eap-internal-mcp`，**一把共享密钥**，内部本就是同一信任域），内部 MCP **收不到就 401**，收到则用**断言里的身份覆盖**明文 `__ctx`（伪造的明文一律作废）。**生产环境没配密钥 → 拒绝启动**（fail-closed）；本地留空 = 保持明文现状，不回归 POC · ⚠ 内部共用一把密钥 → 内部三台 MCP 之间**可以互相冒充**（同一信任域，设计如此） | ~~**缺代码**~~ → 已补 |
| 11 | 工具调用读 / 写 × 出站策略 | `packages/mcp-hub/src/client.ts`（外部 MCP 连接） | ✅ **已收口**（2026-12-10 第十七批）：判据已补 —— 白名单里的外部 MCP 回 **307** 指向**未授权主机** → **未授权主机一个请求都收不到**（平台**不会**带着断言连过去）；**反向对照**：**同源** 307 **照常跟随**（证明这条策略不是「一律不跟」） · 同时把策略**显式**写进代码：`redirectPolicy: 'same-origin'` —— SDK 的默认值**本来就是**同源，但**依赖默认值 = 依赖上游实现细节**，SDK 一改默认（或有人传 `'follow'`）这道门控就**静默失效**且**不报错** | ~~**缺测试**~~ → 已补 |

> **「缺测试」与「缺代码」不是一回事**：第 4 条**光补测试补不出来** —— 守卫在，但这条路径绕过它，
> 得改代码（属于 Batch 2 的实施项，不是本文档能解决的）。
> ⚠ **第十八批的教训**：第 2、3 条原被归成「缺测试」，**写断言时才发现是「缺代码」** ——
> 「缺测试」这个判断本身**也会错**，所以每条都要**动手写一次断言**才能定性。
> （第十九批已把第 4 条也收掉 —— 它确实需要改代码。）
>
> **第 5、6、7 条已于 2026-12-10 收口**（第十四批）——
> 三条出网旁路统一收敛到 `platform-core` 的 `egress-policy.ts`：
> 判定**一处**说了算，`gateway` 与 `mcp-hub` **都**用它。
> **第 9 条已于 2026-12-10 收口**（第十五批）—— 工作流的 LLM 节点输出层接上引用核验。
> **第 10 条已于 2026-12-10 收口**（第十六批）—— 内部 MCP 也走签名断言
> （与外部**同一套机制**，但内部是**一把共享密钥 + 一个 audience**，同一信任域）；
> 配套：内部 MCP 的生产启动守卫 `assertInternalMcpAssertionConfigured`（fail-closed）。
> **第 1、11 条已于 2026-12-10 收口**（第十七批）—— 租户模型白名单的直接断言（`chat` 与 `embed` 两处）
> + 外部 MCP 的**重定向策略**判据（并把策略**显式**写进代码，不依赖 SDK 默认值）。
> **第 2、3 条已于 2026-12-10 收口**（第十八批）—— business 的读 / 写部门范围。
> ⚠ **这两条原先被归成「缺测试」，写断言时才发现是「缺代码」**：
> 过滤**恒真放行**（待办行没有 `dept` 字段）、合同用**中文名**与上下文口径对不上、
> 写工具**根本没有部门校验**。**光补断言补不出来** —— 那三条实现也一并改了。
> **第 4 条已于 2026-12-10 收口**（第十九批）—— 审批后的写入**不再提权**：
> 执行身份 = **申请人本人**，权限取**申请时记录的真实范围**；老审批单 → **fail-closed**。
> **第 8 条已于 2026-12-10 收口**（第二十批）—— 「涉密内容不出网」的**保护本身不可关**：
> 文本级密级判定提升到**不可关**的路由层（关掉护栏开关 → 改走本地目标，没有本地目标则拒绝）。
> **⚠ §3 的 11 条缺口至此全部收口（0 条剩余）** —— 但**不代表**矩阵里所有格子都已实证：
> 缺口清单只记「**当时**查出来的那些」，**新增的门控**要**自己补断言**（本仓的规矩）。

## 4. 每条路径的当前已知边界

### 4.1 工作流节点执行
- 节点执行**经网关**完成（`packages/agent-core/src/workflow/nodes.ts:293`、`:323` 用用户的
  `accessToken` 调网关），所以网关那道门控**同样生效** —— 但这也意味着
  **工作流路径的授权强度 = 网关路径的授权强度**，没有额外加固。
- 恢复（`resume` / `recover`）会**重算资源范围**（`packages/agent-core/src/workflow/service.ts:105`），
  但**不重新校验审批单以外的用户当前状态**（撤权 epoch 只在**建立连接**时判，见
  `docs/security.md` 的「撤权 epoch」一节）—— **已建立的流不掐断**。
- Agent 层的模型额度与运行级额度是**另一套**门控（`tests/workflow-nodes.test.ts`），
  与租户级白名单并存。
- **工作流节点的输出层没有接引用校验**（缺口 9）：证据在网关侧照常签发，
  但知识节点只把命中当 `sources` 暴露，输出里的 `evidence:<ID>` 不会被重新校验。

### 4.2 工具调用读 / 工具调用写
- 门控集中在**网关的 `McpRegistry.call`** 一处；工具自身的 `meta.sensitivity` /
  `dataScope` 由 **MCP 服务器自己**执行（`packages/mcp-hub/src/servers/business.ts:33`），
  **网关管不到** —— 这正是缺口 2、3 的来源。
- 审批单**消费后不可重放**（`packages/gateway/src/mcp/registry.ts:312`），
  这是幂等的一半；另一半（下游真实写入的幂等键）尚未实现（路线图 C8）。
- `readOnly` 目前**只用于声明**（`packages/gateway/src/routes/mcp.ts:50`），
  **不参与门控判定** —— B5 的工具契约设计稿要处理这件事（待评审）。
- **部门可见性只在网关侧与知识 server 侧被测过**：business server 的行级过滤
  （`packages/mcp-hub/src/servers/business.ts:33`）没有直接断言（§3 第 2、3 条）。
- ~~**控制台写入路径绕过了二次校验**~~（§3 第 4 条）—— **第十九批已收口**：
  审批后的执行**不再提权**，执行身份 = **申请人本人**（权限取**申请时记录的真实范围**），
  老审批单 → **fail-closed**。
  ⚠ **剩余边界**：**管理员**申请人走这条路时，MCP 侧的 admin 逃逸口**仍然生效**
  （管理员跨部门写是**平台的能力**）；收口的是「**非管理员**的请求被提权执行」那条洞。
- **空部门既不是「无权限」也不是「有权限」**（Batch 2 / C6）：
  `ctxDepartments()` 只返回**有效**部门（空串不算部门，与
  `canViewKnowledgeDoc` 的 `!!deptId` 同口径），于是「无有效部门」时写入与删除都被拒
  （`packages/mcp-hub/src/servers/knowledge.ts:334`）。
  ⚠ 这道守卫曾经是**死的** —— 旧实现把空串也算成一个部门，
  `depts.size === 0` **永远不可达**，而 `depts.has('')` 为真 ⇒ 空部门写入被放行。
  见 `docs/implementation-roadmap.md` 的 C6 节「判据缺陷与加固」。

### 4.3 知识检索
- 过滤发生在**召回之前**（`packages/mcp-hub/src/servers/knowledge.ts:214`），
  不可见文档不参与排序 —— 这比「召回后再过滤」强，但也意味着
  **过滤条件本身成了信息侧信道**（不同部门看到的候选集不同）。
- 检索后端的出网**没有守卫**（缺口 5）。
- **证据链覆盖这一条路径**（Batch 2 / C1）：检索成功时服务端签发 `evidence:<ID>`，
  输出层按 ID 重新校验并下钻真实片段。
  三个已知边界：① **默认关闭**（`EVIDENCE_ENABLED=false`，待评测的保守选择）；
  ② **只覆盖 `knowledge.search`**，写工具不签发；
  ③ **可追溯 ≠ 逐句蕴含 ≠ 业务正确** —— 答案可能仍然答错，只是引用是真的。

### 4.4 出站调用
- 守卫是**启动期**的（`packages/gateway/src/main.ts:49` → `packages/gateway/src/llm/egress.ts:81`）：
  生产环境没配出网代理就**启动失败**，不会带着裸连上线。
- **但有两条旁路**（§3 第 6、7 条）：OTLP 导出裸 `fetch`、
  自定义 Provider 的 `dynamicHost` 绕过静态白名单。
  写「必须」是因为主路径的守卫确实在且有测试，**不是说所有出网都被管住了**。
- `mcp-hub` 是**独立进程**，它自己的出网（检索后端）不在网关这道守卫里。
- 涉密出网有**三层**：护栏层（可配关闭）、策略层（`deny-confidential-egress`）、
  路由层（只保留本地目标，**不可配置**）—— 最底那层才是真兜底。

### 4.5 身份准入（跨切面，Batch 2 / C6）
- 身份属性缺失时**不再静默兜底**（原来兜底 `dept-general` + `internal`）：
  缺哪个属性就记哪个（`packages/platform-core/src/identity.ts:35`），
  身份因此进入**受限状态**（`packages/platform-core/src/identity.ts:50`）。
- 受限身份的边界是**只读公开资源**：
  能看 `deptId='all'` 的非涉密文档（`packages/gateway/src/routes/knowledge.ts:57`），
  **禁止写入**（`packages/gateway/src/routes/knowledge.ts:146` +
  `packages/mcp-hub/src/servers/knowledge.ts:322`），
  **禁止一切商业模型外发**（策略 `deny-unconfirmed-identity-egress`，
  `packages/gateway/src/policy/engine.ts:102` **默认开** +
  路由层只保留本地目标 `packages/gateway/src/llm/router.ts:386`，
  这层**不可配置**，是真正的兜底）。
- 这道门控**默认开、不加开关**（用户 2026-12-08 拍板）——
  不留「可以关掉的安全门控」这种缺口。
- ⚠ **它拦不住伪造 `__ctx`**：MCP 侧直接信任网关下发的 `__ctx`，
  伪造方只要**不写** `missing_attributes` 就能冒充「已确认身份」。
  → **已由 §3 第 10 条收口**（第十六批）：内部 MCP 现在**要求签名断言**，
  收不到就 **401**，且用**断言里的身份覆盖**明文 `__ctx`；
  **C6 的准入门控强度 = 网关签发断言的可信度**，不再是 MCP 侧的自证。
  剩余的残余风险是「**拿到共享密钥**的内部容器可以冒充」—— 内部是同一信任域，
  这与「谁在同网络里」是同一个问题，靠**部署侧隔离**（密钥文件 0600 + 不外发）收口。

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
| **内部 MCP 的身份断言**（§3 第 10 条 · 第十六批） | `tests/mcp-internal-identity.test.ts` | 「伪造的明文 `__ctx`（没有断言）→ 401」「带正确断言 → 工具看到的身份来自断言（明文被覆盖）」「audience 不对的断言 → 被拒」「生产环境没配密钥 → 拒绝启动」「密钥文件缺条目 / 权限太开 / 非法 JSON → 明确失败」 |
| **租户模型白名单**（§3 第 1 条 · 第十七批） | `tests/tenant-model-allowlist.test.ts` | 「模型不在租户白名单 → 403 且上游一次都没被调用」「模型在白名单里 → 放行」「白名单为空 → 不限制」「嵌入路径（`embed`）同样受约束」 |
| **涉密内容不出网不可被开关绕过**（§3 第 8 条 · 第二十批） | `tests/confidential-egress-gate.test.ts` | 「开关开 + 文本含机密标记 → 被拒」「开关关 + 有本地目标 → 只走本地目标（不出网）」「开关关 + 无本地目标 → 被拒」「机密标记在第二条消息里 → 同样不出网」「开关关 + 普通文本 → 照常走外部目标（无回归）」 |
| **审批后的写入不再提权**（§3 第 4 条 · 第十九批） | `tests/approval-write-scope.test.ts` | 「执行身份 = 申请人的真实 role / 部门 / 密级（不是 platform-admin + confidential）」「非管理员写别的部门 → MCP 侧拒绝」「非管理员写超出密级的文档 → 拒绝」「管理员申请人仍能跨部门写（正向对照）」「老审批单 → 拒绝执行」「身份范围能存能取（SQLite / PostgreSQL 两端同构）」 |
| **business 的读 / 写部门范围**（§3 第 2、3 条 · 第十八批） | `tests/business-dept-scope.test.ts` | 「跨部门读不到别人的待办 / 合同」「自己提的单据可见」「多部门用户可见并集」「admin 全见」「无部门归属的记录非 admin 不可见」「指定别的部门写 → 拒绝」「审批别的部门的待办 → 拒绝」 |
| **外部 MCP 的重定向策略**（§3 第 11 条 · 第十七批） | `tests/mcp-redirect-policy.test.ts` | 「白名单里的外部 MCP 回 307 → 未授权主机一个请求都收不到」「同源 307 照常跟随」「平台显式声明 `redirectPolicy: 'same-origin'`」 |
| 出网分级（本地 / 外部混合目标） | `tests/provider-security.test.ts` | 「混合本地与外部按外部级别执行护栏」 |
| 证据真实性（签发 / 重新校验 / 下钻片段） | `tests/evidence.test.ts`、`tests/evidence-eval.test.ts`、`tests/evidence-gateway.test.ts` | 「伪造 ID / 跨用户 / 旧知识版本 / 空结果 / `isError` 都不能成为有效引用」「正确改写原文不被误判」「检索成功时签发证据记录」 |
| 身份准入（属性缺失 → 受限 → 只读公开资源） | `tests/identity-admission.test.ts` | 「属性缺失 → 不再兜底 `dept-general`」「受限身份 + 出网 → 拒绝」「受限身份只能看 `deptId='all'`」「空部门上下文写入 / 删除被拒」 |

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
| **格子里的内容属于哪一列，机器判不了** | 守卫能查「列数对不对」「状态词合法吗」「引用的测试存在吗」，**查不出「这格写的是不是这一列该管的事」**。2026-12-08 实测踩过：矩阵的「工作流节点执行」与「工具调用写」两行**列错位** —— 「证据真实性」列里装的是「中断恢复」的内容、「出站策略」列里装的是「证据真实性」的内容，行列数却是对的，守卫全绿。本轮已修正这两行，并把该盲区写在这里 |

> 最后一条是已知盲区，写在这里而不是藏起来：
> 引用带行号是为了可核对，但行号会漂 —— 真正的长期解法是**用符号名而不是行号**，
> 本轮还没做到。
>
> **本轮（C6）又校正了 43 处因 C6 改动而漂移的行号**（本文档 38 处，
> `docs/tool-contract-design.md` 4 处，`docs/implementation-roadmap.md` 1 处）——
> 这恰好印证上面那条局限：**行号会漂，而守卫查不出来**。
> 守卫只校验「文件存在」，不校验「行号仍指向同一段代码」；
> 本轮的漂移是靠**逐个比对文件当前内容**算出来的，不是靠守卫发现的。
