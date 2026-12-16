# AI 工作流 V2 设计：Temporal 持久执行与业务编排

> 分支：`feat/workflow-v2`。执行底座经用户确认为 **Temporal 全量替换**；无人值守身份采用 Keycloak `requested_subject` 受控模拟换取短期凭证。V1 定义、版本、权限、审批和审计保持兼容。

## 1. 边界

- Agent Core 保留 REST/SSE、定义校验、资源授权和运行查询；V1 进程内整图调度器、审批定时器和 `/resume` 协议已删除。
- 新 `workflow-worker` 注册 Temporal Workflow 与 Activity；多个副本只消费同一 Task Queue，不自行选举或分片。
- Temporal 负责持久队列、节点调度、重试、定时器、审批唤醒、取消、子流程和崩溃重放。
- 默认运行与单次审批等待均为 24 小时，平台上限 30 天；单节点超时仍默认 60 秒、上限 1 小时，避免把跨天等待误当成一次外部调用挂死。
- `workflow_runs / workflow_step_runs` 继续作为控制台与审计投影，不再承担进程内调度锁。Temporal Event History 是执行历史，业务库是查询视图。
- 模型、知识和工具仍只经 agentgateway；Keycloak 权限变化在每次续跑时重新生效。运行记录和 Temporal 参数均不保存用户旧 Token、服务 Secret 或 Webhook 明文密钥。

## 2. 单节点 Activity

复用 V1 的引用解析、输入输出 Schema、额度、副作用留痕、审批参数绑定和节点处理器。每次 Activity 只推进一个节点的一次调用：

1. 读取不可变运行与定义快照，恢复已完成节点输出。
2. 用 `requested_subject` 和服务客户端凭证换取原发起人的新短期 Token。
3. 重新解析资源白名单，拒绝已撤权或属性不完整身份。
4. 持久化节点输入与 running 状态；按根运行台账原子预留本次步骤及模型/工具额度，再调用处理器。
5. 持久化输出、错误或 `side_effect_unknown`，按处理器实际发生的调用数结算预留；等待审批退回未发生的模型/工具调用。写节点（含可写 HTTP 方法）一旦结果不明，Temporal 自动重试不得越过这道门。

Activity 的业务失败返回结构化结果；是否重试、走失败边或终止由 Temporal Workflow 决定，避免旧运行时与 Temporal 双重退避。

## 3. 主 Workflow 与恢复

`eapWorkflowRun` 以 `eap-run-<runId>` 为 Temporal Workflow ID。启动接口先创建运行与 pending 步骤，再启动 Temporal；重复幂等键返回同一运行。

- 默认按稳定拓扑顺序执行，显式开启并行时才并发调度就绪节点。
- 节点可声明重试与 `onError=fail|continue|branch`；`branch` 只选择 `error` 出边。`continue` 仅适用于非分支节点，条件与分支审批节点失败时终止，不能同时放开互斥分支。
- 审批等待由 Temporal Timer 和审批查询 Activity 驱动，批准后自动续跑；并行流程可同时挂起多个审批节点。网关按 `approvalId` 通知 agent-core 发 Signal，调用者必须已记票，轮询保留为兜底。轮询间隔按「剩余时间 ÷ 剩余轮次」摊开，轮次由**事件预算**（3 万，单工作流历史上限 5 万）反推：固定间隔 + 平台允许的 30 天审批时限会打到 4 万以上事件，服务端终止工作流（不执行 catch）会让运行永远停在 `waiting_approval`。该口径通过 `patched('v2-approval-poll-budget')` 版本化。审批超时/过期按节点 `onError` 处理，默认关闭为失败运行并将审批单置为 `expired`，不能把失败步骤留在一个 `succeeded` 运行里。只要仍有任一等待审批步骤，运行投影就保持 `waiting_approval`，普通并行 Activity 不得把它提前改回 `running`。
- 取消通过 Temporal Cancellation 传播；业务库先按现有状态机收口，历史不可改写。
- 业务失败在数据库收尾后抛出 `ApplicationFailure`，让 Temporal Workflow Execution 本身进入 `FAILED`；普通 `Error` 只会造成 Workflow Task 失败并反复重试。取消继续抛出 `CancelledFailure`，保留 Temporal 取消语义。`ChildWorkflowFailure` 收口时展开其 `cause`，子流程的 `run_timeout` 等业务错误码不能退化成 `temporal_workflow_failed`。
- 无 `expiresAt` 的旧运行按「创建时间 + 原定义 `timeoutMs`」推算剩余期限，不回退到平台默认 24 小时；已到期时仍允许按原定义重开一段。子运行的同类回落也读取父运行原定义。
- Worker 崩溃后由 Temporal 重放，已成功节点不重复执行。`failed` / `interrupted` 可由原发起人创建检查点恢复运行，复用已成功与已跳过节点；任一步骤存在 `side_effect_unknown` 都在创建新运行前拒绝，不能用人工确认绕过。恢复继承源运行的**剩余**期限（源运行已到期则按定义自己的时限重开一段，超时是恢复的典型场景，不拒绝恢复）。「结果不明的写」沿 `parentRunId` 链查找，子运行列表必须翻页取全，超过上限按「查不到」处理，不放行恢复。
- 子流程使用 Child Workflow 并固定已发布版本；按当前换取后的身份检查目标可见性，已删除或停用目标拒绝启动；禁止递归。循环迭代与子流程复用父租约，不额外占用户并发额度。
- Worker 必须显式配置 `workflowThreadPoolSize`（默认 `max(4, cpu/2)`）：SDK 默认只有 2，一旦有工作流卡住（任务反复失败、无限重试）就占满线程池 ⇒ 其它工作流的 workflow task 排队 ⇒ 撞服务端 10 秒 task 超时 ⇒ 新运行的启动被拖十几秒。卡死的工作流**取消不掉**（取消要靠任务执行才生效），只能 terminate。
- 同一根运行及其全部循环、子流程共享步骤、模型与工具额度。SQLite 使用 immediate 事务，PostgreSQL 使用行锁，预留与结算均为原子操作；子定义只能进一步收紧，并行子运行不能各自获得一整份父额度。
  **步骤额度按「树容量」放宽**（容量 = 链上每个运行的「1 + 展开系数」之积，展开系数 = 定义里循环节点的**实际可能迭代数**之积，递归含循环体）：循环的每次迭代都是独立运行（各自 maxSteps），直接用单运行的 maxSteps 会把「每轮 50 步」压成「整棵树 50 步」，20 条目 × 3 步的循环跑到第 17 轮就被拦。**模型与工具额度不放大** —— 那是整棵树共享的一份硬预算。
  预留行结算后**保留并标记 settled**（重复结算、结算后同 attempt 再预留都幂等，不重复计数）；根运行进入终态时回收额度行。循环、子流程与 Mock 的完成路径统一执行输出 Schema、64 KiB 节点输出及 1 MiB 运行状态校验。
- 运行创建时固化 `expiresAt`。循环迭代与子流程继承父运行截止时间，并与自身 `timeoutMs` 取早；审批挂起也使用运行剩余时限。期限检查通过 `patched('v2-run-deadline')` 版本化。
- Worker 必须设置 `shutdownGraceTime`（节点超时量级，30s~2min）：SDK 默认是 0，发版时收到 SIGTERM 立刻取消在途 Activity，在途写节点被打成「结果不明」，该运行再也无法按检查点恢复。部署侧（K8s `terminationGracePeriodSeconds`、Compose `stop_grace_period`）必须大于它。
- agent-core 定时对账陈旧的非终态投影。Temporal 已关闭或不存在时，先释放租约，再复用统一终态收口关闭等待步骤与审批单；无令牌历史运行或释放被拒会在收口后立即重建 Redis 计数。扫描在数据库侧按 `updatedAt` 过滤并跨轮保存游标，租户与状态轮转；单轮默认最多查询 200 条，但不能让后续运行饥饿。游标页（往老处扫）与「最新一页」（兜底发现新迁入的陈旧运行）**都要扫**：用最新一页替换游标页会让游标被误判成「已扫完」而清空，陈旧运行超过两轮预算后第三页以后永远扫不到（运行永远停在 running，租约占到 TTL）。Temporal 查询失败按仍在运行处理，避免误收口。

## 4. 新节点与触发器

新增节点：

| 节点 | 约束 |
|---|---|
| `transform` | 固定映射、文本模板、对象/数组操作；不执行任意脚本 |
| `http` | 仅 HTTPS、部署侧主机白名单、凭证引用、响应大小与 Schema 限制；审计与 Trace 只记录方法、主机、状态码、错误码和耗时等元数据，不记正文、请求头、URL 路径/查询串或凭证。节点 Trace 通过 `runTraceId` 关联运行 |
| `loop` | 有界数组迭代，限制次数与并发，输出逐元素结果；不形成无限 DAG 环 |
| `subflow` | 固定工作流版本与输入映射，禁止递归，Child Workflow 执行 |

触发器分手动、Temporal Schedule 和 Webhook。新 Webhook 使用 Ed25519 签名，服务端只存公钥；存量 HMAC 触发器按前缀兼容，轮换后升级。时间窗、幂等回执与访问日志保持不变；受理或 Worker 创建运行失败时释放回执，允许发送方重试，释放失败必须显式报错。定时启停与工作流发布状态一致。
  **事件身份**：发送方带 `x-eap-event-id` 时按该事件身份去重（重投挡住、**正文相同但事件不同的后续投递照常触发**）；不带该头的存量发送方仍按正文摘要去重（重投保护不变）。回执有 TTL（`WORKFLOW_WEBHOOK_RECEIPT_TTL_MS`，默认 24 小时）：超过 TTL 后同一份正文可以再次触发 —— 否则「状态没变化的事件再发一次」会被永久丢弃。

Webhook 的 `202` 只表示 Temporal 已受理触发执行，不表示业务运行已经成功。业务结果仍通过运行记录查询；调用方只有在未收到成功受理响应时才应重试，不能假设这条链路提供端到端 exactly-once。

## 5. 人工任务与版本运营

审批节点或签可指派用户/角色；会签必须具名指派，可要求意见与到期时间。服务端在审批列表和决定接口执行同一授权，未具名的历史会签失败关闭。列表在 SQLite/PostgreSQL 中先按指派人过滤，再做 `(createdAt,id)` 游标分页，不可见记录不占页大小；前端使用真正的服务端前后翻页。记票时在数据库事务内锁审批单、重读票数并计算终态，前端隐藏按钮不是边界。不会给整个工作流永久审批背书。

版本能力包含历史列表、定义差异、复制旧版为新草稿、停用/启用、JSON 导入导出。回滚必须生成新草稿并重新审核，不改写已发布版本。

## 6. 调试与观测

- 调试运行可提供上游 Mock 输出，只执行目标节点，不触发其它真实节点。
- 测试样例可保存和回放；默认不写正式业务工具。
- 运行列表补状态、发起人、时间与错误过滤；聚合成功率、耗时、模型成本和审批等待。成本按当前窗口内的运行 trace 做一次 SQL 聚合，不依赖“最近 1000 条审计”，避免老运行成本静默归零。
- 失败与超时先记录日志和审计，再复用现有通知工具发送告警，不新增旁路。

## 7. 部署

新增 Temporal Server（PostgreSQL 持久化）、Temporal UI（仅回环）和 `workflow-worker`。Compose 与 Helm 使用相同地址、Namespace、Task Queue 与凭证来源。本地开发可由脚本启动 Temporal dev server；生产不使用 dev server。

Keycloak 26.0 的 `requested_subject` 属于旧版 Token Exchange 能力，服务账号必须单独授予模拟权限。升级 Keycloak 时迁移到受支持的委托机制，不能退化为保存长期用户 Token。

### Workflow 代码版本化

`workflows.ts` 中任何会改变 Activity、Timer、Signal、Child Workflow 等命令顺序的改动，发布前必须使用 Temporal patch（当前 TypeScript API 为 `patched()`，或保留兼容旧 Worker）并用真实历史做重放测试。只改 Activity 实现、REST API、数据库投影或对账逻辑不需要 Workflow patch，但仍须跑完整执行链验收。

`patched()` 在旧历史中返回 false，因此新增逻辑必须与旧分支并存，不能只加一个 marker 就把旧命令路径删掉。当前 `v2-definition-ready-order` 保留旧 FIFO 拓扑，`v2-trigger-child-settlement` 保留旧触发器失败路径；`tests/fixtures/workflow-legacy-*.json` 是真实 Temporal 导出的历史，测试使用 `Worker.runReplayHistory` 原生重放，并通过移除兼容分支验证会得到 `TMPRL1100`。其它未版本化的结构性改动仍须先排空在途执行，或让旧 Worker 服务旧历史直至完成；若旧执行已因 nondeterminism / `TMPRL1100` 失败，对账只负责把投影收口为 `interrupted`，之后必须按外部副作用检查流程人工恢复，不能直接重启原执行。

网关到 agent-core 的审批唤醒使用内部 `AGENT_API_ROOT`。Compose 与 Helm 必须显式指向 agent-core Service，不能使用容器内的 `127.0.0.1`；通知请求有独立超时，失败不改变审批结果，由 Worker 轮询兜底。

## 8. 验收

- 单元与契约：新旧定义、错误边、循环边界、子流程深度、Webhook 重放、审批分配、版本回滚和运行过滤。
- Temporal 真实环境：Worker 重启重放、审批跨定时器等待、取消、并行、子流程、幂等启动和失败点恢复。
- 双存储：新增字段与触发器记录在 SQLite/PostgreSQL 同构。
- 浏览器：搭建、调试、发布、定时启停、版本差异、运行筛选与审批续跑。
- 标准门禁：构建、类型检查、全量测试、Compose 配置、Helm 渲染和交付记录。
