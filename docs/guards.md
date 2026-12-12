# 门禁清点表

这份文件回答一个问题：**我们到底有哪些门禁、各自覆盖什么、盲区在哪。**

写它的理由：我自己犯过一个错——用一次 `grep` 的结果就下结论说「本仓库没有架构守卫」，
实际上 `tests/workflow-package.test.ts` 早就在做产物级的依赖面守卫。
**一次 grep 只能告诉你「现在有没有」，不能告诉你「有没有人在管」。**
所以这里逐条登记。

## 什么算「门禁」

进入 CI、nightly 或发布准入，**失败后能阻止某类改动合入或发布**的检查。

它既包括：

- **行为质量门禁** —— 验证功能与契约正确性的测试（被 `npm test` 必跑时同样能挡合入）
- **结构守卫** —— 校验依赖方向、manifest、构建产物、脚本内容的检查

**不算**门禁的：

- 只能在本地手动跑、失败也挡不住任何合入的脚本（本文档单列在 §四，并标注「不在 CI」）
- 只是「跑一下看看」的一次性验证

> **测试数量 ≠ 结构覆盖证明。** 97 个测试文件里，**只有 14 个真正在扫仓库结构**（见 §二）。
> 其余 83 个是行为测试：它们能挡住功能回归，**不能**拿它们证明「依赖方向没人动过」。

## 判据自检一栏的读法

| 记号 | 含义 |
| --- | --- |
| ✅ | 该检查**能自证失效**——断言里同时包含正反两例（既断言「该放行」也断言「该拒绝」），或判据本身唯一确定（结构扫描只有一种失败模式） |
| ❌ | 判据只断言了单一方向，或判据依赖字符串 / 正则匹配而**该匹配本身没有自检**——匹配规则写错时守卫会静默放行 |

**不允许留「—」。** 需要判据自检但暂未实现的，必须写明 ❌ 与补法。

---

> 📄 迁移器（B6）的评审入口：[`docs/storage-migration-review-brief.md`](storage-migration-review-brief.md)
> —— 一页纸，含「**要评审人拍板哪三件事**」。

## 一、CI 流水线本身

| 门禁 | 覆盖什么 | 扫描范围 | 已知盲区 | 判据自检 |
|---|---|---|---|---|
| `.github/workflows/ci.yml` | `npm ci` → `npm run build` → `npm run typecheck` → `npm test` → `node scripts/probe-startup-failure.mjs` → `npm audit --omit=dev` → `helm lint` + `helm template` | 整个仓库 | **不含浏览器验收**（9 个 `verify-console-*.mjs` 与 `e2e-check.sh` 都不在 CI）；不含真实 IdP / 商业模型 / 竞品服务；**不含 `npm run e2e`**；`npm audit` 只查生产依赖，查不到 devDependencies 的漏洞；**2026-12-08 之前这条流水线从未绿过**——20 次历史 run 全部卡在 `npm test`，根因见 R-06 | ❌ —— 触发范围已验证：run `47981772125`（head_sha `99fa9f2`，2026-12-08T03:49:11Z）**13 步全 success**（GitHub API 报的步数 = 当时 `ci.yml` 的 **7 个工作流步骤** + **6** 个框架动作），是本仓库 72 次 run 中唯一一次 success。concurrency 取消语义另行验证。**新增的两步已在真实 Actions 复验**：run `48018475278`（head_sha `3c30618`，2026-12-08T08:19:24Z）**15 步全 success**（= 当时 `ci.yml` 的 **9 个工作流步骤** + **6** 个框架动作），其中 `npm run typecheck` 与 `node scripts/probe-startup-failure.mjs` 都执行并成功 |
| `jobs.verify.concurrency` | 同 ref 只保留最新一次运行 | — | 取消掉的那次不再产出结论——**旧代码的失败会被直接抹掉**，需要历史结论时得去 Actions 历史里翻 | ✅ —— 分组键就是 `github.ref`，语义唯一 |
| `on.push.branches: [main, 'feat/**']` + `workflow_dispatch` | 让功能分支也进 CI | — | **没有 `paths:` 过滤是刻意的**：monorepo 跨包依赖多，路径过滤容易漏掉跨包改动。代价是纯文档改动也会跑一遍全量 CI | ✅ |
| `services: postgres:16` + `redis:7-alpine` | 给 `WORKFLOW_TEST_POSTGRES_URL` / `WORKFLOW_TEST_REDIS_URL` 提供真实依赖 | — | **CI 侧这两个变量是设了的**，所以 CI 能跑满 1402 项；**本地默认不设 → 静默跳过 125 项**（见 `docs/known-red-items.md` R-03）。这是 CI 与本地之间的覆盖差异 | ❌ —— 没有「本地跑测试时缺这两个变量要告警」的机制。补法：`vitest.config.ts` 在缺变量时打 warning 或加 `test:full` 脚本 |
| `npm run build`（`tsc -b` 6 个包 + webui vite build） | 类型检查与构建 | 6 个包的 TS + `apps/webui` 的 TSX | **不覆盖 `tests/`**（`tests/` 曾经完全不受类型检查：写 `const n: number = 'str'` 在 vitest 与 `tsc -b` 下都通过）；只证明能编译，不证明运行时行为正确；也不证明 webui 的 6 个 `FIELD_CLASS` 焦点样式真的生效 | ✅ —— 编译器就是判据 |
| `npm run typecheck`（`tsc -b` 6 个包 + `tsc -p tests/tsconfig.json --noEmit`） | 类型检查 | 6 个包的 TS + **`tests/**/*.test.ts` 及其 import 到的 `tests/helpers/*`** | 只做类型层检查，**不证明运行时行为正确**；`tests/tsconfig.json` 用 `moduleResolution: bundler`（因为 5 个测试直接 import `apps/webui` 源码，那些文件用无扩展名相对导入，NodeNext 下会报 TS2835）；`tests/tsconfig.json` 的 `include` 只有 `**/*.test.ts`，`tests/helpers/` 靠 import 传递纳入检查；**包根 import（`@eap/workflow-core`）走 node_modules 软链 → `dist/*.d.ts`**，而相对路径 import 走 `src/` —— CI 里 `npm run build` 先于 `npm run typecheck`，dist 是新的；**本地不先构建就可能对着旧 dist 做检查** | ✅ —— 编译器就是判据；**红-绿已实测**：往测试里写 `const n: number = 'str'`，`tsc -p tests/tsconfig.json` 报 TS2322，而 `vitest run` 照样 1 passed |
| `npm audit --omit=dev` | 生产依赖漏洞 | npm registry | `--omit=dev` 意味着 **devDependencies 完全不查**；npm registry 的 advisory 覆盖度不如 GitHub Advisory Database；**审计结果不阻断**——`npm audit` 退出码非 0 时该 step 会失败，但「用 shell 的短路命令吞掉退出码」在当前 workflow 里没有，行为正确；**该步骤会因 advisory 端点网络抖动而假红**（实测 3 次调用里前 2 次报 `audit endpoint returned an error`，退出码 1）；**这一层在 2026-12-08 之前从未被执行过**——20 次历史 run 全死在它前面一步 `npm test` | ❌ —— 没有「审计结果与历史基线对比」的机制，无法区分「新增漏洞」与「既有漏洞一直红」；也没有对端点抖动的重试。补法：Batch 1 的 B7 给该步骤加重试或降级为告警 |

> **CI 的「步数」是怎么算的（2026-12-10 复核）**：GitHub API 对每个 job 报的 step 数
> = **`ci.yml` 里的工作流步骤数** + **6 个框架动作**
> （`Set up job` · `Initialize containers` · `Post setup-node` · `Post checkout` ·
> `Stop containers` · `Complete job`）。
> 本仓的 `ci.yml` 现在有 **10 个**工作流步骤 → 近期 run 的 API 步数是 **16**；
> 早期 run 更少（`ci.yml` 逐步加过步骤）→ 历史上出现过 **13**（7 步）与 **15**（9 步）。
>
> ⚠ **此前本仓多处写「CI 11/11 步全 success」** —— 那个数字**从来没对过**
> （既不是工作流步骤数，也不是 API 步数）。
> 2026-12-10 逐个 run 用 API 复核后**统一改成「全部步骤 success」**——
> 该结论由 run 的 `conclusion: success` **直接蕴含**，**不含无法核实的分母**；
> 精确数字只留在**能当场核实**的两处（上面那两次历史 run）与**各批交付记录的当前 HEAD**。
> **为什么顺手查**：G-6 讲的就是「本地门禁不能替代当前 HEAD 的真实 CI 结果」——
> 一个**分母是编的**的 CI 记录，正好会削弱这条原则本身的可信度。

---

## 二、结构守卫（真正在扫仓库结构的，共 14 个）

| 门禁文件 | 覆盖什么 | 扫描范围 | 已知盲区 | 判据自检 |
|---|---|---|---|---|
| `tests/workflow-package.test.ts` | ① `packages/workflow-core/package.json` 里 `@eap/platform-core` 只能在 `devDependencies`（且版本锁 `1.0.0`）；② workflow-core 源码里对 `@eap/platform-core` **只做类型导入**；③ **构建产物 `dist/**/*.js` 里不出现 `@eap/platform-core`** | manifest / 源码 / **构建产物** | ① **只管 `workflow-core → platform-core` 这一条边**，其余 5 个包之间（gateway→agent-core、mcp-hub→…）**全不管**；② 不管 webui 引包根（`@eap/workflow-core` 包根在 webui 里已清零，但**无守卫**）；③ 源码扫描用 `readdir` **非递归**，只扫 `src/` 顶层文件——**今天 `workflow-core/src` 没有子目录，所以现在不漏**；一旦有人加 `src/foo/bar.ts` 就会静默漏扫；④ 只认 `import … from '@eap/platform-core'`，**漏** `export … from`、`import '@eap/platform-core'`（副作用导入）与动态 `import()`；⑤ 产物扫描**找不到 `dist/` 时直接 `return` 静默通过**——CI 里 `npm run build` 在 `npm test` 之前所以有效，**本地不构建就等于这条守卫是空跑**；⑥ 只查 `.js`，不查 `.cjs` / `.mjs` | ❌ —— 剥 `import type` 的正则（`/import\s+type\s+[^;]*?from\s+'[^']+';/g`）要求**单引号 + 结尾分号**，双引号或无分号的写法不会被剥离（这会误报变红，属保守侧）；但「`readdir` 非递归」与「dist 不存在就跳过」两处是**静默漏过**，没有任何自检。**补法**：改用 `readdir(dir, { recursive: true })`；`dist/` 不存在时改成 `expect(exists).toBe(true)` 而非 `return`；加一条「故意插入违规 import 能被抓住」的变异用例 |
| `tests/start-all.test.ts` | ① `scripts/start-all.sh` 里 `require_port_free` / `wait_service` 的行为契约（端口被占用必须失败且**说清「旧实例已停、新实例未起」**；非健康响应不能冒充就绪）；② 进程名带空格时不能掩盖僵尸状态；③ **MCP 三端口与回环桥都纳入预检和就绪检查** | **脚本源码 + 真实 bash 执行**（把脚本里的函数段抽出来 `source` 进子 shell 实跑） | ① 只截取 `# 端口是否可连接` 到 `case ` 之间的函数段，**脚本其余部分不在覆盖内**；② 用 `spawnSync('bash', ['-c', 'source "$1"…'])` 跑，**依赖 bash 与 python3 都在 PATH**；③ 断言用的是 `expect(source.match(/require_port_free mcp-/g)).toHaveLength(3)` 这类**正则计数**——脚本里多写一行注释就可能让计数变化，**没有「故意写错能被抓」的变异用例**；④ 不覆盖 macOS / 无 `python3` 的环境；⑤ **2026-12-08 之前**用「固定 100ms」同步子进程变僵尸，判据只在够快的机器上成立（R-10，CI run `48063633965` 红） | ✅ —— **正反成对**：「少一个 MCP 端口预检时计数判据必须变红」补上了正则计数的自检；「慢机器上子进程还没退出，僵尸判据也必须成立」补上了时序判据的自检。**反向验证已实测**：把同步方式换回固定等待 → 变红 `expected [ 'Z', 'X' ] to include 'S'` |
| `tests/demo-credentials.test.ts` | 演示账号口令的**跨语言口径一致性**：JS 侧（`scripts/demo-credentials.sh`）与 Python 侧（`scripts/keycloak-admin.py`、`scripts/config-ragflow-models.py`、`scripts/ragflow-sso.py`）推导出**同一个口令变量名**；env 文件解析、取值优先级（进程 → Compose → 根 env）、旧变量 `KC_PWD` 的归属主账号口径 | **真实执行 Python 脚本**（`importlib.util.spec_from_file_location`）与 shell 源码 | ① 只覆盖**口令变量名与取值来源**这一条线，不覆盖脚本的其它副作用；② Python 侧断言靠 `exec` 一段内联 Python 代码，**Python 版本差异**（如 3.9 vs 3.12 的 `dict` 行为）可能改变结果；③ 不覆盖 Windows 环境；④ 只用临时目录里的副本，**不校验仓库里真实的 `.env` 是否与脚本口径一致** | ✅ —— 正反成对：既断言「能取到正确口令」，也断言「取不到时明确报错」「旧变量归属正确」 |
| `tests/ci-gates.test.ts` | **类型门禁接线守卫**：`npm run typecheck` 脚本必须包含 `tests/tsconfig.json` 与 `--noEmit`；`.github/workflows/ci.yml` 必须真的执行 `npm run typecheck`；`tests/tsconfig.json` 必须 `noEmit` 且 `include` 覆盖 `**/*.ts` | manifest / workflow 文件 / tsconfig（**仓库结构**） | ① 只守「接线」，**不证明 `tsc` 本身判据正确**（那由编译器负责）；② 用字符串包含判断 CI 步骤，改写命令形态（如 `npm run typecheck -- --pretty false`）会误判变红；③ 不检查 `vitest.config.ts` 的 `include` 是否覆盖新测试文件 | ✅ —— **正反成对**：每条判据既断言「接线正确时通过」，也断言「接线被拆掉 / 命令形态相近时必须判失败」（`npm run typecheck-extra`、`npm run build` 都不得被误认成 typecheck 步骤；`include` 退回 `**/*.test.ts` 时必须能说明孤儿 helper 会漏检） |
| `tests/store-backend.test.ts` | ① 存储后端选择的契约：档位 `metadata` 落地 SQLite、档位 `postgres` 落地 PostgreSQL、**`STORE_KIND=postgres` 但缺 `POSTGRES_URL` 时必须启动失败**（不静默回落）、调用方给的 SQLite 路径不能把 PG 后端偷换掉；② **三个服务入口（网关 / Agent Core / MCP Hub）必须走 `createMetadataStore()`**，不得再出现各自内联的 `kind === 'postgres' && …` 写法 | 行为 + **三个服务入口的源码** | ① 只覆盖**选择逻辑**，不连真实 PG；② 不覆盖 `OBJECT_STORE_KIND` 等其它轴的同类错配；③ 源码扫描是**字符串判据** —— 改个写法（如解构出 `kind` 再比较）就绕过了 | ✅ —— 正反成对：既断言「配对时选对后端、配错时抛错」，也断言「三个入口都走工厂」，并有一条反向对照证明判据能抓住旧的内联写法 |
| `tests/arch-boundaries.test.ts` | **分层依赖方向守卫（Batch 1 / B1）**：用 TypeScript compiler API（不是正则）解析真实 AST，抽取每个源码文件引用的模块说明符。R1 `platform-core` 不依赖任何 `@eap/*`（**含自身包根**）；R2 `workflow-core` 不依赖 agent-core / gateway / mcp-hub / auth-middleware；R3 `auth-middleware` 不依赖 workflow-core / agent-core / gateway / mcp-hub；R4 `mcp-hub` 不依赖 workflow-core / agent-core / gateway；R5 `agent-core` 不依赖 gateway / mcp-hub；R6 webui 不得 import `@eap/platform-core` 包根（只允许 `/types`）；R7 webui 不得 import `@eap/workflow-core` 包根（只允许白名单子路径） | 各包 `src/**` 与 `apps/webui/src/**` 的 AST | ① 只管**包间**依赖，不管包内文件级分层；② 不检查 `package.json` 的 `dependencies` 声明（只查源码实际引用）；③ webui 白名单是**写死的子路径列表**，新增白名单要同时改代码与本行；④ 扫描的是源码不是产物 | ✅ —— **正反成对**：合成样本覆盖 `import` / `import type` / `import 'x'` / `export * from` / `export { x } from` / `export type { x } from` / 动态 `import()` 七种形态；**反向验证已实测**：webui 加 `import { uuid } from '@eap/platform-core'` → R6 变红（`apps/webui/src/_probe-arch.ts → @eap/platform-core`），移除后转绿 |
| `tests/webui-bundle.test.ts` | **webui 产物级守卫**：`dist/webui/assets/**` 里不得出现 Node 内建模块引用（`from "node:fs"` / `import "node:fs"` / `require("node:fs")` 及裸内建模块 `fs` / `path` / `os` …） | `dist/webui/assets/**` 的产物内容 | ① 只查**模块说明符位置**的引用，压缩后的 `{node:e}` 这类对象属性不算（否则整包都判红）；② 不查 `process.env` / `__dirname` 等非模块形式的 Node 痕迹；③ 产物不存在时本地跳过（CI 里 `build` 在 `test` 之前，缺产物会红） | ✅ —— **正反成对**：断言能抓住 `node:fs/promises`，也不误伤 `{node:e}` 与普通字符串；**反向验证已实测**：向产物注入 `import{readFile}from"node:fs/promises"` → 守卫变红并指出文件名与说明符 |
| `tests/ui-tokens.test.ts` | **UI 令牌门禁（Batch 1 / B2）**：R1 字号字面量 ≥ 12px（`.ts`/`.tsx` 内联 style 对象 + Tailwind 任意值类名 + CSS `font-size`）；R2 圆角白名单 2/4/8/12/999 px；R4 语义色族四角色齐全且不跨族互替（别名层 `--color-{族}-{角色}` 必须指向同族同角色）。**外加 R3 的元守卫** | `apps/webui/src/**` 的源码 + `apps/webui/src/styles.css` 的自定义属性结构 + R3 脚本本身 | ① **只查以数字开头的字面量**——`var()` / `em` / `%` 一律放行，因此**不校验令牌变量名**（拼错的 `--color-xxx` 抓不到）；② **不扫压缩产物**（上一轮踩过「压缩后 CSS 的 grep 形式」）；③ **不靠颜色字面量的正则**（上一轮踩过「正则只认 `rgba()`」，实际用的是 `oklch()`）——R4 走自定义属性的**结构**；④ R3（触控目标与真实渲染字号）**不在本文件**，单列为浏览器检查 | ✅ —— **正反成对**：R1 覆盖 `fontSize: 11`（我方真实盲区形态）、`text-[11px]`、`text-[0.7rem]` 三种形态，且不误伤 `12px` 档与 `em`；R2 白名单内放行、白名单外拦下、百分比放行；R4 覆盖「缺角色」「跨族互替」「别名层指错」三种破坏。**反向验证已实测**（临时文件）：① `apps/webui/src/_probe-ui.tsx` 放 `text-[11px] rounded-[7px]` → R1/R2 变红并报出文件路径；② `apps/webui/src/workflow/_probe-canvas.ts` 放 `fontSize: 11`（`canvas.ts:91` 历史盲区形态）→ R1 命中；移除后均转绿 |

| `tests/agents-doc.test.ts` | **根 `AGENTS.md` 指针守卫（Batch 1 / B3）**：① `AGENTS.md` 引用的**每个真实路径都存在**（占位符除外）；② `AGENTS.md` 里的**依赖方向图与仓库实际一致**；③ `AGENTS.local.md` **在 `.gitignore` 里**；④ 启动步骤分级表与交付记录 9 个必填字段**没被删掉**；⑤ webui alias 配置与文档说法一致 | `AGENTS.md` + `.gitignore` + `apps/webui/tsconfig.json` + 6 个包的源码 | ① 只查 `AGENTS.md` 自己，**不查 `AGENTS.local.md` 的内容**（那是不入库的本机文件，机器之间本来就不同）；② 依赖方向的校验是「platform-core 不依赖任何 `@eap/*`」+「workflow-core 只做类型引用」两条，**不是完整的依赖矩阵**（完整矩阵由 `tests/arch-boundaries.test.ts` 守）；③ 不检查 `AGENTS.md` 里**命令**是否真能跑通（那要真跑一遍） | ✅ —— **正反成对**：每条判据既有「现状正确时通过」，也有「现状被破坏时必须失败」的对照。**反向验证已实测**：把 `docs/guards.md` 改成 `docs/guards-renamed.md` → 守卫变红并**指名缺失路径**；从 `.gitignore` 移除 `AGENTS.local.md` → 守卫变红；还原后均转绿 |
| `tests/production-readiness.test.ts` | **生产准入判据自检（Batch 1 / B7）**：readiness 报告的每一项在各种部署形态下的结论 | `packages/gateway/src/production/readiness.ts` 的**纯函数**（只读 facts，不碰 IO） | ① 只测**判定逻辑**，不测真实部署下的采集（采集要起服务，另由端到端实测覆盖）；② 「浏览器 HTTPS」「Provider 出网白名单」两条判据**尚未纳入**（已在路线图记为遗留）——「示例密钥」一条已于 2026-12-09 补齐，判据在 `tests/example-secret.test.ts` | ✅ —— **正反成对**：正常商业模型配置无 blocker、危险生产配置被阻断、未启用可选依赖不误报、每条都有理由、不打印密钥、空 facts 不能静默报 ready；含针对 TEI 口径的两条反向用例；**「不打印密钥」那条用例的代理判据已换成精确判据**（见 `tests/example-secret.test.ts` 的说明） |
| `tests/timing-guards.test.ts` | **判据不得依赖机器速度（Batch 1 / R-10 的形态守卫）**：凡观察进程状态（`/proc` 读取、`process_alive`、`processState`）的测试，不得用「固定时长的等待」去同步状态变化 —— 必须轮询到状态成立为止。阈值 50ms：低于它的一次性同步等待抓不到，≥它的轮询间隔会被误伤 | `tests/*.test.ts` 全部源码（97 个文件） | ① 50ms 阈值是**启发式**，不是判定依据本身；② 只看「等待之后的 12 行」，把同步等待与状态读取隔开写就抓不到；③ 只认字面量时长（`setTimeout(resolve, SOME_CONST)` 抓不到）；④ 只扫 `tests/` 顶层 | ✅ —— **正反成对**：既扫全仓判现状，又用构造源码证明「写死 100ms 的同步等待」会被抓住、「轮询间隔」与「不涉及进程状态的等待」不会被误伤；**反向验证已实测**：换回旧文件 → 守卫变红并指名第 78 行 |
| `tests/gating-contract.test.ts` | **门控契约文档的守卫（Batch 2 / C2）**：`docs/gating-contract.md` 的门控矩阵**固定为五条约定路径**、没有空格子、状态词合法、每条「必须」的门控都引用了**真实存在**的测试文件、文档里出现的每个测试文件路径都存在 | `docs/gating-contract.md` + `tests/` 目录 | ① 只校验**格式与引用是否存在** —— 不校验「该门控是否真的生效」，也不校验引用的**行号**是否仍指向同一段代码（行号会随重构漂移）；② 「必须 / 弱 / 会话可选」是**人工判定**，机器不推导；③ 含 `*` 的 glob 不算文件引用（散文里的通配写法） | ✅ —— **正反成对**：既扫真实文档，又用构造出来的矩阵证明「空格子」「错状态词」「引用不存在的测试」「把必须改成不带测试」四类问题都会被抓住。**反向验证已实测**：留空格子 → 红；状态词写错 → 红；引用不存在的测试 → 2 条红 |
| `tests/gateway-async-routes.test.ts` | **异步路由不许挂起（Batch 2 / C3）**：形态侧扫 `packages/gateway/src/routes/**` 与 `packages/agent-core/src/**` 的全部路由注册，找出「handler 含 `async` 但没包 `asyncHandler`」的；行为侧起一个真实 express app，验证管理接口的异步失败**返回 500 而不是永久挂起** | 路由源码**文本**（不是 AST）+ 真实 HTTP 请求 | ① 形态侧是**文本判据**：handler 是**具名函数引用**时（`router.get('/x', handleX)`）源码里没有 `async` 关键字，判不出来 —— 本仓目前没有这种写法，但将来有人写就会漏；② 只扫 `routes/` 与 `agent-core/src/`，**其它包（mcp-hub / workflow-core）的路由不在覆盖内**；③ 文本扫描按 `router.get(` 这类**字面量**匹配，用别名（如 `const r = router; r.get(...)`）就绕过了；④ 行为侧只覆盖**一个**接口（`/v1/admin/providers`） | ✅ —— **正反成对**：形态侧用构造源码证明「漏包会被抓住」「同步路由不误报」「路径里有括号时配对不错位」，另有一条「扫出来的路由数量 > 30」防「守卫自己扫空了」；行为侧用真实请求断言 500。**反向验证已实测**：往 `routes/mcp.ts` 注入一条没包 `asyncHandler` 的 async 路由 → 形态守卫变红并指名行号；把 `/v1/admin/providers` 的 `asyncHandler` 拆掉 → 行为用例变红（实测 5 秒后 `AbortError`，即**真的挂起了**而不是返回 500） |

| `tests/markdown-tables.test.ts` | **Markdown 表格结构门禁**：全仓 `docs/*.md` + `AGENTS.md` + `README.md` 里**每一张表**的行与表头**列数必须一致** —— 守住 `AGENTS.md` 的「文档表格单元格内**不得出现 `|`**」 | 全部 markdown 文档的**文本** | ① **只看列数，不看语义** —— 「四列的表头 + 四列的行」但内容放错了列**抓不到**；② 不校验表头与分隔行的合法性（分隔行列数不符会被当作「列数不一致」报出，措辞不是「这不是一张表」）；③ **CI 的文件集是本地的子集** —— `docs/` 下 6 份**刻意不入库**的对比调研文档在本地会被扫到、CI 里不存在；这个差异方向是「**本地更严**」，**不会造成假绿**；④ 不依赖 git 索引 → 没有 `.git` 的环境（打包、容器里跑测试）同样能工作；⑤ 围栏代码块内的示例表**不算表**（已在判据里显式跳过） | ✅ —— **正反成对**：既扫全仓判现状，又用构造样本证明判据能抓住（① 比表头多一列的行 → 报出**行号**；② 单元格里的裸竖线 → 同样被抓住，因为 GFM 连**行内代码**里的竖线也切分单元格），且**不误伤**（转义的 `\|`、围栏代码块里的示例表、列数一致的表）。**反向验证已实测**：往 `docs/access.md` 注入一张坏表 → 门禁变红并报出 `docs/access.md:569`；还原后转绿。**这道门禁的由来**：2026-12-09 实测抓到 **4 处**真实破例，其中 3 处在 `docs/guards.md` 自己的表格里 —— 「判据自检」那一列在 GitHub 上**整列渲染不出来**，而当时仓库里**没有任何门禁**在管这件事 |

> **这十四个之外，`tests/` 下其余 78 个文件都不读仓库结构。**
> 多数用到 `node:fs` 的地方（`audit-query` / `chatbi-seed` / `data-protection` / `keycloak-sync` /
> `policy` / `workflow-store`）只是为了 `mkdtempSync` / `rmSync` 建临时目录，不构成结构守卫。

---

## 三、行为质量门禁（94 行 + §二 的 14 个 − 11 个重复 = 98 个测试文件逐个登记）

> 全部由 `npm test`（`vitest run`）执行，因此**全部在 CI 内**。
> 共同盲区：`vitest.config.ts` 的 `include: ['tests/**/*.test.ts']` —— **`apps/webui` 与 `packages/` 内部
> 都没有自己的测试目录**，前端与各后端包的单元测试目前只能靠从 `tests/` 顶层导入源码来写；
> 此外 CI 里 `npm audit` 之后的 `helm lint` 失败也会挡住合入，但它与测试无关。

### 认证与身份（10 个；`demo-credentials.test.ts` 见 §二）

| 文件 | 覆盖什么 | 已知盲区 | 判据自检 |
|---|---|---|---|
| `tests/auth.test.ts` | **19 用例**：开发态令牌、身份映射、Keycloak realm 角色映射、服务间静态凭证、主体标识回退；显式非法服务密级进入受限状态 | 不覆盖真实 Keycloak 的 token 校验（用桩）；不覆盖 token 过期与刷新 | ✅ —— 新增非法服务密级的正反对照 |
| `tests/oidc-identity.test.ts` | **15 用例**：OIDC claim → 平台身份；空白/非法字段、多租户缺租户、服务端自定义默认租户；旧本地身份缺标记时仍从实际字段恢复完整受限原因 | 只覆盖 claim 映射与前端判定，不覆盖浏览器渲染与真实 Keycloak 回调 | ✅ —— 与后端共用字段校验函数 |
| `tests/service-token.test.ts` | 服务账号令牌签发与校验 | 不覆盖服务账号的真实生命周期管理 | ✅ |
| `tests/keycloak-sync.test.ts` | Keycloak 用户同步口令契约；`user-profile.json` 将五项授权属性锁定为 admin-only、其他未声明属性为 `ADMIN_EDIT`，保留既有 profile 且幂等；角色同步写入 realm role、移除旧平台角色并保留内置角色 | 单元桩不覆盖真实 IdP；真实 Keycloak 26 临时 realm 已人工验证 Account REST 自助改权返回 400、授权属性与 realm role 均不变 | ✅ |
| `tests/demo-credentials.test.ts` | 见 §二（跨语言契约守卫） | 见 §二 | ✅ |
| `tests/approval-permissions.test.ts` | **10 用例**：审批操作显示权限、管理页面访问权限、受限管理员不显示管理/审批操作但保留工作空间入口 | 只覆盖前端判定；网关拒绝由 `tests/admin-api.test.ts` 直接验证 | ✅ —— 正常管理员正向用例保留 |
| `tests/identity-admission.test.ts` | **身份准入收口（Batch 2 / C6），54 用例**：缺失、空白与非法字段统一受限；中央判定复核实际字段；多租户缺 `tenant_id` **在身份 / 上下文 / 断言三层**都不落默认租户（空租户检索为空集、写入被拒、断言必须带受限标记）；**Provider 公网地址伪装 `local`** 对受限/涉密身份零调用、内网自定义目标正常；**外部只读 MCP** 在策略放行时仍被 Registry 拒绝；**ChatBI 查询、指标与 SQL** 均由 Registry 和工具层双拒绝，模型与 SQL 调用计数为零，正常身份对照仍可用；「没有全员公开资源语义」由三态能力位承载：`true` 要求已确认身份、`false` 显式允许受限读取并进入资源过滤、**未声明失败关闭**；不按 serverId 硬编码。TypeScript 与 DB-GPT Python 适配器都声明并校验 ChatBI 身份；**标准测试执行 Python 三个处理器**（拒绝必须**抛异常** ⇒ 协议层 `isError=true`，否则网关审计会把「被拒绝」记成 `status: 'ok'`；启用内部断言时**只认验签后的身份**，明文 `__ctx` 不作数、断言缺失/验签失败/audience 或 issuer 不对/缺少 iat、exp、jti/未来生效/过期/重复 jti/密钥文件损坏、为空、过短或权限过宽一律失败关闭，DB-GPT 使用 SQLite 原子防重放）；**真实 FastMCP HTTP 验证 `_meta`、schema 与零下游调用为人工实测**（见第三十一批交付记录）；非法 MCP 断言拒绝；知识可见性、控制台与工具写入、Agent / 工作流写审批及正常用户对照 | ① **不连真实外部 IdP** —— 身份由构造的令牌产生，没有真实 IdP 映射链路；② Provider 用真实 `ProviderRegistry` 与真实路由，HTTP 适配器打桩，不发公网请求；③ **不覆盖 realm 配置**（`unmanagedAttributePolicy` 等）与真实令牌里的 claim 是否存在；④ 真实 IdP 生命周期未覆盖；工作流配置、模板与运行变更的统一拒绝由 `tests/workflow-api.test.ts` 覆盖；管理接口和审批决策由 `tests/admin-api.test.ts` 直接覆盖；⑤ **真实 IdP 改权与多副本撤权窗口未实测** —— 本地与 Infinity 的受限检索、受限管理员删除已由构造上下文覆盖，但生产传播窗口仍是运维边界；⑥ 内部与外部 MCP 的受限属性往返由专门测试覆盖 —— 本文件不再把明文伪造当成未修复盲区，见 `mcp-internal-identity.test.ts` / `mcp-external-identity.test.ts`；⑦ **空租户的三层收口只用构造的 ctx 覆盖**；真实 Keycloak 临时 realm 的普通用户自助改权已由 `keycloak-sync` 本批人工实测覆盖，但外部 IdP 映射仍未实测 | ✅ —— **正反成对**。**反向验证已实测 10 组**：身份层恢复静默兜底 → 3 条红；策略层条件改永假 → 1 条红；**路由层去掉受限分支 → 第一次没变红**（见下）；可见性只比主部门 → 1 条红；MCP 去掉写入阻断 → 1 条红；**控制台 `assertWriter` 去掉受限拦截 → 第一次没变红**（见下）；**`ctxDepartments()` 恢复旧实现 → 2 条红**（含「空部门文档被真的删掉」）；**去掉显式的空目标部门校验 → 1 条红**；**去掉 Agent 运行时的写操作门禁 → 1 条红**；**去掉工作流节点的写操作门禁 → 1 条红**（实测直接跑出 `waiting_approval`，即审批单真的生成了）。**复核修正又补 3 组（各红 1 条）**：① 恢复 `ctxFrom` 的 `t-default` 兜底 → **3 条红**；② 断言层空租户一律拒 → **1 条红**；③ 去掉「无有效租户禁止写入」守卫 → **1 条红**。**本轮复核又补 4 组**：① 网关判据改回硬编码 `serverId === 'chatbi'` → **1 条红**（反向对照：光有 id 不足以拦）；② 共用判定漏掉密级检查 → **2 条红**（前后端各一条，证明两端钉在同一份实现上）；③ chatbi 工具的能力位被去掉 → **2 条红**；④ 快照不记录受限状态 → **1 条红**。**第三十四批再补 4 组（各红 1 条）**：① 去掉 TS 侧「未来生效」拒绝 → **1 条红**；② 时钟容差归零 → **1 条红**；③ 让角色目录缓存不生效 → **1 条红**；④ `check-roles` 永远返回 0 → **1 条红**。**第三十二批复核补 3 组（各红 1 条）**：① 适配器拒绝改回返回值（不抛异常）→ **1 条红**；② 验签路径被短路（直接信任明文 `__ctx`）→ **1 条红**；③ 密钥文件损坏时静默回落明文 → **1 条红**。**四处判据缺陷被反向验证暴露并加固**：① 路由层用例的虚拟模型目标缺 `role`，被 `orderRouteTargets` 全部滤掉 → **空跑假绿**，补 `role: 'primary'` 并加「本地目标确实被尝试了」的断言；② **控制台写入路径原本没有任何测试** —— 补端到端用例（受限身份即使 admin 也 403，且**不生成审批单**）；③ **「无有效部门禁止写入」那道守卫是死的** —— 旧实现 `ctxDepartments()` 返回 `{''}`（size = 1 不是 0），`depts.size === 0` **永远不可达**，而 `depts.has('')` 仍为真 ⇒ 空部门写入照样放行。判据因此改成「守卫**能拦住**」而不是「守卫代码存在」；④ **「受限身份不得发起写操作」原先只覆盖了控制台与 MCP 两条写入口** —— Agent 运行时与工作流工具节点（HITL 审批单生成）那两条**根本没有测过**，补上才发现它们能生成审批单 |


| `tests/auth-epoch.test.ts` | **撤权 epoch 契约（Batch 2 / C5）**：判定逻辑（纯函数）+ `auth_epochs` 存储契约（SQLite / PostgreSQL **两端同构**）+ 中间件集成（撤权后旧令牌被拒、权威源不可用时 fail-closed、缓存窗口）+ 平台侧改权触发撤权的端到端，包括跨租户旧令牌失效、新租户新令牌可用、删除会话与 epoch、删除撤权失败显式报错、兼任部门指纹排序与兼容旧基线 | 平台库的撤权表 + `auth-middleware` + `packages/gateway/src/identity/user-admin.ts` | ① PG 端用**独立数据库**（`eap_epoch_test`）—— 不能与 `workflow-store.test.ts` 共用同一个库（vitest 并行跑文件，会互相 DROP 表）；② **未在真实 Keycloak 上端到端实测**（用户服务是 mock 打桩）；③ 已建立的 SSE 流不在覆盖内（epoch 只拒新连接） | ✅ —— **正反成对**：既断言「该放行时放行」，也断言「该拒绝时拒绝」。**反向验证已实测**：撤权判定被绕过 → 6 条红；`bumpAuthEpoch` 改成先读后写 → 并发用例红（`expected 1 to be 8`）。**本批先在旧实现运行新增判据**：跨租户旧令牌仍放行、删除无注销/撤权、`dept_ids` 缩减不改指纹，共捕获 3 条红；修复后转绿 |
| `tests/epoch-reconciliation.test.ts` | **撤权对账契约（Batch 2 / C5 阶段二）**：外部改动被发现就撤权、状态没变一次都不撤；Keycloak 网络错误不撤权，但已有基线用户随后 404 按删除补撤一次并写 `!deleted` 墓碑；无基线开发主体不凭 404 撤权；兼任部门缩减触发撤权；跨租户旧、新记录保存同一当前指纹，不重复撤权 | `packages/gateway/src/identity/reconciliation.ts`（纯逻辑，依赖全部打桩） | ① 不碰真实 Keycloak —— 只验判定逻辑，不验「Keycloak 的属性真的能被读到」；② 不验周期调度的真实间隔；③ 对账仍只遍历 `auth_epochs` 已有记录，外部用户自动建基线属于阶段 C 前置项 | ✅ —— **正反成对**。本批先在旧实现运行：已有基线用户删除不撤权、兼任部门缩减不撤权共 **2 条红**；修复后转绿。既有反向验证：无基线查不到也撤权 → 红；状态没变也撤权 → 2 条红 |
| `tests/approval-epoch.test.ts` | **审批撤权 epoch（跨层复核收口）**：6 用例。创建审批记录权威源快照；补建未撤权基线仍可执行；未撤权正常消费；撤权后零上游调用且审批不被消费；权威源读取失败 fail-closed；旧审批无快照只在未撤权时兼容 | 落点：`auth/epoch.ts`、`mcp/registry.ts`、两端审批打包 | 使用 SQLite 内存库与网关桩客户端，不覆盖真实 Keycloak 改权或多副本同时撤权的竞态；PG 的打包往返由 `approval-write-scope.test.ts` 覆盖 | ✅ —— 正向执行与撤权拒绝成对，且同时断言上游调用次数和审批状态 |

### 策略、治理与脱敏（7 个）

| 文件 | 覆盖什么 | 已知盲区 | 判据自检 |
|---|---|---|---|
| `tests/policy.test.ts` | 策略引擎默认策略、自定义策略、**策略持久化（重启后不丢）** | **这是策略行为测试，不是结构守卫**——它不提供任何依赖方向约束，**不能**拿它证明「架构守卫已覆盖」；持久化只测 JSON 文件，不测数据库后端 | ✅ |
| `tests/budget.test.ts` | 预算三级体系（platform / tenant / app） | 不覆盖预算的**并发扣减**竞态；不覆盖跨级联动的边界 | ✅ |
| `tests/guardrails.test.ts` | PII 正则脱敏、Prompt 注入检测、数据分级与出网路由、出网分级对护栏的影响、工具返回值脱敏 | 正则规则是**自建样本**驱动的，**真实 PII 的召回率没有基准**；不覆盖非正则绕过（编码变形、分词混淆） | ✅ |
| `tests/data-protection.test.ts` | MCP 文本 / 结构化结果 / 审计参数均不泄露原文；本地扫描热更新自定义规则；审计服务集中脱敏数据库与对象存储的 detail；**写工具必须带匹配审批且审批不能重放**；知识库覆盖与删除都带租户条件 | 脱敏规则的**漏脱敏**（false negative）没有对抗样本；对象存储脱敏只覆盖已知路径模式 | ✅ |
| `tests/provider-security.test.ts` | Provider 安全默认值（鉴权头默认 `x-api-key` vs `Bearer`）、Provider 级配置可覆盖、混合本地与外部目标按外部级别执行护栏 | 只断言**默认值**；不覆盖已配置 provider 的实际出网请求头 | ✅ |
| `tests/pricing.test.ts` | 模型计价表 | 不覆盖计价表与实际账单的一致性（无真实账单可比对） | ✅ |
| `tests/expense-preaudit.test.ts` | 报销预审示例定义的结构合法性、输入校验、**制度依据断言**（接受同文档条款、拒绝跨文档拼接与虚构限额）、示例脚本可复现性 | 断言的是**演示资产**（`demo/expense-preaudit/workflow.definition.json`），不是真实业务规则；真实制度库的覆盖率不在此列 | ✅ |

### LLM 与 Provider（10 个）

| 文件 | 覆盖什么 | 已知盲区 | 判据自检 |
|---|---|---|---|
| `tests/master-key-secret-source.test.ts` | **主密钥的第三个来源：Kubernetes Secret（C3 台账待办 #1 · 第二十五批）**：**12 用例**。网关通过 **Kubernetes API** 读主密钥（不是挂载成文件）⇒ 密钥**不进** Pod 的文件系统。三个来源**互斥**（配不止一处 → **来源歧义 → 拒绝**）。判据：引用解析（`<ns>/<name>/<key>`；格式不对**拒绝**）· 读取（请求路径 / 认证头 / base64 解码 / **一个字节都不改**）· **失败一律失败关闭**（token 读不到 · 404 · 403（提示 RBAC）· 非 200 · 键不存在）· 来源互斥 · 形态校验（不合格 → 拒绝，不「修正后继续用」）· 同步版遇到该来源 → **明确报 invalid**（不静默忽略）| ① **不连真实 Kubernetes** —— IO 全部**注入** ⇒ **不覆盖** ServiceAccount token 的真实格式、集群 CA 的真实 PEM、`undici.Agent` 的真实 TLS 校验；② **不覆盖** Secret 的**多键**与 `stringData` vs `data` 的差异（只读 `data[key]` 的 base64）；③ **不覆盖** helm 的 RBAC **实际生效**（只验证**渲染结果**）；④ **不覆盖** Secret 内容**轮转**时的行为（网关在启动时取一次）| ✅ —— **正反成对**。**反向验证已实测 6 组**（5 组注入实测变红 + 1 组对照组全绿）：不做 base64 解码 → 1 条红；404 不当作失败 → 1 条红；不做来源互斥检查 → 1 条红；不做形态校验 → 1 条红；同步版静默忽略 → 1 条红 |
| `tests/confidential-egress-gate.test.ts` | **「涉密内容不出网」不可被开关绕过（门控契约 §3 第 8 条 · 第二十批）**：**8 用例**。护栏那层的「涉密禁止出网」可被 `GUARDRAILS_BLOCK_CONFIDENTIAL_EGRESS` 关掉 —— 以前路由层的兜底**只按 `identity.sensitivity` 判**，**管不到「文本被判为涉密」** → **声明为 internal、文本含机密标记**的请求就能出网。现在：开关**开** → 护栏**直接拦截**；开关**关** → 护栏不拦，但路由**只保留本地目标**（**没有本地目标 → 拒绝**，**不静默出网**）；**机密标记在第二条消息里**同样不出网；**普通文本**照常走外部目标（无回归） | ① 打的是 `LlmRouter` 的**目标选择**，**不经**真实 Provider（用桩记录「哪个 provider 被调用」）；② **不覆盖**护栏那层的**拦截文案**与**脱敏**顺序（那是 `tests/guardrails.test.ts` 的范围）；③ **不覆盖**真实商业 API 侧的行为（只断言「**没被调用**」）；④ 文本级判定用的是护栏的**内置机密标记**（`绝密` / `机密` / `涉密` / `TOP SECRET` / `CONFIDENTIAL` / `内部 秘密`），**不覆盖**自定义标记 | ✅ —— **正反成对**。**红-绿闭环已实测**：把实现回退（`git stash`）→ **2 条红**；恢复 → **8 条全绿**。**反向验证已实测 5 组**（4 组注入实测变红 + 1 组对照组全绿）：去掉路由层的文本级判定 → **2 条红**；文本级判定只看第一条消息 → 1 条红；把文本级判定误写成「身份密级」→ 1 条红 |
| `tests/tenant-model-allowlist.test.ts` | **租户模型白名单（门控契约 §3 第 1 条 · 第十七批）**：「模型不在租户白名单 → **403**，且**上游 Provider 一次都没被调用**」（门在发请求**之前**）· 「模型在白名单里 → 放行」· 「白名单**为空** → **不限制**」（既有语义）· 「租户停用 / 虚拟模型不存在 → 同样被拒」· 「**嵌入路径**（`embed`）同样受约束」 | ① 断言打的是 `LlmRouter` 的**判定**，**不覆盖** HTTP 路由层（`/v1/chat/completions`）的入参校验；② **不覆盖** 404 / 5xx 之类的上游异常路径；③ 白名单按**虚拟模型名**（`vm.name`）比对，**不覆盖**「按 provider 名或真实模型名配白名单」的形态 | ✅ —— **正反成对**。**反向验证已实测 4 组**（3 组注入实测变红 + 1 组对照组仍绿）：**两处**白名单判定都失效 → **2 条红**（`chat` 与 `embed` 各一条）；**只**废掉 `chat` 那处 → `chat` 那条红、**`embed` 那条仍绿** → 证明两条用例**互相独立**、没有假绿 |
| `tests/model-management.test.ts` | 模型配置校验、加权路由、模型管理 API | **不覆盖真实厂商的响应格式差异**（用桩） | ✅ |
| `tests/virtual-models.test.ts` | 虚拟模型名唯一、`minimax` 只在 MiniMax 内降级、**Embedding 描述使用实际加载的 TEI 模型** | 只断言**定义**的形状，不验证链上每个 provider 的可用性（正是 R-01 的盲区） | ✅ |
| `tests/provider-credentials.test.ts` | 凭证加解密、**凭证来源优先级**（控制台 > 环境变量 > OAuth）、凭证服务落库与视图、厂商凭证管理接口 | 覆盖**过期/损坏/缺令牌记录跳过与有效记录选择**；不覆盖真实 OAuth 刷新和多账号按权重分配 | ✅ —— **C3 补强**：密文格式从 v1 改为 v2（带 key id），断言随之更新；「主密钥不可用时 fail closed」改为**显式传 `{status:'missing'}`**，不再依赖隐式兜底 |
| `tests/provider-management.test.ts` | **13 用例**：自定义 Provider 参数校验、动态注册表与账号池、管理 API；公网 `local` 判为外部、内网自定义地址判为本地、未注册失败关闭、配置更新生效 | 不覆盖真实 DNS / TLS；路由零调用判据在 `tests/identity-admission.test.ts` | ✅ —— 名称欺骗与正常内网目标成对覆盖 |
| `tests/embedding.test.ts` | TEI 适配器（响应格式兼容） | **只测解析，不测连通性**——TEI 挂掉时不会有测试变红 | ✅ |
| `tests/example-secret.test.ts` | **示例密钥检测（Batch 1 / B7 遗留项第 1 条）**：纯函数 `isExampleSecret()` 的正反判定（本仓自己的两个默认示例值 / 常见占位符 / 包含标记词 / 整串重复字符 → 判为示例值；**随机密钥、短但真实的密钥、空串 → 不判**）、URL 密码提取、**主密钥的 `isExample` 事实位**（环境变量与**文件**两条来源口径一致；形态合格时**状态仍是 ok** —— 不改启动行为）、**采集层**把 8 类凭证认出来（主密钥 / dev secret / Keycloak 两个客户端密钥 / 服务间静态凭证 / Redis 密码 / MinIO / Langfuse）、**回显通道封闭**（facts 里塞进不受控的字符串 → 报告既不回显它、也**不静默当 ok**）。落点：`packages/platform-core/src/example-secrets.ts` 的**纯函数** + `packages/gateway/src/production/collect.ts` 的采集 + `packages/gateway/src/production/readiness.ts` 的判定 | ① **只判「是不是占位符」，不判「强不强」** —— 熵 / 字符集是另一条判据的事；② 标记词表**刻意少列**（多字符短语）—— B7 明令禁止误报 blocker，宁可漏也不乱报；③ **不覆盖**「示例密钥」的其它形态（如「用了生日当口令」这类弱值）；④ **不覆盖**浏览器 HTTPS 与 Provider 出网白名单一致性（B7 遗留的第 2、3 条，仍需外部条件）；⑤ 采集层测试用 `vi.resetModules()` + 动态导入重读 `config` —— 不是并发安全的写法，仅适用于本用例 | ✅ —— **正反成对**。**反向验证已实测 5 组**：`isExampleSecret()` 恒为 false → **7 条红**（⚠️ 第一次只红 4 条 —— 另 3 条走 `@eap/platform-core` 的 **dist**，注入在源码里没生效，**重建 dist 后**才真的变红）；判定层去掉受控词表过滤（原样回显 facts 里的字符串）→ 1 条红；示例密钥条目不再按生产口径判定 → 3 条红；采集层漏掉 Redis 密码检查 → 1 条红；采集层拿服务间静态凭证的**整串**去判 → 1 条红。
| `tests/master-key-rotation.test.ts` | **凭证主密钥轮换契约（Batch 2 / C3）**：形态校验（**只判断不修改**，不合格给原因类别）、密钥文件三纪律（0600 / 一个字节都不改 / 只从文件读）、kid 的确定性与不可逆性、**v1/v2 双读**、明文有效性校验、**三态判定**（旧钥能解→换新锁 · 新钥能解→幂等跳过 · 两边都解不开→不猜不写）、**试运行不写库**、重加密不改来源与更新人、**轮换命令的参数纪律**（拒绝明文密钥参数）、报告渲染 | ① PG 端用**独立数据库**（`eap_rotation_test`）—— 不能与 `workflow-store.test.ts` 共用同一个库（vitest 并行跑文件，会互相 DROP 表）；② **不连真实厂商** —— 明文有效性只判形态，不联网校验 key 是否还有效；③ 不覆盖「轮换期间网关正在运行」的并发场景（密钥环是**启动时快照**，运行中不重读盘）；④ 不覆盖从 Secret 管理器取钥（本轮未实现） | ✅ —— **正反成对**。**反向验证已实测 17 组**：删掉「已迁过」分支 → 1 条红；不可解的行改成覆盖 → 1 条红；跳过明文校验 → 1 条红；**v2 的 kid 不在环里时改成盲试 → 判据原本没变红**（见下方「判据缺陷与加固」）；校验改成先 trim → 5 条红；CLI 接受明文密钥参数 → 3 条红 |

> **判据缺陷与加固（反向验证第 4 组的实录）**
>
> 「v2 的 kid 不在环里 → fail closed」这条用例**区分不了**「按 kid 直选」与「盲试」两种实现：
> 密文是**旧钥**写的、环里只有**新钥** —— 盲试同样解不开，两种实现都返回 `undefined`，判据恒绿。
> 真正的判别式是「**kid 段被篡改成未知值，而环里有能解的钥匙**」——
> 因为 kid 段**不参与 GCM 认证**（认证标签只覆盖 iv 之后的密文），
> 所以篡改 kid 会造出「盲试能解、按 kid 直选解不开」的密文。
> 已补该用例（`v2 的 kid 被篡改成未知值 → 仍然 fail closed`），补后重跑第 4 组反向验证**实测变红**。
>
> 这条本身就是一个「判据自证失效」的实例：不是代码有洞，而是**门禁没有洞**——
> 如果不跑反向验证，这个恒绿的判据会被当成「已经守住了」。


### 知识库与数据（11 个）

| 文件 | 覆盖什么 | 已知盲区 | 判据自检 |
|---|---|---|---|
| `tests/evidence-retention.test.ts` | **证据记录的保留期与清理（C1 台账待办 #6 · 第二十三批）**：**13 用例**（含 PostgreSQL 端同构 · 独立库 `eap_evidence_retention_test`）。保留期 `EVIDENCE_RETENTION_DAYS`（默认 30 天）+ **惰性清理**（写入时顺手删，**节流** `EVIDENCE_PURGE_INTERVAL_MINUTES`）+ **显式入口** `scripts/purge-evidence.ts`（惰性清理只在**有写入**时触发 —— 「平台不再产生证据」时旧记录会一直留着）。判据：过期记录**真的被删**、未过期**留着** · 保留期**边界**（刚好到期算过期）· 保留期**覆盖**（一次性清积压）· 保留期**关闭**（`<= 0` ⇒ 不删）· **节流窗口内**不会重复清理 · **清理失败不阻塞写入** · CLI 参数纪律 | ① **不测真实时间流逝** —— 用**构造的** `created_at` 代替；② 节流状态是**进程内**的 ⇒ **不覆盖多副本**各自的节流窗口；③ **不覆盖**「清理后旧答案的引用失效」这条**端到端**表现（只验证记录被删）；④ **不覆盖** PostgreSQL 端的**性能** —— 清理是**全表扫描**（⚠ **不能给表加索引**：会改 B6 的 **V1 冻结基线** ⇒ checksum 变）| ✅ —— **正反成对**。**红-绿闭环已实测**：去掉 SQLite 端清理 → **4 条红**；恢复 → **13 条全绿**。**反向验证已实测 6 组**（5 组注入实测变红 + 1 组对照组全绿）：清理不删任何 → 3 条红；惰性清理不触发 → 1 条红；保留期算错 → 1 条红；清理失败阻塞写入 → 1 条红；去掉节流 → 1 条红。⚠ **一处假绿判据被反向验证逼出来并修掉**：「清理失败不阻塞写入」原先依赖清理被触发，而清理是**节流**的 ⇒ 注入「清理抛错」**没有效果**（RV 第一版**没变红**）—— **判据通过不是因为「清理失败不阻塞」，而是因为「清理压根没跑」** → 改用**假时钟**跨过节流窗口，保证清理**真的被触发** |
| `tests/knowledge-retrieval-scope.test.ts` | **检索侧不再全量扫（C1 台账待办 #7 · 第二十二批）**：**8 用例**。可见性口径（`canViewKnowledgeDoc`）**编译成**存储层过滤条件（`knowledgeDocScope`），随 `listKnowledgeDocs(tenantId, scope)` **下推到 SQL**（SQLite / PostgreSQL 同一套条件）；**Infinity 可用时不再拉全量**（以前那次全量拉取照样发生，拉了没用）。判据：存储层收到**带 scope** 的查询且 scope 正确 · **没漏召回**（下推结果 == 全量 + 应用层过滤，**逐条比对**）· 受限身份只剩**全员可见的非涉密**文档 · 密级上限真的生效（看不到 confidential）· Infinity 可用时 `listKnowledgeDocs` **一次都没被调用** | ① **按 id 查单篇**的路径（写 / 删除）仍走全量后 `find` —— 本条只说**检索侧**；② **不测耗时** —— 只断言「拉回多少」与「过滤条件」，**不覆盖真实大库**的性能；③ **PG 端**只有**结构**验证（两端同源），**未做两端行为差分**；④ 端到端**不连真实 Infinity**（用桩） | ✅ —— **正反成对**。**红-绿闭环已实测**：把检索侧**完整回退** → **2 条红**；恢复 → **8 条全绿**。**反向验证已实测 5 组**（4 组注入实测变红 + 1 组对照组全绿）：存储层忽略 scope → 1 条红；scope 的部门集合漏掉 `all` → 1 条红；scope 的密级上限放宽到 confidential → 1 条红；检索侧不传 scope → 1 条红 |
| `tests/approval-write-scope.test.ts` | **审批后的知识库写入不再提权（门控契约 §3 第 4 条 · 第十九批）**：**9 用例**。执行身份 = **申请人本人**（审批绑定要求 `approval.userId === identity.userId`），其 role / 部门 / 密级取**申请时记录的真实范围** —— **不是** `platform-admin` + `confidential`；**非管理员**申请人写**别的部门** → MCP 侧拒绝；写**超出其密级**的文档 → 拒绝；**管理员**申请人仍能跨部门写（正向对照）；**老审批单**（无身份范围）→ **拒绝执行**（fail-closed）；身份范围**能存能取**（SQLite / PostgreSQL **两端同构**）+ **旧格式**（裸 args）仍能读 | ① 打的是 `executeApprovedKnowledgeWrite` 与**知识库写工具**（**两段拼起来**验证：执行身份 → MCP 侧二次校验），**不经**网关的 `McpRegistry`（不覆盖审批单**消费**与**重放**那一层 —— 那是 `tests/data-protection.test.ts` 的范围）；② **不覆盖**工作流绑定的审批（那条走工作流节点按**原身份**恢复，不经这条路径）；③ PG 端用例**只在**有 `WORKFLOW_TEST_POSTGRES_URL` 时跑（用**独立数据库** `eap_approval_scope_test`）；④ **不覆盖**审批**发起**侧的「谁能发起写」（那是 `WRITER_ROLES` 路由层的既有判据） | ✅ —— **正反成对**。**红-绿闭环已实测**：把实现回退（`git stash`）→ **5 条红**；恢复 → **9 条全绿**。**反向验证已实测 5 组**（4 组注入实测变红 + 1 组对照组全绿）：执行身份退回硬编码提权身份 → 1 条红；缺范围时不 fail-closed → 1 条红；存的时候把身份范围丢掉 → 1 条红；读的时候不还原 → 1 条红 |
| `tests/knowledge.test.ts` | 分词、召回前过滤、**知识库写操作的部门与密级授权**、文档列表的部门与密级过滤 | 授权用桩身份，**不覆盖真实部门树与密级叠加的组合** | ✅ |
| `tests/knowledge-api.test.ts` | 知识文档可见性、知识库路由、**审批通过后执行知识库写入** | 不覆盖审批撤销后的回滚 | ✅ |
| `tests/infinity-rebuild.test.ts` | Infinity 重建表自愈：维度不符时确实重建表、重建成功后 `onRebuild` 被调用、重建回调内部再触发重建不死循环 | **用 express 起一个假 Infinity 服务**（不连真实实例），所以真实 Infinity 引擎的维度语义与真实建表 DDL 是否兼容**完全没被验证**；且假服务与客户端由同一方实现，**存在共模错误**——若客户端的维度判断与假服务的假设同错，测试仍会绿 | ✅ |
| `tests/chatbi-seed.test.ts` | ChatBI 演示数据初始化：**服务重启保留已有数据，不重复 DROP/SEED** | 只测幂等性，**不测 Text2SQL 实际链路**——ChatBI 的模型通路当前是坏的（R-04），但这个测试不会红；同样存在 gitignore 的 `.cache/` 目录依赖（R-06，已修） | ✅ |
| `tests/evidence.test.ts` | **证据链契约（Batch 2 / C1）**：判定逻辑（纯函数，**正反成对**）+ 签发（一条命中一条记录 / 空结果留记录 / 片段截断 / 范围串往返）+ `evidence_records` 存储契约（SQLite / PostgreSQL **两端同构**）+ 输出层核验（**有效才附片段、无效一个字都不附**）+ 可见性口径（检索侧与引用侧同源） | ① PG 端用**独立数据库**（`eap_evidence_test`）—— 不能与 `workflow-store.test.ts` 共用同一个库（vitest 并行跑文件，会互相 DROP 表）；② **没有真实模型端到端**——本轮是构造样本 + 打桩 MCP Server；③ 证据记录**没有清理机制**，长期运行下的存储增长未测 | ✅ —— **正反成对**。**反向验证已实测**：判定跳过「跨用户复用」→ 2 条红；跳过「旧知识版本」→ 1 条红；跳过「空结果 / 工具报错」→ 2 条红；输出层对无效引用也附片段 → 2 条红 |
| `tests/evidence-eval.test.ts` | **证据链评测集（Batch 2 / C1）**：17 条样本 / 9 类别，统计**误报**（有效被判无效）与**漏报**（无效被判有效）。实测：误报 **0** · 漏报 **0** · 拒绝原因不符 **0**。**形态守卫**守着样本集不被掏空 | ① 样本是**构造**的，不是真实模型产出 —— 真实分布可能更刁钻；② 不覆盖「部分引用有效、部分无效」这类混合答案；③ 类别只有 9 类 | ✅ —— **形态守卫**：六类必须全覆盖、每类至少两条、**类别声明的期望与样本一致**、样本 ID 唯一、总数不少于 12 条。守卫自身实测拦下过缺样本（补齐后才绿） |
| `tests/evidence-gateway.test.ts` | **网关侧证据签发契约（Batch 2 / C1）**：检索成功时签发记录并在工具结果里附「可引用来源」块；钉住的是**真实文档**的内容 hash 与版本；开关关闭不签发；命中为空留空结果记录；工具报错留报错标记；**签发失败不阻断工具调用**；非检索工具不签发 | ① `config` 必须从**包入口**导入（改的是另一个对象就测不出来）；② 不覆盖真实 MCP Server 的返回形状（用桩）；③ 工具目录按租户过滤，租户没播种就等于「没有工具」 | ✅ —— **正反成对**。**反向验证已实测**：网关不签发 → 3 条红；对非检索工具也签发 → 1 条红；开关关闭仍签发 → 1 条红 |
| `tests/agent-stream-verification-block.test.ts` | **流式路径必须把【来源核验】块推给客户端（C1 台账 #8 · 第二十八批）**：**6 用例**（含 1 条前提断言）。① 正 —— 答案带引用 → **事件流**里有【来源核验】且该条「引用有效」；② 正 —— 事件流拼出的正文 **===** `runStream()` 的返回值（不能只推一半）；③ 正 —— 非流式 `run()` 仍然带块（别把既有行为改坏）；④ 反 —— 答案**没有**引用 → **不得**凭空出现核验块；⑤ 反 —— 引用无效 → 块出现但标「引用无效」且**答案没被吞掉**；⑥ 前提 —— `config.evidence.enabled` 为真。落点：`packages/agent-core/src/runtime.ts` 的 `emitFinalSuffix()` | ① **只验 agent-core 的事件流**，**不验**浏览器渲染（客户端是 assistant-ui 的 AG-UI 适配器 —— 那一格靠**真实浏览器端到端**实测，见路线图第二十八批的交付记录）；② 网关与模型用**桩**（不连真实 Provider）；③ **不覆盖**工作流那条路径（`workflow/nodes.ts` 是**一次性返回最终输出**，核验块本来就在输出里）；④ **不覆盖**「达到最大工具调用轮次」那条补发分支（判据只钉最终答案那一条）；⑤ 前提断言依赖 `EVIDENCE_ENABLED` **未被显式关掉** | ✅ —— **正反成对**。**红-绿闭环已实测**：修复前跑新判据 → **3 条红**（判据 1 / 2 / 5）；修复 → **6 条全绿**。**反向验证已实测 2 组（各 1 条红）**：① 去掉两处补发 → **3 条红**；② 改成「整段重发」→ **判据 2 变红**（正文重复被抓） |

### MCP（7 个）

| 文件 | 覆盖什么 | 已知盲区 | 判据自检 |
|---|---|---|---|
| `tests/assertion-key-rotation.test.ts` | **外部 MCP 密钥的轮换窗口（C4 台账待办 #6 · 第二十六批）**：**12 用例**。密钥文件的值支持**一把**（字符串）或**多把**（数组）—— **第一把是当前签发用的**，其余是**轮换窗口内仍可验签**的旧把；验签时**任一把**通过即可 ⇒ 多网关副本共用同一把密钥时，轮换瞬间新旧副本各签各的**不会随机失败**。判据：**向后兼容**（老格式逐字不变）· **签发用第一把**（经**真实**的 `buildMcpCallArguments` 测）· **验签任一把即可**（旧断言在窗口内可验）· **一把都不对 → 拒绝** · `secret` 与 `secrets` **并存时两把都有效**（证明 `secret` 真的参与了）· 密钥文件里**非字符串元素 / 空数组** → 明确失败 · 内部 MCP 同机制 | ① **不覆盖真实多副本**部署 —— 用**两个进程内的「副本」**模拟（一个持旧钥、一个持新钥）；② **不连真实**外部 MCP 服务；③ **不覆盖**密钥文件的**热更新** —— 网关在**启动时**读一次，轮换靠**滚动重启**（**刻意不做**热更新）；④ 只对**用本仓实现**验签的外部 MCP 有效 —— **第三方**自己实现的验签方要自己支持多把 | ✅ —— **正反成对**。**反向验证已实测 6 组**（5 组注入实测变红 + 1 组对照组全绿）：验签只用第一把 → 1 条红；密钥文件只接受字符串 → 1 条红；并存时只取 `secrets` → 1 条红；签发用最后一把 → 1 条红；把整个数组当成一把传 → 1 条红。⚠ **两处判据缺陷被反向验证逼出来并加固**：「签发用第一把」原先**直接调签发函数**测（测不到**客户端**的责任）→ 改成经**真实路径**测；「并存」那条**证明不了 `secret` 真的参与** → 补了「用只有 `secret` 里才有那把签」的断言 |
| `tests/mcp-client.test.ts` | MCP 客户端会话失效处理 | **不覆盖 MCP server 不可达**（只覆盖会话过期） | ✅ |
| `tests/mcp-ctx-passthrough.test.ts` | MCP 入参 schema 透传 | 只覆盖 schema 透传，不覆盖透传后被下游拒绝的行为 | ✅ |
| `tests/mcp-external-identity.test.ts` | **外部 MCP 的可验证身份与出网治理（Batch 2 / C4）**：断言签发与校验（audience / issuer / 强制 iat/exp / 过期 / 验签 / 缺 claim / 不泄露明文身份 / `missing_attributes` 完整往返）、**目标校验**（https / 白名单 / 后缀欺骗）、**外部 MCP 装配**（密钥文件权限 / 格式 / 密钥形态 / 同名冲突 / 重复 id）、**防重放存储契约**（SQLite / PostgreSQL **两端同构**，含惰性清理）、**客户端实际发出的参数**（外部删明文 `__ctx` 改发断言 / 内部原样不动）、**端到端**（外部收不到明文 `__ctx` / 客户端伪造的 `__ctx` 被覆盖 / 无断言 / 错 audience / 重放 / 跨租户篡改被拒 / 内部不回归）、**出域实算**（外部 = external，内部 = local） | ① PG 端用**独立数据库**（`eap_mcp_assertion_test`）；② **不连真实外部 MCP** —— 端到端用的是本仓 `startMcpHttpServer({ assertion })` 起的参考服务（**存在共模错误**：客户端与参考服务端都由本仓实现）；③ **不覆盖第三方 MCP 的接入**（对方用不用 `verifyMcpAssertion` 是它的事）；④ **不覆盖真实网络**下的 DNS / TLS / 重定向；⑤ **内部 MCP 的 `__ctx` 曾可被同网络其它容器伪造** —— 本轮（第十六批）已收口，见 `tests/mcp-internal-identity.test.ts`（内部也走签名断言） | ✅ —— **正反成对**。**反向验证已实测 7 组**：服务端不覆盖 `__ctx` → 2 条红；客户端不删明文 `__ctx` → 1 条红；不校验 audience → 2 条红；防重放不占用 jti → 2 条红；egress 硬编码 `'local'` → 1 条红；不校验目标地址 → 1 条红；不检查密钥文件权限 → 2 条红（含 C3 的用例）。**两处判据缺陷被反向验证暴露并加固**：① 「客户端有没有发明文 `__ctx`」端到端**测不出来**（服务端会覆盖 `__ctx`）→ 抽出 `buildMcpCallArguments` 纯函数直接断言实际发出的参数；② 「egress 实算」只测策略引擎**测不出来**（测试自己传的 egress）→ 补一条直接打 `registry.egressOf()` 的用例 |
| `tests/mcp-internal-identity.test.ts` | **内部 MCP 的身份断言（门控契约 §3 第 10 条 · 第十六批）**：内部 MCP 监听 `0.0.0.0` → 同网络容器都能连上 → 明文 `__ctx` 谁都能伪造。本轮收口为**签名断言**：客户端**实际发出的参数**（内部配了密钥就带断言 · 没配就保持明文 · 没身份就拒绝发送）、**服务端**（伪造的明文 `__ctx` 没有断言 → **401** · 带正确断言 → 工具看到的身份**来自断言**、明文被覆盖，受限属性完整往返 · audience 不对 → 被拒）、**密钥文件判读**（合法 → 拿到密钥 · 权限太开 / 缺条目 / 非法 JSON / 路径为空 → **明确失败**，不静默回落明文）、**生产启动守卫**（`prod` / `production` / `staging` 没配密钥 → 拒绝启动；本地 / 开发放行）与**实际生产装配的元数据存储防重放守卫** | ① 端到端用的是本仓 `startMcpHttpServer({ assertion })` 起的参考服务 —— 客户端与参考服务端**都由本仓实现**（**共模错误**：两边一起错则测不出来）；② **不覆盖真实网络**下的容器间调用（同网络别的容器能不能连上、密钥能不能被它读到，**没有实测**）；③ 内部**共用一把密钥** → 拿到密钥的内部容器可以冒充内部 MCP（同一信任域，设计如此，收口靠**部署侧隔离**）；④ **不覆盖 compose 真实启动**（`MCP_INTERNAL_ASSERTION_KEYS_FILE` 的 compose 注入只改了配置，**没有起过整套 compose 验证**）；⑤ 本地不配密钥时**保持明文现状** —— 本地形态**仍然可被同网络容器伪造**（生产由 fail-closed 守卫挡住） | ✅ —— **正反成对**。**反向验证已实测 8 组**（7 组注入全部实测变红 + 1 组对照组仍绿）：服务端不覆盖明文 `__ctx` → 1 条红；服务端收不到断言不 401 → 1 条红；客户端不给内部 MCP 签断言 → 1 条红；`jwtVerify` 不校验 audience → 1 条红；生产 fail-closed 守卫失效 → 1 条红；密钥文件缺条目时不失败 → 1 条红；不检查密钥文件权限 → 1 条红。**一处判据缺陷被反向验证暴露并纠正**：第一次注入「删掉 `wrong_audience` 那行」时探针**没有变红** → 查明那行只是 **jose 异常的分类映射**，真正的 audience 校验在 `jwtVerify(..., { audience })` 里 → 改注 `jwtVerify` 后探针如期变红（**判据本身没问题，注入点选错了**） |
| `tests/mcp-redirect-policy.test.ts` | **外部 MCP 的重定向策略（门控契约 §3 第 11 条 · 第十七批）**：外部 MCP 的目标白名单**只查初始 URL** —— 若它回一个 **307** 把客户端引到**白名单之外**的主机，平台就会带着**真实身份的断言**连过去。判据三条：① 白名单里的主机回 307 → **未授权主机一个请求都收不到**（且白名单那台**确实**收到了 —— 排除「压根没连上」的假绿）；② **反向对照**：同源 307 **照常跟随**（证明不是「一律不跟」）；③ **形态判据**：源码里**显式**写了 `redirectPolicy: 'same-origin'` | ① 端到端用的是本仓起的**裸 `http.Server`**（**不是** MCP SDK 的参考服务）—— 但**客户端仍是本仓实现**（**共模错误**：两边一起错则测不出来）；② **不覆盖真实网络**下的 DNS / TLS / 跨机重定向；③ **不覆盖 SSE（GET）通道**的重定向（只覆盖了 POST 通道）；④ 「同源」的判定用的是 SDK 的 `isWithinOrigin`（protocol + host + port）—— **该口径由 SDK 定义**，本仓只保证**不跨源** | ✅ —— **正反成对**。**反向验证已实测 6 组**（5 组注入实测变红 + 1 组对照组仍绿）：`redirectPolicy` 改成 `'follow'` → 1 条红（未授权主机**真的收到了请求**）；整行删掉 `redirectPolicy` → **行为判据仍绿**（SDK 默认值本来就是同源）+ **形态判据变红** → **两条判据互补，缺一不可**；把 307 改成 302 → **仍绿** → 暴露了一个**因错得绿**的陷阱（302 会把 POST 改成 GET，SDK 本来就不跟 → 那种情况下测的是「302 不跟」，不是「跨源不跟」）|
| `tests/business-dept-scope.test.ts` | **business MCP 的部门可见性、写范围与受限身份边界**：**19 用例**。读侧：跨部门读不到别人的待办 / 合同 · 自己提的单据可见 · 多部门用户可见并集 · admin 全见 · **无部门归属的记录非 admin 不可见**（fail-closed）· 调用者自己也没有有效部门 → 什么都看不到；写侧：指定**别的部门**写 → 拒绝 · 指定自己范围内的另一个部门 → 放行 · **受限身份** → 拒绝 · **无有效部门** → 拒绝 · **审批别的部门的待办** → 拒绝 · 审批本部门的待办 → 放行 · 角色不够 → 拒绝；属性缺失时业务读取返回空集，受限管理员审批同样拒绝 | ① 打的是 `createBusinessTools()` 的**工具处理器**，**不经**网关的 `__ctx` 注入与审批单链路 —— 「网关注入的身份会不会被伪造」是**另一条**契约（§3 第 10 条）；② mock 数据是**内置的**（生产由 ERP/OA 的 REST API 封装），**不覆盖**真实 ERP/OA 的部门字段口径；③ **不覆盖** `business.query_todo` 之外的只读工具（当前 business 只有这三个读工具）；④ **不覆盖**租户维度（`tenant_id` 不参与过滤 —— 现有 mock 里也没有租户字段） | ✅ —— **正反成对**。**红-绿闭环已实测**：把实现回退（`git stash`）→ **10 条红**；恢复 → **16 条全绿**。**反向验证已实测 7 组**（6 组注入实测变红 + 1 组对照组全绿）：读侧退回「没有部门归属就放行」→ 1 条红；待办行去掉 `dept` → 1 条红；合同 `dept` 改回中文名 → 1 条红；写侧去掉部门校验 → **2 条红**；审批待办去掉部门范围校验 → 1 条红。 ⚠ **两处判据缺陷被反向验证暴露并加固**：① 「没有部门归属的记录不可见」原先是**空断言** —— mock 数据每行都有 `dept`，那条分支**从没被执行过** → 补了一条**真的没有 `dept`** 的 mock 记录（`SYS-2024-001`）；② 反向验证脚本本身**把「加载失败/语法错误」误判成「仍绿」**（注入打坏文件时 vitest 报的是「0 个用例失败」）→ 判定逻辑改成「断言失败 / 文件加载失败 / 空跑」**三者都算红** |
### 工作流（14 个；`workflow-package.test.ts` 见 §二）

| 文件 | 覆盖什么 | 已知盲区 | 判据自检 |
|---|---|---|---|
| `tests/workflow-dag.test.ts` | DAG 校验、受限引用、JSON Schema 最小子集、条件 AST 求值、限额、A1 不可信输入与边界回归，以及**四轮「复核修复回归」**（一元算子、平台上限小数、请求限额小数等） | 条件表达式只覆盖 CEL 的**最小子集**（`tests/cel.test.ts` 另测更全），DAG 里更深层的数据流（如跨节点副作用传播）不在覆盖内 | ✅ —— 「复核修复回归」各组都是**正反成对**（既断言该通过也断言该拒绝），判据能证伪 |
| `tests/cel.test.ts` | CEL 字面量与路径访问（字符串 / 数字 / 布尔 / null、嵌套路径、数组下标）、逻辑与比较（`&&` `\|\|` 短路、`!` 取反、`in` 成员、三元、数值比较）、内置函数（`startsWith` / `endsWith` / `contains` / `matches` / `size` / `lower` / `upper` / `has`）、错误处理（非法字符抛错、未知函数抛错） | 只覆盖**表达式求值**；不覆盖 CEL 在策略引擎与条件节点两条使用路径上的**行为一致性**（同一表达式在两处可能因上下文不同而判定不同）；`matches` 用例未覆盖 ReDoS 风险的超长输入 | ✅ |
| `tests/workflow-nodes.test.ts` | B1 真实节点端口适配 | 只覆盖端口形状，**不覆盖每种节点的真实执行语义** | ✅ |
| `tests/workflow-runtime.test.ts` | A3 状态机与稳定拓扑、A3 工作流运行时 | 不覆盖长时间运行的资源泄漏 | ✅ |
| `tests/workflow-store.test.ts` | **SQLite 与 PostgreSQL 双端**存储契约（租户隔离、可见范围、版本状态机、禁止自审、软删除终态等 44 项）、老库补列迁移、**多副本并发及重复 init() 幂等** | **默认环境下有 47 项 PG 依赖用例形同虚设**，且分成两种性质：44 项是 `describe.skip`（**可见的 skipped**），另 3 项（`:2072` / `:2094` / `:2118` 的 `if (!ownPgUrl()) return;`）是**提前 return，被计为 passed 但断言数为 0**——比跳过更隐蔽（见 R-05）；SQLite `:memory:` 与真实 PG 的**并发语义差异**（SQLite 单写者）未被对比 | ✅ —— **2026-12-10 第十九批**：PG 端改用**独立数据库** `eap_workflow_store_test`（自己建、自己删）。**为什么**：本文件每个用例前都要 `dropWorkflowTables()`，而 vitest **并行跑文件** —— 在**共享库**里 DROP 工作流表会打到**别的文件**正在用的表上 → 那边报 `42P01`（relation does not exist）。**实测踩到过**：第十九批全量跑里本文件与别的文件并行时红了 4 条（`PgMetadataStore.init()` 报 `42P01`）→ 正是 `AGENTS.md` 测试纪律写的那条（**并行跑文件共用同一个 PG 库会互相 DROP 表 → 每个测试文件必须用独立数据库**）。改完：单独跑 **92 用例全绿**；与其它文件并行的全量跑 **90 文件 / 1327 用例全绿** |
| `tests/workflow-api.test.ts` | **28 用例**：B 阶段工作流 REST / SSE；C6 受限管理员不能读取他人私有工作流/运行、不能进入审核队列，13 种配置/校验/模板/运行变更均返回 403 且不落库；身份快照记录受限状态（事后审计能看出当时属性未确认） | 不覆盖真实浏览器端的 SSE 重连；正常路径由同文件其余 26 用例覆盖 | ✅ —— 修复前实测私有读取成功、创建 HTTP 201；修复后读取 404、变更 403 |
| `tests/workflow-templates.test.ts` | D-3 模板市场、槽位抽取与绑定、模板目录与作用域、安装、模板版本迭代 | 不覆盖模板安装后的**实际执行** | ✅ |
| `tests/workflow-recovery.test.ts` | B 阶段启动恢复与租约释放、阶段 D 中断运行的人工恢复 | 不覆盖**进程被 SIGKILL** 的硬崩溃场景 | ✅ |
| `tests/workflow-resilience.test.ts` | 节点级超时与重试策略可配 | 不覆盖重试风暴下的退避行为 | ✅ |
| `tests/workflow-hardening.test.ts` | HITL 中断收口、进程内并发端口的持有者语义、并发限额配置、部门范围口径 | 只测**进程内**并发端口；Redis 版在 `workflow-redis-concurrency.test.ts` | ✅ |
| `tests/workflow-redis-concurrency.test.ts` | B 阶段 Redis 并发端口（真实 Redis） | **默认环境整套被静默跳过**（缺 `WORKFLOW_TEST_REDIS_URL`）；不覆盖 Redis 集群 / 哨兵模式 | ✅ |
| `tests/workflow-gateway-context.test.ts` | B 阶段网关工作流审计上下文 | 不覆盖审计落库后的查询正确性（那在 `audit-query.test.ts`） | ✅ |
| `tests/workflow-ui.test.ts` | 阶段 C 前端纯函数与事件流（直接 import `apps/webui` 源码） | **只测纯函数**，不测渲染与交互——渲染层靠 `scripts/verify-console-*.mjs`，而那些不在 CI | ✅ |
| `tests/workflow-package.test.ts` | 见 §二（产物级结构守卫） | 见 §二 | ❌ |

### 平台、基础设施与端到端接口（35 个；`start-all.test.ts` / `gateway-async-routes.test.ts` 见 §二）

| 文件 | 覆盖什么 | 已知盲区 | 判据自检 |
|---|---|---|---|
| `tests/gateway-async-routes-runtime.test.ts` | **异步路由的运行时守卫（C3 台账待办 #4 · 第二十四批）**：**3 用例**。`asyncHandler` 给包装后的函数打**标记** ⇒ 守卫改成**运行时**检查**真实注册**的 handler（遍历 10 个真实路由工厂的 `router.stack`）⇒ **具名引用 / 跨文件 import / 间接包装一律看得见** ⇒ **形态守卫的盲区关闭**。判据：所有真实路由的 handler **都**是 `asyncHandler` 的产物 · **盲区关闭的直接证据**（同一段「具名引用 + 没包」的源码：形态守卫**判不出**，运行时守卫**判得出**）· 标记的**单一来源** | ① 守卫只覆盖**那 10 个工厂**注册出来的路由 —— 将来新增路由工厂**必须**加进清单，否则**不在覆盖范围**（清单本身就是判据的一部分）；② **不覆盖** `app.use(...)` / `router.use(...)` 的**中间件**（中间件抛错的处理方式与路由 handler 不同）；③ **不覆盖**跨**进程**注册的路由；④ 本仓**目前没有**具名引用写法 ⇒ 判据里用**构造**样例证明盲区被关 | ✅ —— **正反成对**。**红-绿闭环已实测**：`markAsyncHandler` 不打标记 → **3 条红**；恢复 → **3 条全绿**。**反向验证已实测 4 组**（3 组注入实测变红 + 1 组对照组全绿）：不打标记 → 1 条红；`isAsyncHandlerWrapped` 恒为 true → 1 条红；把一条**真实路由**改成不包的具名引用 → 1 条红 |
| `tests/admin-api.test.ts` | **16 用例**：管理接口授权、审批状态迁移、策略引擎；受限平台管理员不能写租户或进用户管理，受限主管不能审批且列表仅见本人 | 不覆盖真实 Keycloak 与浏览器；审批下游由桩计数 | ✅ —— 受限拒绝断言同时检查零写入、审批仍 pending、零 MCP 调用与 blocked 审计 |
| `tests/audit-query.test.ts` | 审计检索维度与游标分页、审计归档保留期 | 不覆盖审计写入侧的**丢失**（只查不验写） | ✅ |
| `tests/user-admin.test.ts` | **18 用例**：用户与权限管理接口、同租户用户目录查询、Keycloak 用户服务；角色列表取实际 realm role，自定义属性不能覆盖；编辑同步属性和角色映射并回读；服务账号以只读 `view-realm` 支持角色目录与成员分页；**目录快照有 TTL 缓存且并发调用共用一次全量扫描（防惊群）**；**目录查询走 `listCached` 而不是实时 `list`**；**Keycloak 不可用按错误码降级（503）而不是笼统 500**；**非预期异常仍失败关闭（500）且不泄露内部细节** | Admin REST 单元桩不覆盖外部 IdP；真实 enterprise 管理 API 已人工验证管理员登录、创建、列表、改角色、实际映射与删除，测试账号已清理；目录快照的 **TTL 到期重扫**只断言了扫描次数，未断言过期后的数据新鲜度 | ✅ |
| `tests/user-directory-ui.test.ts` | **5 用例**：用户目录查询去重并按 100 个 ID 分批；用户名存在时显示用户名，未知或已删除用户保留原 ID；**缓存命中后不再重复请求、只补查没查过的 ID**；**并发查同一批 ID 只发一次请求**；**缓存按租户隔离，不跨租户复用查到的用户名** | 不覆盖 React 渲染（`useUserNames` 的挂载/卸载由浏览器脚本覆盖）；真实 OIDC 普通员工查询与浏览器逐页显示已人工验收；缓存 TTL 到期后的重查未单测 | ✅ |
| `tests/webui-format.test.ts` | **5 用例**：密级徽标色调**严重度单调**（public=neutral / internal=primary / confidential=error）、未知密级不落到 neutral；本地时间文本按本地时区解析、`T` 分隔与带秒写法、非法输入（`2026-13-45`、`25:00`、只给日期）返回 undefined | 不覆盖浏览器渲染与时区切换（解析按运行环境的本地时区断言） | ✅ |
| `tests/session-api.test.ts` | 会话管理 API | 不覆盖会话过期后的并发清理 | ✅ |
| `tests/agent-error-handling.test.ts` | Agent 内核异步错误处理 | 只覆盖异步错误，**不覆盖未捕获异常导致的进程崩溃** | ✅ |
| `tests/startup-dependencies.test.ts` | PG 建连后无回包、客户端/服务端/整体初始化预算、连接销毁；Redis 握手总预算、首次重试、运行期内存降级与自动恢复；健康接口降级状态 | Redis 恢复测试使用 RESP3 握手桩，不在 CI 中停止真实 Redis；真实 PG 锁等待依赖 `WORKFLOW_TEST_POSTGRES_URL`，默认环境显式 skip 1 项；不覆盖 DNS、TLS 与集群/哨兵故障 | ✅ —— 同时断言超时失败、资源释放、降级读写与恢复成功 |
| `tests/gateway-client-stream.test.ts` | GatewayClient 流式错误处理 | 只有 1 个用例，覆盖面很窄 | ✅ |
| `tests/agui.test.ts` | AG-UI 事件映射、RunAgentInput 解析、SSE 帧格式、POST `/ag-ui` 端点 | 不覆盖真实 SSE 长连接在浏览器端的表现 | ✅ |
| `tests/webui-agui.test.ts` | Web AG-UI 错误状态适配 | 不覆盖流式渲染的视觉正确性 | ✅ |
| `tests/observability.test.ts` | Trace → Langfuse 属性映射、OTLP 导出 | **不覆盖 Langfuse 实际可达**（用桩） | ✅ |
| `tests/egress-proxy.test.ts` | 出网代理 `egressFetch`、启动守卫 `assertEgressProxyConfigured` | 不覆盖 Envoy 的真实 TLS 解密与 SNI 拦截 | ✅ |
| `tests/sandbox.test.ts` | SQL 语句级校验（放行 SELECT / 拒绝 INSERT、UPDATE、DDL、多语句；**字符串字面量中的分号不误判**）、SQL worker 资源上限 | **只覆盖语法层校验**，不覆盖**授权层**（谁能查哪些表）——那在 `policy.test.ts`；测试的临时目录原本建在 gitignore 的 `.cache/` 下，**CI 全新 checkout 没这个目录 → ENOENT**，2026-12-08 才修（R-06）。同类「本地比 CI 宽松」的差异**只排查了这一处**，其它地方未做全量排查 | ✅ |
| `tests/runtime-isolation.test.ts` | Agent 工具目录运行隔离、历史窗口、审批号传递 | 只测**进程内**隔离，不覆盖多副本并发下的工具目录隔离 | ✅ |
| `tests/sha256.test.ts` | SHA-256 纯 JS 实现 | 只验证实现自洽，**不与 Node 内置 `crypto` 交叉比对** | ✅ |
| `tests/start-all.test.ts` | 见 §二（脚本契约守卫） | 见 §二 | ❌ |
| `tests/gateway-async-routes.test.ts` | 见 §二（异步路由形态守卫 + 不许挂起的行为门禁） | 见 §二 | ✅ |
| `tests/timing-guards.test.ts` | 见 §二（判据不得依赖机器速度） | 见 §二 | ✅ |
| `tests/gating-contract.test.ts` | 见 §二（门控契约文档守卫） | 见 §二 | ✅ |
| `tests/ci-gates.test.ts` | 见 §二（类型门禁接线守卫） | 见 §二 | ✅ |
| `tests/ui-tokens.test.ts` | 见 §二（UI 令牌门禁 + R3 元守卫） | 见 §二 | ✅ |
| `tests/agents-doc.test.ts` | 见 §二（`AGENTS.md` 指针守卫） | 见 §二 | ✅ |
| `tests/production-readiness.test.ts` | 见 §二（生产准入判据自检） | 见 §二 | ✅ |
| `tests/unhandled-rejections.test.ts` | 未处理 rejection 的**限速计数**（Batch 1 / B4）：一个窗口内第一条记完整堆栈、其余只计数并在窗口末补汇总；计数一次不漏；关停时 flush；统计里不含错误文本。落点：只测 `packages/gateway/src/unhandled-rejections.ts` 的**纯类**（时钟与计时器都注入） | ① 不起真实进程（端到端由 `scripts/verify-console-*` 覆盖）；② 不测「日志真的写到 stderr」 | ✅ —— **正反成对**：第一条记完整堆栈、同窗口后续不记但计数一条不少、窗口末补汇总、新窗口第一条再次记、flush 归零；反向对照两条（不限速会刷 50 行；吞掉错误比刷屏更糟） |
| `tests/storage-migration-schema.test.ts` | **存量库接管的结构 diff（Batch 1 / B6 设计稿 §4.2 / §4.3 · §9 场景 3 / 4）**：**25 用例**。① 纯 diff 引擎逐类断言（缺表 / 多表 / 缺列 / 多列 / **类型不一致** / 可空性不一致 / 缺索引 / 多索引 / 索引**排序方向**不一致）；② 两端真实库：刚迁移完的库必须**零差异**（期望结构与实际结构不能有系统性偏差，否则每个存量库都会被误判）；③ 缺列库 / 多列库 / 类型漂移库 / 缺索引库 / **默认值漂移** / **主键漂移** / **UNIQUE 约束漂移** → **拒绝**并出**指名道姓**的差异报告；④ 结构完全符合基线的存量库 → **只登记版本、不执行脚本**；⑤ **只读保证**：diff 跑完之后库的结构**一点没变**。落点：`packages/platform-core/src/store/migrations/schema/`（`types` / `diff` / `sqlite-introspect` / `pg-introspect` / `expected` / `adopt`）+ `driver.ts` 的三个新方法 + `plan.ts` 的 `adopt` 选项 | ① **期望结构用影子库生成**，不解析 SQL —— 解析不出来时很容易被当成「结构一致」；② **CHECK 约束不比对**（默认值 / 主键 / UNIQUE **都比**）—— SQLite 的 `PRAGMA` 不暴露 CHECK，只能从建表文本里提取（要处理嵌套括号与多行），PG 侧给的是引擎重建的表达式 —— 判错一次就会**误拒**一个其实没问题的存量库；③ 「存量库」与「记录被抹掉」靠 **`schema_migrations` 表在不在**区分，且这个提问必须在读记录**之前**（读记录会建表）；④ PG 侧的影子用**临时 schema**而非临时 database（后者慢且要额外权限）；⑤ **PG 的每次结构比对约 3–10 秒**（建影子 + 跑 V1 + 采集），用例已给**显式超时**（180s）——默认 20s 在慢 CI 上会翻车；⑥ 独立数据库 `eap_migration_schema_test` | ✅ —— **正反成对**：每一类差异**单独**构造并断言**报告指出的正是那一处**（只断言「有差异」会漏掉「指错了」），并断言「类型不一致**不能**顺带报成别的类别」。**反向验证已实测 3 组**：adopt 不检查 diff → **2 条红**；不区分「存量库」与「记录被抹掉」→ **1 条红**（应报 `missing_version` 却没报）；**约束比对** → 去掉 默认值 / 主键 / UNIQUE 三类比对 → **4 条红** |
| `tests/storage-migration-concurrency.test.ts` | **场景 9：多副本并发启动（Batch 1 / B6）**：两个副本**同时**启动时，一个执行、其余等待后放行；**不报错、不重复应用**（版本记录各只有一条）。PG 端用两个 driver 并发，迁移脚本里的 `pg_sleep(2)` 造出**确定性**窗口；另有一条**结构断言**（不靠竞态）：调用顺序必须是「取锁 → 读状态 → 决定 → 应用」。落点：`packages/platform-core/src/store/migrations/migrate.ts` 的执行顺序 + `pg-driver.ts` 的会话级锁 | ① **PG 端用进程内并发** —— 不起真实副本（真实副本由 `tests/storage-migration-interrupt.test.ts` 在 SQLite 端覆盖）；② `pg_sleep(2)` 让这条用例**固定多花 2 秒**；③ 竞态本身**不保证每次都触发** —— 所以另配了一条**结构断言**（调用顺序），它与机器速度无关 | ✅ —— **正反成对**：既断言「该成功时成功」，也断言「失败类别正确」。**反向验证已实测 3 组**：把「读状态」挪回锁外 → **1 条红**（报 `duplicate key value violates unique constraint "pg_type_typname_nsp_index"`）；结构断言在顺序被改时 → **红**；把「决定用的」`hasSchemaContent` 挪到锁外 → **加强后的门槛变红**（**第十六批**：这条断言以前**只查 `listApplied` 的位置** → 挪 `hasSchemaContent` **测不出来**） |
| `tests/storage-migration-interrupt.test.ts` | **演练 ①（`kill -9` 中断）与场景 9 的 SQLite 端（Batch 1 / B6）**：**真实子进程**在迁移的**确定性停点**上被 `kill -9` → 中断后版本记录**只有已提交的那条**、被中断迁移的表**不存在**（证明事务**回滚**了 DDL）、**数据没丢**；重启后**收敛**到一致状态，再跑一次**幂等**。SQLite 端场景 9：两个真实子进程并发启动，一个执行、其余等待后放行。落点：`packages/platform-core/src/store/migrations/` 的**两端 driver** + `tests/helpers/compile-migrations.ts`（源码临时编译）+ `tests/helpers/migration-child.mjs`（子进程） | ① **停点必须在 DDL 之后** —— 否则「表不存在」只是「它压根没执行到」的废话（本文件已保证顺序）；② PG 端父进程**只在这个查询正在跑时**才 `kill`（只看「有查询在跑」可能在建表时就下手）；③ PG 后端在 `pg_sleep` 结束前**不会**察觉客户端已死 → 这条用例**固定多花约 10 秒**；④ 子进程跑的是**源码临时编译**的模块（不走 dist、不依赖实验特性）；⑤ **不覆盖**「迁移在 `CREATE INDEX CONCURRENTLY` 中途中断」这种非事务 DDL 的中断（设计稿 §6 表格第 2 行，仍是**手工介入**情形）；⑥ SQLite 的 `busy_timeout` 是 5 秒 —— 并发副本若等不到锁会报 `database is locked` | ✅ —— **正反成对**：既断言「中断后状态一致、数据不丢、重启收敛」，也断言「中断迁移的表确实不存在」（回滚的证据）。**反向验证已实测 2 组**：SQLite 不开事务（自动提交）→ **1 条红**（表残留，`expected 1 to be +0`）；把「读状态」挪回锁外 → **1 条红**（第二个副本退出码 3） |
| `tests/storage-migration-legacy.test.ts` | **旧库升级演练（Batch 1 / B6 · 设计稿 §10.3）**：**11 用例**（SQLite 6 + PG 5）。用**现有的 `SqliteMetadataStore.init()` / `PgMetadataStore.init()`** 造出「真实形状」的存量库 → ① 与 V1 baseline **零差异**（证明接管**不误拒**真库）；② 该库**能**被接管（`adopted` 含 V1 · **只登记不执行脚本** · 结构前后**完全相等** · 种子数据不丢）；③ 接管后再跑一次**幂等**；④ **老库**（`ALTER TABLE ... DROP COLUMN` 造出来的）经 `init()` 的补列逻辑修好后**仍能**被接管；⑤ 两条**反向对照**（V1 快照与真实 DDL 漂移 → diff 必须**指名**那一列；没补列的老库**必须**被拒且报告指名那一列）。落点：`tests/storage-migration-legacy.test.ts`（**生产代码零改动** —— 演练一次通过，没发现新 bug） | ① **覆盖不到真实生产库的漂移形态** —— 那是**脱敏旧库副本**的事（外部条件）；② **只覆盖结构接管**，不含数据回填（属 C7 接线）；③ **不做真实备份 + 恢复演练** —— **已由第十一批做掉**（见下一行）；④ PG 侧每次结构比对约 3–10 秒，用例已给**显式超时**（180s）—— 默认 20s 在慢 CI 上会翻车；⑤ 独立数据库 `eap_migration_legacy_test`；用例之间必须 `DROP SCHEMA public CASCADE` 重置 —— 否则上一条留下的 `schema_migrations` 会让下一条**不再是「存量库」** | ✅ —— **正反成对**：既断言「该通过时通过」，也断言「不该通过时被拒」。**反向验证已实测 2 组**：去掉 adopt 的结构检查 → **2 条红**（SQLite + PG 的拒绝用例）；让 diff 不报「多列」→ **1 条红**（V1 漂移那条） |
| `tests/sql-statement-splitting.test.ts` | **认引号的 SQL 语句切分**（Batch 1 / B6 · 设计稿 §3.2）：**19 用例**（纯逻辑，不碰库）。两端 driver **执行**迁移脚本时走的就是这个切分器 —— 认得**单引号字符串**（`''` 转义）· `E'…'`/`B'…'`/`X'…'`/`U&'…'` 的**反斜杠转义** · **双引号标识符**（`""` 转义）· **美元引号** `$$…$$` / `$tag$…$tag$` · **行注释** `--` · **块注释** `/* … *`（**可嵌套**）—— 这些地方**里面的分号不算语句分隔符**。落点：`packages/platform-core/src/store/migrations/driver.ts` 的 `splitSqlStatements()` | ① 仍然**不是**完整的 SQL 词法分析器 —— 不做 `?` 占位符 / 运算符的区分，也不处理 MySQL 的 `#` 注释与反引号（**本仓只支持 SQLite 与 PostgreSQL**）；② **没闭合**的引号 → 吞到结尾当一条语句 → 由**数据库报错**（响亮地失败，不静默）；③ 切出来的语句**原样保留**（注释、引号内容都不动）—— 它们要被**执行**；④ 注释会**跟着它后面那条语句**（与换之前的切分器**一致**）；⑤ 含一组 **V1 冻结快照的回归守卫**：两端脚本切出来的每一条（去掉开头的注释后）都必须以 `CREATE` 开头、且**两端条数相同**；⑥ 含一组**性质测试**：用**确定性随机**生成 200 轮「里面藏了分号」的脚本（字符串 / E 串 / 美元引号 / 行注释 / 块注释 / 嵌套块注释 / 双引号标识符 / 未闭合引号），断言切出来的**就是**生成的那些语句 —— 逐个形态写死的用例只能覆盖**想到的**形态 | ✅ —— **正反成对**。**反向验证已实测 2 组（12 条红）**：把切分器退回朴素 `split(';')` → **11 条红**（字符串里的分号 / 美元引号 / E 串反斜杠 / 注释 / 双引号标识符 / U& 全都被切坏）；把切分器退回朴素切分 → **性质测试**（200 轮随机生成）**1 条红** |
| `tests/workflow-evidence.test.ts` | **工作流输出层的引用核验**（Batch 2 / C1 · 门控契约 §3 第 9 条）：**4 用例**（驱动**真实的节点处理器**，不是直接调判定函数）。① **有效引用** → 输出**多出**一段「来源核验」块（**带**文档标题与真实片段 = 下钻）；② **伪造的引用 ID** → **不附加任何内容**（无标题、无片段），原文仍在；③ **文档已被删除** → 不附加片段（引用失效）；④ 开关 `config.evidence.enabled` **关闭**（**默认**）→ 输出**逐字不变**。落点：`packages/agent-core/src/workflow/nodes.ts` 的 `verifyWorkflowCitations()` + `llm:1` 节点 | ① **核验的 `sessionId` / `runId` 必须与证据**签发时**用的同一组**（`context.run.id`）—— 否则会被判成 `session_mismatch` → **误报**；② **引用 ID 至少 8 个字符**（`extractEvidenceCitations` 的判据 `[A-Za-z0-9_-]{8,64}`）—— 短 ID **抽不出来**，核验形同虚设；③ 首版**只提示、不硬阻断**，且**无效引用不附加任何内容**（与 Agent 运行时**同一口径**）；④ ⚠ 另 3 条用例（伪造 ID / 文档已删 / 开关关闭）**在没接线的状态下也全绿** —— 它们只验「行为」，**不能**单独证明「接线」；真正能抓住缺口的只有「有效引用」那一条 | ✅ —— **正反成对**。**反向验证已实测 1 组（1 条红）**：把 LLM 节点的核验调用去掉 → **1 条红**（输出里没有核验块与片段） |
| `tests/egress-target-guard.test.ts` | **出网旁路与 OTLP 内外网分流的守卫**：**14 用例**（纯逻辑 + 本地 HTTP 探针）。① **共享判定**（`platform-core` 的 `egress-policy.ts`）：商业 API **只认** `EGRESS_ALLOWED_HOSTS`（子域也算）· 内网 / 集群服务名（环回 · 私有网段 · **裸主机名**）· 两类目标**规则互斥**；② **缺口 #7** 自定义 Provider：`dynamicHost` 分支原来判「hostname **等于**它」→ **恒真** → 白名单形同虚设；现在公网主机**既不在白名单里、也不是内网** → 拒绝，内网 / 集群服务名 → 放行，内置商业 Provider 仍**只认白名单**；③ **缺口 #5** 检索后端：公网主机**在发请求之前**就被拒（断言的是「出网守卫拒绝」而不是「连不上」）；④ **缺口 #6** OTLP 导出：公网主机 → **一个请求都不发**（对 `fetch` 打桩断言调用次数为 0），内网地址 → **真的发出去**；代理开启时内网 Langfuse 直连、外部白名单目标仍走代理（真实本地 target / proxy 计数）。落点：`packages/platform-core/src/egress-policy.ts`（新增）+ `gateway/src/llm/providers.ts` + `gateway/src/observability/tracing.ts` + `mcp-hub/src/retrieval/http-json.ts` | ① ⚠ **mcp-hub 不能用网关的 `egressFetch`**（依赖方向 gateway → mcp-hub）→ **检索后端这条路径只有应用层判定、不过 Envoy** —— 那道判定是它**唯一**的防线；② 「集群服务名」= **裸主机名**（不含点）—— 带点的域名**不**匹配（`evil.com` 被拒）；③ 内置商业 Provider 仍**只认白名单**（内网地址在那条路上**不**放行 —— 否则嵌入请求会把业务数据发到外部）；④ 拒绝时**不构造 OTLP body**、**不发任何请求**（fail fast） | ✅ —— **正反成对**。**反向验证已实测 3 组（各 1 条红）**：把自定义 Provider 的判据退回「hostname === dynamicHost」→ **1 条红**；去掉 OTLP 导出的守卫 → **1 条红**（守卫没了就**真的发请求**）；去掉检索后端的守卫 → **1 条红**（报的是 DNS 错，不是「出网守卫拒绝」） |
| `tests/sql-splitting-pg-oracle.test.ts` | **以真 PostgreSQL 为裁判**的切分差分测试（Batch 1 / B6 · 设计稿 §10.9）：**2 用例**（PG 端）。PG 的简单查询协议对 **N 条语句返回 N 个结果** → 拿它当「PG 看到的语句数」，与切分器的条数比对。语料收的是**自包含可执行**的语句（每条都含藏起来的分号：字符串 / `E'` / 美元引号 / `B'` / `X'` / 行注释 / 块注释 / 嵌套块注释 / `U&'`），**两两组合 225 种**。落点：`packages/platform-core/src/store/migrations/sql-lex.ts` + `driver.ts` | ① 裁判要求每条语句**都能执行** → 语法错的脚本**测不了**（但那属于**响亮失败**，不是静默合并 —— 本测试要抓的正是静默那一类）；② **SQLite 侧没有可靠裁判**（better-sqlite3 的 `exec` 不返回语句条数）→ 未覆盖（如实记录）；③ 独立库 `eap_migration_pg_oracle_test` | ✅ —— **正反成对**。**反向验证已实测 1 组（1 条红）**：把美元引号判据退回旧写法 → 差分测试 **1 条红**（条数与 PG 不一致） | 
| `tests/storage-migration-backup.test.ts` | **真实备份 + 恢复演练（Batch 1 / B6 · 设计稿 §8 / §10.7）**：**17 用例**（SQLite 4 + PG 4 + 客户端来源判据纯逻辑 9）。用**现有的 `init()` 路径**造「生产形状」的库（SQLite 端**保持连接打开** = 应用还在跑，数据还在 WAL 里）→ **真实备份**（SQLite `VACUUM INTO` · PG `pg_dump -Fc`）→ **灾难**（SQLite 删文件 · PG `DROP DATABASE`）→ **真实恢复**（PG `pg_restore` 到**另一个库**，证明产物**可搬迁**）。断言五件事：① 恢复后的结构与备份前**零差异**（备份产物**忠实**）；② 种子数据还在；③ 备份来自「未被接管」的库 → **adopt**（只登记不执行脚本，结构一点没变）；④ 备份来自「已被接管」的库 → **什么都不做**（不重复登记、不重复应用）；⑤ **反向对照**：恢复后的库被加了列 → 迁移器**必须拒绝**（`adopt_rejected`，报告指名那一列）。落点：`tests/storage-migration-backup.test.ts`（**生产代码零改动**）+ 两端各自的**真实**备份工具 | ① **找不到与服务端同主版本的 `pg_dump` / `pg_restore` 时测试直接失败，不跳过** —— 跳过等于「这个演练没做」，而那正是这一批要关掉的缺口。客户端来源由演练自己解析：`PATH` 上的（版本不高于服务端时）→ 否则用 `postgres:<服务端主版本>` **同镜像**里的客户端（docker）→ 都不行就**直接失败**。⚠ **备份客户端的主版本不能比服务端新**（PG 17+ 的 `pg_dump` 会往备份里写 `SET transaction_timeout = 0;`，PG 16 的服务端不认）—— 这条约束是 CI 上真的踩出来的（run `48307674758` 红、run `48311851904` 也红）；② **覆盖不到真实生产库的非标准漂移** —— 那是「脱敏旧库副本」的事（仍是外部条件）；③ **不含数据层面的迁移**（旧数据怎么变成新结构）—— 属 C7 接线；④ **不含备份窗口 / 增量备份 / PITR** —— 属运维，不属迁移器；⑤ SQLite 端**不能简单拷文件**当备份 —— 默认开 WAL，实测拷走 `.db` 而不带 `-wal` 会**连表带数据一起丢**（`no such table: t`）→ 所以用 `VACUUM INTO`；⑥ PG 端每次结构比对约 3–10 秒，用例已给**显式超时**（180s）；⑦ 独立数据库 `eap_migration_backup_source_test` / `eap_migration_backup_restore_test`（**源库与恢复库必须分开**）；| ✅ —— **正反成对**：既断言「该通过时通过」，也断言「不该通过时被拒」。**反向验证已实测 6 组（13 条红 + 1 个 suite 级红灯）**：SQLite 备份从 `VACUUM INTO` 改成**简单拷文件** → **4 条红**（SQLite 四条全红 —— 连表带数据一起丢）；给 `pg_dump` 加 `--schema-only`（只备结构不备数据）→ **3 条红**（PG 三条；「反向对照」那条不查数据，仍绿 —— 符合预期）；去掉 adopt 的**结构检查**（**生产代码**）→ **2 条红**（SQLite + PG 的反向对照）；「选客户端」的判据被写坏 → **2 条红**；找不到可用的客户端 → **1 个 suite 级红灯**（在 `beforeAll` 里直接失败，演练**根本没开始跑**）；把版本判据退回成「不高于服务端」→ **2 条红**（客户端旧时 pg_dump 会**拒绝导出**）。⚠ 其中「版本偏差」那一组**改过一次**：第一版注的是「预检失败不抛错」，结果**一条红都没有** —— 本地客户端与服务端同主版本，**根本没有偏差可触发**；**恒绿的反向验证等于没有** → 改成「人为制造偏差」 |
| `tests/migration-baseline.test.ts` | **V1 baseline 冻结快照的守卫（Batch 1 / B6）**：**2 用例**。① V1 已存在 → 脚本**拒绝覆盖**（退出码 1 + 指名是哪些文件）且 **V1 一个字都没改**（内容前后相等）；② **反向对照**：把 V1 暂时挪开 → 脚本**不再拒绝**（守卫不是「永远失败」，否则恒红等于没有）。落点：`scripts/gen-migration-baseline.mjs` | ① **反例必须用 `--dry-run`** —— 真跑一遍就会把 V1 覆写掉；② **挪动 V1 必须能还原** —— 用 `copyFileSync` 备份而不是靠 `renameSync` 挪回来（万一脚本真的写了文件也覆盖得回去），挪动与还原都在 `try/finally` 里；③ **守卫现在排在读 dist 之前** —— 所以没构建产物时它也守得住（**正例**不依赖 dist，不会因本地没构建而假红）；④ ⚠ **测试不许动仓库** —— 第一版反例把真实 V1 **临时挪开**再跑脚本，而 vitest **并行**跑文件、别的文件正在 `import` 迁移模块 → 那个窗口里**别的文件整份套件加载失败**（时好时坏）。现在反例用**临时布局**（脚本按自己的位置推算根目录，dist 用符号链接指向真实构建产物）→ **真实仓库一个字节都不动**；④ 这道守卫失效的后果是 **V1 的 checksum 变了 → 所有已迁移的库报「checksum 不一致」→ 平台集体拒绝启动** —— 所以它必须有测试 | ✅ —— **正反成对**：既断言「该拒绝时拒绝」，也断言「不该拒绝时不拒绝」。**反向验证已实测 1 组**：把拒绝的退出码从 1 改成 0 → **1 条红** |
| `tests/storage-migration.test.ts` | **迁移器内核（Batch 1 / B6）**：**61 用例**（SQLite 18 + PG 19 + 纯逻辑 18 + PG 专属 6）。覆盖**场景 1 / 2 / 5 / 6 / 7 / 8 / 11 两端**（空库 · 上一版本库 · 已应用脚本被改 · 文件被删 · 库比代码新 · 乱序 · 不能进事务的 DDL）+ **演练 2 / 3 / 4 两端**（版本历史被抹掉 · 脚本被改 · 库比代码新）+ `planMigrations` 的六类失败分支 + **§9.2 检测缺口**（尾部版本记录被删 → 必须失败）与**反向对照**（待应用迁移的对象不在库里 → 正常应用，不误报）+ **§9.2 的剩余盲区**（**只加列**的迁移 —— 不建任何表/索引 → 记录被删时会被重跑 → 必须失败）与它的反向对照（待加的列不在库里 → 正常应用）+ **对象建在 `nonTransactional` 里**的迁移（PG 端）+ **发布包缺 baseline**（从 `0002` 开始 → 必须失败）+ **`execution_failed`**（脚本里有非法 SQL → 显式失败**且不登记版本**）+ **目标 schema 不是 `public`**（PG 端，「库里有没有内容」与「版本记录在哪」必须口径一致 · 迁移脚本的 DDL 必须落到目标 schema · **视图**不算「有内容」）+ **取锁超时**（PG advisory lock 与 SQLite 写锁 → 必须**显式失败**（`lock_timeout`），不能无限等）+ **迁移结束后锁不能留在连接池里**（带**正向对照**证明这条查询查得到锁，否则「查不到」是恒绿）+ **改数据的迁移必须声明 `dataSafety`**（没声明 → `invalid_manifest` 显式失败 · 声明为不可重复执行 → 被列进「需要人工留意」· **反向对照**：只有 DDL 的迁移**不声明**也放行 · DDL 字符串里带 `update` 等关键字**不**当成改数据）。落点：`packages/platform-core/src/store/migrations/` 的**纯函数**（`plan.ts` / `checksum.ts`）+ 两端 driver + V1 冻结快照 | ① **场景 3 / 4 由另一个文件覆盖**（`tests/storage-migration-schema.test.ts`）—— 本文件不重复；② **场景 9 与演练 ① 由另两个文件覆盖**（`tests/storage-migration-concurrency.test.ts` / `tests/storage-migration-interrupt.test.ts`）—— 本文件不重复；④ **迁移器刻意不接线** —— 现有 `init()` 行为完全不变，本文件不证明任何生产路径会跑迁移；⑤ **残留检测边界** —— 第四批关掉「删掉最高序号那一行查不出」，第六批把**只加列**的迁移纳入，第八批把**建在 `nonTransactional` 里**的对象也纳入，**第十批**把「改数据的迁移**必须显式声明 `dataSafety`**」纳入（没声明 → **不许进发布包**）；**仍查不出**的是：`ADD CONSTRAINT` / `DROP COLUMN` / `ALTER COLUMN TYPE` / `RENAME` 这类**改形态**的迁移；纯 `UPDATE` backfill（**不带 DDL**）在结构上**不可见** → 第十批改用「**必须声明**」来拦住没声明的，但**声明是否属实**工具不验证；⑥ **迁移脚本怎么落到非 `public` 的 schema** —— 属**设计评审**要定的事（`search_path` 还是脚本写限定名），本仓只统一了 driver 的**查询口径**；⑥ PG 端用**独立数据库**（`eap_migration_test`），不能与 `workflow-store.test.ts` 共用；⑦ **刻意从源码路径导入**而非包根 —— 避免测到旧的 `dist` 产物 | ✅ —— **正反成对**。**反向验证已实测 21 组**：去掉 checksum 校验 → **2 条红**；去掉「库里有的版本代码里没有」检查 → **3 条红**；去掉序号连续检查 → **1 条红**；去掉「历史被抹空」检查 → **2 条红**；PG 把非事务 DDL 放进事务 → **1 条红**（PG 报原文 `CREATE INDEX CONCURRENTLY cannot run inside a transaction block`）；去掉「待应用迁移的对象」检查 → **1 条红**；去掉**列级**检查（只加列的迁移）→ **2 条红**；去掉「首项必须是 1」→ **1 条红**；不看 `nonTransactional` → **1 条红**；不排除 `CONCURRENTLY` 修饰词 → **1 条红**；不包装 `execution_failed` → **2 条红**；`hasSchemaContent` 硬编码 `public` → **1 条红**；版本记录表不限定 schema → **1 条红**；不设 `search_path` → **1 条红**；不设 `lock_timeout` → **1 条红**；不过滤 `table_type` → **1 条红**；SQLite 抛裸 `SqliteError` → **1 条红**；拆掉 `dataSafety` 声明守卫 → **3 条红**（1 纯逻辑 + 2 端到端）；把「需要人工留意」退回成「包里所有 `not-idempotent`」→ **1 条红**；把 DML 识别退回「整段扫关键字」→ **1 条红**（外键级联 / 触发器 / `FOR UPDATE` 全被判成改数据）；把 `dataSafety` 守卫退回成「查全部迁移」→ **1 条红**（已应用 / 已接管的被误拦） |

---

## 四、不在 CI 的验收脚本

> **这一节的脚本全部不在 CI 里，跑挂了挡不住任何合入。**
> 它们需要 Keycloak + 全栈运行 + 可用的模型 Provider。

| 脚本 | 覆盖什么 | 已知盲区 | 当前状态（2026-12-08） | 判据自检 |
|---|---|---|---|---|
| `scripts/e2e-check.sh`（`npm run e2e`） | 9 个板块、43 项断言：服务存活、鉴权中间件（401/403 越权）、**真实模型调用**、MCP 工具治理、护栏（注入 / PII / 涉密不出网）、ChatBI Text2SQL、Agent ReAct、审计与 Trace、预算、metrics | 断言用 `grep -qF` 匹配响应子串，**子串一改就误报**；**依赖真实模型**（`smart-model`）→ 当前环境 10 项失败；不覆盖 UI | **33 通过 / 10 失败**（基线 31/10；新增的 2 条是存储后端一致性断言，都通过。10 项失败中 7 项源于模型无凭证（R-01），3 项源于 ChatBI Text2SQL 通路 400（R-04）） | ❌ —— 无变异用例；且它不在 CI，失败不挡合入 |
| `scripts/verify-console-approvals.mjs` | 审批链路浏览器验收（21 处断言）：OIDC 登录、对话触发审批单、只读员工无批准/驳回按钮、列表分页、临时数据清理 | 需全栈 + 模型；**失败时无法区分「权限错」与「模型不可用」** | 3/6（R-01） | ❌ |
| `scripts/verify-console-stream.mjs` | 流式对话浏览器验收（20 处断言） | 同上 | 3/4（R-01） | ❌ |
| `scripts/verify-console-workflows.mjs` | 工作流页浏览器验收（149 处断言） | 不覆盖工作流的**真实执行**（只覆盖 UI 与接口） | 148/148 通过 | ❌ |
| `scripts/verify-console-knowledge.mjs` | 知识库页浏览器验收（28 处断言） | 不覆盖文档**写入**的部门/密级判定 | 26/26 通过 | ❌ |
| `scripts/verify-console-login.mjs` | 登录流程浏览器验收（23 处断言） | 不覆盖 IdP 侧的真实异常流 | 21/21 通过 | ❌ |
| `scripts/verify-console-management-pages.mjs` | 管理页布局与权限浏览器验收（30 处断言） | 只验布局与可达性，不验数据正确性 | 全通过 | ❌ |
| `scripts/verify-console-model-selector.mjs` | 模型选择器浏览器验收（13 处断言） | 不覆盖模型**调用**成功率 | 全通过 | ❌ |
| `scripts/verify-console-user-admin.mjs` | 用户管理页浏览器验收（11 处断言） | 不覆盖真实 Keycloak 侧的权限收敛 | 全通过 | ❌ |
| `scripts/verify-console-composer-shortcuts.mjs` | 输入框快捷键与提示位置浏览器验收（10 处断言） | 只覆盖 Chromium | 全通过 | ❌ |
| `scripts/verify-console-touch-targets.mjs` | **R3 真实渲染尺寸检查**（20 项断言 = 10 个侧栏页签 × 触控目标/字号两项）：读 `getComputedStyle` 的真实字号与 `getBoundingClientRect` 的真实触控目标尺寸 | **不覆盖弹窗、抽屉、下拉菜单里的元素**（要交互才出现）；**不覆盖窄屏断点**；侧栏导轨按 WCAG 2.5.8「等效控件」**条件式**豁免（当页找不到达标的 `sidebar-trigger` 就照常判失败）；行内 `a` 按行内例外放过 | **20/20 通过**（2026-12-08 实测，10 个页签全绿） | ✅ —— 反向验证 4 组全部实测变红（见下） |
| `scripts/check-production-readiness.mjs` | **生产准入检查**（B7）：拉网关 `/readiness` 报告并打印成可读的表，**有 blocker → 退出码 1**，**拿不到报告 → 退出码 2** | **拉的是网关的实时报告**，网关本身起不来时用不了（那种情况由启动守卫负责报错）；不校验部署编排文件；**浏览器 HTTPS / 出网白名单**两条判据尚未纳入（**示例密钥**一条已于 2026-12-09 补齐，会以 blocker 形式让本脚本退出码 1） | **实测**：正常形态 0 blocker（退出码 0）；危险生产配置 3 blocker（退出码 1） | ✅ —— 判定逻辑的正反对照在 `tests/production-readiness.test.ts`；端到端两种形态都实测过 |
| `scripts/capture-console-pages.mjs` | 页面截图采集 | **不是断言型门禁**，只产出截图供人工看 | 未在 CI | — （截图无判据） |

---

## 五、盲区汇总（按严重度）

| # | 盲区 | 影响 | 补法 | 归属 |
|---|---|---|---|---|
| G-1 | **默认 `npm test` 静默跳过 125 项真实依赖测试**（114 项 PG 契约 · 含 1 项真实 PG 锁等待 + 11 项 Redis 并发端口） | 本地开发默认等于少验证了整套 PostgreSQL 存储契约、Redis 并发端口与服务端语句超时 | `vitest.config.ts` 缺环境变量时打 warning；或加 `npm run test:full`；CI 保持现状 | R-03 / B1 |
| G-1b | **3 个 PostgreSQL 用例在缺环境变量时「假绿」**（`if (!postgresUrl) return;`，被计为 passed 但断言数为 0） | 最新默认「1277 passed」中仍有 3 项是空的——比静默跳过更隐蔽，因为它连 skipped 计数都不占 | 改成 `it.skipIf(!postgresUrl)`；并全仓排查同模式的提前 return | R-05 / B1 |
| G-2 | **10 个浏览器验收脚本 + `e2e-check.sh` 全部不在 CI** | UI 回归与端到端回归挡不住任何合入 | 在有 Keycloak + 模型 Provider 的专用 runner 上挂 nightly；本地作为发布前清单 | B1 / C 批 |
| G-3 | **webui 引包根无守卫** | 前端可能重新引入 `node:crypto` 依赖，导致浏览器构建失败或运行时报错 | 加 lint 守卫：`apps/webui/**` 不得 import `@eap/<pkg>` 包根 | B1 |
| G-4 | **`workflow-package.test.ts` 的 `readdir` 非递归 + `dist` 不存在就跳过** | `workflow-core/src` 一旦出现子目录，依赖面守卫静默漏扫；本地不构建时产物检查空跑 | 改 `readdir(dir, { recursive: true })`；`dist` 缺失改成断言失败 | B1 |
| G-5 | **依赖方向只管了 1 条边** | 其余 5 个包之间的依赖方向无人看守 | 扩展 `workflow-package.test.ts` 为通用的包依赖矩阵检查 | B1 |
| G-6 | **本地门禁不能替代当前 HEAD 的真实 CI 结果** | **2026-12-09 已复验（B6 第九批「第二轮独立复核」之后）**：run `48293993205`（head_sha `c14548a`）**全部步骤 success** —— 该 SHA 的树**包含**本轮 2 个提交（`7e0831c` 第二轮复核的 5 个缺陷修复 · `c14548a` 文档回填）；run `48285831949`（head_sha `4147caa`）**全部步骤 success** —— 该 SHA 的树**包含**本轮 2 个提交（`dc5eeef` 5 个缺陷修复 · `4147caa` 文档回填）；run `48275619954`（head_sha `d9c9025`）**全部步骤 success** —— 该 SHA 的树**包含**本轮 2 个提交（`d744474` V1 冻结守卫测试 · `d9c9025` 文档回填）；run `48273240132`（head_sha `5a5a61a`）**全部步骤 success** —— 该 SHA 的树**包含**本轮 2 个提交（`7ee69f4` 列级检测 · `5a5a61a` 文档回填）；run `48269365330`（head_sha `4d8a40f`）**全部步骤 success** —— 该 SHA 的树**包含**本轮 2 个提交（`78d9a6f` 旧库升级演练 · `4d8a40f` 文档回填）；run `48265370454`（head_sha `7e038b5`）**全部步骤 success** —— 该 SHA 的树**包含**本轮 2 个提交（`48f314c` 关掉两处已知边界 · `7e038b5` 文档回填）；run `48254405520`（head_sha `b403be7`）**全部步骤 success** —— 该 SHA 的树**包含**本轮 2 个提交（`90e19e8` 存量库接管 · `b403be7` 文档回填）；run `48236796080`（head_sha `0a81cc1`，第二批：场景 9 + 演练 ①）**全部步骤 success**；run `48232301708`（head_sha `c2b45d8`）**全部步骤 success** —— 该 SHA 的树**包含**本轮 4 个提交（`78fec48` 表格破例修复 · `30b53e0` 迁移器内核 · `dba2341` 表格结构门禁 · `c2b45d8` 文档回填，代码与文档一次推送，Actions 只对分支尖端跑一次）；run `48224729226`（head_sha `66a9386`，B7 的 CI 回填提交自身）**全部步骤 success**；run `48224251318`（head_sha `dc955d2`）**全部步骤 success**；run `48218914132`（head_sha `8d841ce`，C6 回填提交自身的 CI）**全部步骤 success**；run `48218145131`（head_sha `bed1da0`）**全部步骤 success** —— 该 SHA 的树**包含** C6 的代码提交 `9f3b490`；run `48195624668`（head_sha `8212963`，C4 回填提交自身的 CI）**全部步骤 success**；run `48194975581`（head_sha `0709b2e`）**全部步骤 success**；run `48110298820`（head_sha `427aa7c`）**全部步骤 success**；run `48109440027`（head_sha `05e5289`）**全部步骤 success**；run `48094290816`（head_sha `74b5279`）**全部步骤 success**；run `48093532917`（head_sha `9efc03c`）**全部步骤 success**；run `48081362447`（head_sha `bfb928a`）**全部步骤 success**；run `48075419389`（head_sha `877c1a3`）**全部步骤 success**；run `48068908279`（head_sha `902b1ba`）**全部步骤 success** —— 此前被 skipped 的三步（`npm test` 之后的故障注入探针 / `npm audit` / `helm lint`）**这几次都执行并成功**；更早的 run `48048221287`（head_sha `e0f9991`）也是 11/11 全 success。**但这条原则本身不变** —— 每次改门禁仍要重新核对当前 SHA 的每个 step，历史成功 run 不能证明当前提交 | 推送后核对当前 SHA 的每个 step，重点确认新增步骤已执行且成功 | 每次门禁变更后复验 |
| G-7 | **判据自检普遍缺失** | 结构性断言（正则计数、字符串包含、源码匹配）写错时守卫会**静默放行** | 给每个结构守卫加一条「故意写错能被抓住」的变异用例 | B1 |
| G-8 | **`npm audit` 只查生产依赖** | devDependencies 的漏洞完全不在视野内 | 单独跑一次 `npm audit`（含 dev）作为 nightly，不阻断 | C 批 |
| G-9 | **本地环境比 CI 宽松**——CI 跑在干净 checkout 上，本地跑在开发机上 | 本地全绿、CI 全红，且**这种差异可以长期不被发现**：本仓库的 CI 从 2026-11-27 起连续 20 次全红（R-06）。**2026-12-08 又犯一次（R-09）**：守卫断言了按设计不入库的 `AGENTS.local.md`，开发机上有、干净 checkout 里没有 → CI run `48057687155` 的 `npm test` 红，**后面 3 个 step 全部 skipped** | CI 加一步「`git clone` 到临时目录再 `npm ci && npm test`」，从结构上消除本地多出来的东西。**本轮仍是人工做的干净 checkout 复跑**（`git clone --depth 1` 到临时目录 → 61 文件 / 819 用例全过）—— 下一次可能还是靠人工 | B1 |
| G-10 | **流水线里靠后的步骤可能从来没被执行过** | `npm test` 修好后，`npm audit` 才第一次跑起来并又检出 critical（R-07）；第 9 步 `helm lint` 同理。「前一步绿了」不等于「整条流水线是好的」 | CI 跑通后**逐 step 确认结论**，别只看总状态；把「每个 step 是否至少执行过一次」纳入验收 | B7 |
| G-11 | **R3 浏览器尺寸检查只覆盖侧栏 10 个页签的已渲染状态** | 弹窗、抽屉、下拉菜单里的元素（要交互才出现）与窄屏断点下的布局**完全没有被量过**——窄屏下控件更挤，触控目标不达标的概率反而更高 | 脚本增加「打开弹窗后再量」的遍历；或补一份窄屏视口（375px）的专项检查 | C 批 |
| G-12 | **R3 脚本不在 CI，且它自己也不在 CI** | 它需要 Keycloak + 全栈运行。**门禁存在这件事本身**由 `tests/ui-tokens.test.ts` 的元守卫看守（脚本被删或阈值被放宽会变红），但「脚本被改了但没人跑」仍然挡不住 | 挂 nightly runner；本地发布前清单 | C 批 |
| G-13 | **判据可能只在「够快的机器」上成立** —— 机器速度差异与「文件是否存在」一样，会让本地绿、CI 红 | 本仓库 **2026-12-08 踩过一次（R-10）**：`tests/start-all.test.ts` 用「等固定 100ms」同步「子进程变僵尸」，实测该转换要 **84–215ms**，慢机器上必然把「还活着」误判成「不是僵尸」 → CI run `48063633965` 的 `npm test` 红，**后面 3 个 step 全部 skipped** | ① 状态同步一律**轮询到条件成立**，不写固定等待；② `tests/timing-guards.test.ts` 守住「观察进程状态的测试不得用固定等待同步」；③ **CI 里没有「让机器变慢」的步骤** —— 慢机器只由测试内部模拟，真实 runner 的速度差异**仍未被门禁覆盖**（本条仍未闭合） | B 批 |
| G-14 | **证据链只覆盖 `knowledge.search` 一条链，且没有真实模型端到端** —— 评测集的「误报 0 · 漏报 0」只在这 **17 条构造样本**上成立；写工具、无工具支撑的 `public_web` 类内容**都不在证据链内**；证据记录**没有清理机制**（只增不减） | 其它来源的编造照样能通过；真实模型产出的引用分布完全没测；长期运行的存储增长未量化 | ① 按 B5 的副作用与审批分类扩展到其它工具；② 接真实模型跑一轮回归样本，把真实误报率写进**默认开关**的决策依据；③ 补保留期清理任务 | C 批 |
| G-15 | **门控契约矩阵的「格子属于哪一列」机器判不了** —— 守卫能查列数、状态词、引用是否存在，**查不出「这格写的是不是这一列该管的事」**。**2026-12-08 实测踩过**：C2 矩阵的「工作流节点执行」与「工具调用写」两行**列错位**（「证据真实性」列里装的是中断恢复的内容），而行列数是对的 → `tests/gating-contract.test.ts` 一直全绿 | 一张**权威表格**的某一列写着另一列的内容，读表的人会照着错的内容做判断，而且没有任何门禁会红 | ① 本轮已修正两行（随 C1 一起）；② 长期靠**人工复核 + 改动时的逐格比对**；③ 若要机检，需要给每类门控定义**可判定的标记**（例如「证据真实性」列必须出现 `evidence` 字样），否则只能靠人 | C 批 |

---

## 六、判据自检状态汇总

| 判据自检 | 数量 | 清单 |
|---|---|---|
| ✅ | **97 个测试文件** + 1 个 CI 配置项（concurrency） | 见 §一 / §三各行 |
| ❌ | **1 个测试文件** + CI 的 3 项 | `tests/workflow-package.test.ts`；CI 的「当前 HEAD 的 typecheck 步骤未实测」「跨 ref 隔离未实测」「缺 PG/Redis 变量无告警」 |
| — （无判据） | 1 个 | `scripts/capture-console-pages.mjs`（截图采集，无断言） |

> 98 个测试文件全部登记，无遗漏（脚本核对：登记去重后 98 == 磁盘上 98 个 `tests/*.test.ts`）：
> §二 收录 14 个结构守卫（涉及 15 个测试文件，其中 2 行各自同时提到 2 个文件）；§三 列出 94 行（涉及 94 个测试文件），
> 其中 `workflow-package.test.ts` / `start-all.test.ts` / `demo-credentials.test.ts` / `ci-gates.test.ts`
> / `ui-tokens.test.ts` / `agents-doc.test.ts` / `production-readiness.test.ts` / `timing-guards.test.ts`
> / `gating-contract.test.ts` / `gateway-async-routes.test.ts`
> 其中 11 个与 §二 重复计数——去重后恰好 98 个唯一文件（94 + 15 − 11 = 98）。
>
> **R3 浏览器尺寸检查（`scripts/verify-console-touch-targets.mjs`）的判据自检 —— 4 组反向验证全部实测变红**：
>
> | # | 注入的缺陷 | 实测结果 |
> |---|---|---|
> | 1 | `ModelsPage` 模型行按钮去掉 `min-h-6` | ❌ 变红：`724×22 button.flex.min-w-0.flex-1`（7 处） |
> | 2 | `AuditPage` Trace 按钮去掉 `inline-flex min-h-6 items-center` | ❌ 变红：`128×20 button.code-name`（100 处） |
> | 3 | **删掉 `NavToggle`**（侧栏开合的唯一可达控件） | ❌ 变红：`16×720 button…sidebar-rail` 在 10 个页签全部报出 —— **证明条件式豁免不是无条件放行** |
> | 4 | `.code-name` 字号改 `text-xs` → `text-[10px]` | ❌ 变红：`10px code.code-name`（4 个页签 213 处）—— 字号这一侧同样能被抓住 |
>
> 移除上述注入后均转绿（20/20）。第 3 组是最关键的一组：
> 如果豁免写成「按选择器白名单放过导轨」，这一组就**测不出问题**——
> 平台会只剩一个 16px 的开合入口，而门禁还在报绿。
>
> **未执行**：窄屏视口（375px）与弹窗/抽屉内部元素**未测**（脚本不覆盖，见 §五 G-11）。

---

## 相关文档

- 已知红项台账（R-01 模型凭证、R-02 CI 触发归档、R-03 静默跳过、R-04 ChatBI 通路、R-05 假绿用例）→ `docs/known-red-items.md`
- 界面整改的「刻意不做 / 未执行」逐条记录 → `docs/ui-consistency-fixes.md`
- Batch 0/1/2 的执行顺序与验收门槛 → `docs/implementation-roadmap.md`
- 根工程约定（给 AI 代理与新同事）→ `AGENTS.md`；本机专属信息 → `AGENTS.local.md`（不入库）
- 工具副作用/审批/拒绝契约设计（B5，**待评审**）→ `docs/tool-contract-design.md`
- 双存储迁移与存量库接管设计（B6，**待评审**）→ `docs/storage-migration-design.md`
