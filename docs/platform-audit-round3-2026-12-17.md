# 平台整体排查（第三轮 · 2026-12-17）

> 只读审查，未改代码。前两轮见 `docs/platform-audit-2026-12-16.md`（21 条，已修）与
> `docs/platform-audit-round2-2026-12-17.md`（10 条，已修）。
> 本轮刻意**换视角**：不再逐模块读逻辑，而是查**跨层契约与系统性缺口** ——
> 身份配置与平台角色模型的契约、备份与留存、CI 门禁盲区、双实现一致性、演示数据边界。
> 每条标注 **读码**（代码/配置层面确认）/ **实测**（跑起来复现过）/ **假设**（需补证据）。
>
> **2026-12-17 更新**：本文第二～三节的 10 条已全部修复，交付记录见 `docs/ui-consistency-fixes.md` 第三十六节，
> 回归用例在 `tests/platform-audit-round3-fixes.test.ts`（15 条）。
>
> ⚠ **R3-4 的修复口径有取舍**（不是简单地「审计失败即拒」）：
> 审批决定与审批后的知识库写入**保留既有语义** —— 它们的主痕迹是 `approval_votes` 与审批单本身（始终落库），
> 审计事件表只是次级日志；把审计失败变成 5xx 会让审批人以为没生效（重试还会撞 409 重复计票）。
> 只有**策略替换**改成「意图审计先行、失败即拒」—— 它没有等价的业务侧痕迹（策略状态在对象存储里）。

## 一、本轮覆盖

| 范围 | 覆盖情况 |
|---|---|
| 身份配置双源（compose realm vs Helm 内置 realm） | 与平台角色/属性准入判据逐项比对 |
| 备份与恢复 | 仓库脚本、CI、运维文档、对象存储/PG 两侧 |
| 数据留存 | 审计、Trace、usage、消息、证据五类表的清理路径 |
| 管理面留痕 | 审批决定、知识库写入、策略替换的「执行 vs 审计」先后 |
| 工具暴露边界 | 租户工具白名单语义、ChatBI 共享数据集与自动播种 |
| 前置层安全 | webui nginx 安全头、SPA 回退、静态缓存 |
| CI 门禁盲区 | workflow 步骤、门禁台账、假绿风险扫描 |
| 存储双实现 | 108 个方法逐方法 SQL 特征比对（仅方言差异，无语义分叉） |
| 依赖与镜像 | 版本固定、engines、镜像用户、端口暴露面 |

---

## 二、发现（按严重度）

### R3-1【高】Helm 内置 Keycloak realm 与平台身份契约**不匹配**：部署即全员受限、无人是管理员、用户管理客户端缺失

- **证据（三处对不上）**
  1. **属性映射缺失**：compose 的 realm 里有自定义客户端作用域 `eap-context`
     （`deploy/compose/keycloak/realm-eap.json`：`tenant_id` / `dept_id` / `dept_ids` / `sensitivity` / `role`
     五个 `oidc-usermodel-attribute-mapper`），并挂在 `eap-webui` 的 `defaultClientScopes` 上。
     **Helm chart 内置 realm 没有 `clientScopes`、没有 `eap-context`**（`deploy/helm/templates/keycloak.yaml:39-92`）
     ⇒ 签出的令牌里**没有** `tenant_id` / `dept_id` / `sensitivity` / `role` 这四个 claim。
  2. **角色名不认**：Helm realm 的 realm 角色是 `eap-admin` / `eap-user` / `eap-auditor` / `eap-approver`；
     平台只认 `PLATFORM_ROLES = ['platform-admin','admin','manager','employee']`
     （`packages/platform-core/src/types.ts:103`），`platformRoleFromClaims()` 找不到匹配即回落 **'employee'**
     （`types.ts:107-121`）。全仓 grep `eap-admin|eap-approver|eap-auditor`：**平台代码零命中**。
  3. **客户端缺失**：Helm values 期望 `identityLayer.keycloak.auth.userAdminClientId: eap-gateway`
     （`deploy/helm/values.yaml:182`），但 chart 内置 realm **只定义了 `eap-webui` 与 `eap-agent`**。
- **触发**：`helm install` 用 chart 自带 realm（`realm.externalSecret` 为空时）⇒
  ① 令牌无身份属性 ⇒ `identityMissingAttributes` 判定为**受限身份**
  （`packages/auth-middleware/src/index.ts:311-315`）：不能写、不能外发商业模型、只能读全员可见非涉密资源；
  ② 角色一律降级 `employee` ⇒ **没有任何管理员**（管理页 403、审批权丢失）；
  ③ `eap-gateway` 客户端不存在 ⇒ 用户管理（Keycloak 增删改用户）在 Helm 部署下直接不可用。
- **危害**：Helm 是文档里的生产路径。照文档装完，平台看起来能起、能登录，但**全员受限且无人可管**；
  这类「部署成功、业务不可用」的问题最难在验收里发现。
- **最小修复**：chart 内置 realm 与 compose 统一（同一份 realm 模板 + `eap-context` 作用域 + 平台角色名
  `platform-admin/admin/manager/employee/auditor/approver` + `eap-gateway` 客户端）；
  并加 CI 断言：`helm template` 出来的 realm 必须包含 `eap-context` 与平台角色名。

### R3-2【高】仓库**没有可执行的备份/恢复脚本**，且第二轮把策略持久化放进了未纳入备份的对象存储

- **证据**
  - `scripts/` 下无 `pg_dump` / `mc mirror` / Infinity 目录备份脚本（grep 只在 `docs/` 与测试里出现）；
    `docs/operations.md:1338-1339` 自认「当前定时 `pg_dump`、Infinity 目录备份和恢复演练**尚未完整交付**」。
  - 现有恢复演练只有 `tests/storage-migration-backup.test.ts`：覆盖 **PG/SQLite 的结构与数据**，
    **不覆盖 MinIO 对象存储**（也不覆盖 Infinity 目录）。
  - 第二轮修复把策略持久化落在对象存储 `policy/active.json`（MinIO）⇒ **只恢复 PG 时策略会回到内置默认**，
    即安全配置在灾难恢复后静默回退（正是 R2-1 那类「静默失效」的翻版）。
- **触发**：任一次真实故障（磁盘损坏、误删卷、误删 bucket）后的恢复。
- **危害**：租户、会话、审批、审计、额度、策略**全部没有可执行的恢复路径**；恢复动作全靠临场手工，
  且对象存储与 PG 之间没有一致性边界（策略在 MinIO、其余在 PG）。
- **最小修复**：补 `scripts/backup.sh` / `scripts/restore.sh`（PG `pg_dump -Fc` + MinIO `mc mirror` + Infinity 目录打包，
  产物带时间戳与清单）；策略改为**随 PG 一起备份**（落库）或至少在恢复脚本里显式带回 MinIO 的 `policy/` 前缀；
  恢复演练进 CI（沿用 storage-migration-backup 的“客户端版本判据”套路）。

### R3-3【中】审计 / Trace / usage / 消息四类表**没有保留期**，库里无限增长

- **证据**：`packages/platform-core/src/store/metadata.ts` 与 `pg.ts` 里唯一的清理入口是
  `purgeExpiredEvidence`（`:2589` / `:2409`）；`DELETE FROM audit_events` / `traces` / `usage` / `messages`
  的清理路径**只出现在「删会话」里**（`metadata.ts:948` 删 messages）。对象存储侧的审计归档**有** 90 天保留期
  （`audit/service.ts` 的 `purgeExpiredArchives`）⇒ **归档有保留期、库里没有**。
- **触发**：任何长期运行的实例（审计每次工具调用、每次 LLM 调用各一行）。
- **危害**：主库随时间单调膨胀；「审计留存 90 天」的承诺只在对象存储层成立，库里其实永久保留
  （既不满足「到期即删」，又让备份与恢复越来越慢）。
- **最小修复**：给 `audit_events` / `traces` / `usage` 补保留期与清理任务（与 `EVIDENCE_RETENTION_DAYS` 同一套口径），
  清理时同步删对象存储归档；或明确文档化「库内审计永久保留」的合规决定并给出容量预估。

### R3-4【中】管理面写操作在**审计写失败时仍然执行**（留痕 fail-open）

- **证据**：`packages/gateway/src/routes/admin.ts:1215-1225`
  ```ts
  executed = await executeApprovedKnowledgeWrite(ctx, approval, identity.userId);
  try { await auditAdmin(req, 'knowledge.write.executed', {...}); }
  catch (error) { log.warn('知识库写入审计写入失败，但写入已执行', {...}); }
  ```
  审批决定同理（`:1201-1208`，注释写明「审计写失败只记 WARN（审计本身有对象存储归档兜底）」）；
  策略被拒绝时也是 `void auditAdmin(...).catch(...)`（`:198-204`）。
- **触发**：审计表写入瞬时失败（连接池耗尽 / detail 过大 / PG 短暂抖动）。
- **危害**：与「管理操作需全记录」的要求相反 —— **写已经发生，痕迹没有**。审批决定、策略替换、
  知识库写入三类管理动作都在这条路径上。
- **最小修复**：管理面写操作改为「审计先行」或「写 + 审计同事务」；审计不可用时**拒绝**该写操作
  （fail-closed）或进本地待补写队列（磁盘 spool），不能只 warn。

### R3-5【中】工具目录「租户未配白名单 = 全部工具」，而 ChatBI 工具操作的是**无租户隔离的共享库**，且启动时自动播种演示数据

- **证据**
  - `packages/gateway/src/mcp/registry.ts:147-154`：`if (tenant.tools.length === 0) return all;`
    —— 租户**没配**工具白名单 ⇒ 拿到**全部**工具；只有显式配置才收敛。
  - 默认租户的 `tools` 就是空数组（`packages/gateway/src/main.ts:78`）。
  - ChatBI 工具的数据源是**一份全局 SQLite 文件**（`packages/mcp-hub/src/main.ts:161` `CHATBI_DB_PATH`），
    `chatbi.query` / `chatbi.run_sql` 直接对它跑 SQL，**没有任何租户/部门维度**。
  - `packages/mcp-hub/src/main.ts:162` **无条件**调用 `seedChatbiDatabase(chatbiDb)`：文件不存在就**生成演示订单数据**。
- **触发**：任一未显式配置 `tools` 白名单的租户 ⇒ 其用户可调用 `chatbi.query` / `chatbi.run_sql` 读共享演示库；
  生产实例首次启动还会自动落一份演示销售数据。
- **危害**：① 跨租户数据可见（演示数据虽非真实业务数据，但**生产库路径相同**时就是真实数据）；
  ② 生产环境自动播种业务演示数据（数据污染 + 合规噪音）；③ `run_sql` 可读该库任意表。
- **最小修复**：① 播种改为**显式开关**（`CHATBI_SEED_DEMO=true` 才播）；② 租户未配白名单时按「最小权限」而非「全部」；
  ③ 演示库与业务库物理分离，且工具目录默认不暴露 chatbi。

### R3-6【中】webui 前置 nginx **没有任何安全响应头**（可点击劫持）

- **证据**：`deploy/compose/nginx/webui.conf` 与 `deploy/helm/templates/configmap.yaml` 的 `webui.conf`
  中 grep `add_header` 只有静态资源那一行 `Cache-Control`；
  **没有** `Content-Security-Policy`、`X-Frame-Options` / `frame-ancestors`、`X-Content-Type-Options`、`Strict-Transport-Security`。
- **触发**：把控制台页面放进外站 iframe（`X-Frame-Options` 缺失 ⇒ 允许嵌入）⇒ 外站可覆盖 UI，诱导管理员点击「批准」「删除」「导出」。
- **危害**：控制台承载审批、删除、导出、密钥录入等高危操作；点击劫持是最容易落地的 UI 攻击面之一。
- **最小修复**：两份 nginx 配置统一补 `X-Frame-Options: DENY`（或 CSP `frame-ancestors 'none'`）、
  `X-Content-Type-Options: nosniff`、`Referrer-Policy: strict-origin-when-cross-origin`，
  入口层补 HSTS（Helm Ingress/生产 TLS 场景）。

### R3-7【中低】Keycloak realm 未配口令策略、`sslRequired: none`、公开客户端允许密码直授

- **证据**：`deploy/compose/keycloak/realm-eap.json` 与 `deploy/helm/templates/keycloak.yaml` 的 realm 均**无 `passwordPolicy`**
  （无最小长度/复杂度/历史要求），均 `sslRequired: "none"`；`eap-webui` 是 public client 且 `directAccessGrantsEnabled: true`
  （密码直授，脚本登录需要，但同时把账号暴露给撞库面）。
- **危害**：口令策略缺省 ⇒ 弱口令可注册；`sslRequired: none` ⇒ 生产若走 https 入口，Keycloak 侧仍允许明文；
  直授开启是撞库入口（只有 `bruteForceProtected: true` 兜底）。
- **最小修复**：realm 加 `passwordPolicy`（长度 ≥ 10、复杂度、禁用历史）；生产 realm 用 `externalSecret` 托管并设
  `sslRequired: external`；直授仅在本地 realm 开启。

### R3-8【低】CI 门禁仍有三处盲区

- **证据**（`.github/workflows/ci.yml`）
  - 只 `helm template eap deploy/helm`（**默认 values**）—— 没有生产值文件，也没有「渲染结果必须含生产口径」的断言
    （第二轮新增的用例只断言了 `client_max_body_size` 等片段，未覆盖 `EAP_ENVIRONMENT`/断言密钥/探针的完整组合）；
  - **没有** `docker compose -f deploy/compose/docker-compose.yml config` 校验（compose 是本地与演示的主路径，
    它的 nginx/环境变量改动没有任何门禁）；
  - `npm audit --omit=dev` 依赖 advisory 端点，网络抖动会假红（`docs/guards.md` 已登记，未闭环）。
- **最小修复**：加 compose config 校验步骤；加一份 `deploy/helm/values.production.yaml` 并在 CI 里渲染它 + 断言关键项。

### R3-9【低】身份配置**双源**且互不同步

- **证据**：compose 用 `deploy/compose/keycloak/realm-eap.json`；Helm 用 chart 内嵌 realm（`keycloak.yaml:39-92`）。
  两份的角色名、客户端集合、用户属性映射、密钥来源各不相同 —— 改 compose 不会影响 Helm，反之亦然（R3-1 正是这个分叉的后果）。
- **最小修复**：realm 只保留一份（chart 模板或外部文件），compose 与 Helm 共用；差异用 values 表达而不是复制内容。

### R3-10【低】会话消息无保留期、无上限

- **证据**：`messages` 表只在删会话时整体删除（`metadata.ts:948`）；运行时只截断**送进模型**的历史窗口
  （`config.agent.maxHistoryMessages/maxHistoryChars`），**存储侧全留**。
- **危害**：长会话无限增长；对话内容在库中永久留存，与「敏感数据最小留存」的合规口径不一致。

---

## 三、本轮检查过、判定无问题（或不构成新问题）的点

- **SQLite / PostgreSQL 双实现**：108 个方法集合完全一致；逐方法 SQL 特征比对出的 10 处差异全部是方言等价
  （`INSERT OR`↔`ON CONFLICT`、`IFNULL`↔`COALESCE`、`json_extract`↔`#>`），**未发现语义分叉**
  （审批可见性两种 args 格式在两端解包逻辑等价；模板搜索两端同为「名称 + 描述、大小写不敏感、`%`/`_` 转义」；
  trace/审计列表的 limit 归一两端一致）。
- **依赖供应链**：10 个非精确版本依赖**全部是 devDependencies / 类型包**，运行时依赖全部精确固定；
  `engines.node >= 22` 与 compose `NODE_VERSION=22`、CI `node-version: 22`、各 Dockerfile 的 `FROM node:${NODE_VERSION}` 一致。
- **镜像与端口**：后端镜像均 `USER eap`；compose 所有对外端口都绑 `127.0.0.1`（不直接暴露到局域网）。
- **前后端接口路径**：webui 引用的 `/v1/**` 路径与后端 `router.*` 注册路径逐一比对，**无漂移**。
- **假绿扫描**：111 个测试文件里没有「零断言却被计为 passed」的新增案例（`chatbi-seed` 2 断言、`sql-splitting-pg-oracle` 的 skip 是显式 `describe.skip`，可见）。

---

## 四、遗留观察（不算缺陷，但要留档）

- **Temporal 真实验收**：持续负载 3~8 下连跑多次均因 `WorkflowTaskTimedOut` 导致等待超时（子运行本身成功），
  脚本 90 秒窗口偏紧；低负载时需再复测一次 38/38。
- 前两轮记录里「刻意不做」的两项仍保持现状：`listKnowledgeDocs` 列表/BM25 候选仍全量拉取；mcp-hub 只有 `/healthz` 没有 `/readyz`。
- 第一、二轮声明未逐行通读的部分（`rotate-master-key` 深度路径、Envoy 白名单渲染的完整语义、
  `scripts/keycloak-admin.py` / `ragflow-sso.py`、Harbor 相关脚本）本轮仍只做抽样。
