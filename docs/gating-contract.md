# 门控契约

**这份文档回答一个问题：哪些门控，在哪些执行路径上必须存在。**

矩阵是人工维护的授权契约，`tests/gating-contract.test.ts` 负责检查路径集合、行列数量、状态词和测试引用。
它只能防止文档结构退化，不能代替行为测试，也不能判断某段实现是否真正安全。

## 0. 范围

**做**：五条执行路径 × 八类门控；当前边界；契约到测试的映射；新增门控的验收规则。

**不做**：不追求覆盖全部路径；不规定门控执行顺序；不重复实现细节；不把测试文件数量当成安全证明。

## 1. 定义

### 1.1 五条执行路径

| 路径 | 含义 | 主要入口 |
|---|---|---|
| 工作流节点执行 | LLM、工具、审批等节点被执行 | `packages/agent-core/src/workflow/nodes.ts` |
| 工具调用读 | Agent 或工作流调用只读工具 | `packages/gateway/src/mcp/registry.ts` |
| 工具调用写 | Agent、工作流或控制台调用有副作用的工具 | 同上 |
| 知识检索 | 本地 BM25 或 Infinity 召回文档 | `packages/mcp-hub/src/servers/knowledge.ts` |
| 出站调用 | 商业模型、外部 MCP、检索后端、OTLP 等外部请求 | `packages/gateway/src/llm/egress.ts` |

### 1.2 八类门控

| 类别 | 回答的问题 |
|---|---|
| 路由意图 | 这次该走哪个模型或目标，由谁决定 |
| 工具权限 | 能不能调用这个工具或模型 |
| HITL | 是否必须人工确认，审批是否仍然有效 |
| 数据密级 | 数据能否出这一层，能否被当前身份读取 |
| 部门可见性 | 能看到或修改哪些部门的数据 |
| 出站策略 | 能否出网、出给谁、是否经过预期出口 |
| 证据真实性 | 返回结果能否作为真实来源引用 |
| 中断恢复 | 中断后能否恢复，副作用能否重放 |

### 1.3 状态词

| 状态 | 含义 |
|---|---|
| `必须` | 必须存在，且已有直接测试 |
| `当前缺口` | 必须存在，但实现或直接测试仍不完整；必须写清缺什么 |
| `不适用` | 此路径本来不需要该门控，并写明理由 |
| `弱` | 有实现和测试，但只能覆盖部分真实性或安全目标 |
| `会话可选` | 是否可检查取决于会话、运行或审批上下文 |

`不适用` 与 `当前缺口` 都是一等公民，不能用它们隐藏尚未处理的风险。

## 2. 门控矩阵

| 执行路径 | 路由意图 | 工具权限 | HITL | 数据密级 | 部门可见性 | 出站策略 | 证据真实性 | 中断恢复 |
|---|---|---|---|---|---|---|---|---|
| 工作流节点执行 | 必须 · 网关租户模型白名单 · `tests/tenant-model-allowlist.test.ts` | 必须 · Agent 节点 `allowedTools` 与网关工具白名单 · `tests/workflow-nodes.test.ts`、`tests/data-protection.test.ts` | 必须 · 审批绑定运行、身份、参数和撤权 epoch · `tests/data-protection.test.ts`、`tests/approval-epoch.test.ts` | 必须 · 身份与文本涉密判定共同限制目标 · `tests/confidential-egress-gate.test.ts` | 必须 · 运行资源范围与工具部门范围重算 · `tests/workflow-hardening.test.ts`、`tests/business-dept-scope.test.ts` | 必须 · 出网代理、目标白名单及内部 MCP 签名断言 · `tests/egress-proxy.test.ts`、`tests/mcp-internal-identity.test.ts` | 必须 · Agent 与工作流 LLM 节点按 `evidence:<ID>` 复核，默认开（2026-12-10 用户拍板），复核结果要送达客户端 · `tests/evidence.test.ts`、`tests/workflow-evidence.test.ts`、`tests/agent-stream-verification-block.test.ts` | 必须 · 不完整步骤禁止副作用，不确定副作用禁止自动重放 · `tests/workflow-recovery.test.ts`、`tests/workflow-hardening.test.ts` |
| 工具调用读 | 不适用 · 调用方显式指定只读工具，不做意图路由 | 必须 · 租户工具白名单与策略 · `tests/data-protection.test.ts` | 不适用 · 只读工具不要求人工确认 | 必须 · 受限身份只能读全员可见的非涉密资源 · `tests/identity-admission.test.ts`、`tests/evidence.test.ts` | 必须 · 知识与 business 按部门并集过滤，未归属记录失败关闭 · `tests/business-dept-scope.test.ts`、`tests/knowledge.test.ts` | 必须 · 外部 MCP 限制目标与同源重定向，内部 MCP 验证签名；受限身份对外部只读工具也由 Registry 硬拒绝 · `tests/mcp-redirect-policy.test.ts`、`tests/mcp-internal-identity.test.ts`、`tests/identity-admission.test.ts` | 必须 · 知识检索可签发证据，其它只读工具不自动签发 · `tests/evidence-gateway.test.ts` | 不适用 · 同步只读调用没有运行恢复语义 |
| 工具调用写 | 不适用 · 写工具由调用方显式指定，不做意图路由 | 必须 · 工具白名单与写工具审批绑定 · `tests/data-protection.test.ts` | 必须 · 审批消费不可重放，撤权后旧审批拒绝执行 · `tests/data-protection.test.ts`、`tests/approval-epoch.test.ts` | 必须 · 受限身份禁止写入，非管理员不能抬高密级 · `tests/identity-admission.test.ts`、`tests/approval-write-scope.test.ts` | 必须 · 非管理员只能写本部门，审批不扩大申请范围 · `tests/business-dept-scope.test.ts`、`tests/approval-write-scope.test.ts` | 必须 · 外部 MCP 目标、断言与重定向受限 · `tests/mcp-external-identity.test.ts`、`tests/mcp-redirect-policy.test.ts` | 弱 · 写结果只有审批、trace 和审计，不自动签发事实证据 · `tests/data-protection.test.ts` | 会话可选 · 审批消费防重放；下游幂等键尚未实现 · `tests/data-protection.test.ts`、`tests/workflow-recovery.test.ts` |
| 知识检索 | 不适用 · 检索后端由部署配置决定，不按意图分流 | 必须 · 租户工具白名单 · `tests/knowledge.test.ts` | 不适用 · 检索是只读操作 | 必须 · 召回前按密级过滤，受限身份仅全员非涉密 · `tests/knowledge.test.ts`、`tests/identity-admission.test.ts` | 必须 · 本地与 Infinity 都按部门范围过滤，返回后复核受限边界 · `tests/knowledge.test.ts`、`tests/identity-admission.test.ts` | 必须 · 检索后端请求发出前过统一目标守卫 · `tests/egress-target-guard.test.ts` | 必须 · 服务端签发、按 ID 复核、片段下钻；默认开（2026-12-10 用户拍板） · `tests/evidence.test.ts`、`tests/evidence-eval.test.ts` | 不适用 · 检索无中断恢复语义 |
| 出站调用 | 不适用 · 目标由模型路由或部署配置决定，不在出口层重新判意图 | 必须 · 租户模型白名单在 Provider 调用前执行 · `tests/tenant-model-allowlist.test.ts` | 不适用 · 出站响应本身不是人工审批节点 | 必须 · 策略、护栏与不可关闭的路由兜底共同防止涉密外发 · `tests/confidential-egress-gate.test.ts`、`tests/guardrails.test.ts` | 不适用 · 出网目标不按部门分流；受限身份由身份准入门控处理 · `tests/identity-admission.test.ts` | 必须 · 外部目标走代理，内网 OTLP 直连；Provider 按实际注册地址而非名称分类 · `tests/egress-proxy.test.ts`、`tests/egress-target-guard.test.ts`、`tests/identity-admission.test.ts` | 不适用 · 出站响应不是自动可引用事实，首版不覆盖无工具支撑的 `public_web` | 不适用 · 单次出站请求没有运行恢复语义 |

## 2.1 技能（Skills）接口的门控（2026-12-17 新增）

| 路径 | 门控 | 审计 |
| --- | --- | --- |
| `GET /v1/skills`（**读**） | 登录即可。**平台管理员**：全部技能（含草稿），可按状态过滤；**普通用户**：只看得到**已发布**且**可见**（平台级 + 本租户）的技能 | — |
| `GET /v1/skills/:id`（**读**） | 登录即可。**平台管理员**：任意版本（含草稿）+ 版本历史；**普通用户**：仅**已发布**且**可见**的技能（草稿一律 404，不泄露存在性） | — |
| `POST /v1/skills` | 同上 | `skill.created` |
| `PUT /v1/skills/:id` | 同上 | `skill.updated` |
| `POST /v1/skills/:id/publish` | 同上 | `skill.published` |
| `POST /v1/skills/:id/archive` | 同上 | `skill.archived` |
| `DELETE /v1/skills/:id` | 同上 | `skill.deleted` |
| `GET /v1/skills/catalog`（运行面目录） | 登录即可；只看**已发布**且**可见**（平台级 + 本租户） | — |
| `GET /v1/skills/:id/content`（运行面正文） | 登录即可；**只给已发布且可见的**；受限身份不得取未确认密级的技能 | `skill.read` |

写操作（创建 / 编辑 / 发布 / 下线 / 删除）**仅平台管理员**；读取（列表 / 目录 / 正文）人人可得，
但普通用户**看不到草稿、也拿不到未发布技能的正文**。

补充约定：

- **只做显示 → 可自动取**：运行期把目录段（`<skills-system>`）注入对话系统提示。
  `AGENT_SKILL_AUTO_INVOKE` **默认开** ⇒ 注册 `skill.read` 工具，模型可自行取做法卡正文；
  **关掉**即回到「只做显示」（模型看得到技能清单、取不到正文）。
- **用户显式 @ 的做法卡**：用户在聊天输入框里用「@技能」选择器挑中的技能，
  其**正文**直接进本轮系统提示（`<skills-active>` 段）——
  这条**不受** `AGENT_SKILL_AUTO_INVOKE` 开关影响（是用户点名，不是模型自选）。
  一次最多 5 张。
- 技能正文是**作者提供的不可信输入**：注入时按「资料」而非「指令」处理。
- 技能声明的工具白名单**只收窄不扩权**，其中的写操作仍走既有 HITL 审批链。

## 3. 复核与收口记录

早期 11 条缺口已分别由第一至二十批处理。后续复核记录如下；每条只保留当前处理与直接判据：

| # | 复核发现 | 当前处理 | 直接判据 |
|---|---|---|---|
| 12 | MCP 签名断言丢失 `missing_attributes`，验签后受限身份变成正常身份 | 签发、验签、还原、客户端与网关全链传递；缺该 claim 的断言拒绝 | `tests/mcp-external-identity.test.ts`、`tests/mcp-internal-identity.test.ts` |
| 13 | 业务读工具和管理员写路径未执行受限身份边界 | 业务读取失败关闭；管理员审批与知识删除也先检查受限状态；知识与控制台统一可见性 | `tests/business-dept-scope.test.ts`、`tests/identity-admission.test.ts`、`tests/evidence.test.ts` |
| 14 | 审批执行只使用申请时权限快照，撤权后仍可写入 | 创建审批记录撤权 epoch，执行前统一比对；变化或权威源不可用均拒绝且零上游调用 | `tests/approval-epoch.test.ts`、`tests/approval-write-scope.test.ts` |
| 15 | 内网 OTLP 被送进只允许商业域名的 Envoy | 内网 Langfuse 直连，外部白名单目标仍走代理 | `tests/egress-target-guard.test.ts` |
| 16 | 矩阵缺路径名、内容错位，旧缺口与已收口描述并存 | 恢复五条路径，重写矩阵和边界；守卫增加固定路径集合断言 | `tests/gating-contract.test.ts`、`tests/markdown-tables.test.ts` |
| 17 | 自定义 Provider 以 `local` 等名称把公网地址伪装成本地目标 | 按注册表实际地址分类；策略与路由共用请求级快照；公网 `local` 对受限/涉密身份零调用，内网自定义目标正常 | `tests/identity-admission.test.ts`、`tests/provider-management.test.ts` |
| 18 | 空白部门、非法密级及多租户缺 `tenant_id` 被当成正常身份 | 全入口运行时校验；中央判定复核实际字段；多租户缺租户保持空值并受限，单租户保留显式默认配置 | `tests/identity-admission.test.ts`、`tests/auth.test.ts`、`tests/oidc-identity.test.ts` |
| 19 | 受限身份仍可调用外部只读 MCP | 新增工具出网策略，并在 Registry 加不可配置的调用前硬门禁；策略放行时仍零下游调用 | `tests/identity-admission.test.ts` |
| 20 | 管理/审批操作与前端按钮未执行受限边界 | 管理接口和审批决策拒绝受限身份，审批列表仅见本人；前端隐藏管理、模型选择、知识写入与审批操作 | `tests/admin-api.test.ts`、`tests/approval-permissions.test.ts` |
| 21 | 内部 ChatBI 绕过受限读取，并以服务账号回调模型 | `requiresConfirmedIdentity` 使用三态：true=要求已确认身份；false=显式支持受限读取并进入资源过滤；未声明=失败关闭。TypeScript 与 DB-GPT 的查询、指标、SQL 都声明 true 且在工具层复核，模型与数据库调用为零；不按可配置的 serverId 判断 | `tests/identity-admission.test.ts` |
| 22 | 受限管理员在工作流仍继承管理员权限，配置与运行变更未收口 | actor 不再采信未确认的角色/部门；工作流、模板、运行四组路由的变更统一返回 403，前端隐藏无效操作 | `tests/workflow-api.test.ts`、`tests/oidc-identity.test.ts` |
| 23 | 能力位改成可选声明后，DB-GPT 适配器漏传导致重型 ChatBI 放行 | 三态缺省失败关闭；Python 适配器三个工具补齐 `_meta` 和 Context 身份复核。**标准测试覆盖处理器级**（元数据、受限零调用、拒绝抛异常、验签路径）；**真实容器 MCP HTTP 为人工实测**（元数据、schema、受限零调用、正常正向路径）—— 见第三十一批交付记录 | `tests/identity-admission.test.ts` |
| 24 | 无效密钥回落明文、缺有效期断言与生产防重放未接线 | 已配置但密钥无效/权限过宽一律失败关闭；强制 `iss/aud/iat/exp/jti`；内部 MCP 生产装配接入元数据存储防重放，DB-GPT 使用 SQLite 原子占用并跨重启保留 | `tests/identity-admission.test.ts`、`tests/mcp-external-identity.test.ts`、`tests/mcp-internal-identity.test.ts` |
| 25 | 外部 IdP 用户可借自助属性或自定义 role 提权 | 五项授权属性仅 admin 可维护，其他未声明属性为 `ADMIN_EDIT`；realm role 优先，控制台与命令行同步角色映射并回读；真实 Keycloak 临时 realm 验证自助改权无效 | `tests/keycloak-sync.test.ts`、`tests/auth.test.ts`、`tests/oidc-identity.test.ts`、`tests/user-admin.test.ts` |

## 4. 当前已知边界

### 4.1 身份与 MCP

- 内部和外部 MCP 的断言都携带 `missing_attributes`。该 claim 缺失或形态非法时按 `claim_missing` 拒绝；密级必须是 `public/internal/confidential`，空部门必须有对应受限标记。`iss / aud / iat / exp / jti` 均为强制契约，缺有效期或一次性 ID 不能放行；生产内部 MCP 与 DB-GPT 均执行原子防重放。
- 缺失、空白或非法字段统一进入受限状态。单租户可使用服务端配置的默认租户；多租户缺 `tenant_id` 时保持空租户，不获得默认租户的数据。
  「保持空租户」在**三层**都要成立才算数：① 身份层（`tenantFromClaims` 留空 + 记受限）· ② 上下文层（`ctxFrom` **不再**兜底成默认租户，空租户检索为空集）· ③ 断言层（空租户**必须**带 `tenant_id` 受限标记才被还原，否则按伪造拒绝）。
  ⚠ 任何一层单独兜底成默认租户，另外两层的收紧都会被抵消 —— 这是复核时**实测**出来的洞（见路线图第二十九批的复核记录）。
- 受限身份不能调用外部 MCP（含只读），不能执行管理或审批操作；查看本人审批记录不属于审批授权。
- 内部 MCP 共用一把密钥和一个 audience，属于同一信任域；拿到密钥的内部容器仍可冒充其他内部服务，部署侧必须保护密钥文件和网络边界。
- 受限身份只能读 `deptId='all'` 且非涉密的资源，`internal` 全员文档仍可读；business mock 没有可验证的全员公开数据形态，因此业务读取直接返回空集；ChatBI 查询、指标和 SQL 均非全员公开资源，直接拒绝。
- `requiresConfirmedIdentity` 三态随 `_meta` 传递：true 要求已确认身份，false 显式支持受限读取并进入资源过滤，未声明失败关闭；不按可配置的 serverId 判断。TypeScript 与 DB-GPT ChatBI 都在工具层再次复核，适配器漏传元数据也不会打开网关旁路。
- **DB-GPT 适配器的身份来源取决于内部断言机制是否启用**：启用时只认验签后的断言，明文 `__ctx` 不作数；已配置但密钥文件无效或权限过宽失败关闭，生产缺配拒绝启动。未配置的本地环境才退回明文信任域。拒绝一律抛异常（`isError=true`）；防重放使用持久 SQLite，不能只验签不消费 `jti`。
- **阶段 B 的授权属性与撤权边界**：`user-profile.json` 将 `role / tenant_id / dept_id / dept_ids / sensitivity` 设为仅 admin 可维护，其他未声明属性为 `ADMIN_EDIT`。平台 realm role 优先于自定义 `role`；控制台与命令行同步两者并回读。跨租户编辑同时撤旧、新租户，删除写一次性 `!deleted` 墓碑，`dept_ids` 去重排序后进入对账指纹；已有基线用户被直接删除时补撤一次。User Profile 通过 Admin REST 应用，不能作为 realm 顶层字段。真实外部 IdP 的映射、邮箱关联、自动建基线与生命周期仍未验收。
- 工作流读取不信任未确认的管理员角色和部门范围；配置、模板、校验与运行变更统一要求已确认身份。前端同步隐藏对应操作，旧本地身份也会按实际字段恢复受限原因。
- 签名断言只证明网关签发时的身份，不等于实时撤权通道；已建立的流不会因 epoch 变化自动断开。

### 4.2 审批与恢复

- 审批保存申请时的角色、部门与密级，避免执行时提权；同时保存撤权 epoch，防止这些历史范围在撤权后继续生效。
- 新审批要求执行时 epoch 与权威源一致。旧审批没有快照时，仅在权威源从未记录撤权的情况下兼容；一旦发生撤权即拒绝。
- 直接修改 Keycloak 的撤权传播仍受对账周期限制，网关副本间的 epoch 缓存也有 TTL；不能宣称审批与令牌都在所有副本即时失效。
- 审批状态检查和消费不是下游业务幂等键。已写未记与未写仍无法自动区分，C8 之前禁止自动重放不确定副作用。

### 4.3 检索、证据与出网

- 证据链只覆盖 `knowledge.search`，默认 `EVIDENCE_ENABLED=true`（2026-12-10 用户拍板；评测集误报 0 / 漏报 0）；可追溯不等于逐句蕴含或业务正确。
- 检索后端由 `mcp-hub` 直连时只有应用层目标判定，不经过网关 Envoy；公网目标必须在显式白名单中。
- OTLP 的内网地址直连，外部白名单地址继续经代理。不能把“所有流量都进 Envoy”误写成内网服务也必须绕代理。
- 涉密文本由路由层不可关闭地限制为本地目标；护栏开关只改变直接拦截还是改走本地的反应方式。
- Provider 出域级别以注册表实际地址为准，名称不参与授权；公网地址始终为外部，未注册或非法地址失败关闭。真实 DNS 与 TLS 行为仍需外部环境验收。

## 5. 测试映射

| 契约条款 | 测试文件 |
|---|---|
| MCP 身份断言、受限属性完整往返、旧 claim 缺失拒绝 | `tests/mcp-external-identity.test.ts`、`tests/mcp-internal-identity.test.ts` |
| 部门读写范围、受限业务读取、受限管理员审批 | `tests/business-dept-scope.test.ts` |
| 知识可见性、本地与 Infinity 受限检索、受限管理员删除 | `tests/identity-admission.test.ts`、`tests/evidence.test.ts` |
| 身份字段格式、多租户准入、Provider 名称欺骗与外部 MCP 硬门禁 | `tests/identity-admission.test.ts`、`tests/auth.test.ts`、`tests/oidc-identity.test.ts` |
| 受限管理与审批权限、前端操作隐藏 | `tests/admin-api.test.ts`、`tests/approval-permissions.test.ts` |
| 技能的 SKILL.md 解析/渲染、目录段同构、版本发布语义、可见性与接口门控 | `tests/skill-playbook.test.ts` |
| 审批身份范围、撤权 epoch、故障关闭与旧审批兼容 | `tests/approval-write-scope.test.ts`、`tests/approval-epoch.test.ts` |
| 出网目标、OTLP 内外网分流、自定义 Provider | `tests/egress-target-guard.test.ts`、`tests/egress-proxy.test.ts` |
| 涉密文本不可通过开关出网 | `tests/confidential-egress-gate.test.ts` |
| 工作流证据、恢复与副作用边界 | `tests/workflow-evidence.test.ts`、`tests/workflow-recovery.test.ts` |
| 文档结构、路径集合和测试引用 | `tests/gating-contract.test.ts`、`tests/markdown-tables.test.ts` |

更完整的历史门禁登记见 `docs/guards.md`，历史实施过程见 `docs/implementation-roadmap.md`。

## 6. 新增或修改门控的验收规则

1. 同步矩阵，在对应格子写清状态、实现和直接测试。
2. 归类为 §1.3 的状态词；`当前缺口` 必须写清缺实现还是缺断言。
3. 每条安全限制都要有正向与拦截路径，不能只测“应该拒绝”或只测“应该放行”。
4. 跨层身份字段必须验证完整链路，不能只测最外层或最内层。
5. `npx vitest run tests/gating-contract.test.ts tests/markdown-tables.test.ts` 必须通过；固定路径只能是本文件的五条路径。
6. 交付前按 `AGENTS.md` 运行标准构建、类型检查与全量测试；真实依赖和浏览器范围按相关性单独记录。

## 7. 本文档的局限

| 局限 | 说明 |
|---|---|
| 只覆盖五条路径 | 审批恢复、对象存储、审计写入等路径尚未进入矩阵 |
| 矩阵只回答“在不在” | 不表达门控顺序，也不定量描述绕过影响 |
| 状态是人工判定 | 机器只能校验结构、路径集合和引用存在，不能证明实现正确 |
| 测试映射到文件级 | 文件存在不代表每个边界都有有效断言，反向验证仍需逐条审查 |
| 行号会漂移 | 本版优先使用模块与符号名，不再依赖容易失效的行号 |
