# 界面一致性整改说明

本轮整改把平台界面收敛到同一套令牌化设计语言。改动覆盖 `apps/webui`（React 19 + Vite + Tailwind v4）与
`deploy/compose/ragflow/nginx` 的两个静态页，45 个文件。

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

| # | 问题 | 处理 | 位置 |
| --- | --- | --- | --- |
| 1 | 画布状态徽标无暗色变体 | 四态改用语义令牌；「执行中」并入主色 | `components/workflow/WorkflowCanvas.tsx` |
| 2 | 画布端口写死白边 | 端口边框跟随卡片底色 | `components/workflow/WorkflowCanvas.tsx` |
| 3 | 侧边栏描边阴影从不生效 | `hsl(var(--sidebar-border))` → `var(--sidebar-border)`（令牌是 oklch，包 hsl 会被整条丢弃） | `components/ui/sidebar.tsx` |
| 3b | 同机制在 reasoning 渐变上 | 改用 `color-mix(in oklab, …)` | `components/assistant-ui/reasoning.tsx` |
| 4 | 按钮被 24px 图标撑高 | 全站 25 个 lucide 图标补显式尺寸（`.btn` 用 size-4，`btn-sm` 用 size-3.5）；过滤行加 `items-center` 防止按钮被字段拉高 | 全站 + `pages/AuditPage.tsx`、`pages/KnowledgePage.tsx` |
| 5 | 字号阶梯断裂 | 62 处 `text-[10px]/[11px]` 全部归到 `text-xs`（12px），全站无小于 12px 的可见文字 | 全站 |
| 6 | 语义色没有令牌 | 硬编码色阶 130 处清零，改语义令牌 | 全站 + `styles.css` |
| 7 | 两套按钮体系焦点视觉不同 | `.btn` 补 `focus-visible:ring-[3px] focus-visible:ring-ring/50`；表单控件的第二套焦点写法（`ring-2 ring-primary/20`）统一成平台标准 | `styles.css`、6 个 `FIELD_CLASS` |
| 8 | 空态 / 加载态三套写法 | `EmptyState` / `Loading` 加 `compact` 变体，5 处纯文字空态与 Suspense 兜底改用共享组件 | `components/ui.tsx`、`pages/WorkflowRunPage.tsx`、`components/AppSidebar.tsx`、`components/workflow/NodeConfigForm.tsx`、`App.tsx` |
| 9 | 术语混用 | 兜底标题「新任务」→「新对话」；对话页副标题与输入框提示改为「需求 / 问题或需求」 | `App.tsx`、`components/AppSidebar.tsx`、`pages/ChatPage.tsx`、`components/assistant-ui/thread.tsx` |
| 10 | 残留英文与图标线宽不一 | 「Add Attachment」「Update」「Remove file」「Attachment preview」「Toggle Sidebar」等中文化；附件加号图标 20px/1.5px → 16px/2px | `components/assistant-ui/attachment.tsx`、`thread.tsx`、`components/ui/sidebar.tsx` |
| 11 | 标题层级跳级 | 页面 h1 → 区块 h2 → 子区块 h3；无 PageHead 的两个工作流页补 `sr-only` h1；消息体内 markdown 标题整体下移两级（h1→h3 …） | `components/ui.tsx`、`pages/KnowledgePage.tsx`、`pages/WorkflowEditorPage.tsx`、`components/workflow/NodeConfigForm.tsx`、`components/ApprovalCard.tsx`、`components/assistant-ui/markdown-text.tsx` |
| 12 | 对话页标题大小倒挂 | 空态标题 30px → 18px，低于页面 h1（20px） | `components/assistant-ui/thread.tsx` |
| 13 | 画布节点配色自成一套 | 八个节点类型改用 `--node-*` 令牌 | `workflow/nodeCatalog.ts`、`components/workflow/WorkflowCanvas.tsx` |
| 14 | RAGFlow SSO 是第三套界面语言 | 两个静态页改为令牌驱动（`prefers-color-scheme` 双主题、`color-scheme: light dark`），按钮/卡片圆角与字号对齐控制台 | `deploy/compose/ragflow/nginx/login-sso.html`、`logout-done.html` |
| 15 | 同一控件两套实现 | `.page`→`PageShell`、`.seg`→`Segmented`、`.detail-grid`→`DetailGrid`、`.json-block`→`JsonBlock`、`.chip`→`Badge`；失去使用者的 8 个语义类从 `styles.css` 删除 | 7 个页面 + `styles.css` |
| 16 | 死代码藏第三套会话列表样式 | 删除 `components/assistant-ui/thread-list.tsx`、`threadlist-sidebar.tsx`（只被彼此引用） | 同左 |
| 17 | 圆角与阴影档位不统一 | 卡片容器统一 `rounded-lg + shadow-sm`，浮层统一 `rounded-lg + shadow-lg`，表单控件 `shadow-xs`；仅内嵌侧边栏容器保留 `rounded-xl`（布局容器，不是卡片） | 全站 |

## 三、验证

- `npx tsc -b`（webui）零错误；`npx vite build` 成功。
- `npx vitest run`：51 个测试文件通过（1 skipped），674 项通过（55 skipped）。
- 仓库自带的 9 个控制台浏览器验收脚本全部通过（登录 / 管理页 / 审批 / 知识库 / 工作流 /
  模型选择器 / 用户权限 / 输入框快捷键 / 流式对话）。
- 另有一份针对性实测（1600×1000 与 390×844，浅色与暗色）：无小于 12px 的可见文字；
  按钮高度只出现 32 / 24 两档；按钮内图标均有显式尺寸；键盘聚焦时 `.btn` 渲染
  `0 0 0 3px` 的 `ring-ring/50` 焦点环；暗色下状态徽标底色不再出现近白块且文字对比度
  ≥ 8.4:1；画布端口描边不再是纯白；标题层级无跳级；窄屏无横向溢出。

### 验收脚本同步调整

三处脚本原先把「标题层级」写死进了断言，而层级跳级正是本次要修的缺陷，已改为按 heading
角色断言，不再耦合具体级别：

- `scripts/verify-console-workflows.mjs`：`h4:has-text("审核")` → `getByRole('heading', { name: '审核' })`
- `scripts/verify-console-knowledge.mjs`：`locator('h4')` → `getByRole('heading').first()`
- `scripts/capture-console-pages.mjs`：`waitForSelector('h4:visible')` → 匹配详情区任意标题级别

另 `scripts/verify-console-model-selector.mjs` 仍在找「新建任务」按钮 —— 该文案在本轮之前
就已改成「新建对话」，脚本属陈旧断言，一并更正。
