# 示例：报销制度知识库驱动的 AI 工作流

这是平台「工作流 V1」的完整示例：把「员工报销单智能预审与提交」接到**真实制度条款知识库**，验证模型依据检索到的条款做判定，并让**不合规的报销单在流程上无法进入提交工具**。

![工作流编辑器](screenshots/editor.png)

## 这个示例证明什么

1. **引用可追溯**：模型引用的每个条款编号，必须在**同一份来源文档**中找到，不能把制度编号和别的文档条款拼接成有效引用。
2. **限额可追溯**：模型通过 `policyLimits` 单独返回采用的条款、金额和单位，金额必须命中对应来源原文，不能用自然语言里的任意数字充当制度依据。
3. **差分可验证**：同一张单只改制度限额，结论应跟着变化；实验无论成功或失败都会恢复原制度。
4. **提交受控**：`compliant=false` 直接结束，不进入提交工具；输出和验证脚本同时检查主管审批与真实提交结果。

## 资产清单

| 文件 | 作用 |
|---|---|
| `workflow.definition.json` | 工作流定义，9 个节点，含合规分流、金额分级和提交结果输出 |
| `policy-docs.json` | 11 篇制度条款切片，每片不超过 400 字 |
| `seed-policy-docs.mjs` | 通过平台审批链写入制度条款，部分失败返回非零退出码 |
| `setup-workflow.mjs` | 创建、送审并发布工作流，stdout 只输出工作流 ID |
| `grounding.mjs` | 来源文档、引用条款和结构化限额的严格校验 |
| `verify-policy-grounding.mjs` | 三组用例 + 差分用例，审批去重、提交结果与依据断言 |
| `verify-policy-diff.mjs` | 自动执行差分实验并在 finally 中恢复制度 |
| `verify-truncation-guard.mjs` | 验证模型输出截断时预审节点显式失败 |
| `patch-policy-doc.mjs` | 改写指定条款，供差分实验和恢复脚本调用 |
| `retire-legacy-policy.mjs` | 旧制度退场；正文与备份不一致时拒绝覆盖 |
| `screenshot.mjs` | 按 `EAP_WORKFLOW_ID` 截取编辑器、运行详情和知识库 |

## 怎么跑

前置条件：本地栈已启动（`npm start`），Keycloak 在 `127.0.0.1:8082`。种库和制度改写会修改数据，请在**专用演示环境**执行，不要指向生产环境。

所有口令均从本地环境变量注入，仓库不再提供固定值：

```bash
export EAP_ADMIN_PASSWORD='<本地管理员口令>'
export EAP_OPS_PASSWORD='<另一位管理员口令>'
export EAP_DEMO_PASSWORD='<普通用户口令>'
export EAP_MANAGER_PASSWORD='<主管口令>'

# 明确允许本演示修改知识库；仅种库、差分实验和旧制度退场需要
export EAP_DEMO_ALLOW_WRITE=1

# ① 写入 11 篇制度条款（走平台审批链）
node demo/expense-preaudit/seed-policy-docs.mjs

# ② 创建并发布工作流，同时得到本次工作流 ID
export EAP_WORKFLOW_ID=$(node demo/expense-preaudit/setup-workflow.mjs)

# ③ 三组用例：自动审批、恢复、依据与提交结果断言
node demo/expense-preaudit/verify-policy-grounding.mjs caseA
node demo/expense-preaudit/verify-policy-grounding.mjs caseB
node demo/expense-preaudit/verify-policy-grounding.mjs caseC

# ④ 差分实验：改制度 → 验证结论翻转 → 无论成败都恢复
node demo/expense-preaudit/verify-policy-diff.mjs

# ⑤ 截断护栏：创建一次性工作流，验证后自动清理
node demo/expense-preaudit/verify-truncation-guard.mjs
```

再次执行时，`setup-workflow.mjs` 会校验并复用 `EAP_WORKFLOW_ID` 对应的已发布工作流。修改定义后请换一个工作流 ID，或先 `unset EAP_WORKFLOW_ID` 新建。脚本均可从任意 cwd 调用。

如需截图：

```bash
node demo/expense-preaudit/screenshot.mjs
# 可选：同时截取某次运行详情
EAP_RUN_ID=<运行ID> node demo/expense-preaudit/screenshot.mjs
```

## 流程结构

```text
开始（报销单录入）
  → 模型（检索词扩写）
  → 知识库（检索制度条款）
  → 模型（制度依据合规预审）
  → 条件（预审是否通过）
       ├─ false → 输出（不提交）
       └─ true  → 条件（金额分级）
                    ├─ >5000 → 主管审批 → approved → 提交工具 → 输出
                    │                     └ rejected ───────────→ 输出
                    └ ≤5000 ───────────────────→ 提交工具 → 输出
```

写工具 `business.write.submit_expense` 声明了 `requiresConfirmation`，提交动作必须人工放行。大额单另有主管审批。主管驳回、工具审批驳回及不合规结果都会在输出中明确区分，不再用“运行成功”冒充“提交成功”。

## 三组用例的预期结果

| 用例 | 预审结论 | 超标金额 | 是否允许提交 |
|---|---|---:|---|
| caseA：上海 2 晚，住宿 400/晚 | 合规 | 0 | 是，须提交工具确认成功 |
| caseB：上海 2 晚，住宿 700/晚 | 不合规 | 600 | 否，提交步骤不得执行 |
| caseC：客户 4 人，人均 400 元 | 不合规 | 400 | 否，提交步骤不得执行 |

差分实验把住宿限额从 400 调到 800 后，caseB 应变为合规且允许提交；恢复 400 后，制度正文也恢复原状。

## 已固化的护栏

- **制度按条款切片**：本地 BM25 只回传正文前 400 字（`packages/mcp-hub/src/servers/knowledge.ts`），因此制度拆成 11 片。
- **输入约束**：金额必须大于 0，费用类别、事由、明细和职级不能为空。
- **输出约束**：风险等级只能是 `low/medium/high`，超标金额不能为负，必须给出 `citedClauses` 和 `policyLimits`。
- **限额只列有金额的条款**：`citedClauses` 与 `policyLimits` 是两个集合 —— 只规定席别、不规定金额的条款（如交通费条款）可以出现在 `citedClauses`，但不能进 `policyLimits`。不写清这个边界，模型会给这类条款填 `amount: null`，被 schema 以 `invalid_output` 拒掉（实测 8 次调用里 2 次触发）。
- **截断显式失败**：模型输出被截断时，结构化字段不完整，预审节点以 `invalid_output` 失败，不把半截 JSON 当结论。
- **旧制度防误改**：退场脚本先核对原文备份；不一致就拒绝覆盖。

## 已知限制

- 示例使用 `fast-model`。选型是按时延倒推的：工作流节点超时默认为 **60 秒**（`packages/workflow-core/src/runtime.ts` 的 `nodeTimeoutMs`），而 `minimax` 在同一提示词上的耗时实测 13～90 秒，会随机撞线报 `node_timeout`；`fast-model` 实测 6.8～16.5 秒且输出结构稳定。`smart-model` 更慢（同提示词 119 秒且正文为空），`minimax-public` 当前返回 **402 insufficient_balance_error**（公有云 key 无余额）。若要改用更慢但更强的模型，需同时调高平台侧节点超时。
- 制度内容为虚构演示数据；接入真实业务时替换 `policy-docs.json`，并重新核对断言中的用例与预期值。
- 业务 MCP 是模拟 OA/ERP，HITL 审批链真实可运行，但业务写入仍是演示实现。
