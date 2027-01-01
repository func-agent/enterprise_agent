# API 契约

所有受保护接口均需 `Authorization: Bearer <token>`。Token 由 Keycloak 签发（生产）或开发态登录接口签发（开发）。

---

## 一、agentgateway（默认 8080）

请求体 JSON 格式错误返回 `400 invalid_json`，超过 `SECURITY_MAX_BODY_BYTES` 返回
`413 payload_too_large`；未处理的服务端异常返回 `500 internal_error`，响应不包含内部异常细节
（数据库地址、上游厂商报错等只进日志）。

### 1.0 鉴权配置（免鉴权）

控制台登录的唯一配置来源 —— 前端据此判断走 Keycloak 统一登录还是开发态登录。

```http
GET /v1/auth/config
```

```json
{
  "mode": "oidc",
  "clientId": "eap-webui",
  "scope": "openid profile email",
  "authorizationUrl": "http://127.0.0.1:8082/realms/enterprise/protocol/openid-connect/auth",
  "tokenUrl": "http://127.0.0.1:8082/realms/enterprise/protocol/openid-connect/token",
  "endSessionUrl": "http://127.0.0.1:8082/realms/enterprise/protocol/openid-connect/logout",
  "issuer": "http://127.0.0.1:8082/realms/enterprise",
  "redirectPath": "/auth/callback",
  "devMode": false,
  "defaultTenantId": "t-default",
  "singleTenantMode": true,
  "externalIdps": []
}
```

`mode` 为 `oidc` 时，控制台用「授权码 + PKCE S256」跳转 `authorizationUrl`，
回调地址为 `${页面 origin}${redirectPath}`，令牌交换在浏览器侧完成。
`KEYCLOAK_PUBLIC_URL` 决定 `authorizationUrl` / `tokenUrl` 的主机部分 —— 必须是**浏览器可达**的地址。
`defaultTenantId` 与 `singleTenantMode` 用于前端和服务端采用同一租户映射：单租户可使用默认租户；多租户缺少 `tenant_id` 时保持空租户并进入受限状态。
`externalIdps` 为外部 IdP 登录快捷入口（`[{ alias, label }]`，来自 `AUTH_EXTERNAL_IDPS=alias=显示名,...`，未配置时为空数组）：登录页按此显示「使用<显示名>登录」按钮，点击仍在同一 `authorizationUrl` 上附加 `kc_idp_hint=<alias>`，令牌仍由 Keycloak 签发（realm 需已配置对应 `identityProvider`）。

### 1.1 开发态登录

```http
POST /v1/auth/dev-token
Content-Type: application/json

{ "role": "admin", "tenant_id": "t-default", "dept_id": "dept-general", "sensitivity": "internal" }
```

```json
{
  "access_token": "eyJ...",
  "token_type": "Bearer",
  "expires_in": 3600,
  "identity": { "tenant_id": "t-default", "user_id": "dev-admin", "role": "admin", "dept_id": "dept-general", "sensitivity": "internal", "missing_attributes": [] }
}
```

> 仅在 `AUTH_DEV_MODE=true` 时可用；生产由 Keycloak 统一登录（方案 7.1）。
> `AUTH_DEV_MODE=false` 时本接口返回 `404 {"error":"not_found","message":"开发登录接口已关闭"}`。

### 1.2 虚拟模型列表

```http
GET /v1/models
```

```json
{
  "object": "list",
  "data": [{
    "id": "smart-model",
    "object": "model",
    "description": "主力对话 / 工具调用…",
    "scenarios": ["日常对话", "工具调用"],
    "targets": [{ "provider": "minimax", "model": "MiniMax-M3.1-Flash", "role": "primary" }]
  }]
}
```

结果按租户模型白名单过滤。

### 1.3 Chat Completions（OpenAI 兼容）

```http
POST /v1/chat/completions
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `model` | string | **虚拟模型名**，非真实模型名 |
| `messages` | array | OpenAI 格式 |
| `tools` | array | 可选；存在时平台自动以租户工具目录覆盖下发 |
| `temperature` | number | 可选 |
| `max_tokens` | number | 可选 |
| `stream` | boolean | 可选，SSE |
| `session_id` / `app_id` | string | 平台扩展：会话与应用维度预算/审计 |

响应在 OpenAI 标准字段外附加 `eap` 扩展块：

```json
{
  "id": "chatcmpl-…",
  "object": "chat.completion",
  "model": "smart-model",
  "choices": [{ "index": 0, "message": { "role": "assistant", "content": "…" }, "finish_reason": "stop" }],
  "usage": { "prompt_tokens": 20, "completion_tokens": 220, "total_tokens": 240 },
  "eap": {
    "trace_id": "e86407099efa483c9fb0a6d67cb1d2d4",
    "provider": "minimax",
    "real_model": "MiniMax-M3.1-Flash",
    "account": "default",
    "cost_usd": 0.00034,
    "failover": []
  }
}
```

### 1.4 Embeddings（OpenAI 兼容，仅本地 TEI）

```http
POST /v1/embeddings
```

对应方案 4.2「本地 Embedding，数据不出域」。**只走内网 TEI**，不经过任何商业大模型 API，
因此不接受虚拟模型之外的模型名，也不产生外部 API 费用。

| 字段 | 类型 | 说明 |
|---|---|---|
| `model` | string | 虚拟模型名，默认 `embedding-model`；其目标必须是 TEI |
| `input` | string \| string[] | 待嵌入文本，数组则返回等量向量 |
| `session_id` / `app_id` | string | 平台扩展：用于应用级 QPS 限流与审计 |

```json
{
  "object": "list",
  "data": [{ "object": "embedding", "index": 0, "embedding": [0.021, -0.114, "…"] }],
  "model": "embedding-model",
  "usage": { "prompt_tokens": 0, "total_tokens": 0 },
  "eap": {
    "trace_id": "9c2b…",
    "provider": "tei",
    "real_model": "intfloat/multilingual-e5-small",
    "dimensions": 384
  }
}
```

治理约束：

- 输入同样过护栏（PII 脱敏 + Prompt 注入检测），命中注入规则直接 400
- TEI 地址必须是环回或私有网段 —— 不借用商业 API 的出网白名单，否则嵌入内容会外发
- 本地推理不计费，但仍受租户预算熔断与应用级 QPS 限流保护
- 用 `embedding-model` 调 `/v1/chat/completions` 会返回 400 并提示改用本接口
- **本地推理属于 `local` 出网级别**：涉密主体（`sensitivity=confidential`）可以调用本接口
  （数据不出域即方案 8.1 要求的合规闭环），而同样的涉密主体调 `/v1/chat/completions` 会被
  `deny-confidential-egress` 拒绝（403）
- 本地推理时 PII **只统计不替换**（占位符会破坏向量语义），命中情况仍写入审计

### 1.5 MCP 工具目录

```http
GET /v1/mcp/tools
```

```json
{
  "object": "list",
  "data": [{
    "name": "knowledge.search",
    "description": "在企业文档知识库中检索…",
    "input_schema": { "type": "object", "properties": { "query": { "type": "string" } } },
    "server_id": "knowledge",
    "requires_confirmation": false,
    "read_only": true,
    "sensitivity": "internal",
    "data_scope": "tenant+dept+sensitivity"
  }]
}
```

### 1.6 MCP 工具调用（受治理）

```http
POST /v1/mcp/call
{ "server_id": "knowledge", "tool": "knowledge.search", "arguments": { "query": "年假制度" }, "trace_id": "…" }
```

```json
{
  "ok": true,
  "content": "[1] 《员工年假管理制度》（来源 doc-policy-leave，密级 internal，得分 2.6551）…",
  "structured": { "count": 1, "hits": [{ "docId": "doc-policy-leave", "score": 2.6551 }] },
  "reason": null,
  "trace_id": "…"
}
```

拒绝场景 `ok=false`，`reason` 取值：`tool_not_allowed` / `policy_denied` / `guardrail_blocked` / `budget_exceeded` / `confirmation_required` / `identity_attributes_unconfirmed` / `approval_replayed` / `mcp_error`。身份属性未确认时返回 HTTP 403；外部 MCP 与 ChatBI 都不会收到调用，ChatBI 工具自身也会复核，避免服务账号模型回调或 SQL 执行绕过。

`requiresConfirmation=true` 的写工具不能只靠直接调用此接口执行。请求必须携带与身份、租户、工具、会话、trace 和参数完全匹配的 `approval_id`；正常流程由 Agent 自动传递。审批在执行前被原子消费为 `executed`，不能重放。

### 1.7 管理接口

| 方法 | 路径 | 说明 | 权限 |
|---|---|---|---|
| GET | `/v1/admin/tenants` | 租户列表 | admin / platform-admin |
| POST | `/v1/admin/tenants` | 新建/更新租户 | admin / platform-admin |
| GET | `/v1/users/lookup?ids=<逗号分隔ID>` | 人物展示专用的轻量用户目录：只返回同租户用户的 `id` 与 `username`，每次最多 100 个 ID；未知、已删除或跨租户用户不返回。**服务端对人员目录做 30 秒快照缓存**，并发请求共用一次扫描；Keycloak 不可用时按其错误码返回（如 `503 user_admin_not_configured`），前端降级为保留原始 ID | 任意已登录用户，仅限本人租户 |
| GET | `/v1/admin/users` | Keycloak 人员账号实时列表，排除服务账号 | **仅 platform-admin** |
| POST | `/v1/admin/users` | 新建人员账号并返回一次性随机密码；校验角色、租户、部门和密级 | **仅 platform-admin** |
| PUT | `/v1/admin/users/:id` | 修改邮箱、姓名和平台属性并尝试注销现有会话；**跨租户修改会同时撤销旧、新租户的令牌**（旧租户令牌立即失效，本副本立即生效，其它副本最长 `AUTH_EPOCH_CACHE_TTL`）；禁止修改自己的角色或租户，也禁止降级最后一个启用中的平台管理员 | **仅 platform-admin** |
| PATCH | `/v1/admin/users/:id` | 启停账号 `{ "enabled": false }`；禁止停用自己或最后一个启用中的平台管理员（已停用的管理员不受此限） | **仅 platform-admin** |
| POST | `/v1/admin/users/:id/reset-password` | 返回一次性随机密码并尝试注销现有会话，审计不记录密码 | **仅 platform-admin** |
| DELETE | `/v1/admin/users/:id` | 删除人员账号；**删除前注销会话、删除后写撤权 epoch 与 `!deleted` 墓碑**（旧令牌失效；对账后续不重复撤权）；撤权存储写入失败时返回 502 `user_delete_revocation_incomplete`（**账号已删但撤权未完成**，不可当作完整成功）；禁止删除自己或最后一个启用中的平台管理员（已停用的管理员不受此限） | **仅 platform-admin** |
| GET | `/v1/admin/budget` | 预算看板（平台 + 租户 + **应用级用量 `apps: [{ tenantId, appId, name, enabled, qpsLimit, perRequestTokenLimit, budgetUsd, usedUsd, usedTokens, requests, ratio }]`**） | admin 看本租户；platform-admin 看全部 |
| GET | `/v1/admin/audit?kind=&status=&user_id=&tool=&model=&app_id=&reason=&trace_id=&tenant_id=&from=&to=&limit=&cursor=` | 审计事件（服务端过滤 + 游标翻页；新增 `app_id` 应用过滤与 `reason` 动作精确过滤），响应 `{ data, nextCursor }` | admin 看本租户；platform-admin 看全部 |
| GET | `/v1/admin/audit/export` | 按同一套过滤条件导出 CSV（带 UTF-8 BOM，Excel 直接打开不乱码；上限 20000 行） | 同上 |
| GET | `/v1/admin/traces/export` | 导出 Trace 列表 CSV（UTF-8 BOM；默认/上限 1000 条，支持 `tenant_id`（平台管理员）/`trace_id`/`limit`） | 平台/租户管理员 Bearer |
| GET | `/v1/admin/approvals/export` | 按状态与权限过滤导出审批 CSV（UTF-8 BOM；`status`/`user_id`/`limit`（默认 5000，上限 5000）/`cursor`，权限与列表一致） | 登录身份（可见范围与列表一致） |
| GET | `/v1/admin/audit/:traceId` | 按 trace 还原完整调用链 | 同上，存储查询时强制租户过滤 |
| GET | `/v1/admin/policies` | 策略列表（内置默认 + 自定义） | admin / platform-admin |
| PUT | `/v1/admin/policies` | 替换策略集；非法策略返回 400 `invalid_policy`；若新策略会把自己挡在门外则返回 400 `policy_self_lock`；**删除内置策略必须在 `deletedBuiltinIds` 中显式声明**（否则 400），否则「只提交自定义策略」会静默删掉涉密出网拦截这类护栏 | admin / platform-admin |
| GET | `/v1/admin/models` | 虚拟模型列表、Provider 连接元数据（不含密钥）及 `defaultModel` 默认对话模型 | admin / platform-admin |
| POST | `/v1/admin/models` | 新增虚拟模型；重名返回 409；以禁用状态创建默认模型返回 409 | admin / platform-admin |
| PUT | `/v1/admin/models/:name` | 修改描述、场景、目标和启停状态；模型名不可改，默认模型不可禁用 | admin / platform-admin |
| PATCH | `/v1/admin/models/:name` | 仅修改启停状态 `{ "enabled": false }`；禁用默认模型返回 409 | admin / platform-admin |
| DELETE | `/v1/admin/models/:name` | 删除虚拟模型；默认模型或仍被租户白名单引用时返回 409 | admin / platform-admin |
| GET | `/v1/admin/agents` | 兼容的虚拟模型只读列表；管理操作统一使用 `/v1/admin/models` | admin / platform-admin |
| GET | `/v1/admin/provider-definitions` | 内置与自定义 Provider 连接元数据，不含密钥 | admin / platform-admin |
| GET | `/v1/admin/readiness` | **生产准入报告**（Batch 1 / B7）：逐项给 `ok` / `blocker` / `warning` / `not_applicable` **与原因**，分项覆盖身份、数据库、检索、对象存储、模型。**有 blocker 时返回 503**（便于编排直接判定「别把流量打进来」）。与 `/healthz` 的分工：后者是**存活**探针（免鉴权、恒定 ok、只给数字），前者回答「能不能上生产」。**不打印任何密钥** | admin / platform-admin |
| POST | `/v1/admin/provider-definitions` | 新增 OpenAI / Anthropic 兼容 Provider；重名返回 409 | admin / platform-admin |
| PUT | `/v1/admin/provider-definitions/:name` | 修改自定义 Provider；缩减账号池时检查模型引用并清理移除账号的控制台密钥 | admin / platform-admin |
| PATCH | `/v1/admin/provider-definitions/:name` | 启停自定义 Provider `{ "enabled": false }` | admin / platform-admin |
| DELETE | `/v1/admin/provider-definitions/:name` | 删除自定义 Provider 及其控制台密钥；被模型引用时返回 409 | admin / platform-admin |
| POST | `/v1/admin/provider-definitions/:name/test` | 按账号请求 `/models` 测试连接，不生成内容 | admin / platform-admin |
| GET | `/v1/admin/providers` | 厂商账号凭证视图（只含掩码与来源，**永不回传明文**） | admin / platform-admin |
| PUT | `/v1/admin/providers/:provider` | 写账号凭证 `{ "account": "default", "apiKey": "sk-…" }`，立即生效；account 缺省为 default | admin / platform-admin |
| DELETE | `/v1/admin/providers/:provider?account=default` | 删账号控制台凭证，回落到环境变量 / OAuth 凭证文件 | admin / platform-admin |
| GET | `/v1/admin/approvals?status=&limit=&cursor=` | HITL 审批单；`limit` 为 1–200，返回 `data`、`hasNext`、`nextCursor` | 任意登录用户；普通用户仅本人且有权处理的工单，审批角色可查看本租户中有权处理的工单 |
| PATCH | `/v1/admin/approvals/:id/assignees` | 为缺少具名审批人的历史会签补派 `{ "usernames": ["eap-manager"] }` | 审批角色；仅限本租户、启用且具有审批角色的用户，不得指派申请人 |
| POST | `/v1/admin/approvals/:id/decide` | 审批 `{ "decision": "approved" \| "rejected" }` | 上述审批角色，限本租户且不得自审，只能处理一次 |
| GET | `/v1/admin/traces?tenant_id=&trace_id=&limit=&cursor=` | Trace 列表（游标分页，按 `ts DESC, trace_id DESC` 稳定翻页；支持按 trace 精确定位），响应 `{ data, nextCursor }`（`limit` 1–1000，默认 100） | 同审计 |
| GET | `/v1/mcp/health` | MCP Server 连通性 | 任意登录用户 |
| GET | `/healthz` | 存活探针（免鉴权），返回鉴权模式、缓存降级状态与存储后端 | 公开 |
| GET | `/metrics` | Prometheus 文本格式指标（临时抓取） | admin / platform-admin |

**校验错误的返回形态**：模型与 Provider 的写入接口会**一次列出全部问题**，而不是只报第一个 ——
提交一次就能知道要改哪几处。响应体形如：

```json
{
  "error": "invalid_provider",
  "message": "以下 3 项需要修正：\nProvider 名不能为空\n协议必须为 openai 或 anthropic\n账号池必须包含 1–8 个账号别名",
  "issues": ["Provider 名不能为空", "协议必须为 openai 或 anthropic", "账号池必须包含 1–8 个账号别名"]
}
```

`message` 是给界面直接展示的（换行分隔，一条一行）；`issues` 是结构化数组，便于程序化处理。

虚拟模型的写入示例：

```json
{
  "name": "customer-service-model",
  "description": "客服对话",
  "scenarios": ["日常对话", "工具调用"],
  "enabled": true,
  "targets": [
    { "provider": "minimax", "model": "MiniMax-M3.1-Flash", "role": "primary", "weight": 80, "maxTokens": 4096 },
    { "provider": "deepseek", "model": "DeepSeek-chat", "role": "fallback" }
  ]
}
```

目标 Provider 必须是内置 Provider 或已通过 `/v1/admin/provider-definitions` 注册的自定义 Provider，`account` 必须是该 Provider 已配置的账号别名，缺省为 `default`。主用目标只要有一个配置了权重，就按相对权重选取首选目标，未填按 1 计算；全部未配置时保持固定顺序。其余主用目标仍按顺序参与故障转移，随后才尝试备用目标。`maxTokens` 为 1–65536 的整数，缺省时使用请求值。TEI 嵌入目标不能与对话目标混用。

`GET /v1/models` 只返回当前租户可用且已启用的模型。管理接口的每次变更都记录审计；Provider 元数据只包含协议、无凭证 URL 和账号别名，不返回 API Key。

**审批权限的前后端口径**（两处必须一致，否则用户会看到能点但必然 403 的按钮）：

| 判定 | 规则 | 表现 |
|---|---|---|
| 谁能审批 | 角色 ∈ {admin, platform-admin, manager} | 其余角色（如 employee）永远只读 |
| 审批谁的单 | `approval.userId !== identity.userId` | **不得审批自己发起的申请**（防自批） |
| 能看到哪些单 | 审批角色看本租户中**指派匹配**的工单；普通用户只看**自己发起且指派匹配**的 | 不可见记录在 SQL 过滤阶段排除，不占用分页大小 |

前端的判定在 `apps/webui/src/permissions.ts` 的 `canDecideApproval()`，
对话页与审批中心共用；不可判定时显示「等待其他审批人处理」而不是给出按钮。
后端 `POST /v1/admin/approvals/:id/decide` 是**最终防线**：自审、跨租户、
重复审批一律拒绝（403 / 404 / 409），绕过前端直接调接口同样拦得住。
历史会签缺少具名审批人时可通过 `PATCH …/assignees` 补派；存储层在事务内重新检查
`pending`、会签模式和空指派，PostgreSQL 使用行锁，决定完成后到达的慢补派请求不能改写审批单。
审批列表按 `(createdAt,id)` 倒序游标翻页。客户端请求下一页时带上次响应的 `nextCursor`；`hasNext=false` 表示没有更多可见记录。没有指派的旧单保持原可见性，缺少具名审批人的历史会签仍向审批角色展示以支持补派。

### 1.8 知识库接口（控制台「知识库」页）

平台真正的业务知识在主库 `knowledge_docs` 表（制度、合同、指标口径等），
由 `knowledge` MCP 服务负责检索（Infinity 向量 + 全文召回 + 引擎内过滤）。
**RAGFlow 是同一职责的可选外购组件，与这组接口的数据互不相通。**

**可见性口径**（列表、详情、检索三者一致）：

1. 租户隔离 —— 只能看自己租户的文档
2. **密级优先** —— 文档密级高于本人密级的一律不可见，**管理员也不例外**
3. 部门隔离 —— 管理员跨部门可见；普通用户只能看本部门 + `dept_id='all'` 的文档

| 方法 | 路径 | 说明 | 权限 |
|---|---|---|---|
| GET | `/v1/knowledge/docs?dept_id=&sensitivity=&q=&effectiveAfter=&effectiveBefore=&sort=&order=&page=&pageSize=` | 分页文档列表（摘要，不含正文，返回 `pagination`）；`effectiveAfter` / `effectiveBefore`（`YYYY-MM-DD`）按生效日期过滤（与检索同口径：有区间时未填生效日期的文档不命中；格式或区间非法 400）；`sort=updatedAt\|effectiveDate\|title`、`order=asc\|desc`（默认 `updatedAt` 降序、`title` 升序；无生效日期的文档排最后）；摘要带 `docVersion` / `effectiveDate` / `contextualStatus` | 任意登录用户（按可见性过滤） |
| GET | `/v1/knowledge/docs/:id` | 文档详情（含正文、`source` 元信息、`docVersion` / `effectiveDate`）；`?chunks=1` 追加父块列表（含 `contextSummary`）；不可见返回 **404**（不泄露是否存在） | 同上 |
| GET | `/v1/knowledge/docs/:id/pdf` | 原 PDF 原件（`Content-Disposition: inline`，浏览器内联预览）；仅服务 PDF 文档，非 PDF 返回 **404** | 同上 |
| GET | `/v1/knowledge/docs/:id/source` | 解析型文档原件下载（PDF / Word / Excel / PPT；`Content-Disposition: attachment`、`filename*=UTF-8''…`、`X-Content-Type-Options: nosniff`）；不可见、纯文本或无原件返回 **404** | 同上 |
| GET | `/v1/knowledge/docs/:id/pages/:page` | 第 N 页原图（PNG；渲染时前 `KNOWLEDGE_PAGE_IMAGE_MAX_PAGES` 页；仅 PDF 生成页图） | 同上 |
| POST | `/v1/knowledge/search` | 检索测试，走与 Agent 完全相同的检索链路；可传 `effectiveAfter` / `effectiveBefore`（`YYYY-MM-DD`）按生效日期过滤 | 同上 |
| POST | `/v1/knowledge/pdf?name=&title=&deptId=&sensitivity=&docVersion=&effectiveDate=&parser=` | 上传 PDF（`application/octet-stream`）→ 解析并发闸门 + 分块 + 暂存 → **202 + 审批单**；解析失败直接 4xx（`not_pdf` / `pdf_too_large` / `pdf_too_many_pages` / `pdf_encrypted` / `pdf_no_text_layer` / `pdf_too_long` / `pdf_parse_failed`），排队满/排队超时返回 **503 `parse_busy`**，均不产生审批单；开关关闭返回 `404 knowledge_pdf_disabled` | platform-admin / admin |
| POST | `/v1/knowledge/office?name=&title=&deptId=&sensitivity=&docVersion=&effectiveDate=` | 上传 Office（`.docx` / `.xlsx` / `.pptx`，`application/octet-stream`）→ 复用 PDF 解析并发闸门 + 父子分块 + 暂存 → **202 + 审批单**（tool 仍为 `knowledge.upsert_pdf_document`，args 带 `sourceType` / `sourceMime`）；解析失败直接 4xx（`not_office` / `office_too_large` 413 / `office_legacy_format` / `office_encrypted` / `office_too_many_pages` / `office_no_text` / `office_too_long` / `office_macro_format` / `office_parse_failed`），排队满/排队超时返回 **503 `parse_busy`**，均不产生审批单；开关关闭返回 `404 knowledge_office_disabled` | platform-admin / admin |
| POST | `/v1/knowledge/docs` | 新增/更新文档 → **202 + 审批单**，不直接落库 | platform-admin / admin |
| DELETE | `/v1/knowledge/docs/:id` | 删除文档 → **202 + 审批单** | platform-admin / admin |

> **写操作是审批制**：POST / DELETE 只生成审批单（`status: 'pending'`），
> 需由**另一位**有审批权限的人在「审批中心」通过后才真正落库
> （沿用 4.1 HITL 链路；发起人不得审批自己发起的单）。
> 审批通过时由网关回放对应的 `knowledge.upsert_document` /
> `knowledge.delete_document` / `knowledge.upsert_pdf_document` 工具，写入以**申请人**身份执行（owner 记申请人）。
>
> **PDF / Office 上传的审批载荷只带元数据**（`stagingId` + 页数/块数/解析版本 + 对于 Office 的 `sourceType` / `sourceMime`），解析结果与分块暂存在
> `knowledge_doc_staging`（TTL 见 `KNOWLEDGE_STAGING_TTL_HOURS`）；审批**未通过**（驳回 / 过期 / 取消）时
> 立刻清理 staging 行、原件对象与原页图片（页图仅 PDF 有），不再等 TTL 惰性清理。Office 页码口径：Word 按显式分页符
> （无分页符为 1 页）、Excel 每个非空工作表一页、PPT 每张幻灯片一页；`sourceType` / `source.type` 枚举为
> `text` / `pdf` / `docx` / `xlsx` / `pptx`。Office 解析成功/失败写 `knowledge.office.parse_completed` /
> `knowledge.office.parse_failed` 审计，发起写审批写 `knowledge.office.upload.requested`。
>
> **Contextual Retrieval 是后台任务**：`KNOWLEDGE_CONTEXTUAL_CHUNKS=true` 时，审批通过、分块落库**之后**
> 由网关后台生成各子块的 `context_summary` 并回写（外部 OpenAI 兼容端点优先，未配则复用平台模型路由
> `KNOWLEDGE_CONTEXTUAL_LLM_MODEL`，默认 `fast-model`；涉密身份被出网策略拒绝时自动跳过），
> 回写后调用内部工具 `knowledge.reindex_pdf_document` 重建该文档的块级索引。**上传与审批接口都不等待模型**。

```bash
# 列出当前身份可见的文档
curl -s http://127.0.0.1:8080/v1/knowledge/docs -H "Authorization: Bearer $TOKEN"

# 检索测试（管理员会跨部门检索，但密级仍受自身 clearance 约束）
curl -s -X POST http://127.0.0.1:8080/v1/knowledge/search \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"query":"年假怎么计算","topK":5}'
# {"data":{"engine":"infinity","count":4,"hits":[...]},"query":"年假怎么计算","topK":5}

# 写入（返回 202，尚未落库）
curl -s -X POST http://127.0.0.1:8080/v1/knowledge/docs \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"title":"员工年假管理制度","content":"……","deptId":"dept-general","sensitivity":"internal"}'
# {"data":{"approvalId":"…","status":"pending","tool":"knowledge.upsert_document", …}}
```

> `engine` 字段标明本次检索实际走的引擎：`infinity` = 向量 + 全文融合召回；
> `local-bm25` = Infinity 不可用时的本地兜底（全文 BM25，无向量语义）。
>
> 检索命中（`hits[]`）在 PDF 文档上带 `chunkId` / `parentId` / `sectionPath` / `pageNo` / `pageEnd` /
> `chunkType` / `context`（父块正文）/ `docVersion` / `effectiveDate`；命中按父块聚合、每文档最多 3 块。
> 给了 `effectiveAfter` / `effectiveBefore` 时，**没有填生效日期的文档不命中**，且两个日期必须
> `effectiveAfter <= effectiveBefore`（否则 400）。
>
> PDF 解析产物：标题进章节路径；表格行按列（坐标间距或制表符）转成 **Markdown 表格**；页眉/页脚
> （跨页重复行）、页码（`- 3 -` / `第 3 页` / `Page 3 of 9` / `第 3 页 / 共 9 页`）、水印（严格词表且跨页重复）与目录行
> （点线引导 + 页码）在解析阶段清洗；**PDF 书签/大纲**（`/Outlines`）best-effort 提取为章节标题（`outline` 字段；
> 与正文已有标题同名时不重复补）；**双栏排版**按「左栏读完再读右栏」重排（≥4 行/栏且平均行长 ≥12 字符的保守启发式，
> 处理过的页不再报 `multi_column_suspect`）；Chromium 生成的 PDF 常把汉字映射到部首码点（如 `⻚` → `页`），解析时先
> 归一为统一汉字（康熙部首/兼容汉字走 NFKC + 常用部首补充映射）；解析成功/失败都记审计
> （`knowledge.pdf.parse_completed` / `knowledge.pdf.parse_failed`）并带 `latencyMs`。
>
> 列表项摘要与详情都带 `docVersion` / `effectiveDate`（控制台列表徽标数据源）；摘要另带
> `contextualStatus`（`none` / `running` / `ok` / `failed` / `blocked`，控制台列表徽标）。详情额外返回
> `contextual: { total, withContext, status, error, updatedAt }`（子块上下文生成进度与最近一次后台状态）；
> 后台 Contextual 任务用缓存原子计数当分布式锁（10 分钟 TTL，拿不到锁的副本直接跳过；缓存故障时降级为
> 不做跨副本互斥），生成失败自动重试一次；索引刷新（`knowledge.reindex_pdf_document`）失败也会重试一次，
> 仍失败则状态记为 `blocked` 且错误摘要为 `索引刷新失败：<原因>`。并写 `knowledge.pdf.contextual_completed` /
> `knowledge.pdf.contextual_failed` 审计（含 `docId` / `chunks` / `withContext` / `updated` / `reindexOk` / `error` / `reindexError` / `latencyMs`）。

### 1.9 资料空间接口（控制台「资料空间」页）

资料空间保存个人与团队工作文件，与用于 RAG 检索的 `knowledge_docs` 分库分表。目录、文件和链接统一存放在 `library_items`，文件正文进入既有对象存储，接口不返回 `objectKey`。个人空间仅本人可见（管理员也不能读取他人个人空间）；团队空间按部门与密级过滤，管理员可跨部门但仍受自身密级限制。受限身份只能读取全员可见的非涉密团队资料，禁止写入。

**团队空间成员级 ACL（迁移 0013 `library_space_members` + 迁移 0014 `library_item_members`）**：除部门共享外，还可对指定团队空间显式授予 `user` / `department` 主体 `viewer`（只读）/ `editor`（可写）/ `owner`（可管理，含删除与密级）角色；**也可把角色授予某个团队空间文件夹，并向下继承给全部子孙项**（与空间角色/部门共享取最高角色；把条目移出授权目录后继承立即失效；撤销即时生效）。成员与部门共享取并集，受限身份不享用显式 ACL。权限变更写审计 `library.space_member.*` / `library.item_member.*`，控制台成员对话框展示最近 500 条审计内最新 10 条变更历史。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/v1/library/items?space=&parentId=&root=&q=&recent=&limit=&offset=` | 可见资料列表（**服务端分页**，返回 `total`）、个人与团队容量；`root=1` 取根目录，`parentId` 取某目录直属内容；搜索按资料名称过滤；团队空间中有效权限来自祖先目录 ACL 的行附带 `inheritedFromFolder: { id, name, role }`（目录自身被直接授权、空间级可见及个人空间不返回） |
| GET | `/v1/library/folders?space=` | 目录树用：只要文件夹，不分页；同样附带 `inheritedFromFolder`（仅祖先目录继承时） |
| GET | `/v1/library/content-search?q=&space=&limit=` | **受限正文搜索**：`q` 必填（去空白后 1–100 字符，否则 400 `invalid_library_query`），`space` 可选（非法 400 `invalid_library_space`），`limit` 默认 10、最大 20；遍历调用者可见的非文件夹资料最多 100 个，文本 ≤2MB 直接匹配、PDF 与 Office（Word/Excel/PPT）各最多读取 20 个并复用任务文本缓存（并发满/解析失败记 `skipped`，不阻断搜索），其它二进制跳过；返回 `{ items: [{ item, snippet }], scanned, matched, skipped, total, truncated }`（片段为关键词前后各 60 字符，命中数达 limit 或总数 >100 时 `truncated=true`）；按权限范围过滤，不泄露不可见资料 |
| GET | `/v1/library/trash?q=&limit=&offset=` | 回收站：调用者可见范围内的已删除资料，服务端分页并返回 `total` 与 `retentionDays`（回收站保留期，0 = 未开启；控制台据此展示「剩余 N 天自动清理」） |
| GET | `/v1/library/spaces` | 当前身份的团队空间显式角色 `{ roles: { spaceId: role }, spaces: [{ spaceId, role }] }`（上传目标选择器据此列出跨部门被授权空间） |
| GET / POST / DELETE | `/v1/library/spaces/:spaceId/members`（POST body `{ subjectType, subjectId, role }`）与 `/v1/library/spaces/:spaceId/members/:subjectType/:subjectId` | 团队空间成员 ACL 查询 / 授予（新增 201、更新 200）/ 撤销（不存在 404 `library_member_not_found`）；`spaceId` 不能是 `all`；非法主体/角色 400；仅 admin / platform-admin 且身份属性已确认，审计 `library.space_member.upsert` / `delete` |
| POST | `/v1/library/spaces/:spaceId/members/batch` | 批量授予/更新成员：body `{ members: [{ subjectType, subjectId, role }] }`（1–100 条，同主体重复取最后一条）；**先整批校验再写入**（任一条非法 400 且不落库）；保留已有成员的 `createdBy/createdAt`；审计 `library.space_member.batch_upsert`（`count` + 前 20 条 `subjectType:subjectId:role`）；返回 `{ spaceId, upserted, members }` |
| GET | `/v1/library/items/:id` | 资料元数据；不可见统一返回 404 |
| GET / POST / DELETE | `/v1/library/items/:id/members`、`/members/batch`、`/members/:subjectType/:subjectId` | **目录级 ACL**（只允许团队空间文件夹）：授予后向下继承给全部子孙项；规则同空间成员（1–100 条批量整批校验、保留 `createdBy/createdAt`、`viewer/editor/owner`）；审计 `library.item_member.upsert` / `batch_upsert` / `delete`；文件/个人空间目标 400 `invalid_library_acl_target` |
| GET | `/v1/library/spaces/:spaceId/members/history`、`/v1/library/items/:id/members/history` | 权限变更历史（仅 admin / platform-admin）：取最近 500 条 `kind=library` 审计并按空间/目录过滤，返回 `{ data: [{ id, ts, userId, role, reason, detail }], limit: 500 }` |
| POST | `/v1/library/items` | 新建文件夹或 HTTPS 链接；同级名称冲突返回 409 |
| PUT | `/v1/library/items/:id` | 重命名、移动目录、修改密级或链接；禁止目录成环 |
| DELETE | `/v1/library/items/:id` | **移入回收站**（软删除）：对象保留、可还原；非空目录返回 409 |
| POST | `/v1/library/items/:id/restore` | 从回收站还原；同级重名返回 409；重新校验两层容量，父目录未还原返回 `library_parent_deleted` |
| DELETE | `/v1/library/items/:id/purge` | 彻底删除：元数据、**全部历史版本行**与对象存储（当前 + 历史版本对象）一并清理 |
| POST | `/v1/library/files?...` | `application/octet-stream` 上传文件，查询参数携带名称、空间、父目录、密级和 MIME |
| PUT | `/v1/library/files/:id/content` | 以新对象替换文件内容；旧当前版进入历史版本表（对象保留，受 `LIBRARY_VERSION_RETENTION` 保留策略裁剪；默认保留总 3 版 = 当前 + 2 历史），响应 `version` 递增；审计 `library.file.update` 含前后版本号与裁剪数 |
| GET | `/v1/library/items/:id/versions` | 文件版本列表 `{ currentVersion, versions: [{ version, current, sizeBytes, mimeType, createdBy, createdAt, sha256 }] }`（不返回 `objectKey`） |
| POST | `/v1/library/files/:id/versions/:version/restore` | 回滚到历史版本（需要 `canEdit` 且身份属性已确认）：把目标版本内容**复制**为新的当前版（`version+1`，不重写历史；原当前版进入历史表），受 `LIBRARY_VERSION_RETENTION` 裁剪与配额校验；写审计 `library.file.version.restore`（`fromVersion` / `toVersion` / `version` / `prunedVersions`）；目标版本是当前版或非正整数 400 `invalid_library_version`，不存在/对象缺失 404 `library_version_not_found` |
| POST | `/v1/library/files/versions/batch-restore` | 批量回滚：body `{ items: [{ id, version }] }`（1–50 条，同 id 去重取最后一条）；逐项返回 `{ data: { restored, failed, restoredCount, failedCount } }`（单项失败含 `status/error/message`，不阻断其它项）；逐项写 `library.file.version.restore`，另写汇总审计 `library.file.version.batch_restore`；非法批次 400 `invalid_library_version_batch` |
| GET | `/v1/library/files/:id/content?download=&version=` | 鉴权读取/下载文件；`version=N` 可下载历史版本（非正整数 400 `invalid_library_version`，已裁剪/不存在 404 `library_version_not_found`）；HTML 强制下载；PDF 默认 `inline` + `application/pdf`（`download=1` 仍强制附件；octet-stream + `.pdf` 兜底归一化），响应带 `nosniff` |
| GET | `/v1/library/items/:id/access` | 我的权限来源：返回 `{ effectiveRole（owner/editor/viewer）, canView, canEdit, canManage, sources, folderChain }`；`sources` 解释有效权限来自个人所有者/资料所有者/平台管理员/部门共享/空间成员/目录继承（含父链深度与目录名），`folderChain` 为从直接父目录向上的目录链及各级显式 ACL 角色；**目录名只回传对调用者可见的祖先**（有空间级可见性时全链；仅靠目录 ACL 进入时截断到最高显式授权目录，之上的不可见父目录不返回名称），父链结构一次查 map + 名称用批量查询（无 N+1）；不可见资料仍 404 |
| GET | `/v1/library/items/:id/task-context?version=N` | 返回可加入工作任务的文本/PDF/Office/网页链接内容（PDF 与 Office 解析抽取文本并按对象 key 做 LRU 缓存/TTL，解析并发上限 2、排队上限 8；并发满返回 429 `pdf_parse_busy` / `office_parse_busy`，损坏或无文本层返回 422 `pdf_*` / `office_*`）；单份最多 `LIBRARY_TASK_CONTEXT_CHARS` 字符；`version=N` 可读取文件历史版本（仅文件支持，非正整数 400 `invalid_library_version`，历史版本不存在/已裁剪 404 `library_version_not_found`）；读取审计 `library.file.read` 的 `detail` 带 `purpose=task-context` 与 `version`；Office 响应额外返回 `sourceType`（docx/xlsx/pptx）与 `pages: [{ pageNo, markdown, headings }]`，按页（工作表/幻灯片）提供结构化 Markdown 预览 |

资料视图带两个权限标记：`canEdit`（可改名 / 移动 / 替换正文）与 `canManage`（可改密级 / 删除 / 还原）。团队空间同空间成员可协作改名，**改密级与删除只限所有者、显式 `owner` 角色与平台管理员** —— 降级会让原本不可见的资料变得可见，删除不可逆，两者都不能由同空间普通成员发起（`403 library_sensitivity_forbidden` / `403 library_delete_forbidden`）；显式 `viewer` 不可写（`403`），`editor` 可写不可删/改密级；不可见资料一律 404，不泄露存在性。

单文件上限为 `LIBRARY_MAX_FILE_BYTES`；每个个人或团队空间容量上限为 `LIBRARY_SPACE_QUOTA_BYTES`，**租户总量上限为 `LIBRARY_TENANT_QUOTA_BYTES`**（否则「每空间一份」会随部门数放大）；**历史版本占用的字节同样计入空间与租户配额**；容量校验在元数据事务内执行，超限返回 `409 library_quota_exceeded` / `409 library_tenant_quota_exceeded`，还原也重新校验容量。回收站保留期由 `LIBRARY_TRASH_RETENTION_DAYS` 控制（默认 0 = 关闭；>0 时网关后台维护任务每日分批彻底清理过期条目，先删元数据与容量计数、再删当前/历史版本对象，对象删除失败只记日志留给孤儿巡检；按租户写审计 `library.trash.purged`，只记数量不记文件名）。`limit` 必须是正整数，`offset` 必须是非负整数，非法值返回 `400 invalid_pagination`；最近更新在分页前排除文件夹。资料写操作是用户在控制台主动管理文件，记录审计但不新增审批单；Agent 仅通过当前用户鉴权后的只读上下文接口使用资料，首版不提供 Agent 写回工具，因此没有新增写工具审批路径。文本加入任务只填入输入框草稿，不自动发送；涉密内容仍由既有模型出域策略处理。**下载、预览和加入任务的文件读取都记审计**（`library.file.read`），密级变更记录变更前后的值。彻底删除只接受已在回收站中的资料，前端要求二次确认。

### 1.9.1 对象存储孤儿巡检接口（控制台「审计与 Trace」页入口）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/v1/admin/storage/orphans?prefix=` | 平台管理员扫描「数据库无引用、对象还在」的孤儿对象（忽略 `audit/` 归档前缀），返回 `{ prefix, objectTotal, referencedObjectCount, orphanCount, orphans, truncated, ignoredPrefixes }`，列表最多 500 条并带 `truncated` |
| POST | `/v1/admin/storage/orphans/purge` | 默认 **dry-run** 只算不删；body `{ confirm: true, keys?: string[], prefix?: string }` 才删除；删除前重新计算引用，单次最多 200 个，返回 `{ dryRun, matchedCount, deleted, remaining, deletedKeys, skipped }`；写审计 `storage.orphans.purged` |
| GET | `/v1/admin/storage/maintenance` | 平台管理员查看后台维护状态：回收站保留期（生效值 `retentionDays` / 环境配置 `configRetentionDays` / 控制台覆盖 `overrideRetentionDays`）与最近清理结果（`trash`）、孤儿 GC 模式（生效 `mode` / 环境配置 `configMode` / 控制台覆盖 `overrideMode`）/白名单/最小年龄/单轮与每租户上限/租户白名单/告警阈值/最近运行（`orphanGc.lastRun`，仅内存最近一次）；`/healthz` 的 `eap.maintenance` 暴露不含配置细节的脱敏摘要（模式、时间、计数、告警标记） |
| PUT | `/v1/admin/storage/maintenance/settings` | 平台管理员修改运行时维护开关：body `{ orphanGcMode?: 'off' 或 'observe' 或 'apply' 或 null, trashRetentionDays?: 0–3650 的整数 或 null, confirm: true }`；`null` 清除该项覆盖回落环境配置；缺 `confirm:true` 返回 400 `confirmation_required`，非法值返回 400 `invalid_mode` / `invalid_retention_days`，空变更返回 400 `invalid_settings`；写入 `runtime_settings`（迁移 0015，重启后仍生效）并写审计 `storage.maintenance.settings_updated`，返回最新维护状态 |
| DELETE | `/v1/admin/storage/maintenance/settings` | 平台管理员清除控制台覆盖值（body `{ confirm: true }`），孤儿 GC 模式与回收站保留期回落到环境变量/默认配置；写审计 `storage.maintenance.settings_reset`，返回最新维护状态 |
| POST | `/v1/admin/storage/maintenance/orphan-gc/run` | 平台管理员立即按当前生效模式运行一次孤儿 GC：生效模式为 `off` 时返回 409 `orphan_gc_off`；`apply` 模式需 body `{ confirm: true }` 否则返回 400 `confirmation_required`；返回 `{ data: OrphanGcResult }` 并写审计 `storage.orphan_gc.run` |

控制台入口在「审计与 Trace」页底部「对象存储孤儿巡检」面板（仅 platform-admin 可见）：展示回收站保留期与孤儿 GC 模式/最近运行/白名单/上限/告警阈值，并提供**存储维护开关**（孤儿 GC 模式 / 回收站保留期输入 → 二次确认对话框 → `PUT` 保存；「恢复配置默认」→ `DELETE`；「立即运行孤儿 GC」→ `POST .../orphan-gc/run`，apply 模式弹危险确认）；下方仍是扫描 → 清理预演 → 确认清理。控制台覆盖值持久化在 `runtime_settings`，重启后仍生效；每次变更/手动运行写审计。自动 GC 由 `STORAGE_ORPHAN_GC_MODE` 控制：`off`（默认）/ `observe`（周期扫描只记日志与样例，绝不删除）/ `apply`（周期删除，需同时满足：key 命中 `STORAGE_ORPHAN_GC_ALLOW_PREFIXES` 白名单（默认 `library/,knowledge/`）、若配置 `STORAGE_ORPHAN_GC_TENANT_ALLOWLIST` 则 key 中租户命中白名单、对象有 `lastModified` 且年龄 ≥ `STORAGE_ORPHAN_GC_MIN_AGE_MS`（默认 24h，缺失时间 fail-closed 跳过）、删除前重新读取 DB 引用集仍无引用、单轮最多 `STORAGE_ORPHAN_GC_MAX_DELETE_PER_RUN`（默认 50，硬上限 200）且每租户不超过 `STORAGE_ORPHAN_GC_MAX_DELETE_PER_TENANT`（默认 20）；孤儿数达到 `STORAGE_ORPHAN_GC_ALERT_THRESHOLD`（默认 10）或 apply 有删除时记 WARN 告警并在状态中标记 `alert`；`audit/` 托管前缀始终排除）。

### 1.10 技能接口（控制台「技能」页 + 运行面）

技能（Skill）是给 Agent 的领域操作指引。**已发布版本不可变**：编辑已发布技能会生成 `version+1` 的草稿，
发布后旧版本转 `archived`。**应用级绑定**（`appIds`）：空数组 = 所有应用可见；非空 = 只有请求
`appId`（查询参数 `?appId=` 或请求头 `x-app-id`）命中的应用可见（不传 `appId` 时绑定技能一律不可见）。

| 方法 | 路径 | 说明 | 权限 |
|---|---|---|---|
| GET | `/v1/skills?status=&q=&page=&pageSize=` | 技能列表（平台管理员看全部；普通用户只看已发布且可见的） | 登录用户 |
| GET | `/v1/skills/:id` | 技能详情 + 版本历史 | 同上（普通用户草稿 404） |
| POST / PUT | `/v1/skills`、`/v1/skills/:id` | 新建 / 编辑（可改 `appIds`、`allowedTools` 等） | 平台管理员 |
| POST | `/v1/skills/:id/publish`、`/archive` | 发布 / 下线 | 平台管理员 |
| DELETE | `/v1/skills/:id` | 删除技能（连同其版本） | 平台管理员 |
| GET | `/v1/skills/catalog?appId=` | **运行面目录**：已发布 + 可见 + 应用可见的技能，返回 `{ data, prompt }`（`prompt` 是可直接注入系统提示的目录段）。条目含 `status` 与 `appIds` | 登录用户 |
| GET | `/v1/skills/:id/content?appId=` | **运行面正文**（`skill.read` / `@技能` / 会话常驻 / 工作流节点绑定共用）；不可见或应用不匹配返回 **404** | 登录用户 |
| GET | `/v1/skills/triggers?appId=` | **运行面触发规则**（关键词 → 技能）；只返回「目标技能对该应用可见」的规则，含命中统计 `hitCount` / `lastHitAt` | 登录用户 |
| POST | `/v1/skills/triggers/hits` | 运行面命中上报：`{ triggerIds: string[] }`（只记本租户规则、去重、单次最多 50 条）→ `{ data: { recorded } }`；agent-core 命中后异步调用，不阻塞对话 | 登录用户 |
| GET / POST / PUT / DELETE | `/v1/admin/skill-triggers`、`/v1/admin/skill-triggers/:id` | 触发规则管理 CRUD（`mode`：`recommend` 只推荐 / `body` 带正文；默认 `recommend`） | 平台管理员 |

> 编辑触发规则不会重置命中统计（`hit_count` / `last_hit_at` 只在命中上报时变化）。
> 目录与触发规则按应用过滤时先取全量再过滤，避免分页截断导致「同一个应用偶发看不见某技能」。

### 1.11 应用接口（控制台「工作任务」应用上下文与「应用与配额」管理）

应用（Applications）是预算 / 限流与技能应用级绑定（`skill.appIds`）的载体：

| 方法 | 路径 | 说明 | 权限 |
|---|---|---|---|
| GET | `/v1/apps` | 当前租户**启用中**的应用列表 `{ data: [{ id, name }] }`（运行面选择器数据源） | 任意登录用户 |
| GET | `/v1/admin/apps` | 当前租户全部应用（含停用与配额字段） | admin / platform-admin（身份属性已确认） |
| POST | `/v1/admin/apps` | 新建应用 `{ id?, name, qpsLimit?, perRequestTokenLimit?, monthlyBudgetUsd?, enabled? }`；`id` 可留空自动生成 `app-<8hex>`，显式 ID 需小写字母/数字/下划线/连字符 1–40 位；重名 409、数值越界 400；写审计 `app.created` | 仅 platform-admin + 策略放行 |
| PUT | `/v1/admin/apps/:id` | 更新应用名称 / 配额 / 启停（body 同 POST，省略字段用默认值）；不存在 404；写审计 `app.updated`（含 before/after） | 仅 platform-admin + 策略放行 |
| DELETE | `/v1/admin/apps/:id` | **先做引用检查**：被技能（`skills.app_ids`）/ 触发器（`config.appId`）/ 工作流运行（`app_id`）/ 会话（`app_id`）引用时返回 `409 app_in_use` 并带 `references` 统计，提示改为停用（归档）；无引用时物理删除并写 `app.deleted` 审计（被引用时写 `app.delete_blocked`）；不存在 404 | 仅 platform-admin + 策略放行 |

> 应用 ID 会被技能绑定、预算与审计记录引用，所以默认用停用（`enabled=false`，即归档）代替删除；只有**完全未被引用**的应用才允许物理删除。停用后不再出现在 `/v1/apps` 与运行面选择器中。控制台入口在「预算看板 → 应用与配额」面板（新建/编辑/删除对话框仅对平台管理员显示，删除需二次确认）。
>
> **配额触达公开文案**：预算/限流拒绝会在网关错误体带 `error.code`，agent-core 的 `publicErrorText` 据此返回可操作文案而不是折成「模型服务繁忙」——`budget_exceeded`（预算熔断：月度预算超限或预估成本超剩余预算）→「预算配额已触达…」；`quota_exceeded`（QPS 限流 / 单请求 Token 超限）→「请求配额已触达…」；`app_unavailable`（应用不存在或停用）→「当前应用不存在或已停用…」；`tenant_unavailable` →「租户不存在或已禁用…」。前端对话错误卡片（`runErrorCopy`）同步识别上述文案。

控制台「工作任务」输入栏的应用选择器用它填充；用户选中的应用作为 `appId`：
- 技能目录 `/v1/skills/catalog?appId=...` 与触发规则 `/v1/skills/triggers?appId=...` 只返回该应用可见的技能（含全局技能与绑定到该应用的技能）；
- AG-UI 运行请求通过 `forwardedProps.appId` 下发，agent-core 据此取技能正文、目录与触发规则，并记入新会话的 `app_id`。

演示环境播种 3 个应用：`app-default`（默认应用）、`app-finance`（财务应用）、`app-hr`（人事应用）。

---

## 二、Agent Core（默认 8090）

请求体 JSON 格式错误返回 `400 invalid_json`，超过 `SECURITY_MAX_BODY_BYTES` 返回
`413 payload_too_large`；未处理的服务端异常返回 `500 internal_error`，响应不包含内部异常细节。

### 2.1 对话

```http
POST /api/chat
{ "message": "公司年假制度是怎么规定的？", "session_id": "可选", "app_id": "可选", "model": "可选" }
```

```json
{
  "session_id": "820a6dd6-…",
  "content": "## 结论\n根据公司《员工年假管理制度》…",
  "iterations": 3,
  "tool_calls": [{ "name": "knowledge.search", "args": { "query": "…" }, "ok": true, "output": "…" }],
  "trace_id": "e76e43d2354345bd85fd40baf5185ebb"
}
```

未传 `session_id` 时自动新建会话。

### 2.2 AG-UI 标准事件流（控制台流式对话）

```http
POST /ag-ui
Authorization: Bearer <JWT>
Content-Type: application/json
Accept: text/event-stream
```

请求体是 AG-UI 标准的 `RunAgentInput`：

```json
{
  "threadId": "会话 id（= 平台 sessionId）",
  "runId": "本轮 run id（可省略，后端生成）",
  "messages": [{ "id": "u1", "role": "user", "content": "查一下我的待办" }],
  "state": {},
  "tools": [],
  "context": [],
  "forwardedProps": { "sessionId": "可选，与 threadId 同义", "appId": "可选", "model": "可选；管理员按会话选择，缺省使用默认模型" }
}
```

响应为 `text/event-stream`，帧格式 `data: {json}\n\n`（`@ag-ui/client` 的 `parseSSEStream` 按此解析）。
事件字段与 `@ag-ui/core` 0.0.54 对齐：

| 事件 | 触发时机 | 关键字段 |
|---|---|---|
| `RUN_STARTED` | 本轮开始 | `threadId` `runId` |
| `CUSTOM` `eap.session` | 会话确定后 | `value.sessionId` |
| `TEXT_MESSAGE_START` | 每轮 ReAct 迭代开始 | `messageId` `role` |
| `TEXT_MESSAGE_CONTENT` | 模型正文增量 | `messageId` `delta` |
| `TEXT_MESSAGE_END` | 本轮正文结束 | `messageId` |
| `TOOL_CALL_START` | 工具调用开始 | `toolCallId` `toolCallName` `parentMessageId` |
| `TOOL_CALL_ARGS` | 工具参数分片 | `toolCallId` `delta` |
| `TOOL_CALL_END` | 参数收口 | `toolCallId` |
| `TOOL_CALL_RESULT` | 工具执行完成 | `messageId`（`<父消息id>:<toolCallId>`）`toolCallId` `content` `role` |
| `CUSTOM` `eap.approval_pending` | 命中需人工确认的工具 | `value.approvalId` `value.tool` `value.args` |
| `CUSTOM` `eap.approval_decided` | 审批有结论 | `value.decision`（approved/rejected/expired/cancelled） |
| `RUN_FINISHED` | 本轮结束 | `threadId` `runId` `result` |
| `RUN_ERROR` | 本轮异常 | `message` `code` |

**会话语义**：会话 id 由客户端生成（`threadId` / `forwardedProps.sessionId`），
服务端按需创建 —— 已存在则沿用，跨租户或同租户跨用户访问均返回 403。

**人工确认（HITL）**：仍是跨用户审批。命中敏感写操作时后端挂起本轮请求、
SSE 连接保持打开（默认上限 `AGENT_APPROVAL_TIMEOUT_MS` = 300 秒），
在「审批中心」批准后工具继续执行，事件流不断。

```bash
# EAP_DEMO_PASSWORD 由部署方按本地约定提供（本文不列出）
TOKEN=$(curl -s -X POST "http://127.0.0.1:8082/realms/enterprise/protocol/openid-connect/token" \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  -d "grant_type=password&client_id=eap-webui&username=eap-demo&password=$EAP_DEMO_PASSWORD" \
  | python3 -c "import sys,json;print(json.load(sys.stdin)['access_token'])")

curl -sN -X POST http://127.0.0.1:8090/ag-ui \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"threadId":"t1","runId":"r1","messages":[{"role":"user","content":"查一下我的待办"}]}'
```

### 2.3 会话

```http
GET /api/sessions                      → { "data": [{ "id", "tenantId", "userId", "title", "createdAt", "updatedAt" }] }
GET /api/sessions/:id/messages        → { "data": [{ "id", "sessionId", "role", "content", "createdAt", "toolCalls", "traceId" }] }
DELETE /api/sessions/:id               → 204；删除本人的会话及消息，审批、审计与 Trace 保留；不存在或无权访问返回 404，运行中返回 409
GET /api/tools                        → { "data": [ToolSpec], "count": 11 }
GET /healthz                          → { "ok": true, "service": "agent-core" }
```

> **运行与删除的互斥是进程内状态**：占用表保存在 agent-core 进程内存里，
> 因此「运行中拒绝删除（409）」只在**单个 agent-core 进程**内严格成立。
> Compose 与单机部署是单进程，语义完整；Helm 的 `appLayer.agentCore.replicaCount` 默认也为 1。
> 多副本下删除请求若落到另一个副本，可能与另一副本上的生成并行（生成结果会变成孤儿消息，
> 但不会复活已删除的会话）。扩展到多副本前需实现数据库或 Redis 共享协调及会话持久化。

---

### 2.4 AI 工作流（阶段 B / C / D）

所有接口都要求 `Authorization: Bearer <JWT>`，身份、租户和部门只从令牌解析。草稿创建、编辑、调试和正式运行
均以实际调用者身份访问模型、知识和工具；发布、启动与恢复会重新校验资源权限。

```text
GET    /api/workflows
POST   /api/workflows
GET    /api/workflows/:id
PUT    /api/workflows/:id/draft
POST   /api/workflows/:id/validate
POST   /api/workflows/:id/submit-review
POST   /api/workflows/:id/review
POST   /api/workflows/:id/publish
GET    /api/workflows/:id/versions/:version
DELETE /api/workflows/:id

POST   /api/workflows/:id/debug-runs
POST   /api/workflows/:id/runs
GET    /api/workflow-runs
GET    /api/workflow-runs/:id
GET    /api/workflow-runs/:id/steps
GET    /api/workflow-runs/:id/events
POST   /api/workflow-runs/:id/cancel
POST   /api/workflow-runs/:id/recover

GET    /api/workflow-triggers?workflowId=
POST   /api/workflow-triggers
POST   /api/workflow-triggers/:id/enable
POST   /api/workflow-triggers/:id/disable
POST   /api/workflow-triggers/:id/rotate-secret
DELETE /api/workflow-triggers/:id
POST   /api/workflow-hooks/:id

GET    /api/workflow-templates
GET    /api/workflow-templates/:id
POST   /api/workflow-templates
PUT    /api/workflow-templates/:id/draft
POST   /api/workflow-templates/:id/publish
POST   /api/workflow-templates/:id/install
DELETE /api/workflow-templates/:id
```

`GET /api/workflow-runs` 支持 `limit`、`cursor`、`workflowId`、`status` 和 `workflowAvailability` 查询参数。
`workflowAvailability=active` 只返回所属工作流仍存在且未软删除的运行；`unavailable` 返回所属工作流已删除或记录缺失的历史运行。
不传该参数仍返回全部可见运行，保持既有调用方兼容。可用性条件在游标分页前下推存储层，不会只过滤当前页而造成漏记录。
控制台默认展示 `active`，可切换“历史运行”或“全部”；历史运行保留追溯入口，但不提供指向已删除工作流的编辑入口。

正式启动示例：

```http
POST /api/workflows/wf-1/runs
Content-Type: application/json
Authorization: Bearer <JWT>

{ "version": 1, "input": { "question": "请审查这份制度" }, "idempotencyKey": "client-unique-key" }
```

启动与检查点恢复返回 `202` 和运行记录，节点由 Temporal Worker 推进。审批决定通过 Signal 立即唤醒，
Timer 与审批查询负责兜底续跑，不再需要调用方手动恢复。调试请求可携带 `nodeId`，表示只执行
该节点及其必要祖先，不触发后续节点。控制台工作流列表对已发布工作流提供「发起运行」入口（POST `/:id/runs`，
输入为 JSON 对象）；编辑器顶部「触发器」按钮管理 `schedule`（cron + timezone）与 `webhook` 触发器。

**运行的应用上下文**：`POST /:id/runs` 与 `POST /:id/debug-runs` 接受可选 `appId`（1–64 字符，写入
`workflow_runs.app_id`，迁移 `0011`）；执行上下文（token-exchange）与循环/子流程子运行继承该 `appId`，节点技能提示
按 `skillVisibleForApp` 过滤（与对话页/`@技能` 同口径）。控制台编辑器顶部有「工作流应用上下文」选择器，同时用于
节点技能下拉（`skills/catalog?appId=`）与运行请求；WorkflowsPage「发起运行」对话框也可选应用上下文。

**工作流触发器**（仅工作流属主或管理员可管理，可见范围同工作流）：

- `POST /api/workflow-triggers` body `{ workflowId, kind: 'schedule' | 'webhook', config, enabled }`：
  `schedule` 的 `config` 需要 `cron`（至少 5 段）与可选 `timezone`（默认 `UTC`）；`webhook` 的响应**只此一次**
  返回 `secret`（Ed25519 私钥，base64 PKCS#8）与 `webhookPath`（`/api/workflow-hooks/<id>`），服务端只存公钥。
- `POST /api/workflow-triggers/:id/enable` / `disable`：启停（手动启停会清掉「随工作流停用」标记）。
- `POST /api/workflow-triggers/:id/rotate-secret`：仅 Webhook；换新密钥对并返回一次性新私钥，旧私钥立刻失效。
- `DELETE /api/workflow-triggers/:id`：删除触发器（同时移除调度）。
- `GET /api/workflow-triggers?workflowId=`：返回列表；定时触发器额外带 `nextRunAt` / `lastTriggeredAt`
  （来自 Temporal schedule `describe`，不可达时省略）。
- `POST /api/workflow-triggers/:id/trigger`：手动「立即触发一次」body 可选 `{ input }`（对象；省略时用触发器配置的
  `config.input`）；走与 webhook/定时完全相同的 `eapTriggeredRun` 路径（以触发器创建者身份快照启动已发布版本），
  返回 `202 { fired: true, triggerId, eventId }`；停用中的触发器返回 `409 trigger_disabled`；写审计
  `workflow.trigger.manual_fire`。
- `POST /api/workflow-hooks/:id`：Webhook 回调入口，调用方用私钥对请求签名，服务端用存下的公钥验签。

启动和检查点恢复在**受理前**会重新解析资源白名单：令牌失效、租户停用或网关不可达都直接报错
（`503 resource_scope_unavailable` / `403 tenant_disabled`），不会先回 `202` 再把运行丢在排队里。
受理后的执行结果以运行详情的 `status` / `errorCode` 为准。

**失败或中断运行的检查点恢复（`POST /api/workflow-runs/:id/recover`）**

`failed` 和 `interrupted` 都是终态，不会被重开。恢复会新建一条运行，沿用原流程版本、定义、
输入与模式，并以 `recoveredFrom` 指向旧运行；已成功和已跳过节点直接恢复输出，不重复调用外部系统。

- 只有**原发起人**能调用：管理员也不能代跑（`403 resume_identity_mismatch`）；其他人按可见范围得到 `404 run_not_found`。
- 任一步骤存在 `sideEffectUnknown` 时直接 `409 side_effect_unknown`。此时必须先核查外部系统状态并另建流程，
  平台不提供“确认后继续重放”的绕过入口。
- 工作流被软删除时 `409 workflow_deleted`，不静默重建。
- 恢复带幂等键 `recover:<sourceRunId>:<attempt>`：同一时刻的重复调用收敛为同一条运行；
  上一次恢复已终态后再试会使用新的 attempt。
- 受理前按恢复时点重新校验角色、部门、密级和资源范围。

```http
POST /api/workflow-runs/run-1/recover
Content-Type: application/json
Authorization: Bearer <JWT>

{}
```

事件流使用 `fetch() + ReadableStream` 读取，不要把令牌放进 query string：

```text
event: snapshot / run_status / step_status / approval_pending / approval_decided / error / done
data: { ...JSON... }
```

首帧 `snapshot` 包含运行和全部步骤，重连无需补历史；心跳为 15 秒注释帧，同一运行最多 5 个订阅。
`error` 事件之后服务端结束本次响应，客户端重连即可拿到新的首帧快照。
列表使用 `limit`（1–200，默认 50）和 `cursor` 分页。

主要错误码：

| 错误码 | 状态码 | 含义 |
|---|---|---|
| `identity_attributes_unconfirmed` | 403 | 身份属性未确认；所有工作流、模板和运行变更均被拒绝，`detail.missingAttributes` 给出字段清单 |
| `user_delete_revocation_incomplete` | 502 | 账号**已删除**，但旧令牌撤权（epoch + 墓碑）写入失败；需要人工检查撤权存储 |
| `workflow_not_found` / `workflow_version_not_found` / `run_not_found` | 404 | 记录不存在或对当前调用者不可见；受限身份也不会继承管理员读取范围 |
| `workflow_edit_forbidden` / `workflow_delete_forbidden` / `debug_forbidden` | 403 | 非属主改稿 / 删除 / 调试 |
| `publish_requires_review` | 403 | 他人的草稿必须经审核发布 |
| `resource_forbidden` / `resource_check_required` | 403 | 定义使用了当前身份不可用的资源 |
| `invalid_pagination` / `invalid_request` / `invalid_run_status` | 400 | 请求参数、分页游标或状态过滤值非法 |
| `workflow_department_invalid` | 400 | 部门归属不合法（部门可见却未绑定部门、多部门用户未显式选择、指向他人部门） |
| `invalid_version_state` / `invalid_run_state` / `workflow_review_rejected` | 409 | 状态机不允许该操作 |
| `run_already_exists` | 409 | 同一运行 ID 或幂等键已存在（幂等命中时 mode / version / checksum / input / 恢复来源 `recoveredFrom` 必须一致，否则 `idempotency_conflict`） |
| `side_effect_unknown` | 409 | 源运行存在结果不明的写操作，禁止检查点恢复；先核查外部系统并另建流程 |
| `workflow_deleted` | 409 | 运行所属工作流已被软删除，无法创建恢复运行 |
| `definition_too_large` | 413 | 工作流定义体积超过运行状态上限 |
| `resource_scope_unavailable` | 503 | 网关不可达，资源白名单解析失败 |
| `too_many_running_runs` | 429 | 并发限额已满，启动入口不排队 |
| `library_write_rate_limited` | 429 | 资料空间写操作超过每用户每分钟上限；带 `Retry-After` 响应头（秒），可通过 `LIBRARY_WRITE_RATE_LIMIT_PER_MINUTE` 调整或置 0 关闭 |
| `chat_rate_limited` | 429 | 对话/嵌入请求超过每用户每分钟上限（网关 `/v1/chat/completions`、`/v1/embeddings` 与 Agent Core `/ag-ui` 共用；OpenAI 兼容接口错误体为 `error.code=chat_rate_limited`），带 `Retry-After` |
| `dev_token_rate_limited` | 429 | 开发态令牌签发超过每 IP 每分钟上限（仅 `AUTH_DEV_MODE=true` 生效），带 `Retry-After` |

软删除只移除工作流本身：`GET /api/workflows/:id` 之后返回 404，但已发布版本仍可读
（`GET /api/workflows/:id/versions/:version`），历史运行、步骤与审计证据不受影响。

#### 控制台使用方式（阶段 C）

控制台「工作流」页按下列顺序使用上述接口，不新增任何后端端点：

| 界面动作 | 接口 |
|---|---|
| 列表页加载 | `GET /api/workflows`、`GET /api/workflow-runs` |
| 待审收件箱（仅管理员） | `GET /api/workflows/review-queue` |
| 新建 / 删除 | `POST /api/workflows`、`DELETE /api/workflows/:id` |
| 打开编辑器 | `GET /api/workflows/:id` + `GET /api/workflows/:id/versions/:currentDraftVersion` |
| 保存草稿 | `PUT /api/workflows/:id/draft` |
| 校验定义 | `POST /api/workflows/:id/validate` |
| 送审 / 审核 / 发布 | `POST /api/workflows/:id/submit-review`、`POST /api/workflows/:id/review`、`POST /api/workflows/:id/publish` |
| 整流 / 单节点调试 | `POST /api/workflows/:id/debug-runs`（先保存草稿，单节点额外传 `nodeId`） |
| 运行详情 | `GET /api/workflow-runs/:id`、`GET /api/workflow-runs/:id/steps` |
| 实时刷新 | `GET /api/workflow-runs/:id/events`（SSE；40 秒心跳超时，瞬时故障最多重连 5 次，终态错误不重连，随后轮询） |
| 取消 | `POST /api/workflow-runs/:id/cancel` |
| 失败 / 中断检查点恢复 | `POST /api/workflow-runs/:id/recover` |
| 模板目录 / 详情 | `GET /api/workflow-templates`、`GET /api/workflow-templates/:id` |
| 创建 / 发布 / 下架模板 | `POST /api/workflow-templates`、`POST /api/workflow-templates/:id/publish`、`DELETE /api/workflow-templates/:id` |
| 模板迭代（新建版本） | `PUT /api/workflow-templates/:id/draft` → 再 `POST /api/workflow-templates/:id/publish` |
| 安装模板 | `POST /api/workflow-templates/:id/install` |

#### 待审队列（`GET /api/workflows/review-queue`）

返回当前草稿版本处于 `in_review` 的工作流，按**送审时刻**倒序
（`submittedAt` = 真正进入审核流的那一刻，即 `workflow_versions.submitted_at`；
草稿改几天再送审，排的是送审那一刻，不是草稿创建时刻。老库补列后回落到版本创建时间）：

```json
{
  "data": [{
    "workflowId": "…", "name": "制度审查", "ownerId": "…", "version": 3,
    "createdBy": "…", "lastModifiedBy": "…", "submittedAt": "2026-01-01T00:00:00.000Z",
    "canDecide": true
  }],
  "nextCursor": "…"
}
```

- **仅管理员可见**：审核是管理员专属动作，队列还会暴露他人草稿的存在与作者，
  非管理员直接 `403 forbidden`（不是返回空列表 —— 空列表会让人误以为没有待审项）。
- **`canDecide` 由服务端判定**：作者与最后修改人都不能审自己的版本（禁止自审），
  存储层的审核写路径同样会拒。接口展示由 `canReviewWorkflowVersion` 判定，与存储层 SQL 保持同一规则。
- 该路径必须注册在 `GET /api/workflows/:id` **之前** —— Express 按注册顺序匹配，
  否则 `/review-queue` 会被当成工作流 id。
- **游标翻页**：与其它列表接口同口径 —— `limit`（1–200 的整数，默认 50）与 `cursor`。
  游标由服务端按（排序键, 工作流 id）生成，客户端原样回传；结构或时间非法时
  `400 invalid_pagination`，**不能**静默退回「从头开始」（那会让客户端拿到重复数据）。
  控制台收件箱按 **10 条一页** 取数，用追加式「加载更多」而不是翻页：
  队列没有总数，界面只报「已加载 N 条」，不谎报总量；
  追加时按（工作流, 版本）去重 —— 翻页期间队列可能已经变了。

三点与接口契约直接相关、容易踩的坑：

- **保存草稿带结构校验**：`PUT /draft` 会先跑结构校验，不通过返回 `400 invalid_definition`，
  响应体的 `detail` 是逐条问题数组（`code` / `message` / `nodeId` / `path`）。
  控制台把 `detail` 展开进错误提示，并自动回填校验结果面板 —— 不能只显示「校验失败」。
- **输入节点与输出节点各恰好一个**，且每个节点都必须从输入可达、能到达输出。
  控制台在节点栏拦截「再加一个开始/结束」，但结构合法性仍以服务端校验为准。
- **省略 `deptId` 表示保留库中原值**，给空串表示显式清空（`visibility=department` 时会被拒）。
  控制台不传 `deptId` 就等于不动部门归属。

#### Agent 节点约束

- `allowedTools` 是 `serverId/tool` 子集；网关只从当前租户目录取真实工具定义并按该子集过滤，不使用客户端自行提交的 schema。
- 仅允许明确 `readOnly=true` 且无需人工确认的工具；其他工具分别返回 `agent_tool_not_read_only` / `agent_tool_requires_approval`，写操作使用工具节点。
- 模型工具参数必须是合法 JSON 对象；解析失败或类型不符返回 `invalid_tool_arguments`，不会以 `{}` 代替后继续执行。
- Agent 中途失败时，已发生的模型/工具调用仍计入运行级 `llmCalls` / `toolCalls`。

### 2.5 工作流模板市场（阶段 D）

模板只含**流程结构与资源槽位**，不含租户物理资源（见设计文档 12.1）。模型、知识范围与逻辑工具
在模板里一律是 `{"$slot": "<槽位名>"}` 占位符，安装时由调用者绑定成自己有权使用的真实资源。

```text
GET    /api/workflow-templates          # 目录：平台模板 + 本租户模板
GET    /api/workflow-templates/:id      # 详情：模板 + 版本列表（含各版本资源槽位）
POST   /api/workflow-templates          # 从已发布的工作流版本创建模板
PUT    /api/workflow-templates/:id/draft   # 生成/覆盖模板草稿版本（模板迭代入口）
POST   /api/workflow-templates/:id/publish   # 发布模板版本（发布后不可变）
POST   /api/workflow-templates/:id/install   # 安装为草稿 / 升级生成新草稿
DELETE /api/workflow-templates/:id      # 下架（软删除目录条目）
```

详情中的历史版本默认最多 50 条；若当前草稿或最新发布版本不在其中，会额外附上对应记录，
因此安装表单始终使用最新发布版本的槽位，不会因历史版本过多而退回旧槽位。

创建模板：

```http
POST /api/workflow-templates
Content-Type: application/json
Authorization: Bearer <JWT>

{ "name": "制度问答模板", "scope": "tenant", "workflowId": "wf-1", "version": 3 }
```

- 来源必须是**已发布**的工作流版本（`409 template_source_not_published`）：模板是给别人用的，
  未审草稿不该外流。
- 源工作流若是「仅自己」且创建者不是所有者，一律 `403 template_source_forbidden` ——
  把别人的私有流程变成全租户可见的模板是一次可见范围扩张。
- `scope=platform` 仅限 `platform-admin`；`scope=tenant` 限本租户 `admin / platform-admin`，
  归属租户只从令牌取，不接受客户端指定。

**模板迭代（`PUT /api/workflow-templates/:id/draft`）**

模板版本一经发布即不可变，所以「改模板」不是改已发布版本，而是生成一份**新的草稿版本**：

```http
PUT /api/workflow-templates/tpl-1/draft
Content-Type: application/json
Authorization: Bearer <JWT>

{ "workflowId": "wf-2", "version": 2 }
```

- 来源规则与创建模板**完全相同**：只接受已发布的工作流版本，私有工作流不能被他人拿来做模板来源。
- 已有草稿版本就**覆盖**它（版本号不变、创建时间不变），没有则在已发布版本之后新建一个版本号。
- 权限与发布一致：平台模板只有 `platform-admin` 能改，租户模板限本租户 `admin / platform-admin`。
- 草稿**发布之后**才成为新的可安装版本；已发布版本、已安装副本与正在运行的流程一律不动。
- 目录里按副本的 `sourceTemplateVersion` 与模板当前已发布版本比对，标出「有 N 个副本待升级」——
  **只提示，不自动同步**（见设计文档 12.3）。

安装模板：

```http
POST /api/workflow-templates/tpl-1/install
Content-Type: application/json
Authorization: Bearer <JWT>

{
  "version": 2,
  "name": "我的制度问答",
  "bindings": [
    { "slot": "model-1", "value": "smart-model" },
    { "slot": "tool-2", "value": "mcp/read" }
  ]
}
```

- **绑定必须给全**：缺槽位直接 `400 template_bindings_incomplete`，并在 `detail.slots` 里列出
  未绑定的槽位名 —— 不能给出一份跑不起来的定义。
- 未知槽位 `400 template_binding_unknown_slot`；工具槽位的绑定值必须是 `serverId/tool` 格式，
  否则 `400 template_binding_invalid`。
- 绑定后的定义按**安装者**身份重校验：用到无权使用的模型、知识范围或工具时
  `403 resource_forbidden`。模板不能替安装者授权。
- 落点有两种：不带 `workflowId` 时**新建**一个工作流草稿（默认「仅自己」可见）；
  带 `workflowId` 时在该工作流下**生成一份新的草稿版本**（版本号递增，旧草稿保留）。
  两种情况都只产生草稿，定义名称与目标工作流一致；已发布版本与正在运行的流程不动。
  并发升级采用仅插入写，同号版本冲突返回 `409 workflow_version_conflict`，不会互相覆盖。
- 装出来的工作流会记下 `sourceTemplateId` / `sourceTemplateVersion` / `sourceChecksum`，
  供租户比对模板是否有新版本。

下架（`DELETE`）是**软删除**目录条目：已发布版本与来源校验和不被物理删除，
已经装走的副本与历史审计不受影响。

| 错误码 | 状态码 | 含义 |
|---|---|---|
| `template_not_found` / `template_version_not_found` | 404 | 模板不存在或对当前调用者不可见（跨租户的租户模板按 404 处理） |
| `forbidden` | 403 | 作用域不匹配：租户管理员不能发/下架平台模板 |
| `template_source_forbidden` | 403 | 不能拿他人的「仅自己」工作流当模板来源 |
| `template_bindings_incomplete` / `template_binding_unknown_slot` / `template_binding_invalid` | 400 | 绑定不全、槽位不存在或绑定值格式非法 |
| `template_source_not_published` / `template_version_not_published` | 409 | 来源工作流或模板版本尚未发布 |
| `template_version_published` | 409 | 模板版本已发布，不能重复发布或覆盖 |
| `template_version_conflict` | 409 | 模板版本写入失败（版本号冲突或存储层拒绝） |
| `template_definition_invalid` | 400 | 模板定义里残留了租户物理资源（安装被拦下） |
| `template_write_rejected` / `template_publish_rejected` / `template_delete_rejected` | 409 | 写入被存储层拒绝（作用域、归属或状态冲突） |


## 三、MCP Server（8091 / 8092 / 8093）

标准 MCP Streamable HTTP 协议，路径 `/mcp`。非 MCP 客户端（如网关）走网关的 `/v1/mcp/*` 接口。

| Server | 端口 | 工具 |
|---|---|---|
| eap-knowledge | 8091 | `knowledge.search`、`knowledge.list_documents`、`knowledge.upsert_document`※、`knowledge.delete_document`※ |
| eap-chatbi | 8092 | `chatbi.query`、`chatbi.list_metrics`、`chatbi.run_sql` |
| eap-business | 8093 | `business.query_todo`、`business.query_contract`、`business.write.submit_expense`※、`business.write.approve_task`※ |

※ = 需人工确认（`requiresConfirmation: true`），会进入 HITL 流程。

工具元数据通过 MCP `_meta` 下发给网关：

```json
{ "requiresConfirmation": true, "sensitivity": "internal", "dataScope": "write", "requiresConfirmedIdentity": true }
```

`requiresConfirmedIdentity` 是受限身份的三态声明：`true` 要求已确认身份；
`false` 显式允许进入知识/business 的受限资源过滤；未声明按失败关闭处理。
TypeScript 与 DB-GPT ChatBI 均为 `true`，知识/business 读工具为 `false`，写工具为 `true`。

---

## 四、身份 claims 约定


| claim | 含义 | 缺失时 |
|---|---|---|
| `sub` | 用户 ID（稳定主体标识，审计与权限判定以此为准） | 依次回退 `preferred_username` → `oid` → `unknown` |
| `tenant_id` | 租户 ID | 单租户使用服务端配置；多租户留空并受限 |
| `role` | 角色 | `employee`（既有兼容规则） |
| `dept_id` | 部门 ID | 不兜底；留空并受限 |
| `sensitivity` | 数据密级 | 不静默按 internal 放行；留空并受限 |
| `scope` / `scopes` | 授权范围 | 空数组 |

> **`sub` 缺失必须回退，不能塌缩成 `unknown`**：否则所有用户的 `user_id` 相同，
> 审计日志与审批单无法区分操作者。回退链见 `packages/auth-middleware/src/index.ts`
> 的 `subjectFromClaims`，单测见 `tests/auth.test.ts`。

### 4.1 Keycloak 真实令牌

`deploy/compose/keycloak/realm-eap.json` 定义 realm `enterprise`，含三个客户端：

| clientId | 类型 | 用途 |
|---|---|---|
| `eap-webui` | 公开客户端 | 前端 OIDC 授权码 + PKCE，`directAccessGrantsEnabled` 便于本地直登 |
| `eap-agent` | 机密客户端 | 服务端 client_credentials 取 JWT（平台内部服务账号） |
| `eap-gateway` | 机密客户端 | 网关管理面调用 |

realm 内置 client scope `eap-context`，用 user-attribute 协议映射器把
`tenant_id` / `dept_id` / `sensitivity` / `role` 注入 access token ——
这是方案 7.1「JWT 含 tenant_id / user_id / role / dept_id」的落地方式。

> **realm JSON 必须显式内联 Keycloak 内置 client scope**
> （`profile` / `email` / `roles` / `web-origins` / `acr` / `basic` …）。
> Keycloak 26 的 `--import-realm` **文件导入路径不会种下内置 scope**，
> 一旦 realm JSON 里声明了 `clientScopes` 数组，导入结果就只剩数组里列出的那几个 ——
> 表现为客户端 `defaultClientScopes` 被静默裁剪、token 里没有 `sub` /
> `preferred_username` / `realm_access`、请求 `scope=openid profile` 报 `Invalid scopes`。
> 内置 scope 定义副本见 `deploy/compose/keycloak/builtin-client-scopes.json`，
> 复核命令：`python3 scripts/keycloak-admin.py scopes enterprise`。

realm 角色与平台内置角色一一对应：`platform-admin` / `admin` / `manager` / `employee`，
另有 `auditor` / `approver` 两个能力位（并入 `scopes` 下发）。
中间件的映射规则：

1. `role` 声明合法（属于上述四个）→ 直接采用
2. 否则按 `realm_access.roles` 优先级 `platform-admin` > `admin` > `manager` > `employee` 取
3. 都不命中 → 降级 `employee`

Keycloak 内置角色（`offline_access` / `uma_authorization`）**不会**被当作业务角色，
也不会进入 `scopes` —— 否则会越过角色校验。

**空串属性按缺失处理**：Keycloak 的 user-attribute 映射器在用户没有该属性时会下发空串。
`role` 按上述兼容规则降为 `employee`；单租户可使用服务端配置的默认租户。
`dept_id` / `sensitivity` 不兜底，多租户缺 `tenant_id` 也不落默认租户；这些身份进入受限状态，
不能通过商业模型、ChatBI 或写入/管理接口把畸形身份当成正常身份。

#### 服务账号令牌（组件间机器对机器调用）

MCP Hub 的 Text2SQL 需要回调网关，属于机器对机器调用，用 Keycloak `client_credentials`：

```http
POST /realms/enterprise/protocol/openid-connect/token
Content-Type: application/x-www-form-urlencoded

grant_type=client_credentials&client_id=eap-agent&client_secret=***
```

- 服务账号身份 `service-account-eap-agent` 显式声明 `tenant_id=t-default` /
  `dept_id=dept-general` / `sensitivity=internal` / `role=employee`
- 客户端 secret 只在环境变量 / K8s Secret（`KEYCLOAK_SERVICE_CLIENT_ID` / `KEYCLOAK_SERVICE_CLIENT_SECRET`）
- 取令牌的实现：`packages/platform-core/src/auth/service-token.ts` → `serviceToken()`，
  按到期时间缓存（提前 30 秒续期），并发调用只打一次 Keycloak
- `AUTH_DEV_MODE=true` 时自动退回本地自签 token，不打 Keycloak（仅联调用）

### 4.2 开发态令牌

`AUTH_DEV_MODE=true` 时接受本地 HS256 签发的 dev token（`scripts/issue-token.ts`）。
生产必须 `AUTH_DEV_MODE=false`，此时只有 Keycloak 签发的 RS256 令牌能通过校验。

网关 `GET /healthz` 会回报当前鉴权模式，便于验收脚本自动判断令牌来源：

```json
{
  "ok": true,
  "service": "agentgateway",
  "eap": {
    "authMode": "oidc",
    "issuer": ["http://127.0.0.1:8082/realms/enterprise"],
    "cache": {
      "configured": "redis",
      "active": "memory",
      "status": "degraded",
      "reason": "Redis 不可用，当前使用进程内缓存"
    },
    "store": {
      "configured": "postgres",
      "backend": "postgres"
    }
  }
}
```

`authMode` 为 `oidc` 表示走真实 Keycloak；为 `dev` 表示接受本地自签令牌（仅限开发环境）。
`cache.status=degraded` 时服务仍可使用进程内缓存，但 `active=memory` 表示共享缓存与跨副本原子计数当前不可用。

`store` 同样分两层：`configured` 是部署时写的档位（`metadata` = SQLite 档位 / `postgres` = PostgreSQL 档位），
`backend` 是**实际**在跑的引擎（`sqlite` / `postgres`）。
两者必须一致：选了 `postgres` 却没有 `POSTGRES_URL` 时平台**启动直接失败**，
不会静默回落到 SQLite —— 多副本下那等于各写各的本地库。

### 4.3 服务间静态凭证（`AUTH_SERVICE_TOKENS`）

部分重型组件无法走 OIDC 流程（DB-GPT 的 OpenAI 代理客户端、RAGFlow 等第三方服务），
需要用静态 API Key 直调网关。为此网关开了一条**服务间静态凭证**通道：

```bash
# .env
# 格式：<凭证>:<角色>:<租户>:<部门>:<密级>
AUTH_SERVICE_TOKENS=eap-dbgpt-local-key:employee:t-default:dept-general:internal
```

- 中间件校验链**先查服务凭证、再查 Keycloak JWT**（`packages/auth-middleware/src/index.ts`
  的 `verifyServiceToken()`）
- **不旁路任何治理**：策略引擎、三级预算、护栏、审计照常生效，服务身份与用户身份走同一条链路
- 角色受限：只能是平台内置角色，非法角色**降级为 `employee`**而非放行
- 凭证本身**不进日志、不进审计 payload**（审计记录的是服务身份标识）
- 默认关闭：不配置 `AUTH_SERVICE_TOKENS` 时该通道完全不存在
- 上线前必须替换为正式凭证，建议改由 Vault / K8s Secret 注入

## 五、重型组件对外接口

重型组件与平台服务**端口完全隔离**（宿主端口整体右移），前缀 `eapheavy-`。

### 5.1 RAGFlow v0.22.1（文档引擎）

| 端点 | 端口 | 说明 |
|---|---|---|
| HTTP API | 9380 | `/v1/*` |
| Web 界面 | 8095 | 容器内 80，宿主映射 8095 |
| MySQL（元数据库） | 3307 | 库 `rag_flow` |

鉴权是**三段式**，三套凭证互不通用：

1. **Web API 令牌**：登录（`POST /v1/user/login`）后从**响应头** `Authorization` 取值。
   口令需先经服务端公钥 RSA PKCS1v1.5 加密（对 base64 后的密码再加密），不能明文提交。
   该令牌**不能带 `Bearer ` 前缀**，且 **body 的 `data` 字段无效**。
2. **SDK API Key**：`POST /v1/system/new_token` 生成 `api_key`，用于 `Authorization: Bearer <api_key>`。
3. **端点语义**：`POST /api/v1/datasets/{id}/chunks` 是**触发解析**（参数 `document_ids`），
   **检索**是 `POST /v1/retrieval`；嵌入模型标识必须是 `<llm_name>@<factory>` 形式，
   内置嵌入为 `BAAI/bge-m3@Builtin`。

```bash
# 健康检查（db / doc_engine / redis / storage 四项）
curl -s http://127.0.0.1:9380/v1/system/healthz
# {"db":"ok","doc_engine":"ok","redis":"ok","status":"ok","storage":"ok"}
```

### 5.2 DB-GPT 0.8.3（ChatBI 引擎）

| 端点 | 端口 | 说明 |
|---|---|---|
| 模型 API Server | 8094 | 容器内 8092（避开平台 ChatBI MCP 的 8092） |
| **Web Server** | **8096** | 容器内 8093 —— DB-GPT 原生形态（datasource / Text2SQL / awesomes / 知识库） |
| **MCP Server** | **8097** | 容器内 8094 —— 平台侧薄适配器（FastMCP + streamable-http），路径 `/mcp` |
| 元数据库 | 5433 | 库 `dbgpt`（复用重型栈 PostgreSQL） |

形态为 **controller + worker + apiserver + webserver 四件套同容器**，
模型服务对外是 OpenAI 兼容接口：

```bash
# 模型列表（无 Key → 401）
curl -s http://127.0.0.1:8094/api/v1/models -H "Authorization: Bearer eap-dbgpt-local-key"

# 对话（真实模型：apiserver → worker → proxy/openai → agentgateway → MiniMax-M3.1-Flash）
curl -s -X POST http://127.0.0.1:8094/api/v1/chat/completions \
  -H 'content-type: application/json' \
  -H "Authorization: Bearer eap-dbgpt-local-key" \
  -d '{"model":"smart-model","messages":[{"role":"user","content":"用一句话说明差旅住宿标准"}],"max_tokens":512}'
```

- `service.model.api` 是配置前缀（不是 `service.web`）；TOML 数值不能写插值，须加引号
- cluster worker **只允许声明 1 个模型**，LLM 与 Embedding 同时声明会报错
  `Only one model config is supported...`，因此只声明 LLM，嵌入统一走网关 `/v1/embeddings`（→ TEI）
- DB-GPT **不直连商业 API**，LLM 指向 `agentgateway` 的 `proxy/openai`
  （`host.docker.internal:host-gateway`），符合方案 4.4 的 Key 治理要求

#### DB-GPT 的 MCP Server（适配器，宿主 8097）

DB-GPT 上游**没有任何 MCP Server 形态**。已实测核实：Docker Hub 共 56 个标签最高 `v0.8.3`；
PyPI `dbgpt`/`dbgpt-serve`/`dbgpt-app`/`dbgpt-client` 最高 0.8.2；GitHub `eosphoros-ai/DB-GPT`
共 56 个 tag 最高 `v0.8.3`，且 main 分支版本号仍为 0.8.3、CLI 无 `mcp` 子模块；
**0.9.x 从未发布**。DB-GPT 的 MCP 方向是**客户端**（`ConnectorManager`，支持 `sse` / `streamable_http`）。

因此 MCP Server 角色由**平台侧薄适配器**承担（`deploy/compose/dbgpt/mcp_adapter.py`），
在 DB-GPT 容器内用官方 MCP Python SDK（镜像已装 `mcp 1.27.2`）把 DB-GPT 的 ChatBI 能力
按 MCP 协议（streamable-http）暴露：

| 工具 | 说明 |
|---|---|
| `chatbi.query` | 自然语言查数：DB-GPT apiserver 生成 SQL → DB-GPT 数据源只读执行 → 表格 + 图表规格 |
| `chatbi.list_metrics` | 指标口径字典（与平台侧共用 `packages/mcp-hub/src/servers/metrics.json`） |
| `chatbi.run_sql` | 执行一条只读 SQL（写操作/DDL 一律拒绝） |

工具名与平台原有 `chatbi.*` 一致，三个工具都通过 FastMCP `meta` 声明
`requiresConfirmedIdentity=true`，并用原生 `Context` 复核网关注入的 `__ctx`；
缺失、空白或非法身份在模型/SQL 调用前拒绝，`Context` 不出现在工具 inputSchema。
网关对未声明能力位的内部工具也失败关闭，因此适配器元数据缺失不会变成放行。

网关的 `MCP_SERVERS` 里把 `chatbi` 指向该地址即可切换：

```bash
# .env
MCP_SERVERS=knowledge=http://127.0.0.1:8091/mcp,chatbi=http://127.0.0.1:8097/mcp,business=http://127.0.0.1:8093/mcp
```

调用链：平台 Agent → 网关（鉴权 / 策略 / 预算 / 护栏 / 审计）→ DB-GPT MCP Server →
DB-GPT apiserver → 网关 → MiniMax → DB-GPT 数据源只读执行。
**模型出口仍经网关**，不直连商业 API（方案 4.4）。

#### DB-GPT 作为 MCP 客户端（反向互联）

`deploy/compose/dbgpt/register_platform_mcp.py` 用**上游原生**的
`ConnectorManager.create_connector()`（`connector_type="custom_mcp"` + `transport="streamable_http"`）
把平台的 knowledge / business MCP Server 注册进 **webserver 进程**，
DB-GPT 的 agent / awesomes 即可直接调用平台工具。

> 连接器状态是**进程内**的（DB-GPT 的 `CredentialStore` 只在内存），且 MCP 会话绑定创建它的事件循环，
> 所以注册必须在 webserver 进程 + uvicorn 事件循环内完成 ——
> 实现上用 `dbgpt.util.fastapi.register_event_handler(app, "startup", handler)`
> （**不能用** `app.on_event("startup")`：DB-GPT 的 app 设了 `lifespan_context`，
> FastAPI 会静默忽略 on_event 处理器）。
> 注册结果落在容器内 `/app/logs/platform_mcp.json`，便于验收读取。
