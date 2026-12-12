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
| 代码评审（对 `900fdca` / `b9b614d` 两个提交的评审意见，5 条） | ① **审批页 N 次目录扫描**：`apps/webui/src/components/ApprovalCard.tsx` 里每张卡片各调一次 `useUserNames`，而卡片是按条目 map 出来的（`apps/webui/src/pages/ApprovalsPage.tsx`，页大小 10/20/50，见 `apps/webui/src/components/ui.tsx`），网关侧 `/v1/users/lookup` 每次都调 `ctx.userAdmin.list()` —— 把整个 realm 的用户表分页翻完（`packages/gateway/src/identity/user-admin.ts`），**该层无任何缓存**；改之前审批页是直接渲染 `approval.userId`，一次目录请求都没有。② **Keycloak 故障变成笼统 500**：新路由没有 try/catch，`KeycloakUserError` 落到 `packages/gateway/src/error-handler.ts` → `log.error('未捕获异常')` + `500 internal_error`，而同一文件里已有 `handleUserError` 约定（`packages/gateway/src/routes/admin.ts`）。③ **密级严重度倒挂**：新增的 `sensitivityTone` 收口成 public=neutral / confidential=warning / 其余=primary，工具页原本 confidential 是 error（红）被降成黄，internal 反而拿到强调色。④ **时间写错被静默忽略**：`toIso` 解析不出来返回 undefined，`filters.from/to` 于是不带日期条件，界面只标红不提示，导出还会静默按全量导出。⑤ **`useUserNames` 无缓存无去重**：ID 集合一变就重新全量查，且旧用户名只增不减 | ① 网关新增 `KeycloakUserService.listCached()`：30 秒目录快照 + **在途请求共用同一次扫描**（防惊群），路由改用它；`/v1/admin/users` 仍走实时 `list()`。② 路由捕获 `KeycloakUserError` → 按其 status/code/message 回传并只记 WARN；非预期异常仍然 500 失败关闭。③ 前端新增 `apps/webui/src/userDirectory.ts`：缓存键为「**租户 + ID**」、30 秒 TTL、在途去重；`useUserNames` 收敛成它的 React 绑定。④ `ApprovalCard` 改为接收 `userNames` prop，`ApprovalsPage` 在**列表层**查一次。⑤ `sensitivityTone` 改为严重度单调：public=neutral / internal=primary / confidential=error。⑥ 时间解析收口到 `format.ts` 的 `localDateTimeToIso`（严格按时间框声明的 pattern，带溢出检查）；审计页非法输入出行内错误，导出路径直接报错拒绝导出 | 不给只读目录查询记审计流水（`handleUserError` 是写操作路径，失败也写审计，对只读查询太吵）；不改 Keycloak 侧管理列表 `/v1/admin/users` 的实时语义；不做「按 ID 精确查 Keycloak」—— Admin API 没有批量按 id 查的接口，逐条查反而更慢；**不缓存前端查不到的结果**（账号新建后短时间仍显示原始 ID 的坑不要留），代价是未知 ID 每次都要问一次、由网关快照兜住；不回滚已推送到 `main` 的两个提交，也不改它们的接口租户口径与返回字段 | 审批页由「每卡一次请求」变成「每页一次」，网关目录扫描最多 30 秒一次；Keycloak 不可用时 `/v1/users/lookup` 由 `500 internal_error` 改为按错误码返回（如 `503 user_admin_not_configured`）且只记 WARN，界面仍保留原始 ID；密级徽标 confidential 三页统一为红（工具页原本就是红，知识页/用户页由黄变红）、internal 统一为强调色（用户页由灰变蓝）；审计页时间写错时出现红色行内提示「当前输入未生效，仍按全量查询」，且**导出 CSV 被拒绝**；时间框只接受 `YYYY-MM-DD HH:mm`（带 `T`/带秒也认），只给日期不再接受（此前按 UTC 零点解释） | `npm run build` 通过（6 个后端包 tsc -b + webui vite build）；`npm run typecheck` 通过（含 `tests/` 目录）；`npx vitest run`：**100 个测试文件（98 通过 / 2 跳过）、1472 个用例（1347 通过 / 125 跳过）**，较上一版（97 文件 / 1335 用例）新增 1 个文件 12 个用例（`tests/user-admin.test.ts` 14→18、`tests/user-directory-ui.test.ts` 2→5、新增 `tests/webui-format.test.ts` 5） | 未跑真实浏览器验收脚本（`scripts/verify-console-*.mjs`）：需 Keycloak + 全栈，本机未起 —— 本次改的是**取数路径**不是显示逻辑，上一轮验过的「申请人/版本作者显示用户名」断言未复跑；未跑真实 PostgreSQL/Redis 存储契约（本次未改存储逻辑，默认全量的 125 个 PG/Redis 依赖用例因此跳过）；未在真实 IdP 下实测目录查询（单测用桩）；未跑触控目标与字号脚本（需全栈）；未跑 CI（本机无 `gh`，本次改动尚未推送） | done | 2026-12-12 |

## 十、目录缓存与审计错误状态的边界修正（2026-12-12）

| 需求来源 | 根因 | 改法 | 刻意不做 | 行为变化 | 验证 | 未执行 | 状态 | 日期 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 用户要求修正复审发现的 3 个边界问题并提交推送 | ① 前端目录缓存过期后未删除，重查无结果仍读旧值，已删除用户可一直显示旧用户名；② `lookupUsers` 会 trim ID，但缓存层与展示层仍用原始字符串，带空白的 ID 查不到缓存；③ 非法时间导出写入 `exportError` 后只在再次导出时清除，修正时间或重置后旧错误仍显示 | 新增 `normalizeUserIds` 统一 trim、去重、排序，查询、缓存键和展示共用规范 ID；过期项先删除，重查后再次校验 TTL；时间框变化时清除导出错误；补 2 个目录回归用例和管理页浏览器断言 | 不改变 30 秒缓存窗口和服务端快照语义；不增加未知 ID 的负缓存；不改变时间非法时列表仍可查询、导出必须拒绝的既有口径；不处理与本改动无关的模型额度问题 | 删除或改名用户在 TTL 重查后正确回落或更新；带空白 ID 正常显示用户名；非法时间修正及重置后不再残留导出错误 | `npm run build`、`npm run typecheck` 通过；默认全量 **100 文件（98 通过 / 2 跳过）、1474 用例（1349 通过 / 125 跳过）**；目录用例 7/7；本机栈已通过 `start-all.sh start` 重载；管理页浏览器验收全部通过，含非法时间拒绝导出及两种错误清除路径；真实知识库审批单验证每页 1 次目录请求、申请人显示 `eap-admin`，随后驳回清理且未落文档 | 默认全量仍有 125 个真实 PG/Redis 用例按配置跳过；完整 `verify-console-approvals.mjs` 在首个模型写工具调用处受 MiniMax HTTP 429「Token Plan 用量上限」阻塞（3 项通过 / 3 项失败），未进入后续审批断言，改用不调用模型的真实知识库审批单覆盖本轮目录改动；CI 结果不在本地验收记录内 | done | 2026-12-12 |
