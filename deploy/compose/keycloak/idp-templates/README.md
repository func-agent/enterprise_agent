# 外部 IdP 模板（Keycloak Identity Broker）

本目录提供**飞书 / 钉钉 / 企业微信**作为外部身份源接入 Keycloak 时的
Identity Provider 与 Mapper 配置模板，配合：

```bash
python3 scripts/keycloak-admin.py configure-idp enterprise deploy/compose/keycloak/idp-templates/feishu.json --dry-run
# 补齐环境变量后去掉 --dry-run 即创建/更新到运行中的 Keycloak realm
# 仅在 §4 决策完成且确认外部 IdP 的 role/sensitivity claim 受控后，才追加 --with-privileged-mappers
```

- 模板支持 `${VAR}`（必填）与 `${VAR:-默认值}` 占位符；`--dry-run` 只渲染并打印，不连 Keycloak、不需要管理凭据。
- Keycloak 原生模板表达式 `${CLAIM.preferred_username}` 等**不会**被展开（只匹配全大写环境变量名）。
- 平台侧登录快捷入口另由 `AUTH_EXTERNAL_IDPS=feishu=飞书,...` 控制（见 `docs/external-idp-integration.md` §2.3）。
- **默认只写入 3 个 Mapper**（`platform-username` / `platform-tenant` / `platform-dept`）；
  `platform-role` 与 `platform-sensitivity` 放在 `privilegedMappers` 中，只有显式传
  `--with-privileged-mappers` 才会写入 Keycloak（防止外部 claim 未受控时被用来提权或越级看密级）。

## 每个模板需要的环境变量（以飞书 `FEISHU_` 为例）

| 变量 | 必填 | 说明 |
|---|---|---|
| `FEISHU_AUTHORIZATION_URL` | 是 | IdP 授权端点（按实际应用/区域填写） |
| `FEISHU_TOKEN_URL` | 是 | 换取令牌端点 |
| `FEISHU_USERINFO_URL` | 是 | 用户信息端点 |
| `FEISHU_ISSUER` | 是 | OIDC issuer（用于令牌校验） |
| `FEISHU_JWKS_URL` | 否 | JWKS 地址（留空时 Keycloak 按 issuer 推断） |
| `FEISHU_CLIENT_ID` / `FEISHU_CLIENT_SECRET` | 是 | 应用凭据（不要写入仓库） |
| `FEISHU_PROVIDER_ID` | 否 | 默认 `oidc`；若 Keycloak 装了对应厂商扩展可改成其 providerId |
| `FEISHU_SCOPES` / `FEISHU_VALIDATE_SIGNATURE` | 否 | 默认 `openid profile email` / `true` |
| `FEISHU_TENANT_CLAIM` / `FEISHU_DEPT_CLAIM` | 否 | 基础属性 claim 名（默认 `tenant_id` / `dept_id`） |
| `FEISHU_ROLE_CLAIM` / `FEISHU_SENSITIVITY_CLAIM` | 否 | 高权限属性 claim 名（默认 `role` / `sensitivity`）；仅在 `--with-privileged-mappers` 时生效 |
| `FIRST_BROKER_LOGIN_FLOW` | 否 | 默认 `first broker login` |

钉钉（`DINGTALK_*`）与企业微信（`WECOM_*`）同名变量替换前缀即可。
**注意**：钉钉/企业微信不是标准 OIDC，需安装对应 Keycloak Identity Provider 扩展或前置 OIDC 兼容网关，
再把 `*_PROVIDER_ID` 设为对应 providerId（模板默认 `oidc` 仅为占位）。

## 开工前仍需确定的决策（见 docs/external-idp-integration.md §4）

1. 部门/密级等属性的权威来源与映射规则（是否启用 `--with-privileged-mappers` 的 `platform-role` / `platform-sensitivity` Mapper）；
2. 外部用户首次登录时是否自动授予平台角色、是否允许自助开通；
3. 账号关联策略（邮箱/手机号/用户名，`first broker login` 流程是否需改写）；
4. 生产环境 IdP 真实地址、凭据与出网/HTTPS 配置。

模板默认 `syncMode: IMPORT`（仅首次登录导入属性）；若要求每次登录刷新属性，请按上述决策改为 `FORCE`。
未完成真实账密与上述决策前，**不要**把模板直接应用到生产 realm。
