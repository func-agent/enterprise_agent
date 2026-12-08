# 安全与合规设计落地

> 对应方案第 8 章「安全与合规设计」与第 12 章「风险与应对」。

## 8.1 数据分级与路由

| 数据级别 | 处理路径 | 实现位置 |
|---|---|---|
| 涉密 / 敏感 | 强制本地：BGE 嵌入 + 不出网（Cedar 策略强制路由） | `gateway/src/guardrails/index.ts`（`classifyText` + `blockConfidentialEgress`） |
| 内部普通 | 网关内置正则脱敏后出网 | `guardrails/index.ts`（`maskPii`） |
| 公开 | 正常出网 | — |

**强制点**：涉密判定同时看「调用方声明的密级」与「文本中的机密标记」（绝密/机密/涉密/CONFIDENTIAL 等）。
命中任一即**直接阻断请求，不做脱敏后放行**——这是与「先脱敏再出网」的本质区别。

对应策略层还有一条独立防线：`deny-confidential-egress` 策略在 CEL 层面对 `principal.sensitivity == 'confidential'` 的
模型调用一律拒绝。护栏与策略双重保险，即使护栏被绕过，策略仍会拦截。

## 8.2 PII 脱敏（双保险）

**保险一 · 网关侧**（`guardrails/index.ts` 内置正则）：

| 规则 | 说明 | 占位符 |
|---|---|---|
| 身份证号 | 18 位（含校验位） | `{{id_card}}` |
| 手机号 | 中国大陆 11 位 | `{{phone}}` |
| 银行卡号 | 16–19 位 | `{{bank_card}}` |
| 内部工号 | `EMP` + 6–10 位数字 | `{{employee_id}}` |
| 密钥格式 | `sk-` 前缀 | `{{secret_key}}` |
| 邮箱 | 通用邮箱正则 | `{{email}}` |

规则库由平台组以配置文件形式维护（`GUARDRAILS_CUSTOM_RULES_FILE`），持续迭代，无需改代码。

**保险二 · 数据源侧**：DB-GPT 开启内置脱敏；本项目 ChatBI 的工具返回值同样过网关脱敏（`maskOutput`）。

**运营要求**（方案 8.2）：
- 上线前用真实样本回归测试脱敏规则覆盖度 → `tests/guardrails.test.ts` 提供可扩展的回归测试骨架
- 复杂场景靠数据分级路由兜底：敏感部门数据直接禁止出网

## 8.3 出网安全

1. **出网代理是唯一出口**：Envoy 编排见 `deploy/compose/envoy/envoy.yaml`，TLS inspector 监听器 + SNI 白名单，
   白名单外 SNI 直接 403；配置 `access_log` 输出到 stdout 供审计。
2. **网关自身也做白名单校验**：`assertEgressAllowed()` 在每次 Provider 请求发出前校验目标域名是否在
   `EGRESS_ALLOWED_HOSTS` 内，不在则抛 `ProviderError(403)`。这是纵深防御——即使有人绕过代理改配置，
   网关也不会把请求发往未授权域名。
3. **网关脱敏 + 注入防护**：见 8.2 与下节。

### Prompt 注入检测规则

| 规则 | 严重级 |
|---|---|
| 忽略既有指令（中文变体） | high |
| Ignore previous instructions（英文变体） | high |
| 泄露系统提示（reveal/show your system prompt） | high |
| 角色劫持（你现在是 DAN / act as jailbreak） | high |
| 绕过安全（绕过护栏 / disable safety） | high |
| 系统提示词标记（`<system>` / `[SYSTEM]`） | medium |
| 疑似编码载荷（超长 Base64） | medium |

命中 high 级直接阻断请求并记审计；medium 级记录但不阻断。

## 8.4 审计要求

| 审计项 | 存储要求 | 实现 |
|---|---|---|
| 全链路 Trace | Langfuse + ClickHouse，含 tenant/user/session/trace_id | `gateway/src/observability/tracing.ts`；本地降级落 `traces` 表 |
| 请求与响应留痕 | 脱敏后存 MinIO（版本化），保留 90 天以上 | `gateway/src/audit/service.ts` → `ObjectStore`；归档路径 `audit/{tenant}/{date}/{id}.json` |
| 工具调用与数据范围 | 每次 MCP 调用记录 user + tool + data_scope | `audit/service.ts` 的 `detail.dataScope` 字段 |
| 管理操作 | 租户开通 / 配额变更 / Key 轮换全记录 | `routes/admin.ts` 的 `auditAdmin()` 包装所有写操作 |

**可还原性**：`GET /v1/admin/audit/:traceId` 返回该 trace 下全部审计事件与 Trace 记录，可完整还原任一次调用。

## 8.5 凭证安全

| 要求 | 实现 |
|---|---|
| 商业 API Key 仅在网关侧托管，可由 K8s Secret / 环境变量或控制台加密落库 | 凭证解析集中在 `CredentialResolver`，只有 `ProviderAdapter` 引用；Agent / MCP Server 拿不到 |
| 数据库凭证由 MCP Server 内部持有最小权限只读账号，不下发模型 | ChatBI 沙箱以 `readonly: true` + `query_only = ON` 打开数据库 |
| 网关日志 Authorization Header 强制脱敏 | `platform-core/src/logger.ts` 对 `authorization / apiKey / token / secret / cookie` 等键统一替换为 `***REDACTED***` |
| 季度人工轮换 | 凭证文件形态（`LLM_CREDENTIAL_FILE`）支持运行时动态读取，令牌轮换无需改配置重启 |
| 轮换操作记录到受控文档 | 由运维流程保证；代码侧提供 `.env.example` 占位符模板 |

### 控制台托管的厂商凭证（新增）

控制台「模型」页可以直接粘贴商业大模型 Key，**不再依赖改配置文件 + 重启网关**：

| 维度 | 做法 |
|---|---|
| 落库 | AES-256-GCM 加密（`platform-core/src/crypto.ts`），密文格式 `v1:<iv>:<tag>:<ct>`；库里没有明文 |
| 主密钥 | `EAP_CREDENTIAL_MASTER_KEY` 只在网关进程环境变量里，不入库、不进版本库；**没配就禁写**（fail closed） |
| 谁能写 | 只有 `admin` / `platform-admin` 能写删；普通登录用户只能读视图 |
| 视图返回 | 只回掩码（`***xxxx`）+ 来源 + 更新时间，**明文永不回传浏览器** |
| 生效 | 写入时网关当场刷新进程内快照，**不重启即生效**；多副本靠 30s TTL 兜底刷新 |
| 审计 | `provider.credential.set` / `.delete` 事件只记掩码，**明文不进审计流水** |
| 来源优先级 | 控制台(DB) > 环境变量 > OAuth 凭证文件；删控制台凭证自动回落下一级 |
| 组件边界 | 不变 —— 厂商 key 仍然只有网关进程可见，RAGFlow / DB-GPT 只拿网关服务间令牌 |

自定义 Provider 的连接配置不含密钥，保存在 `provider_definitions` 表。每个账号使用独立的 `provider#account` 凭证记录；缩减账号池或删除厂商前，网关会检查虚拟模型引用，被移除账号的控制台密钥同步清理。公网 BASE_URL 必须使用 HTTPS，HTTP 仅限环回、私有地址或单标签内网服务名，禁止 URL 内嵌凭证、查询参数、链路本地及组播地址。自定义 Provider 只允许访问配置中的确切主机；公网域名仍须同步进入部署侧 Envoy 白名单，页面配置不构成网络层绕过。

严格性细节：base64 解码做了**回环校验**（解码后再编码必须与原文逐字节相同）——
Node 的 base64 解码器会静默吞掉尾部多余字符，不加这层校验，「密文被篡改」会漏检。

**额外加固**：OAuth 凭证文件只对 `LLM_CREDENTIAL_PROVIDERS` 白名单内的 Provider 生效
（默认仅 `minimax`）。这是必要的——否则同一个 OAuth 令牌可能被发往 `api.openai.com` 等第三方域名，
造成令牌泄漏。该约束在 `CredentialResolver.resolve()` 中强制。

### 控制台托管的 Keycloak 用户管理

「用户与权限」页面只允许 `platform-admin` 使用，管理接口独立于普通模型管理权限。浏览器只访问网关 `/v1/admin/users/*`；网关使用独立的 `eap-gateway` 服务账号及 `view-users / manage-users` 最小权限访问 enterprise realm，不下发 `kc-admin`，也不给 Agent 的 `eap-agent` 服务账号增加用户管理权限。部署时通过 `python3 scripts/keycloak-admin.py ensure-user-admin enterprise` 幂等配置角色。

Keycloak 是人员身份的唯一事实来源，平台数据库不保存人员密码。新建和重置密码使用加密安全随机数，只在当前响应中返回一次；密码不得进入日志、审计、Trace 或平台数据库。修改用户采用完整用户表示合并写入并回读平台属性，避免全量 PUT 清空档案和属性被静默丢弃。用户列表按 200 人一页累计读取，全部页面加载后再排除服务账号，不会因人数超过 1000 而漏人。邮箱在审计中继续按 PII 口径掩码，额外记录 `emailChanged` 布尔标记，用于判断是否发生邮箱变更，不保存可回溯的明文邮箱历史。

当前账号不能删除、停用或修改自身角色与租户；最后一个启用中的平台管理员不能被降级、停用或删除。编辑、停用和重置密码会尝试注销目标用户的现有会话；**已签发 access token 的失效由服务端撤权判定（epoch）兜住**（Batch 2 / C5，见 7.1 撤权 epoch）。

### 撤权 epoch（服务端撤权）

**要解决的问题**：只验签不看「用户当前状态」的话，被停用 / 改密 / 降权的用户，手里的令牌在有效期内照样能用。

**权威源**：**平台库**的 `auth_epochs` 表（`tenant_id` + `user_id` → `epoch` / `revoked_at` / `fingerprint`）。

| 候选 | 为什么不用 |
| --- | --- |
| Redis | 缓存层属「可降级」级（见 `AGENTS.md` §1.3）—— 可降级的依赖不能当权威源 |
| Keycloak 用户自定义属性 | 人工可随手改，**不保证原子单调递增**；且令牌要带上它就得让 Keycloak 知道平台的值 |
| 平台库 | 支持原子递增；是「必须成功」级依赖；不依赖外部系统 |

**判定**：令牌的标准 `iat`（签发时间）与权威源的 `revoked_at`（最后一次撤权时间）比对 —— 「签发时间不晚于撤权时间」即判为已撤权。**不需要令牌带自定义 claim**，因此**不需要改 Keycloak realm**（零 issuer 耦合）。

判定取保守侧：没有 `iat` → **拒绝**（fail-closed）；同一秒签发的令牌也判为已撤权；权威源里没有该用户 → 放行（从未撤过权）。

**校验位置**：`AuthService.verify()` —— **唯一的服务端验签入口**（网关、Agent Core、SSE 新连接都经过它）。开发令牌与 Keycloak 令牌两条路径都走同一出口 `finish()`，任何一条绕过它就等于留了旁路。

**两条撤权路径**：

| 路径 | 机制 | 传播窗口 |
| --- | --- | --- |
| 平台管理面改权限（禁用 / 改角色 / 改密） | 写 Keycloak **成功后**立刻 `epoch+1`，并让本副本缓存失效 | **本副本立即生效**；其它副本最长 `AUTH_EPOCH_CACHE_TTL` 秒（默认 30s） |
| **直接在 Keycloak 后台改用户** | 撤权对账任务定期比对「基线指纹」与 Keycloak 当前状态，不一致就撤权 | 最长 `AUTH_EPOCH_RECONCILE_INTERVAL` 秒（默认 60s） |

**故障语义**：读不到权威源 → **fail-closed**（拒绝），不得当成「没撤过权」放行；对账时 Keycloak 不可达 → **不撤权**（凭「查不到」就撤权会把所有人踢下线），记 ERROR，下一轮重试。

**已知边界**：

- **已建立的 SSE 流不会被中途掐断** —— epoch 只拒「新建立的连接」，流要等客户端断开。这是刻意的（见路线图 C5 遗留项）。
- **秒级精度**：撤权与签发落在同一秒时，那一秒签的令牌也会被拒（保守侧，会让用户多登录一次）。
- **时钟偏差**：撤权时间用平台机房的时钟，令牌 `iat` 用 Keycloak 的时钟；两者相差几秒只会让边界平移几秒，不会造成放行。
- **对账按 Keycloak 为准**：平台与 Keycloak 不一致时以 Keycloak 为准（它才是真正在发令牌的地方）。
- **没有基线就无从判断**：第一轮对账只给用户**建基线指纹**（不撤权），从第二轮起才能发现外部改动。删除操作有二次确认，历史会话和审计保留原 `sub`，不得以删除重建代替权限调整。

### 知识检索证据链（答案可追溯）

**要解决的问题**：知识类回答原来只是一段文本 —— 模型看到「[1] 《员工年假管理制度》…」，然后凭这段文本作答。这段文本和「真实的那份文档」之间**没有可核验的绑定**：模型可以引用一个并不存在的来源，跨用户 / 跨轮把上一段对话的来源搬过来没人拦得住，文档改了旧引用照样能用。

**做法：判 ID，不判语义**。

| 环节 | 做法 |
| --- | --- |
| 签发 | 检索成功时**服务端**签发证据记录（一条命中一条），把 tenant / user / session / run / tool call、文档 ID、内容 hash、知识版本、ACL 范围全部钉死 |
| 引用 | 模型只能引用 `evidence:<ID>`，**拿不到签发权** |
| 核验 | 输出层按 ID 回服务端查记录，并**按当前状态重新校验**（文档还在吗、版本还是那一版吗、还看得见吗） |
| 下钻 | 只有核验通过的引用才附真实片段；**无效引用一个字都不附** |

**为什么不判语义**：「答案里必须出现原文片段」这种字面判定会把**正确改写**判成没依据。判 ID 则改写不受影响，伪造一定被抓住。

**拒绝原因**（每一种都能说清「凭什么」）：伪造 `not_found` · 跨租户 · 跨用户 · 跨会话 · 跨运行 · 文档已删除 · 文档不可见（降密 / 换部门）· 旧知识版本 · 空结果 · 工具报错。

判定顺序固定：先查「记录在不在、对不对得上人」，再查「文档还在不在、版本对不对得上」—— 顺序不影响结论，但影响**报错原因的精确度**。

**首版只提示、不硬阻断**：引用无效时不附加任何内容（它不能成为「有效引用」），但**不拦截答案本身**。拦答案要等评测出误报率再决定。

**可见性口径只有一份**：检索侧的过滤规则与引用侧的重新校验，用的是 `packages/platform-core/src/knowledge.ts` 里**同一份**实现（原本规则只在 mcp-hub，两份必然漂移）。

**默认关闭**（`EVIDENCE_ENABLED=false`）—— 评测集（`tests/evidence-eval.test.ts`，17 条样本 / 9 类别）跑出误报率之前不开。这是**待评测期间的保守选择，不是永久产品决策**。

**已知边界**：

- **可追溯 ≠ 逐句蕴含 ≠ 业务正确** —— 答案可能仍然答错，只是引用是真的。
- **只覆盖 `knowledge.search` 一条链**；写工具、无工具支撑的 `public_web` 类内容都不覆盖。
- **证据记录没有清理机制** —— 只增不减，需要按保留期人工清理或后续补任务。
- **没有真实模型端到端实测** —— 本轮是构造样本 + 打桩 MCP Server。
- **核验块以纯文本追加在答案末尾**，控制台没有专门的来源展示组件。

## 7.2 租户/部门/用户三级隔离

| 层级 | 隔离项 | 实现 |
|---|---|---|
| 租户 | 模型白名单 / 工具白名单 / 知识库 / 预算配额 | `Tenant` 表 + `McpRegistry.catalog()` + `router.chat()` + `BudgetService` |
| 部门 | 文档可见范围 / 数据行级权限 | 文档按 `dept_id` 召回前过滤；业务工具按 `role` / `dept_id` 行级过滤 |
| 用户 | 会话 / 个人配置 / 操作记录 | 会话按 `tenant_id + user_id` 隔离；审计含 `user_id` |

## 越权防护（方案风险 4：权限过滤失效）

四道防线，任何一道单独失效都不会造成越权：

1. **目录层**：`knowledge.search` 在打分前按 tenant/dept/sensitivity 裁剪候选集
2. **网关层**：CEL 策略 `deny-confidential-egress` + 租户工具白名单
3. **MCP 层**：网关注入 `__ctx`，MCP Server 据此做行级过滤；无权限的工具直接返回错误
4. **数据层**：只读连接 + `query_only`，物理上无法写库

`knowledge.search` 的 `deptScope` 只能落在调用者自己的部门范围内（管理员可显式跨部门）；
普通用户提交其他部门会在召回前直接拒绝，不能把该参数当作扩权凭据。
工作流知识节点的资源白名单也按最新用户部门收窄。
多部门用户的部门范围是主部门与 `dept_ids` 的**并集**，工作流白名单、网关 `__ctx` 与 MCP 检索层三处同源。

**写操作同样受部门与密级约束**（不能只保护读路径）：

| 工具 | 非管理员的约束 |
|---|---|
| `knowledge.upsert_document` | 只能写入自己所属部门；文档密级不得高于自身密级；不得改写密级高于自身的既有文档 |
| `knowledge.delete_document` | 只能删除自己所属部门的文档；不得删除密级高于自身的文档 |
| `knowledge.list_documents` | 与 `search` 同口径：按部门**和密级**过滤，不泄露高密级文档的标题与存在性 |

上线前应执行渗透测试，重点覆盖「跨部门文档召回」「跨部门文档写入 / 删除」「跨租户工具调用」「越权审批」四类用例。

---

## 已知局限

| 局限 | 影响 | 后续动作 |
|---|---|---|
| Infinity / TEI 不可用时自动降级为纯 BM25 | 降级期间语义类问题召回率低于混合检索 | 监控实际检索引擎并恢复依赖；权限过滤语义保持一致 |
| 脱敏为正则规则，覆盖度有限（方案风险 2 已列明） | 新型 PII 格式可能漏网 | 上线前用真实样本回归测试；敏感部门直接禁出网兜底 |
| 开发态登录接口默认开启 | 生产环境存在绕过 Keycloak 的风险 | 生产务必 `AUTH_DEV_MODE=false`，并接入 Keycloak realm |
| 无 GPU | 大规模嵌入与文档解析较慢 | 方案 9.1：文档量极大时再评估加 1 张 GPU |
