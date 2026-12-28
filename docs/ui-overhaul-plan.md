# UI 全面彻底优化：评估与下一阶段执行计划（2026-12-27）

## 0. 记录

- **需求来源**：用户 2026-12-27 指示「先记录下来，下一阶段需要基于现在 main 分支，拉取一个新的分支，做 UI 全面彻底优化，界面要有酷炫效果，并重新评估有哪些可改进项」。
- **基线**：`main` 提交 `87d3c41`（已含第八十五节交付）。
- **执行方式**：下一阶段从当时最新的 `main` 切出功能分支 **`feat/ui-overhaul-v2`**，按本计划分批实施（截至 2026-12-27 已在该分支落地 Phase 0–2、后端协议增强与全站基础换肤，见 §9）。
- **参考链接**：<https://share.mcode.cn/share/Gwt1rPd7tmAd4UTzTQ5XCQ?site=agent>（其中是一份针对 AgentScope + assistant-ui + AG-UI 的界面优化建议；版本与依赖以本仓实际为准，不能照搬）。
- **目标**：全站视觉与交互的一致性升级 + 聊天/工作流/数据页的重点“酷炫”体验；不牺牲企业级可读性、可访问性、键盘/触控可用性、权限与操作语义。
- **非目标**：不改变后端业务语义与权限边界；不为动效牺牲密度与性能；不在本阶段引入语音、附件上传等后端未就绪能力。

## 1. 当前基线盘点

### 1.1 技术栈与依赖

- React 19 + Tailwind CSS 4 + `tw-animate-css` + shadcn/Radix 体系（`radix-ui` 1.4.3、`class-variance-authority`、`lucide-react`）。
- 对话：`@assistant-ui/react` **0.14.13** + `@assistant-ui/react-ag-ui` **0.0.34** + `@ag-ui/client` **0.0.54**；Markdown 用 `@assistant-ui/react-markdown` + `remark-gfm`。
- 工作流画布：`@xyflow/react` 13；无 framer-motion、无 Streamdown / Shiki / KaTeX / Mermaid（参考链接提到的 `0.16.0` / `react-ag-ui 0.1.21` 与本仓版本不一致）。
- 主题：`styles.css` 已有完整浅色/暗色令牌；`ThemeToggle` 默认 `light`，支持 `light / dark / system` 三态；登录页已有径向渐变与玻璃感，但内页基本是平面卡片 + 表格。
- 外壳：左侧可折叠边栏（展开 15rem / 折叠 3.5rem），无顶栏；各页页头用共享 `PageHead`（标题 + 主说明 + 补充说明，严格左对齐）。
- 聊天：`Thread` + `GroupedParts` 已有 reasoning/tool 分组组件与 `DefaultToolResult`、`ConfirmToolCard`/`PendingInterruptCard`、附件组件、分支选择器（仅用户侧）、模型/技能/应用选择器；右侧 aside 只在有待审批时出现（`xl` 断点）。
- 管理页：12 个页签 + 登录页；5 个数据密集页（工具目录 / 模型与路由 / 预算 / 审计与 Trace / 审批中心）用语义化 `table`/`card` 类；工作流编辑器已用 React Flow 并按节点类型着色；知识库/资料空间/工作流模板等已有卡片、标签页、对话框、PDF 预览。
- 截图：`docs/screenshots/` 16 张浅色截图（`capture-console-pages.mjs` 固定浅色 + 1138×711 CSS 视口、2560×1600 输出）。

### 1.2 主要视觉/体验差距

1. **视觉语言偏“标准后台”**：内页几乎全是白底 + 细边框卡片，缺少品牌层次、氛围光、渐变强调、状态动效；登录页有设计感，但进入工作台后落差明显。
2. **聊天页缺“主角感”**：用户消息是普通气泡，助手消息直接铺文本；思考/工具虽有分组壳，但后端 AG-UI 目前根本不发 `REASONING_MESSAGE_*` 事件（`packages/agent-core/src/agui.ts` 仅映射 `TEXT_MESSAGE_*` / `TOOL_CALL_*` / 两个审批 `CUSTOM`），所以思维链面板实际很少出现；`toolRenderers` 为空，所有工具都用同一个灰底 JSON 兜底卡；无工具耗时/状态进度条；无持久右侧运行面板、无用量 HUD、无产物抽屉、无 FollowUp 建议；Markdown 没有代码高亮/公式/流程图/CJK 专门处理。
3. **信息页缺少层次与数据可视化**：预算页是进度条、审计是表格、模型路由是表；缺 KPI 英雄卡、环形/趋势图、时间线、风险等级徽标与更清晰的空/加载/骨架态。
4. **交互细节与动效不成体系**：hover/focus 过渡基本是颜色变化；页面进入无统一节奏；对话框/抽屉样式统一但缺少进入/退出层次；没有全局命令面板（⌘K）、快捷导航或全局搜索。
5. **主题能力未被利用**：暗色令牌已存在且对比度达标，但默认浅色、内页几乎未针对暗色做氛围强化；参考链接建议“深色默认 + 品牌径向光晕 + 浅色可切”。
6. **移动/窄屏体验**：触控目标 63 项已达标，但移动端主要还是“缩窄版的桌面布局”，缺少底部导航/手势/更顺滑的抽屉与底部操作栏优化空间。

### 1.3 必须遵守的现有门禁与资产

| 门禁/资产 | 约束 | 对 UI 重做的含义 |
| --- | --- | --- |
| `tests/ui-tokens.test.ts` | R1 字号字面量 ≥12px；R2 圆角字面量仅 2/4/8/12/999px；R4 状态色族四角色不可互替 | 参考链接的 14px 圆角不能直接写 `rounded-[14px]`；用现有令牌/白名单，或显式扩展白名单并补反向用例 |
| `tests/console-layout.test.ts` | 每页 `PageHead` 必须同时有 `subtitle`/`description`；导航开关在标题之后；说明行不得再额外缩进；`scroll-pane` 保留滚动条槽 | 新页头设计可换视觉，但两行口径与左对齐需保留或同步改门禁 |
| `scripts/verify-console-layout-baseline.mjs` + `tests/fixtures/console-layout-baseline.json` | 12 页 × 4 档宽度几何基线（1px 容差） | 大改布局必然改动基线；必须逐项确认后在交付中“有意更新”基线，不得静默漂移 |
| `scripts/verify-console-touch-targets.mjs` | 目前 63 项：11 页签 + 6 类对话框 + 浮层 + 5 视口 + 键盘焦点；触控 ≥24px、字号 ≥12px | 新面板/命令面板/抽屉/卡片操作默认要达 24px 并扩脚本覆盖；保留 `checkKeyboardFocusVisible` |
| `scripts/verify-console-*.mjs`（23 个） | 浏览器脚本依赖 role/name/label/可见文案与 data-slot | 改文案/结构要同步选择器；轻栈 `full` 14 脚本必须保持 14/14 |
| `docs/screenshots/` 16 张 + `capture-console-pages.mjs` | 截图固定浅色 2560×1600；文档/README 引用 | 改版后需重拍并更新 README 截图说明；可新增暗色/新功能截图 |
| `tests/webui-bundle.test.ts` / `tests/arch-boundaries.test.ts` | 浏览器构建不得引入 Node 依赖；webui alias 只能指子路径；包体检查 | 新依赖必须浏览器安全；重依赖（Streamdown/Shiki/KaTeX/Mermaid/framer-motion）要评估包体与按需加载 |
| `prefers-reduced-motion` 全局兜底 | `styles.css` 已对动画/过渡统一压到 0.01ms | 新动效不得绕过：只用 transform/opacity（少量 blur 注意性能），并提供 reduced-motion 下可用状态 |
| 文档记录 | `docs/ui-consistency-fixes.md` 逐节 9 列表；`docs/guards.md` 记账 | 下阶段交付需追加新节并更新门禁计数 |

## 2. 参考链接要点 → 本仓采纳建议

参考链接的核心观点：**不要只叠主题色，而是把 Agent 运行事件渲染成有节奏、可操作的画面**；控制在 3 类动效内；深色默认 + 品牌径向光晕；三栏布局。逐项映射：

| 参考建议 | 本仓现状 | 采纳决策 | 前置条件/备注 |
| --- | --- | --- | --- |
| 思维链折叠面板（思考与工具收进时间线，运行中展开、结束收成一行摘要） | 前端已有 `Reasoning` / `ToolGroup` 壳，但 AG-UI 后端不发送 reasoning 事件 | **采纳（分两步）**：先做“执行时间线”汇总工具步骤/耗时/状态（基于现有 `TOOL_CALL_*`）；后端补 reasoning 事件后再显示真实思考 | 需要 agent-core 映射 provider `reasoning_content` 为 `REASONING_MESSAGE_*`；无 reasoning 时不能伪造内容 |
| 语义化工具卡（终端/diff/JSON/耗时/参数流式骨架） | `toolRenderers` 为空，所有工具均走 `DefaultToolResult` 灰底 JSON | **采纳并优先**：为知识检索、MCP 工具、审批写操作、失败/超时、长结果折叠做专门卡片；统一头部状态位与耗时计时 | 企业平台无本地 bash/diff 工具，按真实工具名（knowledge/MCP/approval）设计，不照搬终端卡 |
| Streamdown（Shiki 高亮、KaTeX、Mermaid、CJK） | 仅 `react-markdown` + `remark-gfm`，无高亮/公式/流程图 | **评估后分阶段采纳**：先验 `assistant-ui` 0.14 兼容的轻量代码高亮/表格美化；若升级 `@assistant-ui/react`/`streamdown`，单独做依赖升级回归 | 升级 `0.14 → 0.16` 会影响 runtime/工具 UI API；锁定版本并跑全量单测/浏览器套件，不盲目跟版本 |
| 用量 HUD（token/耗时/模型名） | 网关与 `gateway-client` 有 token 计数，但 AG-UI 不发送 usage 事件 | **采纳（依赖后端）**：后端补 `CUSTOM eap.token_usage`（轮次/累计）后，前端在消息尾与右侧面板显示 | 需协议测试与前端解析；无数据时显示“不可用”而非 0 假数 |
| 子 Agent 嵌套卡片 | 后端无 subagent 事件；当前 runtime 为单 Agent ReAct | **暂缓**：不伪造嵌套事件；预留渲染插槽，等后端支持 `subagent.*`/原生事件 | 需 agent-core 能力设计与事件协议 |
| HITL 审批卡（工具名、参数 diff、风险等级、允许一次/始终/拒绝、倒计时） | `ConfirmToolCard` + `PendingInterruptCard` 已接 interrupt，样式朴素、只支持批准/拒绝全部 | **采纳升级**：风险等级徽标、参数高亮/结构化、逐工具确认（如协议允许）、倒计时/过期提示、右侧审批队列联动 | “始终允许”需后端权限语义支持，不能只做前端按钮 |
| 右侧状态/计划面板（任务清单、进度环、随 delta 更新） | 仅 `xl` 且有待审批时显示 `aside` | **采纳（先本地派生，后接 STATE）**：常驻可折叠右侧「任务动态」：待审批、工具步骤、耗时、用量、产物、会话信息；由现有消息 parts 派生，不依赖新协议 | 后端 STATE_SNAPSHOT/DELTA 作为后续增强，避免先承诺实时计划树 |
| 产物抽屉（HTML/表格/代码预览） | 无统一产物预览；资料空间有 PDF/文本预览、工作流有运行详情 | **部分采纳**：聊天侧边栏提供“本次产物”入口，复用资料空间/工作流预览能力；不新建第二套查看器 | 需识别消息中的资源引用或工具结果元数据 |
| FollowUp 建议词、消息分支、语音 | 用户侧分支已有；无推荐词/语音；助手侧分支因 runtime 0.0.34 乐观消息 id 问题被刻意关闭 | **部分采纳**：欢迎页与回答后可给可点击的本地建议词（模板+上下文）；语音与助手分支暂缓或随运行时升级单独评估 | 助手分支需等 runtime 修复或升级验证 |
| 三栏布局、1px 描边、14px 圆角、暗色默认、品牌径向光晕 | 现为 2 栏、浅色默认、令牌圆角 `--radius: 0.625rem` | **采纳风格并适配门禁**：三栏（左导航/中内容/右任务动态）；卡片 1px 半透明描边 + 柔和外发光；圆角走令牌或扩展白名单（14px 需改 R2 门禁并反向验证）；暗色默认需用户确认 | 见 §6 待确认决策 1–3 |

## 3. 全站 UI 优化评估（按区域）

### A. 设计系统与主题

- 建立 **“深空蓝 + 微光渐变”** 视觉 v2：保留企业深蓝主色，增加青/紫辅助光晕令牌（仅用于装饰光、渐变边框、激活态，不替代语义色）；新增透明玻璃层、层级阴影、渐变描边、发光焦点环等语义令牌/工具类。
- 背景从纯色面升级为**低对比度网点/网格 + 顶部径向极光**（仅装饰层 `pointer-events-none`、`aria-hidden`），内容卡片保持高对比可读；暗色为主题亮点，浅色保持完整对等体验。
- 组件统一：`Card/Panel`（玻璃+描边+悬浮微光）、`StatCard`（趋势/环形/迷你图）、`Badge`（状态点+脉冲仅用于运行中）、`Skeleton`、`EmptyState`（插画/线性图标）、`Dialog/Sheet`（进入动效与背景模糊）、`Toast`、`Tabs`、`Toolbar`。
- 排版：标题层级/字重/字距统一；数字使用 `tabular-nums`；代码/ID 保持等宽；最小字号仍 12px。

### B. 外壳与导航

- 侧栏：品牌区增加渐变图标与光晕；分组标题更轻；激活项改为渐变底板 + 左侧光条 + 轻微投影；折叠导轨悬停反馈；最近任务项显示状态点/时间更克制；底部账号卡升级为玻璃卡。
- 全局命令面板（`Ctrl/⌘ K`）：快速跳转 12 个页签、新建工作任务、刷新会话、切换主题；可键盘操作 + 触控目标达标；作为“酷炫但实用”的核心交互。
- 移动端：保留抽屉导航，增加当前页高亮与快捷新建；考虑页面顶部窄条品牌化；确保 5 档视口与 63+ 触控项全绿。
- 登录页：现有渐变光晕、大标题和四张能力卡是良好起点；可加动态极光背景、产品界面缩略预览/悬浮卡片景深、外部 IdP 按钮统一玻璃风；不破坏 `使用企业账号登录` 与登录脚本可见文案。

### C. 聊天工作台（重点）

- **三栏**：左导航已有；中间对话宽度上限 768–832px；右侧新增可折叠「任务动态」栏（xl 默认展开，小屏抽屉）：
  - 待审批（现有）+ 工具调用时间线（状态/耗时）+ 轮次用量（若协议有）+ 产物入口 + 会话元信息。
- **欢迎区**：渐变标题/图标、更精致的 3 张示例任务卡（hover 微光、图标浮起）；可加最近会话快捷入口。
- **消息**：用户消息改为右侧渐变/玻璃气泡 + 头像；助手消息加品牌 Avatar/竖线时间轴；流式文本支持 caret/逐段淡入（基于 CSS，尊重 reduced-motion）；助手操作条 hover 才出现，保持不跳动。
- **执行过程**：`group-chainOfThought` 显示“执行 3 步 · 4.2s”摘要胶囊（运行中 shimmer，完成收拢）；`ToolGroup` 显示进行中节点计数/进度；工具卡按语义渲染（知识检索带命中来源 chips、MCP 带 JSON 折叠/字段摘要、错误卡红色边框与重试提示）。
- **审批卡**：升级 `ConfirmToolCard` 为风险等级（读/写/外部副作用）、参数代码块、批准/拒绝主次按钮；右侧审批队列与卡片状态同步。
- **Composer**：外壳焦点光晕、发送按钮渐变/禁用态、模型/应用/技能选择器做成统一 pill 工具条；保留现有 `aria-label`（消息输入框/发送消息/停止生成/选择应用）；占位文案与提示保留。
- **空/错/加载态**：骨架、错误卡（现有 `runErrorCopy` 分类保留）统一插画风与可操作按钮。

### D. 工作流

- 列表/模板页：卡片化模板封面/节点图标、状态脉冲徽标、运行统计 KPI；保留表格密度可切换精简/舒适视图（可选）。
- 编辑器：React Flow 节点玻璃卡片 + 类型色渐变顶条/光晕，选中/运行中节点脉冲，连线渐变/流动动画（仅运行中，reduced-motion 静止），MiniMap/Controls 统一主题；工具栏分组与快捷键提示。
- 运行详情：时间线/瀑布图展示节点耗时与状态，日志分块着色；审批/失败节点显眼但不刺眼。

### E. 知识与资料空间

- 知识库：文档卡片/行混合视图，密级/生效日期/版本徽标统一；检索结果高亮命中词与得分可视化条；上传 PDF 进度/解析错误更友好；详情展开层次优化。
- 资料空间：文件类型彩色图标、目录继承徽标更明显但不吵闹、批量操作浮动操作条、PDF/文本预览面板升级为沉浸式滑层；搜索正文结果高亮；回收站提醒更醒目；拖拽上传状态可视化。

### F. 管理与数据页

- 审批中心：卡片/时间线风格，风险与等待时长徽标；批量操作条。
- 用户与权限：角色/部门/属性徽标统一，用户头像色块；首行摘要统计卡。
- 厂商接入与模型路由：Provider 卡片 + 连通状态点/延迟脉冲；路由可视化（默认模型、Failover、预算环），避免纯表格堆叠。
- 预算看板：环形进度/KPI 卡/分项排行，超限红/临近黄统一语义色。
- 审计与 Trace：时间线/热力/耗时分布视觉，Trace 详情时间瀑布；保持表格可筛选可复制。
- 工具目录/技能：按类别图标卡、开关/状态 pill，空态与新建按钮统一。
- 所有表格：粘性表头、hover 行高亮、骨架加载、空态插画；不牺牲现有分页与操作可达性。

### G. 对话框/抽屉/浮层/提示

- 统一玻璃浮层与进入曲线；手机端抽屉/底部操作条；确认框（含危险操作）风险色层级；Toast 堆叠与图标统一；加载按钮 spinner。
- 装饰性背景永远 `aria-hidden` 且 `pointer-events-none`；不拦截点击、不影响 playwright 可见性。

## 4. 动效与“酷炫”边界（避免花哨）

- **只保留三类动效**：① 页面/卡片进入的错峰淡入上移（一次性）；② 运行态的呼吸光/流动边/流式 caret（仅 active 状态）；③ 完成态的收尾扫光/勾选动效（一次性）。
- 只动画 `transform` / `opacity`（少量 `box-shadow`/`border-color` 过渡）；避免大面积 `backdrop-filter` 与持续 `filter`，防止低端机掉帧。
- 所有动效在 `prefers-reduced-motion: reduce` 下退化（全局已有兜底，新组件不覆盖它）。
- 进入路线可复用 `tw-animate-css`；**先不引入 framer-motion**，若后续确需布局弹簧动画（如思维链高度过渡）再单依赖评估包体。
- 视觉装饰（极光/网格）仅用于页面背景与登录页，聊天正文/数据表保持干净高可读；不使用刺眼霓虹文字与非状态性闪烁。

## 5. 分阶段路线（下一阶段在独立分支执行）

| 阶段 | 范围 | 主要交付 | 验收/门禁 |
| --- | --- | --- | --- |
| Phase 0 基线冻结与令牌 v2 | 确认 §6 决策；在 `main` 新分支上建立视觉分支；扩展设计令牌/工具类/基础组件；确立暗色/浅色双主题规范 | `styles.css` 令牌/工具层、UI 基础组件（GlowCard/Skeleton/StatCard/命令面板壳）、设计说明文档、截图基线备份 | `ui-tokens`、`console-layout`、`typecheck/build`；表现层分阶段截图对比 |
| Phase 1 外壳/登录/全局浮层 | 侧栏视觉、登录页动态极光、PageHead 视觉升级（保留两行与基线）、命令面板、Toast/Dialog/Sheet 皮肤 | 布局与导航重构、移动端适配 | `verify-console-layout-baseline`（有意更新基线并说明）、`touch-targets` 扩展项、登录/管理页/布局脚本 |
| Phase 2 聊天工作台视觉与交互 | 三栏布局、右侧任务动态、欢迎/消息/Composer 升级、语义工具卡与执行时间线、审批卡升级、FollowUp 建议 | chat 组件与 `ChatPage` 重构、工具 renderer 注册表实现 | 无真实模型轻栈脚本新增断言（欢迎卡/工具卡/侧栏/审批卡静态或桩数据）、触控扩展；不依赖真实模型 |
| Phase 3 业务页视觉 | 工作流编辑器/运行详情、知识库、资料空间、5 个管理页、技能/工具 | 逐页重构，保留业务行为与分页 | 全量 vitest、`verify-console-library`/knowledge/management/workflows 等浏览器脚本、layout 基线更新 |
| Phase 4 协议增强型酷炫能力 | 若用户同意：agent-core `REASONING_MESSAGE_*`、`CUSTOM eap.token_usage`、`STATE_SNAPSHOT/DELTA`、子 Agent 事件；届时评估 assistant-ui/Streamdown 升级 | 后端事件映射 + 前端 HUD/思考/计划树；协议测试 | 对应单测 + 真实/模拟流验证；版本升级需全量回归 |
| Phase 5 收口 | 截图重拍（浅色+暗色+新功能）、README/guards/API 文档、交付记录、全量验证、CI | 文档与门禁计数、README 新截图、CI 绿 | `npm run build`、`typecheck`、全量 vitest、轻栈 `full` + 扩展触控、`promtool` 等既有 CI 全绿 |

建议下一阶段第一批只做 **Phase 0 + Phase 1 + Phase 2 的核心视觉**，先拿到“看得见的全面升级”，再按反馈推进 Phase 3/4。

## 6. 已确认决策（2026-12-27，用户拍板）

1. **默认主题**：**暗色沉浸风默认**，可切回浅色（`ThemeToggle` 保留 `light / dark / system` 三态；无存储偏好时默认 `dark`）。
2. **品牌色方向**：**保留企业深蓝主色 + 青/紫渐变光晕点缀**，不做多色霓虹。
3. **新增依赖**：**先只用现有 Tailwind / CSS / Radix 实现**，不引入 Streamdown / framer-motion / Shiki / KaTeX / Mermaid；后续如有必要单独评估按需引入。
4. **后端事件增强**：**纳入下一阶段**——`reasoning_delta → REASONING_MESSAGE_*`、`token_usage`（并带在状态快照中）、`STATE_SNAPSHOT`、子 Agent 事件映射与前端渲染插槽。
5. **信息密度**：管理页**保留紧凑表格为主**，不做卡片视图切换。
- 实施分支：`feat/ui-overhaul-v2`（基于 `main` `87d3c41` 切出）。

## 7. 下一阶段开工清单（可直接照做）

1. 以当时 `main` 为基线切分支：`git switch -c feat/ui-overhaul-v2`（不改当前 main 历史）。
2. 先跑一次基线：`npm run build && npm run typecheck && npx vitest run tests/ui-tokens.test.ts tests/console-layout.test.ts`，并记录 `verify-console-layout-baseline.mjs` 与触控 63 项现状。
3. 在 Phase 0 中只改令牌/基础组件，先让 `ui-tokens` 与反向用例通过；任何圆角白名单调整必须成对补正反测试。
4. Phase 1/2 后重拍截图并更新 `tests/fixtures/console-layout-baseline.json`（在交付记录写清几何差异是预期设计变化）。
5. 每个阶段结束运行全量 `npx vitest run` + 轻栈 `scripts/ci-browser-smoke.sh full`（干净环境、带 `LANG=en_US.UTF-8` 与 `KEYCLOAK_BASE_URL`），保持 CI 绿。
6. 所有新增弹层/控件纳入 `scripts/verify-console-touch-targets.mjs` 与键盘焦点检查；不破坏 `PageHead` 两行门禁与 `prefers-reduced-motion`。
7. 交付记录追加到 `docs/ui-consistency-fixes.md` 下一节（第八十六节，9 列表格），并同步 `docs/guards.md` 计数与 README 截图。

## 8. 验收标准

- 12 个页签 + 登录页完成视觉统一，暗/浅双主题均可读、无对比度回归；
- 聊天页具备三栏任务动态、语义工具卡、审批卡升级、流式与完成动效，且在 `prefers-reduced-motion` 下稳定；
- 所有既有单测（含 ui-tokens / console-layout / markdown-tables / arch-boundaries / webui-bundle）、全量 vitest、轻栈 `full` 13 脚本与扩展触控全部通过；
- 布局基线、截图、README、guards、交付记录同步完成；CI 在最终提交上绿；
- 不新增未经验证的 Node 依赖进入浏览器包，不改变后端权限/审计语义。

## 9. 实施进展（2026-12-27，`feat/ui-overhaul-v2`）

已按确认决策落地第一批（对应交付记录第八十六节）：

- **Phase 0 设计令牌 / 主题**：`styles.css` 增加视觉 v2 令牌（`--glow-a/b/c`、`--glass-*`、`--title-accent`、`--shadow-glow`）与组件皮肤（玻璃面板、卡片悬浮微光、渐变按钮/标题、语义表格、对话框模糊遮罩、KPI 卡顶部渐变）；`index.html` + `ThemeToggle` 默认切到暗色，浅色/系统仍可切并持久化；保留 `ui-tokens` R1/R2/R4 与 `prefers-reduced-motion` 兜底。
- **Phase 1 外壳 / 登录 / 命令面板**：侧栏品牌光球、激活项渐变光条、底部账号渐变头像、快捷跳转入口；新增 `CommandPalette`（Ctrl/⌘K，搜索筛选 + ↑↓ + Enter，跳转受限页签/新建工作任务）；登录页极光/网格/玻璃登录卡与「Agent 运行中」预览卡；`Panel` 接入统一玻璃皮肤；`SidebarInset` 透明以露出全站极光背景。
- **Phase 2 聊天工作台**：`ChatPage` 改为「对话 + 右侧任务动态」布局；新增 `RunActivityPanel`（`useAuiState(s.thread.state)` 读取 `STATE_SNAPSHOT`，展示阶段/耗时/模型/输入输出总 Token/工具有序计数/步骤时间线/子任务/待审批与收起展开）；`PendingApprovals` 抽为共享组件并升级卡片；`Thread` 支持运行中工具组自动展开、结束后自动收起、品牌欢迎区、渐变用户气泡、三点流式指示；`Reasoning`/`ToolGroup` 中文化并皮肤化；`AgentRuntimeProvider` 打开 `showThinking`；新增 `KnowledgeToolCard` 语义化解析 `knowledge.search`（标题/页码/章节/得分/命中数/原始输出折叠）；`DefaultToolResult`/`ConfirmToolCard` 升级为带状态/复制/风险徽标的工具卡；新增 `lib/tool-card-utils.ts` 与 `runtime/run-state.ts`（含快照校验与格式化）。
- **Phase 3 业务页基础视觉**：全局面板/表格/按钮/统计卡统一升级；资料空间列表操作列由换行堆叠改为单行保持触控 24px；工作流节点卡片新增玻璃渐变/悬停光晕/运行脉冲、React Flow 控件与 MiniMap 皮肤；登录页、管理页与知识库随全局皮肤统一变暗色高级感。
- **Phase 4 后端协议（已落地，子 Agent 仅协议/渲染插槽）**：`providers.ts`/`router.ts`/`routes/chat.ts`/`gateway-client.ts` 透传 `reasoning_content`/`thinking` 并在 SSE 输出 `reasoning_content`；`runtime.ts` 发 `reasoning_delta` 与 `token_usage`（含强制收尾）；`agui.ts` 映射 `REASONING_MESSAGE_*`（含 schema 必填 `role:"reasoning"`）、`CUSTOM eap.token_usage`、`STATE_SNAPSHOT`（初始/迭代/思考/工具/审批/用量/子 Agent/最终 done/error）、`CUSTOM eap.subagent`；`platform-core/types.ts` 新增 `RunStateSnapshot` 等共享类型。运行时暂无子 Agent 编排，事件与前端快照展示已就绪，不伪造事件。
- **Phase 5 测试 / 文档 / 截图**：新增 `scripts/verify-console-ui-v2.mjs`（无模型拦截 SSE 验收，已纳入轻栈 full 14 脚本）；`agui` / `gateway-client-stream` / `agent-stream-verification-block` / `webui-agui` 增补用例；`verify-console-model-selector` 修复生成中禁用断言的时序竞态；`capture-console-pages.mjs` 默认暗色并重拍 16 张 README 截图；更新 `docs/guards.md`、`docs/api.md`、`docs/security.md`、`README.md` 与第八十六节交付记录。
- **仍待后续（不在本批）**：逐页深度定制（预算/审计/审批/模型路由等可再做可视化图表面板）；Streamdown/Shiki/KaTeX/Mermaid 与 assistant-ui 升级评估；子 Agent 运行时真实编排；产物抽屉与 FollowUp 建议；语音；完整浅色像素走查与 Firefox/Safari 验证；`Browser E2E (可选)` 首次 Actions 实跑。
