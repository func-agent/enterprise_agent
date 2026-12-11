# AGENTS.md —— 面向 AI 代理与新同事的工作约定

> **本文件只写「约定」，不写「教程」。**
> 具体命令一律以被指向的权威文档为准，不要在多个文件里复制同一份命令——
> 复制出来的副本一定会漂移。
>
> 本机专属信息（端口占用、容器名、凭据来源路径、IDE 坑）在 **`AGENTS.local.md`**，
> 该文件**不入库**（见 `.gitignore`）。

## 入门文档指针

| 你要做的事 | 去看 |
|---|---|
| 安装依赖、起服务、快速开始 | `README.md` 的「快速开始」 |
| 账号、角色、登录方式、取令牌 | `docs/access.md` |
| 服务启停、健康检查、故障处理、部署 | `docs/operations.md` |
| 门禁清单与已知盲区 | `docs/guards.md` |
| 门控契约（哪条路径上必须有哪道门控） | `docs/gating-contract.md` |
| 已知红项（R-01…） | `docs/known-red-items.md` |
| 实施路线图与每批验收门槛 | `docs/implementation-roadmap.md` |
| 本机环境（端口、容器、凭据来源） | `AGENTS.local.md`（不入库） |

---

## 一、技术栈与关键边界

### 1.1 仓库布局与依赖方向

monorepo（npm workspaces：`packages/*` + `apps/*`），TypeScript，Node 22+。

```
platform-core   ← 底座。不依赖任何 @eap/*（含自身包根）
   ▲   ▲   ▲
   │   │   └── agent-core（+ auth-middleware、workflow-core）
   │   └────── gateway（+ auth-middleware、mcp-hub）
   │   └────── mcp-hub
   └────────── auth-middleware
workflow-core   ← 只对 platform-core 做**类型**引用
webui           ← 浏览器端，不经包入口，直接读后端源码（见 1.2）
```

**方向是单向的**：`platform-core` 不认识任何上层包。
新增依赖前先看 `tests/arch-boundaries.test.ts`——它用 TypeScript compiler API
解析真实 AST 守这条线，违反会直接让 CI 变红。

### 1.2 契约单一来源：前端 alias 直读后端源码，**不能指包入口**

`apps/webui` 通过 alias 读后端**源码**，不是读 npm 包：

- `apps/webui/tsconfig.json` 的 `compilerOptions.paths`
- `apps/webui/vite.config.ts` 的 `resolve.alias`
- `vitest.config.ts` 的 `resolve.alias`

**为什么不能指包入口**：`packages/platform-core/src/index.ts` 会 `export * from './crypto.js'`
与 `./ids.js`，而这两个文件 `import { … } from 'node:crypto'`。
浏览器构建里没有 Node 内建模块，指包入口会直接构建失败。
所以 webui 只允许指**具体的子路径**（目前只有 `@eap/platform-core/types` 与
`@eap/workflow-core/*`），包根一律禁止（`tests/arch-boundaries.test.ts` 的 R6/R7 在守）。

**改契约时的正确做法**：改后端源码，webui 自动跟着变；
**不要**在 webui 里复制一份类型或常量。

### 1.3 启动步骤分级

启动不是「一堆 init 顺序调用」，而是有三级语义。**加新初始化步骤时必须先归级**：

| 级别 | 语义 | 本仓实例 | 失败时 |
|---|---|---|---|
| **必须成功** | schema 初始化、存储建连、默认租户/应用/知识文档播种 | `store.init()`；gateway 的 tenant / application / knowledgeDoc 播种 | **进程以非 0 退出**，不对外服务。`main().catch(…)` → `process.exit(1)`，已是现有行为 |
| **可降级** | 缓存、Redis 并发端口 | Redis 缓存初始化失败 → 降级为进程内缓存；Redis 并发端口连接失败 → 不启用该能力 | 打 WARN **继续服务**，能力标记为不可用并暴露在 `/healthz`（`eap.cache` / `eap.store`） |
| **幂等旁路** | 健康探测、预热 | 预热类调用 | 加超时，超时记 ERROR 后**放弃这一步**，不影响服务 |

**为什么分级要写死**：不分级就会出现两种坏结果——
「失败就该退出的初始化被 try/catch 吞了」（服务活着但不服务）、
「可降级的能力没降级」（一个可选依赖拖垮整个平台）。

**超时预算在哪**（`packages/platform-core/src/config.ts`）：
`PG_CONNECT_TIMEOUT_MS`(5s) / `PG_STATEMENT_TIMEOUT_MS`(120s) /
`PG_INIT_QUERY_TIMEOUT_MS`(130s) / `PG_INIT_TIMEOUT_MS`(180s) /
`REDIS_CONNECT_TIMEOUT_MS`(5s) / `REDIS_INIT_TIMEOUT_MS`(25s)。
**不要硬编码秒数**，一律走配置项。

**排障时的一条已知行为**：网关的 `process.on('unhandledRejection', …)`
（`packages/gateway/src/main.ts`）是**记日志后继续服务**，不是退出。
把一次偶发 rejection 归因成「stream 挂了」之前，先在日志里找到
`未处理的 Promise rejection` 这条记录，并关联请求 traceId；
**没有这条日志证据时，不能把它当成某个验收失败的原因**。

### 1.4 Git 操作纪律

- **禁止 `git add -A` / `git add .`**——只 `git add` 自己改过的文件。
  这个仓库里有大量**故意不入库**的文件（对比调研文档、内部参数表、TLS 私钥、
  `.env`、运行时数据），`add -A` 会把它们带进提交。
- 提交前自查 `git diff --cached`，确认暂存区里只有本次要交付的文件。
- 不提交别人的改动：工作区里出现你没改过的修改时，先问，不要顺手带上。

### 1.5 测试纪律

- **聚焦测试**（`npx vitest run tests/xxx.test.ts`）只用于**快速定位**，
  **不替代**交付前的标准 `npm run build` + `npm test`。
- 真实外部服务（PostgreSQL / Redis / 模型 Provider）与浏览器套件
  **按改动相关性执行**，不要求每次都跑全量。
- **没跑的必须在交付记录里写清**：原因（费用 / 环境限制 / 无关）、
  以及因此**未覆盖**的部分。不要写「已验证」了没验证的东西。

---

## 二、测试范围对照表

改了什么，就跑什么。右边一列是**下限**，不是上限。

| 改动位置 | 至少要跑 |
|---|---|
| `packages/<pkg>/src/<x>.ts` | `tests/<x>.test.ts` 及**引用了它**的其它测试 |
| `apps/webui/src/<x>.tsx` | 对应 `tests/*.test.ts`（前端纯函数）+ 相关 `scripts/verify-console-*.mjs` |
| `packages/*/src/store/*` | 追加 `tests/workflow-store.test.ts`、`tests/workflow-resilience.test.ts` |
| `packages/*/src/http/*`、`auth/*` | 追加 `tests/auth.test.ts`、`tests/oidc-identity.test.ts` |
| 公共模块或跨包契约 | **放大回归范围**并在交付记录里说明放大了什么、为什么 |
| 依赖方向 / 包入口 / webui alias | `tests/arch-boundaries.test.ts`、`tests/webui-bundle.test.ts` |
| UI 令牌、字号、圆角、语义色 | `tests/ui-tokens.test.ts` |
| 触控目标与真实渲染尺寸 | `scripts/verify-console-touch-targets.mjs`（需全栈，**不在 CI**） |

**交付前的标准动作**（无论改了什么）：

```bash
npm run build     # 6 个后端包 tsc -b + webui vite build
npm test          # vitest 全量
npm run typecheck # 含 tests/ 目录
```

带真实依赖跑全量（CI 就是这么跑的）：

```bash
WORKFLOW_TEST_POSTGRES_URL='postgres://postgres:postgres@127.0.0.1:5432/eap_workflow_test' \
WORKFLOW_TEST_REDIS_URL='redis://127.0.0.1:6379' \
npx vitest run
```

**完整浏览器 / 外部服务套件要单独列明**：哪些跑了、哪些没跑、为什么。
默认 `npm test` 会静默跳过依赖 PG/Redis 的用例（见 `docs/known-red-items.md` R-03），
「本地全绿」不等于「存储契约验过了」。

---

## 三、交付记录格式

每次交付都要有一条记录，**表格照抄 `docs/ui-consistency-fixes.md` §二 的列**：

| 字段 | 要求 |
|---|---|
| 需求来源 | 哪份文档 / 哪个 issue / 谁提的 |
| 根因 | **证据**（文件:行、实测输出），不是猜测；假设要单独标「假设」 |
| 改法 | 改了什么、为什么这么改 |
| **刻意不做** | 想过但**故意没做**的，以及为什么不做 |
| 行为变化 | 用户能看到的变化（没有就写「无」） |
| 验证 | **精确条数**（如「58 文件 / 776 用例」），不是「测试通过」 |
| **未执行** | 没跑的套件 + 原因 + 因此未覆盖的部分 |
| 状态 | `open` / `done` / `blocked` |
| 日期 | `YYYY-MM-DD` |

两条硬规矩：

1. **「刻意不做」和「未执行」必须写**。只写做了什么，等于没写。
2. **验证写精确条数**。「测试通过」无法判断是不是空跑；
   本仓有「计为 passed 但断言数为 0」的假绿用例（R-05），所以条数是硬要求。

---

## 四、Git 与 PR 约定

- **分支策略**：功能分支从 `main` 切出；当前工作分支为 **`roadMap`**
  （历史名为 `feat/workflow-v1`），CI 对 `main`、`feat/**` 与 `roadMap` 都会跑。
  ⚠ **改分支名必须同步 `.github/workflows/ci.yml` 的 `on.push.branches`** ——
  触发列表漏了这个名字，门禁就不会跑，而且没有任何报错（比没有门禁更危险）。
- **提交粒度**：按主题分提交，别把「门禁」和「文档」混成一个提交，
  也别把不相关的改动打包。每个提交自己应该能说清「改了什么、为什么」。
- **提交前自查**：

  ```bash
  git status --short
  git diff --cached          # 逐条看，确认没有误带文件
  ```

- **PR 描述分三段**：
  1. **概要** —— 每条 ≤ 40 字，一行一条。
  2. **根因与改法** —— 证据先行（文件:行、实测输出）。
  3. **验证** —— 精确条数 + **未执行**的部分。

- **不制造空提交**：没有实质改动就不提交，也不要为了「让 CI 有反应」而提交。
- **门禁变红先问是不是门禁自己错了**：改判据时必须做**反向验证**
  （故意写坏 → 必须变红 → 改回 → 必须变绿）。没有反向验证的判据不可信。
