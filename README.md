# 企业级 AI Agent 平台

基于[《企业级 AI Agent 平台建设方案》](./企业级%20AI%20Agent%20平台建设方案.pdf)开发的可运行参考项目。

平台提供 Agent 对话、可视化工作流、知识检索、ChatBI 和人工审批，并通过统一网关接入商业大模型与 MCP 工具。仓库包含自研代码、第三方组件编排和演示数据，适合方案验证与二次开发，不等同于已完成生产验收的企业成品。

## 功能

| 模块 | 主要内容 |
|---|---|
| Agent 对话 | ReAct 工具编排、流式输出、历史会话、会话级模型切换和流式取消；思考过程折叠、语义化知识检索工具卡、右侧任务动态（阶段/步骤/Token 用量/耗时/审批）、HITL 审批卡 |
| 控制台体验 | 视觉 v2 暗色默认双主题（浅色可切）、深蓝 + 青紫微光设计系统、全站共享极光 + 网格环境层与玻璃卡片材质（深浅双主题一致）、⌘/Ctrl+K 命令面板、页头左侧导航开关与整体右移标题、统一 32px 输入区下拉、可折叠三栏任务工作台（欢迎区与输入框整合同组，折叠按钮位于「新建工作任务」右侧、收起不留空白列）、登录页运行态预览、玻璃卡片与紧凑表格 |
| 技能 | SKILL.md 契约（对齐官方 AgentScope）、技能目录注入、`@技能` 点名、模型按需取正文（`skill.read`）、关键词触发规则（只推荐 / 带正文，含命中次数与最近命中时间统计）、会话常驻、工作流节点绑定与应用级绑定（`appIds`，工作任务页可切换应用上下文），控制台技能页状态列与按状态操作 |
| AI 工作流 | Temporal 持久执行、React Flow 编辑器、定时与 Webhook 触发、失败恢复、循环/子流程、并行、版本管理和模板市场 |
| 模型与厂商 | OpenAI / Anthropic 兼容厂商接入、账号池、虚拟模型、权重分流、故障转移和缺省模型保护 |
| 知识库 | 纯文本与 **PDF / Office（Word .docx、Excel .xlsx、PPT .pptx）上传解析**（结构感知父子分块、表格转 Markdown、页眉页脚/目录/水印清洗、按页/章节引用、原页图片内嵌预览、文档版本与生效日期；Office 复用 PDF 解析/审批/检索链路，支持原件下载；上传文档支持多选/拖拽队列、进度与取消；拒绝 .docm/.xlsm/.pptm 含宏格式，对话回答中的 `[标题, p.N]` 引用可点击直达知识库定位原件）、Infinity 块级混合检索、TEI 嵌入与可选重排（bge-reranker-v2-m3）、可选 Contextual Retrieval（审批后**后台**生成，复用平台模型凭据）、租户/部门/密级与生效日期过滤、文档写删审批和行内详情 |
| 资料空间 | 个人/团队目录树、文件上传与新建、链接、**PDF 上传/历史版本内嵌预览/加入工作任务**、文本预览编辑、下载与回收站（≤3 天到期提醒与待清理清单 CSV 导出）、分页与容量统计，文本、PDF 与 **Office（Word / Excel / PPT）分页表格预览**均可加入工作任务、**资料正文搜索（受限扫描文本、PDF 与 Office）**、目录级 ACL 继承与权限来源可视化（列表行「目录继承」徽标）、版本三方对比与字符级 diff、PDF 版本对比、批量版本对比与批量回滚 |
| ChatBI | Text2SQL、指标字典、只读 SQL 沙箱、图表和 DB-GPT MCP 适配 |
| 用户与权限 | Keycloak OIDC、控制台「外部身份接入（OIDC / 企业 IdP）」管理外部 IdP 登录快捷入口（别名/显示名写入 `runtime_settings`，未覆盖时回退 `AUTH_EXTERNAL_IDPS`；经 Keycloak Identity Broker 的 `kc_idp_hint`，Keycloak 侧 IdP 仍由模板与 `keycloak-admin.py configure-idp` 配置）、用户增删改查、启停、重置密码、角色与租户隔离 |
| 审批 | 跨用户审批、防自审、防重放、写工具二次校验和审批恢复 |
| 治理与运维 | 预算、限流、审计、Trace、成本统计、PII 脱敏、MinIO 归档和 Envoy 出网代理；存储维护控制台开关（回收站保留期 / 孤儿 GC 模式，二次确认 + 审计）、`/metrics` 维护指标、可选浏览器轻栈 CI |

## 技术选型

| 层次 | 选型 |
|---|---|
| Agent | 自研 TypeScript ReAct、Toolkit、Middleware |
| 技能 | SKILL.md 契约（frontmatter + Markdown）；仓库 `skills/` 语料播种 + 控制台在线编辑 |
| 工作流 | Temporal（Workflow + Activity）、React Flow |
| 控制台 | React 19、Vite 6、assistant-ui、AG-UI |
| 网关 | Express、OpenAI 兼容接口、CEL 策略 |
| 身份 | Keycloak 26、OIDC 授权码 + PKCE、JWKS |
| 检索 | Infinity 0.7.5、TEI、`intfloat/multilingual-e5-small` |
| 文档解析 | RAGFlow 0.22.1，独立使用并支持 Keycloak SSO |
| ChatBI | DB-GPT 0.8.3、自研 FastMCP 适配器 |
| 数据 | SQLite / PostgreSQL 16、Memory / Redis 7、FS / MinIO |
| 观测与出口 | OpenTelemetry、Langfuse 3、ClickHouse、Envoy |
| 部署 | Docker Compose、Helm |

方案章节与代码的对应关系见[组件映射](docs/component-mapping.md)。Agent 内核和控制台是自研实现，并非官方 AgentScope 的直接部署；差异见[对照说明](docs/agentscope-comparison.md)。

前端设计参考 [Ken-LK/agentscope-agui-scaffold](https://github.com/Ken-LK/agentscope-agui-scaffold)，交互方式为本地实现。

## 快速开始

### 环境要求

- Linux、Bash、Node.js 22+、npm。
- 完整环境还需要 Docker、Docker Compose 和 Python 3。
- 调用商业模型前，至少配置一个 Provider 凭证。

### 轻量开发

默认使用开发令牌、SQLite、Redis（执行租约）和本地文件存储。启动脚本会同时拉起 Temporal 与 `workflow-worker`；Temporal 可用 Docker，也支持 `.cache/temporal/temporal` 官方开发 CLI。

```bash
cp .env.example .env
# 编辑 .env，配置 MINIMAX_API_KEY 或 LLM_CREDENTIAL_FILE

npm ci
npm run build
./scripts/start-all.sh start
```

启动后访问 `http://127.0.0.1:5173`。也可签一个开发令牌调用网关：

```bash
npx tsx scripts/issue-token.ts admin t-default dept-general internal

# 播种演示数据（用户/知识库/资料空间/工作流/模板/工作任务，走真实审批流）
# 工作流覆盖草稿/评审中/驳回/已发布/运行挂起/运行完成，外加知识检索+条件分支、
# 写工具+主管审核、检索+模型作答、多级审批、Agent 自主处理五类复杂流程
npx tsx scripts/seed-demo-data.ts

curl -s http://127.0.0.1:8080/v1/chat/completions \
  -H "content-type: application/json" \
  -H "Authorization: Bearer <TOKEN>" \
  -d '{"model":"smart-model","messages":[{"role":"user","content":"你好"}]}'
```

停止服务：

```bash
./scripts/start-all.sh stop
```

浏览器端验收（可选，不需要真实模型）：先 `npm run build`，再用轻栈脚本起临时环境（Keycloak 容器 + 网关/MCP Hub/agent-core + 控制台预览，临时 SQLite/文件对象存储）并运行无模型子集；CI 里对应 `.github/workflows/browser.yml`（手动 `smoke`/`full`，或在 PR 上打 `browser-smoke` 标签）。

```bash
bash scripts/ci-browser-stack.sh start   # 停：bash scripts/ci-browser-stack.sh stop
bash scripts/ci-browser-smoke.sh smoke   # 5 个脚本；full 为 16 个（资料批量回滚/知识库 PDF 与 Office/维护开关/触控目标/可访问性/性能预算等）
```

`verify-console-knowledge.mjs` 断言检索引擎必须是 `infinity`（需要完整重型栈 Infinity + TEI），不纳入轻栈 `full`；真实模型套件（stream / skill-model / skill-paths / auto-skills）仍需配置 Provider 凭据后在完整栈上运行。

未配置 Infinity / TEI 时，知识检索使用本地 BM25 降级实现。修改后端代码后，重新构建并重启：

```bash
npm run build:backend && ./scripts/start-all.sh start
```

### 完整本机环境

此模式由 Compose 运行 PostgreSQL、Redis、MinIO、Envoy、Keycloak 和其他第三方组件，平台服务仍运行在宿主机。首次部署需要准备凭据、DB-GPT 补丁镜像和 TEI 模型目录，具体步骤见[部署运维文档](docs/operations.md)与[访问说明](docs/access.md)。

配置完成后的启动顺序：

```bash
./scripts/start-infra.sh start
./scripts/start-heavy.sh check
./scripts/start-heavy.sh start
npm ci
npm run build
./scripts/start-all.sh start
```

需要内置技能语料时，把仓库 `skills/` 下的 10 个 SKILL.md 播种进平台（校验命名 / 描述 / 小节 / 工具名，幂等，需 Keycloak 账号）：

```bash
npx tsx scripts/seed-skills.ts
```

`start-infra.sh` 的数据库与 MinIO 凭据取自进程环境；平台支撑实例和 `eapheavy-*` 重型实例使用不同端口与配置，不要混用连接串。

纯 Compose 与 Helm 配置位于 `deploy/compose/`、`deploy/helm/`。它们是部署基线，不代表完整功能已在这些形态下验收，限制见下文。

### 常用入口

| 入口 | 默认地址 |
|---|---|
| Web 控制台 | `http://127.0.0.1:5173` |
| 模型、知识库与管理 API | `http://127.0.0.1:8080` |
| Agent、会话与工作流 API | `http://127.0.0.1:8090` |
| Temporal 本地管理界面 | `http://127.0.0.1:8233` |
| MCP knowledge / chatbi / business | 8091 / 8092 / 8093 端口的 `/mcp` |
| DB-GPT MCP 适配器 | `http://127.0.0.1:8097/mcp` |

`AGENT_SKILL_AUTO_INVOKE` 默认开启时，knowledge MCP Server 额外提供只读工具 `skill.read`，模型可自行取技能正文。

第三方管理界面的地址和账号见[访问说明](docs/access.md)。

公网部署需要同步控制台来源、Keycloak 回调白名单和令牌 issuer。相关变量为根 `.env` 的 `EAP_PUBLIC_IP`、`KEYCLOAK_ISSUER`，以及 `deploy/compose/.env` 的 `EAP_PUBLIC_WEB_ORIGIN`。启用 RAGFlow SSO 时还需配置其公网入口。网络步骤见[网络暴露说明](docs/network-access.md)和[宿主交接清单](docs/host-handoff.md)。长期使用建议采用固定域名、HTTPS 和 DDNS，避免公网 IP 变化影响登录。

## 账号与权限

### 演示账号

口令由部署方在本地 `.env` 中设置，不写入 README。以下人员账号属于 `enterprise` realm 和 `t-default` 租户。

| Keycloak 账号 | 平台角色 | 部门 / 密级 | RAGFlow SSO 权限 |
|---|---|---|---|
| `eap-admin` | 平台管理员 | `dept-platform` / `confidential` | 管理员 |
| `eap-ops` | 平台管理员 | `dept-general` / `internal` | 普通用户 |
| `eap-manager` | 主管 | `dept-finance` / `internal` | 普通用户 |
| `eap-demo` | 员工 | `dept-finance` / `internal` | 普通用户 |

`eap-admin` 的 `confidential` 密级会触发商业模型出网拦截。常规模型调用可使用 `eap-ops`，或按实际需求配置其他身份。

平台权限概要：

| 角色 | 权限 |
|---|---|
| `platform-admin` | 平台管理、跨租户审计、用户管理和本租户审批 |
| `admin` | 本租户管理、预算、审计和审批 |
| `manager` | 本租户审批，按部门与密级读取知识 |
| `employee` | 对话、工作流、知识检索和本人审批单 |

技能对所有登录用户可见（只看已发布且可见的技能）；创建、编辑、发布、下线与触发规则维护仅平台管理员可做。

平台管理员可在「用户与权限」页面新增、编辑、启停、重置密码和删除人员账号。角色以 Keycloak 平台 realm role 为准，控制台会同步兼容属性并回读；角色、租户、部门和密级均禁止普通用户自助修改。命令行管理及持久化方法见[账号管理说明](docs/access.md)。

飞书、钉钉和企业微信尚未实际接入。单点 OIDC 试点、账号关联、属性映射、离职撤权和 RAGFlow 验收步骤见[外部 IdP 接入文档](docs/external-idp-integration.md)。

### Keycloak 管理账号

`kc-admin` 属于 `master` realm，用于管理 realm、用户和客户端，入口为：

```text
http://<对外地址>:8082/admin/master/console/
```

它与业务管理员 `eap-admin` 不是同一账号。初始化和改密见[Keycloak 配置说明](deploy/compose/keycloak/README.md)。

### 客户端与服务身份

| 客户端 | 用途 |
|---|---|
| `eap-webui` | 控制台公开客户端，授权码 + PKCE，不使用客户端密钥 |
| `eap-agent` | MCP Hub 等组件的服务账号，使用 `client_credentials`；对应服务账号为 `service-account-eap-agent` |
| `eap-gateway` | 用户管理接口访问 Keycloak Admin REST API |
| `eap-ragflow` | RAGFlow OIDC 登录 |

服务身份仍经过策略、预算、护栏和审计。DB-GPT 等组件也可使用 `AUTH_SERVICE_TOKENS` 静态服务凭证，具体配置见 `.env.example`。

### RAGFlow 账号

RAGFlow 支持两种登录方式：

1. **Keycloak SSO**：复用上表人员账号，首次登录按唯一邮箱自动建号。平台角色不会自动映射为 RAGFlow 权限；`eap-admin` 的管理员身份由 `scripts/ragflow-sso.py` 显式设置。
2. **本地应急账号**：`eap-admin@eap.local`，口令本地设置，普通用户权限，入口为 `/login?local=1`。该账号不属于 Keycloak。自注册通过 `REGISTER_ENABLED=0` 关闭。

RAGFlow 与平台只统一了登录，不会自动同步文档或权限。SSO 配置和验收见[访问说明](docs/access.md)，可运行 `python3 scripts/ragflow-sso.py verify` 检查。

## 界面预览

截图使用视觉 v2 默认暗色主题和真实接口数据，统一输出 **2560×1600 PNG**（可通过 `EAP_SCREENSHOT_THEME=light` 重新生成浅色版本）。登录截图中的身份源地址已打码。

### 统一登录

![统一登录](docs/screenshots/01-login.png)

### 任务工作台

![任务工作台](docs/screenshots/02-chat.png)

### 审批中心

![审批中心](docs/screenshots/03-approvals.png)

### 工作流列表与历史运行

最近运行默认展示现存工作流，也可切换到历史运行或全部记录。历史运行保留详情和审计信息，并标识原工作流不可用。

![工作流现存运行](docs/screenshots/07-workflow-list.png)

![工作流历史运行](docs/screenshots/07-workflow-history.png)

### 工作流编辑器

支持节点配置、上游字段引用、结构校验、送审发布和调试。可复现示例见[员工报销单智能预审](demo/expense-preaudit/README.md)。

![工作流编辑器](docs/screenshots/07-workflow-editor.png)

### 工作流运行详情

运行详情包含节点状态、步骤输入输出、人工审批、Trace，以及失败/中断运行的检查点恢复入口。

![工作流运行详情](docs/screenshots/08-workflow-run.png)

### 模板市场

把已发布的工作流装成自己的草稿。

![模板市场](docs/screenshots/13-templates.png)

### 知识库

![知识库](docs/screenshots/04-knowledge.png)

### 资料空间

![资料空间](docs/screenshots/11-library.png)

个人/团队目录树、目录级 ACL 继承（列表行显示「目录继承」来源徽标）、版本历史与三方对比；列表可多选可编辑文件批量回滚到各自的历史版本（逐文件选版本、无历史自动跳过、二次确认）；支持资料正文搜索（文本与 PDF 受限扫描）、PDF 历史版本文本对比，以及回收站到期提醒与「导出待清理清单」CSV。

批量版本对比（当前 vs 上一版，字符级高亮）：

![批量版本对比](docs/screenshots/14-library-batch-compare.png)

PDF 详情内嵌预览（含历史版本切换、我的权限来源与版本列表）：

![PDF 历史版本预览与权限来源](docs/screenshots/15-library-pdf-preview.png)

### 技能

![技能](docs/screenshots/12-skills.png)

### 工具目录

![工具目录](docs/screenshots/05-tools.png)

### 厂商接入与凭证

![厂商接入与凭证](docs/screenshots/06-providers.png)

### 模型与路由

![模型与路由](docs/screenshots/07-models.png)

### 预算看板

![预算看板](docs/screenshots/08-budget.png)

### 审计与 Trace

![审计与 Trace](docs/screenshots/09-audit.png)

底部「对象存储孤儿巡检」展示回收站保留期与孤儿 GC 状态，并提供存储维护开关：切换 GC 模式（off / observe / apply）、修改回收站保留期、恢复配置默认与立即运行孤儿 GC，均带二次确认并持久化到运行时设置。

存储维护开关二次确认：

![存储维护开关二次确认](docs/screenshots/16-maintenance-confirm.png)

### 用户与权限

![用户与权限](docs/screenshots/10-users.png)

重新生成全部截图：

```bash
node scripts/capture-console-pages.mjs
node scripts/shot-console-workflows.mjs
```

脚本默认访问 `http://127.0.0.1:5173`，也可将实际控制台地址作为第一个参数。通用页面脚本需要至少一条历史对话。临时审批单会驳回清理；临时工作流会软删除，运行与审计记录保留。

## 架构

```text
React / assistant-ui 控制台
          │ OIDC + PKCE / AG-UI
          ▼
Agent Core（ReAct / HITL / 技能目录 / 工作流 API）+ 独立 Temporal Worker
          │ Bearer 身份上下文
          ▼
agentgateway（路由 / 预算 / 策略 / 护栏 / 审计）
          ├─ Envoy ─ MiniMax / OpenAI / Qwen / DeepSeek / Zhipu
          ├─ 平台知识库 ─ Infinity + TEI
          ├─ DB-GPT MCP 适配器 ─ Text2SQL / 图表 / 只读数据源
          └─ 业务 MCP（演示 OA/ERP + HITL）

OpenTelemetry ─ Langfuse + ClickHouse
```

```text
packages/
  platform-core/       配置、类型、缓存、SQLite/PG、FS/MinIO
  auth-middleware/     JWT/OIDC、服务账号与身份上下文
  gateway/             模型路由、预算、MCP 治理、策略、护栏、审计
  agent-core/          ReAct、HITL、AG-UI、工作流适配与 REST/SSE
  workflow-worker/     Temporal Workflow、节点 Activity、审批唤醒与子流程
  workflow-core/       定义校验、拓扑排序、条件与 Schema、运行台账与并发端口
  mcp-hub/             知识、ChatBI、业务工具与技能正文工具（skill.read）
apps/webui/            React 控制台
deploy/compose/        Compose 与第三方组件适配
deploy/helm/           Helm 部署基线
scripts/               启停、验收、截图和运维脚本
tests/                 Vitest 单元、接口与安全回归
docs/                  架构、API、安全、访问和运维文档
demo/expense-preaudit/ 报销预审工作流示例
skills/               技能语料（10 个 SKILL.md，与官方 AgentScope 同格式）
```

## 验证

CI 使用 PostgreSQL 16 和 Redis 7，配置见[工作流定义](.github/workflows/ci.yml)。

```bash
npm ci --no-audit --no-fund
npm run build
npm test
npm audit --omit=dev
helm lint deploy/helm
helm template eap deploy/helm
```

本机重型环境可另行执行：

```bash
./scripts/e2e-check.sh
./scripts/verify-heavy.sh
node scripts/verify-console-workflows.mjs
node scripts/verify-console-login.mjs
node scripts/verify-console-knowledge.mjs
node scripts/verify-console-approvals.mjs
node scripts/verify-console-user-admin.mjs
node scripts/verify-console-skills.mjs
node scripts/verify-console-skill-paths.mjs
node scripts/verify-console-auto-skills.mjs
node scripts/verify-console-library.mjs
node scripts/verify-console-library-batch.mjs
node scripts/verify-console-maintenance.mjs
node scripts/verify-console-layout-baseline.mjs
```

部分脚本会调用商业模型或修改本机容器。运行前请阅读脚本头部说明；完整清单见[部署运维文档](docs/operations.md)。

## 当前限制

| 范围 | 状态 |
|---|---|
| AgentScope | 使用自研实现，Middleware 不是官方完整运行时 |
| 工作流 | 已接入 Temporal 持久执行；本地使用开发服务器，Compose / Helm 的生产集群、多副本与故障切换仍需真实环境验收 |
| RAGFlow | 组件可独立使用，文档尚未自动同步到平台知识库 |
| OA / ERP | 业务 MCP 使用模拟数据和写入，未接入真实业务系统 |
| ChatBI | 使用演示数据源，企业数据源与权限需另行接入 |
| 纯 Compose | 只完成编排检查，部分存储、检索和第三方适配未接通 |
| Kubernetes / 高可用 | Helm 通过静态检查，真实集群、多副本和生产高可用尚未验收 |
| Embedding | 当前为 384 维 multilingual-e5-small；换模采用重建与降级恢复，不是双库并行迁移 |
| 量化验收 | 功能回归不替代问答准确率、ChatBI 正确率和性能评测 |
| 技能 | 目录注入、`@技能`、`skill.read`、关键词规则、会话常驻与工作流节点绑定已落地；应用级（appId）绑定与规则命中率统计未做 |
| AD/LDAP、RPA、A2A | 未实现，属于后续扩展方向 |

## 安全

- 演示账号、密钥和静态服务凭证只用于本地环境，部署到共享或生产环境前必须替换。
- 生产环境设置 `AUTH_DEV_MODE=false`，并使用正式 OIDC、数据库和对象存储凭据。
- 公网入口使用 HTTPS，按[宿主交接清单](docs/host-handoff.md)限制来源，不要把数据库和中间件直接暴露到公网。
- 口令只从本地环境读取；公开文档不保存实际部署地址和业务口令。
- 脱敏、越权与恢复测试见[安全设计](docs/security.md)。

## 文档

- [总体架构](docs/architecture.md)
- [AI 工作流 V1 设计（历史归档）](docs/workflow-v1-design.md)
- [工作流 V2：Temporal 持久执行与业务编排](docs/workflow-v2-design.md)
- [API](docs/api.md)
- [组件映射](docs/component-mapping.md)
- [AgentScope 对照](docs/agentscope-comparison.md)
- [访问与账号管理](docs/access.md)
- [网络暴露](docs/network-access.md)
- [安全设计](docs/security.md)
- [门控契约](docs/gating-contract.md)
- [部署与运维](docs/operations.md)
- [Compose](deploy/compose/README.md) / [Helm](deploy/helm/README.md)
- [出网代理](docs/egress-proxy.md) / [Harbor](docs/harbor.md)
- [技能库（SKILL.md 契约与语料）](skills/README.md)
- [报销预审示例](demo/expense-preaudit/README.md)

## 许可

自研代码采用 [Apache License 2.0](LICENSE)。第三方组件遵循各自许可证；来源和改造范围见[组件映射](docs/component-mapping.md)与[AgentScope 对照](docs/agentscope-comparison.md)。
