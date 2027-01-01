# 阶段 C：外部 IdP 接入与验收

> 状态：**待实施**。C6 阶段 A（平台身份准入）和阶段 B（Keycloak 授权边界）已完成；
> 飞书、钉钉、企业微信尚未实际接入，本文不把配置建议写成已验收能力。
>
> 实施前以目标 IdP 当前官方文档、目标 Keycloak 版本和真实测试租户为准。

## 1. 目标与边界

通过一个真实外部身份源完成以下闭环：

1. 用户使用外部企业身份登录平台；
2. Keycloak 建立或关联账号，平台获得可信、完整的授权属性；
3. 属性缺失时保持受限，不获得默认部门权限或商业模型出网许可；
4. 角色、租户、部门和密级变化能够撤销旧权限；
5. 刷新、登出、禁用、删除和 RAGFlow 的行为均有明确结果；
6. 审计能够稳定追溯到同一个人员主体。

**先接入一个标准 OIDC Provider，再扩展其他平台。** 推荐先用飞书试点，但只有在
目标环境确认其 OIDC 元数据、JWKS、ID Token 算法和权限范围后才能配置。钉钉按所使用
的新旧开放平台能力选择 OIDC 或 OAuth2；企业微信的非标准 OAuth2 需要经验证的插件或
OIDC 转换层，不能直接假定 Keycloak 内置 OIDC Provider 可用。

外部 IdP 负责认证，Keycloak 仍是平台人员身份的统一入口。平台继续验证 Keycloak
签发的令牌，不直接信任外部 IdP 的 access token。

## 2. 当前已经具备的基础

### 2.1 阶段 A：身份属性缺失不再静默提权

- `tenant_id` / `dept_id` / `sensitivity` 缺失、空白或非法时记录到
  `missing_attributes`。
- 受限身份禁止业务写入、管理操作、商业模型和外部 MCP 出域调用；读取仅限明确
  全员可见且非涉密的资源。
- 多租户模式缺 `tenant_id` 时不回落默认租户；没有获批的本地或专域模型目标时，
  涉密请求明确失败，不伪造本地推理能力。
- 上述状态会经内部和外部 MCP 的签名断言传递，并在工具层再次执行。

### 2.2 阶段 B：Keycloak 授权边界

- `deploy/compose/keycloak/user-profile.json` 将
  `role / tenant_id / dept_id / dept_ids / sensitivity` 声明为仅管理员可查看和编辑；
  未声明属性为 `ADMIN_EDIT`。
- `eap-context` 已包含这五项 claim，其中 `dept_ids` 是多值部门范围。
- 平台 realm role 优先；自定义 `role` 只作没有平台角色时的兼容回落。控制台和
  命令行保存角色时同步两边并回读。
- 普通用户 Account REST 自助改权已在真实 Keycloak 26 临时 realm 验证失败。
- 平台内编辑、禁用、改密和删除会触发服务端 epoch 撤权。跨租户编辑同时处理旧、
  新租户；删除写 `!deleted` 墓碑；授权对账指纹包含有序化后的 `dept_ids`。

User Profile 必须通过 Admin REST 单独应用：

```bash
python3 scripts/keycloak-admin.py ensure-user-admin enterprise
```

不能把 `userProfile` 当作 Keycloak 26 realm 顶层字段重新导入，也不能把
`unmanagedAttributePolicy` 改回全员可写的 `ENABLED`。

### 2.3 平台侧登录快捷入口（控制台入口 + 配置驱动，默认隐藏）

- 平台管理员可在控制台「用户与权限 → 外部身份接入」管理登录页快捷入口。界面固定为
  **钉钉（`dingtalk`）、飞书（`feishu`）、企业微信（`wecom`）** 三家预设卡片，每家一张卡片 + 一个
  「接入 / 取消接入」按钮，按钮直接保存生效（无需再点保存）；点击后写入控制台托管列表并立即经
  `GET /v1/auth/config` 下发到登录页（刷新登录页生效）。卡片模板分别对应
  `deploy/compose/keycloak/idp-templates/{dingtalk,feishu,wecom}.json`。
- 控制台托管配置经 `GET/PUT/DELETE /v1/admin/auth/external-idps` 管理并写入 `runtime_settings`
  （`auth.external_idps`，变更写审计），接口侧仍兼容通用校验（别名 `[A-Za-z0-9_-]{1,64}`、
  显示名 1–40 字、最多 8 个），控制台按钮只会提交这三家固定 alias/显示名；未在控制台覆盖时回退
  网关环境变量 `AUTH_EXTERNAL_IDPS`（同格式），「恢复环境配置」可清除托管覆盖。控制台入口
  **只管理平台侧入口**，不保存任何 IdP 客户端密钥，也不会创建 Keycloak realm 的 `identityProvider`。
- 网关读取最终生效列表，经 `GET /v1/auth/config` 的 `externalIdps` 下发；
  控制台登录页在「使用企业账号登录」下方按配置渲染「使用<显示名>登录」按钮。
- 点击后仍走同一个 Keycloak 授权端点（同一 `eap-webui` 公开客户端 + PKCE），
  仅额外附加 `kc_idp_hint=<alias>`，由 realm 里对应 `identityProvider` 完成外部认证；
  平台不直接信任外部 IdP 令牌，令牌仍由 Keycloak 签发。
- **未配置时为空数组，登录页不显示额外入口**。`AUTH_EXTERNAL_IDPS` 只控制
  平台侧快捷入口与提示，**不会**创建 realm 的 `identityProviders`/Mapper，也不代表
  阶段 C 已完成（见下节）。

### 2.4 模板与 Admin API 配置命令（非凭据准备，2026-12-27）

- 仓库提供三份模板：`deploy/compose/keycloak/idp-templates/{feishu,dingtalk,wecom}.json`，
  含 Identity Provider 实例字段与 **默认 3 个 Mapper**（username 模板 + `tenant_id` / `dept_id`
  属性映射）以及独立的 `privilegedMappers`（`role` / `sensitivity` 属性映射，默认不写入），
  只使用 `${VAR}` / `${VAR:-默认值}` 占位符，**不包含任何真实凭据**；
  默认 `pkceEnabled=true` + `pkceMethod=S256`。
- 命令：`python3 scripts/keycloak-admin.py configure-idp <realm> <template.json> [--dry-run] [--with-privileged-mappers]`
  - `--dry-run` 只展开环境变量并打印渲染结果，不连接 Keycloak、不需要管理凭据；
    缺必填变量时非零退出并列出缺失变量名；
  - 不带 `--dry-run` 时幂等创建/更新 Identity Provider 实例与默认 3 个 Mapper（按 alias / mapper name upsert）；
  - **默认不写 `platform-role` / `platform-sensitivity`**；仅当 §4 决策完成且外部 IdP 的对应 claim 受控时，显式追加 `--with-privileged-mappers`；
  - 占位符只匹配全大写环境变量，Keycloak 自己的 `${CLAIM.preferred_username}` 等表达式原样保留。
- 变量清单与前置决策见 `deploy/compose/keycloak/idp-templates/README.md`。
  本轮已在本地 Keycloak 实测创建/更新/Mapper 落库/删除（临时测试 alias），但**未接真实外部 IdP 账号**。
- 仅完成模板与命令不等于阶段 C 完成：仍需按 §4 拍板四项决策、填真实凭据与端点并做真实登录/撤权/RAGFlow 验收。

## 3. 尚未实现的部分

当前 realm 没有外部 `identityProviders`、专用 First Broker Login 流程和相应
IdP Mapper，也没有真实外部测试账号的验收记录（平台侧已提供可配置入口，但默认留空，
没有真实 IdP alias 可跳；模板与 `configure-idp` 已就绪，仍需填真实凭据并完成 §4 决策）。以下工作不能由现有单测代替：

- 外部授权端点、回调、scope、JWKS 和签名算法核验；
- 首次建号、已有账号关联和邮箱冲突处理；
- 外部身份到部门、密级、租户和平台角色的授权映射；
- 真实刷新、登出、离职、禁用、删除及跨副本传播；
- RAGFlow 的外部账号建立、关联、权限和退出；
- 生产 HTTPS 与 `AUTH_DEV_MODE=false` 的目标环境验证。

## 4. 开工前必须确定的四项决策

### 4.1 部门与密级的权威来源

标准 IM 登录响应不能直接假定含有平台所需的部门全集和密级。

| 路径 | 用法 | 代价与边界 |
|---|---|---|
| 平台侧维护 | 试点时由管理员在「用户与权限」补属性 | 无新增组件，但不适合大规模长期维护 |
| 外部同步服务 | 从通讯录 / HR 定期写入 Keycloak | 需要处理同步延迟、失败、删除和对账 |
| 自定义 Keycloak 扩展 | 登录过程中调用权威目录补属性 | 登录链路实时，但需要维护 Java 扩展和上游故障语义 |

建议试点先用平台侧维护，规模化前改为外部同步服务。必须明确：

- 哪个系统能修改每个字段；
- 更新周期和允许的传播窗口；
- 上游不可用或字段缺失时保持受限，不能回落为内部身份；
- 外部同步与平台管理员同时修改时的优先级。

### 4.2 角色开通策略

外部用户首次建号默认只分配 `employee` 平台 realm role。需要更高权限时，由平台
管理员审批后分配。

不得把上游可自助修改的 `role`、群组名或部门名直接映射成 `admin` /
`platform-admin`。由于当前还存在自定义 `role` 兼容回落，外部用户必须显式获得
默认 `employee` realm role，防止未经审核的上游角色属性成为平台管理权限。

### 4.3 账号关联策略

邮箱不是充分的所有权证明，也不是稳定主体 ID。

- 新外部身份优先新建独立 Keycloak 用户，保存 IdP alias 与外部稳定 subject；
- 关联已有账号必须经过已有账号的强认证或人工审核；
- 禁止仅凭相同邮箱自动关联 `admin` / `platform-admin`；
- `Trust Email` 不能单独替代关联验证；
- 已禁用、已绑定其他 IdP、邮箱未验证和邮箱冲突必须分别验收。

### 4.4 生产入口

- 控制台、Keycloak 和 IdP 回调使用 HTTPS 与固定域名；
- 设置 `AUTH_DEV_MODE=false`，关闭开发令牌入口；
- 同步控制台 redirect URI、web origin、登出地址和网关 issuer 白名单；
- IdP client secret 只通过本地权限受限文件或 Secret 管理器注入，不写入仓库；
- 生产内部 MCP 断言密钥和出网代理按现有部署文档启用。

## 5. 推荐实施顺序

### C0：准备与备份

1. 选定一个 IdP、一个测试租户和一名普通测试用户；
2. 准备无特权测试数据及一个邮箱冲突用的高权限账号场景；
3. 备份 Keycloak realm 与数据库，记录可回滚的增量配置步骤；
4. 应用并核对 User Profile、`eap-context` 和用户管理服务账号权限；
5. 记录当前 `AUTH_EPOCH_CACHE_TTL` 和 `AUTH_EPOCH_RECONCILE_INTERVAL`。

不要通过删除并重新导入现有 realm 来接入 IdP。已有环境优先使用 Admin REST
做增量变更，避免丢失用户、客户端属性和角色映射。

### C1：配置单个 OIDC 试点

1. 在 IdP 后台创建专用应用，申请最小必要权限；
2. 配置 Keycloak OpenID Connect v1.0 Identity Provider；
3. 回调采用目标环境实际地址，例如：
   `https://<kc-host>/realms/enterprise/broker/<alias>/endpoint`；
4. 使用发现的 authorization / token / JWKS 元数据，验证签名和 issuer；
5. 不预设 `Validate Signatures=false`，不用不验签的 UserInfo 响应代替 ID Token；
6. 配置专用 First Broker Login 流程和默认 `employee` 角色；
7. 先验证普通测试用户登录，不接入高权限自动映射。

社区插件必须核对目标 Keycloak 版本、维护状态、权限请求和源码；插件“能登录”
不等于部门和撤权链路已经完成。

### C2：建立属性映射

至少验证 access token 中的：

| claim | 要求 |
|---|---|
| `sub` | Keycloak 稳定主体，不用邮箱替代 |
| `preferred_username` | 唯一、可识别；需要时使用 IdP 前缀避免撞名 |
| `tenant_id` | 已开通且属于目标租户 |
| `dept_id` | 有效主部门 |
| `dept_ids` | 多值兼任部门，与主部门取并集 |
| `sensitivity` | 只能为 `public / internal / confidential` |
| `realm_access.roles` | 至少含显式分配的平台默认角色 |

同时检查 eap-webui 实际使用的 client scope。RAGFlow 的 scope 和隐私字段应按其
真实需求单独配置，不能为了复用而把全部平台授权属性暴露给它。

### C3：接入生命周期与撤权

1. 验证刷新后新 claim 生效，旧 access token 按 epoch 失效；
2. 验证角色、租户、主部门、兼任部门和密级变化；
3. 验证平台内跨租户编辑同时撤销旧租户令牌；
4. 验证平台删除及直接 Keycloak 删除的撤权与墓碑幂等；
5. 验证禁用、删除、恢复和重新登录；
6. 在两个网关副本上测量实际传播时间。

**外部用户首次验签自动建立基线（2026-12-29 补齐技术前置）**：网关鉴权后的
`ExternalBaselineService` 会在外部用户第一次通过验签的受保护请求上检查
`auth_epochs`，没有记录时向 Keycloak 读取当前授权状态并按与对账一致的口径写入基线
指纹（只建行不撤权；受限身份、服务账号、404 开发令牌与读取失败都跳过，不阻断请求；
进程内 TTL 缓存避免每请求打 Keycloak）。实现已下沉到 `@eap/auth-middleware`，网关与 Agent Core 鉴权后中间件共用同一份逻辑（MCP Hub 的用户身份来自网关签名断言，继承网关侧已建立的基线）。对账任务因此能覆盖此前「从未有基线」的外部
用户。真实外部上线仍需在目标 IdP/Keycloak 上验证首次登录后的改权、删除和离职都在
承诺窗口内生效（阶段 C 真实凭据联调仍待执行）。

外部 IdP 中禁用账号不一定自动禁用已经建立的 Keycloak 用户和 SSO 会话。离职流程
必须由权威离职源显式禁用或删除 Keycloak 用户，再经平台 epoch 撤权；不能把“无法
重新走 IdP 登录”当成“旧令牌已失效”。

### C4：验收 RAGFlow

- 使用独立 `eap-ragflow` 客户端走同一 Keycloak broker；
- 验证 userinfo、唯一邮箱、首次建号和已有账号冲突；
- 验证外部身份不会自动获得 RAGFlow 管理权限；
- 验证平台登出、Keycloak 登出和 RAGFlow 登出的实际范围；
- 验证离职或禁用后，新登录、已有会话和 API 访问分别是什么结果；
- 保持本地应急账号与外部账号的权限边界，不共用凭据变量。

### C5：扩展其他 IdP

首个 IdP 全量验收后，再按同一矩阵接第二个、第三个。每个 IdP 独立验证协议、
账号关联、属性和生命周期，不复制“上一平台已通过”的结论。

## 6. 上线验收矩阵

| 场景 | 必须观察到的结果 |
|---|---|
| 正常登录 | state、PKCE、授权码交换成功；Keycloak 重签令牌；审计主体稳定 |
| 回调被篡改 | state、code、PKCE、issuer、audience、签名或有效期非法时拒绝 |
| 首次建号 | 默认 employee；无未经审核的高权限角色 |
| 与管理员邮箱冲突 | 不发生无强验证自动关联；管理员原权限不变 |
| 已绑定其他 IdP / 已禁用账号 | 不串号、不绕过禁用状态 |
| 缺 `dept_id` / `sensitivity` | 明确受限，不落入 `dept-general` 或静默 internal 出网 |
| 多租户缺 `tenant_id` | 不落入默认租户，不读取任何租户资源 |
| 兼任部门读取 | 主部门与 `dept_ids` 并集生效；其他部门不可见 |
| 跨部门写入 / 删除 | 非授权部门拒绝；移除兼任部门后旧令牌按 SLA 失效 |
| 未知密级 / 涉密路由 | 无获批目标时 fail-closed，不回落商业 Provider |
| 角色提升 / 降低 | realm role 为准；旧权限按 SLA 失效；审计可追溯 |
| 跨租户编辑 | 旧租户令牌失效，新租户新令牌可用，对账不重复撤权 |
| 平台删除 | 会话注销、旧令牌失效、删除墓碑不重复撤权 |
| 直接 Keycloak 删除 | 已有基线用户按对账 SLA 撤权；网络故障不误删会话 |
| IdP 离职 / 禁用 | Keycloak 账号被权威流程处理；新登录和旧令牌均按验收口径收口 |
| 刷新 / 登出 | 新授权属性能刷新；各组件会话终止范围与文档一致 |
| RAGFlow | 建号、冲突、权限、登出和禁用均通过独立验收 |
| 审计 | `sub` 唯一稳定；不记录密码、client secret 或完整敏感 claim |

涉及商业模型的拒绝测试应同时断言**上游调用次数为 0**，不能只检查页面出现
错误提示。

## 7. 回滚与故障处理

- 禁用有问题的 IdP 配置，保留本地平台管理员应急入口；
- 禁用 IdP 不等于撤销已签发令牌，必要时禁用关联用户并执行 epoch 撤权；
- 不删除整个 realm、不重导入含旧密钥的配置；
- 回滚 IdP Mapper 前确认不会把完整属性变成空值；如有疑问先保持用户受限；
- 密钥轮换按 IdP 与 Keycloak 双方支持的重叠窗口执行，并验证正在登录的用户；
- 保存脱敏后的配置差异、请求 traceId 和 Keycloak 登录事件，不保存令牌或密钥。

## 8. 完成定义

阶段 C 只有在至少一个真实 IdP 上完成第 6 节全部相关场景，并如实记录实际传播
窗口、未覆盖项和回滚结果后，才能标记为完成。配置文件保存成功、单元测试通过、
本地 Keycloak 登录成功或页面出现 IdP 按钮，都不等于外部 IdP 已验收。

## 9. 参考资料

内部实现与操作口径：

- `docs/implementation-roadmap.md`：C6 阶段 A/B/C 状态与交付记录；
- `docs/security.md`：受限身份、用户管理和 epoch 撤权；
- `docs/access.md`：账号、角色和令牌；
- `deploy/compose/keycloak/README.md`：realm、User Profile、客户端与增量管理。

外部配置必须查阅当前官方资料：

- Keycloak Server Administration：Identity Brokering、OpenID Connect v1.0、
  Authentication Flows 和 User Profile；
- 飞书开放平台、钉钉开放平台、企业微信开发者文档：目标应用的授权、OIDC/OAuth2、
  通讯录权限、账号停用和回调要求。
