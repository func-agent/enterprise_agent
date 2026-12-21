# 技能库（Skills）

这里的每个目录都是一个**技能**，里面的 `SKILL.md` 是它的正文 —— 格式**完全对齐官方
AgentScope 的 Skills 契约**（见 `docs/agentscope-comparison.md` 的「Skills（SKILL.md）」一行）：

```
skills/<skill-name>/SKILL.md
```

## SKILL.md 格式

```markdown
---
name: hr-leave-calculator
description: 按司龄与工龄核算年假/调休余额，给出结转截止日与申请口径。用于「我还有多少年假」。
allowed-tools: knowledge.search, knowledge.list_documents
---

# 标题

## 适用场景
## 开始前必须确认
## 步骤
## 输出格式
## 禁止事项
```

- **`name`**：小写字母/数字/连字符，**必须与目录名一致**（官方约定；改名 = 换目录）。
- **`description`**：一句话说清「**做什么 + 什么时候用**」，≤ 200 字 —— 它会被拼进模型的
  技能目录（`<skills-system>` 段），决定模型会不会用到这个技能。
- **`allowed-tools`**（可选）：这个技能允许使用的工具白名单，**只收窄、不扩权**；
  工具名必须真实存在（播种脚本会校验，拼错直接失败）。
- **正文**：Markdown，步骤化，并固定包含「适用场景 / 步骤 / 输出格式 / 禁止事项」四段 ——
  「禁止事项」是平台护栏的落点（不得越权、涉密不外发、不得代用户提交审批等）。

## 与平台、与官方 AgentScope 的关系

| | 本目录（事实来源） | 平台技能库（运行时投影） | 官方 AgentScope |
|---|---|---|---|
| 存储 | 仓库里的 `SKILL.md` 文件 | 数据库（控制台在线编辑） | 文件系统上的 `SKILL.md` |
| 用途 | 走代码评审、可 diff、可门禁 | 运行时给 Agent 装载 | `Toolkit.getSkillsPrompt()` + 内置 `Skill` 工具 |

- 官方 AgentScope 直接读这个目录即可用（**格式不用改**）。
- 平台侧用 `npx tsx scripts/seed-skills.ts` 把目录**播种**进平台（创建 → 发布，幂等）；
  之后在控制台「技能」页也能在线编辑，两边以**文件为源**（播种会覆盖平台的改动）。
- 平台运行期：技能目录（`<skills-system>`）进对话系统提示；`AGENT_SKILL_AUTO_INVOKE` **默认开**，
  模型可按需调 `skill.read` 取正文。另有四条入口：用户在输入框 `@技能` 点名（正文直接进系统提示）、
  关键词触发规则（只推荐 / 带正文）、会话钉住常驻、工作流节点绑定。

## 播种

```bash
npx tsx scripts/seed-skills.ts --dry-run   # 只校验（命名/描述/小节/工具名）
npx tsx scripts/seed-skills.ts             # 校验 + 写入平台 + 发布
```

校验不过会**直接失败、不写库**。

## 当前这批技能（10 个）

| 技能 | 面向 | 关键约束 |
|---|---|---|
| `hr-leave-calculator` | HR / 员工 | 只按制度原文算；查不到制度不猜 |
| `expense-compliance-review` | 财务 / 员工 | 金额或票据存疑**不代提交** |
| `contract-clause-review` | 法务 / 业务 | 只给要点与建议，**不代替法务定稿** |
| `sales-region-analysis` | 业务 / BI | 只走 `chatbi.query`（**不用 run_sql 自行拼 SQL**） |
| `knowledge-doc-publish` | 知识库维护 | 写入触发审批；正文不得含敏感信息 |
| `task-approval-helper` | 全员 / 主管 | **不替他人审批** |
| `policy-lookup` | 全员 | 不用常识补制度；区分现行/废止 |
| `security-incident-first-response` | 安全 / IT | 不粘贴密钥口令；疑似在发生先止血 |
| `customer-complaint-triage` | 客服 / 销售 | 先查既有待办；不承诺制度外的赔付 |
| `onboarding-new-hire` | HR / 团队 | 不代提权限申请；不编造系统入口 |
