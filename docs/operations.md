# 部署、运维与实施

> 对应方案第 9 章「部署方案与硬件配置」、第 10 章「实施计划」、第 11 章「运维保障」。

> **关于 `<公网IP>` 占位**
> 本仓库为公开仓库，**不内置真实公网地址**。全文 `<公网IP>` 为占位符；
> 本机实际取值见内部参数表 `docs/internal/host-params.local.md`（gitignore）。

## 9.1 硬件配置

| 阶段 | 规格 | 说明 | 本项目实测环境 |
|---|---|---|---|
| POC | 1 台 16C 32G 500G SSD | 全组件单机 Docker Compose | 4C / 31G / 455G 可用 —— 内存达标，CPU 低于建议（受限） |
| 生产 | 3 台 16C 48–64G 500G SSD | Infinity/PG/Redis 副本分布，网关多副本 | — |
| GPU | 无 | 商业 API + CPU Embedding | 无 GPU，TEI 走 CPU 镜像 |

方案 9.1 对比：Infinity 为 C++ 原生实现，无 JVM 开销，同等文档量下内存占用低 4–8GB，POC 期 32G 即可从容运行。
完整栈使用 Infinity 混合检索；轻量模式未配置 Infinity/TEI 时会降级为 Node 进程内 BM25，
两种模式的资源占用与检索能力不能混为同一口径。

### 9.1.1 CPU 指令集硬约束（实测踩坑）

**Infinity 对 CPU 有硬性要求**：官方 Quickstart 明确写出「CPU: x86_64 with **AVX2** support」。
官方 `infiniflow/infinity:v0.6.5` 默认镜像的二进制带 AVX2/AVX-512 优化，
在**仅有 AVX（无 AVX2）**的机器上启动会直接 `SIGILL`：

```
traps: infinity[514607] trap invalid opcode ip:55e3e638ac33 ...
```

本项目实测机器为 **Intel Xeon E5-2697 v2 (Ivy Bridge, 2013)**，`/proc/cpuinfo` 中只有
`sse4_2 avx f16c`，**无 avx2** → 默认镜像无法启动。

本机解决方案是使用官方 **x64 微架构分级镜像** `-x64-v2`，并在重型 overlay 中通过
`/usr/bin/qemu-x86_64-static` 做用户态模拟；RAGFlow 专用 Infinity 也采用同样方式。
该方案吞吐较低，只适合本机 POC。换到其他机器时，必须先确认 QEMU 路径存在；
支持 AVX2 的机器可选择合适的原生分级镜像，并移除 overlay 中对应的 QEMU entrypoint 和挂载。
`start-heavy.sh` 不会自动安装 QEMU 或按 CPU 改写编排。

```yaml
image: ${INFINITY_IMAGE:-infiniflow/infinity:v0.7.5-x64-v2}
# 本机 overlay 另含：
entrypoint: ["/usr/bin/qemu-x86_64-static", "/usr/bin/infinity"]
```

分级说明：

| 标签 | 基线指令集 | 要求 |
|---|---|---|
| `-x64-v2` | x86-64-v2（SSE4.2 / POPCNT） | 绝大多数 2009 年后的 x86 服务器可用 |
| `-x64-v3` | x86-64-v3（AVX2 / BMI2 / FMA） | Haswell(2013) 及以后 |
| `-x64-v4` | x86-64-v4（AVX-512） | Skylake-SP(2017) 及以后 |

生产选型建议：先按目标 CPU 选择分级标签并验证原生启动；无 AVX2 时才评估 QEMU 兼容路径。
不要只以 `docker run --rm <image> --help` 作为验收，仍需通过实际的 Infinity 健康检查与检索测试。

### 9.1.2 存储与带宽

镜像体积参考（决定拉取耗时）：

| 镜像 | 量级 | 备注 |
|---|---|---|
| `infiniflow/infinity` | 0.3–0.5 GB | C++ 单二进制，体积小 |
| `quay.io/keycloak/keycloak:26.0` | ~0.5 GB | 只在 quay.io，Docker Hub 无官方镜像 |
| `ghcr.io/huggingface/text-embeddings-inference:cpu-1.8` | ~1.5 GB | CPU 镜像，比 GPU 版小很多 |
| `langfuse/langfuse` + worker | 各 ~1 GB | |
| `clickhouse/clickhouse-server:24.8-alpine` | ~0.3 GB | alpine 版比常规版小 |
| `infiniflow/ragflow:v0.22.1` | ~10 GB | 含内置推理依赖，最大 |
| `eosphorosai/dbgpt:latest` | ~3–5 GB | |

**实测：单条 docker pull 流在本网络约 300 KB/s；并发 8 条拉取可达 13 MB/s。**
镜像就位时间与并发数强相关，排期时按并发拉取估算，不要按单流速度线性推算。

### 9.1.3 TEI 模型下载

平台 TEI 当前使用 `intfloat/multilingual-e5-small`（384 维、含 safetensors），不是 BGE-M3。
重型 overlay 只读挂载 `data/models/multilingual-e5-small` 到容器 `/data/model`，该目录不入库，
全新克隆必须按根 README 先下载模型。基础 Compose 则使用命名卷 `tei-cache:/data` 和
`TEI_MODEL`，两者不是同一种加载方式。

**本网络直连 `huggingface.co` 曾实测超时**，模型下载和 RAGFlow 的 DeepDoc/分词器下载使用：

```yaml
environment:
  HF_ENDPOINT: https://hf-mirror.com   # 本机历史实测可达，新环境仍需重新验证
```

基础 Compose 尚未给 TEI/RAGFlow 完整注入上述模型仓配置；不能把重型 overlay 的实测结果
直接套到基础编排。

### 9.1.4 镜像从哪里来（registry 镜像加速）

**本网络直连 Docker Hub 不可达**（实测 `registry-1.docker.io` 的 `/v2/` 返回 HTTP 000 = 连接失败），
但 `docker pull` 依然可用 —— 因为 Docker daemon 配了 **registry 镜像加速**，
daemon 会自动改从镜像加速站拉取，**pull 命令里不用改任何东西**：

```jsonc
// /etc/docker/daemon.json
{
  "registry-mirrors": [
    "https://docker.m.daocloud.io",
    "https://docker.1panel.live",
    "https://hub.rat.dev"
  ]
}
```

镜像源按顺序回退，实测三者都可达（`/v2/` 返回 401/200/302 均为正常应答，
401 是「需要 token」的正常响应，不是不可达）。

**但有两个组件本来就不在 Docker Hub**，走的是各自的官方仓库，**直连可达、不受镜像加速影响**：

| 组件 | 镜像 | 仓库 | 实测 |
|---|---|---|---|
| TEI | `ghcr.io/huggingface/text-embeddings-inference:cpu-1.8` | GitHub Container Registry | 直连拉取成功 |
| Keycloak | `quay.io/keycloak/keycloak:26.0` | Quay | 直连拉取成功（Docker Hub 无官方镜像） |

**本地构建的镜像**（不重下基础层）：

| 镜像 | 构建方式 |
|---|---|
| `eapheavy/dbgpt:0.8.3-pg` | `FROM eosphorosai/dbgpt:latest` + 装 `psycopg2-binary`，见 `deploy/compose/dbgpt/Dockerfile`；基础层复用，不重下 21GB |
| `eap/agentgateway:1.0.0` 等 | `deploy/docker/*.Dockerfile` |

**结论**：本机 17 个镜像 = Docker Hub 系（走镜像加速）+ ghcr.io/quay.io（直连）+ 2 个本地构建。
换机器时只需确认 `/etc/docker/daemon.json` 的 `registry-mirrors` 一致，其余命令不变。

> Harbor 镜像获取问题已通过官方离线安装包解决，完整安装与验收流程见 [docs/harbor.md](harbor.md)。
> Helm 中的 Harbor 清单仍可按需启用，默认关闭。

### 9.1.5 Harbor 离线镜像仓的落地路径

上面说的「镜像拉不到」，已经用**官方离线安装包**解决了 ——
它内含全部镜像 tar，`docker load` 之后完全离线运行，恰好就是方案里
「内网环境必需 / 离线镜像仓」的形态本身。完整说明见 **[docs/harbor.md](harbor.md)**。

```bash
# 1) 下载并校验（748 MB，分块+断点续传，sha256 取自 GitHub API）
python3 scripts/download_harbor.py /tmp/harbor-offline-installer.tgz v2.15.5 \
  --workers 8 --chunk-mib 8

# 2) 部署（自动完成：hosts 别名 → 解包 → docker load → prepare → 编排改造 → 权限 → up）
./scripts/start-harbor.sh start

# 3) 验收（21 项，含真实 push + 删除 + pull 拉回）
./scripts/verify-harbor.sh
```

关键点：

- **hostname 不能是 `127.0.0.1`** —— Harbor 的 prepare 硬性拒绝（字面量校验）。
  用本机别名 `harbor.eap.local → 127.0.0.1`（`scripts/setup-harbor-hosts.sh`），
  因为 Docker 默认 insecure registries 含 `127.0.0.0/8`，
  HTTP 推送**不需要改 daemon 配置、不需要重启 dockerd**。
- **prepare 以 root 生成配置、容器以 uid 10000/999 运行** —— 必须修权限，否则
  `permission denied`。
- **校验镜像一致性要比 RootFS 层指纹，不能比 image ID** ——
  本机 Docker 用 containerd 镜像存储，ID 是 manifest digest，
  而 Harbor 会把 OCI manifest 转成 Docker v2 schema2，digest 必变但内容不变。

### 9.1.6 数据库实例盘点（别被「装了三个 PG」吓到）

本机一共 3 个 PostgreSQL + 1 个 MySQL + 3 个 Redis，各有明确归属：

| 实例 | 内存 | 服务的库 | 能删吗 |
|---|---|---|---|
| `eap-postgres` | 22 MiB | `eap`（平台元数据，10 张表） | ❌ 平台自己要用 |
| `eapheavy-postgres` | 57 MiB | `langfuse`（49 表）+ `dbgpt`（63 表） | 🟡 可并入平台 PG（同实例分库） |
| `eapheavy-harbor-db` | ~50 MiB | `registry`（Harbor 自己的库） | ❌ 建议独立 |
| `eapheavy-mysql` | **402 MiB** | `rag_flow`（RAGFlow 元数据） | ❌ **RAGFlow 上游只支持 MySQL** |
| `eap-redis` / `eapheavy-redis` / `eapheavy-harbor-redis` | 3.5 / 6 / 3.9 MiB | 平台缓存 / Langfuse+DB-GPT / Harbor | 🟡 可并 |

两点容易踩的：

- **Keycloak 不占 PG** —— 它没配 `KC_DB`，用的是内置 H2 文件库
  （`/opt/keycloak/data/h2`）。别把它算进 PG 的账上。
- **重型栈 PG 的 `POSTGRES_DB` 必须设成 `postgres`** —— 基础 compose 的默认值是 `eap`，
  重型 overlay 只覆盖了容器名和端口，会继承这个默认值，于是初始化时白建一个
  **0 张表**的 `eap` 库（实测 7.6 MB，纯属误导，已 DROP）。
  postgres 官方 entrypoint 遇 `POSTGRES_DB=postgres` 会**跳过建库**，所以直接用它。

### 9.1.7 残留清理清单

| 残留 | 性质 | 处理 |
|---|---|---|
| `eapheavy-postgres` 里的 `eap` 空库 | 初始化误建，0 张表 | 已 DROP，并把 `POSTGRES_DB` 改成 `postgres` 防复发 |
| `eapheavy_platform-data` 孤儿卷 | **完全为空**，无容器引用 | `docker volume rm eapheavy_platform-data`（受权限门限制需人工执行） |
| `eapheavy-envoy` 容器 | 从未启动，且**端口会与 `eap-envoy` 冲突** | 已移除容器；编排里把它的端口右移到 15010/15011/9911 |
| `eapheavy-minio-init` | 一次性 init 任务，退出码 0 | 正常保留（compose 每次 up 会重跑） |

### 9.1.8 版本控制策略（什么进库、什么不进）

**入库（191 个文件）**：

| 类别 | 位置 | 说明 |
|---|---|---|
| 平台源码 | `packages/*/src/**`、`apps/webui/src/**` | TypeScript / React 源码 |
| 构建与测试配置 | `package.json`、`tsconfig*.json`、`vitest.config.ts` | 含 `package-lock.json`（锁依赖版本） |
| 编排 | `deploy/compose/*.yml`、`deploy/helm/**`、`deploy/docker/*.Dockerfile` | 唯一的部署事实源 |
| 脚本 | `scripts/**` | 启停 / 验收 / 补丁 / 运维工具 |
| 验收用例 | `tests/**` | Vitest 单元/接口回归 + 各验收脚本（数量以当前测试输出为准） |
| 文档 | `docs/**`、`README.md` | 设计与运维文档 |
| 需求源文档 | `企业级 AI Agent 平台建设方案.pdf` | **建议入库** —— 代码里大量引用「方案 8.3 / 9.3」等条目，缺了它注释就断链 |
| 配置模板 | `.env.example`、`deploy/compose/.env.example` | 无真实值的模板 |
| Keycloak realm | `deploy/compose/keycloak/realm-eap.json` | 配置基线；**不含固定口令**（用 `${EAP_*_PASSWORD}` 占位，导入时由容器环境变量替换），见该目录 README |

**不入库**：

| 类别 | 忽略规则 | 原因 |
|---|---|---|
| 运行时数据 | `data/` | 含 748 MB Harbor 离线包、449 MB 模型权重、SQLite 库、Harbor 的 blob 存储 |
| 依赖与产物 | `node_modules/`、`dist/`、`*.tsbuildinfo` | 可再生 |
| **TLS 私钥** | `deploy/compose/envoy/certs/*.{key,crt}` | **私钥严禁入库**；`generate-certs.sh` 可再生，`start-infra.sh` 会在缺失时自动生成 |
| 真实配置 | `.env`、`deploy/compose/.env` | 含真实口令与 issuer 列表 |
| Python 字节码 | `__pycache__/`、`*.py[cod]` | 编译产物 |
| 浏览器共享库 | `.cache/` | 从容器借出的 Chromium 运行库 |
| 日志 | `*.log` | — |

### 9.1.8.1 凭据处理纪律（写脚本与文档时必须遵守）

1. **仓库不保存明文口令。** realm、文档、验收脚本里一律用 `${EAP_*_PASSWORD}` 占位或
   从环境变量取。写死一个 demo 口令等于把一套可登录凭据公开发布。
2. **口令走本机文件路径，不要在会话里回显。** 真实值只允许出现在
   `.env` / `deploy/compose/.env`（均不入库）与进程环境里；
   JS 脚本统一走 `scripts/demo-credentials.mjs`，Shell 通过 `demo-credentials.sh` 复用同一实现，
   Python/RAGFlow 脚本采用相同口径（取值顺序：进程环境 → `deploy/compose/.env` → 根 `.env` → 报错）；
   空值视为未配置并继续回落。Keycloak 管理脚本另有 `scripts/keycloak-admin.py` 的同名口径。
3. **一次性口令只打印一次。** `sync-users` / `reset-password` 生成随机口令时
   只在终端打印这一次，不写日志、不写文件、不进版本库 —— 丢了就重新生成。
4. **变量名跟账号走。** 口令变量名统一为 `<用户名大写>_PASSWORD`
   （`eap-manager` → `EAP_MANAGER_PASSWORD`），换账号不用改脚本。
5. **全局口令变量必须限定归属账号。** 旧变量 `KC_PWD` 是「一个账号一个口令」时代的产物，
   本身不跟账号走：把它套到另一个账号上会得到「用户名对、口令错」的认证失败，
   而且报错完全指不到真因。因此它**只对归属主账号认领**；要给别的账号单独换口令，
   用 `KC_PWD_<用户名大写>`（如 `KC_PWD_EAP_ADMIN`）。

   **归属主账号全局唯一**：`KC_USER` 指定，未指定时统一 `eap-admin`。
   JS（`demo-credentials.mjs`）、Shell（`demo-credentials.sh`）、Python（`ragflow-sso.py`）
   三处同一份口径，**脚本不各自决定**「KC_PWD 属于谁」——
   否则同一条命令在不同脚本里会解析到不同账号的口令，排查时根本猜不到它落在谁身上。

   取值顺序（三处一致）：
   `<用户名大写>_PASSWORD` → `KC_PWD_<用户名大写>` → `KC_PWD`（仅归属主账号）；
   同一顺序下先看进程环境、再看 Compose `.env`、最后看根 `.env`。

   **迁移提示**：取不到口令时，错误信息会说明
   「旧变量 KC_PWD 按主账号 `<X>` 解释，对 `<Y>` 不生效；请改用 `<Y>_PASSWORD` 或 `KC_PWD_<Y>`」，
   并列出该账号可用的变量名 —— 不让旧变量「静默不生效」，那才是最难查的一类问题。
   要把旧变量指给别的账号，设 `KC_USER=<账号名>` 即可。

   **例外**：`scripts/keycloak-admin.py` 刻意**不**读 `KC_PWD`。
   `sync-users` 把「进程环境里显式提供的口令」当作**要写入的覆盖值**，
   一个全局旧变量一旦被认作显式口令，就会把用户在 Keycloak 里改过的新口令覆盖回旧值 ——
   那正是上一轮修掉的缺陷。
6. **占位符解析不到就当没有。** 任何 `${VAR}` 取不到值时必须返回「无口令」，
   绝不能把字面量 `"${VAR}"` 当成口令写进系统 —— 那会让账号既登不上、
   也没人知道真实口令是多少。
7. **上线前替换本地开发口令。** `deploy/compose/.env` 与 Helm `values.yaml` 里
   仍是开发用的默认值，换到任何非本机环境前必须替换。

**全新克隆后的初始化顺序**：

以[根 README 的快速开始](../README.md#快速开始)为唯一操作入口。除了复制两份 `.env`，
还必须完成平台配置切换、支撑层密码注入、DB-GPT 镜像构建、TEI 模型下载和 RAGFlow
首次账号初始化；不能只执行三个启动脚本。`start-infra.sh` 缺证书时会自动生成开发证书，
`start-heavy.sh check` 则只检查 realm 的 Web Origin，不是完整部署预检。

> `deploy/helm/values.yaml` 与 `secret.yaml` 里全部是 `CHANGE_ME_*` 占位符 ——
> 这部分与 Keycloak realm 的处理方式**尚未统一**（realm 是明文但已标注），
> 是已知待收敛项。

### 9.1.9 公网访问控制台「页面报错」的根因（安全上下文与 PKCE）

**症状**：公网 `http://<公网IP>:5173` 打开控制台，页面能渲染，但点「使用企业账号登录」
没反应；**本机 `http://127.0.0.1:5173` 一切正常**。外部 HTTP 探测却全部 200 —— 极易误判成宿主转发问题。

**根因**：`crypto.subtle` 只在**安全上下文**可用。浏览器把 `localhost` / `127.0.0.1` 视为可信源，
所以本机有 `crypto.subtle`；公网明文 HTTP 的非本机来源 `isSecureContext=false`，
`crypto.subtle` 是 `undefined`。PKCE 的 S256 挑战需要 SHA-256，原实现直接调
`crypto.subtle.digest` → `TypeError` → 授权跳转根本没发生。

**修复**：`apps/webui/src/sha256.ts` 提供纯 JS SHA-256（FIPS 180-4，无外部依赖），
`oidc.ts` 改为「优先原生、没有则兜底」。

**改动文件**：`apps/webui/src/sha256.ts`（新增）、`apps/webui/src/oidc.ts`、
`packages/gateway/src/routes/auth.ts`、`tests/sha256.test.ts`（新增）、
`scripts/verify-secure-context-pkce.mjs`（新增）。

**顺带修正**：网关 `/v1/auth/config` 的 `issuer` 原先取白名单第一项（`127.0.0.1`），
现改为按请求 Host 解析 —— 公网访问返回公网 issuer，本机返回本机 issuer，
与 Keycloak 按 Host 生成 `iss` 的行为一致（此前控制台登录页对外网用户显示
「当前身份源：http://127.0.0.1:8082/...」，属显示错误，不影响验签）。

**历史验收**：单测 142/142（含 4 项 SHA-256 与 Node 原生逐字节比对；该轮之后又增加 AG-UI 端点测试，最新总数以 `npm test` 输出为准）· e2e 40/40 ·
verify-heavy 59/59 · verify-harbor 21/21 · 控制台登录 21/21（本机与公网各一轮）·
非安全上下文 PKCE 回归 5/5。

> 遗留建议：明文 HTTP 下令牌与 Cookie 在链路上是明文，这是**传输层**问题。
> 生产环境应在宿主机为控制台配置 HTTPS 终止（本次修复只保证功能可用，不解决传输安全）。

### 9.1.10 控制台改版：AG-UI 标准事件流

**背景**：控制台原先用私有协议（`POST /api/chat` 一次性返回），无法做流式输出；
本轮改版引入 [AG-UI 协议](https://github.com/ag-ui-protocol/ag-ui)，前后端都按标准事件流对接。

**改了什么**：

| 层 | 改动 | 文件 |
|---|---|---|
| Provider | `OpenAIAdapter` / `AnthropicAdapter` 增加**可选**的 `chatStream()`，真实 SSE 解析 | `packages/gateway/src/llm/providers.ts` |
| 路由 | `router.chat()` 增加**可选**第三参 `onContentDelta`；传回调走流式，不传行为完全不变 | `packages/gateway/src/llm/router.ts` |
| 网关路由 | `stream:true` 分支改为**延迟发 SSE 头**（首个增量才发），预算 / 护栏 / 出网拒绝等前置错误仍返回正确 HTTP 状态码 | `packages/gateway/src/routes/chat.ts` |
| Agent 内核 | `GatewayClient.streamChat()`、`AgentRuntime.runStream()`（与 `run()` 共用同一套 ReAct 循环） | `packages/agent-core/src/gateway-client.ts`、`runtime.ts` |
| AG-UI 端点 | `POST /ag-ui` —— 运行事件映射成 AG-UI 标准事件 | `packages/agent-core/src/agui.ts`（新增） |
| 前端 | assistant-ui 线程 UI + 标准 `HttpAgent` 直连 `/ag-ui` | `apps/webui/src/api/agui.ts`、`runtime/AgentRuntimeProvider.tsx`、`pages/ChatPage.tsx` |

**为什么流式改造是低风险的**：provider 与 router 的新能力都是**可选**的，
不传回调时行为与改造前逐字节一致 —— 既有 161 项单测、40 项 e2e、21 项登录验收零影响。

**关键设计决策**：

1. **不引入 Python 后端**：不并存两套运行时，治理链（预算 / 护栏 / 脱敏 / 审计 / HITL）全部保留。
2. **HITL 沿用跨用户 DB 审批单**：官方 scaffold 的「同请求 interrupt→resume」模型不适用于
   跨用户审批场景；改为 `CUSTOM` 事件 `eap.approval_pending` / `eap.approval_decided`，
   SSE 连接在等待审批期间保持打开（上限 `AGENT_APPROVAL_TIMEOUT_MS`，默认 300 秒）。
3. **会话 id 由客户端生成**：`threadId` 即平台 `sessionId`，服务端按需创建；
   已存在则沿用，跨租户访问返回 403。

**踩过的坑**：

- **工具被否决后必须回结果事件**：HITL 驳回/超时后若不发 `TOOL_CALL_RESULT`，
  前端会一直挂在「等待工具返回」态（`react-ag-ui` 在 `RUN_FINISHED` 时按未收口工具判定 `requires-action`）。
  现已在 `runtime.ts` 的驳回分支补发 `tool_result`（`ok: false`）。
- **每个工具调用都要有结果**：否则整轮消息状态不完整。

**验收**：单测 19/19（`tests/agui.test.ts`）· 浏览器端到端 17/17（`scripts/verify-console-stream.mjs`，
含公网地址一轮）· 登录 21/21（本机与公网）· e2e 40/40。

### 9.1.11 控制台「知识库」页 + RAGFlow 访问路径

**背景**：此前平台真正的业务知识（主库 `knowledge_docs` 表）**只有 MCP 工具能访问**，
控制台上完全看不到；RAGFlow 组件的 Web 界面又是坏的（返回 nginx 默认欢迎页），
于是「知识数据怎么看」在两个方向上都是盲区。

#### (1) RAGFlow Web 界面修复

`infiniflow/ragflow:v0.22.1` 镜像里的 `/etc/nginx/` 是 Debian 默认站点
（`conf.d/` 为空、`sites-enabled/default` 的 root 指向 `/var/www/html`），
前端产物却完整躺在 `/ragflow/web/dist` 里 —— 于是容器内 80 端口返回的是
"Welcome to nginx!" 而不是 RAGFlow 界面。

修法：以只读挂载补齐官方 `docker/nginx/{nginx.conf,ragflow.conf,proxy.conf}` 三份配置
（`deploy/compose/ragflow/nginx/`），覆盖掉 Debian 默认站点。8080/9380/9901 等端口
仍只绑 127.0.0.1，对外只开 8095。

#### (2) 公网开放 8095 的配套收口

Web 界面放到公网意味着任何人都能调 `POST /v1/user/register` 建号占用解析与模型资源。
因此：

- `REGISTER_ENABLED=0`（compose 环境变量）—— 关闭自注册，只保留固定账号
  `eap-admin@eap.local`（口令本地设置，本文不列出）；
- VM 侧加了 8095 的 `nat/PREROUTING` DNAT 规则（与 5173/8080/8082 同款，
  由 `scripts/setup-localnet-dnat.sh` 生成并持久化到 `/etc/iptables/rules.v4`）；
- **宿主机侧仍需管理员加一条转发**（宿主机是 OpenWrt，只有 LuCI/telnet 入口，
  没有 SSH，VM 侧改不了）—— 操作清单见 `docs/host-handoff.md` 的「0.5 如果宿主机是 OpenWrt」。

#### (3) RAGFlow 里的垃圾数据清理与「不再产生垃圾」

历史遗留：旧版验收脚本每跑一次就注册一个随机用户 + 建一个同名知识库，
库里堆了 **60 个测试用户 / 49 个同名知识库**，在 RAGFlow 界面上完全没法看。

- 清理脚本 `scripts/cleanup-ragflow-testdata.py` —— 走 SDK API 删知识库
  （让 RAGFlow 自己清 MinIO 对象与 Infinity 向量，不留孤儿），再用 SQL 清 user/tenant 残留；
- 验收脚本 `scripts/verify-ragflow.py` 改为**固定账号 + 复用知识库**（每次先清空旧文档再上传），
  不再产生新用户与新知识库。

> 顺带修掉一个长期 bug：SDK 的 `GET /api/v1/datasets` 返回的 `data` 是**数组**，
> 旧脚本按对象解析（`data.datasets`），因空数组恰好为 falsy 而一直没报错，
> 结果「复用知识库」从未真正生效过。

#### (4) 控制台「知识库」页

网关新增 `/v1/knowledge/*`（见 `docs/api.md` 1.8 节），控制台新增页签：
列表 + 详情 + **检索测试** + 增删改。

- 可见性口径：**密级优先**（密级高于本人密级的文档，管理员也不可见）+ 部门隔离 + 跨租户隔离；
- 写操作**审批制**：POST / DELETE 只返回 `202 + approvalId`，由另一位有审批权限的人
  在「审批中心」通过后，网关才回放 `knowledge.upsert_document` / `knowledge.delete_document` 真正落库；
- 检索测试走与 Agent **完全相同**的检索链路，并显示实际引擎（`infinity` / `local-bm25`），
  用来验证文档是否真能被 Agent 召回。

**验收**：单测 16/16（`tests/knowledge-api.test.ts`）+ 2/2（`tests/mcp-ctx-passthrough.test.ts`）
· 浏览器端到端 20/20（`scripts/verify-console-knowledge.mjs`）。

#### (5) 顺带修掉的三处真实缺陷

排查知识库可见性时暴露出来的、与知识库直接相关的三个问题：

| 缺陷 | 现象 | 根因 | 修法 |
|---|---|---|---|
| **Infinity 向量维度错配** | 检索一直退化为本地 BM25，向量召回从未真正工作，但界面无任何异常 | 表是旧维度（4）建出来的；Infinity 的 `create_option: ignore_if_exists` 对**已存在表**不纠正列类型（实测：先以 `vector,4,float` 建表、再以 `vector,384,float` 同名建表，列类型仍停在 `Embedding(float,4)`），而 `init()` 从不校验维度 | `init()` 主动读表的实际列维度，不一致就 `recreateTable()` 重建；`upsert()` 补上「表存在但无向量列」的自愈分支 |
| **写入不带向量** | 新写入的文档永远召不回来（全文能命中，掩盖了问题） | `knowledge.upsert_document` 调 `infinity.upsert()` 时没传 embedding | 写入前用 TEI 计算向量并带 `passage:` 前缀（查询侧是 `query:`） |
| **MCP schema 剥掉 `__ctx`** | 「召回前过滤」实际按**固定默认身份**（t-default / dept-general / internal / anonymous）执行，部门与密级隔离形同虚设 | MCP SDK 调用前按 `inputSchema` 做 zod 校验，而 zod 对未声明的键默认 **strip**；网关注入的 `__ctx` 被删掉了 | `registerTools` 统一把入参 schema 包成 `z.object(...).passthrough()`；`ctxFrom` 拿不到 `__ctx` 时按**最小权限**兜底（查不到任何文档）并打 warn |

第三条尤其值得记：它让「过滤看起来生效、实际按固定身份过滤」，
任何基于部门/密级的越权判断都会被架空。回归守卫见 `tests/mcp-ctx-passthrough.test.ts`
（该测试在关闭 passthrough 后确实会失败）。

#### (6) 验收脚本污染生产检索表（第四处真实缺陷）

上面第 (5) 条把「维度自愈」修好后，自愈本身又暴露出第二个问题：
`recreateTable()` 走的是 **DELETE + CREATE**，表内数据会被整体清空。
而 `scripts/verify-infinity.ts` 当时直接在**生产库表**上跑，还用 `dimensions: 4`
（为了写 4 维测试向量）。于是：

1. 脚本 `init()` 读到生产表是 384 维，与配置的 4 不一致 → 触发自愈重建；
2. 生产表被 DELETE + CREATE 成 **4 维**；
3. 原有 4 条知识库向量**全部清空**。

后果：后续 dense 检索报 `Query embedding with dimension: 384 which doesn't not
matched with 4`，而 `search()` 会吞掉异常返回 []，平台**静默降级**成本地 BM25。
界面无任何报错，唯一的线索是控制台「检索测试」里的引擎从 `infinity` 变成了
`local-bm25` —— 而检索**照样能出结果**（BM25 全文命中），看起来一切正常。

修法（三层，缺一层都可能再次静默丢数据）：

| 层次 | 改动 | 作用 |
|---|---|---|
| 根因 | `scripts/verify-infinity.ts` 改用独立库表（`eap_kb_verify` / `verify_infinity_chunks`），库表与生产值相同时**拒绝执行**；结束时删除整个验收库 | 验收脚本不再可能碰到生产表 |
| 防御 | `InfinityClient` 新增 `onRebuild` 回调：重建成功后必须回调，让调用方重新灌数据；并加**重建重入保护**（重建 → 灌数据 → 又触发重建 会死循环） | 重建不再静默丢数据 |
| 接线 | mcp-hub 把全量同步（TEI 重算向量 + 全量 upsert）挂到 `onRebuild`，并把 `init()` 挪到同步函数定义之后 | init 期间的自愈重建也会立刻回灌 |

顺带修掉一个真实 URL 拼接缺陷：`InfinityClient.url()` 用 `parts.join('/')`，
而库名/表名是不带前导斜杠的变量，拼出来是 `/databases/db//tables/tbl`。
Infinity（oatpp）对此宽容才一直没暴露，严格路由的服务会直接 404。

**回归守卫**：`tests/infinity-rebuild.test.ts` 覆盖维度不符时重建并回灌、
维度一致时不重建、重建重入保护，以及回灌失败后的降级恢复；具体用例数以测试输出为准。

**实测**：跑完验收脚本后生产表维度仍是 `Embedding(float,384)`，
平台检索接口返回 `"engine":"infinity"`，验收库已被自动删除。

#### (7) RAGFlow 接入 MiniMax：走 agentgateway，不直连商业 API

RAGFlow 的「模型提供商」页（`http://<对外地址>:8095/user-setting/model`）默认是
**每个厂商直连自己的 API** —— 那会绕过平台的唯一出口与出网代理（方案 9.3 / 4.4）。
本平台的接法与 DB-GPT 保持一致：**RAGFlow → agentgateway 的 OpenAI 兼容端口 → Envoy → MiniMax**。

> **不要用 RAGFlow 内置的「MiniMax」provider**。三个原因：
> ① 它的 `base_url` 在代码里写死 `https://api.minimax.chat/v1/text/chatcompletion_v2`，
>    UI 不提供改写入口，走它是**容器直连商业 API**；
> ② 它直连的是 MiniMax 开放平台，而本平台的凭证是 Mavis 侧
>    （`agent.minimaxi.com/mavis/api/v1/llm/v1`，Anthropic 协议），**两者不是同一个服务**；
> ③ 它的模型清单只有 `abab5.5s/abab6.5s` 这批旧型号，没有本平台在用的
>    `MiniMax-M3.1-Flash` / `MiniMax-M3` / `MiniMax-M2.7-highspeed`。

**界面填法**（模型提供商 → 添加模型 → 选 `OpenAI-API-Compatible`）：

| 字段 | 值 |
|---|---|
| API Key | `eap-dbgpt-local-key`（根 `.env` 的 `AUTH_SERVICE_TOKENS` 里的服务间静态凭证） |
| Base URL | `http://172.17.0.1:8080/v1` |
| 模型名称 | `smart-model`（或 `reasoning-model` / `fast-model` / `minimax`） |

- **模型名必须是网关的虚拟模型名**。网关按 `smart-model` 解析出
  `MiniMax-M3.1-Flash`（primary）→ `MiniMax-M3` → `DeepSeek-chat` → `gpt-4o` 的 failover 链，
  填真实模型名网关会认不出来。
- **`smart-model` 与 `minimax` 是两个不同的虚拟模型名**，不是同一个模型的两个写法：
  - `smart-model`：主力对话入口，跨厂商 failover（M3.1-Flash → M3 → DeepSeek → gpt-4o）。
  - `minimax`：MiniMax 专属，只降级到 `MiniMax-M3`，不换厂商。
  - 填了网关未注册的模型名 → 网关直接返回 **404「虚拟模型 'X' 不存在或已禁用」**，
    这是模型名拼写/未下发的问题，不是连通性问题。排查先 `GET /v1/models` 看网关当前认哪些名字。
- **Base URL 必须用 `172.17.0.1`，不能用 `host.docker.internal`** ——
  RAGFlow 服务的 compose 里**没有** `extra_hosts: host.docker.internal:host-gateway`
  （只有 DB-GPT 有），用主机名会直接 DNS 失败。`172.17.0.1:8080` 是宿主上的
  回环桥（`scripts/loopback-bridge.ts`），是容器访问宿主服务的既定通道。
- 配好后在「设置默认模型」里把 **LLM 选成 `smart-model`、Embedding 选成 `BAAI/bge-m3`**，
  知识库解析与聊天才会走这条链路。

**接入 MiniMax 公有云（开放平台 `api.minimax.cn`）**

平台默认的 `minimax` 虚拟模型走的是 **Mavis 端点**（`agent.minimaxi.com`，Anthropic 协议，
凭证不在环境变量里）。如果你手上是**开放平台账号**（`api.minimax.cn`，OpenAI 兼容协议），
那是**另一套服务、另一把 key**。按下面三步把它接进网关 —— 仍然走 Envoy 唯一出口，
审计、预算、密级护栏照常生效：

1. **域名白名单**（应用层 + 网络层各一份，缺一不可）：

   ```bash
   # 根 .env —— 网关应用层 assertEgressAllowed()
   EGRESS_ALLOWED_HOSTS=agent.minimaxi.com,api.minimax.cn,api.openai.com,dashscope.aliyuncs.com,api.deepseek.com,open.bigmodel.cn
   # deploy/compose/.env —— Envoy 容器侧 SNI 白名单（同一个域名列表）
   EGRESS_ALLOWED_HOSTS=api.openai.com,dashscope.aliyuncs.com,api.deepseek.com,open.bigmodel.cn,agent.minimaxi.com,api.minimax.cn
   # 白名单是**容器启动时渲染**的，两个 Envoy 都要重建
   cd deploy/compose && docker compose --env-file .env -f docker-compose.yml up -d --force-recreate envoy
   ```

   > 只改一层会被另一层拦掉：网络层没放行时 Envoy 对 CONNECT 直接回 **403**，
   > 网关侧表现为 `fetch failed`（不是 401/403，容易误判成网络故障）。

2. **填公有云 key 并重启网关**（key 只进根 `.env`，不入库）：

   ```bash
   # 根 .env 追加：
   MINIMAX_PUBLIC_BASE_URL=https://api.minimax.cn/v1
   MINIMAX_PUBLIC_API_KEY=<你的开放平台 API Key>

   # 重启网关（读新的环境变量）
   cd /opt/agent && set -a && . ./.env && set +a
   ( setsid npx tsx packages/gateway/src/main.ts >> data/logs/gateway.log 2>&1 < /dev/null & echo $! > data/logs/gateway.pid )
   grep -a "provider minimax-public" data/logs/gateway.log | tail -1
   # 期望：provider 已注册 name=minimax-public protocol=openai
   # 没填 key 时是「provider minimax-public 未配置凭证来源，已跳过」（网关跳过该 provider）
   ```

3. **RAGFlow 侧仍然指网关**，模型名用新的虚拟模型名 `minimax-public`：

   | 字段 | 值 |
   |---|---|
   | API Key | `eap-dbgpt-local-key` |
   | Base URL | `http://172.17.0.1:8080/v1` |
   | 模型名称 | `minimax-public`（真实型号由网关决定：`MiniMax-M3.1-Flash` → `MiniMax-M3`） |

   批量给所有账号配上：`sudo -n python3 scripts/config-ragflow-models.py`
   （脚本检测到根 `.env` 里有 `MINIMAX_PUBLIC_API_KEY` 才会追加这个模型，
   没有 key 时不配，避免把「模型不可用」写进租户配置）。

   > `minimax-public` 可能**已经出现在各租户的模型列表里**（预置条目，
   > `api_base` 仍指网关）—— 预置时没做连通性校验（那时还没有 key），
   > 所以填完 key 后用 `sudo -n python3 scripts/config-ragflow-models.py --refresh-models`
   > 强制重新探测一次，把「配置一致，跳过模型探测」变成真实校验。

> **为什么不能在 RAGFlow 里直填 `https://api.minimax.cn/v1`**：
> ① **公有云不认识 `minimax` 这个名字** —— 它是**网关的虚拟模型别名**，
>    公有云只认真实型号（`MiniMax-M3.1-Flash` / `MiniMax-M3` / `MiniMax-M2.7-highspeed`），
>    直连时必报 `unknown model 'minimax' (2013)`；
> ② 直连会**绕过网关与 Envoy 唯一出口**，丢掉审计、预算计费、密级护栏与 failover，
>    违反方案 9.3 / 4.4 与本节「RAGFlow 接入 MiniMax：走 agentgateway」的既定设计。
>
> 实测（假 key 打真链路）：网关 → Envoy → `api.minimax.cn` 全通，
> Envoy 访问日志留有 `CONNECT authority=api.minimax.cn:443 ... response=200`，
> 网关侧拿到公有云原样返回的 `401 authorized_error` —— 只差真 key。
> 涉密数据调用该模型仍被 `deny-confidential-egress` 拒绝（已实测）。

**接口等价物**（脚本化配置时用；`Authorization` 头带 RAGFlow 的签名令牌，不带 `Bearer `）：

```bash
# ① 取 RAGFlow 令牌（Keycloak SSO；只打印令牌本身，可直接 $(...) 捕获）
# EAP_ADMIN_PASSWORD 由部署方按本地约定提供（本文不列出）
TOKEN=$(sudo -n python3 scripts/ragflow-sso.py token --user eap-admin --password "$EAP_ADMIN_PASSWORD")

# ② 添加模型（字段名是 api_base，不是 base_url）
curl -s -X POST http://127.0.0.1:8095/v1/llm/add_llm \
  -H "Authorization: $TOKEN" -H 'Content-Type: application/json' \
  -d '{"llm_factory":"OpenAI-API-Compatible","api_key":"eap-dbgpt-local-key",
       "llm_name":"smart-model","model_type":"chat","max_tokens":32768,
       "api_base":"http://172.17.0.1:8080/v1"}'
# {"code":0,"data":true,"message":"success"}
```

> 令牌**不带 `Bearer ` 前缀**（RAGFlow 用 itsdangerous 直接解 Authorization 头）；
> `body` 里也不能放 `data` 字段。

**四个实测踩过的坑**：

1. `api_base` 写成 `base_url` → 报 `ValueError('url cannot be None')`。
   `add_llm` 读的是 `api_base`（`llm_app.py`），而 `set_api_key` 那些接口读 `base_url`，两边不统一。
2. 漏 `max_tokens` → 报 `Column 'max_tokens' cannot be null`（`tenant_llm.max_tokens` 非空）。
3. `llm_name` 会被自动追加 `___OpenAI-API` 后缀存库（发请求时再剥掉），
   所以库里是 `smart-model___OpenAI-API`，引用时写
   `smart-model___OpenAI-API@OpenAI-API-Compatible`。
4. `add_llm` **会先发一次真实对话**再落库（"Hello! How are you doing!"），
   所以它同时是连通性校验 —— 返回 `code:0` 就说明网关 → Envoy → MiniMax 全通。

**租户隔离提醒**：RAGFlow 每个用户一个租户。演示知识库（`EAP知识库`）在
`eap-admin@eap.local` 的租户下，而 SSO 账号（`eap-admin@example.com` 等）各有自己的租户，
**跨租户绑不了知识库** —— 要让 SSO 用户用自己的知识库问答，得先在该用户租户下建库。

**验收**：RAGFlow 侧 provider 代码直连实测返回真实回答（差旅住宿标准）；
浏览器在「聊天」页点开助理 → 输入提问 → 拿到 MiniMax 的真实回答，全程无 4xx。

> **只在提问时换模型的办法**（不改助理默认配置，也不新建助理）：
> `POST /v1/conversation/completion` 的请求体里带 `llm_id` 字段即可覆盖本次会话的模型，
> 形如 `{"conversation_id": "...", "llm_id": "minimax___OpenAI-API@OpenAI-API-Compatible",
> "messages": [...]}`。后端会校验该 `llm_id` 属于助理所在租户，校验不过报
> `Cannot use specified model <id>`。这比新建一个助理去试模型轻量得多。
>
> 建会话要用 Web 令牌（`Authorization` 响应头里那串签名），**不能**用 SDK 的
> `Bearer ragflow-xxx`：SDK 的 `POST /api/v1/chats` 建的会话在 `/v1/conversation/completion`
> 里查不到（报 `Conversation not found!`），因为后者要的是绑了 `dialog_id` 的会话。

#### (8) 批量给所有账号配模型：`scripts/config-ragflow-models.py`

RAGFlow 每个用户一个租户，模型是**按租户**配置的，所以每个账号都要配一遍。
脚本一次配齐 5 个账号（4 个 Keycloak SSO 账号 + 1 个本地账号）：

```bash
sudo -n python3 scripts/config-ragflow-models.py                 # 全部账号
sudo -n python3 scripts/config-ragflow-models.py --only eap-ops  # 只配一个；未匹配会报错
sudo -n python3 scripts/config-ragflow-models.py --seed-kb       # 给无库的租户建演示知识库
sudo -n python3 scripts/config-ragflow-models.py --refresh-models # 强制重新探测并更新模型凭证
sudo -n python3 scripts/config-ragflow-models.py --update-assistant # 显式更新已有助理
sudo -n python3 scripts/config-ragflow-models.py --clean-drafts  # 顺手删空草稿助理
```

> 知识库是**按租户**的：SSO 账号各有自己的租户，看不到本地账号的库。
> `--seed-kb` 会给没有知识库的租户建一份 `EAP知识库` 并灌入同一份演示文档
> （所以每个账号都能问出「差旅住宿标准」）。

脚本配置 4 个虚拟模型（`smart-model` / `reasoning-model` / `fast-model` / `minimax`）、补齐默认
LLM 与 Embedding，并创建缺失的「企业知识助手」。具体约束：

- 已存在且 Base URL、类型、上限一致的模型会跳过，不再重复发起真实模型探测；
  修改连接或凭证后才使用 `--refresh-models`，该选项会产生真实商业模型调用。
- LLM 与 Embedding **分别只补空缺**，所有非空的人工选择都会保留；助理也使用实际保留的 LLM。
- 任一模型配置失败会跳过该账号的默认模型与助理配置，最终以非零状态退出。
- 已有同名助理默认完全保留。`--update-assistant` 只更新模板与模型，仍保留原知识库；
  新建助理默认只绑定 `EAP知识库`，没有该库则先建成无库助理。
- 只有显式指定 `--update-assistant --bind-all-kbs` 才会把已有助理改为绑定全部知识库；
  新建时也可单用 `--bind-all-kbs`。使用前须确认这些库都允许经商业模型处理，且 Embedding 一致。

两类登录方式各走各的：SSO 账号走 `/v1/user/login/keycloak` → Keycloak 授权页 →
RAGFlow 回调 `?auth=` 令牌；本地账号 `eap-admin@eap.local` 走 `/v1/user/login`，
口令要用服务端公钥做 RSA PKCS1v1.5 加密（对 base64 后的密码再加密）。

**平台身份边界**：默认共用 `RAGFLOW_GATEWAY_KEY` 只适合本地 POC。RAGFlow 自身的租户隔离
不受影响，但网关会把所有模型调用归为同一个服务身份，无法按真实 RAGFlow 用户区分预算、
策略与审计。需要用户级治理时，在根 `.env` 给各账号配置独立凭证，并在 `AUTH_SERVICE_TOKENS`
中为每个凭证配置对应的角色、租户、部门和密级：

```bash
RAGFLOW_GATEWAY_KEY_EAP_ADMIN=<独立凭证>
RAGFLOW_GATEWAY_KEY_EAP_OPS=<独立凭证>
RAGFLOW_GATEWAY_KEY_EAP_MANAGER=<独立凭证>
RAGFLOW_GATEWAY_KEY_EAP_DEMO=<独立凭证>
RAGFLOW_GATEWAY_KEY_EAP_ADMIN_LOCAL=<独立凭证>
```

脚本同时支持进程环境变量与根 `.env`，因此经 `sudo` 执行也能读取这些配置。变更凭证后
显式执行 `--refresh-models`；否则一致的模型记录会按预期跳过，不会静默轮换密钥。

#### (9) 助理模板的两个硬约束（实测踩坑）

配好模型还不够 —— 助理的 prompt 模板决定**能不能检索到知识库**、**界面能不能提问**。

| 约束 | 现象 | 根因 |
|---|---|---|
| 参数里**只有 `knowledge` 一个** | 界面每条消息都是 `ERROR: Miss parameter: user question` | 用户问题是从 `messages` 里取的，不是参数。RAGFlow 自己的默认模板就是 `parameters:[{key:"knowledge",optional:false}]`。若把问题也声明成参数（key=`user question`），**前端不会在请求体里填这个字段**，后端校验（`dialog_service.py:395`）直接报错 |
| 没绑知识库时不能留 `{knowledge}` | 更新助理被拒：`Please remove {knowledge} in system prompt since no knowledge base / Tavily used here.` | 更新校验：没有 kb_ids 且提示里含 `{knowledge}` 直接拒绝；而非 optional 的参数又必须出现在提示里，于是无库时参数要置空 |

另外两个连带事实：

- **参数里有 `knowledge` 才会走检索**（`dialog_service.chat`：`if "knowledge" in [p["key"] ...]` 才调 retriever），
  少了它就是「绑了库但永远 0 引用」；
- **助理没绑知识库时会走 `chat_solo`**（`chat()` 开头的分支），那条路径**完全不校验参数** ——
  所以「无库助理能聊、有库助理报 Miss parameter」正是这个分叉造成的。

所以脚本按「助理实际绑定的 `kb_ids`」给两套模板：有绑定库 → 参数 `[{knowledge}]`、提示里写
`{knowledge}`；无绑定库 → 参数置空、提示里无任何占位符。

#### (10) 走 API 提问时的请求体

`POST /v1/conversation/completion` 的请求体只需要 `conversation_id` + `messages`，
问题放在 `messages` 的最后一条 user 消息里即可（与官方模板一致）：

```bash
curl -s -X POST http://127.0.0.1:8095/v1/conversation/completion \
  -H "Authorization: $TOKEN" -H 'Content-Type: application/json' \
  -d '{"conversation_id":"<conv_id>",
       "messages":[{"role":"user","content":"差旅住宿标准是多少钱一晚？"}],
       "temperature":0.2,"max_tokens":400}'
```

只有当模板里**自定义了 knowledge 以外的参数**时，才需要在请求体顶层补一个同名字段
（值放顶层，不是放进 messages）—— 否则报 `Miss parameter: <参数名>`。

#### (11) 知识库问答被网关护栏拦下（**这是设计行为，不是配置错**）

本地账号的演示知识库 `EAP知识库` 里那份 `travel_policy.txt` 原本含一句话：

> 保密协议：**涉密**项目的文档仅限项目组内部传阅，不得通过外部邮件或公共网盘传输。

RAGFlow 检索到这段 chunk 后会把它拼进 system 提示，于是整条提示被网关的护栏
判成**涉密**（`guardrails/index.ts` 的 `CONFIDENTIAL_MARKERS` 含 `/涉密/`），
而涉密数据禁止出网调商业模型：

```
**ERROR**: Error code: 400 - {'error': {'message':
 '涉密数据强制本地闭环，禁止出网调用商业模型（见 8.1 数据分级与路由）'}}
```

这正是方案 8.1 的要求（涉密数据强制本地闭环），护栏工作正常。**问题是示例文案踩了自己的雷**
—— 那份演示制度本来是普通的差旅/年假制度，只是末尾带了一句保密条款，整段 chunk 就被判成涉密，
于是「明明绑了知识库，回答却是『知识库中未找到依据』、引用 0 条」。

**已处置**：改掉演示文档的措辞（`scripts/verify-ragflow.py` 的种子与
`scripts/config-ragflow-models.py` 的 `DEMO_DOC` 同步），不再出现机密标记：

> 保密提醒：项目类文档仅限项目组内部传阅，不得通过外部邮件或公共网盘传输。

护栏对**真正的涉密内容仍然生效**（回归实测：提示里含「涉密」二字 → 依旧被拦）。

如果将来接入确实涉密的知识，正确的做法有三条：

1. **知识确实涉密** → 该助理必须用**本地**模型（网关的 `local` / `vllm` / `ollama`
   provider）。当前部署里本地只有 TEI（**仅嵌入，无对话**），所以本地对话闭环
   还差一个可用的本地推理服务 —— 平台目前对涉密对话是「安全但不可用」。
2. **知识并不涉密**（只是示例文案里带了「涉密」二字）→ 调整该文档措辞，
   护栏仍然对真正的涉密内容生效。
3. 知识库按密级拆分：普通制度放可出网的库，涉密制度走本地模型 + 涉密库。

> ⚠️ 写演示/测试数据时避开 `绝密 / 机密 / 涉密 / TOP SECRET / CONFIDENTIAL / 内部 秘密`
> 这几个标记，否则检索链路会被护栏整段拦下，而且现象极具迷惑性
> —— 表现是「检索 0 条、回答『未找到依据』」，而不是一个明确的报错。

#### (12) 模型、厂商与账号 Key 在控制台管理

「模型与路由」仅对 `admin` / `platform-admin` 显示。列表中的「系统缺省」徽标对应
`AGENT_DEFAULT_MODEL`（默认 `smart-model`）；未显式传模型名时，Agent 与网关都使用该虚拟模型。
默认模型不能禁用或删除。更换默认模型时，在根 `.env` 或 Compose 的同名变量中设置目标虚拟模型名；
Helm 使用 `appLayer.agentCore.defaultModel`，模板会同步注入 Agent 与网关。配置变更后重启相关服务。

非默认模型可在列表右侧点「删除」，二次确认后生效并写入审计；仍被租户白名单引用时返回 409，
不会被误删。新增、编辑和启停模型不修改默认模型设置。

独立的「厂商接入与凭证」页面支持两类来源：内置 Provider 沿用环境变量；
自定义 Provider 直接点「新增厂商」，选择 OpenAI / Anthropic 兼容协议，填写 BASE_URL、
认证方式和账号池。保存后适配器热生效，再按账号粘贴 Key；「测试连接」仅请求 `/models`，
不生成内容。公网地址必须 HTTPS，域名还需同步加入部署侧 `EGRESS_ALLOWED_HOSTS` / Envoy
白名单；其他私有协议仍需开发适配器。

##### ① 一次性准备：配主密钥

控制台写入的凭证是**加密落库**的（AES-256-GCM），只有网关进程持有主密钥才能还原：

```bash
# 根 .env（权限 600，已在 .gitignore 里）
# 没配主密钥时控制台写入会被禁用（fail closed），已存凭证降级为不可用
EAP_CREDENTIAL_MASTER_KEY=<openssl rand -hex 32>
```

> ⚠️ 主密钥**只进 `.env`、不进版本库**。换主密钥 = 以前用控制台写入的凭证全部失效
> （会自动回落到环境变量 / OAuth 凭证文件，平台不会因此起不来）。

##### ② 在控制台配 key

浏览器打开控制台 →「管理与运维」→「厂商接入与凭证」。每家厂商卡片展示连接配置及账号池，
每个账号分别显示来源（控制台 / 环境变量 / OAuth 文件 / 未配置）和掩码（`***abcd`）。
管理员按账号粘贴 Key →「保存密钥」，需要时点「测试连接」；非管理员不显示该管理页面。
自定义厂商可编辑、启停和删除；被模型引用的厂商或账号不能删除，避免破坏现有路由。

**改完不用重启网关**：写入时网关当场刷新进程内快照，后续请求立刻用新 key
（多副本部署下最多 30s 内其他副本跟上）。

##### ③ 来源优先级与回落

```
控制台(DB)  >  环境变量  >  OAuth 凭证文件
```

控制台优先，因为它是运维显式表达的「这把 key 现在作数」。
点「删除密钥」会删掉该账号的控制台凭证；存在下级来源时自动回落，没有下级来源时显示为未配置。

##### ④ 命令行等价操作（自动化 / 排障用）

```bash
# 取管理员令牌（Keycloak 真实账号）
# EAP_ADMIN_PASSWORD 由部署方按本地约定提供（本文不列出）
TOKEN=$(curl -s -X POST http://127.0.0.1:8082/realms/enterprise/protocol/openid-connect/token \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  -d 'grant_type=password' -d 'client_id=eap-webui' \
  -d 'username=eap-admin' -d "password=$EAP_ADMIN_PASSWORD" |
  python3 -c 'import sys,json;print(json.load(sys.stdin)["access_token"])')

# 读凭证视图（只含掩码）
curl -s http://127.0.0.1:8080/v1/admin/providers -H "Authorization: Bearer $TOKEN"

# 写 key（立刻生效）
curl -s -X PUT http://127.0.0.1:8080/v1/admin/providers/minimax-public \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"apiKey":"sk-xxx"}'

# 删除（回落到环境变量 / OAuth 凭证文件）
curl -s -X DELETE http://127.0.0.1:8080/v1/admin/providers/minimax-public \
  -H "Authorization: Bearer $TOKEN"
```

##### ⑤ 验收

```bash
bash scripts/verify-provider-credentials.sh
```

覆盖 17 项：掩码不回传明文、普通用户只读、管理员能写、**不重启即生效**、
库里是密文、审计里只有掩码、删除后回落。

##### ⑥ 边界说明（这几条是刻意设计的，别绕过去）

- **地址（BASE_URL）不在控制台改**：地址决定请求发往哪个厂商域名，改地址要同步改
  Envoy 的 SNI 出网白名单并重建 Envoy（见 `docs/egress-proxy.md`），那是变更不是配置。
- **主密钥没配就禁写**：宁可写不进去，也不要明文落库。
- **审计只记掩码**：`provider.credential.set` / `.delete` 事件里没有明文 key。
- **组件边界不变**：厂商 key 仍然只有网关进程可见；
  RAGFlow / DB-GPT 一律拿网关的服务间令牌，业务组件依旧拿不到厂商 key（见 4.4 / 8.5）。


## 9.2 部署形态

| 阶段 | 形态 | 本项目对应 |
|---|---|---|
| POC | 单机 Docker Compose | 完整实测为 `docker-compose.yml` + 重型 overlay 承载依赖、宿主脚本运行平台；基础 Compose 仅为编排基线 |
| 生产 | K8s（或 K3s）+ Helm，组件按层分 namespace | `deploy/helm/` |
| 离线环境 | Harbor 镜像仓 + 内网 TEI 模型仓 | `deploy/helm/templates/harbor.yaml` + `deploy/compose/README.md` |

配置纳管到企业现有 Git 仓库，不建独立 GitOps 流水线（方案 3.2 排除 ArgoCD + Gitea）。
发布手动执行 `helm upgrade` / `compose` 重启，变更记录写文档，回滚保留上一版 values。

## 9.3 网络要求

```
内网互通：AgentScope ↔ agentgateway ↔ RAGFlow/Infinity/DB-GPT/TEI ↔ 数据源
出网白名单：各商业 API 域名（经出网代理）
禁止：业务组件直连商业 API（必须过网关 + 代理）
```

本项目在网关内实现了 `assertEgressAllowed()`，从代码层保证「业务组件直连商业 API」不可能发生 ——
Agent Core 与 MCP Hub 的出网代码路径只有经网关一条。

## 9.4 关键部署参数

| 组件 | 参数 |
|---|---|
| RAGFlow | `docker/.env` 中 `DOC_ENGINE=infinity`；Infinity 数据目录挂载持久卷 |
| PG | 3 副本 + 流复制（生产） |
| agentgateway | 2 副本 + PDB；Gateway API CRD v1.5（K8s 模式） |
| MinIO | 开启版本化 |
| 网关 | 内置 metrics 端点（`GET /metrics`），不建常驻监控栈 |

### 凭证主密钥轮换（Batch 2 / C3）

**什么时候做**：定期轮换，或怀疑密钥泄露。
**前提**：先确认备份策略 —— 备份里可能还有用旧密钥加密的快照（见第 6 步）。

**六步，顺序不能换**：

```bash
# ── ① 旧密钥落文件（0600）。用 printf 而不是 echo —— echo 会多一个换行，
#      而密钥末尾的换行会被判为「形态不合格」并拒绝启动（这是故意的：
#      trim 掉会让派生出的密钥变化，存量密文就报废了）。
printf '%s' "$OLD_MASTER_KEY" > /etc/eap/credential-master-old.key
chmod 600 /etc/eap/credential-master-old.key

# ── ② 新密钥落文件（0600）
printf '%s' "$NEW_MASTER_KEY" > /etc/eap/credential-master.key
chmod 600 /etc/eap/credential-master.key

# ── ③ 配置：把旧密钥挂进「历史密钥」，新密钥作为当前密钥
#    EAP_CREDENTIAL_MASTER_KEY_FILE=/etc/eap/credential-master.key
#    EAP_CREDENTIAL_PREVIOUS_KEY_FILES=/etc/eap/credential-master-old.key

# ── ④ 重启网关。新写入用新密钥（v2），旧密文照读（v1/v2 双读）。
#    这一步之后平台是**可用的** —— 轮换没有停机窗口。

# ── ⑤ 试运行（只看不动）
npx tsx scripts/rotate-master-key.ts --to-file /etc/eap/credential-master.key \
  --from-file /etc/eap/credential-master-old.key --dry-run

# ── ⑥ 真正执行。解不开的行会被跳过并逐行报告，**绝不覆盖**。
npx tsx scripts/rotate-master-key.ts --to-file /etc/eap/credential-master.key \
  --from-file /etc/eap/credential-master-old.key
```

**退出码**：0 = 全部迁完或已迁过；**2 = 有行没迁成**（看逐行报告，别忽略）；
1 = 命令本身出错。

**旧密钥什么时候退役**：**备份恢复窗口到期之后**，不是「迁完就删」。
备份里可能还有用旧密钥加密的快照 —— 提前删掉密钥，那些备份就再也解不开了。

**排查**：

| 现象 | 原因 |
|---|---|
| **对话页**发消息报 **403 `deny-confidential-egress`**（「涉密数据禁止通过商业模型出网」） | 登录账号的 `sensitivity` 是 **`confidential`** ⇒ 只能走**本地**推理目标；而本地演示栈里**所有对话模型的目标都是商业 API**（`minimax` / `qwen` / `deepseek` / `openai`），唯一的本地目标 `embedding-model` 是**嵌入模型、不能对话** ⇒ 必然被拒。**这是门控在正常工作**，不是缺陷。解法：① 把该账号的 `sensitivity` 调成 `internal`（Keycloak 用户属性，改动可逆）；② 或给它配一个**有本地对话目标**的模型（`local` / `vllm` / `ollama`）；③ 或用**非涉密**账号登录 |
| 启动报 `ambiguous_source` | `EAP_CREDENTIAL_MASTER_KEY` / `EAP_CREDENTIAL_MASTER_KEY_FILE` / `EAP_CREDENTIAL_MASTER_KEY_SECRET` **配了不止一处** —— 只留一处 |
| 启动报「无权读取 Kubernetes Secret」（HTTP 403） | 网关的 ServiceAccount 没有该 Secret 的读权限 —— 用 helm 时给 `secrets.credentialMasterKey.existingSecret` 指向已存在的 Secret（chart 会建最小 Role） |
| 启动报「Kubernetes Secret 不存在」（HTTP 404） | 引用的 `<ns>/<name>` 不存在，或 Secret 在**别的 namespace** |
| 启动报 `file_permissions_too_open` | 密钥文件权限不是 0600 → `chmod 600` |
| 启动报 `leading_or_trailing_whitespace` | 文件末尾多一个换行 → 用 `printf '%s'` 重写 |
| 启动报 `invisible_characters` | 文件里混进了 BOM / 零宽字符 → 重新写文件 |
| 控制台写入 503 | 主密钥不可用 → 看就绪报告里的**原因类别**（不泄露密钥本身） |
| 轮换报告里有 `undecryptable` | 那一行用的钥匙既不是旧钥也不是新钥 —— **保留原样**，从备份恢复后人工处理 |

### 内部 MCP 与 DB-GPT 的身份断言

生产环境通过 `EAP_ENVIRONMENT=production` 强制启用内部断言；网关、MCP Hub 和
DB-GPT 缺少有效密钥都会拒绝启动。本地不配置时保留明文信任域，仅限隔离开发环境。

```bash
# 1. 在宿主机生成权限受限的密钥文件；密钥值不进入仓库或命令行历史
install -d -m 700 /etc/eap
umask 077
jq -n --arg k "$(openssl rand -base64 48)" \
  '{ "eap-internal-mcp": $k }' > /etc/eap/mcp-internal-keys.json
chmod 600 /etc/eap/mcp-internal-keys.json

# 2. 在部署 env 中设置宿主文件路径（不是容器内路径）
# MCP_INTERNAL_ASSERTION_KEYS_FILE=/etc/eap/mcp-internal-keys.json
# EAP_ENVIRONMENT=production

# 3. Compose 启动或重建相关服务
./scripts/start-heavy.sh start agentgateway agent-core mcp-hub db-gpt
```

Compose 把同一个宿主文件只读挂载到四个服务的
`/run/eap/mcp-internal-keys.json`；`create_host_path=false`，路径不存在时直接报错，
不会创建同名目录。宿主进程模式则由各进程直接读取该变量指向的文件，修改后运行
`./scripts/start-all.sh` 重新加载。

断言必须具备正确的 `iss / aud / iat / exp / jti` 且未过期；`iat` 明显晚于当前时间
（超过 **60 秒**时钟容差）也按「尚未生效」拒绝 —— 该容差是**两侧共用**的常量
（TS: `MCP_ASSERTION_CLOCK_SKEW_SECONDS`、DB-GPT 适配器同值），
两边各写各的就会出现「同一枚断言一边能过、另一边过不了」。内部 TypeScript MCP 使用
平台元数据存储原子占用 `jti`；DB-GPT 使用持久卷中的 SQLite
`/app/data/mcp_assertion_jti.db`。同一断言第二次调用会被拒绝，防重放状态不可用也失败关闭。
轮换密钥时保持文件格式与 0600 权限，四方必须一起更新；多副本需要共享同一份密钥与防重放状态。
DB-GPT 的 SQLite 防重放按**单副本**交付，扩多副本前必须改用共享原子存储，不能各自使用本地数据库。

### 外部 MCP 的可验证身份与出网治理（Batch 2 / C4）

**默认关**：`MCP_EXTERNAL_SERVERS` 为空时，平台行为与 C4 之前**完全一致**（零影响）。
下面四步是「要接一个外部 MCP」时的完整操作。

#### 1) 给外部 MCP 申请一把独立密钥

每个外部 MCP **一把独立密钥**（对称，HS256）。
对方拿这把密钥验我们的断言；我们用它签发给对方的断言。

```bash
# 用 openssl 生成 32 字节随机串（**不要**用可预测的口令）
umask 077
openssl rand -base64 48 | tr -d '\n' > /tmp/partner-a.key
wc -c /tmp/partner-a.key     # 应 ≥ 32 字节
```

#### 2) 写断言密钥文件（权限必须 0600）

文件是 JSON：`{ "<serverId>": "<密钥原文>" }`。
**一个字节都不改** —— 密钥原样写，不要加引号外的空白、不要换行。

```bash
install -m 600 /dev/null /etc/eap/mcp-external-keys.json
# 用 jq 写，避免手工引号错误；jq -n 不带尾随换行
jq -n --arg k "$(cat /tmp/partner-a.key)" '{ "partner-a": $k }' > /etc/eap/mcp-external-keys.json
chmod 600 /etc/eap/mcp-external-keys.json
ls -l /etc/eap/mcp-external-keys.json    # 必须是 -rw-------（0600）
```

> 密钥值过短（< 32 字符）、带首尾空白或含不可见字符 → **启动失败**，报 `assertion_keys_unreadable`。
> 形态校验复用凭证主密钥的规则，不另立一套。

#### 3) 配外部 MCP 与主机白名单

```bash
export MCP_EXTERNAL_SERVERS='partner-a=https://mcp.partner-a.example/mcp'
export MCP_EXTERNAL_ASSERTION_KEYS_FILE=/etc/eap/mcp-external-keys.json
export MCP_EXTERNAL_ALLOWED_HOSTS='partner-a.example'
export MCP_ASSERTION_TTL_SECONDS=60
```

三条硬要求，**任一不满足就启动失败**：

| 要求 | 不满足时的现象 |
|---|---|
| 必须是 **https**（环回地址本机实测除外） | `insecure_scheme` |
| 主机必须在 `MCP_EXTERNAL_ALLOWED_HOSTS` 里（**白名单为空 = 拒绝一切**） | `host_not_allowed` |
| 必须配了 `MCP_EXTERNAL_ASSERTION_KEYS_FILE` 且含该 serverId | `missing_assertion_key` |

另两条：`MCP_EXTERNAL_SERVERS` 与 `MCP_SERVERS` **同名** → `conflicts_with_internal`；
同一个 serverId 配两次 → `duplicate_server_id`。

#### 4) 对方侧怎么接

对方是本平台部署的 MCP Server：直接用 `startMcpHttpServer({ assertion: { secret, audience } })`，
平台会校验断言并**覆盖** `__ctx`（客户端伪造的明文身份一律作废）。

对方是第三方实现：用 `verifyMcpAssertion(token, { audience, secret, replayGuard })` 校验，
校验通过后**自己**把身份写进自己的上下文。
**平台不强制对方校验** —— 平台能保证的是「不向对方发明文 `__ctx`」。

#### 排查表

| 现象 | 原因与处理 |
|---|---|
| 启动报 `insecure_scheme` | 外部 MCP 用了 http（环回除外）→ 改 https |
| 启动报 `host_not_allowed` | 主机不在白名单 → 加进 `MCP_EXTERNAL_ALLOWED_HOSTS` |
| 启动报 `missing_assertion_key` | 密钥文件里没有该 serverId → 补 |
| 启动报 `assertion_keys_unreadable` | 文件不是 JSON / 权限不是 0600 / 密钥形态不合格 |
| 启动报 `conflicts_with_internal` | 外部与内部 serverId 同名 → 改外部的 id |
| 外部 MCP 返回 401 `problem=missing` | 对方没收到断言 → 检查调用是否经网关 |
| 外部 MCP 返回 401 `problem=wrong_audience` | 断言是给别的 MCP 签的 → 检查 `audience` 与密钥配对 |
| 外部 MCP 返回 401 `problem=expired` | 断言超时 → 调 `MCP_ASSERTION_TTL_SECONDS`（别调太大） |
| 外部 MCP 返回 401 `problem=replayed` | 同一条断言被用了两次 → 平台侧每次调用都新签，重复出现说明绕过了网关 |
| 外部 MCP 返回 401 `problem=bad_signature` | 密钥不一致 → 两边必须同一把 |
| 工具调用被拒，理由含 `deny-confidential-tool-egress` | 涉密数据调外部 MCP → 预期行为，换内部 MCP 或降密级 |


### 外部 IdP 接入：受限身份怎么排查（Batch 2 / C6）

外部 IdP（企业微信 / 钉钉 / 飞书）的**属性映射可能没生效**。
平台不再静默兜底 —— 属性缺失、空白或非法的用户会进入**受限状态**，
症状是「知识库写不了」「商业模型与外部 MCP 不可用」「管理入口隐藏」「知识库列表里只有全员可见的文档」。

#### 先确认是不是受限状态

控制台侧栏展开「当前登录身份」即可看到：

```
角色    员工
租户    t-default
部门    未配置        ← 受限身份没有有效部门
密级    内部普通
```

并在下方显示：

> **受限状态** —— 身份属性未确认（缺失或无效：dept_id、sensitivity）。
> 当前禁止业务写入、管理操作与出域调用，只能读取全员可见的非涉密资源。
> 请联系管理员补齐或修正属性后重新登录。

也可以直接看服务端日志/审计里 `missing_attributes` 字段。

#### 升级到「realm role 优先」后的自检

平台角色以**实际 realm role** 为准，没有平台 realm role 时仍兼容自定义 `role` 属性。
自检发现的是「正式角色映射缺失」，不是已经降级成 employee；补上映射可避免以后移除
兼容回落时发生权限变化。

```bash
# 有映射缺口的用户 ⇒ 退出码 1（可直接当部署门禁用）
python3 scripts/keycloak-admin.py check-roles enterprise

# realm 文件内的种子用户：把文件中的角色映射写回运行态
python3 scripts/keycloak-admin.py sync-users enterprise
```

控制台新建或外部 IdP 用户不一定存在于 realm 文件中，不能只跑 `sync-users`。
应在平台「用户与权限」中保存角色，或用 `set-attrs` 重写相同 `role`；这两种路径
都会同步 realm role 并回读。

#### 补属性的正确做法

**在控制台「用户与权限」里改**（`packages/gateway/src/identity/user-admin.ts`）：
平台会写 Keycloak 的用户属性与平台 realm role，并**回读校验**。
若报授权属性写入不一致，执行 `python3 scripts/keycloak-admin.py ensure-user-admin enterprise`
应用 `deploy/compose/keycloak/user-profile.json`。该配置将五项授权属性锁定为仅管理员
可查看和编辑，其余未声明属性为 `ADMIN_EDIT`；不要再改成全员可写的 `ENABLED`。
受限管理员不能进入「用户与权限」，需由另一位属性正常的 `platform-admin` 操作。

角色权限以实际 realm role 为准，自定义 `role` 属性只作兼容映射；普通用户在
Account Console / Account REST 提交这些属性不能提权。接入外部 IdP 后仍须用真实测试账号
检查 `eap-context` 的 `tenant_id` / `dept_id` / `dept_ids` / `sensitivity` 是否确实出现在
access token 里，并验证邮箱关联、刷新、登出和离职撤权。

#### 补完之后

**必须重新登录**才能拿到新令牌 —— 旧令牌里没有这些 claim，
`missingAttributes` 是从**令牌 claim** 推导的，不是从数据库读的。

#### 排查表

| 现象 | 原因与处理 |
|---|---|
| 用户看不到自己部门的文档，但能看到 `deptId='all'` 的 | 该用户处于**受限状态**（无有效部门）→ 按上面补 `dept_id` |
| 用户写知识库报 403 `identity_attributes_unconfirmed` | 受限状态的写入拦截 → 补齐属性后重新登录 |
| 用户调模型报「身份属性未确认…」或调外部 MCP 返回 403 | 受限身份的出域拦截 → 补齐或修正属性；本地目标不受此限 |
| 管理页消失、审批或管理接口返回 403 `identity_attributes_unconfirmed` | 受限身份不能执行管理/审批操作 → 由另一位正常管理员修属性 |
| 多租户下租户显示为空且含 `tenant_id` 缺失 | 没有把用户落入默认租户 → 补 `tenant_id` 或 `tenant:<id>` realm 角色；单租户模式仍可用配置的默认租户 |
| 用户**已有部门**却仍被拒 | 检查 `dept_id` 是否为空串/空白，`sensitivity` 是否严格为 `public` / `internal` / `confidential`（允许两端空白，会自动去除） |
| **Agent / 工作流**请求写工具时报「身份属性未确认…禁止发起写操作」 | 受限状态的写操作拦截 —— 门禁落在**生成审批单之前**，所以**不会留下待审批单**（控制台审批列表里也看不到）→ 补齐属性后重新登录 |
| 写入报「缺少归属部门（deptId），拒绝写入」 | 目标部门为空 —— 写入必须落到一个**真实部门**。查调用方传的 `deptId` 与令牌里的 `dept_id` |
| 写入报「当前身份没有有效部门，禁止写入知识库」 | 身份没有有效部门（空串按无部门处理）→ 先补 `dept_id` |
| 删除报「无权删除部门 … 的文档」 | 身份不在该文档的部门范围内；**空部门里的文档也不许被空部门身份删掉** |
| 控制台显示的部门与后端判定不一致 | 前端 `identityFromClaims` 与后端 `toIdentity` 的兜底口径曾不一致 —— **C6 已统一**，若仍出现说明前端没重新构建 |
| Keycloak 里属性写不进去 | 执行 `python3 scripts/keycloak-admin.py ensure-user-admin enterprise`，应用 `user-profile.json`；不要改回 `ENABLED` |

### 多副本部署必须用共享缓存（`CACHE_KIND=redis`）

`CACHE_KIND` 默认 `memory`，此时**网关的缓存**只存在于单个进程内存里。
**2 副本及以上必须显式设 `CACHE_KIND=redis`**，否则：

- 网关的 QPS 计数各副本互不可见 —— 全局限流实际放行 N 倍。

工作流侧（Temporal 底座）**只支持 redis**：agent-core 与 workflow-worker 启动时
强制校验 `CACHE_KIND=redis`，配成 memory 会**直接启动失败** —— 跨进程的并发租约
不能放在进程内，否则 API 与 Worker 各算各的额度。

审批单与运行记录由 `MetadataStore` 持久化，不经过 Redis；多副本能否共享这些数据取决于
`STORE_KIND` 与数据库 / 数据卷配置，而不是 `CACHE_KIND`。

各形态的取值现状：

| 形态 | 默认值 | 是否需要改 |
|---|---|---|
| Helm（`deploy/helm/templates/_helpers.tpl` 的 `eap.appEnv`） | 固定 `redis` | 不用改 |
| 基础 Compose（`deploy/compose/docker-compose.yml`） | `redis` | 不用改（`deploy/compose/.env.example` 已同步为 redis） |
| 本机脚本（`scripts/start-all.sh`） | 随 `.env` | 同上 |

改完**不要只看环境变量**，用 `GET /healthz` 的 `eap.cache.configured` 确认实际生效值是 `redis`
（`configured` 报的是运行时读到的配置，`active` 报的是此刻真正在用的缓存实现）。

### 存储后端与错配守卫（`STORE_KIND`）

`STORE_KIND` 有两个档位，**名字容易误解**：

| 档位 | 实际引擎 | 用途 |
|---|---|---|
| `metadata` | SQLite（`STORE_SQLITE_PATH`） | 开发 / 单机 POC |
| `postgres` | PostgreSQL（`POSTGRES_URL`） | 生产 |

网关、Agent Core、MCP Hub **三个服务共用同一份元数据**，因此都用平台统一的
`createMetadataStore()` 创建（`packages/platform-core/src/store/factory.ts`）。

**错配必须启动失败**：选了 `STORE_KIND=postgres` 却没给 `POSTGRES_URL` 时，
平台直接抛错退出，**不会静默回落到 SQLite**。

原因很实际：静默回落时服务照常启动、健康检查照常返回 ok，但多副本各写各的本地文件，
数据分裂要到跨副本查询对不上时才暴露 —— 那时已经很难回溯是哪次配置改动引起的。

改完用 `GET /healthz` 的 `eap.store` 确认：

```json
"store": { "configured": "postgres", "backend": "postgres" }
```

- `configured` = 部署时写的档位（`metadata` / `postgres`）；
- `backend` = **实际**在跑的引擎（`sqlite` / `postgres`）。

启动日志也报实际值（网关 `网关上下文就绪`、Agent Core `Agent 元数据存储就绪`、
MCP Hub `MCP Hub 全部就绪`），三者必须一致 —— 出现不同就说明配错了。

> `eap.store.backend` 与 `eap.cache.active` 是同一套思路：请求值与实际值分开报，
> 分叉时一眼能看出来。

### 启动依赖时间预算与缓存降级

| 变量 | 默认 | 说明 |
|---|---:|---|
| `PG_CONNECT_TIMEOUT_MS` | 5000 | PostgreSQL 单次建连与启动握手预算（毫秒） |
| `PG_STATEMENT_TIMEOUT_MS` | 120000 | `init()` 事务内服务端单语句预算，覆盖锁等待与 DDL |
| `PG_INIT_QUERY_TIMEOUT_MS` | 130000 | `init()` 客户端等待单条查询结果的预算；超时销毁该初始化连接 |
| `PG_INIT_TIMEOUT_MS` | 180000 | 整个 `init()` 的总预算；错误带当前阶段，超时销毁连接，不留后台初始化 |
| `REDIS_CONNECT_TIMEOUT_MS` | 5000 | Redis 单次 TCP 建连预算，不单独充当握手总预算 |
| `REDIS_INIT_TIMEOUT_MS` | 25000 | Redis 首次连接、握手与有界重试的总预算 |
| `REDIS_MAX_CONNECT_RETRIES` | 3 | 首次连接最大重试次数；运行期断线不受此次数限制 |

PostgreSQL 的 statement/query 预算只作用于 schema 初始化，**不是运行期业务查询超时**。
慢迁移需要按实际耗时调整上述值；初始化失败仍由两个服务入口的 `main().catch` 非零退出，
不会在半初始化状态下开放 HTTP 端口。

网关缓存与 Agent 工作流并发端口的降级语义不同：

- 网关 `RedisCache` 首次连接失败时降级为进程内缓存；运行期断线也临时走内存，
  同时持续重连。Redis 恢复后自动切回共享缓存，并清理降级期间的本机数据。
- 降级期间 QPS 计数是**单进程**的，多副本合计限流精度不再等同于 Redis 正常时；
  健康状态为 `degraded`，不能把进程内降级当成多副本一致性保障。
- Agent 的分布式工作流并发端口首次连接失败会终止启动，**不降级成内存计数**。
- `GET /healthz` 的 `eap.cache` 返回 `configured`、`active`、`status` 和降级原因；
  例如 `configured=redis`、`active=memory`、`status=degraded` 表示服务可用但共享缓存不可用。

对应故障注入测试为 `tests/startup-dependencies.test.ts`；无真实 PG 时仅跳过其中的服务端锁等待用例，
TCP 无回包、Redis 重连与降级恢复测试不依赖外部服务。

### 9.4.0 Temporal 工作流并发、对账与恢复

| 变量 | 默认 | 说明 |
|---|---:|---|
| `WORKFLOW_CONCURRENCY_PER_TENANT` | 20 | 单租户同时在跑的运行数（`queued` / `running` / `waiting_approval` 都计入） |
| `WORKFLOW_CONCURRENCY_PER_USER` | 3 | 单用户同时在跑的运行数 |
| `WORKFLOW_CONCURRENCY_PER_WORKFLOW` | 5 | 单工作流同时在跑的运行数 |
| `WORKFLOW_APPROVAL_NOTIFY_TIMEOUT_MS` | 2000 | 审批决定后的内部唤醒请求超时；失败由 Temporal Timer/轮询兜底 |
| `WORKFLOW_RECONCILE_INTERVAL_MS` | 30000 | 数据库投影与 Temporal 执行状态的对账间隔 |
| `WORKFLOW_RECONCILE_STALE_MS` | 60000 | 非终态运行多久未更新才进入对账 |
| `WORKFLOW_RECONCILE_MAX_PER_ROUND` | 200 | 单轮 Temporal 状态查询上限；游标跨轮保存，不会跳过更老运行 |
| `WORKFLOW_NODE_TIMEOUT_MS` | 60000 | 节点超时（毫秒）。节点 `config.timeoutMs` 可单独覆盖，上限 3600000 |
| `WORKFLOW_MAX_REPAIRS` | 1 | 结构化输出校验失败后的重问次数（0–2） |

节点超时实际取 `config.timeoutMs`、部署默认值和运行剩余时限的最小值。普通只读重试由
Temporal Workflow 根据节点 `config.maxRetries` / `config.retryDelayMs` 执行，不再提供 V1 的全局
`WORKFLOW_MAX_RETRIES` / `WORKFLOW_RETRY_DELAY_MS`。

- 三个并发限额都受平台天花板约束，**配置只能收紧，不能抬高**；超限直接拒绝 `too_many_running_runs`。
- agent-core 与 workflow-worker 都要求 `CACHE_KIND=redis`。Redis 连不上时启动失败，不降级为进程内计数。
- 租约释放必须出示持有者令牌。对账遇到无令牌历史运行或释放被拒时，先收口投影，再按运行表重建 Redis 计数。
- 服务重启不会把 Temporal 在途运行批量置为 `interrupted`。Temporal 负责重放；对账只处理执行已关闭或不存在、
  但数据库仍是非终态的漂移记录。
- 审批续跑不使用 `/resume`。失败或中断运行通过 `/recover` 创建检查点恢复运行，结果不明的写始终拒绝恢复。

### 9.4.1 身份相关必配项（生产）

| 变量 | 说明 |
|---|---|
| `AUTH_DEV_MODE` | 生产必须 `false`。为 `true` 时网关会放行本地 HS256 自签令牌，等于关闭鉴权 |
| `AUTH_EXTERNAL_IDPS` | 可选：外部 IdP 登录快捷入口，格式 `alias=显示名,...`（如 `feishu=飞书`）。仅控制登录页按钮与 Keycloak 授权端点的 `kc_idp_hint`；realm 未配置对应 `identityProvider` 时点击会被 Keycloak 拒绝。默认留空（只显示统一登录） |
| `KEYCLOAK_BASE_URL` / `KEYCLOAK_REALM` | 服务间（后端 → Keycloak）的 realm 地址。容器内由 compose 覆盖成 `http://keycloak:8080` |
| `KEYCLOAK_ISSUER` | **允许的 issuer 列表（逗号分隔）**。Keycloak 按**请求 Host 头**生成 `iss`，同一 realm 在不同入口签出的 `iss` 不同：本机 `…127.0.0.1:8082…`、公网 `…<公网IP>:8082…`、容器网络内 `…keycloak:8080…`。**漏掉任何一个，对应入口的令牌都会被判 issuer 不匹配而 401** |
| `KEYCLOAK_PUBLIC_URL` | **浏览器可达**的 Keycloak 地址。控制台 OIDC 授权跳转用它，与服务间用的 `KEYCLOAK_BASE_URL` 不同（容器内地址对浏览器不可达）。支持 `{host}` 占位 —— 运行时按用户实际访问的入口替换主机名（`x-forwarded-host` 优先），一份配置同时适配本机与公网 |
| `KEYCLOAK_JWKS_URI` | 拉 JWKS 的地址。可与 issuer 分离，用于「issuer 是公网地址、但 JWKS 只从内网拉」的部署 |
| `KEYCLOAK_WEB_CLIENT_ID` / `KEYCLOAK_WEB_SCOPE` | 控制台 OIDC 客户端（公开客户端，无密钥）与请求的 scope，必须含 `openid` |
| `KEYCLOAK_SERVICE_CLIENT_ID` / `KEYCLOAK_SERVICE_CLIENT_SECRET` | 组件间机器对机器调用（MCP Hub 回调网关做 Text2SQL）用。缺配时内部回调会被网关 401，表现为「ChatBI 自然语言查数失败」 |
| `EGRESS_ALLOWED_HOSTS` | 网关出网白名单（商业 API 域名），配合出网代理收口 |
| `VITE_GATEWAY_URL` / `VITE_AGENT_URL` | 控制台后端地址。**默认留空 = 同源相对路径**（由 vite preview 的 proxy / 生产 Nginx / Envoy 反代）。写死绝对地址会让公网用户去连「自己电脑的 127.0.0.1」 |

服务账号客户端（默认 `eap-agent`）的 secret 只存在于环境变量 / K8s Secret，不进镜像、不进代码库。

**控制台回调地址**：Keycloak 客户端 `eap-webui` 的 `redirectUris` 需登记控制台地址
（本地 `http://127.0.0.1:5173/*`）。生产环境换成控制台域名后，
realm 里的 `redirectUris` 与 `webOrigins` 都要同步更新，否则换令牌会被 CORS 拒绝。

### 示例密钥不得使用（Batch 1 / B7 遗留项第 1 条）

准入脚本 `node scripts/check-production-readiness.mjs` 报
`⛔ [credentials] 示例密钥不得使用` 时，说明**某几项凭证还在用占位符**。
理由里会点名是哪几项（例如 `credentials.master-key`、`identity.dev-secret`）——
**只给项名，不给密钥内容**。

**怎么改**：把该项换成**真实随机值**。例如主密钥：

```bash
# 32 字符以上随机串（形态校验的门槛是 32 字符）
openssl rand -base64 48
```

改完**重启网关**（主密钥是启动时读取的），再跑一次准入脚本。

**哪些项会被查**（8 类）：
`credentials.master-key`（`EAP_CREDENTIAL_MASTER_KEY` / `EAP_CREDENTIAL_MASTER_KEY_FILE`）·
`identity.dev-secret`（`AUTH_DEV_SECRET`）·
`identity.keycloak-service-secret`（`KEYCLOAK_SERVICE_CLIENT_SECRET`）·
`identity.keycloak-user-admin-secret`（`KEYCLOAK_USER_ADMIN_CLIENT_SECRET`）·
`identity.service-tokens`（`AUTH_SERVICE_TOKENS` 的**令牌本身**，即冒号前那段）·
`cache.redis-password`（`REDIS_URL` 里的密码）·
`object-store.minio-secret`（`MINIO_SECRET_KEY`）·
`observability.langfuse-secret`（`LANGFUSE_SECRET_KEY`）。

**容易漏的两点**：
- `AUTH_DEV_SECRET` 与 `KEYCLOAK_USER_ADMIN_CLIENT_SECRET` 的**默认值本身就是演示值**
  （`dev-only-insecure-secret-change-me` / `eap-gateway-local-secret-2026`）——
  **「没配」和「配了默认值」在就绪报告里是同一件事**，都必须换掉；
- 服务间静态凭证只看**冒号前那段令牌**，
  后半段的角色 / 部门 / 密级里出现 `change-me` **不算**。

**非生产口径不报**：本地开发用占位符是正常的，
`EAP_ENVIRONMENT` 不是 `prod` / `production` / `staging` 时这条是 `not_applicable`。

**如果理由里出现「不在判据词表内」**：说明采集层与判据层的项名口径不一致
（平台刚升级、配置来自新版本），**那些项名不会被回显**（避免报告变成密钥的侧信道），
按提示核对采集层与判据层是否同版本即可。

### 9.4.2 数据出网分级配置

网关把推理目标分为 `local`（内网本地推理，数据不出域）与 `external`（外部目标）两级：

- 内置 `TEI` → `local`；内置商业 Provider → `external`。
- 自定义 Provider 按注册的实际地址分类：环回、私有网段和单标签内网服务名为 `local`，公网地址为 `external`。
- 名称为 `local` / `vllm` / `ollama` 不会自动获得本地权限；未注册或地址非法也按 `external`。
- 涉密与受限主体只允许 `local`；外部目标在策略层被拒，并在路由层再次过滤，Failover 不会绕过。
- 出域级别在一次请求开始时快照，后台刷新 Provider 不改变本次请求的策略与目标选择。

---

## 10. 实施计划与本项目完成度

| 阶段 | 周期 | 方案内容 | 本项目状态 |
|---|---|---|---|
| P1 平台跑通 | 2 周 | AgentScope + RAGFlow(Infinity) + agentgateway + TEI + 商业 API，接 1 个文档源 | ✅ 网关/内核/鉴权/文档检索已跑通；RAGFlow/TEI 为等价本地实现 |
| P2 数据自助分析 | 2 周 | DB-GPT MCP 接入，配置 1–2 个核心数据源，口径字典 v1 | ✅ Text2SQL + 只读沙箱 + 口径字典已跑通 |
| P3 身份与业务系统 | 1–2 周 | Keycloak SSO + 鉴权中间件 + OA/ERP MCP 封装 3–5 个高频工具 | ✅ 鉴权中间件 + 业务 MCP（4 个工具）已跑通；Keycloak 已容器化并完成 OIDC 浏览器验收 |
| P4 安全加固 | 1 周 | 出网代理 + 网关内置脱敏规则调优 + 审计日志 + 数据分级路由 | ✅ 护栏/脱敏/注入检测/审计/分级路由全部落地并有测试；Envoy 编排已交付 |
| P5 生产化 | 1 周 | K8s 化 + Langfuse 成本报表 + 健康检查 + 轻量备份脚本 | ✅ Helm Chart + OTel→Langfuse + 健康检查已交付 |
| P6 扩展 | 按需 | 多租户后台、更多数据源、Dify 工作流 | 🟡 单租户 + 部门隔离已实现，多租户数据结构已就绪 |

### 里程碑验收标准（方案第 10 章）与验证方式

| 里程碑 | 验收标准 | 验证方式 |
|---|---|---|
| P1 | 文档问答准确率抽检 85%+，端到端响应 10s 以内 | `POST /api/chat` 实测；检索命中见 `tests/knowledge.test.ts` |
| P2 | Top 10 高频查询问题 SQL/图表正确率 80%+ | `chatbi.query` 实测；口径一致性见 `METRIC_DICTIONARY` |
| P4 | PII 脱敏回归测试用例全通过，审计日志可还原任一次调用 | `tests/guardrails.test.ts`（15 用例）；`GET /v1/admin/audit/:traceId` |

---

## 11. 运维保障

### 11.1 监控分层

| 观测对象 | 手段 |
|---|---|
| LLM 调用层 | Langfuse Trace / 延迟 / Token / 成本 / 错误率 |
| 组件健康 | K8s 探针 / Docker restart 策略 |
| RAGFlow / Infinity | 自带管理页，人工巡检解析队列积压与检索状态 |
| DB-GPT | 自带管理页，巡检数据源连接与沙箱状态 |
| 网关 | 内置 `GET /metrics`（需管理员令牌），临时抓取排查，不建常驻监控栈；除本月用量与未处理 rejection 外，还暴露回收站/孤儿 GC 的生效与配置模式、最近运行与累计计数（`eap_storage_*`）、知识库解析/限流降级（`eap_knowledge_*` / `eap_rate_limit_degraded_total`）、HTTP 请求与耗时、审批积压（`eap_approvals_pending*`） |
| MCP Hub | 内部端口 `:8091/metrics`（无鉴权，仅集群内部）：知识库 BM25 搜索缓存命中/未命中/失效/降级计数（`eap_knowledge_search_cache_*`）；三端口同进程共享计数器，Prometheus 只抓 knowledge 端口避免重复计数 |

告警降级：核心兜底是 agentgateway 的 Failover 链自动切换，模型故障不中断服务；
辅助手段是关键日志（磁盘、PG 连接、429 频率）用轻量 cron 脚本巡检 + 企业微信/钉钉 webhook 通知。

### 11.2 成本管理

- Langfuse 按租户 / 部门 / 应用 / 模型出 Token 与金额报表
- agentgateway 预算硬上限 + 月度对账（与 Provider 账单核对计价口径）
- 上下文压缩：RAG 检索 Top-K 控制在 3–5 个 Chunk（`AGENT_RAG_TOP_K`，默认 5）
- 计价表可用 `PRICING_JSON` 覆盖，默认值见 `packages/gateway/src/llm/pricing.ts`

成本台账的口径（改这三条会直接影响与 Provider 账单的对账结果）：

- **计价表热加载**：`PRICING_JSON` 按原始字符串比对，改完立即生效，不用重启网关。
- **未知模型不记 $0**：计价表里没登记的模型按**最高档价目**保守高估。
  成本记 0 比记错更危险 —— 记 0 会让预算看板和账单对账同时失真。
- **失败与重试都要入账**：一次业务请求里的所有尝试（空回复重试、Failover 前一站）
  按**真实模型**分桶累计 token 与成本；业务请求数只记一次。
  只记最后一次成功，会让「靠重试扛下来的故障」在账单上完全看不见。
- **计价配置写错不会打掉推理链路**：整体不可解析时沿用上一次有效表，单个非法条目被剔除
  （该模型按兜底价计费），并在启动时打一条 ERROR。计价只影响成本归因，
  不该因为一个笔误就让 100% 的 LLM 请求返回 500。

预算预警阈值用 `BUDGET_ALERT_RATIO`（默认 0.8）配置：达到该比例即告警，不必等到超限才发现。
应用未单独配置 QPS 时按 `LLM_DEFAULT_QPS`（默认 20）兜底，不再出现「没配就完全不限流」。

### 11.3 数据保护

| 对象 | 手段 |
|---|---|
| PostgreSQL | crontab 每日 pg_dump → 存 MinIO，保留 7 份滚动 |
| MinIO | 开启版本化，防误删 |
| Infinity | 数据目录每日打包备份到 MinIO（替代原 ES 快照） |
| 恢复演练 | 半年一次，验证 pg_dump 与 Infinity 目录恢复可用 |

轻量模式的元数据默认在 SQLite，可用 `cp data/platform.db` 做离线备份；完整本机验证模式
按根 README 切换到 PostgreSQL。当前定时 `pg_dump`、Infinity 目录备份和恢复演练尚未完整交付，
上表是方案目标，不是已交付能力；生产启用前必须补齐并实际演练。

### 11.4 变更与发布

配置文件（Helm values / compose / 网关策略）纳管到企业现有 Git 仓库；
发布流程手动执行，变更记录写文档；回滚保留上一版 values 文件，一条命令回退。

### 11.5 审计检索、导出与归档保留

| 变量 | 默认 | 说明 |
|---|---:|---|
| `AUDIT_RETENTION_DAYS` | 90 | 审计归档保留天数：超期归档自动清理（对象存储侧，每 6 小时巡检一次） |

- 控制台「审计与 Trace」页支持按状态、用户、工具、模型、时间区间过滤，**过滤全部下推服务端**，
  翻页用游标（不重不漏），可导出 CSV（带 UTF-8 BOM，Excel 直接打开不乱码）。
- API：`GET /v1/admin/audit`（过滤 + 游标）、`GET /v1/admin/audit/export`（CSV）、
  `GET /v1/admin/audit/:traceId`（按 trace 还原调用链，不受「最近 1000 条」限制）。
- 归档保留期只清理**对象存储里的归档**，元数据库里的审计表保留期清理脚本尚未交付；
  保留期设为 0 或日期无法识别的对象一律不删，避免误删。

### 11.5.1 资料空间保留期、版本历史与对象孤儿巡检

| 变量 | 默认 | 说明 |
|---|---:|---|
| `LIBRARY_TRASH_RETENTION_DAYS` | 0 | 回收站保留天数：>0 时网关后台维护任务（每日一次，启动时先跑一轮）分批彻底清理 `deleted_at` 超过该天数的回收站条目；先删元数据与容量计数、再删当前/历史版本对象，对象删除失败只记日志留给孤儿巡检兜底；按租户写审计 `library.trash.purged`（只记数量，不记文件名） |
| `LIBRARY_VERSION_RETENTION` | 3 | 文件版本历史保留总版本数（含当前版，1–20）：内容替换时旧当前版进入 `library_item_versions`，超出保留数的最旧版本与对象被清理；历史版本占用计入空间/租户配额 |
| `STORAGE_ORPHAN_GC_MODE` | off | 对象孤儿自动 GC 模式：`off`（默认）/ `observe`（只扫描记录日志/样例，**绝不删除**）/ `apply`（自动删除，受白名单 + 最小年龄 + 重算引用 + 单轮上限保护）；兼容旧开关：未设置本项时 `STORAGE_ORPHAN_GC_OBSERVE=true` 等价 `observe` |
| `STORAGE_ORPHAN_GC_INTERVAL_MS` | 21600000（6h） | 自动 GC 巡检周期（最小 60s） |
| `STORAGE_ORPHAN_GC_ALLOW_PREFIXES` | `library/,knowledge/` | apply 模式允许删除的前缀白名单（逗号分隔）；`audit/` 托管前缀始终排除 |
| `STORAGE_ORPHAN_GC_MIN_AGE_MS` | 86400000（24h） | apply 模式最小对象年龄：需要对象存储提供 `lastModified`（Fs/MinIO 均实现 `listWithMeta`），缺失时间**一律跳过**（fail-closed） |
| `STORAGE_ORPHAN_GC_MAX_DELETE_PER_RUN` | 50 | apply 模式单轮最多删除对象数（1–200）；删除前会重新读取 DB 引用集，仍无引用才删 |
| `STORAGE_ORPHAN_GC_TENANT_ALLOWLIST` | （空=不限） | apply 模式分租户白名单（逗号分隔租户 ID）：非空时只清理 key 形如 `library/<tenant>/...` / `knowledge/<tenant>/...` 且租户命中的孤儿（无法解析租户的一律跳过） |
| `STORAGE_ORPHAN_GC_MAX_DELETE_PER_TENANT` | 20 | apply 模式每个租户单轮最多删除数（1–200） |
| `STORAGE_ORPHAN_GC_ALERT_THRESHOLD` | 10 | 孤儿数量 ≥ 该阈值（或 apply 有删除）时记 WARN 告警日志，并在 `/healthz` 的 `maintenance.orphanGc.lastRun.alert` / `/v1/admin/storage/maintenance` 标记 `alert:true` |

- 控制台入口：审计与 Trace 页底部「对象存储孤儿巡检」（仅平台管理员）：展示回收站保留期与孤儿 GC 配置/最近运行（来自 `GET /v1/admin/storage/maintenance`）→ 存储维护开关（切换 GC 模式 / 改保留天数 / 恢复配置默认，均带二次确认；「立即运行孤儿 GC」在 `apply` 模式使用危险确认）→ 扫描 → 清理预演 → 确认清理（单次最多 200，删除前重新核对引用，`audit/` 由审计归档保留期管理）；`/healthz` 的 `eap.maintenance` 提供脱敏运行摘要（不含白名单配置）。
- 运行时覆盖：控制台开关写入 `runtime_settings`（迁移 0015 `setting_key = storage.orphan_gc_mode / library.trash_retention_days`），覆盖上述环境变量且重启后仍生效；**多副本一致**：每个后台任务运行（孤儿 GC / 回收站清理 / observe）与管理读接口（`GET /v1/admin/storage/maintenance`、`POST .../orphan-gc/run`）直接读库刷新，`/metrics` 与 `/healthz` 按 10s TTL 刷新（每次启动也会装载），因此控制台改动无需重启其它副本即生效；`PUT/DELETE /v1/admin/storage/maintenance/settings` 必须 `confirm: true`，写审计 `storage.maintenance.settings_updated` / `storage.maintenance.settings_reset`；后台任务始终注册、每次运行读取生效值（off/0 时直接返回）。`observe` 与实际 `apply` 共用白名单/最小年龄/租户/上限过滤，会真实给出 `eligibleCount` 与 `skipped`（仅不执行删除），可用于 apply 前评估。
- **限流 Redis 故障行为**：`SlidingWindowRateLimiter`/`RedisSlidingWindowRateLimiter` 在连接失败或运行期断连后自动降级进程内限流（并监听 Redis `error` 事件避免进程崩溃）；失败路径会释放旧客户端，Redis 恢复后下一次请求自动重连并切回共享限流。`/metrics` 的 `eap_rate_limit_degraded_total{scope}` 与 `eap_knowledge_rate_limit_degraded_total` 记录降级次数，对应 `EapWriteRateLimitDegradedHigh` / `EapKnowledgeRateLimitDegradedHigh` 告警。
- 监控接入示例：`docs/examples/prometheus-eap.yml`（网关抓取配置，需 platform-admin Bearer 令牌文件；另含 `eap-mcphub` job 抓取 `mcp-hub.eap-app.svc:8091/metrics`，内部端口无鉴权、只抓 knowledge 端口避免三端口重复计数）与 `docs/examples/prometheus-eap-rules.yml`（**18 条告警规则**：孤儿数达到/超过告警阈值 `EapOrphanGcOrphanCountHigh`、孤儿 GC 告警 / apply 模式 / 已启用但 1h 从未运行 / 48h 未运行 / 删除突增 / 未处理 rejection、知识库解析 busy/排队等待/失败/并发过高、HTTP 5xx 速率、审批积压/最老等待过长、搜索缓存降级/命中率过低、知识库与通用限流降级）；规则语法由 CI 的 `Validate Prometheus rules` 步骤用 `prom/prometheus:v2.55.1` 的 `promtool check rules` 校验（本地实测 `SUCCESS: 18 rules found`）；Helm 可设 `monitoring.serviceMonitor.enabled=true` 渲染两个 `ServiceMonitor`（网关带 `authorizationSecret`/`authorizationKey` 令牌 Secret；MCP Hub `port: knowledge` 无鉴权），或用 `gatewayLayer.gateway.podAnnotations` 追加外部抓取注解。
- 指标：`GET /metrics`（平台管理员鉴权）额外暴露 `eap_storage_trash_retention_days` / `eap_storage_trash_config_retention_days` / `eap_storage_trash_last_run_timestamp_seconds` / `eap_storage_trash_last_run_purged` / `eap_storage_trash_last_run_objects_deleted` / `eap_storage_trash_runs_total` / `eap_storage_trash_purged_total` / `eap_storage_trash_objects_deleted_total` / `eap_storage_orphan_gc_mode{mode}` / `eap_storage_orphan_gc_config_mode{mode}` / `eap_storage_orphan_gc_alert_threshold` / `eap_storage_orphan_gc_interval_seconds` / `eap_storage_orphan_gc_min_age_seconds` / `eap_storage_orphan_gc_max_delete_per_run` / `eap_storage_orphan_gc_max_delete_per_tenant` / `eap_storage_orphan_gc_last_run_timestamp_seconds` / `eap_storage_orphan_gc_last_run_orphan_count` / `eap_storage_orphan_gc_last_run_deleted_count` / `eap_storage_orphan_gc_last_run_alert` / `eap_storage_orphan_gc_runs_total{mode}` / `eap_storage_orphan_gc_deleted_total`（最近运行与累计计数为进程内自启动以来，重启归零）。
- 回收站 UI：开启保留期后回收站列表会显示「剩余 N 天自动清理」；`GET /v1/library/trash` 返回 `retentionDays`。

---

## 12. 演示数据播种（`scripts/seed-demo-data.ts`）

控制台各页面默认是空的，演示/验收时需要「有内容」的样子。播种脚本按**真实流程**写入数据，
不是直接塞数据库 —— 这样页面上的审计流水、审批单、版本记录彼此对得上。

```bash
npx tsx scripts/seed-demo-data.ts            # 播种（幂等：已有的跳过，状态不符的重建）
npx tsx scripts/seed-demo-data.ts --dry-run  # 只报告将要做什么
npx tsx scripts/seed-demo-data.ts --only users,knowledge
```

播种内容：

| 分段 | 产出 |
|---|---|
| `users` | 5 个不同角色/部门/密级的演示用户（租户管理员建） |
| `knowledge` | 7 篇知识库文档，**走真实审批流**：提交 → 平台管理员审批 → 落库 |
| `library` | 个人空间 3 项、团队空间 2 项（文件与链接） |
| `workflows` | 11 个工作流：6 个简单流程覆盖**草稿 / 评审中 / 评审驳回 / 已发布（作者直发）/ 运行挂起（等人工审核）/ 运行完成（审批通过后恢复）**，5 个复杂流程覆盖**知识检索 + 条件分支 / 写工具 + 主管审核 / 检索 + 模型作答 / 多级审批 / Agent 自主处理** |
| `templates` | 工作流模板：创建 → 发布 → 安装成新草稿（安装出的草稿也算一个工作流）。共 **6 个模板**，见下表 |
| `sessions` | 5 个工作任务（会话 + 多轮消息），让侧栏「最近工作任务」有内容 |

复杂流程的节点类型覆盖：

| 工作流 | 节点链路 | 跑出什么 |
|---|---|---|
| 合同评审（知识检索 + 条件分支） | input → knowledge → condition →（超阈值）approval → output | 两次运行：一次 25 万走「法务会签」，一次 1.2 万跳过会签 |
| 费用报销全流程（写工具 + 主管审核） | input → tool（`business.write.submit_expense`）→ approval → output | 两个审批点：写工具自带确认 + 主管审核 |
| 知识问答（检索 + 模型作答） | input → knowledge → llm → output | 模型依据检索结果作答 |
| 多级审批（主管 → 财务） | input → approval → approval → output | 一次运行两张审批单 |
| Agent 自主处理（只读工具） | input → agent → output | 自主循环，只允许 `business/business.query_todo` |

模板市场（每个模板都从**已发布**工作流派生 → 发布 → 装成副本草稿）：

| 模板 | 源工作流 | 资源槽位 | 装出来的副本 |
|---|---|---|---|
| 演示模板·合同评审 | 演示·合同评审（已发布） | 无（纯流程） | 演示·合同评审（模板安装） |
| 演示模板·合同评审（条件分支 + 法务会签） | 演示·合同评审（知识检索 + 条件分支） | 无（纯流程） | 演示·合同评审（模板安装·条件分支） |
| 演示模板·费用报销（写工具 + 主管审核） | 演示·费用报销全流程 | **逻辑工具 ×1** | 演示·费用报销（模板安装·写工具） |
| 演示模板·知识问答（检索 + 模型作答） | 演示·知识问答 | **对话模型 ×1** | 演示·知识问答（模板安装） |
| 演示模板·多级审批（主管 → 财务） | 演示·多级审批 | 无（纯流程） | 演示·多级审批（模板安装） |
| 演示模板·Agent 自主处理（只读工具） | 演示·Agent 自主处理 | **对话模型 ×1 + 逻辑工具 ×1** | 演示·Agent 自主处理（模板安装） |

模板的**槽位**是租户资源的占位符（模型、知识范围、逻辑工具），安装时由调用者绑定成
自己有权用的资源。脚本的绑定值**从源工作流的定义反查**（源工作流本来就在用的资源，
必然是作者有权用的），而不是写死一份名单 —— 装完的副本里资源已还原成真实值
（如 `model="smart-model"`、`tool="business/business.write.submit_expense"`）。


三个身份分工（脚本内部自动切换）：

| 身份 | 用途 | 为什么 |
|---|---|---|
| `eap-demo`（员工） | 工作流作者/运行者、资料空间主人 | — |
| `eap-admin`（租户管理员） | 建用户、写知识库、工作流评审 | 知识库写操作限 `admin`/`platform-admin` |
| `eap-ops`（平台管理员） | **决定审批单** | 提交者不能自批；工作流评审也不能审核自己改的版本 |

口令来源与验收脚本同源（`scripts/demo-credentials.mjs`）：进程环境变量 → `deploy/compose/.env` → 仓库根 `.env`。
脚本用 Keycloak 的 direct grant 取**真令牌**（生产模式下 `AUTH_DEV_MODE=false`，`/v1/auth/dev-token` 是关的）。

注意：

- 幂等的判据是**目标状态**而不是「有没有这个名字」—— 早期失败运行会留下
  「结构合法但流程没走完」的工作流，脚本会删掉重建。
- 模板的幂等判据是「模板名在不在」+「安装副本名在不在」：两者都在就整条跳过。
  源工作流改名会让模板**静默跳过**（只记一条「缺少可作为模板来源的已发布工作流」），
  所以 `tests/demo-seed-templates.test.ts` 守着「模板的源工作流必须在工作流计划里」。
- 判据分两层：**定义**按内容比（键序无关的规范化 JSON，不是只看节点数），
  定义变了才重建工作流；定义没变只是**运行掉线**（挂起的运行等到审批超时会变成
  `failed`）时，只补一次运行，**不删工作流** —— 重建会换工作流 ID，
  演示时已经打开的页面会指向一个不存在的流程。
- **一次运行可能产生多张审批单**（写工具节点自带确认、人工审核节点还能串联），
  脚本是循环推进的：批完一张 → 恢复运行 → 等下一次挂起 → 再批。
  只批一张会把「多级审批」留在半路。
- 恢复运行必须由**原发起人**发起（服务端不允许代跑），所以脚本用 `eap-demo` 的令牌恢复。
- 简单流程的审批等待时限拉到**平台上限（15 分钟）**：默认 5 分钟一到就变成
  `approval_timeout` 失败态，「运行挂起」的演示就没了。平台硬上限就是 15 分钟，
  再长不允许调 —— 所以挂起的运行**最多活 15 分钟**，超时后重跑一次播种即恢复
  （脚本发现没有挂起的运行就会再挂一条）。
- `llm` / `agent` 节点需要模型凭证；没有可用 Provider 时这两个流程会跑失败，
  脚本会如实记在明细里（不会假装成功）。
- 工作流的并发上限是每用户 3（`WORKFLOW_CONCURRENCY_PER_USER`），
  脚本会在重建前取消该工作流上**陈旧的非终态运行**，否则挂起的运行会占满额度。
- 播种会真的产生**审批单与审计事件**，不是假数据。

## 运维命令速查

```bash
# —— 平台服务启停 ——
./scripts/start-all.sh start | stop

# —— 网络收口检查（应全部为 127.0.0.1）——
ss -tln | awk 'NR>1{split($4,a,":");p=a[length(a)];ad=substr($4,1,length($4)-length(p)-1);
  if(p+0>=1000&&ad!="127.0.0.1"&&ad!="[::1]"&&ad!="172.17.0.1") print p,ad}'
# 回环桥（容器 → 宿主，仅本机与本机容器可达）
tail -f data/logs/loopback-bridge.log

# —— 重型组件栈启停（与平台服务隔离，容器前缀 eapheavy-）——
./scripts/start-heavy.sh start        # keycloak langfuse-worker/web clickhouse infinity tei
./scripts/start-heavy.sh start ragflow db-gpt   # 追加大体积组件
./scripts/start-heavy.sh status
./scripts/start-heavy.sh logs keycloak
./scripts/verify-heavy.sh             # 逐项实测重型组件是否真的可用

# —— 离线镜像仓 Harbor（eapheavy-harbor-*，端口 8098）——
python3 scripts/download_harbor.py /tmp/harbor-offline-installer.tgz v2.15.5
./scripts/start-harbor.sh start
./scripts/verify-harbor.sh           # 真实 push + 删除 + pull 拉回

# 查看日志
tail -f data/logs/gateway.log
tail -f data/logs/agent-core.log
tail -f data/logs/mcp-hub.log

# 健康检查
curl -s http://127.0.0.1:8080/healthz
curl -s http://127.0.0.1:8090/healthz
curl -s http://127.0.0.1:8080/v1/mcp/health -H "Authorization: Bearer $TOKEN"

# 网关指标
curl -s http://127.0.0.1:8080/metrics -H "Authorization: Bearer $TOKEN"

# 构建与测试
npm run build
npm test

# 可选浏览器轻栈（无真实商业模型；Keycloak 容器 + 网关/MCP Hub/agent-core + 控制台预览，临时 SQLite）
# 需先 npm run build；CI 见 .github/workflows/browser.yml（手动 smoke/full 或 PR 打 browser-smoke 标签）
bash scripts/ci-browser-stack.sh start    # 停：bash scripts/ci-browser-stack.sh stop
bash scripts/ci-browser-smoke.sh smoke    # 5 个脚本；full 为 13 个（含资料批量回滚/知识库 PDF/维护开关/触控目标）
# 注：verify-console-knowledge.mjs 断言检索引擎为 infinity（需完整重型栈），不在轻栈 full 内

# 离线 PDF 黄金集（4 份夹具 / 19 条确定性样本 + 加密 PDF 失败断言；默认 CI 已常驻执行）
node scripts/eval-knowledge-pdf.mjs --offline --fail-on-regression

# 控制台登录端到端（真实浏览器跑完整 OIDC 授权码 + PKCE）
npx playwright install chromium          # 首次
node scripts/verify-console-login.mjs

# 控制台流式对话端到端（AG-UI 标准事件流，真模型 + 真工具）
node scripts/verify-console-stream.mjs
PUB_IP=203.0.113.10   # 文档保留示例地址，执行前必须替换
node scripts/verify-console-stream.mjs "http://$PUB_IP:5173"

# 公网明文 HTTP 访问专用：非安全上下文下 PKCE 仍可完成授权跳转
# （crypto.subtle 不可用时退回纯 JS SHA-256，见 docs/access.md 6.7）
node scripts/verify-secure-context-pkce.mjs "http://$PUB_IP:5173"

# Keycloak realm 管理（scope / 用户 / 客户端）
python3 scripts/keycloak-admin.py scopes enterprise
python3 scripts/keycloak-admin.py users enterprise

# 开发令牌（AUTH_DEV_MODE=false 时需改用 Keycloak 真实令牌）
npx tsx scripts/issue-token.ts admin t-default dept-general internal

# Keycloak 真实令牌（本地开发账号，见 deploy/compose/keycloak/realm-eap.json）
# EAP_ADMIN_PASSWORD 由部署方按本地约定提供（本文不列出）
curl -s -X POST http://127.0.0.1:8082/realms/enterprise/protocol/openid-connect/token \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  -d 'grant_type=password' -d 'client_id=eap-webui' \
  -d 'username=eap-admin' -d "password=$EAP_ADMIN_PASSWORD"

# 服务账号令牌（组件间机器对机器调用，MCP Hub 回调网关用）
curl -s -X POST http://127.0.0.1:8082/realms/enterprise/protocol/openid-connect/token \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  -d 'grant_type=client_credentials' -d 'client_id=eap-agent' \
  -d 'client_secret=eap-agent-local-secret-2026'
```

### 本地开发账号（Keycloak realm `enterprise`）

| 用户名 | 平台角色 | 部门 | 密级 | 用途 |
|---|---|---|---|---|
| `eap-admin` | platform-admin | dept-platform | confidential | 涉密主体，验证「涉密不得出网」 |
| `eap-ops` | platform-admin | dept-general | internal | 管理操作与常规模型调用 |
| `eap-manager` | manager | dept-finance | internal | 审批人 |
| `eap-demo` | employee | dept-finance | internal | 普通员工（除本人审批单列表外，管理接口应 403） |

另有服务账号 `service-account-eap-agent`（客户端 `eap-agent`，client_credentials），无口令登录入口。

> 本文不列出这些账号的口令；口令由部署方在本地设置（账号基线见
> `deploy/compose/keycloak/realm-eap.json`）。
> 上线前必须替换这些口令，并清空 `deploy/compose/.env` 中的 `CHANGE_ME_*` 占位符。

### 换 Keycloak 管理员（kc-admin）的口令

`start-heavy.sh start` 会通过 `python3 scripts/keycloak-admin.py ensure-admin` 幂等创建并核验
永久管理员，再删除独立的临时引导账号；已有永久管理员不会因此被重置口令。直接使用
Compose 启动时需要手动执行该命令，详见[永久管理员初始化](../deploy/compose/keycloak/README.md#永久管理员初始化)。

管理员口令存在 `deploy/compose/.env` 的 `KEYCLOAK_ADMIN_PASSWORD`（该文件不入库），
被三个地方消费：`scripts/keycloak-admin.py`、`scripts/keycloak-hostname.py`、
以及 Keycloak 容器的 `KC_BOOTSTRAP_ADMIN_PASSWORD`。

**改口令必须同步 `.env`**，否则所有管理命令立刻 401
（脚本会明确提示「请同步 deploy/compose/.env 的 KEYCLOAK_ADMIN_PASSWORD」）。
完整步骤见
[deploy/compose/keycloak/README.md](../deploy/compose/keycloak/README.md#换掉管理员口令kc-admin)，
两个要点：

- **改完不用重建容器** —— `KC_BOOTSTRAP_ADMIN_PASSWORD` 只在数据卷为空首次启动时
  创建引导管理员，对已存在的用户无效。
- **改口令会让已签发的管理令牌立即失效**（Keycloak 在凭据变更时吊销管理会话）。
  连续改两次时，第二次必须用新口令重新取令牌。

### 业务账号的日常管理（改属性 / 改口令 / 启停 / 新建）

平台的租户、部门、角色、密级这四个维度**存在 Keycloak 的用户属性里**，
经 `eap-context` scope 映射成令牌 claim，网关按 claim 做隔离与出网策略。
管理命令统一走 `scripts/keycloak-admin.py`（管理员凭据取 `.env` 的
`KEYCLOAK_ADMIN` / `KEYCLOAK_ADMIN_PASSWORD`，即 master realm 的 `kc-admin`）：

```bash
# 看现状：账号、启用状态、email、五个平台属性
sudo -n python3 scripts/keycloak-admin.py users enterprise

# 改属性（role / tenant_id / dept_id / dept_ids / sensitivity，名字和取值都有白名单校验）
sudo -n python3 scripts/keycloak-admin.py set-attrs enterprise eap-demo \
    dept_id=dept-general role=manager

# 重置口令：只动凭据，不碰 email / 属性 / 启用状态；不给新口令则生成随机串并打印一次
sudo -n python3 scripts/keycloak-admin.py reset-password enterprise eap-demo '新口令@2026'

# 停用 / 启用（停用后登录直接 400）
sudo -n python3 scripts/keycloak-admin.py disable-user enterprise eap-demo
sudo -n python3 scripts/keycloak-admin.py enable-user  enterprise eap-demo

# 新建 / 删除（新建的账号不在 realm 文件里，重建 realm 会丢失）
sudo -n python3 scripts/keycloak-admin.py create-user enterprise zhangsan \
    --email zhangsan@example.com --attr role=employee --attr tenant_id=t-default \
    --attr dept_id=dept-finance --attr sensitivity=internal
sudo -n python3 scripts/keycloak-admin.py delete-user enterprise zhangsan

# 文件 → 运行态：把 realm-eap.json 里的定义同步进运行中的 realm（账号定义改了走这条）
sudo -n python3 scripts/keycloak-admin.py sync-users enterprise
```

**五个必须记住的约束**（都来自实测）：

| 约束 | 后果 |
|---|---|
| 用户 `PUT` 是**全量替换** | 漏传 `email` / `firstName` / `lastName` 会被清空 |
| User Profile 把 `email` / `firstName` / `lastName` 设为**必填** | 任一为空 → 「Account is not fully set up」→ **账号登不上** |
| 授权属性未声明或允许用户自助修改 | 执行 `ensure-user-admin` 应用 `user-profile.json`：五项属性仅 admin 可维护，其余未声明属性为 `ADMIN_EDIT` |
| 自定义 `role` 与实际 realm role 不一致 | 实际权限以 realm role 为准；通过控制台或命令行改角色会同步两边并回读 |
| claim 是**令牌签发时的快照** | 平台管理面改权 / 删除会写 epoch，本副本旧令牌立即失效，跨副本有缓存 TTL；命令行与后台直改走对账窗口且只覆盖已有 `auth_epochs` 记录。刷新或重新登录后取得新 claim |

> User Profile 使用独立的 `deploy/compose/keycloak/user-profile.json`，不能塞进 realm 顶层；
> Keycloak 26 实测顶层 `userProfile` 返回 HTTP 400。重建 realm 后执行
> `python3 scripts/keycloak-admin.py ensure-user-admin enterprise`，脚本通过 Admin REST
> 幂等应用 admin-only 权限与 `ADMIN_EDIT`，并配置用户管理服务账号。
>
> 完整说明见
> [deploy/compose/keycloak/README.md](../deploy/compose/keycloak/README.md#平台业务账号的管理enterprise-realm-的-4-个账号)，
> 入口视角见 [docs/access.md](access.md#七平台业务账号的管理)。

### 运维账号与 Docker 权限

本平台**统一以 root 身份运维**：`/opt/agent` 目录属主为 `root:root`，所有服务进程
（gateway / mcp-hub / agent-core / loopback-bridge / webui）均由 root 启动，
脚本与文档中的操作命令都按 root 口径书写，不再引入额外的普通用户。

```bash
# —— 目录属主（root）
chown -R root:root /opt/agent

# —— 服务以 root 启动
cd /opt/agent && set -a && . ./.env && set +a && \
  setsid npx tsx packages/gateway/src/main.ts > data/logs/gateway.log 2>&1 < /dev/null & disown
```

root 已内置 Docker 客户端访问权限（`/var/run/docker.sock`），无需再 `usermod -aG docker`：

```bash
docker ps
```

### loopback-bridge：容器怎么访问宿主上的平台服务

平台服务（网关 8080 / MCP Hub 8091-8093）以**宿主进程**运行，且只绑 `127.0.0.1`。
而容器内的组件（如 DB-GPT）要用 `host.docker.internal:8080` 访问它们 ——
`host.docker.internal` 解析到的是 docker0 网关地址（`172.17.0.1`），
那里本来什么都没有。**loopback-bridge** 就是在 `172.17.0.1` 上建代理、
把流量转回 `127.0.0.1` 的那一环：

```bash
cd /opt/agent && set -a && . ./.env && set +a && \
  setsid npx tsx scripts/loopback-bridge.ts > data/logs/loopback-bridge.log 2>&1 < /dev/null & disown
```

`scripts/start-all.sh` 会自动拉起它。

**它挂了会是什么症状**：DB-GPT 侧报
`LLMServer Generate Error, Please CheckErrorInfo.: Connection error.` → HTTP 400，
**而网关侧日志一切正常**（网关根本没收到请求）。症状极具迷惑性，
因为错误指向 DB-GPT，真正坏的是桥。

因此 `scripts/verify-heavy.sh` 里有一条直接检查
「`172.17.0.1:8080` 是否有监听」的守卫，桥一死立刻暴露。

> ⚠ 这个进程名（`loopback-bridge`）与 `mcp-hub` 的命令行相近，
> 批量重启平台服务时容易连带误杀 —— 误杀后 DB-GPT 会突然全线 400。

`scripts/start-heavy.sh` 与 `scripts/verify-heavy.sh` 会**自动探测** Docker 访问方式：
当前用户能直接执行 `docker` 就直连，否则回退 `sudo docker`。

**凭据路径**：模型 OAuth 凭证放在 `/root/.minimax/auth/prod/cn/mcode-public/auth.json`
（`root:root` `0600`），`.env` 的 `LLM_CREDENTIAL_FILE` 指向该路径 ——
平台不依赖任何普通用户的家目录，网关进程以 root 运行时可直接读取。

> ⚠ **凭据是活文件，不能用快照副本。**
> 该文件由 MCode CLI 维护，含 `accessToken` / `refreshToken` / `expiresAtMs`，
> 轮换方式是「写临时文件再 rename」——**原子替换**。
> 因此 `/root/.minimax/auth/prod/cn/mcode-public` 必须是**目录级**软链接：
>
> ```bash
> rm -rf /root/.minimax/auth/prod/cn/mcode-public
> ln -s /home/ibox/.minimax/auth/prod/cn/mcode-public \
>       /root/.minimax/auth/prod/cn/mcode-public
> ```
>
> **文件级软链接也不行**（它会钉在旧 inode 上，不跟随 rename）；
> **复制快照更不行**。
>
> 踩过的症状：复制了 08:49 的快照，MCode CLI 在 12:21 轮换后快照即失效，
> 网关把所有 provider 判为「未配置可用凭证」，`smart-model` 的
> minimax → deepseek → openai 逐级 failover 全部失败，最终报
> 「所有 Failover 目标均失败：provider 'openai' 未配置或未连接」。
> 而这条报错**指向 openai**，真正失效的却是 minimax —— 排查时极易被带偏。
>
> 长期解法：让 MCode CLI 本身以 root 运行，凭据就会自然落在
> `/root/.minimax` 下，届时不再需要这个链接。

> **关于 `/tmp` 的 sticky 位**：`/tmp` 是 `1777`，即便进程是 root，
> 也**不能 truncate** 别人拥有的文件（只能删除）。因此浏览器验收脚本的截图
> 必须由同一个用户创建 —— 全程用 root 跑即可，避免出现
> `EACCES: permission denied, open '/tmp/xxx.png'`。
> Playwright 浏览器缓存相应地放在 `/root/.cache/ms-playwright`。

#### 切到 root 时踩到的两个坑

**坑一：`chown -R root:root /opt/agent` 会打断容器的权限模型。**

Harbor 的数据目录是 bind mount 进容器的，而容器**不以 root 运行**：

| 容器 | 宿主目录 | 属主 |
|---|---|---|
| core / registry / jobservice / log / portal | `data/harbor/data/{registry,job_logs,ca_download,secret}` | `10000:10000` |
| db / redis | `data/harbor/data/{database,redis}` | `999:999` |

一旦被 `chown -R root:root` 改成 root，容器里的 postgres（uid 999）就**启动不了**
（PGDATA 权限校验失败），`harbor-db` / `harbor-redis` 直接 unhealthy，
连带 Harbor 验收从 21 项掉到 11 项。

**正确做法**：整目录归 root 时要**排除容器数据目录**：

```bash
chown -R root:root /opt/agent
# —— 立刻把容器数据目录的属主还回去
W=/opt/agent/data/harbor
chown -R 10000:10000 "$W/data/registry" "$W/data/job_logs" "$W/data/ca_download" "$W/data/secret"
chown -R 999:999    "$W/data/database" "$W/data/redis"
chmod -R o+rX "$W/harbor/common"; chmod 755 "$W/data"
```

（`scripts/start-harbor.sh` 启动时本来就会做这套修正；属主被改坏后
重启 `harbor-db` / `harbor-redis` 容器即可恢复。）

其余 bind mount 在 `deploy/compose/docker-compose*.yml` 里**全是 `:ro` 只读挂配置**，
归 root 完全没问题；平台栈的 PG / Redis / MinIO 用的是 named volume
（`eap-pg-data` / `eap-redis-data` / `eap-minio-data`），也不受宿主属主影响。

**坑二：`/tmp` 是 sticky 位目录，换用户后写固定路径会 EACCES。**

`/tmp` 是 `1777`（sticky）。即便进程是 root、有完整 capabilities，
也**不能 truncate** 别人拥有的文件（只能删除、不能覆盖写）。
所以上一次用普通用户跑过验收后，改用 root 再跑就会报：

```
EACCES: permission denied, open '/tmp/console-stream-1-empty.png'
```

验收脚本已就此加固：Harbor 的 push/pull 日志改用 `mktemp` 生成唯一名，
四个浏览器验收脚本在开始前先清掉本项目前缀的旧截图。
**根治办法仍是全程用同一个用户（root）跑验收。**

### 重型组件运维：RAGFlow / DB-GPT

```bash
# 启停（默认服务集已含 ragflow / db-gpt / mysql / infinity-ragflow）
./scripts/start-heavy.sh start ragflow db-gpt
./scripts/start-heavy.sh status
./scripts/start-heavy.sh logs ragflow

# 单独跑功能验收
python3 scripts/verify-ragflow.py     # 端到端 10 项
bash scripts/verify-ragflow-logout.sh # 登出链路 19 项（含真实免密与缺失 id_token 分支）
python3 scripts/verify-dbgpt.py       # 端到端 19 项（API + Web + MCP Server + MCP 客户端）
python3 scripts/ragflow-sso.py verify  # RAGFlow ↔ Keycloak 账号打通（SSO 渠道/建号/提权）
bash scripts/verify-provider-credentials.sh # 厂商凭证管理 17 项（掩码/权限/不重启即生效/密文落库）

# 全量验收（含 RAGFlow / DB-GPT / Harbor / 出网代理等节，当前 61 项）
set -a && . ./.env && set +a && ./scripts/verify-heavy.sh
```

> **验收脚本要串行跑，不要并发**。实测并发执行 `e2e-check.sh` 与 `verify-heavy.sh` 时，
> 两者会同时对同一个 Keycloak 账号（`eap-admin`）发起 password grant，
> enterprise realm 的防爆破保护（`bruteForceProtected=true`）在并发下会出现
> 计数错乱，随机报 `invalid_grant / Invalid user credentials`，
> 表现为某一侧凭空少 2 项 —— 这是**脚本互相抢**导致的偶发，不是功能回归。
> 单独跑两个脚本都是满过（e2e-check 42 项、verify-heavy 64 项）。

| 组件 | 宿主端口 | 容器名 | 关键依赖 |
|---|---|---|---|
| RAGFlow API / Web | 9380 / 8095 | `eapheavy-ragflow` | mysql、infinity-ragflow、tei |
| RAGFlow 元数据库 | 3307 | `eapheavy-mysql` | — |
| RAGFlow 专用 Infinity | 容器内 23817/23820 | `eapheavy-infinity-ragflow` | — |
| DB-GPT 模型 API Server | 8094 | `eapheavy-dbgpt` | postgres、agentgateway |
| DB-GPT Web Server | 8096 | `eapheavy-dbgpt` | postgres、agentgateway |
| DB-GPT MCP Server（适配器） | 8097 | `eapheavy-dbgpt` | DB-GPT 自身 |

DB-GPT 容器内四个进程：`controller`（8000）、`worker`（8001）、`apiserver`（8092）、
`webserver`（8093）+ MCP Server 适配器（8094）。日志分别在 `/app/logs/` 下的
`controller.log` / `worker.log` / `webserver.log` / `mcp_adapter.log` / `init_db.log`。

**DB-GPT 踩坑要点（均为实测踩中，非推测）：**

0. **0.9.x 从未发布** —— Docker Hub 56 个标签最高 `v0.8.3`、PyPI 最高 0.8.2、
   GitHub（`eosphoros-ai/DB-GPT`，注意组织名带连字符）56 个 tag 最高 `v0.8.3`，
   且 **main 分支版本号仍是 0.8.3、CLI 无 `mcp` 子命令**。升级不是解法。
0.1 **官方镜像缺 `psycopg2`** —— webserver 元数据库用 `postgresql` 时会
   `ModuleNotFoundError: No module named 'psycopg2'`。用 `deploy/compose/dbgpt/Dockerfile`
   打补丁层装 `psycopg2-binary`（基础层复用，不重下 21GB）：
   ```bash
   docker build -t eapheavy/dbgpt:0.8.3-pg -f deploy/compose/dbgpt/Dockerfile deploy/compose/dbgpt
   ```
0.2 **非 SQLite 元数据库不会自动建表** —— DB-GPT 只对 SQLite 走 `db.create_all()`；
   postgres 分支只打印 warning 要求手工执行 `assets/schema/dbgpt.sql`，而那份脚本是 **MySQL 方言**，
   镜像里的 alembic `versions/` 也是空的 → 表建不出来，报 `relation "dbgpt_serve_flow" does not exist`。
   已用 `deploy/compose/dbgpt/init_db.py`（SQLAlchemy `create_all()`，方言无关 + 全量模型扫描导入）解决，
   实测建出 63 张表。
0.3 **`[service.web.database] type` 必须是 `postgresql`** —— 写 `postgres` 直接启动失败。
0.4 **PG 不接受 `TEXT(2147483647)`** —— DB-GPT 模型用 `Text(length=2**31-1)`（MySQL/SQLite 写法），
   需 SQLAlchemy 编译钩子渲染成 `TEXT`（已在 init_db.py 内）。
0.5 **`app.on_event("startup")` 无效** —— DB-GPT 的 app 设了 `lifespan_context`，
   FastAPI 会静默忽略 on_event 处理器；要用 `dbgpt.util.fastapi.register_event_handler`。
0.6 **FastMCP 默认绑 127.0.0.1:8000** —— 与 controller 端口冲突，必须显式设
   `mcp.settings.host` / `mcp.settings.port`。
0.7 **改 bind-mount 的脚本后要 `restart` 容器** —— `up -d` 不会因挂载文件内容变化而重启进程。
0.8 **DB-GPT 的 Text2SQL 生成结果有方言抖动** —— 演示数据源注册为 `db_type="sqlite"`
   （`deploy/compose/dbgpt/mcp_adapter.py`），但模型偶尔会生成 **PostgreSQL 方言**的 SQL
   （实测出现 `order_date::date < DATE '2024-12-01'`），
   SQLite 不认 `::` 转型 → `sqlite3.OperationalError: unrecognized token: ":"`，
   表现为 `chatbi.query` 偶发失败（同一份脚本单跑可通过，属模型输出不确定性而非链路故障）。
   收敛办法：在数据源描述/提示里显式声明方言，或让验收脚本对生成的 SQL 做方言校验后重试。

**RAGFlow 踩坑要点（均为实测踩中，非推测）：**

1. **Infinity 版本必须隔离** —— RAGFlow 内置 `infinity-sdk` 走**线上协议 0.6.7**，
   服务端 0.7.5 会报 `(2004, 'Expected version index: 0.7.5, connecting version: 0.6.7')`。
   RAGFlow 必须连 0.6.5 实例（`deploy/compose/ragflow/infinity_conf_v065.toml`）。
   注意该文件里的 `version = "0.6.7"` 指的是**线上协议版本索引**，不是发布版本号 ——
   写成 `"0.6.5"` 会让服务端拒绝 0.6.7 客户端，表现为 Thrift `recv_Connect` **无限阻塞不报错**
   （必须用 `py-spy dump` 抓栈才能定位）。
2. **RAGFlow 必须声明 TEI profile** —— 源码是子串匹配 `"tei-" in COMPOSE_PROFILES`，
   且 `TEI_MODEL` 必须等于 `llm` 表里 Builtin 模型的 `llm_name`（`BAAI/bge-m3`）。
3. **RAGFlow 必须设置 `HF_ENDPOINT`** —— DeepDoc 分词器需经镜像站下载（直连 huggingface.co 不可达），
   缺失时解析任务会**卡死在 progress 0.0023**。当前用 `https://hf-mirror.com`。
4. **DB-GPT 后台进程秒退** —— 重定向日志的 `/app/logs` 目录必须先 `mkdir -p`，否则 controller / worker 立即退出。
5. **端口冲突** —— DB-GPT 默认 8092 与平台 ChatBI MCP 撞车；RAGFlow Web 默认 80 是特权端口。
   分别移至 8094 / 8095。
6. **Infinity Thrift 连接池必须留够余量**（详见下方「排障」章）—— RAGFlow 每个进程会**预建**
   32 条 Thrift 连接，容器内 3 个进程合计 96 条；一旦超过 Infinity 的连接上限（默认 64），
   `task_executor`（唯一注册 Redis 消费者的进程）会**永久卡死**在握手，解析任务全部堆积。
   现已通过 `deploy/compose/ragflow/eap-entrypoint.sh` 把 `max_size` 收敛到 8（合计 24 条），
   并把 Infinity 的 `connection_pool_size` 提到 256 作为纵深防御。

**RAGFlow ↔ Keycloak 账号打通（SSO）**

RAGFlow 0.22 自带第三方登录渠道，本项目把 Keycloak 配成它的身份源：
登录页点 "Keycloak" → Keycloak 授权 → 回调 `/v1/user/oauth/callback/keycloak` →
RAGFlow 按 userinfo 的 email **自动建号**。

启用需要三个动作（缺一不可）：

```bash
# 1) 客户端进 realm（realm 文件是事实来源；已有 realm 不会因改文件自动生效）
# 管理脚本默认读取 deploy/compose/.env 的 KEYCLOAK_ADMIN / KEYCLOAK_ADMIN_PASSWORD；
# 也可用 KC_ADMIN_USER / KC_ADMIN_PASSWORD 显式覆盖。
python3 scripts/keycloak-admin.py apply-client enterprise eap-ragflow

# 2) 变量就位（deploy/compose/.env）：
#    EAP_PUBLIC_KEYCLOAK_ORIGIN   浏览器访问 Keycloak 的地址
#    EAP_PUBLIC_RAGFLOW_ORIGIN     浏览器访问 RAGFlow 的地址（同时是 SSO 回调地址）
#    RAGFLOW_OAUTH_CLIENT_ID / RAGFLOW_OAUTH_CLIENT_SECRET  与 realm 里的 eap-ragflow 一致
#    4 个都为空 → 不启用 SSO（仅本地账号）；只配一半 → 容器启动直接失败

# 3) 重启 RAGFlow 加载 oauth 配置（改 env 后必须重建容器，up -d 会因 env 变化自动 recreate）
./scripts/start-heavy.sh start ragflow
docker logs eapheavy-ragflow 2>&1 | grep eap-sso   # 打印实际生效的授权/回调地址

# 验收（幂等：管理员未提权会自动补提权）
python3 scripts/ragflow-sso.py verify
```

轮换已有 `eap-ragflow` 客户端的密钥时，不能只改 `.env`：Keycloak 与 RAGFlow 必须同步更新。
下面的命令通过 Admin REST 生成新密钥并打印到终端，然后立即把输出值填入
`deploy/compose/.env` 的 `RAGFLOW_OAUTH_CLIENT_SECRET`，再重建用到它的组件：

```bash
python3 scripts/keycloak-admin.py rotate-secret enterprise eap-ragflow
# 将上面输出的新密钥写入 deploy/compose/.env 后再执行下一条
./scripts/start-heavy.sh start ragflow keycloak
```

> **两个容器都要重建**：RAGFlow 侧要用新密钥（env 变更 → 重建）；
> Keycloak 侧也要重建，让容器的环境变量与 `.env` 保持一致 —— 否则将来
> realm 被重新导入时（见 9.4.3），会用容器里的**旧**环境变量写回旧密钥，
> 与 `.env`、与 RAGFlow 侧对不上，表现为「SSO 突然全挂」。
> `docker compose up -d` 检测到 env 变化会自动重建；`docker restart` 不会。

生成新密钥后旧密钥立即失效，因此上述步骤之间存在短暂的 SSO 登录中断。`apply-client`
只负责创建客户端或更新非密属性，并会先核对已有客户端密钥；发现不一致时直接退出。
初始 realm 导入仍从同一个 `.env` 变量取得密钥，不要把轮换后的值写回 realm 文件。

> **管理凭据的变量名不要混用**：
> - `KC_ADMIN_USER` / `KC_ADMIN_PASSWORD`（`scripts/keycloak-admin.py`）= **master realm**
>   的系统管理员，与 `deploy/compose/.env` 的 `KEYCLOAK_ADMIN` / `KEYCLOAK_ADMIN_PASSWORD` 同源；
> - `RAGFLOW_SSO_ADMIN_USER` / `RAGFLOW_SSO_ADMIN_PWD`（`scripts/ragflow-sso.py`）=
>   **enterprise realm** 的演示管理员。
>
> 两者属于不同 realm，混用会直接认证失败。master realm 的管理员是独立的
> `kc-admin`（永久管理员，已删除临时引导管理员），与 enterprise 的 `eap-admin`
> **不同名**——浏览器密码管理器不会再把两个站点匹配到同一份凭据。
> `scripts/ragflow-sso.py` 仍兼容旧的 `KC_ADMIN_USER` / `KC_ADMIN_PWD`，但会打印弃用提示。

要点：

- **Keycloak 客户端的 `redirect_uri` 必须与 RAGFlow 侧配置的完全一致**，
  否则 Keycloak 直接 `invalid_redirect_uri`；
- **浏览器侧与后端侧必须同 Host** —— Keycloak 动态 hostname 下令牌 `iss` 跟随签发时的
  请求 Host，后端侧若换成容器内 `keycloak:8080`，userinfo 会 401（详见 `docs/access.md` 6.8）；
- **登录页会被 Keycloak 接管** —— nginx 把 `/login` 拦到 `/login-sso.html`（中文说明页 +
  兜底链接）再跳 Keycloak；`/login?local=1` 保留 RAGFlow 原生的本地账号表单。
  片段由 `eap-entrypoint.sh` 在容器启动时生成（`/etc/nginx/sso/ragflow-sso.conf`），
  未启用 SSO 时不生成，登录页保持原样；
- **企业 SSO 登出会一并结束 Keycloak 会话**；本地账号只退出 RAGFlow，不修改企业 SSO。
  后端补丁 `deploy/compose/ragflow/eap-patch-sso-logout.py` 固定 LocalProxy 背后的 ORM 用户对象，
  确保 `INVALID_...` token 真正落库（旧 token 请求返回业务码 401）；OAuth 回调时写
  HttpOnly Cookie `eap_kc_id_token`，登出时按渠道写 `eap_sso_logout=keycloak|password`。
  nginx 对企业 SSO 跳 `end_session`：有 `id_token_hint` 时静默结束；缺失时进入 Keycloak
  确认页，用户确认后才回 `/logout-done.html`，不会提前展示成功。端到端验收：
  `./scripts/verify-ragflow-logout.sh`。Cookie 为 HttpOnly + SameSite=Lax，HTTPS 对外地址自动加 `Secure`。
  控制台本地令牌不会被跨应用立即清除；已打开的控制台可能继续使用现有 token 到过期，
  下次重新 OIDC 认证才需要口令；
- **静默 `end_session` 需要 `id_token_hint`** —— 只给 `client_id` +
  `post_logout_redirect_uri` 时 Keycloak 26.0.8 会弹「Do you want to log out?」确认页，
  用户确认后才结束会话；带 `id_token_hint` 才 302 直接跳回并终止会话。
  id_token 过期不影响（`end_session` 只取 token 里的 `sid`，不校验 `exp`，实测）；
- **`post.logout.redirect.uris` 多值分隔符是 `##`** —— 逗号 / `+` / 换行都无效（返回 400
  `invalid_redirect_uri`），`##` 可以；且支持 `*` 通配（本项目登记
  `${EAP_PUBLIC_RAGFLOW_ORIGIN}/*##http://127.0.0.1:8095/*`）。
  控制台侧因为只登记了单一 origin，仍保持**不带** `post_logout_redirect_uri` 的写法；
- **改 `deploy/compose/ragflow/nginx/*.conf` 后要重启容器** —— bind-mount 的**内容**变化
  不会触发 compose recreate，nginx 也不会重读配置（实测踩过：改完 `absolute_redirect off`
  却仍按旧配置返回绝对 Location）；
- **RAGFlow 没有提权 API** —— 用户创建接口一律 `is_superuser=False`，
  管理员由 `scripts/ragflow-sso.py promote` 直接改 `user.is_superuser`
  （与 RAGFlow 自身 `api/db/init_data.py` 建 root 账号的做法一致），改完立刻用
  `/v1/user/info` 复核；
- **本地账号保留兜底** —— `eap-admin@eap.local`（口令本地设置，本文不列出）仍可登录（普通权限），
  `REGISTER_ENABLED=0` 依旧关闭自注册；
- Keycloak 的角色（platform-admin / manager / employee）**不会**自动映射到 RAGFlow，
  需要映射时在 `scripts/ragflow-sso.py` 里按 email 建规则。

**排障：RAGFlow 解析任务卡死**

```bash
# 容器已加 SYS_PTRACE；py-spy 需现装（PyPI 可达）
TASK_EXECUTOR_PID=1234   # 示例，替换为实际 task_executor 进程号
docker exec eapheavy-ragflow sh -c "/ragflow/.venv/bin/py-spy dump --pid $TASK_EXECUTOR_PID"
```

**已定位的根因（实测，非推测）：Infinity Thrift 连接数打满 → 执行器握手永久阻塞。**

完整链路：

1. `infinity-sdk` 的 `ConnectionPool.__init__` 会**预建** `max_size` 条连接，不是懒建：
   ```python
   for i in range(max_size):
       self._create_conn()
   ```
2. RAGFlow 的 `rag/utils/infinity_conn.py` 写死 `ConnectionPool(infinity_uri, max_size=32)`，
   且 `InfinityConnection` 是 `@singleton` —— 但**每个进程各自一份**单例。
3. 容器内同时跑三个会调 `init_settings()` 的进程，各自建一个连接池：
   `ragflow_server` / `sync_data_source` / **`task_executor`**。
4. 3 × 32 = **96** 条，而 Infinity 的 `client_port` 连接上限默认 **64**
   （`infinity_conf_v065.toml` 的 `connection_pool_size`）。
5. 于是前两个进程各占满 32 条（合计 64 = 上限），**第 3 个进程 `task_executor` 的首条连接
   被 accept 但服务端不再分配处理线程** → Thrift `recv_Connect` **永久阻塞**（不报错、不返回）。
6. `task_executor` 卡死在 `init_settings()`，**从未加入 Redis 消费组** →
   文档解析任务全部堆积在队列，表现为 `run=RUNNING` / `progress` 冻结在 0.009 /
   `"N tasks are ahead in the queue"`。

**为什么难发现**：HTTP API 正常、健康检查全绿、TCP 也能连 —— 唯一异常是「没有消费者」。
`verify-heavy.sh` 现在会同时查三件事（进程在 / 日志里有 `Port: 23817 is healthy` /
连接数远离上限），避免这类「看着全绿其实没干活」的回归。

```bash
# ① 执行器是否完成握手（卡在握手时这行永远不会出现）
docker exec eapheavy-ragflow sh -c \
  "grep -l 'Port: 23817 is healthy' /ragflow/logs/task_executor_*.log | tail -1"

# ② RAGFlow→Infinity 的 Thrift 连接数（补丁后应为 24；接近 256 就会再次卡死）
docker exec eapheavy-ragflow sh -c \
  'cat /proc/net/tcp | awk "NR>1 && \$4==\"01\" && \$3 ~ /:5D09$/ {c++} END{print c+0}"'

# ③ 抓阻塞栈确认（应看到 recv_Connect 阻塞在 read）
TASK_EXECUTOR_PID=1234   # 示例，替换为实际 task_executor 进程号
docker exec eapheavy-ragflow /ragflow/.venv/bin/py-spy dump --pid "$TASK_EXECUTOR_PID"
```

**修复与预防**：

- `deploy/compose/ragflow/eap-entrypoint.sh` —— 启动前把 `max_size=32` 改为 `max_size=8`；
  若上游结构变化导致替换不生效，脚本**直接退出 1**，不允许「补丁没生效但服务照常启动」。
- `deploy/compose/ragflow/infinity_conf_v065.toml` —— `connection_pool_size` 由 64 提到 256。
- **重建 RAGFlow 后必须确认连接数回落到 ~24**；若持续增长，说明上游有连接泄漏，
  需同时重启 `infinity-ragflow` 清空服务端连接。

### 服务间静态凭证（`AUTH_SERVICE_TOKENS`）

DB-GPT 的 OpenAI 代理客户端、RAGFlow 等组件无法走 OIDC 流程，需要用静态 API Key 直调网关。
网关为此开了一条服务间凭证通道（详见 `docs/api.md` 4.3）：

```bash
# .env —— 格式：<凭证>:<角色>:<租户>:<部门>:<密级>
AUTH_SERVICE_TOKENS=eap-dbgpt-local-key:employee:t-default:dept-general:internal
```

关键约束：**只解决「怎么进来」，不解决「进来之后做什么」**。服务身份与用户身份走同一条链路，
策略引擎、三级预算、护栏、审计全部照常生效；角色非法时降级 `employee`；凭证不进日志。
默认不配置即关闭。上线前须替换为正式凭证，建议由 Vault / K8s Secret 注入。

### 9.4.3 realm 文件变更的生效方式

Keycloak 的 `--import-realm` 对**已存在**的 realm 是 `IGNORE_EXISTING`，改了 `realm-eap.json` 直接重启容器**不会生效**。
正确做法：

> **删除 realm 是破坏性操作**：未写回文件的用户、角色映射和客户端变更会丢失，SSO 会话也会失效。
> 先备份 Keycloak 数据库或数据卷并确认可以重建；生产环境优先用 `sync-users` / `apply-client`
> 做增量变更，不要直接执行下面的删除命令。

```bash
# 1. 用 master realm 管理员令牌删除旧 realm
KC=http://127.0.0.1:8082
AT=$(python3 scripts/keycloak-admin.py token)
curl -s -o /dev/null -w '%{http_code}\n' -X DELETE "$KC/admin/realms/enterprise" -H "Authorization: Bearer $AT"

# 2. 强制重建容器触发重新导入（约 60s）
#    --force-recreate 必须带：默认 `compose up -d` 只在 env 变化时才重建，
#    删完 realm 后 env 没变，不强制重建就不会重新导入。
./scripts/start-heavy.sh start --force-recreate keycloak
```

> **必须 recreate，不能只 `docker restart`**：realm 里的 `${...}` 占位符
> （`${EAP_PUBLIC_*}`、`${RAGFLOW_OAUTH_CLIENT_SECRET}`）是由 **Keycloak 容器自己的
> 环境变量**在导入时替换的。`docker restart` 只复用旧容器的环境变量快照，
> `.env` 改了也不会生效 —— 重新导入出来的 realm 会带着**旧值**（极端情况是
> 字面量占位符，表现为「登录后跳到无效地址」或「客户端密钥失效」）。
> `docker compose up -d` 会检测到 env 变化并重建容器；`--force-recreate` 是保险
> —— **删掉 realm 之后 env 没变，这时只有 `--force-recreate` 能触发重新导入**。
>
> 启动前 `scripts/start-heavy.sh` 会校验占位符：变量没设、或者有值但**没传进
> keycloak 容器**，都会直接拒绝启动。
>
> 重新导入后有两处要自己补（实测确认）：独立的 User Profile 配置不会随 realm 导入，
> 顶层 `userProfile` 会被 Keycloak 26 拒绝（HTTP 400），必须执行
> `python3 scripts/keycloak-admin.py ensure-user-admin enterprise` 应用 `user-profile.json`；
> 客户端 `attributes` 按版本可能被丢弃，至少执行下面两条恢复控制台 PKCE 与 RAGFlow SSO 属性：
> ```bash
> python3 scripts/keycloak-admin.py apply-client enterprise eap-webui
> python3 scripts/keycloak-admin.py apply-client enterprise eap-ragflow
> ```

导入是**严格反序列化**：realm JSON 里出现任何 Keycloak 不认识的字段（如 `UserRepresentation` 不支持的 `description`）
会导致**整个 realm 导入失败**，Keycloak 直接启动失败。改完先看容器日志确认 `Realm 'enterprise' imported`。

**Keycloak 踩坑要点（均为实测踩中，非推测）：**

1. **文件导入会丢内置 client scope** —— Keycloak 26 的 `--import-realm` **文件导入路径不会种下**
   `profile` / `email` / `roles` / `web-origins` / `acr` / `basic` 等内置 scope，
   而用管理 API 创建 realm 时才会。realm JSON 里一旦声明了 `clientScopes` 数组，导入结果就只剩数组里列出的那几个。
   后果：客户端 `defaultClientScopes` 被静默裁剪、access_token 缺 `sub` / `preferred_username` /
   `realm_access`（**所有用户 user_id 塌缩成同一个值，审计无法区分操作者**）、
   请求 `scope=openid profile` 报 `Invalid scopes`。
   已修：`realm-eap.json` 显式内联全部内置 scope 定义（副本见
   `deploy/compose/keycloak/builtin-client-scopes.json`），导入后 14 个 scope 齐备。
   复核：`python3 scripts/keycloak-admin.py scopes enterprise`
2. **Keycloak 固定给认证 cookie 打 `Secure; SameSite=None`** —— 明文 HTTP 下，
   Python 的 `http.cookiejar` 不回传该 cookie，表现为登录表单提交 400 +
   日志 `error="cookie_not_found"`。真实浏览器不受影响（Chrome / Firefox 把
   `http://127.0.0.1` 视为潜在可信源），已用真实 Chromium 端到端验证通过。
3. **管理 CLI 是公开客户端** —— `admin-cli` 不能用 `client_credentials` 取令牌
   （报 `Public client not allowed to retrieve service account`），
   必须用 `grant_type=password` + master realm 管理账号。
4. **失效的 `DISPLAY` 会让无头浏览器卡死** —— 本机残留 `DISPLAY=localhost:13.0`，
   Chromium 会去连它导致合成器不出帧，Playwright 的 `screenshot()` 与 `click()` 全部卡住。
   启动浏览器时清掉 `DISPLAY` 即可。
5. **`post.logout.redirect.uris` 的多值分隔符是 `##`** —— Keycloak 26.0.8 把该属性按
   **整串**匹配，`+` / 换行 / 逗号分隔全部无效（实测三种格式都返回 400
   `invalid_redirect_uri`）；**`##` 分隔的多值有效**，且支持 `*` 通配
   （实测 `http://<host>:8095/*` 能匹配 `http://<host>:8095/logout-done.html` 并 302）。
   → RAGFlow 侧据此登记 `${EAP_PUBLIC_RAGFLOW_ORIGIN}/*##http://127.0.0.1:8095/*`，
   登出后能回跳自己的「已退出」页。
   → 控制台侧因为只登记了**单一**对外 origin，仍保持**不带** `post_logout_redirect_uri`
   的写法（只带 `client_id` + `id_token_hint`，返回 200，SSO 会话确实结束）；
   → 另一个坑：只给 `client_id` + `post_logout_redirect_uri`（没有 `id_token_hint`）时，
   Keycloak 会返回**确认页**，需要用户确认后才结束会话；要静默结束必须带 `id_token_hint`。
   因此 RAGFlow 缺少 id_token 时走确认页，不能提前跳到「已退出」成功页。
6. **变量替换只在 `--import-realm` 路径生效** —— realm JSON 里的 `${EAP_PUBLIC_WEB_ORIGIN}`
   在**启动导入**（`--import-realm`）时会被替换成实际地址（实测 Keycloak 26.0：占位符
   被替换为 `http://198.51.100.77:5173`，无残留）。但 `kcadm.sh import` / REST
   `PUT /admin/realms/{realm}` **不走**这条链，占位符原样进入 URI 校验 → Keycloak
   **直接拒绝导入**（`validateClient` 报错），属于 fail-fast，不会静默写入字面量。
   手动导入前必须先 `sed` 替换（见 `deploy/compose/keycloak/README.md`）。
7. **变量缺失时 Keycloak 保留字面量且不告警** —— 这是最阴的坑：realm 里写了
   `${EAP_PUBLIC_WEB_ORIGIN}` 但环境变量没设，导入**不报错**，客户端的 redirect URI
   里就留着占位符，表现为「控制台登录后跳到无效地址」，极难定位。
   故 `scripts/start-heavy.sh` 在拉起 Keycloak 前强制校验该变量，未设置直接拒绝启动；
   可用 `./scripts/start-heavy.sh check` 单独校验（不启停任何服务）。
8. **realm 文件导入会丢弃 client 的 `attributes`** —— `--import-realm` 与 `kcadm.sh import`
   两条路径都会丢（实测 `attributes` 为 `{}`），`post.logout.redirect.uris` /
   `pkce.code.challenge.method` 不会随文件生效。生产环境这两项是由
   `scripts/keycloak-admin.py` 的补齐流程经管理 API 写入的，不是靠 realm 文件。
   → `realm-eap.json` 里的 `attributes` 只作**事实来源**：改完必须跑
   `python3 scripts/keycloak-admin.py apply-client enterprise eap-ragflow`，
   由它经管理 API 写进运行中的 realm（`apply-client` 会读同一份文件）。
   刚导入 realm、还没跑 `apply-client` 时，`post.logout.redirect.uris` 是空的 ——
   表现为 RAGFlow 登出后 Keycloak 返回 400 `invalid_redirect_uri`。
9. **`unknown model 'minimax' (2013)` = 把虚拟模型名当成了厂商型号** —— RAGFlow 报
   `Fail to access model(OpenAI-API-Compatible/minimax)` 且错误体来自 MiniMax
   （带 `request_id`、`bad_request_error`、错误码 2013），说明请求**直连了公有云**
   （`api.minimax.cn`）而不是网关。`minimax` 是**网关的虚拟模型别名**，只有网关认识；
   公有云只认真实型号（`MiniMax-M3.1-Flash` / `MiniMax-M3` / `MiniMax-M2.7-highspeed`）。
   → 正确填法：Base URL 指网关 `http://172.17.0.1:8080/v1`、模型名填虚拟模型名；
     要用公有云账号就把公有云接成网关 provider（见上文「接入 MiniMax 公有云」），
     RAGFlow 侧模型名用 `minimax-public`。
   → 快速判别：**看错误体里有没有 `request_id`**。有 → 是厂商返回的（说明直连了厂商）；
     没有 → 是网关自己的错误（如「虚拟模型 'X' 不存在或已禁用」）。
   → 另一条同源坑：即使 Base URL 指对了网关，模型名填真实型号也一样失败 ——
     网关只认虚拟模型名，真实型号会返回 404「虚拟模型 'X' 不存在或已禁用」。
10. **RAGFlow 表单里 API Key 填错 = 网关回 401「令牌无效或已过期」** ——
    报 `Fail to access model(OpenAI-API-Compatible/xxx).**ERROR**: AUTH_ERROR - Error code: 401
    - {'error': 'invalid_token', 'message': '令牌无效或已过期'}`，
    错误体是**网关自己**的格式（不是厂商格式），说明请求**到了网关**但鉴权没过：
    表单的 API Key 填成了厂商 key，而这里必须填**网关的服务间静态凭证**
    `eap-dbgpt-local-key`（根 `.env` 的 `AUTH_SERVICE_TOKENS`）。
    → 厂商 key 只放在**网关侧**（根 `.env` 的 `MINIMAX_API_KEY` / `MINIMAX_PUBLIC_API_KEY` 等），
      业务组件永远只拿网关令牌，不接触厂商凭证。
    → 错误体形状速查：带 `request_id` = 厂商返回的（Base URL 指到了厂商）；
      不带 `request_id` 且是 `invalid_token` = 网关鉴权失败（API Key 填错）。

### 部署环境参数与公网地址占位

本仓库为**公开仓库**，不内置任何部署环境的真实公网地址 —— 那等于对外公布目标地址。
约定：

| 位置 | 写法 | 说明 |
|---|---|---|
| 文档正文 / 表格 | `<公网IP>` | 占位符，读者自行替换 |
| 命令示例 | `$PUB_IP` / `$OFFICE_CIDR` | 用文档保留地址赋值，执行前替换 |
| Keycloak realm | `${EAP_PUBLIC_WEB_ORIGIN}` | 导入 realm 时由环境变量替换 |
| 验收脚本 | `EAP_PUBLIC_IP` / `EAP_CONSOLE_URL` | 脚本从环境变量读地址 |

实际取值集中在**内部参数表** `docs/internal/host-params.local.md`
（该目录已 gitignore，不在公开仓库内），用下面这个脚本生成：

```bash
./scripts/gen-host-params.sh 203.0.113.10 198.51.100.20/32
# 上述为文档保留示例地址，执行前必须替换
```

脚本会自动探测虚拟机内网 IP（默认路由的 src）与宿主内网 IP（默认路由的 via）；
公网 IP 优先用命令行参数，其次 `EAP_PUBLIC_IP` 环境变量，最后尝试外网探测，
办公出口也可通过 `EAP_OFFICE_CIDR` 提供。脚本会校验地址并拒绝 `0.0.0.0/0`，
公网 IP 探测失败时必须显式传参。它只生成参数表，不生成防火墙规则；
转发操作统一以 `docs/host-handoff.md` 为准。

#### 换公网 IP 后登录报 `Invalid parameter: redirect_uri`

**症状**：浏览器跳到 Keycloak 后返回 400，页面写着 `Invalid parameter: redirect_uri`。

**根因**：控制台的回调地址是 `window.location.origin + /auth/callback`（见
`apps/webui/src/oidc.ts` 的 `redirectUriOf`），而 Keycloak 的 `eap-webui` 客户端只认
**已登记**的 redirect_uri。realm 导入时用 `${EAP_PUBLIC_WEB_ORIGIN}` 占位替换，
但 **realm 已存在时 `--import-realm` 会跳过** ⇒ 换 IP 后重建容器也不会更新白名单。

**两步修**：

```bash
# 1) 改 .env 里的公网地址（只改这一处，其余引用 ${EAP_PUBLIC_IP} 会自动展开）
#    EAP_PUBLIC_IP=<新公网IP>
#    EAP_PUBLIC_WEB_ORIGIN=http://${EAP_PUBLIC_IP}:5173
# 2) 把新 origin 补进已存在 realm 的客户端白名单（幂等，已登记则跳过）
python3 scripts/keycloak-set-web-origin.py "http://<新公网IP>:5173"
# 3) 重启网关与 agent-core，让 KEYCLOAK_ISSUER 里的新 issuer 生效
bash /tmp/restart-stack.sh
```

> 第 1 步是给**以后重建 realm** 用的（新库导入时就带上新地址）；
> 第 2 步是给**当前这个 realm** 用的 —— 两者都要做，缺一个都会在下次换 IP 时再踩。
>
> 新地址验证通过后，建议把**旧地址**也从白名单移除（幂等，同样只改当前 realm）：
> `python3 scripts/keycloak-set-web-origin.py --remove "http://<旧公网IP>:5173"`，
> 否则旧入口的 redirect_uri 仍然被认，登录还能在那条域名上继续走。
>
> 验证：拿新地址的 redirect_uri 打授权端点应返回 200（不是 400）：
>
> ```bash
> curl -s -o /dev/null -w "%{http_code}\n" -G "http://127.0.0.1:8082/realms/enterprise/protocol/openid-connect/auth" \
>   --data-urlencode "client_id=eap-webui" --data-urlencode "redirect_uri=http://<新公网IP>:5173/auth/callback" \
>   --data-urlencode "response_type=code" --data-urlencode "scope=openid" \
>   --data-urlencode "state=x" --data-urlencode "nonce=x" \
>   --data-urlencode "code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM" --data-urlencode "code_challenge_method=S256"
> ```

> **踩坑**：`.env` 里同一个键写两遍是**静默**的 —— 后定义覆盖先定义，
> `docker compose config` 也只看最终值，不提示你哪条被覆盖了。
> 收敛后请对比收敛前后的 `docker compose config` 输出，确认生效值没变。
> 用 `./scripts/gen-host-params.sh` 之外的方式改 `.env` 时，同样注意这一点。
>
> `deploy/compose/.env` 曾有 11 个重复键（如 `KEYCLOAK_ADMIN` 既写 `admin`
> 又写 `eap-admin`），现已收敛为每个键只出现一次。

### 服务监听地址（回环收口）

平台服务默认**只绑回环**，由四个环境变量控制，默认值均为 `127.0.0.1`：

| 变量 | 作用 | 默认 |
|---|---|---|
| `GATEWAY_HOST` | agentgateway 监听地址 | `127.0.0.1` |
| `AGENT_HOST` | agent-core 监听地址 | `127.0.0.1` |
| `MCP_HUB_HOST` | MCP Hub 三个 MCP Server 监听地址 | `127.0.0.1` |
| `WEBUI_HOST` | 控制台预览服务监听地址 | `127.0.0.1` |

> **历史坑**：这几个值原先在代码里默认 `0.0.0.0`，而 `.env.example` 里**一个 HOST 键都没有** ——
> 照文档 `cp .env.example .env` 起步的人会把网关 / agent-core / MCP Hub 绑到**所有网卡**，
> 管理面直接暴露在局域网。现已改为代码默认 `127.0.0.1`，`.env.example` 也补齐了这四项。

容器化部署不受影响：`deploy/compose/docker-compose.yml` 里 `agentgateway` / `agent-core`
显式声明 `GATEWAY_HOST=0.0.0.0`，`mcp-hub` 显式声明 `MCP_HUB_HOST=0.0.0.0`，
供同网络容器按服务名互访。**宿主进程模式不要改成 `0.0.0.0`**。

容器访问宿主服务仍走 `scripts/loopback-bridge.ts`（见下节），与监听地址无关。

### 网络收口与容器回调（见 docs/network-access.md）

平台服务与容器端口已全部收口到 `127.0.0.1`。容器（DB-GPT）仍需回调宿主的网关与 MCP Server，
靠 `scripts/loopback-bridge.ts` 在 docker 网桥 `172.17.0.1` 上转发到 `127.0.0.1`：

```bash
# 检查回环桥是否在跑
tail -5 data/logs/loopback-bridge.log
# 容器侧验证
docker exec eapheavy-dbgpt python3 -c "
import socket
s=socket.create_connection(('host.docker.internal',8080),5); s.close(); print('容器 → 宿主网关 OK')"
```

> **踩坑**：`start-all.sh` 的兜底清理必须匹配到**真实进程命令行**，且不能误伤调用方。
>
> 一是模式要准：npm 会派生出三层进程 ——
> `npm exec tsx packages/gateway/src/main.ts`、`sh -c 'tsx' packages/gateway/src/main.ts`、
> `node .../tsx/dist/loader.mjs packages/gateway/src/main.ts`。
> 只有第一层含 `tsx packages/` 字样，后两层匹配不上，于是旧进程活下来继续占端口、
> 新进程端口冲突秒退，脚本却照常打印「启动成功」，**跑的还是旧代码**。
> 现在按入口路径（`packages/*/src/main.ts`、`scripts/loopback-bridge.ts`、`vite preview`）匹配。
>
> 二是不能误伤调用方：过宽的模式（如 `pkill -f loopback-bridge`）会匹配到执行脚本的终端，
> 把调用方自己杀掉。现在先收集自身与全部祖先 pid，清理时跳过它们。
>
> 三是启动要自检：端口可连接不等于服务就绪（旧进程占着端口时端口照样能连）。
> `start-all.sh` 先在启动前拒绝被占用的目标端口，再检查启动进程非退出/僵尸状态；
> Gateway、Agent、Web UI 必须返回健康 HTTP 响应，MCP 三端口和回环桥逐端口做 TCP 探测。
> 任一已启用服务未就绪就**以非零码退出并指明是哪个服务** —— 不要再出现「改了包但跑的还是旧代码」。
>
> 失败信息必须带**当前状态**：启动流程是「先停旧实例 → 再预检 → 再启动」，
> 所以预检失败时旧实例已经停了、新实例没起来，整个栈处于停止状态。
> 报错只写「端口被占用」会让调用方以为栈还跑着，把环境问题误判成代码问题；
> 现在失败信息一律说明「本机旧实例已停止、新实例未启动」。


### 知识库 PDF 增强能力（外部解析器 / 重排 / 上下文检索 / 视觉检索）

P0 基线（`local-text` 文本层解析 + 块级检索 + 页图预览）零外部依赖、默认可用。
以下 P1–P3 能力**默认关闭**，需部署外部服务并在 `.env` 配好对应变量后开启（设计见 `docs/knowledge-pdf-design.md` 第十、十一节）：

| 能力 | 开关 / 变量 | 外部服务契约 | 本机建议 |
|---|---|---|---|
| Docling 增强解析（推荐，MIT、CPU 可跑） | `KNOWLEDGE_PDF_PARSER=docling` 或上传 `?parser=docling`；`KNOWLEDGE_PDF_DOCLING_URL` | `POST <url>/parse`，body 为 PDF 二进制（`application/pdf`），返回统一 `ParsedDocument` JSON（`elements` / `markdown` / `pages` 任一种；Docling Serve 的 `document.md_content` 也可映射） | 官方 `quay.io/docling-project/docling-serve-cpu` 镜像要求 **x86-64-v3（AVX2）** 指令集；本机 Xeon E5-2697 v2 只有 AVX，容器直接 `Fatal glibc error: CPU does not support x86-64-v3`，**须部署在有 AVX2/GPU 的主机**上，再把 `KNOWLEDGE_PDF_DOCLING_URL` 指过去。仓库自带薄代理 `node scripts/knowledge-docling-proxy.mjs`（`127.0.0.1:5002/parse` → Docling Serve `/v1/convert/source`，把 `md_content`/`json_content` 归一化并保留 `prov.page_no` 页码） |
| MinerU 2.5 高精度/OCR | `KNOWLEDGE_PDF_MINERU_URL`；上传 `?parser=mineru` 或全局切换 | 同 `POST <url>/parse` 契约（包装 MinerU 的 `/file_parse` 输出） | **AGPL-3.0** 上线前过合规；1.2B VLM 建议 GPU 主机；本机 4 vCPU 无 GPU 默认关闭 |
| 扫描件 OCR | 配置了 Docling 或 MinerU 即可：扫件 `pdf_no_text_layer` 时自动改走外部解析器 | 同上 | 无外部解析器时仍明确拒收（`pdf_no_text_layer`） |
| Reranker（TEI `/rerank`） | `KNOWLEDGE_RERANK_ENABLED=true`、`KNOWLEDGE_RERANK_URL`（指向独立 TEI 实例）、`KNOWLEDGE_RERANK_TIMEOUT_MS` | TEI 重排接口：`POST <url>/rerank { query, texts }` → `[{ index, score }]`；TEI 一个实例只服务一个模型，需与 embedding 实例分开起容器 | **本机已部署并开启**：容器 `eap-tei-rerank`（`ghcr.io/huggingface/text-embeddings-inference:cpu-1.8` + `BAAI/bge-reranker-v2-m3` 2.27GB 模型，绑定 `127.0.0.1:6385`——6381 被 `eapheavy-redis` 占用），启动参数需降批量 `--max-batch-tokens 1024 --max-client-batch-size 8 --max-concurrent-requests 16`（默认 16384 在 4 核 CPU 上预热会卡住）。注意 `Alibaba-NLP/gte-multilingual-reranker-base`（`GteForSequenceClassification`）**不被该 TEI 镜像的 Candle 后端支持**（实测 `Model is not supported`）；ORT 后端需要 `onnx/model.onnx`。**实测**：4 条黄金查询带重排共 ~7s（约 1.7s/次），Hit@K 4/4 |
| Contextual Retrieval | `KNOWLEDGE_CONTEXTUAL_CHUNKS=true`；可选 `KNOWLEDGE_CONTEXTUAL_LLM_MODEL`（默认 `fast-model`）；配了 `KNOWLEDGE_CONTEXTUAL_LLM_URL`+`_MODEL` 时走外部 OpenAI 兼容 `/chat/completions`（另需 `_API_KEY` 可选） | **不配 URL 时走平台虚拟模型（LlmRouter）**：直接复用已配置的 MiniMax 等厂商凭据（`providers` 里的 `minimax` 走 OAuth 凭据文件），无需在 env 里放 key；涉密身份被 `deny-confidential-egress` 拒绝时跳过 | **本机已启用**（`.env`：`KNOWLEDGE_CONTEXTUAL_CHUNKS=true`、`KNOWLEDGE_CONTEXTUAL_LLM_MODEL=fast-model`）：实测用 `eap-ops`（platform-admin/internal）上传 2 页 PDF，2 个 child 块均生成中文 `context_summary` 并落库（`knowledge_chunks.context_summary`）；单次 2 块生成耗时约 26s（fast-model 的 MiniMax-M2.7-highspeed 是推理模型，需 `maxTokens` 预算给足 1024，120 时正文常为空）；上传失败/超时/策略拒绝只跳过不阻塞 |
| 视觉检索（P2/P3） | `KNOWLEDGE_VISUAL_ENABLED=true`、`KNOWLEDGE_VISUAL_URL`、`KNOWLEDGE_VISUAL_ALL_PAGES`（默认只对 `quality=low` / 外部解析器产物建向量） | `POST <url>/embed { texts?: string[], images?: base64[] }` → `{ embeddings: number[][] }`（单向量；多向量 MaxSim 放服务侧适配） | 需 GPU 多模态模型（ColQwen/ColPali 系）；无 GPU 不开 |
| 黄金集评测 | `node scripts/eval-knowledge-pdf.mjs --golden <文件> --user eap-demo --top-k 5` | 无（直接调 `/v1/knowledge/search`） | 样例 `tests/fixtures/knowledge/golden.local.json`（本机演示库 10 条基线）与 `golden.sample.json`（PDF 页码版式样例）；换 embedding/reranker 前用同一份黄金集对比 Hit@K / 页码命中 |

验证顺序建议：先起 Docling（或轻量 reranker）→ 配 env 重启 gateway 与 mcp-hub → 用 `scripts/verify-console-knowledge-pdf.mjs` 与黄金集验证 → 再逐步打开上下文/视觉开关。

本机 reranker 复现（推荐用仓库里的 compose 文件；当前运行中的容器 `eap-tei-rerank` 就是按下面同样的参数 `docker run` 起的）：

```bash
cd deploy/compose && docker compose -f docker-compose.reranker.yml up -d
```

等价的手工 `docker run` 命令（已执行并启用；重启后仍然生效，容器 `--restart unless-stopped`）：

```bash
# 模型：/opt/agent/data/models/bge-reranker-v2-m3（config/tokenizer/model.safetensors，从 hf-mirror 下载）
docker run -d --name eap-tei-rerank --restart unless-stopped \
  -p 127.0.0.1:6385:80 \
  -v /opt/agent/data/models/bge-reranker-v2-m3:/data/model:ro \
  -e RAYON_NUM_THREADS=4 -e HF_ENDPOINT=https://hf-mirror.com \
  ghcr.io/huggingface/text-embeddings-inference:cpu-1.8 \
  --model-id /data/model --auto-truncate --port 80 \
  --max-batch-tokens 1024 --max-client-batch-size 8 --max-concurrent-requests 16
# .env：
# KNOWLEDGE_RERANK_ENABLED=true
# KNOWLEDGE_RERANK_URL=http://127.0.0.1:6385
# KNOWLEDGE_RERANK_TIMEOUT_MS=20000
# KNOWLEDGE_RERANK_MAX_CANDIDATES=20   # CPU 环境只重排前 N 条候选，其余原分排在后面
```

Docling 代理（在有 AVX2/GPU 的主机部署 Docling Serve 后，在网关所在主机运行即可）：

```bash
node scripts/knowledge-docling-proxy.mjs   # 默认 127.0.0.1:5002/parse → DOCLING_URL=http://127.0.0.1:5001
# .env：KNOWLEDGE_PDF_DOCLING_URL=http://127.0.0.1:5002  KNOWLEDGE_PDF_PARSER=docling
```

### 工作流运行环境巡检 / 清理（`scripts/ops-workflow-cleanup.mjs`）

本地/单机验收环境反复出现两类残留：Temporal 里触发器记录已删/已停用但 schedule 仍在按 cron 触发；以及在途运行被终止/进程崩溃后
Redis `eap:wf:concurrent:*` 过期并发租约把新运行挡成 `429 too_many_running_runs`。巡检脚本默认 **dry-run**：

```bash
node scripts/ops-workflow-cleanup.mjs            # 只检查并打印孤儿 schedule / 过期并发键
node scripts/ops-workflow-cleanup.mjs --apply    # 删除失效 schedule；仅当 DB 无任何非终态运行时清空并发键
```

安全口径：只要 DB 里还有 `queued` / `running` / `waiting_approval` 运行，脚本不会清空 Redis 并发键（只报告）。

> 注意：本地用 `vite preview` 代理控制台时，若后端反复重启，建议重启 `vite preview`（旧进程的 keep-alive 连接会偶发挂住
> 经代理的请求）；仓库自带的 `scripts/start-all.sh stop/start` 已用 pid 进程组 + 入口路径双重清理，不依赖临时脚本。

### 知识库 PDF 离线评测

`node scripts/eval-knowledge-pdf.mjs --offline` 不需要在线栈/Keycloak（需先 `npm run build:backend`）：默认读取
`tests/fixtures/knowledge/golden.offline.json`（4 份 PDF 夹具：两份中文制度 + 真实双栏 / 书签大纲 / 19 条用例，另含加密 PDF 失败断言），直接解析本地夹具并在内存 SQLite
建块级 BM25 索引，输出 Hit@K / Recall@K / 页码命中；**不设默认通过阈值**（只出指标）。
换 embedding / reranker / 分块改动前可先测离线基线并对比：

```bash
node scripts/eval-knowledge-pdf.mjs --offline --write-baseline tests/fixtures/knowledge/baseline.offline.json
node scripts/eval-knowledge-pdf.mjs --offline --baseline tests/fixtures/knowledge/baseline.offline.json
node scripts/eval-knowledge-pdf.mjs --offline --json
node scripts/eval-knowledge-pdf.mjs --offline --baseline tests/fixtures/knowledge/baseline.offline.json --fail-on-regression  # 可选的显式回归门
```

在线黄金集 `tests/fixtures/knowledge/golden.local.json` 为本机演示库（eap-demo 可见的 12 篇文本制度 + 2 份 PDF 夹具）的 **163 条真实条款**（含 46 条 PDF 页码期望；已剔除 7 条过于泛化的失败短子句），基线在 `tests/fixtures/knowledge/baseline.local.json`；需要全栈 + Keycloak：
```bash
node scripts/eval-knowledge-pdf.mjs --golden tests/fixtures/knowledge/golden.local.json --baseline tests/fixtures/knowledge/baseline.local.json
```
> 在线基线依赖本机演示库里已上传的两份 PDF 夹具（`差旅与报销管理制度（PDF夹具）` / `员工年假与考勤管理制度（PDF夹具）`，dept-finance，internal）；换环境重跑前先按 `docs/knowledge-pdf-design.md` 上传并审批，否则 PDF 用例会失败。

PDF 夹具（产物入库，CI 不重跑生成器）：`scripts/make-chinese-pdf-fixture.mjs`（`chinese-policy.pdf` /
`chinese-leave.pdf`，支持 `--only policy|leave`）与 `scripts/make-pdf-layout-fixtures.mjs`
（Chromium 真实双栏 `two-column.pdf` + 带 `/Outlines` 书签 `outlined.pdf`）。
