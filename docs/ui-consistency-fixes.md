# 界面一致性整改说明

本轮整改把平台界面收敛到同一套令牌化设计语言。改动覆盖 `apps/webui`（React 19 + Vite + Tailwind v4）与
`deploy/compose/ragflow/nginx` 的两个静态页。两个提交合计触及 61 个文件：
`apps/webui/src` 45、`packages/` 4、`deploy/compose` 2、`scripts/` 5、构建配置 4、本文件 1。

- `0b0f936` 界面一致性整改：语义色令牌化并统一控件、空态与标题层级 —— 第 1–17 条
- `25a9dad` 残留问题整改：全局动效降级、触控目标达标、弹层统一与契约单一来源 —— 第 18–22 条

## 一、令牌基座

`apps/webui/src/styles.css` 是唯一的配色来源。新增/重定义了三组语义色族，每族四个角色，
角色之间不可互相顶替：

| 角色 | 用途 | 浅色 | 暗色 |
| --- | --- | --- | --- |
| `--{族}` | 状态文字 / 描边 / 圆点 / 进度条 | 700 档（深字） | 300 档（浅字） |
| `--{族}-surface` | 状态块底色 | 50 档 | 950 档 40% 透明 |
| `--{族}-border` | 状态块描边 | 200 档 | 800 档 |
| `--{族}-solid` | 实心按钮底色（压白字） | 700 档 | 700 档（按钮再叠 /60） |

族为 `success` / `warning` / `destructive`。浅深两套主题的切换只发生在这一层，
组件里不再出现成对的 `dark:` 补丁，也就不存在「只补了一半」的可能。

> 「状态色」与「按钮底色」必须分开。早先两者共用一个 `--destructive`，结果徽标文字在状态底色上
> 只有 4.01:1，达不到正文可读门槛；拆成 `--destructive` / `--destructive-solid` 后升到 8.46:1。

另新增 8 个工作流节点类型强调色 `--node-{input,llm,knowledge,tool,condition,agent,approval,output}`，
画布节点边框由此进入平台配色体系，不再是组件里自选的一套 `-400` 色阶。

## 二、逐条对照

> **两列的读法**：
> **刻意不做** = 本次评估过、但主动放弃的方案，以及放弃的理由。写出来是为了让后来者知道
> 「这条路走过、为什么不选」，而不是过几个月再提一遍同一个方案。
> **未执行** = 本次**没有做**的验证动作。写出来是为了避免把「改了」当成「验证过了」——
> 本表是改动清单，不是验收报告；实际跑了什么见 §三。
> 两列都不允许留空。留空等于把「没想到」和「没做」混成一句话。

| # | 问题 | 处理 | 刻意不做 | 未执行 | 位置 |
| --- | --- | --- | --- | --- | --- |
| 1 | 画布状态徽标无暗色变体 | 四态改用语义令牌；「执行中」并入主色 | 不为每个状态各写一组 `dark:` 补丁——那只会把「只补了一半」的风险搬到另一种形式 | 未做对比度的自动化回归（4.01:1 → 8.46:1 是一次性人工测算，无断言守住） | `components/workflow/WorkflowCanvas.tsx` |
| 2 | 画布端口写死白边 | 端口边框跟随卡片底色 | 不用半透明白色叠加——暗色下仍偏亮，且会压过卡片自身描边 | 未做画布截图像素级对比（结论取自 DOM 计算样式） | `components/workflow/WorkflowCanvas.tsx` |
| 3 | 侧边栏描边阴影从不生效 | `hsl(var(--sidebar-border))` → `var(--sidebar-border)`（令牌是 oklch，包 hsl 会被整条丢弃） | 不把令牌体系整体从 oklch 改成 hsl——会牵动全站上百处色阶，爆炸半径远大于本条 | 未加 lint 守卫防止 `hsl(var(--…))` 再次出现（当前全站仅 1 处文本命中，在注释里，见 §四） | `components/ui/sidebar.tsx` |
| 3b | 同机制在 reasoning 渐变上 | 改用 `color-mix(in oklab, …)` | 不用双层 `background-image` 叠加——层序难维护，暗色下容易出脏边 | 未在 Safari / Firefox 交叉验证 `color-mix` 的实际渲染（实测仅 Chromium） | `components/assistant-ui/reasoning.tsx` |
| 4 | 按钮被 24px 图标撑高 | 全站 25 个 lucide 图标补显式尺寸（`.btn` 用 size-4，`btn-sm` 用 size-3.5）；过滤行加 `items-center` 防止按钮被字段拉高 | 不把所有按钮压到 24px——主按钮 32px 是既有规格，压平会破坏信息层级 | 未做按钮高度的自动断言（结论来自一次性 DOM 测量） | 全站 + `pages/AuditPage.tsx`、`pages/KnowledgePage.tsx` |
| 5 | 字号阶梯断裂 | 62 处 `text-[10px]/[11px]` 全部归到 `text-xs`（12px），全站无小于 12px 的可见文字 | 不保留 10/11px 作为「次要信息」阶梯——上一轮的断层正是这类「局部例外」累积出来的 | 未加 CI 扫描阻止 `text-[Npx]` 重新出现（当前全站 0 处，见 §四） | 全站 |
| 6 | 语义色没有令牌 | 硬编码色阶 130 处清零，改语义令牌 | 不做色阶到令牌的机械全量替换——那会把纯装饰色也塞进语义色族，破坏「四角色不可互替」 | 未加 lint 守卫（当前全站仅 2 处 `border-emerald-400` 文本命中，均在「不要这样写」的注释里） | 全站 + `styles.css` |
| 7 | 两套按钮体系焦点视觉不同 | `.btn` 补 `focus-visible:ring-[3px] focus-visible:ring-ring/50`；表单控件的第二套焦点写法（`ring-2 ring-primary/20`）统一成平台标准 | 不靠浏览器默认 outline 兜底——`.btn` 显式 `outline-none` 已经把它去掉了，默认值根本不参与 | 未做全站 Tab 序遍历的焦点环截图断言 | `styles.css`、6 个 `FIELD_CLASS` |
| 8 | 空态 / 加载态三套写法 | `EmptyState` / `Loading` 加 `compact` 变体，5 处纯文字空态与 Suspense 兜底改用共享组件 | 不把所有加载态统一成同一种 spinner——骨架屏与进度条的语义不同 | 未加「禁止裸文本空态」的 lint 守卫 | `components/ui.tsx`、`pages/WorkflowRunPage.tsx`、`components/AppSidebar.tsx`、`components/workflow/NodeConfigForm.tsx`、`App.tsx` |
| 9 | 术语混用 | 兜底标题「新任务」→「新对话」；对话页副标题与输入框提示改为「需求 / 问题或需求」 | 不改后端字段名与 API 契约——本条是展示层问题，改契约会把改动扩散到网关、审计与迁移 | 未核对后端返回文案中的同义表述（本次只扫了前端源码） | `App.tsx`、`components/AppSidebar.tsx`、`pages/ChatPage.tsx`、`components/assistant-ui/thread.tsx` |
| 10 | 残留英文与图标线宽不一 | 「Add Attachment」「Update」「Remove file」「Attachment preview」「Toggle Sidebar」等中文化；附件加号图标 20px/1.5px → 16px/2px | 不翻译产品专名与协议标识（RAGFlow、OIDC 等），避免制造「中英混排」的新割裂 | 未做英文界面 / 多语言场景的验证（产品当前只有中文界面） | `components/assistant-ui/attachment.tsx`、`thread.tsx`、`components/ui/sidebar.tsx` |
| 11 | 标题层级跳级 | 页面 h1 → 区块 h2 → 子区块 h3；无 PageHead 的两个工作流页补 `sr-only` h1；消息体内 markdown 标题整体下移两级（h1→h3 …） | 不给每个页面都补可见 h1——那会与页面已有标题重复；缺 h1 的两页改用 `sr-only` | 未做整站 heading outline 的自动导出与基线比对（结论来自人工遍历） | `components/ui.tsx`、`pages/KnowledgePage.tsx`、`pages/WorkflowEditorPage.tsx`、`components/workflow/NodeConfigForm.tsx`、`components/ApprovalCard.tsx`、`components/assistant-ui/markdown-text.tsx` |
| 12 | 对话页标题大小倒挂 | 空态标题 30px → 18px，低于页面 h1（20px） | 不把空态标题放大到与 h1 齐平——那才是真正的倒挂 | 未在 390px 窄屏下单独实测该标题（窄屏实测只覆盖了字号下限与横向溢出） | `components/assistant-ui/thread.tsx` |
| 13 | 画布节点配色自成一套 | 八个节点类型改用 `--node-*` 令牌 | 不直接复用 `success`/`warning`/`destructive` 语义色族——节点类型是分类维度，与状态维度正交；混用会让「红=失败」的约定失效 | 未做 8 种节点色在暗色主题下的对比度实测（实测只覆盖了状态徽标） | `workflow/nodeCatalog.ts`、`components/workflow/WorkflowCanvas.tsx` |
| 14 | RAGFlow SSO 是第三套界面语言 | 两个静态页改为令牌驱动（`prefers-color-scheme` 双主题、`color-scheme: light dark`），按钮/卡片圆角与字号对齐控制台 | 不把 RAGFlow 页面收进 React 应用——会改部署拓扑与 nginx 路由，远超「界面一致性」的范围 | 未做 SSO 页深浅主题切换的自动化断言（该页由 nginx 直接投递，不在 Vite 作用域内） | `deploy/compose/ragflow/nginx/login-sso.html`、`logout-done.html` |
| 15 | 同一控件两套实现 | `.page`→`PageShell`、`.seg`→`Segmented`、`.detail-grid`→`DetailGrid`、`.json-block`→`JsonBlock`、`.chip`→`Badge`；失去使用者的 8 个语义类从 `styles.css` 删除 | 不把旧类名保留为 `@deprecated` 别名继续对外——那会让两套实现长期并存，正是本条要消灭的状态 | 未加「禁止新增语义类」的 lint 守卫（→ B1） | 7 个页面 + `styles.css` |
| 16 | 死代码藏第三套会话列表样式 | 删除 `components/assistant-ui/thread-list.tsx`、`threadlist-sidebar.tsx`（只被彼此引用） | 不做全仓库未使用文件的批量清理——超出本轮范围，且无法逐个确认外部引用方 | 未跑全仓死代码扫描器（结论基于 import 图人工追溯） | 同左 |
| 17 | 圆角与阴影档位不统一 | 卡片容器统一 `rounded-lg + shadow-sm`，浮层统一 `rounded-lg + shadow-lg`，表单控件 `shadow-xs`；仅内嵌侧边栏容器保留 `rounded-xl`（布局容器，不是卡片） | 不把圆角统一成单一数值——布局容器与卡片的圆角语义不同，一刀切会让容器看起来像卡片 | 未做阴影档位的自动断言 | 全站 |
| 18 | 全局动效无降级 | 新增全局 `@media (prefers-reduced-motion: reduce)`，覆盖全站 33 处动画（此前只有 3 处 shimmer 单独挂了 `motion-reduce:animate-none`） | 不用 `animation: none`——Radix Presence 靠 `animationend` 判断退场结束并卸载节点，`none` 会让事件永不触发，Dialog / Sheet / Popover 关闭后留下不可交互的空壳 | 未做浏览器端 `animationend` 的自动化断言（未验证降级后弹层是否仍能正常卸载） | `styles.css` |
| 19 | 触控目标不达标（WCAG 2.2 SC 2.5.8） | 7 类元素全部提到 ≥24×24：Toast 关闭按钮、`.trace-detail` summary、UsersPage 搜索框、ProviderManager 行按钮、WorkflowsPage 标题按钮、两个 sidebar action | 不用「去掉 `md:after:hidden` 扩命中区」——那会在可见按钮外留一圈看不见的删除热区，点会话行右缘会误删 | 未做触屏真机实测。**「撤回修复后同一探针转红」的对照验证已在 Batch 1 / B2 补上**（见 §五） | `Toast.tsx`、`UsersPage.tsx`、`ProviderManager.tsx`、`WorkflowsPage.tsx`、`AppSidebar.tsx` |
| 20 | 弹层实现分裂（身份弹层用原生 `<details>`） | 换成 Radix Popover，与同文件的「最近对话」同一套实现 | 不手写原生 `<details>` 的关闭逻辑——跨导航、点外部、Escape 三类边界条件难以穷举（实测点外部与跨导航都不关闭） | 未覆盖屏幕阅读器下的焦点陷阱与焦点归还行为 | `components/AppSidebar.tsx` |
| 21 | 契约在前端存在多份副本 | 新增 `@eap/workflow-core/*` 与 `@eap/platform-core/types` alias（tsconfig paths + vite resolve.alias + vitest resolve.alias）指到后端源码；节点类型、分支类型、角色、密级单一来源 | 不抽一个共享 npm 包——包入口 `index.ts` re-export 了带 `node:crypto` 的 `concurrency.ts`，浏览器打不进去 | 未加「webui 不得引包根」的 lint 守卫（→ G3 / B1） | `apps/webui/tsconfig.json`、`vite.config.ts`、`vitest.config.ts`、`packages/*/src` |
| 22 | 三处元素无焦点指示 | Toast 关闭、退出登录、用户搜索框补焦点环（三者原本 `outline-none` 且无替代反馈） | 不靠浏览器默认 outline 兜底——这三处都显式去掉了 outline，必须给替代反馈 | 未做全站 `outline-none` 元素的逐个 Tab 实测；静态扫描结果见 §四 | `Toast.tsx`、`AppSidebar.tsx`、`UsersPage.tsx` |

## 三、验证

### 自动化

- `npx tsc -b`（webui 及各后端包）零错误；`npx vite build` 成功。
- `npx vitest run`：**默认环境**（不设 `WORKFLOW_TEST_POSTGRES_URL` / `WORKFLOW_TEST_REDIS_URL`）55 个测试文件、
  762 项中 706 通过 + 56 skipped；**补齐两个环境变量后**（真实 PostgreSQL + 真实 Redis 契约套件）
  57 个文件、**762 项全部通过、0 skipped**。
  56 个 skipped = 44 项 PostgreSQL 存储契约 + 11 项 Redis 并发端口 + 1 项真实 PG 锁等待；
  另有 3 个 PostgreSQL 用例在默认环境下用 `if (!postgresUrl) return;` **提前返回**，被计为 passed 但断言数为 0。
  默认跑 `npm test` 等于少跑这 56 项、并有 3 项空绿——见 `docs/guards.md` 的已知盲区与
  `docs/known-red-items.md` 的 R-03 / R-05。
- 9 个控制台浏览器验收脚本：7 个全通过，2 个有失败项（见下）。

### 浏览器验收脚本的逐项结果

> 这一节是**逐脚本**记录，不是「全部通过」。9 个脚本里有 2 个带失败项，
> 原因与复验情况另见 `docs/known-red-items.md`。

| 脚本 | 结果 | 备注 |
| --- | --- | --- |
| `verify-console-login.mjs` | 21/21 通过 | 身份触发器改为按 `aria-label` 定位，不再耦合标签名 |
| `verify-console-workflows.mjs` | 148/148 通过 | 三处断言改为按 heading 角色匹配 |
| `verify-console-knowledge.mjs` | 26/26 通过 | 同上 |
| `verify-console-management-pages.mjs` | 全通过 | |
| `verify-console-model-selector.mjs` | 全通过 | 「新建任务」→「新建对话」的陈旧断言一并更正 |
| `verify-console-user-admin.mjs` | 全通过 | |
| `verify-console-composer-shortcuts.mjs` | 全通过 | |
| `verify-console-approvals.mjs` | **3/6 通过** | 失败 3 项，根因是本机无可用模型凭证 → 见 `docs/known-red-items.md` R-01 |
| `verify-console-stream.mjs` | **3/4 通过** | 失败 1 项，同一根因 → `docs/known-red-items.md` R-01 |

### 针对性实测

1600×1000 与 390×844，浅色与暗色：无小于 12px 的可见文字；按钮高度只出现 32 / 24 两档；
按钮内图标均有显式尺寸；键盘聚焦时 `.btn` 渲染 `0 0 0 3px` 的 `ring-ring/50` 焦点环；
暗色下状态徽标底色不再出现近白块且文字对比度 ≥ 8.4:1；画布端口描边不再是纯白；
标题层级无跳级；窄屏无横向溢出。

### 验收脚本同步调整

三处脚本原先把「标题层级」写死进了断言，而层级跳级正是本次要修的缺陷，已改为按 heading
角色断言，不再耦合具体级别：

- `scripts/verify-console-workflows.mjs`：`h4:has-text("审核")` → `getByRole('heading', { name: '审核' })`
- `scripts/verify-console-knowledge.mjs`：`locator('h4')` → `getByRole('heading').first()`
- `scripts/capture-console-pages.mjs`：`waitForSelector('h4:visible')` → 匹配详情区任意标题级别

另 `scripts/verify-console-model-selector.mjs` 仍在找「新建任务」按钮 —— 该文案在本轮之前
就已改成「新建对话」，脚本属陈旧断言，一并更正。

## 四、静态复查数据（2026-12-08）

这一节是「改动落地后机器复查」的结果，与 §二 的「刻意不做 / 未执行」配套阅读：
那些列里承诺过的守卫，如果这里出现非零命中，说明承诺没兑现。

| 检查项 | 命令 | 2026-12-08 结果 |
| --- | --- | --- |
| `hsl(var(--…))` 包裹 oklch 令牌 | `grep -roE 'hsl\(var\(--' apps/webui/src` | 1 处文本命中，位于 `components/assistant-ui/reasoning.tsx:104` 的注释里，**无实际使用** |
| 任意字号 `text-[Npx]` | `grep -roE 'text-\[[0-9]{1,2}px\]' apps/webui/src` | **0 处** |
| 硬编码色阶 `*-{slate…rose}-[0-9]{2,3}` | 同式 grep（13 个前缀） | 2 处文本命中：`styles.css:92`、`workflow/nodeCatalog.ts:34`，**均在「不要这样写」的注释里** |
| `outline-none` 元素 | `grep -ro 'outline-none' apps/webui/src` | 28 处文本命中，分布在 22 个文件；`focus-visible` 52 处、`focus-within` 8 处 |
| 契约副本 | `grep -rn '@eap/workflow-core' apps/webui/src` | 已全部改为 alias 指后端源码；**「webui 不得引包根」的 lint 守卫仍未加**（→ B1） |

> `outline-none` 一行只统计数量，不下「全部有替代焦点指示」的结论。
> 第 22 条只补了 3 处，**全站 28 处 `outline-none` 的逐个 Tab 实测仍未做**——
> 这是本轮已知且未闭合的缺口。

---

## 五、Batch 1 / B2 的复测（2026-12-08）

§二 第 19 条当时留的「未做『撤回修复后同一探针转红』的对照验证」已在本轮闭合，
并把一次性手工测量固化成常驻门禁。

### 本轮新修的 3 处

| # | 问题 | 处理 | 刻意不做 | 位置 |
| --- | --- | --- | --- | --- |
| 19b | 圆角 `9999px` 不在平台圆角白名单（2/4/8/12/999） | 改 `999px` | **不加豁免**——仓库的取舍是「让代码符合规则」，不是「维护白名单」 | `apps/webui/src/styles.css:310` |
| 19c | 模型行按钮渲染 **724×22**（模型与路由页，7 处） | 加 `min-h-6`，与 `ProviderManager.tsx:235` 已有的同一先例一致 | 不改成 `min-h-8`——24px 是 WCAG 2.5.8 的下限，抬更高会破坏行密度 | `apps/webui/src/pages/ModelsPage.tsx:207` |
| 19d | Trace 展开按钮渲染 **128×20**（审计与 Trace 页，100 处） | 加 `inline-flex min-h-6 items-center`，与 `WorkflowsPage.tsx:516` 同一先例 | 不改共享的 `.code-name` 类——它也用在**非交互**的 `<code>` 上，改类会波及表格排版 | `apps/webui/src/pages/AuditPage.tsx:456,550` |

### 侧栏拖拽导轨：豁免，但豁免是**条件式**的

导轨渲染为 16×720（10 个页签都有），但它是 `w-4` 的**装饰性拖拽条**；
真正可聚焦、可键盘操作的等价控件是同侧的 `SidebarTrigger`（28×28，`components/ui.tsx` 的 `NavToggle`）。
按 WCAG 2.5.8 的「等效控件」例外豁免，但判据写成：

> 当页**找不到**可见且达标的 `button[data-slot="sidebar-trigger"]` 时，导轨**照常判失败**。

**刻意不做**：不按选择器白名单无条件放过导轨。
那样的话哪天 `NavToggle` 被删了，平台就只剩一个 16px 的开合入口，而门禁还在报绿——
「门禁存在，但门禁已经不管这件事了」比没有门禁更危险。

### 反向验证（4 组，全部实测变红）

| # | 注入的缺陷 | 实测结果 |
| --- | --- | --- |
| 1 | 模型行按钮去掉 `min-h-6` | ❌ `724×22`（7 处） |
| 2 | Trace 按钮去掉 `inline-flex min-h-6 items-center` | ❌ `128×20`（100 处） |
| 3 | **删掉 `NavToggle`** | ❌ `16×720` 在 10 个页签全部报出 —— **证明条件式豁免不是无条件放行** |
| 4 | `.code-name` 字号改 `text-xs` → `text-[10px]` | ❌ `10px`（4 个页签 213 处） |

移除注入后均转绿（20/20 通过）。

### 固化为常驻门禁

- `tests/ui-tokens.test.ts` —— 静态门禁（R1 字号 / R2 圆角 / R4 语义色族）
  + **R3 的元守卫**（脚本被删、被放宽阈值、未登记都会变红）；
- `scripts/verify-console-touch-targets.mjs` —— 浏览器真实渲染尺寸检查（20 项）。

**仍未闭合**：
窄屏视口（375px）与弹窗/抽屉内部元素**未测**（脚本不覆盖，已登记为 `docs/guards.md` G-11）；
R3 脚本**不在 CI**（需 Keycloak + 全栈，G-12）。

## 六、新建工作流可见范围控件一致性（2026-12-12）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户要求新建工作流的可见范围参考归属部门样式 | `apps/webui/src/pages/WorkflowsPage.tsx` 中可见范围使用原生 `select`，归属部门使用 `Input + datalist`，边框、阴影、焦点和暗色样式来源不同 | 可见范围改用同一个 `Input` 组件和 `datalist`；中文标签仍映射到原枚举，无效输入失焦后恢复上一个合法值；浏览器验收新增 3 项检查 | 不改 API 枚举、提交契约和编辑器设置区；不顺带修改与本次无关的列表滚动判据 | 两个下拉控件使用相同样式，可见范围仍只有仅自己、本部门、全租户三个有效选项 | 构建、类型检查通过；默认全量测试 96 文件通过、2 文件跳过，1330 用例通过、125 用例跳过；真实浏览器 145/147，通过项包含本次新增 3/3。另两项既有滚动断言因当次列表无溢出而失败 | 未运行真实 PostgreSQL/Redis 存储契约、触屏真机及其他浏览器；本次未改存储逻辑，跨浏览器 datalist 外观未覆盖 | done | 2026-12-12 |

## 七、工作任务入口与空态文案（2026-12-12）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户指定“对话”“新建对话”改为“工作任务”“新建工作任务”，并调整空态问候语 | 侧栏、页面标题和两个新建按钮仍使用旧文案，空态使用“今天想完成什么工作？” | 侧栏和页面标题改为“工作任务”，桌面与窄屏按钮改为“新建工作任务”，问候语改为“今天能帮你完成什么工作？”；同步三个浏览器脚本的入口选择器 | 不修改 API 的会话字段和持久化契约，仅收敛展示文案 | 用户看到新的工作任务入口、新建按钮和问候语 | 构建、类型检查通过；默认全量 96 文件通过、2 文件跳过，1331 用例通过、125 用例跳过；触控与字号 20/20；模型选择器浏览器验收通过；部署后确认桌面与窄屏的新建按钮均可打开新空态，入口、标题、问候语均生效 | 未重复运行真实模型生成、真实 PostgreSQL/Redis 存储契约与 CI；本次仅改展示文案和对应选择器 | done | 2026-12-12 |

## 八、响应式、语义色、共享控件与人物用户名（2026-12-12）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户要求一起修复界面一致性，并将人物 ID 换成用户名 | 窄屏审批操作区被裁剪；三页密级色调各自判断；工作流及多个表单存在独立 `select` 样式；残留旧对话文案与英文日期占位；审批、审计、工作流、知识、模板和厂商记录直接展示 UUID | 操作区与状态组支持换行/横向滚动；密级映射收口到 `format.ts`；新增共享 `Select` 并统一输入焦点/暗色/阴影；工作任务文案收口；时间输入改为 `YYYY-MM-DD HH:mm` 并标出非法值；新增 `GET /v1/users/lookup` 和 `useUserNames`，只返回同租户 ID 与用户名 | 不把管理员完整用户列表开放给普通用户；不把用户名用于授权或审计关联；不改变表格自身的横向滚动语义；不顺带修改与本轮无关的列表滚动判据 | 刷新在窄屏可见，密级颜色一致，所有原生下拉框共用组件；人物优先显示用户名，未知、已删除或目录失败时保留原 ID | 构建、类型检查通过；默认全量 97 文件通过、2 文件跳过，1335 用例通过、125 用例跳过；审批浏览器 21/21；工作流浏览器 146/148，新增用户名检查通过，另两项既有滚动断言因当次列表无溢出失败；普通员工目录查询及审计、知识、厂商、用户页面实测均通过 | 未运行真实 PostgreSQL/Redis 存储契约、其他浏览器和 CI；默认全量的 125 项因此跳过；真实 IdP 未覆盖 | done | 2026-12-12 |

## 九、人物目录查询的性能与降级收口（代码评审落地，2026-12-12）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 代码评审（对 `900fdca` / `b9b614d` 两个提交的评审意见，5 条） | ① **审批页 N 次目录扫描**：`apps/webui/src/components/ApprovalCard.tsx` 里每张卡片各调一次 `useUserNames`，而卡片是按条目 map 出来的（`apps/webui/src/pages/ApprovalsPage.tsx`，页大小 10/20/50，见 `apps/webui/src/components/ui.tsx`），网关侧 `/v1/users/lookup` 每次都调 `ctx.userAdmin.list()` —— 把整个 realm 的用户表分页翻完（`packages/gateway/src/identity/user-admin.ts`），**该层无任何缓存**；改之前审批页是直接渲染 `approval.userId`，一次目录请求都没有。② **Keycloak 故障变成笼统 500**：新路由没有 try/catch，`KeycloakUserError` 落到 `packages/gateway/src/error-handler.ts` → `log.error('未捕获异常')` + `500 internal_error`，而同一文件里已有 `handleUserError` 约定（`packages/gateway/src/routes/admin.ts`）。③ **密级严重度倒挂**：新增的 `sensitivityTone` 收口成 public=neutral / confidential=warning / 其余=primary，工具页原本 confidential 是 error（红）被降成黄，internal 反而拿到强调色。④ **时间写错被静默忽略**：`toIso` 解析不出来返回 undefined，`filters.from/to` 于是不带日期条件，界面只标红不提示，导出还会静默按全量导出。⑤ **`useUserNames` 无缓存无去重**：ID 集合一变就重新全量查，且旧用户名只增不减 | ① 网关新增 `KeycloakUserService.listCached()`：30 秒目录快照 + **在途请求共用同一次扫描**（防惊群），路由改用它；`/v1/admin/users` 仍走实时 `list()`。② 路由捕获 `KeycloakUserError` → 按其 status/code/message 回传并只记 WARN；非预期异常仍然 500 失败关闭。③ 前端新增 `apps/webui/src/userDirectory.ts`：缓存键为「**租户 + ID**」、30 秒 TTL、在途去重；`useUserNames` 收敛成它的 React 绑定。④ `ApprovalCard` 改为接收 `userNames` prop，`ApprovalsPage` 在**列表层**查一次。⑤ `sensitivityTone` 改为严重度单调：public=neutral / internal=primary / confidential=error。⑥ 时间解析收口到 `format.ts` 的 `localDateTimeToIso`（严格按时间框声明的 pattern，带溢出检查）；审计页非法输入出行内错误，导出路径直接报错拒绝导出 | 不给只读目录查询记审计流水（`handleUserError` 是写操作路径，失败也写审计，对只读查询太吵）；不改 Keycloak 侧管理列表 `/v1/admin/users` 的实时语义；不做「按 ID 精确查 Keycloak」—— Admin API 没有批量按 id 查的接口，逐条查反而更慢；**不缓存前端查不到的结果**（账号新建后短时间仍显示原始 ID 的坑不要留），代价是未知 ID 每次都要问一次、由网关快照兜住；不回滚已推送到 `main` 的两个提交，也不改它们的接口租户口径与返回字段 | 审批页由「每卡一次请求」变成「每页一次」，网关目录扫描最多 30 秒一次；Keycloak 不可用时 `/v1/users/lookup` 由 `500 internal_error` 改为按错误码返回（如 `503 user_admin_not_configured`）且只记 WARN，界面仍保留原始 ID；密级徽标 confidential 三页统一为红（工具页原本就是红，知识页/用户页由黄变红）、internal 统一为强调色（用户页由灰变蓝）；审计页时间写错时出现红色行内提示「当前输入未生效，仍按全量查询」，且**导出 CSV 被拒绝**；时间框只接受 `YYYY-MM-DD HH:mm`（带 `T`/带秒也认），只给日期不再接受（此前按 UTC 零点解释） | `npm run build` 通过（6 个后端包 tsc -b + webui vite build）；`npm run typecheck` 通过（含 `tests/` 目录）；`npx vitest run`：**100 个测试文件（98 通过 / 2 跳过）、1472 个用例（1347 通过 / 125 跳过）**，较上一版（97 文件 / 1335 用例）新增 1 个文件 12 个用例（`tests/user-admin.test.ts` 14→18、`tests/user-directory-ui.test.ts` 2→5、新增 `tests/webui-format.test.ts` 5） | 未跑真实浏览器验收脚本（`scripts/verify-console-*.mjs`）：需 Keycloak + 全栈，本机未起 —— 本次改的是**取数路径**不是显示逻辑，上一轮验过的「申请人/版本作者显示用户名」断言未复跑；未跑真实 PostgreSQL/Redis 存储契约（本次未改存储逻辑，默认全量的 125 个 PG/Redis 依赖用例因此跳过）；未在真实 IdP 下实测目录查询（单测用桩）；未跑触控目标与字号脚本（需全栈）；已推送；最新 [CI run #189](https://github.com/func-agent/enterprise_agent/actions/runs/49095109039) 通过 | done | 2026-12-12 |

## 十、目录缓存与审计错误状态的边界修正（2026-12-12）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户要求修正复审发现的 3 个边界问题并提交推送 | ① 前端目录缓存过期后未删除，重查无结果仍读旧值，已删除用户可一直显示旧用户名；② `lookupUsers` 会 trim ID，但缓存层与展示层仍用原始字符串，带空白的 ID 查不到缓存；③ 非法时间导出写入 `exportError` 后只在再次导出时清除，修正时间或重置后旧错误仍显示 | 新增 `normalizeUserIds` 统一 trim、去重、排序，查询、缓存键和展示共用规范 ID；过期项先删除，重查后再次校验 TTL；时间框变化时清除导出错误；补 2 个目录回归用例和管理页浏览器断言 | 不改变 30 秒缓存窗口和服务端快照语义；不增加未知 ID 的负缓存；不改变时间非法时列表仍可查询、导出必须拒绝的既有口径；不处理与本改动无关的模型额度问题 | 删除或改名用户在 TTL 重查后正确回落或更新；带空白 ID 正常显示用户名；非法时间修正及重置后不再残留导出错误 | `npm run build`、`npm run typecheck` 通过；默认全量 **100 文件（98 通过 / 2 跳过）、1474 用例（1349 通过 / 125 跳过）**；目录用例 7/7；本机栈已通过 `start-all.sh start` 重载；管理页浏览器验收全部通过，含非法时间拒绝导出及两种错误清除路径；真实知识库审批单验证每页 1 次目录请求、申请人显示 `eap-admin`，随后驳回清理且未落文档 | 默认全量仍有 125 个真实 PG/Redis 用例按配置跳过；完整 `verify-console-approvals.mjs` 在首个模型写工具调用处受 MiniMax HTTP 429「Token Plan 用量上限」阻塞（3 项通过 / 3 项失败），未进入后续审批断言，改用不调用模型的真实知识库审批单覆盖本轮目录改动；CI 结果不在本地验收记录内 | done | 2026-12-12 |


## 十一、资料空间核心资料闭环（2026-12-12）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户要求从 `main` 拉分支，参考 [WorkBuddy 资料库](https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Library) 新建资料空间，并保持现有样式；首版范围经用户确认为“核心资料闭环” | 平台只有面向 RAG 检索的企业知识库，没有个人文件、部门团队资料与工作任务之间的保存复用闭环。若直接改知识库，会混淆知识检索权限与私人文件所有权，也无法保存二进制文件 | 新增 `library_items` 与 `0002_library_space` 增量迁移，目录/文件/链接共用一棵树；正文进入既有对象存储，SQLite/PostgreSQL 使用同一授权过滤和事务容量预检；迁移接管支持最长匹配前缀，老库继续升级、当前库只登记、未知结构仍拒绝。新增鉴权资料 API、上传/替换/下载与任务上下文；新增资料空间页，提供最近使用、个人/团队、目录树、名称搜索、分页、上传、新建 MD/CSV/HTML、链接、预览编辑、移动、删除、容量条；文本与链接只填入任务草稿且不自动发送。全部复用现有 `PageShell / PageHead / Panel / Table / Dialog / Select / Badge / UsageBar` 和语义令牌 | 不做成员自定义角色、评论协同、HTML 发布、Office 在线编辑、Agent 写回工具；不改变现有知识库及其审批链路；不新增主题、全局 CSS、第三方依赖或真实模型调用。HTML 只按文本编辑和附件下载，二进制 Office/音视频只保存下载，不伪装成可解析文本 | 普通员工可管理本人资料，同部门成员可共享团队资料；管理员不能读取他人个人空间且仍受密级限制。个人与团队容量独立计算；同级重名、目录成环和非空目录删除被拒绝。下载需要鉴权，HTML 强制下载，链接仅 HTTPS。表单补齐无障碍名称，详情页加入任务前关闭弹窗，390px 窄屏无页面级横向溢出 | 标准构建、类型检查通过；默认全量 **104 文件（102 通过 / 2 跳过）、1491 用例（1365 通过 / 126 跳过）**；资料空间专项 **16 通过 / 1 跳过**，迁移相关聚焦回归 **22 通过 / 9 跳过**。Compose 配置与 Helm 渲染通过。真实本机 PostgreSQL + MinIO + Keycloak 页面链路通过：目录、新建、预览编辑、实际上传与下载、删除、移动、HTTPS 链接、团队共享、个人隔离、加入任务不调用模型及自动清理；390px 窄屏通过；管理页和输入框既有脚本通过；触控与字号 **22/22** | 默认全量中 126 个真实 PG/Redis 用例按配置跳过；`library-store` 的独立 PG 契约用例因本机测试连接口令不匹配未能直接执行，改由本机真实 PG 页面 CRUD 覆盖主链路，未做独立 PG 小额度并发测试。未跑完整模型审批脚本（既有 MiniMax 429 外部额度阻塞且本功能不调用模型）；已推送；最新 [CI run #189](https://github.com/func-agent/enterprise_agent/actions/runs/49095109039) 通过 | done | 2026-12-12 |

## 十二、资料空间的权限、容量与回收站收口（代码评审落地，2026-12-12）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户要求把资料空间的代码评审问题全部修正 | ① **密级降级没门控**：`targetSensitivity` 只拦「往上调」，往下调一律放行 —— 实测 admin 把团队空间 `confidential` 文件改成 `public` 后，原本 404 的普通员工变成 200 且出现在其列表里，等于绕开可见性口径的后门。② **写操作只有可见性鉴权**：实测同部门员工对别人团队文件改名 200、删除 200。③ **列表无分页**：`GET /v1/library/items` 全量返回，前端在浏览器里切片，目录树与后代集合也靠全量算。④ **团队容量口径错**：侧栏拿「多空间聚合用量」比「单空间配额」。⑤ **配额只有每空间一份**，部门一多租户总量无上限。⑥ **审计记不出密级前后值**，也没有下载留痕，审计 kind 还借用 `admin`。⑦ **前端没用共享 Input**，输入框样式与全站漂移。⑧ **删除即物理删**，误删不可恢复 | ① 写入权限分两档：`canEdit`（改名/移动/替换正文，团队空间同空间成员可协作）与 `canManage`（改密级/删除/还原，仅所有者与平台管理员）；**密级变更额外要求 canManage**。② 审计新增 `kind: 'library'`，密级变更记录 `previousSensitivity`/`sensitivity`/`sensitivityChanged`，文件读取记 `library.file.read`；审计页补「资料空间」筛选与中文类型标签。③ 列表改服务端分页（`limit`/`offset`/`total`，过滤与分页下推到存储层，LIKE 通配符转义），目录树走独立 `GET /v1/library/folders`。④ 用量按空间返回，侧栏显示**当前空间**的容量。⑤ 新增 `LIBRARY_TENANT_QUOTA_BYTES` 租户级闸门（事务内校验，PG 按「先租户后空间」固定顺序取咨询锁防并发超卖）。⑥ 删除改**软删除**进回收站（`deleted_at` + 部分唯一索引，只约束未删除资料），新增还原与彻底删除；容量统计排除已删除项。⑦ 新增共享 `Textarea` 组件，资料空间页改用 `Input`/`Textarea`；可选密级按本人密级收敛。⑧ 前端目录树/路径/防环集合抽成纯函数模块并补测试 | 不做成员自定义角色、评论协同、版本控制、Agent 写回工具；不做「按 ID 精确查 Keycloak」；不回收「删除即物理删」的旧语义之外的对象存储版本策略（沿用既有 `ObjectStore`）；不做孤儿对象的定时 GC（软删除已让「清理失败」不再是常态，但没有后台清理任务）；不改 `ObjectStore` 接口加范围读（`task-context` 仍整份读进内存再截断，16MB 上限下可接受） | 团队空间同空间成员可互相改名与替换正文（协作保留），但**改密级与删除只限所有者与平台管理员**，越权返回 403；不可见资料仍统一 404。列表按页加载并显示总条数。侧栏容量显示当前空间用量。删除资料先入回收站，可还原，彻底删除才清理对象。密级下拉按本人密级收敛。审计页出现「资料空间」类型与密级前后值 | `npm run build` 通过；`npm run typecheck` 通过（含 `tests/`）；`npx vitest run`：**104 文件（102 通过 / 2 跳过）、1505 用例（1379 通过 / 126 跳过）**，较上一版（104 文件 / 1491 用例）新增 14 个用例（`tests/library-store.test.ts` 4→8、`tests/library-api.test.ts` 5→9、`tests/library-ui.test.ts` 5→11）；资料空间专项 **30 通过 / 1 跳过**（library-store 8 / library-api 9 / library-ui 11 / library-migration 3）。`helm template` 渲染出 4 个 `LIBRARY_` 变量 | 未跑真实浏览器验收脚本（`scripts/verify-console-library.mjs`）：需 Keycloak + 全栈，本机未起 —— 脚本已同步更新（删除改「移入回收站」、清理补 `/purge`、新增回收站还原断言）但**未实跑**；未跑真实 PostgreSQL 下的资料空间主链路（`tests/library-store.test.ts` 的 PG 用例需 `WORKFLOW_TEST_POSTGRES_URL`，本机未提供 → 1 跳过）；未跑真实 MinIO 的对象清理；已推送；最新 [CI run #189](https://github.com/func-agent/enterprise_agent/actions/runs/49095109039) 通过 | done | 2026-12-12 |


## 十三、资料空间复审问题收口（2026-12-12）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户要求修复资料空间复审发现的迁移、还原、分页、权限、审计与前端问题 | 旧 V2 缺 `deleted_at` 导致真实 PG 启动失败；还原绕过两层容量且父目录误用非空检查；最近更新先分页再排除文件夹；受限身份 `canManage` 视图失真；任务上下文读取无审计；彻底删除无确认且存储层可直接删有效资料；回收站无分页、非法 offset 可落入 SQL；共享视图类型重复；PG 父目录参数编号少算租户占位；PG 用例租户额度常量使超限断言失真；资料按钮低于 24px 触控下限 | 恢复 V2 原状并新增 `0003_library_trash`，旧库幂等补列，以 `idx_library_sibling_name_active` 新索引避开防重放误判；还原在事务内重验父目录、空间与租户配额，目录允许含子项还原；最近更新与回收站的过滤、搜索、分页全部下推；非法分页返回 400；受限视图与真实权限一致；任务上下文也记读取审计；彻底删除要求已在回收站且前端二次确认；统一 `LibraryItemView` / `LibrarySpaceUsage` 类型来源；修正 PG 参数编号及 PG 用例额度；资料名称与操作按钮补最小高度 | 不放宽迁移防重放检查，不改旧 V2 冻结脚本；不做级联删除、协同版本控制、Office 在线解析或 Agent 写回；不修改全局主题；不处理复审已明确不扩大范围的 traceId 与对象存储范围读 | 旧 V2 可启动并升级；还原不会超配额，也不会因子目录存在而误拒父目录；有效子项不能挂在已删除父目录下；最近更新不再被文件夹挤空；回收站与正常列表都可搜索分页；所有正文读取均留痕；彻底删除需确认；PG 与 SQLite 行为一致；触控达到项目下限 | 标准构建、类型检查通过；全量 **104 文件（102 通过 / 2 跳过）、1508 用例（1382 通过 / 126 跳过）**；资料空间专项 **33 通过 / 1 跳过**；迁移聚焦 **23 通过 / 9 跳过**。原失败旧 PostgreSQL 库启动成功，真实 PostgreSQL + MinIO + Keycloak 页面验收通过：目录、新建、预览编辑、上传下载、回收站确认取消、还原、移动、HTTPS 链接、团队共享、个人隔离、390px 窄屏与自动清理；管理页既有脚本通过；触控与字号 **22/22**；Compose 配置与 Helm 渲染通过 | 独立 PG 小额度契约仍因未提供 `WORKFLOW_TEST_POSTGRES_URL` 跳过 1 项，真实 PG 主链路已由本机页面覆盖；未跑真实模型审批（本功能不调用模型）；已推送；最新 [CI run #189](https://github.com/func-agent/enterprise_agent/actions/runs/49095109039) 通过 | done | 2026-12-12 |

## 十四、资料空间二次复审：「最近更新」分页与真实 PG 契约（2026-12-12）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 二次代码复审（对第十三节的修正） | ① **「最近更新」分页是坏的**：`packages/gateway/src/routes/library.ts` 在 `recent=1` 时把 `limit` 压到 20、`offset` **归零** —— 那是「排除文件夹之前取前 20 条」时代的残留；第十三节把文件夹排除下推成 SQL（`excludeFolders`，在 count 之前）之后，这段特殊处理就变成了 bug。实测 25 个文件 + 3 个文件夹：`recent=1&limit=10&offset=10` 返回的 10 条与 `offset=0` **完全相同**（第 2 页重复第 1 页），`limit=50` 只给 20 条（最后 5 条不可达）。② **两个 PG 专属用例在真实 PostgreSQL 上是红的**，而默认 `npm test` 会跳过它们 ⇒ CI 看不见：`tests/library-store.test.ts` 的租户额度断言**卡在边界上**（还原后租户已用 120，再加 30 恰好等于 `tenantBytes=150`，而判定是「超过才拒」⇒ 恰好等于上限是允许的）；`tests/storage-migration-backup.test.ts` 的 PG 侧 `schema_migrations` 行数断言还是 **1**，SQLite 对照（第 677 行）已改成 3 —— 迁移器行为本身正确（`alreadyApplied` 三条、`applied` 为空都通过），只是计数断言漏改 | ① 删掉 `recent` 的 limit/offset 特殊分支，`limit`/`offset` 直接透传，语义由 SQL 里的 `excludeFolders` 承担；② `PG_QUOTAS.tenantBytes` 取 140（落在真正的「超过」上，而不是卡边界）；PG 侧 `schema_migrations` 行数断言改成 3（每个迁移一行）；③ 补用例：最近更新第 2 页必须换内容、`limit=50` 时 25 条一次给全；④ `docs/guards.md` 补上「真实 PG 环境下 9 条全过」与「租户额度用例别卡边界」的说明 | 不改「最近更新」的排序语义（仍是按更新时间倒序）；不把 `recent` 的上限重新加回来 —— 页大小由前端 `Pagination` 决定，服务端不该私自截断；不改迁移器的判定语义（「超过才拒」保持不变，改的是断言不是实现）；不为了迁就用例去调实现的配额口径 | 「最近更新」翻页真的换内容；页大小选 50 时不再漏 5 条；真实 PostgreSQL 下资料空间契约用例由红转绿；其余行为不变 | `npm run build` 通过；`npm run typecheck` 通过；默认环境 `npx vitest run`：**104 文件（102 通过 / 2 跳过）、1508 用例（1382 通过 / 126 跳过）**；**带真实 PostgreSQL + Redis**（`WORKFLOW_TEST_POSTGRES_URL` / `WORKFLOW_TEST_REDIS_URL`）：**104 文件 104 通过、1508 用例 1508 通过，0 跳过**（此前同环境下 2 红：资料空间 PG 契约 + 备份恢复演练）；资料空间专项 `tests/library-store.test.ts` + `tests/library-api.test.ts` 在真实 PG 下 **19 通过 / 0 跳过** | 未跑真实浏览器验收脚本（`scripts/verify-console-library.mjs`）与触控脚本（需 Keycloak + 全栈，本机未起；本轮只动分页与断言，页面交互未改）；未跑真实 MinIO；已推送；最新 [CI run #189](https://github.com/func-agent/enterprise_agent/actions/runs/49095109039) 通过 | done | 2026-12-12 |

## 十五、资料空间页的样式对齐与表单控件收口（2026-12-12）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户要求把「页面样式风格不一致」的审核发现全部修掉 | ① **弹窗宽度没生效**：`DialogContent` 自带 `sm:max-w-lg`，而资料空间页写的是不带变体的 `max-w-2xl` / `max-w-4xl` —— 构建产物里变体类晚于基础类（偏移 89639 > 31237），≥640px 时被组件默认值覆盖，桌面端仍是 512px 窄弹窗。② **危险按钮悬停变灰**：`.btn-ghost` 带 `hover:text-accent-foreground`，资料空间跟随用户页的写法没加 `hover:text-destructive`，悬停时红色被顶掉（知识库页有加）。③ **弹窗内错误用了 `ErrorNotice`**（页面级形态，带标题的整块卡片），而 ModelsPage / UsersPage / ApprovalsPage 三处弹窗统一用紧凑的 `inline-error`。④ **表单标签与全站不一致**：全站是 `flex flex-col gap-1.5 text-xs font-medium` + `htmlFor` + 控件 `id`，资料空间 13 处用 `text-sm` + `mt-1` + 裸文本节点 + 只有 `aria-label` ⇒ 标签 14px、点标签不聚焦控件。⑤ **弹窗忙时仍可关**（用户页约定 `showCloseButton={busy === null}`）。⑥ **图标缺 `aria-hidden="true"`**。⑦ **删除按钮 `title` 是「移入回收站」而 `aria-label` 是「删除 X」**，悬停提示与读屏名说的不是一回事。⑧ **全站还有 7 个文件各带一份 `FIELD_CLASS`**（AuditPage / KnowledgePage / UserEditor / ProviderEditor / ProviderManager / ModelEditor / NodeConfigForm），与共享的 `SHARED_FIELD_CLASS` 在背景（`bg-background` vs `bg-transparent`）、字号（`text-sm` 常驻 vs `text-base md:text-sm`）、内边距（无 `py-1`）、非法态（无 `aria-invalid` 红环）上都不同 —— 资料空间页是第一个全用共享组件的页面，因此与这 7 处看起来不像一套。⑨ **UsersPage 的搜索框是手写 `focus-within` 容器**（因为 input 是 `outline-none`，焦点环得由容器给），与其它页的共享 `Input` 不同源 | ① 宽度改成 `sm:max-w-2xl` / `sm:max-w-4xl`（带变体，与知识库页同写法）；② 两处危险按钮补 `hover:text-destructive`；③ 弹窗内 6 处错误改成 `<div className="inline-error mb-0" role="alert">`，页面级错误保留 `ErrorNotice` 并按用户页包一层 `mb-4`；④ 13 处表单标签改成全站写法（`flex flex-col gap-1.5 text-xs font-medium` + `htmlFor` + 控件 `id`）；⑤ 5 个弹窗补 `showCloseButton={busy === null}`；⑥ 全部 lucide 图标补 `aria-hidden="true"`；⑦ 删除按钮的 `aria-label` 统一成「移入回收站 X」，浏览器脚本的选择器同步更新；⑧ 7 个文件的本地 `FIELD_CLASS` 全部删除，字段控件改用共享 `Input` / `Textarea` / `Select`（checkbox 保持原生 input —— 它不是字段控件）；⑨ UsersPage 的搜索框改用共享 `Input`，焦点环交给组件自己给 | 不统一「行内操作用纯图标还是图标+文字」：资料空间 7 列、每行 4–5 个操作，文字标签会撑爆表格，纯图标 + `title` + `aria-label` 是合理取舍，**记为约定**；不改资料空间的左侧栏两栏骨架（它是首个该形态的页面）；不为了统一外观去动 `FIELD_CLASS` 之外的控件语义（checkbox、file input）；不改共享组件本身的行为 —— 只换用它的页面 | 桌面端「新建资料」「详情预览」弹窗从 512px 变 2xl / 4xl；危险按钮悬停保持红色；弹窗内错误更紧凑；表单标签 12px 且可点击聚焦控件；提交中不能关弹窗；7 个页面的输入框变为透明底、移动端 16px 字号、非法态有红环 | `npm run build` 通过；`npm run typecheck` 通过（含 `tests/`）；`npx vitest run`：**104 文件（102 通过 / 2 跳过）、1508 用例（1382 通过 / 126 跳过）**；另在构建产物 CSS 里核了 `.max-w-2xl`（偏移 31237）与 `sm:max-w-lg`（偏移 89639）的先后，确认级联原因；全站 `FIELD_CLASS` 残留归零（7 处定义 → 0），共享组件使用文件 13 个 | **已补跑真实浏览器验收**（本地栈重启后）：资料空间**全部通过**（含弹窗宽度、忙时 Esc/遮罩、危险色、checkbox 尺寸等新断言）、触控与字号 **22/22**、管理页面**全部通过**、知识库 **26/26**、工作流 **147/149**（2 项仍是既有 `overflows=false` 滚动断言）、审批权限 **21/21**；已推送；最新 [CI run #189](https://github.com/func-agent/enterprise_agent/actions/runs/49095109039) 通过 | done | 2026-12-12 |


## 十五、共享表单与弹窗行为二次收口（2026-12-12）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户要求一起修正表单样式复审发现的问题 | `NodeConfigForm` 两处 checkbox 误用共享文本 `Input`，实测 249×36px；资料 `Select` 去掉 `aria-label` 后读屏名称混入选项且现有浏览器脚本超时；彻底删除弹窗漏掉忙时控制；仅隐藏关闭按钮不能约束 `onOpenChange`；Trace 与模板安装弹窗仍被基础 `sm:max-w-lg` 覆盖；三个文件存在行尾空白 | 两处 checkbox 恢复原生 `input + accent-primary size-4`；知识库页表单弹窗补 `showCloseButton={!submitting}` 与忙时拒绝 `onOpenChange`；资料空间预览块 `p-4 overflow-auto` → `p-3 overflow-y-auto`（与知识库页一致）；资料空间 7 个 `Select` 补回简洁 `aria-label`，保留 `htmlFor + id` 点击聚焦；资料空间 6 个弹窗统一 `showCloseButton={busy===null}` 并按 busy 状态拒绝 `onOpenChange`；Trace 改 `sm:max-w-3xl`、模板安装改 `sm:max-w-2xl`；只清理行尾空白，不重排其它代码。浏览器脚本增加弹窗宽度、忙时 Esc/遮罩、危险色与 checkbox 尺寸断言 | 不把 checkbox 和 file input 纳入文本字段样式；不改变 Dialog 基础组件、全局主题、接口与存储语义；不改写历史提交；不处理既有工作流滚动断言（当次 `overflows=false`） | 复选框恢复 16×16；现有资料浏览器脚本可正常按标签操作；忙时 Esc 与遮罩不能关闭弹窗，彻底删除也受控；其余弹窗桌面宽度生效；当前工作区 `git diff --check` 通过。**补做**：知识库页「新增知识文档」弹窗补忙时防护（全站最后一个漏网的）、资料空间预览块内边距与滚动方向对齐知识库页、搜索区两个按钮去掉空操作的 `min-h-6`（`.btn-sm` 本身即 24px），并给行内纯图标按钮写明为什么需要它 | 标准构建、类型检查通过；全量 **104 文件（102 通过 / 2 跳过）、1508 用例（1382 通过 / 126 跳过）**；资料空间浏览器验收全部通过，含弹窗宽度、Select 标签、忙时 Esc/遮罩、危险色及自动清理；工作流 **147/149**，新增 checkbox 尺寸断言通过，另外 2 项仍是既有 `overflows=false` 滚动断言；管理页既有脚本通过；触控与字号 **22/22** | 未重跑真实 PostgreSQL 全套契约测试（本功能未改存储逻辑，浏览器已覆盖真实 PG/MinIO 主链路）；已推送；最新 [CI run #189](https://github.com/func-agent/enterprise_agent/actions/runs/49095109039) 通过 | done | 2026-12-12 |


## 十六、知识库取消按钮禁用态补齐（2026-12-12）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户要求完成知识库取消按钮的小优化 | `DialogClose` 取消按钮虽已被 `onOpenChange` 的 `!submitting` 守卫阻止实际关闭，但提交中仍显示为可点击，视觉状态与真实行为不一致 | 给取消按钮补 `disabled={submitting}`，保留既有 `showCloseButton={!submitting}` 和 `onOpenChange` 守卫 | 不改变提交流程、审批接口、其它弹窗或全局样式 | 提交中取消按钮禁用，未提交时仍正常取消；用户不再看到可点击但无效的操作 | 标准构建、类型检查通过；全量 **104 文件（102 通过 / 2 跳过）、1508 用例（1382 通过 / 126 跳过）**；真实浏览器验证 `normalCancelEnabled=true`、`busyCancelDisabled=true`、`busyDialogRemains=true`；知识库验收 **26/26** | 已补跑：知识库 **26/26**、审批权限 **21/21**、工作流 **147/149**（2 项既有 `overflows=false` 滚动断言）、触控与字号 **22/22**；已推送；最新 [CI run #189](https://github.com/func-agent/enterprise_agent/actions/runs/49095109039) 通过 | done | 2026-12-12 |

## 十七、下拉控件的可访问名口径统一（2026-12-12）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 复审提出「`aria-label` 与 `<label htmlFor>` 两种写法并存，全站 Select 口径不一」 | `<select>` 的**选项文本在 DOM 里属于 label 的子树** —— label 的文本内容会把所有选项一起带上。所以 `<label htmlFor>` 嵌着 `<select>` 时，读屏名称与 Playwright 的 `getByLabel` 都会对不上（资料空间页的脚本因此超时）。只靠 `htmlFor`+`id` 不够，**名字必须由 `aria-label` 给**；此前全站 43 个 Select 里 18 个没有 aria-label。另外工作流编辑器还有 **10 处**旧字段类（9 处内联 `className="border-input bg-background …"` + 1 处提取成常量的 `selectClass`，后者实际用于三个连接节点下拉框）与 3 个原生 `<textarea>`，绕开了共享组件 | 全站 18 个缺 aria-label 的 Select 逐个补上（可见标签的用同文案，动态的用字段名/插槽名：可见范围、归属部门、角色、数据密级、密级、安装到、来源工作流、作用域、条件模式、比较运算符、字段类型、模型、工具、引用项、字段名、插槽标签）；`Select` 组件上写清这条规则；工作流编辑器的 9 处内联类与 `selectClass` 共 10 处改成只保留尺寸差异（`h-8 px-2` / `h-8 w-full px-2` 等），3 个原生 textarea 换成共享 `Textarea` | 不去掉可见的 `<label>` —— 它负责视觉呈现与点击聚焦，名字交给 aria-label；不把内联尺寸差异（`h-8`、`w-56`、`min-h-16`、`font-mono`）一并抹平，那是有意的紧凑排版；不给 `<Input>` 强推 aria-label —— input 没有选项子树，label 关联本就干净 | 18 个 Select 的可访问名与 `getByLabel` 定位恢复一致；工作流编辑器的字段改用共享外观（透明底、移动端 16px、非法态红环），紧凑尺寸保留；节点配置面板的字号从桌面 12px 提到 14px（共享类的 `md:text-sm`），与全站其余字段一致 | `npm run build` 通过；`npm run typecheck` 通过（含 `tests/`）；`npx vitest run`：**104 文件（102 通过 / 2 跳过）、1508 用例（1382 通过 / 126 跳过）**；脚本化核查全站 `<Select>` 缺 aria-label 的数量 **18 → 0**；**补一次复审**：上一轮只按字面量替换、漏了提取成常量的 `selectClass`，且删 className 时留下两行只含空格的行（`git diff --check` 报 trailing whitespace）—— 已改为按**类名**全站 grep（而不是按字面量）复核，并把 `git diff --check` 纳入批量替换后的固定检查 | **已补跑上述四个脚本**：资料空间全部通过、知识库 **26/26**、工作流 **147/149**（2 项既有 `overflows=false` 滚动断言）、审批权限 **21/21**；已推送；最新 [CI run #189](https://github.com/func-agent/enterprise_agent/actions/runs/49095109039) 通过 | done | 2026-12-12 |

## 十八、审批验收断言的竞态修正（2026-12-13）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 补跑真实浏览器验收时，「审批申请人显示用户名」每次都判红 | 用户名是**异步**解析出来的 —— 卡片先渲染原始 ID，目录接口回来后才换成用户名。原断言同步读 DOM 文本，读到的还是没替换的 UUID。**对照实验**：临时副本加「等名字到位」的等待后 21/21 全过 ⇒ 是断言竞态，不是产品缺陷 | 断言先 `waitForFunction` 等申请人字段里不再出现 UUID（最长 10 秒）再读文本 —— 断言等最终状态而不是快照 | 不改产品的名字解析时机（先渲染 ID 再替换是有意为之：目录接口慢时不能把卡片卡住）；不去掉「不能出现 UUID」这一条断言 —— 它正是这条用例要守的东西 | 只改验收脚本，产品行为不变 | `node scripts/verify-console-approvals.mjs` —— **通过 21 项，失败 0 项**（改前 20 通过 / 1 失败） | 已推送；最新 [CI run #189](https://github.com/func-agent/enterprise_agent/actions/runs/49095109039) 通过 | done | 2026-12-13 |


## 十九、审批等待失败不得误判通过（2026-12-13）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户要求按复审意见完成审批验收脚本与交付记录收尾 | `waitForFunction(...).catch(() => undefined)` 吞掉等待错误，最终断言又只检查申请人文本。反向实验把等待条件固定为 `false` 后，等待虽超时，但随后的 DOM 已显示 `申请人 eap-demo`，初版收尾仍报 **21/21**，证明会把等待失败误判为通过 | 保存 `applicantWaitError`，将 `!applicantWaitError` 纳入断言；失败详情同时给出 Playwright 超时原因与实际申请人文本；读文本本身也兜住（`innerText()` 在字段不存在时会抛，抛出去会被外层 catch 吞掉、后续检查全被跳过），保证后续检查与清理继续执行。历史交付记录中已过期的「待提交」「尚未推送」改为实际完成状态，并关联已通过的 CI run #189 | 不改产品用户名解析、等待条件与 10 秒时限；不改变失败时继续跑后续检查的脚本行为；不把既有工作流 `overflows=false` 两项混入本次收尾 | 仅验收脚本与文档变化：等待失败必定判红且原因可读，不会再因最终文本正确而假绿；字段缺失时也只判红不中断后续检查；历史交付状态与远端一致 | **反向验证**：故意令等待条件不成立，得到预期的 **20 通过 / 1 失败**，失败详情含 `Timeout 10000ms exceeded` 与 `实际文本：申请人 eap-demo`，其余检查及临时数据清理仍完成；恢复后正常审批验收 **21/21**。`npm run build`、`npm run typecheck` 通过；全量 **104 文件（102 通过 / 2 跳过）、1508 用例（1382 通过 / 126 跳过）**；本地栈已重启。历史提交对应 [CI run #189](https://github.com/func-agent/enterprise_agent/actions/runs/49095109039) 已通过 | 本轮新改动尚未提交推送，因此没有对应的新 CI；未重跑资料空间、知识库、工作流、管理页与触控浏览器套件（本轮仅改审批脚本和文档）；默认全量中的 126 个真实 PG/Redis 用例按配置跳过 | open —— 已部署，待用户验收后提交 | 2026-12-13 |

## 十五、演示数据播种脚本（`scripts/seed-demo-data.ts`，2026-12-14）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户要求「生成各种用户、工作任务、文档、知识库、工作流模板、工作流各种操作过程」 | 控制台各页面默认是空的，演示/验收时没有「有内容」的样子；此前只有验收脚本造的**临时**数据，且跑完就清 | 新增 `scripts/seed-demo-data.ts`：**按真实流程**写入 —— 建用户 → 写知识库（生成审批单 → 平台管理员审批 → 落库）→ 资料空间文件/链接 → 工作流（草稿 / 评审中 / 评审驳回 / 已发布（作者直发）/ 运行挂起 / 运行完成（审批通过后恢复）/ 模板安装后的草稿）→ 工作流模板（创建 → 发布 → 安装）→ 工作任务（会话 + 多轮消息）。**只有会话是直接落库**（没有创建接口），其余全走接口，这样审计流水、审批单、版本记录彼此对得上 | 不做「一键清空演示数据」—— 清库要按租户/前缀判定，误删风险高于收益，暂不做；不造假审计事件（审计只能由接口产生）；不改 `WORKFLOW_CONCURRENCY_PER_USER` 等限额（并发冲突用「取消陈旧运行」解决，不动配置） | 控制台各页面出现演示内容：用户 9 个、知识库 7 篇新文档、资料空间 5 项、7 个不同状态的工作流、1 个模板、5 个工作任务（侧栏「最近工作任务」可见） | `npx tsx scripts/seed-demo-data.ts` 连跑三遍：第 1 遍新建，第 2/3 遍 **新建 0 项**（幂等）；`npm run typecheck` 通过（脚本纳入 `scripts/tsconfig.json` 门禁，为此该 tsconfig 补了 `allowJs` —— scripts 目录混着 `.mjs` 与 `.ts`）；浏览器实地核对：侧栏 5 个播种会话 ✓、资料空间 7 行 ✓、知识库 17 行 ✓、工作流列表含「演示」✓ | 未跑 CI（改动尚未提交推送）；未做「播种后自动截图」的比对（页面有既有验收脚本覆盖）；播种产生的审批单与审计事件未做清理（那是真实数据，留给评审看） | done | 2026-12-14 |

## 二十、复杂工作流演示数据（`scripts/seed-demo-data.ts`，2026-12-14）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户要求「能增加一些复杂点的工作流吗」（承接第十五节的演示数据播种） | ① 演示工作流只有 `input → approval → output` 一种线性骨架（3 个节点），跑不出知识检索、条件分支、写工具、多级审批、Agent 自主处理这些真实形态；② 播种的「跑完」逻辑只等**一张**审批单（`waitForApproval` 找到即批即收工），多级审批会永远停在 `waiting_approval`；③ 幂等判据只比**节点数**（`nodeCount < 3`），定义改了节点数不变就发现不了；④ 「运行挂起」的运行等到审批超时（默认 5 分钟）就变成 `failed`，演示当场失效；⑤ Agent 节点 3 次迭代用尽仍不给结论（`agent_max_iterations_exceeded`），运行失败 | 新增 5 个复杂流程定义（知识检索+条件分支 / 写工具+主管审核 / 检索+模型作答 / 多级审批 / Agent 自主处理），并把播种的执行骨架改掉：**多轮审批驱动**（`driveRun` 循环：批一张 → 以发起人身份恢复 → 等下一次挂起 → 再批，直到终态）；**定义按内容比对**（键序无关的规范化 JSON，与服务端 checksum 同口径，不是只看节点数）；**定义没变只补运行**（运行掉线不必删工作流重建 —— 重建会换 ID，已打开的页面会指向不存在的流程）；简单流程的 `limits` 拉到平台上限（审批等待 15 分钟）；Agent 指令改成「最多查一次、拿到结果必须给结论」并把迭代上限提到 5；复杂定义的输入字段补齐顶层 `inputSchema`（输入节点字段必须在 schema 里声明） | 不调高平台限额（15 分钟是平台硬上限，再长不允许）；不后台定时刷新演示数据（挂起的运行超时后重跑一次播种即恢复）；不伪造审批单与审计事件；不为了「让断言变绿」改验收脚本判据（是演示数据条数不足才让「运行记录可滚动」判红，见「未执行」列）；不做「一键清空演示数据」 | 控制台工作流页从 7 个变成 **11 个**（含 5 个复杂流程），运行历史里能看到：条件分支命中/跳过、法务会签审批、写工具调用、模型作答、多级审批、Agent 结论；运行记录共 **10 条** | `npm run build` 通过（6 个后端包 tsc -b + webui vite build）；`npm run typecheck` 通过（含 `tests/` 与 `scripts/`）；默认全量 **104 文件（102 通过 / 2 跳过）、1508 用例（1382 通过 / 126 跳过）**；真实 PG+Redis 全量 **104/104 文件、1508/1508 用例、0 跳过**；播种幂等：连跑 4 遍，第 2/3/4 遍均 **新建 0 项**，中途因挂起运行超时只补跑 1 条即恢复（新建 1 项）；浏览器验收 `scripts/verify-console-workflows.mjs` **153/153 通过**（此前 150/151，失败项是「运行记录内容可滚动」——运行记录恰好 8 条等于容器高度 476px，判红；补到 10 条后 `scrollHeight 544 > clientHeight 476` 判据成立）；逐条核对 10 次运行的步骤链：分支 3 次（`legal:succeeded` 1 次 / `legal:skipped` 2 次）、写工具 + 主管审批 2 张单、模型作答 2 次、多级审批 2 张单、Agent 1 次 | 未重跑资料空间/知识库/审批/管理页/触控等其它浏览器套件（本轮只动播种脚本与文档）；未做「播种后自动截图」比对（已用真浏览器截图人工核对工作流页与最近运行页）；**遗留风险**：`scripts/verify-console-workflows.mjs` 的「运行记录内容可滚动」断言依赖库里运行条数（≥9 条才成立），没有演示数据的干净环境里该断言仍会判红 —— 本轮只保证演示环境成立，没有改判据；**已提交推送**：`feat(scripts)` 239f603、`docs` e460aae，对应 [CI run #49205038166](https://github.com/func-agent/enterprise_agent/actions/runs/49205038166) 通过 | done | 2026-12-14 |

## 二十一、界面示例文案不再指向只有部分身份能看到的知识文档（2026-12-14）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户问「查找企业知识，为什么会总结员工年假管理制度的重点」，并在三个改法里选 **1：卡片 prompt 改成通用问法**；随后追加「知识库页搜索框占位文案也一并收口」，再指出「起草工作 也是 写周报」（第三张卡同病） | 「查找企业知识」是聊天首页的示例提问卡片，发的是**写死**的提示词 `请检索企业知识库，总结员工年假管理制度的重点。`（`apps/webui/src/components/assistant-ui/thread.tsx`）。同一类毛病还有第三处：**「起草工作内容」卡**面承诺「生成总结、说明或分析初稿」，提示词却只干一件事 —— 「请起草一份本周工作总结模板……」，交付物被写死成单一场景，点一次只能拿到周报。同一类毛病在知识库页还有两处：**「检索验证」面板的问题输入框**占位是「例如：年假怎么计算」（这才是真正的搜索框，照着输入对多数身份必然 0 条）、**新建文档对话框的标题输入框**占位是「例如：员工年假管理制度」（拿一篇真实存在但多数人看不到的文档当标题模板）。而知识检索的可见范围按**部门 + 密级**过滤（`platform-core` 的 `knowledgeDocScope`：可见 = 文档 deptId ∈ 我的部门 ∪ {all}，且密级 ≤ 本人 clearance）。《员工年假管理制度》挂在 `dept-general` ⇒ 同一句提问在不同身份下命中的是**不同的文档集**：实测 `eap-ops`（dept-general/internal）命中并总结成功；`eap-demo`（dept-finance/internal）检索 3 次都没找到，助手只能**空转改口**（示例引导变成死路）；`eap-admin`（dept-platform/confidential）被 `deny-confidential-egress` 策略直接拒绝，根本问不出来 | 卡片提示词改为与具体文档解耦：**先让助手列出当前权限下可见的文档**，再从中挑选与企业制度、业务规定最相关的几篇检索并总结、逐篇标注来源标题；查不到就如实说明并列出检索过的关键词，不许凭印象作答。新增 `tests/knowledge-task-starter.test.ts` 守卫：示例提问不得出现任何**已播种文档的标题**（网关 `DEMO_DOCS` + 播种脚本 `KNOWLEDGE_DOCS`，从源码里解析，不是手抄名单），且必须要求先列可见文档并与调用者权限绑定；守卫同时覆盖知识库页的**全部** `placeholder` 文案 —— 任何一处指向已播种文档标题或「年假」这类主题词都判红。第三张卡改为体裁不限、让助手**按内容选体裁并说明理由**（提纲 + 可直接改的初稿必须给），守卫随之_generalize：新增两条判据 —— **卡面承诺的体裁必须在提示词里都覆盖**、**提示词不得把交付物写死成单一场景**（周报/本周/上周/月度/日报）。知识库页两处占位一并收口：检索问题占位改为「例如：差旅费住宿标准是多少？」（该主题在网关默认演示文档与播种的制度文档里都存在，且制度文档归属 `all`，任何身份都检得到）；新建文档的标题占位改为「例如：办公用品领用管理办法」（只演示**标题写法**，不再拿真实文档当模板） | 不动知识检索的可见性口径（部门/密级过滤是产品语义，不是 bug）；不改《员工年假管理制度》的归属部门（要不要全员可见是数据口径决策，需用户拍板）；不碰 `deny-confidential-egress`（8.1 的出网策略，与本问题无关）；不改知识检索的可见性口径本身（部门/密级过滤是产品语义，不是 bug）；不把《员工年假管理制度》的归属部门改成全员可见（那是数据口径决策，需用户拍板） | 点「查找企业知识」后，助手先列当前权限下的文档清单，再检索并总结**命中得到的那几篇**：实测 `eap-demo` 从「查不到年假制度」变成列出 12 篇可见文档、检索 4 次、总结出 12 篇报销类制度要点且**每条都带通过核验的来源引用**；`eap-ops` 列出 17 篇、总结 12 篇，并额外指出新旧版《差旅费报销管理办法》的**口径冲突**；`eap-admin` 仍被出网策略拒绝（与本改动无关）。「起草工作内容」卡：实测点一次，助手不再吐周报模板，而是先查 ChatBI 与业务工具取真实数据（224 笔订单、销售额 27,825,326.54 元、180 张发票、123 笔回款、40 笔退款、客户集中度、四部门预算执行率）并检索 12 篇制度文档（引用全部核验通过），然后**自选体裁为「管理分析报告」并说明理由**，给出「已核实的数据与来源 → 问题 → 建议」的初稿，还标注了口径提示（下单口径不含税 vs 开票口径含税、未开票/未回款不等于逾期）—— 与卡面承诺一致。知识库页：检索问题占位改为任何身份都检得到的问法 —— 实测 eap-demo 照占位原样检索，**命中 5 条**（旧占位「年假怎么计算」在这个身份下必然 0 条）；新建文档标题占位不再影射真实文档 | `npm run build` 通过（webui vite build）；`npm run typecheck` 通过（含 `tests/`）；交付记录本身被 `tests/markdown-tables.test.ts` 判红过一次 —— 在表格单元格里写进了一个换行，把行截断成 2 格（GFM 会整列丢弃），已修复合并复跑通过（**这条门禁是有效的**）；新增判据测试 **1 文件 / 9 用例**全通过（3 条守「查找企业知识」+ 3 条守「卡面承诺的体裁」+ 3 条守知识库页占位文案）；**反向验证**：把提示词改回旧版 → 判据变红（报「写死了文档标题《员工年假管理制度》」「出现了具体制度主题词「年假」」等 3 条），改回新提示词 → 恢复全绿；**第三张卡的反向验证也做过**：把提示词改回「写周报」→ 两条判据同时变红（报「卡面承诺了「说明」，提示词没覆盖」「卡面承诺了「分析」，提示词没覆盖」与「把交付物写死成单一场景「本周」」），改回新版 → 恢复全绿；**知识库页的反向验证同样做过**：把两处占位改回旧文案 → 守卫变红（报「示例文案出现了只有部分身份能看到的主题词「年假」」），改回新版 → 恢复全绿；真浏览器（eap-demo 登录 → 新建工作任务 → 点卡片）核对：发出的提示词已是新版、助手先列文档再检索、无页面报错；默认全量 **105 文件（103 通过 / 2 跳过）、1517 用例（1391 通过 / 126 跳过）**（比上一轮 +1 文件 / +6 用例，即本次新增的判据测试）；真实 PG+Redis 全量 **105/105 文件、1517/1517 用例、0 跳过** | 未重跑资料空间/审批/管理页/触控等浏览器套件（本轮只动聊天卡片与知识库页的示例文案 + 新增判据测试）；知识库页实测了 eap-demo（普通员工，检索占位：命中 5 条、无页面报错）；新建对话框的标题占位因 eap-admin 浏览器登录等待超时未截到，改以**构建产物**核对（`dist/webui/assets/KnowledgePage-*.js` 已含两条新占位）；第三张卡只在 eap-demo 身份实测过一次（另两个身份：eap-ops 能看到更多文档、eap-admin 被出网策略拒绝）；调试期间用 AG-UI 探针产生的 9 条临时会话（`probe-*`）已删净；未做「换 5 个身份各点一次卡片」的批量回归（已手工覆盖 dept-finance / dept-general / dept-platform 三种可见范围）；默认全量中的 126 个真实 PG/Redis 用例按配置跳过 | done —— **已提交推送**：`fix(webui)` 93b1f5f、`test` 2c45e4c | 2026-12-14 |

## 二十二、模板市场扩到 6 个复杂模板（`scripts/seed-demo-data.ts`，2026-12-14）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户要求「模板市场多生产几条，业务逻辑复杂的」 | ① 模板只有 1 条（`演示模板·合同评审`），且源工作流是 `input → approval → output` 的纯流程 —— **抽不出任何资源槽位**（模板的槽位来自 LLM/Agent 的 `model`、知识节点的 `knowledgeScope`、工具节点的 `serverId`+`tool`、Agent 的 `allowedTools`），演示不出「模板只带结构、资源由安装者绑定」这件事；② 模板播种是**写死一条**（`seedTemplates` 里 if/else 单条），加模板必须改代码；③ 安装副本时 `bindings` 恒为 `[]`，一旦模板带槽位就会装不上；④ 源工作流改名会让模板**静默跳过**（只记一条「缺少可作为模板来源的已发布工作流」），没人当成 bug | ① 模板计划改成 `TEMPLATE_PLANS` 表（源工作流 / 模板名 / 描述 / 装出来的副本名），播种循环化；② 新增 5 条**从已发布复杂工作流派生**的模板：条件分支+法务会签、写工具+主管审核、检索+模型作答、多级审批、Agent 自主处理；③ 安装副本时**按槽位反查绑定值** —— 从源工作流的定义里取出该槽位对应的真实资源（`model` / `knowledgeScope` / `serverId/tool`；Agent 节点的多个 `allowedTools` 条目按出现顺序各取一个），装进副本；④ 新增 `tests/demo-seed-templates.test.ts` 守卫 | 不写死一份「槽位 → 资源」名单（绑定值一律从源工作流定义反查：源工作流本来就在用的资源必然是作者有权用的，安装时的越权校验才拦得住）；不建「模板来源自己也是模板」的多层嵌套（V1 不支持）；不改服务端抽槽位/绑定的语义（`agent-core` 的 `extractTemplateDefinition` / `bindTemplateDefinition` 一行没动）；不把知识范围抽成槽位（知识节点没设 `knowledgeScope`，抽不出槽位——不是绕过，是源定义里就没这个字段） | 模板市场从 **1 个变成 6 个**，全部「已发布 v1」，每个都带「已安装 1 份」；装出来的副本是真草稿：实测 `演示·Agent 自主处理（模板安装）` 的 `worker.model="smart-model"`、`worker.allowed=["business/business.query_todo"]`，`演示·费用报销（模板安装·写工具）` 的 `submit.tool="business"/"business.write.submit_expense"` —— 资源已从槽位还原成真实值，不是 `$slot` 占位符 | 播种实跑：新建 **10 项**（5 模板 + 5 副本），跳过 2 项；**幂等复跑：新建 0 项、跳过 12 项**；模板清单实测 6 条全部 `published`，槽位数为 `model/tool`、`tool`、`model`、0、0 —— 与源工作流用到的资源一致；安装副本实测 6 条全部 `draft`；真浏览器（eap-admin → 工作流 → 模板市场）核对：6 个模板全部渲染、显示槽位说明与「已安装 1 份」、无页面报错；新增判据测试 **1 文件 / 3 用例**全通过；**反向验证**：把一个模板的源工作流名改错 → 判据变红（报「不在 WORKFLOWS 计划里 —— 播种时会静默跳过」），改回 → 恢复全绿；`npm run build`、`npm run typecheck` 通过；默认全量 **106 文件（104 通过 / 2 跳过）、1520 用例（1394 通过 / 126 跳过）**；真实 PG+Redis 全量 **106/106 文件、1520/1520 用例、0 跳过** | 未重跑资料空间/知识库/审批/管理页等浏览器套件；未逐个点开 6 个模板的「安装」按钮走 UI 安装向导（安装走的是接口，UI 路径另有 `verify-console-workflows.mjs` 覆盖）；未验证「把模板发布成平台级模板」的路径（平台级模板需要平台管理员身份，演示数据只在租户级） | done —— **已提交推送**：`feat(scripts)` 6c32de1、`test` 5488cfe | 2026-12-14 |
