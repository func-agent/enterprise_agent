# 平台整体排查（第二轮 · 2026-12-17）

> 只读审查，未改代码。第一轮见 `docs/platform-audit-2026-12-16.md`（第二～五节的 21 条已全部修复；
> 第六节 List 出「未覆盖」范围，本轮就是按那份清单 + 第一轮之后新增的配置/部署面重新过一遍）。
> 每条标注 **读码**（代码/配置层面确认）/ **假设**（需要补证据）。
>
> **2026-12-17 更新**：本文第二～三节的 10 条已全部修复，交付记录见 `docs/ui-consistency-fixes.md` 第三十五节，
> 回归用例在 `tests/platform-audit-round2-fixes.test.ts`（12 条）。

## 一、本轮覆盖

| 范围 | 覆盖情况 |
|---|---|
| gateway 业务路由（library / knowledge / chat / mcp / auth） | 逐文件读：作用域下推、上传限额、错误映射、鉴权挂载顺序 |
| gateway 身份与策略 | 策略引擎持久化/加载、用户管理（Keycloak 错误映射/角色白名单）、epoch 缓存 |
| gateway LLM 面 | 预算/限流、凭证视图脱敏、出网重定向、凭证管理接口 |
| gateway 审计与导出 | 归档清理、CSV 导出（公式注入）、trace 重建 |
| mcp-hub | chatbi SQL 沙箱与 Text2SQL 调用链、knowledge 检索与 Infinity 过滤下推、网关回调客户端 |
| platform-core | 迁移引擎事务、对象存储 list/版本删除、主密钥校验、配置默认值、library 双实现 SQL 对照 |
| webui | api 客户端（错误提取、刷新令牌、超时/abort）、401 处理、存储键、nginx 前置配置 |
| 部署 | Helm 模板（策略文件/探针/副本/安全上下文/ingress）、compose nginx、Keycloak realm、envoy 白名单渲染 |
| 上轮改动复核 | 策略写入校验、traces limit、证据本轮绑定、worker 取消检查、nginx/helm 探针、就绪语义 |

---

## 二、发现（按严重度）

### R2-1【高】策略修改默认**不持久化**、也不跨网关副本同步，且接口不提示

- **证据**
  - `packages/platform-core/src/config.ts:366` `policyFile: env('POLICY_FILE', '')`（默认空）
  - `packages/gateway/src/policy/engine.ts:241-248` `persistToFile()` 开头 `if (!file) return;` —— **静默跳过**，不报错也不告警；`loadFromFile()`（`:186`）同理
  - `packages/gateway/src/routes/admin.ts:604-608` `PUT /v1/admin/policies` 只把 `replaceAll()` 之后的内存列表返回，**没有任何「未持久化」或「仅当前副本生效」的提示**
  - `deploy/helm`、`deploy/compose` 全目录 grep `POLICY_FILE` **零命中**；`.env.example:229` 是注释状态
  - `deploy/helm/values.yaml:303` `gatewayLayer.gateway.replicaCount: 2`（网关默认两副本）；Helm 网关只挂 `emptyDir` 的 data/tmp（`gateway-deployment.yaml:236-239`）
- **触发**：平台管理员在控制台收紧一条策略（如新增 deny）。负载均衡把 PUT 打到副本 A ⇒ 只有 A 的**内存**变了；副本 B 继续放行旧规则。Pod 滚动更新/重启后 A 回到内置默认策略（写文件根本没发生，也不会报错）。
- **危害**：安全策略「看着生效、实际只在 1/2 副本且活不过重启」—— 与第一轮修掉的 A-3（deny fail-open）同属「策略静默失效」，但这条是部署口径导致，影响面更大（`PUT` 返回 200 让人以为已生效）。
- **最小修复**：策略落库（store 新增 `app_policies` 表 + 版本号，各副本按版本轮询/订阅，或 Redis pub/sub）；在未配置共享存储时，`replaceAll()` 应**抛错**或返回 `persisted:false` 让 API 告警；生产就绪检查（`gateway/src/production/*`）把「`replicaCount>1` 且无持久化策略存储」判成 blocker。

### R2-2【中高】前端 nginx 未设 `client_max_body_size`（默认 1m），资料空间 >1MB 上传必 413

- **证据**
  - `deploy/compose/nginx/webui.conf` 全文无 `client_max_body_size`；`deploy/helm/templates/configmap.yaml` 的 `webui.conf` 同样没有
  - 资料上传上限：`packages/platform-core/src/config.ts:521` `LIBRARY_MAX_FILE_BYTES` 默认 `16 * 1024 * 1024`；`packages/gateway/src/routes/library.ts:174` `express.raw({ limit: config.library.maxFileBytes })`；Helm `values.yaml` `library.maxFileBytes: 16777216`
  - nginx 默认 `client_max_body_size 1m`
- **触发**：通过控制台（compose 的 webui:5173 或 Helm webui 入口）上传 1MB–16MB 的资料文件（`POST /v1/library/files` / `PUT …/content`），nginx 直接返回 413，请求根本到不了网关。
- **危害**：资料空间「最大 16MB」的承诺在默认部署下不成立；大一点的 PDF/表格一律失败且错误页是 nginx HTML（见 R2-8）。
- **最小修复**：两份 webui.conf 增加 `client_max_body_size 20m;`（略大于 16MB，留 multipart/开销余量）；若走 k8s ingress-nginx，再在 `ingress.yaml` 补 `nginx.ingress.kubernetes.io/proxy-body-size: 20m`。

### R2-3【中】mcp-hub 用服务账号令牌回调网关，**调用方租户被丢弃**：计费记到默认租户、绕开调用方租户模型白名单/预算

- **证据**
  - `packages/mcp-hub/src/gateway-client.ts:20-63` `callGateway(opts)` 声明了 `tenantId/role/deptId`，但请求体只有 `model/messages/max_tokens/temperature`（`:43-49`）—— 三个参数**从未发出**
  - `packages/mcp-hub/src/servers/chatbi.ts:145-154` `chatbi.query` 把 `tenantId: ctx.tenant_id` 传给 `callGateway`，但上面这层把它丢了
  - 调用方令牌来自 `serviceToken()`：开发模式直接签 `tenantId = config.auth.defaultTenantId`（`packages/platform-core/src/auth/service-token.ts:47-52`）；生产是 Keycloak `client_credentials`，`tenantFromClaims()` 在 `singleTenantMode`（默认 `true`，`config.ts:185`）下对无租户属性的令牌回落 `defaultTenantId`（`packages/auth-middleware/src/index.ts:52-55`）
  - 网关 `router.chat()` 用令牌身份做租户模型白名单与预算校验（`packages/gateway/src/llm/router.ts:252-259`）
- **触发**：任意租户的用户调用 `chatbi.query`（自然语言查数）→ mcp-hub 用服务账号令牌请求 `/v1/chat/completions`。
- **危害**：① 这次 Text2SQL 的 token/费用记到**服务账号所属租户**（默认租户），不是真实租户 ⇒ 租户账单失真、真实租户预算不受控；② 校验的是默认租户的模型白名单——真实租户即便禁用了该模型也照样能通过 `chatbi.query` 调到；反之若默认租户白名单/预算收紧，**所有租户的 chatbi 都会 403/熔断**；③ 多租户模式（`AUTH_SINGLE_TENANT_MODE=false`）下服务账号无 `tenant_id` 属性会被判缺失属性→受限，chatbi 直接不可用。
- **最小修复**：网关 `/v1/chat/completions` 支持可信服务号携带**已签名的调用者上下文**（复用 MCP 断言或新增内部头），`router.chat()` 以该身份做租户/预算校验与记账；或 mcp-hub 用用户身份令牌做 token 交换后再调网关（工作流侧已有 `WorkflowTokenExchanger` 可复用）。

### R2-4【中低】`knowledge.search` 的 `topK` 无上下界校验，负数会让「条数上限」失效

- **证据**
  - `packages/gateway/src/routes/knowledge.ts:302` `const topK = Math.min(Number(req.body?.topK ?? 5), 20);`（没有正整数/下限校验；`"abc"` → NaN，`JSON.stringify` 后变 `null` → MCP 参数校验失败 → 「检索失败」）
  - `packages/mcp-hub/src/servers/knowledge.ts:195` `const topK = Math.min(Number(args.topK ?? 5), 20)` 同样只封顶不兜底
  - `:305` `.slice(0, topK)` —— `slice(0, -5)` 返回的是「除末尾 5 条外的全部候选」
  - `packages/mcp-hub/src/retrieval/infinity.ts:494` `return topK ? hits.slice(0, topK) : hits;` 同样受影响；`topn: topK` 负数直接传给 Infinity
- **触发**：已登录用户 `POST /v1/knowledge/search {"query":"制度","topK":-1}`。
- **危害**：返回条数超过 20 上限（本地 BM25 路径可到候选全集）→ 响应体积与下游 Token 成本放大；`topK` 非数字时用户拿到的是「检索失败」而非参数错误。
- **最小修复**：两处统一 `const topK = clampInt(args.topK, 1, 20, 5)`；路由返回 400 而不是透传给工具。

### R2-5【中低】`chatbi.run_sql` 每次调用新建 worker 线程，无并发上限/用户级限流

- **证据**：`packages/mcp-hub/src/sandbox.ts:93` 每次 `runReadOnlySql()` 都 `new Worker(...)`（最多活 5s、内存上限 128MB，`resourceLimits` 在 `:98`）；`packages/mcp-hub/src/servers/chatbi.ts:200-221` `chatbi.run_sql` 直接调用，无并发闸门；mcp-hub 侧无每用户 QPS。
- **触发**：任意已认证用户用并发脚本反复调用 `chatbi.run_sql`（SQL 可以是慢查询）。
- **危害**：线程数与内存（每 worker 128MB）随并发线性增长，单个用户即可把 mcp-hub 拖垮，进而影响同进程的 knowledge/business MCP 服务。
- **最小修复**：加全局信号量（如最多 4 个并发 worker）+ 每用户每秒限流；超限直接返回「沙箱繁忙」而不是排队堆积。

### R2-6【中低】`agent-core` 的会话运行互斥是**进程内内存**，`replicaCount>1` 时失效

- **证据**：`packages/agent-core/src/session-lifecycle.ts:5-30` `running: Map` / `deleting: Set` 只在单进程内生效；`/api/chat` 用 `lifecycle.acquireRun(sessionId)` 维护「运行中的会话」并在 `DELETE /api/sessions/:id` 时检查（`agent-core/src/main.ts:170-183`、`session-routes.ts:49`）；Helm `values.yaml:356` `agentCore.replicaCount: 1`（当前默认单副本，但值可调）
- **触发**：把 agent-core 扩到 2 副本后，会话在副本 A 上跑到一半，删除请求落到副本 B ⇒ B 看不到 A 的运行标记，直接把会话删掉（用户在跑的 ReAct 继续往已删会话写消息）；反过来 B 正在删、A 又接受新运行也会撞上。（注：同会话**并发运行**本就是允许的，本模块保证的是「运行 ↔ 删除」互斥。）
- **危害**：当前默认 1 副本不会触发；一旦横向扩容立刻变成「运行被删/双写」的竞态。属于「扩容即踩」的隐性约束，没有写进准入检查或文档。
- **最小修复**：互斥放 Redis（`redis-concurrency` 已有连接/Lua 脚手架可复用）或 DB 唯一行；或生产准入/Helm values 明确钉死 1 副本并在 `docs/operations.md` 写清。

### R2-7【低中】`/v1/mcp/tools` 把所有异常都报成 401 并回显 `err.message`；`/v1/mcp/call` 500 同样回显内部消息

- **证据**
  - `packages/gateway/src/routes/mcp.ts:59-61` `catch (err: any) { res.status(401).json({ error: err?.message }); }` —— 工具目录查询失败（存储/MCP 客户端内部错误）也被标成 401，客户端会误以为登录失效；`err.message` 原样外泄（可能含内部主机名/地址）
  - `packages/gateway/src/routes/mcp.ts:108-111` `res.status(500).json({ error: err?.message ?? '工具调用异常' })`
  - 对比 `routes/library.ts`、`admin.ts` 对内部错误都做了固定文案 + 日志
- **最小修复**：区分认证错（401，固定文案）与内部错（500 固定文案），原始消息只写 `log.error`。

### R2-8【低】前端 `extractError` 把非 JSON 响应体整段当错误提示（nginx 502/413 HTML 原样进界面）

- **证据**：`apps/webui/src/api.ts:211-214` `if (typeof payload === 'string' && payload.trim()) return { message: payload.trim() };`；`request()` 解析 JSON 失败时把 `text` 保留为字符串（`:275-281`）
- **触发**：命中 R2-2 的 413、网关重启期的 502/504，HTML 错误页会整段显示在 toast/错误条里（`<html>…` 源码），用户看不懂且页面高度被撑爆。
- **最小修复**：非 JSON 字符串按内容类型截断（`text/html` 只显示 `请求失败（HTTP 502）`，最多 200 字符并去标签），或只对 `text/plain` 展示。

### R2-9【低】`scripts/purge-evidence.ts --dry-run` 不带 `--retention-days` 时恒报「删除 0 条」

- **证据**：`scripts/purge-evidence.ts:74-77`
  ```ts
  const cutoff = args.retentionDays ? new Date(Date.now() - args.retentionDays * 86400000).toISOString() : undefined;
  const expired = cutoff ? all.filter((r) => r.createdAt < cutoff).length : 0;
  ```
  而真正执行走的是 `store.purgeExpiredEvidence(Date.now(), args.retentionDays)`，后者在 `retentionDays` 为空时用配置里的 `EVIDENCE_RETENTION_DAYS`（默认 30 天）。
- **危害**：运维先 `--dry-run` 预演，看到「删除 0 条」以为没积压，直接跳过清理；实际默认保留期下有过期记录。属于「预演结论与真实行为相反」。
- **最小修复**：dry-run 也使用 `config.evidence.retentionDays`（或调用 store 暴露的同一过期谓词/计数方法），并在输出里注明所用天数。

### R2-10【低】mcp-hub 回调网关失败时把网关响应体前 300 字符拼进工具错误，回给模型/用户

- **证据**：`packages/mcp-hub/src/gateway-client.ts:52-55` `throw new Error(\`网关调用失败 HTTP ${res.status}: ${text.slice(0, 300)}\`)`；`packages/mcp-hub/src/servers/chatbi.ts:146-148` 把该消息包成 `errorResult(\`Text2SQL 调用失败：…\`)` 返回
- **危害**：与第一轮 B-8 同类（「网关内部拓扑/凭据状态」外泄）——上轮只脱敏了 agent-core→网关这条路径，mcp-hub→网关这条还在。
- **最小修复**：同 `publicErrorText` 思路：对外固定文案，`responseBody` 只进日志。

---

## 三、已检查、本轮判定无问题的关键点

- `library.ts` 路由：作用域 `scopeFor()` 覆盖个人/团队/管理员与密级；`targetSpace` 校验部门 ID；上传（`express.raw` 16MB）与配额检查在事务内；`library.ts` / `library-pg.ts` SQL 口径一致（`ESCAPE '\\'`、`FOR UPDATE` vs 立即事务、LIKE 转义均有对应）。
- 审批：`decideApproval` 用 `UPDATE … WHERE status='pending'` 条件更新防重复决定；审批可见性下推 SQL 未回退。
- `credentials.list()/view()` 只返回 `masked`/`fingerprint`，不回明文；CSV 导出做了 `= + - @` 公式注入转义（`admin.ts:76-81`）；审计 `.catch` 清理已补日志。
- 用户管理：角色走白名单（`ROLES.has`）、tenantId/deptId 走 `ID_PATTERN`；Keycloak 用户操作错误统一映射 `KeycloakUserError`。
- 迁移引擎：SQLite 整批 `BEGIN IMMEDIATE`；PG 可进事务的脚本在 `BEGIN/COMMIT` 内，`DO $$` 拆句有处理（`pg-driver.ts:271-365`）。
- 对象存储：MinIO 的 `list` 用 `listObjectsV2` 流式全量；`delete` 显式清版本（归档保留期真到期）。
- 出网：工作流 HTTP 节点 `redirect: 'manual'`（`builtin-nodes.ts:124`）；Infinity 过滤表达式对单引号做转义（`infinity.ts:392`）；网关 provider 直连/无代理已禁跟随重定向。
- 主密钥：`validateMasterKey` 只校验不改写（0600/长度/不可见字符）；凭证加密用随机 IV + v2 kid。
- frontend：refresh_token 有实际使用（`App.tsx:204-226` `refreshOidcToken`）；401 按 `ApiError.status` 判定已覆盖 5 页；多标签 storage 监听已补。
- 配置默认值：`devMode` 默认已 false；`POLICY_DEFAULT_DECISION` 未知值落 enforce（fail-closed）；网关/agent-core 默认只绑 `127.0.0.1`。

---

## 四、遗留观察（不算缺陷，但要留档）

- **Temporal 真实验收在持续负载 3~8 下连续 4 次超时**（26/27、22/23、14/15、22/23；唯一红项均为「等待步骤/完成超时」，事件历史可见 `WorkflowTaskTimedOut`，子运行本身 `succeeded`），把 worker 线程池调到 8 仍复现。已排除为断言失败，但这意味着「Temporal 验收脚本的 90s 等待窗口在负载下过短」，低负载时需再复测一次 38/38。
- 第一轮记录里「刻意不做」的两项仍保持现状：`listKnowledgeDocs` 列表/BM25 候选全量拉取；mcp-hub 只有 `/healthz` 没有 `/readyz`。
- 第一轮审计文档第六节列出的「完全未通读」部分（运维脚本中的 `rotate-master-key` 深度路径、Keycloak/Envoy 高级配置、备份恢复流程）本轮仍只做了抽样，不等同于逐行审完。
