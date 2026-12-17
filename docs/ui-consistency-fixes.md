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


## 二十一、Temporal 持久执行与业务编排（2026-12-14）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户要求从 `main` 新建工作流分支，按两级优先级补齐工作流；执行底座明确全部换 Temporal，续跑采用 Token Exchange | V1 只有 Agent Core 单进程 Worker，审批需原用户手动恢复、无定时/Webhook、无失败边与检查点恢复、无并行/循环/子流程，版本与运营也不完整。直接扩自研 Worker 会继续放大分布式协调与长期身份问题 | 从 `origin/main` 新建 `feat/workflow-v2`。新增独立 `workflow-worker` 与 Temporal Server；节点复用现有引用/Schema/副作用/审批端口，调度、重试、Timer、Signal、Child Workflow 与崩溃重放交给 Temporal。续跑使用服务账号短期 Token + `requested_subject` 换取原用户短期 Token，不保存旧 Token。新增触发器与迁移、错误边、检查点恢复、转换/白名单 HTTP、循环/子流程/并行、会签与意见、版本历史/复制/导入导出、Mock、运行筛选与概览；部署、Keycloak、README 同步 | 不保留旧 Worker 作为生产执行路径；不引入任意 JavaScript、任意 HTTP、第三方模板市场或长期用户 Token；不把投票写进审批参数（避免破坏写工具规范化比对）；不宣称生产 Temporal 集群与 K8s 高可用已验收 | 审批自动续跑，跨天默认 24 小时、上限 30 天；Worker 可多副本；定时/Webhook 独立运行且去重；成功节点不重复执行；复杂流程、版本与审批均可通过现有控制台使用 | `npm run build`、`npm run typecheck` 通过；默认全量 **106 文件（104 通过 / 2 跳过）、1516 用例（1390 通过 / 126 跳过）**；真实 PostgreSQL + Redis 全量 **106 文件 / 1516 用例全部通过，0 跳过**。Temporal 真实 API 验收 **21/21**（审批会签、错误边、Webhook、Schedule、版本、Mock、循环、子流程、并行、指标）；工作流浏览器 **153/153**；审批浏览器 **21/21**；Temporal 专项 **4 用例**、V2 功能与审批权限 **14 用例**；Compose 配置通过，Helm 渲染 **4030 行** | 本轮尚未提交推送，未跑新 CI；未做真实 Kubernetes/Temporal 集群、多副本故障切换与生产高可用验收；本机 Temporal 使用官方 CLI 开发服务器，Docker Hub 镜像拉取受限；未重跑资料空间/知识库/管理页/触控浏览器套件（本轮聚焦工作流与审批）；商业模型外部调用不在本轮新增节点之外扩大 | open —— 已部署，待用户验收后提交 | 2026-12-14 |

## 二十二、工作流 V2 评审修复：26 条问题的逐条收口（2026-12-14）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户要求「你都改一下」——针对本轮 V2 评审（6 高危 + 14 中危 + 若干低危）逐条修复 | 评审逐条复现确认，根因分五类：① **执行底座**：循环体 `$ref` 被父级模板解析剥空、`onError` 形同虚设、检查点恢复会重放「结果不明」的写、审批等待每 2 秒轮询打爆事件历史；② **部署接线**：Temporal 容器 `DB: postgres`（镜像只认 `postgres12`）、Helm 内置 realm 把真密钥渲染进 ConfigMap、compose 缺服务账号密钥变量、存量 realm 拿不到 impersonation；③ **审批语义**：会签只配角色时退化成或签、记票与状态迁移不原子；④ **触发器与凭据**：Webhook「摘要存储」名存实亡（存的就是密钥）、幂等回执先落库导致事件被吞、无人值守身份用快照导致撤权不生效、停用工作流不恢复触发器；⑤ **出网与可见性**：agent-core/worker 未配代理直连、版本面板默认选最早版本、前端缺 votes 字段、指标页 50 次审计查询 | **执行底座**：循环解析剔除 `body` 后再解析、body 原样透传；`onError` 支持 fail/continue/**branch** 三态且与 error 出边强一致（校验期挡住「写了分支却不生效」）；检查点恢复遇 `sideEffectUnknown` 直接拒绝；审批等待改 `condition(fn, 超时)`（无孤儿 timer）+ 30 秒轮询 + 查询失败不杀运行；额度预留只算本批次（不再双算）、并行 context 改**合并**、Mock 禁令**递归**进 loop body。**部署**：三处 `postgres12`；Helm 内置 realm 改 Secret；compose `.env.example` 补服务账号密钥；`ensure-workflow-delegation` 接入 start-heavy 引导；`TEMPORAL_API_KEY` 两端同源；测试去掉硬编码 `/opt/agent`。**审批**：会签必须具名指派且角色不参与计数；新增 `recordApprovalVoteAndTransition` 单事务（SQLite 事务 / PG 事务）。**触发器**：Webhook 改 **Ed25519 非对称签名**（服务端只存公钥，库泄露伪造不了；存量 HMAC 触发器按前缀自动走旧口径兼容）、启动失败**撤回幂等回执**、无人值守身份改用**换回令牌**的 claims（撤权即时生效）、停用工作流时给触发器打标记、启用时**只恢复这些**。**出网**：agent-core/worker 注入 `EGRESS_PROXY_URL` + 启动闸（生产缺代理拒绝启动）+ `egressFetch` 强制不跟随重定向。**低危**：版本面板默认选最新并支持「加载更早的版本」、前端 `Approval.votes`、指标页一次审计查询、0004 迁移加列幂等 | 不把 Temporal 事件历史问题靠「调小超时」掩盖（改成不产生孤儿 timer）；不改审批可见性口径；不把存量 Webhook 触发器强制失效（按前缀兼容，轮换后才升级为非对称）；不擅自把《员工年假管理制度》改成全员可见；**会签按「具名审批人」实现**（角色只用于或签）——「会签 + 角色」无法在定义期知道要几个人，且角色参与可达集合却不参与计数 ⇒ 同角色的人能顶替具名审批人；要支持「每角色一票」得给票带上槽位归属（表结构 + 计数口径），本轮未做，验收脚本已按具名口径更新；不引入新的迁移版本号（0004 加列走运行时的 `addColumnIfMissing` 既有模式）；不改用户的 V2 功能设计，只修其**实现与文档口径不一致**处 | 循环每轮能拿到 `input.item`；`onError='branch'` 可用且 error 出边不再「写了不生效」；恢复路径不再二次执行外部写；24 小时审批等待不再打爆事件历史；会签不再被顶替；审批不会出现「接口失败但票已生效」；Webhook 库泄露不可伪造、启动失败不再吞事件；Keycloak 撤权在续跑时生效；工作流重新启用后触发器恢复；生产缺出网代理直接拒绝启动；版本面板默认看最新且能翻到 100 条以外 | `npm run build`、`npm run typecheck` 通过；默认全量 **106 文件（104 通过 / 2 跳过）、1524 用例（1398 通过 / 126 跳过）**（含本轮新增的 8 个回归用例）；真实 PG+Redis 全量 **106/106 文件、1524/1524 用例、0 跳过**；新增回归守卫 `tests/workflow-v2-review-fixes.test.ts` **8 用例**全通过（循环体 $ref、onError 三态 ×3、Webhook 非对称 ×3）；**Temporal 真实执行链验收 `scripts/verify-temporal-workflow.mjs` 21/21 通过**（审批自动续跑、error 出边、Ed25519 Webhook 与去重、Schedule、版本、Mock、循环逐项 Child Workflow、固定版本子流程、并行合流、运行概览）——其中「循环逐项 Child Workflow 全部成功」实测输出为 `items:[{result:1},{result:2},{result:3}]`（修前恒为空）；`tests/workflow-v2-features.test.ts` 的 fixture 按新契约补 `onError='branch'`（原来「声明 error 出边却不生效」的写法被校验挡住） | 未跑新的浏览器验收套件（本轮改动集中在服务端执行与部署，浏览器侧只动了版本面板与类型）；未起真实 Temporal 集群验证 24 小时审批等待（用 `condition(fn, 超时)` 的事件增量推算）；**未提交**：工作区里用户的 V2 改动与本轮修复**交织在同一批文件**（按 AGENTS.md「不提交别人的改动」，本轮不擅自 `git add` 提交，等用户决定整批提交还是 `git add -p` 拆分） | open —— 已改，待用户决定提交方式 | 2026-12-14 |



## 二十四、对账收口的两处收尾耦合（2026-12-15）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户要求「先修复剩余问题」——把上一轮评审指出的 A/B/D 三条修掉 | ① **收尾耦合**：`settleReconciledRun` 先释放租约再写终态，释放一抛就**永远写不进终态**；而「释放被拒（并发端口说我们不是持有者）」不是临时故障 —— 再重试一万次也是同样结果，那条运行就**永远**停在非终态（正是对账要消灭的僵尸）；② **无令牌的老运行**（本次落库之前创建的）`concurrencyToken` 为空，去释放必然被拒（Redis 按令牌校验），被当成故障 → 同样收不口；③ 每轮对账对每条陈旧运行单独问一次 Temporal，条数多时一轮就能把服务端和库压满 | ① `releaseRunLease` 恢复「没有令牌就直接返回」的兜底 —— 没有令牌就**根本不碰释放**（硬试空令牌只会被拒）；② `settleReconciledRun` 把「释放被拒」与「临时失败」分开：被拒 → 记 WARN 并**照样写终态**（投影是主要目的，额度由下次启动的租约重建或 TTL 纠正），临时失败 → 保留非终态、下轮重试；③ 对账每轮核对条数封顶（默认 200），超出的下一轮继续 | 不改「先释放再写终态」的顺序（先写终态再释放的话，释放失败就永远扫不到那条运行，只能等 30 天 TTL）；不把「释放被拒」当成成功释放（额度仍由重建/TTL 纠正，不假装释放了）；不为了省事把老运行的令牌**伪造**出来 | 上线前创建的老运行（有并发额度占用、投影停在非终态）现在也能被对账收口，不会每轮重复失败；释放被拒时运行**照样收口**成 interrupted，不再无限重试；对账每轮压力封顶 | 新增回归用例 **2 条**（没有令牌的老运行能被收口且**不调用**释放；释放被拒时仍收口投影）—— `tests/workflow-temporal.test.ts` 12/12 通过；`npm run build`、`npm run typecheck` 通过；默认全量 **107 文件（105 通过 / 2 跳过）、1543 用例（1415 通过 / 128 跳过）**；Temporal 真实执行链验收 **28/28 通过**（含两个审批同时挂起、分别唤醒后合流）；真实 PG+Redis 全量 **107/107 文件、1543/1543 用例、0 跳过** | 未做「多副本同时对账同一批运行」的并发演练（靠 `lock_version` 冲突保护，未实测）；未验证「租约重建纠正额度」在真实 Redis 上的效果（只核对了代码路径） | done —— 已提交推送 | 2026-12-15 |


## 二十五、存量会签单：补派具名审批人（2026-12-15）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户「按你的建议来」——采纳「补派具名审批人」这条**零损失**路径（关单只是收敛、重发会重复副作用、补派能让当前运行继续跑完） | 存量会签单（`mode='all'` 但 `assigneeUserIds` 为空）**谁都投不了票**：`canAccessAssignedApproval` 对所有人返回 false（fail closed ✓）→ 运行永远停在审批点、审批永远 pending；而审批单里的指派配置存在 `approvals.args` 里，**没有任何管理动作能改它** —— 存储层的 `updateApproval` 连 `args` 都不写 | ① 新增网关接口 `PATCH /v1/admin/approvals/:id/assignees`：按**用户名**补派（服务端解析成 userId），只允许改 pending 的、`mode='all'` 的、且**还没有**具名审批人的单子；调用者要有审批角色或管理员角色；被指派人必须是本租户内**真实存在且启用**的用户、且**不是申请人本人**；② 存储层 `updateApproval` 补上 `args` 写入（SQLite / PostgreSQL 同构）—— 指派配置本来就存在 `args` 里，不写它就没法补派；③ 前端审批卡片：会签配置不完整时，审批角色能看到「补派审批人」输入框（用户名，逗号分隔）+ 按钮；补完刷新列表；④ 补派后 worker 的**下一次轮询**就拿到新指派 —— 不需要重启、不需要改运行 | 不做「自动重发」：旧运行可能已产生副作用（写工具、Agent 调用），平台自动重发有重复副作用风险 —— 重发交给作者；不做「复活旧运行」：终态不可变；不放开「被指派的人必须有审批角色」的校验（决定接口还会再挡一次，fail closed）；不做「补派给申请人自己」 | 存量会签单不再是无解的死局：审批人补上具名审批人后，**等待中的运行能继续跑完**，工作不丢；非指派人仍投不了票（fail closed 不变） | **端到端实测**：造一张「会签无具名审批人」的存量单 → 补派 `eap-manager` → **200**，库里指派已写入 → 被指派人（eap-manager）决定 → **200**；**非指派人（eap-ops）决定 → 403**「不在该审批任务的处理范围内」✓；`npm run build`、`npm run typecheck` 通过；默认全量 **107 文件（105 通过 / 2 跳过）、1543 用例（1415 通过 / 128 跳过）**；真实 PG+Redis 全量 **107/107 文件、1543/1543 用例、0 跳过** | 未做「补派后运行自动续跑」的端到端验证（补派写的是审批单，运行侧的续跑走既有的审批唤醒链路，本轮未构造带运行的在途单）；未在浏览器里点过补派入口（前端只做了类型与逻辑改动）；未做多用户同时补派的并发验证 | done —— 已提交推送 | 2026-12-15 |

## 二十三、Temporal 二次评审与审批并发修复（2026-12-15）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户要求修复二次评审确认的执行与审批问题 | 审批首轮 pending 后多一个 `break`，慢审批被判失败；分支节点 `continue` 同时放开互斥出边；会签可用人数绕过具名要求；SQLite 状态冲突仍提交票，PG 计票未锁行；循环另占租约；当前节点重复预留额度；成本受最近 1000 条审计截断；Webhook 只覆盖受理前失败；SQLite 重复加列未校验定义 | 未决审批继续轮询；条件/分支审批禁止 `continue` 并对旧定义失败关闭；会签必须具名；SQLite/PG 在事务内锁审批单、重读票数并计算终态；循环复用父租约；只预留其他并行节点额度；按当前运行 trace 一次 SQL 聚合成本；Worker 创建运行失败也释放 Webhook 回执，释放失败显式报错；重复加列仅在实际定义一致时跳过 | 不支持角色会签或匿名人头会签；不把条件失败默认解释为 true/false 或审批通过；不增加迁移版本；不修改前端样式；不拆改用户已有提交；不通过延长节点超时掩盖轮询缺陷 | 慢审批可跨多个轮询周期自动续跑；并发会签两票齐了必定收口，冲突与重复请求不留票；额度为 1 的节点可执行；历史运行成本不再被近期审计挤成 0；Webhook 可安全重试 | 构建、类型检查通过；默认全量 105 文件通过 / 2 跳过，1406 用例通过 / 128 跳过；真实 PG/Redis 聚焦 164/164；Temporal 延迟两票真实验收 21/21；最终真实 PG/Redis 全量 **107 文件 / 1534 用例全部通过，0 跳过**；工作流浏览器 **153/153**。真实模型正式运行实测 14.76 秒完成，验收仅延长等待窗口，不改变产品超时 | 未跑 Kubernetes、多副本 Temporal 故障切换和 24 小时真实等待；未提交推送，因此没有本轮新 CI | done —— 已部署，待用户验收后提交 | 2026-12-15 |

## 二十四、工作流整合收口：对账、审批唤醒、并行不冻结（2026-12-15）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户要求「一起都修复了」——把上一轮评审指出的 6 条整合问题一次修完 | ① **投影漂移**：执行真相搬到 Temporal 后，库里 `workflow_runs.status` 只是投影，只有 worker 主动写才更新；worker 收尾写库失败 / 工作流被 terminate / 集群丢数时，运行**永久**停在 running，租约（TTL 30 天）不释放 ⇒ 用户额度被锁一个月；② **审批超时有两条线**：网关按审批单 `dueAt` 拒收决定，worker 只看 `limits.approvalTimeoutMs`（24 小时）⇒ 审批人批不了、运行还要再挂十几小时；③ **并行被审批冻结**：审批等待写在节点里 `await`，整批 `Promise.all` 都要等 ⇒ 一个分支的审批把其它分支一起冻住；④ **存量会签单**：mode='all' 但没有具名审批人 ⇒ 新校验挡住了新定义，**老单子**却谁都投不了票且在列表里不可见；⑤ **审批决定到续跑**最长差 30 秒（worker 靠轮询）；⑥ **Webhook 重试**在「旧执行还没关闭」时冒泡成 500 | ① 新增 `WorkflowReconciler`（agent-core 定时扫陈旧非终态运行 → 问 Temporal 工作流还在不在 → 漂了就收口成 `interrupted` 并释放租约）；租约令牌**落库**（`workflow_runs.concurrency_token`）⇒ 任何副本都能释放别人的租约；② worker 等待上限改成 `min(approvalTimeoutMs, dueAt)`；③ 审批改为**挂起**语义：节点返回 waiting_approval 就挂起（不占批次），主循环继续跑其它分支，全部挂起时才等决定；④ 列表给坏单子打 `assignmentIssue` 标记并**放行显示**，decide 给出说人话的 409；⑤ 网关记票成功后**通知 agent-core**（新增 `POST /api/workflow-runs/:id/approval-decided`，校验调用者是该单的指派审批人）→ 发 Temporal Signal 立刻唤醒，轮询只作兜底；⑥ 触发器的 workflow ID **每次尝试不同**（去重交给幂等回执，回执在失败路径上会撤回） | 不改「执行真相在 Temporal」这个方向；不用轮询代替 Signal（Signal 是主路径，轮询是兜底）；不把 `dueAt` 的判定塞进网关（审批单的时限语义属于工作流定义）；不为了对账去改运行状态机的合法迁移集合（对账只把**非终态**收成 interrupted）；不引入「审批人自己改指派人」的接口（那是另一件事） | 漂移的运行会在 1 分钟内自动收口并释放租约，界面不再出现永久「运行中」的僵尸；审批人点「批准」后运行**立刻**续跑（不再等轮询）；并行分支之间互不阻塞；坏掉的会签单会出现在审批中心并说明为什么投不了；Webhook 失败重试不再被 workflow ID 挡住 | `npm run build`、`npm run typecheck` 通过；**Temporal 真实执行链验收 21/21 通过**（审批自动续跑、error 出边、Ed25519 Webhook 与去重、Schedule、版本、Mock、循环逐项 Child Workflow、固定版本子流程、并行合流、运行概览）；**对账实测**：模拟「Temporal 工作流被 terminate、库里仍是 waiting_approval」→ 75 秒内自动收口成 `interrupted`（错误码 `workflow_closed_without_projection`），并释放租约；默认全量 **107 文件（105 通过 / 2 跳过）、1534 用例（1406 通过 / 128 跳过）**；真实 PG+Redis 全量 **107/107 文件、1534/1534 用例、0 跳过** | 未做「Temporal 集群整体丢失」的演练（对账只保证能发现并收口，不保证恢复执行）；未做多副本同时对账的并发验证（多副本下可能重复收口，靠 `lock_version` 冲突保护）；未给 `POST /api/workflow-runs/:id/approval-decided` 写独立的鉴权单测（由审批验收脚本间接覆盖） | done —— 已提交推送 | 2026-12-15 |


## 二十五、Temporal 对账、并行唤醒与执行失败语义复审（2026-12-15）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户提交对账、审批超时、并行挂起、决定唤醒与 Webhook 重试改动，要求继续审核修正 | 代码与真实日志确认：① 对账每种状态只取最新 50 条，旧运行会饥饿；先写终态再释放租约，失败后无法重扫，且未关闭等待步骤/审批单；租约令牌写库返回值未检查。② 唤醒接口强制唯一待审批节点，与并行多审批冲突；按工作流可见性先读私有运行，真实 manager 决策后返回 404 并退化轮询；网关未检查内部 HTTP 状态且 Compose/Helm 缺 `AGENT_API_ROOT`。③ 挂起审批超时只失败步骤，运行仍可能成功。④ 业务失败抛普通 `Error`，Temporal 历史证实为 Workflow Task 反复失败，数据库已 failed 但执行未关闭。⑤ 幂等启动遇 AlreadyStarted 会误杀原运行；坏会签卡仍显示操作按钮 | 对账改游标翻页、单条失败隔离，先确认租约释放再复用统一中断收口；Redis/内存端口返回释放结果，令牌写库失败收口运行并释放额度；Temporal 初始化补计数重建。唤醒按 `approvalId` 精确绑定，以审批指派和记票授权而非私有工作流可见性授权；支持并行多审批、内部请求超时及非 2xx 告警，补齐部署服务地址。超时/过期重新走 `onError`；业务失败改 `ApplicationFailure`，取消保留 `CancelledFailure`。AlreadyStarted 按幂等成功处理；坏会签只读；Webhook 202 与 Workflow 版本化约束写入设计文档 | 不支持匿名或角色会签；不把 Webhook 202 宣称成端到端 exactly-once；不声称旧历史能事后补 patch 恢复；不保留“超时但运行成功”的错误兼容；不改变现有页面布局与样式体系；不提交推送 | 对账不漏 50 条以外运行，释放失败可重试并关闭僵尸审批；具名主管无需私有工作流查看权也能在记票后唤醒；并行审批互不阻塞；审批超时默认失败、审批单过期、下游不执行；Temporal 执行本身进入 FAILED，不再无限重试 Workflow Task；容器内唤醒走正确内部地址 | `npm run build`、`npm run typecheck` 通过；默认全量 **105 文件通过 / 2 跳过，1413 用例通过 / 128 跳过（共 1541）**；真实 PostgreSQL + Redis 全量 **107/107 文件、1541/1541 用例，0 跳过**；Temporal 真实执行链 **28/28**（含私有工作流主管直接唤醒、两个并行审批、短超时数据库与 Temporal 双终态、Webhook/循环/子流程）；浏览器工作流 **153/153**、审批 **21/21**；Compose 配置与 Helm 渲染通过；本地栈已重启且健康检查正常 | 未跑 Kubernetes、多副本 Temporal 故障切换、真实 24 小时审批等待；未验证旧未版本化历史的跨代码升级重放，生产仍须排空或保留旧 Worker；本轮未提交推送，因此没有新 CI | done —— 已部署，待用户验收后提交 | 2026-12-15 |


## 二十六、Temporal 全量替换收尾与 V1 调度器清理（2026-12-15）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户「按你的建议来，彻底清理 V1 调度代码」 | ① 多个 Activity 从 `waiting_approval` 同时改 `running`，乐观锁冲突且等待投影被普通并行分支覆盖；② 对账每轮从第一页重扫，单轮上限让更老孤儿永久饥饿，租约异常只等重启/TTL；③ 补派会签缺身份、租户、审批角色与事务边界，PG 整行读改写可覆盖决定；④ V1 `/resume`、整图调度器、进程内审批定时器、启动中断巡检和全局重试配置仍混入 V2；⑤ 恢复入口与 Worker 对成功写/结果不明写的语义相反；⑥ 总时限未扣除已耗时且子运行重新计时；⑦ 真实验收发现 `ChildWorkflowFailure` 未展开 cause，父运行丢失 `run_timeout` | `WorkflowRuntime` 只保留运行创建、单节点执行和 Temporal 投影适配，删除 `runActive`、V1 `execute/resume/restoreWaiting`、审批定时器和旧退避循环；`WorkflowService` 改为 Temporal 控制面抽象，Worker 强制 Redis。普通 Activity 不再离开等待投影，最后审批恢复后才可重入迁移。对账下推 `updatedBefore`、跨轮游标与租户/状态轮转，异常租约收口后立即重建计数。补派使用 SQLite 事务/PG `FOR UPDATE` 专用端口，只改 args 并校验本租户审批角色。删除 `/resume` 与三个 V1 全局配置；`failed/interrupted` 统一检查点恢复，结果不明写创建前 409。`expiresAt` 在创建时固化并由循环/子流程继承，期限检查用 `patched('v2-run-deadline')`；子流程收口展开业务 cause。前端改为自动续跑和检查点恢复，补派使用共享 Input；测试迁移到 Temporal Activity 与客户端桩，新增 V1 零残留守卫 | 不删除仍被 V2 使用的定义、校验、引用、模板、节点处理器、Redis 并发端口、运行/步骤/审批投影和 SSE；不保留 V1 生产执行回退；不允许人工确认后重放结果不明写；不为旧 Temporal 历史伪造兼容 marker；不修改历史 V1 设计正文，只明确标为归档 | `POST /api/workflow-runs/:id/resume` 移除；`WORKFLOW_MAX_RETRIES`、`WORKFLOW_RETRY_DELAY_MS`、`WORKFLOW_WAITING_APPROVAL_WARN_MS` 移除，节点级重试仍可用；审批自动续跑且仍有等待步骤时运行保持待审批；失败/中断可从检查点恢复，成功写不重放，结果不明写返回 `409 side_effect_unknown`；历史空会签可原子补派本租户审批人；父子运行遵守同一总截止时间 | `npm run build`、`npm run typecheck` 通过；默认全量 **107 文件（105 通过 / 2 跳过）、1509 用例（1380 通过 / 129 跳过）**；真实 PostgreSQL + Redis 全量 **107/107 文件、1509/1509 用例、0 跳过**；Temporal 真实执行链 **33/33**（含并行等待投影、父子总时限、审批过期、检查点复用与 ChildWorkflowFailure cause）；工作流浏览器 **157/157**（含历史空会签补派并批准、自动续跑、检查点恢复）；审批中心浏览器 **21/21**；Compose 配置与 Helm lint/template 通过；`git diff --check` 通过；本机全栈已重启并部署 | 未跑 Kubernetes、多副本 Temporal 故障切换和真实 24 小时审批等待；未提交推送，因此没有本轮新 CI；Temporal dev server 的 Workflow Task 超时只按事件历史识别并调整验收等待，不据此宣称生产性能结论 | open —— 已部署，待用户验收后提交 | 2026-12-15 |


## 二十八、启动顺序与重建口径的最后一处收口（2026-12-15）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户「按你的建议来」——把上轮留下的两条一起做掉：① `runtime.start` 里「先抢租约、后落运行行」的毫秒窗口；② 放宽时限用例的等待窗口 | ① 那个窗口里并发重建按运行表重建租约时，这条运行还不在表里 → 它的租约被当成陈旧标记清掉 → 计数偏低、并发上限被突破且永久；② 时限用例的等待窗口太窄（子审批 30 秒 / 父运行准备步骤 12 秒），机器负载高时子工作流启动慢 → 偶发判红 | ① **改成先落运行行、再抢租约**：抢不到额度就把刚落下的运行直接收成 failed（不留 queued 僵尸），幂等命中改由插入冲突判定；② 并发重建的清单改为**传入全部在途运行**，由脚本按「运行记录里有没有租约令牌」决定是否计数（有令牌=真持有租约→按令牌重建标记；无令牌=不占额度），租约释放后清掉库里的令牌；③ 时限用例等待窗口放宽（子审批 60 秒、父运行准备步骤 30 秒） | 不改「重建 = 按运行表重建租约」这个语义（Redis 重启后标记会丢，必须能从库里重建出**可释放**的租约 —— 令牌以库里持久化的那份为准）；不改并发上限本身；不为了稳态去改审批超时/总时限的默认值 | 「有租约没运行行」的窗口消失：重建看到的运行表与租约状态始终一致；额度不够时不会留下 queued 僵尸；复用父租约的子运行不再被算进并发占用；时限用例在负载下不再偶发红 | `npm run build`、`npm run typecheck` 通过；**Temporal 真实执行链验收 33/33 通过**（连跑两次均通过）；Redis 并发端口专项 **11/11 通过**（含新增「没有令牌的运行不计数」断言）；默认全量 **107 文件（105 通过 / 2 跳过）、1510 用例（1381 通过 / 129 跳过）**；真实 PG+Redis 全量 **107/107 文件、1510/1510 用例、0 跳过** | 未做多副本并发重建的压测（只核对代码路径与单副本实测）；未验证「Redis 重启后按运行表重建」的真实重启演练 | done —— 已提交推送 | 2026-12-15 |

## 二十七、V1 清理后的整体复核修复（2026-12-15）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户要求「你都改一下」——把 V1 清理后的整体复核（3 高危 + 6 中危 + 若干低危）一次改完 | ① **部署即坏**：`deploy/compose/.env.example` 仍写 `CACHE_KIND=memory`，而 agent-core / workflow-worker 现在**强制** redis → 照 README 第 1 步部署，两个容器一起启动失败；② **检查点只覆盖顶层**：恢复集合 = 源运行自身步骤，循环迭代 / 子流程里已成功的写不在检查点里 → 恢复会重放（重复写入）；③ **409 门同样只查顶层**：循环体里的未知写绕过 `side_effect_unknown` 拦截；④ **并行双审批 CAS 竞态**：两个 Activity 同时读到 running → 一个 CAS 赢、另一个抛 `run_transition_conflict` → 整个运行被判失败；⑤ **步骤级业务码丢失**：`loop_failed`/`subflow_failed` 写死，`onError=continue/branch` 时业务原因彻底消失；⑥ **恢复不继承剩余期限**：恢复出来的新运行拿一整段新的 24 小时；⑦ **运行期 Redis 重建三个窗口**：已释放未落终态 → 造出「谁也释放不了」的幽灵租约（锁 30 天）；已 acquire 未落库 → 计数偏低（上限被突破）；分页快照跨状态迁移 → 重复计数；⑧ **对账跨轮游标**只往更旧处走 → 游标之后迁入的陈旧运行永远扫不到 | ① compose `.env.example` 改 `redis` 并改写注释；② 存储层加 `parentRunId` 过滤，新增 `packages/agent-core/src/workflow/checkpoint.ts`：沿 `parentRunId` 链收集步骤，恢复时把**源父运行里的同一轮迭代 / 同一次子流程**接上（`recoveredFrom`），已成功的写不重放；③ 409 门与 Worker 侧复核都改用沿链判定（链被截断时按「存在」处理 —— 宁可拦住一次恢复）；④ `waitTemporalRun` 的 CAS 失败改成**重读接受**（与 `beginTemporalRun` 同口径）；⑤ 步骤级错误码先解包 `ChildWorkflowFailure.cause`；⑥ 恢复运行传 `expiresAt: source.expiresAt`，子运行期限按「父 expiresAt 优先、缺失时按父创建时间 + 平台上限」回落；⑦ 重建：**令牌以库里持久化的那份为准**（Redis 重启后标记会丢，但令牌还在 —— 重建出来的租约必须仍可释放）；按 runKey 去重（避免重复计数）；重建清单只收**自己持有租约**的运行（复用父租约的子运行不占额度）；**租约释放后清掉库里的令牌**（否则重建会把已释放的运行当成还在持租约，造出谁也释放不了的幽灵租约）；重建锁失效（脚本返回 -1）显式报错；⑧ 对账每轮按游标扫老运行，**每 3 轮补扫一次「最新一页」**发现新迁入的陈旧运行（降频避免给库加倍查询量）；⑨ `transitionApproval` 只改状态三列、**不重写 args**（并发补派的结果不会被旧快照覆盖）；⑩ 文档口径同步（operations.md / compose README / api.md 幂等口径 / README 归档标注 / roadmap G19 标关闭）；⑪ V1 零残留守卫补 `config.ts` 覆盖 + 反向验证 | 不改 V1 归档文档正文（历史记录保留）；不把「已释放未落终态」当成正常态收口（仍以终态为准）；不引入自动重发（副作用重复风险仍留给作者） | 照 compose 文档部署不再起不来；循环/子流程里已成功的写在恢复后不重放；结果不明的写在循环体里也会被 409 挡住；并行双审批不再把运行判失败；子流程失败能看到业务错误码；恢复运行继承源运行剩余期限；重建不再产生幽灵租约与重复计数；对账不再漏掉新迁入的陈旧运行；并发补派结果不会被状态迁移覆盖 | `npm run build`、`npm run typecheck` 通过；**Temporal 真实执行链验收 33/33 通过**；默认全量 **107 文件（105 通过 / 2 跳过）、1510 用例（1381 通过 / 129 跳过）**；真实 PG+Redis 全量 **107/107 文件、1510/1510 用例、0 跳过** | 时限相关用例对时序敏感，本轮出现过两次偶发失败（一次「子审批未在父运行总时限前实际挂起」、一次「等待步骤状态超时」），把对账的补扫降频后连续通过；未做多副本并发重建演练；未验证「重建纠正额度」在真实 Redis 上的效果（只核对代码路径） | done —— 已提交推送 | 2026-12-15 |


## 二十九、工作流全量复审：23 条问题的逐条收口（2026-12-15）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户要求「重头过一下所有的工作流代码，看还有什么问题」——按 workflow-core 领域核心 / workflow-worker 执行层 / agent-core 工作流 API 面 / 持久化与审批存储层四个方向并行只读评审，逐条复核后修掉 | ① **对账游标被清空**（`reconciler.ts:110`）：补扫的「最新一页」**替换**了游标页，而它只有 20 条 < limit 50 ⇒ 被 `:130` 的 `runs.length < limit` 判成「本页已扫完」⇒ 游标被删除 ⇒ 陈旧运行超过两轮预算（400 条）时第三页以后**永远扫不到**（反向验证：旧行为只扫到 400/450）；② **检查点闸门 fail-open**（`checkpoint.ts:67-71`）：子运行只取第一页 200 条，`truncated` 只由 `MAX_STEPS`/`MAX_CHAIN_DEPTH` 置位 ⇒ 第 201 个之后子运行里的 `sideEffectUnknown` 看不见 ⇒ 恢复被放行 ⇒ 那次写被重放；③ **同类**（`activities.ts:70` `findSourceChildRun`）：源迭代排在第一页之外时 `recoveredFrom` 为空 ⇒ 那一轮整套重放；④ **Worker 无关停宽限**（`main.ts:41-54`，SDK 默认 `shutdownGraceTime: 0`，`worker-options.js:193`）⇒ 每次发版 SIGTERM 立刻取消在途节点 ⇒ 写节点落成「结果不明」⇒ 该运行再也无法按检查点恢复；⑤ **审批等待打爆事件历史**（`workflows.ts:35-41`）：固定 30 秒轮询 + 平台允许的 30 天审批时限（`limits.ts:24`）= 8.6 千轮 ≈ 4.3 万事件，多挂几个审批就打爆 Temporal 5 万上限 ⇒ 服务端终止工作流（**不执行 catch**）⇒ 运行卡 `waiting_approval`、租约占到 30 天 TTL；⑥ 审批超时判定被 `getApproval` 的异常 catch 跳过 ⇒ 查询持续失败时节点级超时永不触发；⑦ 并行额度预留把「本批次不会执行」的节点算进去 ⇒ 假性 `llm_call_limit_exceeded`；⑧ **SQLite 记票用 deferred 事务**（`metadata.ts:956/1015`）⇒ 别的进程在读与写之间提交一次写就 `SQLITE_BUSY_SNAPSHOT`（`busy_timeout` 对它不重试）⇒ 整笔回滚、接口 500、这一票丢失（PG 侧靠 `FOR UPDATE` 串行）；⑨ decide 已提交后审计写失败仍冒 500（`admin.ts:1151` → `audit/service.ts:73`）⇒「票已生效却报失败」，重试只剩 409；⑩ 内存并发端口 `rebuild` 把无令牌的子运行也计数、且丢掉令牌（`concurrency.ts:140-158`）⇒ 与 Redis 端口口径相反；⑪ 释放被拒时仍无条件清持久化令牌（`runtime.ts:1399-1401`）⇒ 额度锁到 30 天 TTL；⑫ 恢复不继承剩余期限（`service.ts:270-272`）：`expiresAt` 缺失 → 白送一整段 24 小时；已过期 → 一出生就秒失败；⑬ 手动停用触发器不清「随工作流停用」标记（`trigger-routes.ts:147`）⇒ 工作流重新启用时把用户手动关掉的触发器复活；⑭ 条件节点输出恒为 `{}`（`runtime.ts:979-981`）却没有 `outputSchema.required` 的发布期校验 ⇒ 发布过、运行必失败；⑮ transform/http 节点配置无值域校验 ⇒ 拼错的 operation、非法 url、不支持的方法能过发布（http 运行期还抛原生 `TypeError`，连节点名都看不到）；⑯ 审批列表固定 `LIMIT 200` 后才按可见性过滤（`metadata.ts:1080` / `pg.ts:840` + `admin.ts:948`）⇒ 租户审批单超过 200 条时指派给自己的老单子看不见；⑰ `requiredRefs` 用整个 `config` 收集引用（`validate.ts:311`），深度基准比配置校验多一层 ⇒ 正好卡在上限的合法定义被误拒；⑱ `topologicalOrder` 注释声称「同一轮保持定义顺序」，实现是 FIFO Kahn ⇒ 两个独立副作用节点顺序会颠倒；⑲ `hasDebugMocks` 无深度上限（`runtime.ts:1505-1517`）⇒ 极深嵌套定义先打爆调用栈（500）而不是给出校验错误；⑳ 循环 `continueOnError` 时 `results` 留空洞（`workflows.ts:192`）⇒ JSON 序列化成 `null`，下游 `$ref` 取到 `null` 而不是「这一轮没有结果」；㉑ 恢复路径只在「本次恢复成功」时把运行改回 running（`activities.ts:230`）⇒ 恢复后节点失败时运行仍呈现 `waiting_approval`；㉒ `insertWorkflowRun` 不校验 `depth` ⇒ 第 5 层撞库 CHECK，SQLite/PG 错误类型与文案分裂；㉓ `eapTriggeredRun` 没有失败收尾（`workflows.ts:512`）⇒ 运行卡 `queued`、租约占着 | ① 对账：「最新一页」改为**补充扫描**（游标页照扫、游标推进只看游标页、整轮去重、单轮条数硬封顶）；补扫节奏与状态轮转解耦；② `checkpoint.ts` 的子运行与步骤列表**翻页取全**，翻到上限置 `truncated`（fail-closed）；③ `findSourceChildRun` 抽到 `packages/workflow-worker/src/source-child.ts`，翻页取全，翻到上限**按「查不到」拒绝继续**（不当成「没有源」）；④ Worker `shutdownGraceTime` 取节点超时量级（30s~2min），同步把 Helm `terminationGracePeriodSeconds`（150s）与 Compose `stop_grace_period`（2m30s）调大，否则宽限形同虚设；⑤ 审批轮询间隔改「剩余时间 ÷ 剩余轮次」，轮次由**事件预算**（3 万）反推，`patched('v2-approval-poll-budget')` 门控以免存量历史非确定性；⑥ 超时判定移出 `try`，查询失败只影响「本轮拿不到结论」；⑦ 额度预留改在「本批次真会执行」的节点集合上计算；⑧ SQLite 两个审批事务改 `.immediate()`（与 PG `FOR UPDATE` 等价）；⑨ 决定已提交后的审计失败只记 WARN，照常返回成功态；⑩ 内存端口 `rebuild` 只统计**有令牌**的运行并保留令牌；⑪ 端口返回「释放被拒」时保留持有者令牌；⑫ 恢复继承源运行的**剩余**期限（缺失按「源创建时间 + 平台上限」兜底）；源运行已到期则**不拒绝恢复**（超时正是恢复的典型场景），但也不把已过去的期限传下去，改为按定义自己的时限重开一段；⑬ 手动启停触发器清掉 `disabledByWorkflow` 标记；⑭ 条件节点声明 `outputSchema.required` 在发布期拒绝；⑮ transform 的 operation/参数、http 的 url/method 在发布期校验；⑯ `listApprovals` 加 `(created_at,id)` 键集游标，网关审批列表翻页取全（上限 400 条 / 20 页）；⑰ `requiredRefs` 的引用收集改按「字段值 = 深度 0」；⑱ 拓扑排序改成就绪集合按**定义下标**取最小（定义顺序即执行顺序）；⑲ `hasDebugMocks` 加深度上限；⑳ 循环失败迭代显式占位 `null`；㉑ 恢复路径只要「已无 `waiting_approval` 步骤」就改回 running；㉒ 新增 `assertWorkflowDepth`（两端统一 `TypeError`）；㉓ `eapTriggeredRun` 失败时用 `control.finish` 收掉运行并释放租约 | **Webhook 幂等键不改**：现在用正文摘要当事件身份，相同正文的合法后续投递会被永久丢弃；要修必须引入「发送方事件 id」契约 + 回执过期策略，属对外接口语义变更，留给用户拍板；**管理员取消他人运行的口径不改**（`recoverRun` 明确禁止管理员代跑，`cancel` 却允许）——属产品口径，不擅自收紧；**Webhook 入口遍历所有租户查触发器不改**（未鉴权入口的 N+1 查询）——根治需要全局唯一触发器 id 索引（表结构变更）；**触发器「先动 Temporal 后写库」的顺序不改**——没有补偿机制时改成「以库为真相」会引入新的不一致；**节点 Activity 内基础设施异常直接终结运行不改**（涉及 Temporal 重试语义与幂等，需单独设计）；**迁移引擎 `missing_version` 守卫误判不改**（迁移引擎目前未接进启动路径，不阻塞）；**审批超时只在没有其它可执行节点时判定不改**（有意为之：有其它分支在推进时先让它们跑完；审批到期后网关本就拒收决定，运行总时限仍是兜底）；**触发运行 queued 窗口不改**（对账只处理超过 `staleMs`（60s）的陈旧运行，触发运行几秒内就转 `running`，不存在被当成孤儿误收口的窗口）；**`recordApprovalVoteAndTransition` 的 `recorded` 兼两义不改**（既有测试明确钉住语义：重复投票 = `recorded:false`，审批单已终态 = `recorded:true` + `transitioned:false`） | 陈旧运行超过两轮预算时第三页以后也能被收口（不再永远停在 running）；父运行超过 200 个子运行时「结果不明的写」闸门不再失效；恢复出来的迭代不再整套重放；发版不再把在跑节点打成「结果不明」；审批时限配到 30 天也不会打爆事件历史；审批查询持续失败时节点级超时照常生效；并行分支不再出现假性额度超限；SQLite 并发记票不再整笔回滚丢票；审批决定生效后即使审计失败也返回成功态；并发重建后额度口径与 Redis 一致；租约释放被拒不再丢掉持有者令牌；恢复不再白送新期限；源运行已到期时恢复照样能发起（不会秒失败）；手动关掉的触发器不会被工作流重新启用复活；条件/转换/HTTP 配置错误在发布期就报出来；审批单超过 200 条时指派给自己的单子仍可见；拓扑顺序与作者书写顺序一致 | `npm run build`、`npm run typecheck` 通过；默认全量 **108 文件（106 通过 / 2 跳过）、1530 用例（1401 通过 / 129 跳过）**；真实 PG+Redis 全量 **108/108 文件、1530/1530 用例、0 跳过**；新增回归守卫 `tests/workflow-v2-deep-review-fixes.test.ts` **15 用例**全通过；`tests/admin-api.test.ts` 18/18、`tests/workflow-recovery.test.ts` 7/7、`tests/workflow-temporal.test.ts` 16/16；**四处反向验证**（故意改坏 → 必须变红 → 改回 → 必须变绿）：对账游标（旧行为只扫到 400/450）、checkpoint 翻页、内存端口 rebuild、找源子运行翻页；Temporal 真实执行链验收 `scripts/verify-temporal-workflow.mjs` **33/33 通过** | 未跑浏览器验收套件（本轮改动集中在服务端执行、存储与网关审批接口，前端未动）；未起真实 30 天审批等待实跑（事件预算按公式推算 + 单测钉住）；未做 SQLite 并发丢票的**确定性**复现（`SQLITE_BUSY_SNAPSHOT` 依赖多进程写时序，只核对了事务模式与脚本语义）；未做多副本并发重建压测；未在真实 K8s 集群验证 `terminationGracePeriodSeconds` 生效（只做了 `helm template` 渲染与 `docker compose config` 校验，两者都通过） | open —— 已改，待提交 | 2026-12-15 |


## 三十、工作流执行底座七项复审修复（2026-12-16）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户要求修复上一轮审核确认的七项工作流问题 | 可写 HTTP 漏掉副作用判定，POST 成功后的解析失败、超时或取消可能被检查点重放；子流程按可信内部读绕过可见性且不检查停用；子运行各自获得完整额度且复合节点绕过输出/状态校验；拓扑与触发器收尾变化缺旧历史分支；审批先截 400 条原始记录再过滤；无 `expiresAt` 的旧运行按 24 小时而非原定义恢复；HTTP 节点无审计/Trace | HTTP 可写方法统一进入 `sideEffectUnknown` 判定，响应读取错误携带真实读写属性；子流程按换取后的当前身份读取目标与固定版本并拒绝停用；Worker 注册处保留领域错误码，执行收口递归解开 ChildWorkflowFailure/ActivityFailure；新增 `0005_workflow_tree_budget`，根运行台账 + 节点尝试预留在 SQLite immediate 事务和 PG 行锁内原子执行，Agent 按实际调用结算、审批退回未发生调用；复合节点复用 Schema/64 KiB/1 MiB 校验；新增 `v2-definition-ready-order` 与 `v2-trigger-child-settlement` 并保存真实旧历史夹具；审批在 SQL 先过滤可见性再游标分页，前端支持前后翻页；旧期限按原定义计算；HTTP 审计/Trace 仅记录安全元数据 | 不改变 GET 只读与重试语义；不放开私有/停用子流程；不把父额度简单复制给并行子运行；不删除旧 Temporal 命令路径；不记录 HTTP 正文、请求头、URL 路径/查询串或凭证；不改变过期运行可按定义重开一段的现行决定；不处理上一轮已明确留待产品/接口设计决策的 Webhook 事件契约等问题 | 写 HTTP 在结果不明时禁止恢复重放；循环/子流程/嵌套/并行共享同一额度；不可见或停用目标显式失败；旧历史可继续重放；审批超过 400 条仍可翻到本人可办单；旧运行不会凭空获得 24 小时；HTTP 调用可在审计与 Trace 中查询 | 标准构建、类型检查通过；默认全量 **109 文件（107 通过 / 2 跳过）、1546 用例（1415 通过 / 131 跳过）**；新增执行回归 **7/7**；审批/恢复/执行聚焦 **32/32**；真实 PostgreSQL 审批过滤与预算并发聚焦 **4 通过 / 98 跳过**；真实 PostgreSQL/Redis 全量 **109/109 文件、1545/1545 用例，0 跳过**；两份真实旧历史原生重放通过，移除两个兼容分支均按预期得到 `TMPRL1100`；Temporal 长链有 **36 项通过**，剩余私有/停用目标两项在错误码修复后以真实专项 **3/3**（含可见目标正向对照）通过；独立审批分页浏览器验收 **4/4** 且临时审批全部清理；`git diff --check` 通过 | 真实 PG/Redis 全量 1545 用例在最后一次纯 Worker 错误码修复前通过，修复后未再重复该套；Temporal 未再做一次单轮 38/38 连跑，采用长链 36 项 + 修复后专项 3/3 的分轮证据；原 `verify-console-approvals.mjs` 因现有 smart-model 无默认凭证且备用商业账号余额不足，未能进入权限与分页断言，不记为通过；已部署，尚未提交或推送，因此没有本轮新 CI | open | 2026-12-16 |


## 三十一、复审发现的六条问题收口（2026-12-16）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户对「HTTP 写节点 / 子流程 / 共享额度 / 复合节点 / Temporal 兼容 / 审批分页 / 恢复与观测」这批改动提审，并要求「都改掉」 | ① **审批可见性过滤对新格式审批单整体失效**：`approvals.args` 有两种格式（`packApprovalArgs`，metadata.ts:272）——旧格式直接是业务 args，新格式是 `{__v, args:{assignment}, identityScope}`；**工作流审批单一律是新格式**（HITL hitl.ts:88 写 identityScope）。新加的 SQL 过滤只查旧路径（SQLite `json_type(args,'$.assignment')`、PG `args->'assignment'`），新格式记录因「assignment 不存在」命中「无指派 ⇒ 全部可见」那一支 ⇒ **指派给别人的审批单内容对所有人可见**（实测 SQLite/PG 各一次：不可见身份能看到指派给 u-manager 的工作流审批单）。新增用例只造了旧格式 ⇒ 没测出来；② **树级步骤额度把「每轮 50 步」压成「整棵树 50 步」**：`reserveTreeBudget`（runtime.ts:823）取链上 min limits、计数记在根运行上，默认 `maxSteps=50` ⇒ 循环迭代第 49 轮就被 `step_limit_exceeded` 拦下（实测 ok 48 / blocked at 48），3 节点的循环体最多跑约 16 轮；③ **HTTP 错误信息仍带响应正文**：`http_status_error` 写 `HTTP ${status}: ${content.slice(0,500)}`，JSON 解析失败时原生 SyntaxError 的消息里也含正文片段 ⇒ 正文进 `workflow_step_runs.error_message` 并出现在控制台/接口（与「不记录正文」口径不一致）；④ **Worker 工作流线程池只有 2**（SDK 默认 worker-options.ts:1109）：卡死的工作流（任务反复失败、无限重试）占满线程 ⇒ 其它工作流的 workflow task 排队 ⇒ 撞服务端 10 秒 task 超时 ⇒ 新运行启动被拖 10~20 秒（实测两次验收分别挂在 22/29、28/29，失败点每次不同）；这种工作流还**取消不掉**（取消要靠任务执行才生效）只能 terminate；⑤ **额度行只增不减**（每个根运行留一行）、每个节点执行都要重走祖先链（几次运行行读取 + 祖先定义 JSON 解析）、PG 上每次预留都 `FOR UPDATE` 锁根运行行（并行迭代全部串行）；⑥ **结算后删除预留行** ⇒ 同一 `(run,node,attempt)` 再来一次预留会被当成新预留、计数加第二遍 | ① 审批过滤改为**先解包再取 assignment**（SQLite `json_extract(CASE WHEN json_type(args,'$.args')='object' THEN json_extract(args,'$.args') ELSE args END, '$.assignment.userIds')`；PG `COALESCE(args->'args', args) #> '{assignment,userIds}'`），两端同构；补一条**带 identityScope** 的存储契约用例；② 树级步骤额度按**树容量**放宽：容量 = 链上每个运行的「1 + 展开系数」之积（展开系数 = 定义里循环节点的**实际可能迭代数**之积，递归含循环体），树级上限 = 单运行 `maxSteps` × 容量（容量封顶 1000）；**模型/工具调用额度不放大** —— 那才是整棵树共享的一份硬预算；③ HTTP 状态错误与 JSON 解析失败都不再带正文（解析失败给专属错误码 `http_response_invalid_json`），非 2xx 先报状态码再谈解析；④ Worker 显式配 `workflowThreadPoolSize`（默认 `max(4, cpu/2)`，可用 `WORKFLOW_THREAD_POOL_SIZE` 覆盖）；⑤ 根运行终态时回收额度行（`deleteWorkflowBudget`）；祖先链解析结果按运行缓存（父链与定义快照不可变，算一次就够）；PG 上根运行状态改为**参考读**（计数一致性由额度行那把行锁保证）；⑥ 预留行结算后**保留并标记 settled**：重复结算幂等、结算后同 attempt 再预留幂等放行且不重复计数（新增迁移 `0006_workflow_budget_settled` 加这一列 —— **不改已应用的 0005**，否则撞迁移引擎的校验和守卫；SQLite 端已有「duplicate column name」容错，新库直接建列、老库走 ALTER） | **Webhook 幂等键、审批角色可见范围、管理员取消口径**三条上一轮已明确留待产品决策，本轮不动；**卡死工作流的兜底**只做到「线程池不再被 2 个卡死工作流占死 + 文档写明需 terminate」，不在平台侧做「任务连续失败 N 次自动判失败」（Temporal 服务端默认无限重试任务失败，没有暴露这个阈值）；**HTTP 正文**仍保留在**节点输出**里（那是节点的业务结果，与「不记录正文」口径不同：正文只是不再进错误信息与审计/Trace） | 不可见身份**看不到**指派别人的工作流审批单（旧格式与新格式都生效）；循环迭代不再被「整棵树 50 步」卡死（100 轮循环的树容量 101 ⇒ 上限 5050 步）；HTTP 失败信息不再含响应正文；发版/卡死工作流不再把新运行的启动拖十几秒；额度行随根运行终态回收；结算与预留彻底幂等 | `npm run build`、`npm run typecheck` 通过；默认全量 **109 文件（107 通过 / 2 跳过）、1552 用例（1419 通过 / 133 跳过）**；真实 PG+Redis 全量 **109/109 文件、1552/1552 用例、0 跳过**；Temporal 真实执行链验收 `scripts/verify-temporal-workflow.mjs` **38/38 通过**（同一份代码在机器负载高峰时偶发 26~28/29：本机另一个服务（RAGFlow）持续占 ~140% CPU，load 3.7~4.6/4 核 ⇒ Temporal 服务端 10 秒 workflow task 超时随机命中，失败点每次不同；历史里能直接看到 `WorkflowTaskTimedOut`）；浏览器验收 `scripts/verify-console-approval-pagination.mjs` **4/4 通过**、`scripts/verify-console-approvals.mjs` **21/21 通过**；新增/改写的守卫用例：审批可见性（带 identityScope）双端各 1 条、树容量 1 条、额度结算幂等双端各 1 条、额度行回收 1 条；三处**反向验证**（故意改坏 → 必须变红 → 改回 → 必须变绿）：审批可见性退回旧路径（不可见身份看到 2 条 ⇒ 红）、树级额度退回「整棵树 50 步」（第 49 轮迭代失败 ⇒ 红）、兼容分支移除（`TMPRL1100` ⇒ 红，拓扑与触发器各一次） | 未跑其余 10 个浏览器验收脚本（`verify-console-*.mjs`，与工作流无关的部分）；未做 PG 端多副本并发预留压测；未在真实 K8s 集群验证 `workflowThreadPoolSize` 与 `terminationGracePeriodSeconds` 的效果；未复现「HTTP 节点在真实外部服务上的四类失败」端到端（用 fetch 桩覆盖） | open —— 已改，待提交 | 2026-12-16 |


## 三十二、Webhook 事件身份与部署侧对齐（2026-12-16）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户对上一轮遗留项拍板：「1、2 都开 PR；3 不清理演示会话；5 改（部署侧）；4 按你的意思来」 | ① **Webhook 事件身份只认正文摘要**（`trigger-routes.ts`）：`eventId = sha256(raw)` ⇒ **正文相同的后续投递被永久丢弃**（状态没变化的事件再发一次，平台当成重投）；回执表也只增不减（`workflow_webhook_receipts` 认领即插入，永不过期）⇒ 同一个正文再也触发不了；② 上一轮新增的 `WORKFLOW_THREAD_POOL_SIZE` 只落在代码里，**部署侧没有透传**（compose / Helm 都没有这个变量），Helm 的 `terminationGracePeriodSeconds` 与 Worker 关停宽限的关系也只在代码注释里 | ① 事件身份改为**发送方事件 id 优先**：带 `x-eap-event-id` 时按该事件身份去重（重投挡住；**正文相同但事件不同的后续投递照常触发**），不带该头的存量发送方仍按正文摘要去重（重投保护不变）；回执加 **TTL**（`WORKFLOW_WEBHOOK_RECEIPT_TTL_MS`，默认 24 小时，认领时顺手清过期回执，不引入新表结构）；② compose / Helm / `.env.example` 透传 `WORKFLOW_THREAD_POOL_SIZE`（0 = 按 CPU 取 `max(4, cpu/2)`），并在两处写明「`terminationGracePeriodSeconds` 必须大于 Worker 的关停宽限（上限 2 分钟）」；③ 另两条产品口径按既定判断**保持现状并写进文档**：审批可见范围维持「指派给我 + 无指派的单子对所有人可见」（最小权限），管理员取消他人运行与恢复不允许代跑的差异是**有意的**（取消是止血，恢复是「用别人的身份跑」，后者禁止） | 不给 Webhook 引入「事件 id 必填」——存量发送方没有这个头，强制要求会直接打断它们；不做回执的**异步清理任务**（认领时顺手清即可，少一个后台任务少一份运维负担）；不做多副本下的回执分布式锁（认领是主键冲突去重，两端都靠唯一键） | 同一份正文在 24 小时内重复投递仍被去重（重投保护不变）；**24 小时后**（或带不同的 `x-eap-event-id`）同一份正文可以再次触发；部署侧可通过 `WORKFLOW_THREAD_POOL_SIZE` 调整 Worker 线程池 | `npm run build`、`npm run typecheck` 通过；默认全量 **109 文件（107 通过 / 2 跳过）、1555 用例（1422 通过 / 133 跳过）**；真实 PG+Redis 全量 **109/109 文件、1555/1555 用例、0 跳过**；Temporal 真实执行链验收 `scripts/verify-temporal-workflow.mjs` **38/38 通过**（含「重复 Webhook 被去重且返回既有事件」）；新增 Webhook 事件身份与回执 TTL 用例 3 条；**一处反向验证**（去掉 `x-eap-event-id` 支持 ⇒ 正文相同但事件不同的投递被判成重复 ⇒ 用例变红）；`docker compose config` 与 `helm template` 均渲染通过 | 其余 10 个浏览器脚本（与工作流无关的部分）；PG 端多副本并发预留压测；真实外部 Webhook 发送方（本次用本地 HMAC 桩覆盖事件身份与 TTL 两条语义） | open —— 已改，待提交 | 2026-12-16 |

## 三十三、模板市场：滚动容器、游标分页与查询（2026-12-16）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户反馈：「模板市场，没有滚动条，也没有查询分页」 | ① **没有滚动条**：`workflows` 这个 pane 在 `App.tsx:442` 是 `scroll=false` ⇒ 外层 `overflow-hidden`，滚动责任在页面内部；工作流列表自己带了 `overflow-y-auto` 容器，而**模板市场页返回的是普通 `PageShell`**（无界高、无滚动容器）⇒ 目录一长就被裁掉，且页面里也没有任何可滚的区域；② **没有分页**：目录一次性 `listWorkflowTemplates({ limit: 100 })` 拉完直出（后端其实早就支持 `limit` + `cursor` + `nextCursor`，前端没用）；③ **没有查询**：后端没有按名称/描述过滤的口子，前端也没有搜索框 | ① 页面根容器改成有界高的 flex 列（`workflow-list-shell flex h-full min-h-0 flex-col overflow-hidden`），目录放进 `Panel` 的可滚动正文（`Panel` 新增可选 `bodyClassName`）—— 页面头与分页固定，只有列表滚动；② 目录改走**游标分页**（复用审批中心那套游标栈 + `CursorPagination`，前后翻页、每页 10/20/50）；不用 offset：目录条目会随发布/下架变动，offset 分页会漏条/重条；③ 存储层与路由补 `q`（名称/描述模糊匹配，SQLite `LIKE` / PG `ILIKE`，搜索词里的 `%`/`_` 转义不当通配符），前端加搜索框与「清除」，查询词变化回到第一页 | 不引入 React 组件测试设施（仓里没有），前端契约用**源码级守卫**（`tests/workflow-ui.test.ts`）+ **浏览器实测**双保险；不改模板的安装/发布/下架流程；不给目录加「按作用域/状态筛选」—— V1 只有平台与租户两种作用域，收益不抵复杂度 | 目录每页 10 条（可切 20/50）并可前后翻页；可按名称/描述搜索；长目录在面板内滚动（页面头与分页条固定不跑） | `npm run build` + `npm run typecheck` 通过；默认全量 **109 文件（107 通过 / 2 跳过）、1558 用例（1425 通过 / 133 跳过）**；真实 PG+Redis 全量 **1558/1558 用例全过**（唯一一次红灯是 `storage-migration.test.ts` 的 setup hook 超时 20 秒 —— 本机 load 9.1 时它超时，单独复跑该文件 63 用例全过 ⇒ 负载所致，非代码）；浏览器实测：目录 6 条 → 搜「合同」2 条 → 搜「不存在」0 条并出空态提示，列表容器 `overflow-y: auto`、分页控件在位；存储契约用例（按名称 / 按描述 / 搜不到 / `%` 不当通配符）双端通过；UI 源码守卫 3 条 | 未在**超过 10 个模板**的目录上实测翻页（本地只有 6 个模板）—— 翻页契约由存储层游标用例覆盖；其余浏览器脚本未跑 | done —— 已提交 `2963901` | 2026-12-16 |

## 三十四、平台整体潜藏问题排查与全部修复（2026-12-17）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户「现在在整体审核一下平台还有什么潜藏的之前没有注意到的问题」→「全部修复」；审计清单见 `docs/platform-audit-2026-12-16.md`（3 高 / 10 中 / 8 低 + 其它已确认项） | ① **MCP 断言只认单个 JSON-RPC 信封**（`mcp-hub/src/server-base.ts:167`）：body 为数组时 `envelope.method` 恒 undefined ⇒ SDK 支持的批量数组整批绕过断言，实测工具带着请求方伪造的明文 `__ctx` 被执行；② **Helm 全目录无 `EAP_ENVIRONMENT`/`MCP_INTERNAL_ASSERTION_KEYS_FILE`**，全部落回 `local` ⇒ 生产守卫（出网代理/内部 MCP 断言/准入判据）静默失效；③ **策略条件求值失败按「不命中」处理**（`policy/engine.ts:317`）：对 deny 恰好是 fail-open，且写入路由不编译校验，坏规则持久化后静默失效；④ agent-core 对话失败/断开/流异常路径不取消、不记账、不收口工具事件、错误正文回显、SSE 无背压、证据引用无本轮绑定；⑤ `/v1/admin/traces` limit 未校验（负数在 SQLite 等于不限制）；⑥ 归档保留期清理失败静默；⑦ CEL 无深度上限；⑧ 前端 5 页 401 靠文案匹配（实际永不命中）、附件入口必然静默失败、生成中切会话串号、审批回退显示他会话、刷新竞态、筛选每键一请求、多标签页串号、OIDC nonce 不校验、过期令牌不清残留键；⑨ 运维：compose 默认四容器共用一个 SQLite 文件、`/healthz` 恒 200 被当就绪、关停不排空、`start-all` 失败不回收、`AUTH_DEV_MODE` 代码默认开、worker 缺 securityContext、mcp-hub 无信号处理 | **安全面**：断言校验归一化 body（数组逐条校验 `tools/call`、全部通过才回写）；策略引擎 `matches()` 返回 `matched/not/error`，deny 求值失败按命中（fail-closed）并把原因写进 reason，allow 求值失败仍不命中；`PolicyEngine.validate()` + `PUT /v1/admin/policies` 写入前编译校验（400）；CEL 解析递归加 64 层深度上限；出网 `egressFetch` 直连/无代理分支强制 `redirect:'manual'`。**agent-core**：`/api/chat` 加 AbortController + `res.on('close')` 并把 `signal` 传入 `runtime.run`；工具事件/核验补发改异步（`AgentEventEmitter = (e) => unknown`，`await emit`），流式异常 catch 里对已 `announced` 的工具调用补发 `TOOL_CALL_END`；SSE `writeAsync()` 遇 `res.write()===false` 等 `drain`/`close`；网关错误统一改 `GatewayRequestError`（message 不带响应体，`responseBody` 只进日志）并新增 `publicErrorText()` 用于 RUN_ERROR / 500；失败出口（流式已输出后失败、全部目标失败）按已累计用量补记 `requests:0`；证据核验新增 `allowedEvidenceIds`（本轮工具结果里签发过的 ID 全集），对话路径只认本轮签发；`/api/chat` 会话先查后建撞主键时回退已建会话。**platform-core / worker**：`listTraces` 复用 `clampAuditLimit` + 路由校验 `limit` 为 1–1000 整数与 `tenant_id` 字符串形态；新增按 id 取知识文档 `getKnowledgeDoc`（SQLite/PG 双实现）并替换引用核验/证据签发/改写前查重三处全表拉取；`activities.ts` 在注册取消监听后立即检查 `cancellation.aborted`；归档清理两处 catch 改为 warn 日志。**前端**：5 页 401 改 `err instanceof ApiError && err.status === 401`；ChatPage 审批只显示当前会话、轮询仅在 `isActive` 且 401 跳登录；`AgentRuntimeProvider` 切会话/新建前 `abortRun()`；`WorkflowRunPage.refresh` 用请求序号防过期覆盖 + `WorkflowsPage` 以 `key={runId}` 重挂；审计/知识关键词 300ms 防抖；`App` 监听 `storage` 令牌/身份变化后重载；隐藏附件按钮与拖拽区（未接 AttachmentAdapter）；`restoreAuth` 过期时 `clearAuth()`；OIDC 回调校验 ID Token 的 nonce。**部署运维**：Helm `eap.appEnv` 注入 `EAP_ENVIRONMENT={{ .Values.global.environment \\| default "production" }}`、values 默认 production、新增 `secrets.mcpInternalAssertionKeys` 占位并挂到 gateway/agent-core/mcp-hub/worker（`MCP_INTERNAL_ASSERTION_KEYS_FILE`）；gateway/agent-core 新增 `/readyz`（存储不可用 503、缓存降级只标注），Helm readinessProbe 与 Compose healthcheck 指向 `/readyz`；worker Deployment 补 Pod/容器 securityContext；`gateway/agent-core/mcp-hub` 入口补 SIGTERM/SIGINT 排空（10 秒上限）+ `unhandledRejection` 兜底；`AUTH_DEV_MODE` 代码默认改 false（`tests/setup.ts` 只在 vitest 进程显式打开），`.env.example` 同步；compose 四服务 `STORE_KIND` 默认改 postgres；`start-all.sh` 失败分支调用 `stop_all` 回收残留 | 不改审批可见范围/管理员取消/恢复禁止代跑等既定设计；不把 `/healthz` 改成依赖探针（保留恒 200 的存活语义，另加 `/readyz`）；mcp-hub 暂不加 `/readyz`（只有 `/healthz`）；**不对 `listKnowledgeDocs` 的列表接口与本地 BM25 候选拉取加硬上限**（BM25 需要全量候选；加限制要重做分页检索契约，本轮只把三条 per-request 热路径改成按 id 取）；不在 CI 增加 `docker compose config` 步骤（本地验证过，Helm 判据已由新增用例守住）；不做多副本/真实对象存储的归档清理演练；不修审计文档第六节列出的「未覆盖」范围（那是下一轮的范围声明） | 批量 JSON-RPC 的 MCP 调用无断言 → 整批 401（带合法断言逐条通过才正常）；条件写坏的 deny 策略 → 拒绝而非静默放行，写入坏表达式直接 400；Helm 默认 `EAP_ENVIRONMENT=production` 并挂断言密钥、就绪探针走 `/readyz`，worker 有 Pod/容器安全上下文；`/v1/admin/traces?limit=-1` 不再全表导出、非法值 400；关页面即中止 ReAct 循环，上游错误正文不回终端用户，流中异常不再悬挂工具状态；同会话跨轮复用旧 `evidence:` ID 判「不是本轮检索到的来源」；已取消的工作流不再执行节点；前端令牌过期按状态码跳登录、多标签页换账号自动重载、输入筛选不再每键一请求、会话切换不再串流、附件入口隐藏；`AUTH_DEV_MODE` 漏配不再静默打开开发登录；compose 默认与 Helm 一致用 postgres；启动失败会回收本次已起进程 | `npm run build`、`npm run typecheck` 通过；默认全量 **110 文件（108 通过 / 2 跳过）、1575 用例（1442 通过 / 133 跳过）**；真实 PostgreSQL + Redis 全量 **110/110 文件、1575/1575 用例、0 跳过**（该轮在最后三处前端/compose 改动之前，其后已重跑 build+typecheck+默认全量与相关用例）；新增 `tests/platform-audit-fixes.test.ts` **16 条**（批量断言绕过、deny fail-closed、策略写入校验、CEL 深度、traces limit、证据本轮限定、已中止信号不执行节点、按 id 取文档租户隔离、出网不跟随重定向、Helm 渲染判据）；**三处反向验证**（批量归一化改回只认单信封 ⇒ 2 条红；deny 求值失败改回按不命中 ⇒ 1 条红；去掉 `cancellation.aborted` 即时检查 ⇒ 1 条红；还原后全绿）；`helm lint` + `helm template` 与 `docker compose config` 通过；浏览器审批权限 **21/21**、审批分页 **4/4**、工作流 **157/157**、知识库 **26/26**；本地栈已重启，`/readyz`（gateway/agent-core）返回 `ok:true`；Temporal 真实执行链验收 `scripts/verify-temporal-workflow.mjs` 连跑 4 次（含把 worker 线程池调到 8 的一次）均未拿到全套通过（26/27、22/23、14/15、22/23）：全部是「等待步骤/完成超时」而非断言失败，事件历史可见 `WorkflowTaskTimedOut`（机器持续 load 3–8），子运行本身均 `succeeded`，重试后 workflow task 1 秒内完成 ⇒ 判为负载导致的超时，不当作本轮回归通过 | 未得到 Temporal 验收的 38/38 绿灯（上述 4 次均超时；本轮 worker 改动仅在取消信号已中止时生效，取消/审批投影语义由全量测试覆盖）；未跑其余浏览器脚本（管理页/资料空间/登录/流式/触控目标）；未做 SSE 背压压测、Kubernetes 实装验证、多副本与真实对象存储演练；未在 CI 中实测新增 Helm 用例（本地通过） | done —— 已改，待提交 | 2026-12-17 |

## 三十五、平台整体排查第二轮：10 条全部修复（2026-12-17）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户「再从头整体过一遍，整个项目还要哪些没有考虑到的，潜在的问题」→「都修复一下」；清单见 `docs/platform-audit-round2-2026-12-17.md`（R2-1…R2-10） | ① 策略只写本机 `POLICY_FILE`，而 `persistToFile` 在未配时**静默跳过**且 Helm/Compose 均未配、API 仍返回 200；Helm 网关默认 2 副本 ⇒ 改策略只生效 1/2 副本、重启回默认；② webui nginx（Compose 与 Helm 两份）无 `client_max_body_size`（默认 1m），与 16MB 资料上传冲突；③ mcp-hub `callGateway` 声明 `tenantId/role/deptId` 却从不发出，网关按服务账号令牌归因到默认租户并绕过真实租户模型白名单/预算；④ `knowledge.search` 的 `topK` 无下界（负数使 `slice(0,-N)` 返回几乎全部候选）；⑤ `chatbi.run_sql` 每次调用新建 worker 线程且无并发/频率上限；⑥ `SessionLifecycle` 的运行↔删除互斥只是进程内 Map；⑦ `/v1/mcp/tools` 任何异常都报 401 且回显 `err.message`，`/v1/mcp/call` 500 也回显；⑧ 前端 `extractError` 把非 JSON 响应（nginx HTML）整段当错误提示；⑨ `purge-evidence --dry-run` 不带 `--retention-days` 时恒报 0 条，与真实清理（用配置默认保留期）相反；⑩ mcp-hub 回调网关失败时把响应体前 300 字符拼进工具错误回给模型/用户 | **R2-1**：`PolicyEngine` 新增 `policy/active.json` 对象存储持久化（`replaceAndPersist` 先写对象存储成功才切内存，失败抛错让 API 回 500 且不生效；`loadFromStore` 启动加载、`syncFromStore` 周期同步、写失败/解析失败只记日志不阻断启动），`config.policy.syncIntervalMs` 默认 5s，`context.ts` 启动加载 + 定时同步；`PUT /v1/admin/policies` 返回 `persistence` 并审计记录，文件镜像失败只 warn。**R2-3**：新增 `GATEWAY_ACTOR_ASSERTION_AUDIENCE = 'eap-gateway'`（与内部 MCP 共用密钥、audience 隔离防跨用途重放）；mcp-hub `callGateway` 接受 `actor` 并签 `x-eap-actor-assertion`（本地未配密钥时走 `x-eap-actor-claims`，生产拒绝降级）；网关 `resolveRequestIdentity` 验签（带 `storeReplayGuard`）后把身份用于租户模型白名单/预算/策略/审计，生产拒绝明文头；`chatbi.query` 从 `ctx` 构造 actor 传入。**R2-2**：两份 webui.conf 加 `client_max_body_size 20m`，Helm Ingress 补 `nginx.ingress.kubernetes.io/proxy-body-size: "20m"`。**R2-4**：网关路由校验 `topK` 为 1–20 整数（否则 400），MCP 工具兜底 clamp+truncate。**R2-5**：`sandbox.ts` 加全局并发上限 `CHATBI_SQL_MAX_CONCURRENCY`(默认 4) 与单用户每分钟滑动窗口 `CHATBI_SQL_MAX_PER_USER_PER_MINUTE`(默认 20)，超限直接返回繁忙/频繁；`SANDBOX_LIMITS` 可测。**R2-6**：抽出 `connectRedisClient`，`SessionLifecycle` 新增 `acquireRunAsync/acquireDeletionAsync`（Redis ZSET 运行租约 + 心跳续期 + 删除标记，Lua 原子操作；仍保留进程内 Map），main/agui/session-routes 改用异步版；未传 Redis 时保持原进程内语义。**R2-7**：`/v1/mcp/tools` 内部错误改 500 固定文案 + 日志，`/v1/mcp/call` 500 固定文案，`/v1/models` 同样改 500 固定文案。**R2-8**：`extractError` 对 HTML/超长非 JSON 正文只回 `请求失败（HTTP <status>）`。**R2-9**：dry-run 复用 `evidenceCutoffIso(now, args.retentionDays)`（与真实清理同一截止函数，未传参数时走 `config.evidence.retentionDays`），报告标注保留期天数。**R2-10**：mcp-hub 新增 `GatewayCallError`，对外固定文案、响应体放 `detail` 只进日志 | 不把策略改回「只写文件」；不改对象存储版本化/保留期；不新增数据库表或迁移（策略用既有对象存储落点，避免迁移链/校验和变动）；不把 `listKnowledgeDocs` 列表/BM25 候选改分页（仍全量，上轮已记为刻意不做）；不做多副本 Redis 锁的租约重建/对账（会话租约 60s 自动过期 + 心跳）；不调整 Temporal 验收脚本的 90s 等待窗口（属观测项，不在本轮 10 条内）；未改 Helm 网关副本数（由落库持久化解决一致性）；不给 mcp-hub 加 `/readyz` | 策略修改立即落对象存储并同步到其它副本（≤5s），重启后保留；对象存储不可用/写入失败时 PUT 返回 500 且本次修改不生效；mcp-hub 的 Text2SQL 调用按真实用户租户做模型白名单/预算/审计，其它租户用户身份通过签名断言转发（生产拒绝明文）；通过控制台上传 1–16MB 资料文件不再 413；`topK` 越界返回 400/被夹到 1–20；单用户频繁查询 SQL 被限流、并发 SQL 超过 4 返回沙箱繁忙；agent-core 多副本时「运行 ↔ 删除」互斥跨副本生效；工具目录/模型列表内部故障不再伪装成 401；nginx HTML 错误页不再整段进 toast；`purge-evidence --dry-run` 报告数量与真实清理一致；mcp-hub 回调网关失败不再把内部细节给模型/用户 | `npm run build`、`npm run typecheck` 通过；默认全量 **111 文件（109 通过 / 2 跳过）、1587 用例（1454 通过 / 133 跳过）**（在最终一处 `loadFromStore` try/catch 加固之前跑，其后已重跑 build+typecheck 与相关 3 文件 47 用例）；新增 `tests/platform-audit-round2-fixes.test.ts` **12 条**（策略落对象存储/跨副本同步/写失败不改内存；nginx/ingress 上传上限；actor 断言采用/拒绝/明文头生产拒绝/callGateway 带头与错误脱敏；`identityFromActorAssertion`；topK -1/100/NaN 夹逼；沙箱用户频率限制；Redis 互斥跨副本；无 Redis 回退）；**四处反向验证**（策略不写对象存储 ⇒ 3 条红；网关忽略 actor 头 ⇒ 3 条红；会话互斥忽略 Redis ⇒ 1 条红；回调错误带回正文 ⇒ 1 条红；还原后 12/12 全绿）；`helm template`、`helm lint`、`docker compose config` 通过；`tests/admin-api.test.ts` 假 ctx 补 `objects` 后 19/19 通过 | 未重跑真实 PG+Redis 全量（本轮改动不涉及存储契约/迁移，仅策略对象存储、Redis 会话互斥、路由与前端；但会话互斥 Redis 路径目前由 FakeRedis 单测覆盖，未连真实 Redis 验证）；未重启本地栈做浏览器复验；未做多副本实装（两网关 Pod + MinIO 共享策略文档、两 agent-core 共享会话租约）；未实测经 nginx 上传 >1MB 文件（只校验了配置渲染）；Temporal 验收 90s 窗口未复测 | done —— 已改，待提交 | 2026-12-17 |

## 三十六、平台整体排查第三轮：跨层契约与系统性缺口（2026-12-17）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户「再检查一轮，重点查看各种之前的没有关注的问题」→「按你的建议来，全部修复」；清单见 `docs/platform-audit-round3-2026-12-17.md`（R3-1…R3-10） | ① **Helm 内置 Keycloak realm 与平台身份契约不匹配**：没有 compose 里的 `eap-context` 客户端作用域（`tenant_id/dept_id/dept_ids/sensitivity/role` 不进令牌 ⇒ 全员受限）、realm 角色叫 `eap-admin/eap-user/...`（平台只认 `platform-admin/admin/manager/employee` ⇒ 无人是管理员）、缺 `eap-gateway` 客户端（用户管理不可用）、缺 `eap-ragflow`；② 仓库**没有可执行备份/恢复脚本**（`docs/operations.md:1339` 自认未交付），而策略已落在对象存储；③ 审计/Trace/usage/消息四类表**无保留期**；④ 管理写操作在审计失败时仍执行；⑤ 工具目录「未配白名单 = 全部工具」＋ChatBI 共享库无租户隔离＋启动自动播种演示数据；⑥ 前置 nginx **无任何安全响应头**；⑦ realm 无口令策略、`sslRequired: none`、公开客户端开密码直授；⑧ CI 无 compose 校验、无生产值渲染；⑨ 身份配置双源；⑩ 会话消息永久留存 | **R3-1/R3-9**：chart 内置 realm 改为平台口径（补 `eap-context` 作用域与 5 个属性映射、realm 角色换成平台角色名、补 `eap-gateway` 与 `eap-ragflow` 客户端、每个客户端都挂 `eap-context`、`eap-admin` 带 `platform-admin` 角色与身份属性），compose realm 同步加 `passwordPolicy`；新增用例断言**两份 realm 的角色名/客户端集合一致**且属性映射齐全（防双源漂移）。**R3-2**：新增 `scripts/backup.sh`（PG `pg_dump -Fc` ＋ 对象存储 `mc mirror`（**含 `policy/active.json`**）＋ Infinity 目录打包 ＋ SHA256SUMS ＋ manifest）与 `scripts/restore.sh`（先校验清单与校验和 → 恢复 PG → 恢复对象存储 → **恢复后校验策略文档在位，缺失即告警** → 解包 Infinity），两者都有 `--plan` 模式（CI 可跑、不动数据）。**R3-3/R3-10**：store 新增 `purgeExpiredAuditEvents/purgeExpiredTraces/purgeExpiredUsage/purgeExpiredSessionMessages`（SQLite 与 PG 双实现，公共口径 `retentionCutoffIso/Month`），网关每天清理审计/Trace/用量（与归档同一 `AUDIT_RETENTION_DAYS` 等配置），agent-core 每天清理长期不活跃会话的消息。**R3-4**：策略替换改为**意图审计先行**（审计不可用 ⇒ 503 且策略不变）；审批决定与审批后知识库写入**保持既有语义**（它们的主痕迹是 `approval_votes` 与审批单本身，始终落库，审计表只是次级日志 —— 把审计失败变成 503 会让审批人对不上账）。**R3-5**：ChatBI 播种改为显式开关 `CHATBI_SEED_DEMO=true`、ChatBI 服务器注册改为显式开关 `CHATBI_ENABLED=true`（compose 演示栈显式打开，Helm 默认关闭）；工具白名单为空时**多租户模式给 0 个工具**（最小权限），单租户模式仍给全部（本地演示可用）。**R3-6**：两份 webui.conf 补 `X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Referrer-Policy`、`Content-Security-Policy: frame-ancestors 'none'`（静态资源块内重复一份，因 nginx 子块 `add_header` 会覆盖继承）。**R3-7**：realm 补 `passwordPolicy`（长度≥10 且含大写/小写/数字）。**R3-8**：新增 `deploy/helm/values.production.yaml`（生产覆盖层：environment=production、TLS、出网白名单、副本数），CI 增加「生产值渲染」＋「compose config 校验」＋「备份计划检查」三步 | 不把审批决定与知识库写入改成审计 fail-closed（主痕迹在业务表，改了会与既有语义冲突）；不做定时备份任务与异地备份编排（脚本交付 + CI 计划校验，调度由平台运维在 K8s CronJob/外部调度上挂载）；不把策略从对象存储迁回数据库（避免迁移链变动，改为在备份/恢复里显式包含 `policy/` 前缀并做恢复后校验）；不实现 mcp-hub `/readyz`（上轮已记为刻意不做）；不统一 compose 与 Helm 的 realm 为单一文件（改为用**用例断言两者契约一致**，避免把演示口令带进生产）；不引入 HSTS（TLS 在 Ingress 侧，HSTS 应由入口层配置） | Helm 部署的令牌会带齐身份属性、角色映射到平台角色、`eap-gateway`/`eap-ragflow` 客户端存在 ⇒ 部署后不再是「全员受限且无人是管理员」；生产默认不播种 ChatBI 演示数据、默认不暴露 ChatBI 工具（compose 演示栈显式打开）；多租户下未配工具白名单的租户**拿不到任何工具**；审计/Trace/用量/消息按保留期自动清理（库里不再无限增长）；策略变更在审计不可用时被拒（503 且不生效）；控制台多了点击劫持防护头；CI 增加 compose 与生产 values 的门禁 | `npm run build`、`npm run typecheck` 通过；默认全量 **112 文件（110 通过 / 2 跳过）、1603 用例（1470 通过 / 133 跳过）**；**GitHub Actions（真实 PostgreSQL 16 + Redis 7 服务）全量绿：1603/1603 用例**（提交 `7f4e788`）；本机（load 7–14）PG 全量 112 文件中 4 红 / 6 条红，逐个文件子集复跑 304 条仅 1 条红，且是 `tests/storage-migration.test.ts` PG 场景 7 的 **20 秒超时**（该文件单条 PG 用例本机耗时 8–135 秒）⇒ 负载型超时、非逻辑回归；另在真实 PG 上直接验证了四条清理语句（插入过期行 → 全部删除、留存行不受影响）；新增 `tests/platform-audit-round3-fixes.test.ts` **15 条**（realm 契约一致 ×2、备份/恢复计划 ×3、保留期清理 ×4、工具白名单与播种开关 ×3、nginx 安全头、生产 values 渲染 ×2）；`tests/admin-api.test.ts` 补「审计不可用时策略替换被拒」并修复既有用例的**测试间污染**（`auditFails` 未在第二个 describe 的 beforeEach 复位）；**五处反向验证**（去掉 `eap-context` 作用域 ⇒ 1 条红；备份计划去掉策略文档 ⇒ 1 条红；审计清理改 no-op ⇒ 1 条红；空白名单恢复「全部」⇒ 1 条红；删掉安全头指令 ⇒ 1 条红；还原后 15/15 全绿）。⚠ 其中「安全头」那条**第一次反向验证是恒绿的**：断言只匹配字符串、注释里也出现同名词 ⇒ 已把断言改成匹配 `add_header` 指令本身；存储用例也改为**直引源码**（原来引 dist，改了源码但没重建 dist 会假绿） | 未跑浏览器实测（webui 只改了 nginx 响应头、不动 UI 行为，nginx 生效路径是 compose/Helm 部署）；未在真实 MinIO 上执行一次完整备份→恢复演练（脚本 `--plan` 已在 CI 校验，真实演练需要 MinIO + PG 的部署环境）；未做多副本实装；未做 K8s 实装验证（realm 与生产 values 只做了渲染与契约断言）；未复测 Temporal 验收 90s 窗口 | done —— 已改，待提交 | 2026-12-17 |

## 三十七、已知红项台账结案：R-03 / R-04 / R-05（2026-12-17）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户「要」（结掉 `docs/known-red-items.md` 里的 R-03 / R-04 / R-05 三条） | ① **R-03**：真实 PG / Redis 契约用例靠 `WORKFLOW_TEST_POSTGRES_URL` / `WORKFLOW_TEST_REDIS_URL` 两个环境变量门控，缺变量就 `describe.skip` ⇒ 本机默认跑**看不见地少跑**一百多项真实契约（台账记的是 125 项）；② **R-05**：其中 3 项更隐蔽 —— 用例体内 `if (!ownPgUrl()) return;` 让 vitest 记成 **passed**，断言一条都没跑；③ **R-04**：本机栈把 `chatbi` 指向了重型栈的 `eapheavy-dbgpt`（8097），而该变体**自己没注册任何模型**（`/api/controller/models` 返回 `[]`）⇒ 400；平台维护的实现其实是自研 mcp-hub 的 TS 通路（仓库默认 `.env.example:164` 指向 8092） | **R-03**：`tests/setup.ts` 在模块加载前**探测本机** PG / Redis（1.5s 超时、不阻塞），探测到就注入两个环境变量 ⇒ 默认路径**真的执行**真实契约；探测不到时打印**醒目告警**（不再静默）；新增 `npm run test:full`（`EAP_REQUIRE_EXTERNAL_DEPS=true`）在缺依赖时**直接失败** —— 「本该跑真实契约」的命令不允许悄悄变绿。**R-05**：`tests/workflow-store.test.ts` 三处改为 **`it.skipIf(!ownPgUrl())`**（缺依赖时**可见地**跳过，依赖可用时**真的会跑**）；新增守卫 `tests/no-fake-green.test.ts`：扫描全部用例文件，禁止在 `it(...)`/`test(...)` 回调体里用「条件含 URL 变量就 return」的门控（辅助函数里的提前 return 不算）。**R-04**：本机栈切回自研 ChatBI 通路（`.env` 的 `MCP_SERVERS` chatbi → 8092，**本地配置不入库**），并按第三轮引入的开关显式打开 `CHATBI_ENABLED=true` / `CHATBI_SEED_DEMO=true`（默认仍关闭）；台账里写明 dbgpt 变体需**在其侧注册模型**，属该变体的部署前置条件 | 不把「探测不到就失败」设成默认行为（那会让没装 PG 的开发者寸步难行）——默认是**显式告警**，强制留给 `npm run test:full`；不修改 dbgpt 变体本身（可选组件，其模型注册是部署前置条件，已写进台账）；不把 PG 契约从 CI 挪走（CI 一直显式提供变量，行为不变）；不改 `.env` 之外的任何本机配置口径 | 默认 `npm test` 现在会**真的跑**真实 PG / Redis 契约（本机有依赖时），耗时随之变长；缺依赖时打印告警而不是静默少跑；`npm run test:full` 在缺依赖时**失败退出**；台账 R-03 / R-04 / R-05 状态转 `resolved` | 默认全量（本机，**自动启用** PG / Redis）：**113 文件 / 1607 用例全过、0 skipped**（修复前 1470 passed + 133 skipped；1603→1607 是本轮新增的 4 条防假绿守卫）；`npx vitest run tests/workflow-store.test.ts`（不带任何环境变量）：`[tests] 已自动启用真实 PostgreSQL 契约：postgres://eap:***@127.0.0.1:5432/eap_workflow_test` → **106 passed (106)**、0 skipped；ChatBI 端到端复验：`POST /v1/mcp/call {server_id:'chatbi', tool:'chatbi.query'}` → **HTTP 200**，模型生成 SQL → 只读沙箱执行 → 返回真实聚合 `sales_amount = 267921.87`（含口径、列与图表规格）；**一处反向验证**（把三处 `it.skipIf` 改回 `if (...) return;` ⇒ 守卫用例变红 ⇒ 还原后 4/4 全绿） | 未推送前未观察 CI（推送后以 CI 结论为准）；未在**没有** PG 的机器上实测告警分支（逻辑已覆盖，实测路径只有本机有依赖的分支）；未做 dbgpt 变体的模型注册与复验 | done —— 已改，待提交 | 2026-12-17 |
