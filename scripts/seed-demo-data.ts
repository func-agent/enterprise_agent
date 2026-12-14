#!/usr/bin/env -S npx tsx
/**
 * 演示数据播种 —— 把控制台各页面填成「有内容」的样子。
 *
 * 覆盖：用户 / 知识库文档 / 资料空间 / 工作流（含草稿、评审中、驳回、已发布、
 * 运行挂起、运行完成）/ 工作流模板（含安装）/ 工作任务（会话与消息）。
 *
 * 设计原则：**尽量走真接口**，不走数据库直写 ——
 * 只有「工作任务」例外（会话没有创建接口，只能落库）。
 * 走接口才能生成真实的审计流水、审批单与版本记录，
 * 这样页面上的数据彼此对得上（审批中心里有单、审计里有事件）。
 *
 * 用法：
 *   npx tsx scripts/seed-demo-data.ts
 *   npx tsx scripts/seed-demo-data.ts --only users,knowledge
 *   npx tsx scripts/seed-demo-data.ts --dry-run
 *
 * 环境变量（都有默认值，按需覆盖）：
 *   SEED_GATEWAY_URL / SEED_AGENT_URL / SEED_KEYCLOAK_URL / SEED_REALM / SEED_CLIENT_ID
 *
 * 口令来源与验收脚本同源（scripts/demo-credentials.mjs）：
 * 进程环境变量 → deploy/compose/.env → 仓库根 .env。
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/* ────────────────────────────── 0. 参数与环境 ────────────────────────────── */

type Args = {
  gateway: string;
  agent: string;
  keycloak: string;
  realm: string;
  clientId: string;
  only: Set<string>;
  dryRun: boolean;
};

function parseArgs(argv: string[]): Args {
  const args: Args = {
    gateway: process.env.SEED_GATEWAY_URL ?? 'http://127.0.0.1:8080',
    agent: process.env.SEED_AGENT_URL ?? 'http://127.0.0.1:8090',
    keycloak: process.env.SEED_KEYCLOAK_URL ?? 'http://127.0.0.1:8082',
    realm: process.env.SEED_REALM ?? 'enterprise',
    clientId: process.env.SEED_CLIENT_ID ?? 'eap-webui',
    only: new Set(),
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--gateway') { args.gateway = value ?? args.gateway; i += 1; }
    else if (flag === '--agent') { args.agent = value ?? args.agent; i += 1; }
    else if (flag === '--keycloak') { args.keycloak = value ?? args.keycloak; i += 1; }
    else if (flag === '--only') { args.only = new Set((value ?? '').split(',').map((v) => v.trim()).filter(Boolean)); i += 1; }
    else if (flag === '--dry-run') { args.dryRun = true; }
    else if (flag === '--help' || flag === '-h') {
      console.log('用法：npx tsx scripts/seed-demo-data.ts [--only users,knowledge,library,workflows,templates,sessions] [--dry-run]');
      process.exit(0);
    }
  }
  return args;
}

/** 解析 .env 文本（忽略注释、空行、行尾注释）。 */
function parseEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const index = line.indexOf('=');
    const key = line.slice(0, index).trim();
    let value = line.slice(index + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/** 把 .env 里的键补进 process.env（已存在的优先）。必须在 import 平台配置之前调用。 */
function loadEnv(): void {
  for (const file of [resolve(ROOT, '.env'), resolve(ROOT, 'deploy/compose/.env')]) {
    for (const [key, value] of Object.entries(parseEnvFile(file))) {
      if (process.env[key] === undefined) process.env[key] = value;
    }
  }
}

/* ────────────────────────────── 1. 令牌 ────────────────────────────── */

const tokenCache = new Map<string, string>();

/**
 * 用 Keycloak 的 direct grant 取用户令牌。
 *
 * 为什么不用 dev-token：生产模式下 AUTH_DEV_MODE=false，那个端点是关的；
 * direct grant 走的是真实 OIDC，令牌与真人登录签发的完全同构（能过 JWKS 校验、
 * 能过撤权判定），播种出来的数据与真人操作产生的没有区别。
 */
async function tokenFor(username: string, keycloakUrl: string, realm: string, clientId: string): Promise<string> {
  const cached = tokenCache.get(username);
  if (cached) return cached;
  const { requiredPasswordFor } = await import('./demo-credentials.mjs');
  const password = requiredPasswordFor(username);
  const body = new URLSearchParams({
    grant_type: 'password',
    client_id: clientId,
    username,
    password,
  });
  const response = await fetch(`${keycloakUrl}/realms/${realm}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
  const payload = await response.json().catch(() => ({})) as { access_token?: string; error?: string; error_description?: string };
  if (!response.ok || !payload.access_token) {
    throw new Error(`取 ${username} 的令牌失败：${payload.error_description ?? payload.error ?? response.status}`);
  }
  tokenCache.set(username, payload.access_token);
  return payload.access_token;
}

/** 解出 JWT 载荷（只取需要的字段，不验签 —— 令牌是刚拿到的）。 */
function jwtClaims(token: string): Record<string, unknown> {
  const payload = token.split('.')[1] ?? '';
  const padded = payload + '='.repeat((4 - (payload.length % 4)) % 4);
  return JSON.parse(Buffer.from(padded, 'base64url').toString('utf8'));
}

/* ────────────────────────────── 2. HTTP 助手 ────────────────────────────── */

type ApiOptions = {
  method?: string;
  token?: string;
  body?: unknown;
  /** 原始正文（文件上传用）—— 与 body 二选一。 */
  binary?: Buffer | string;
  contentType?: string;
  raw?: boolean;
};

async function api(base: string, path: string, options: ApiOptions = {}): Promise<any> {
  const headers: Record<string, string> = {};
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  let payload: string | undefined;
  if (options.binary !== undefined) {
    headers['content-type'] = options.contentType ?? 'application/octet-stream';
    payload = typeof options.binary === 'string' ? options.binary : options.binary.toString('utf8');
  } else if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(options.body);
  }
  const response = await fetch(`${base}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: payload,
  });
  const text = await response.text();
  const parsed = text ? JSON.parse(text) : undefined;
  if (!response.ok) {
    const message = (parsed as { message?: string; error?: string } | undefined)?.message
      ?? (parsed as { error?: string } | undefined)?.error
      ?? text.slice(0, 200);
    throw new Error(`${options.method ?? 'GET'} ${path} → HTTP ${response.status}：${message}`);
  }
  return options.raw ? text : parsed;
}

/* ────────────────────────────── 3. 播种器 ────────────────────────────── */

type Report = { created: number; skipped: number; notes: string[] };

function newReport(): Report {
  return { created: 0, skipped: 0, notes: [] };
}

function note(report: Report, message: string): void {
  report.notes.push(message);
  console.log(`    · ${message}`);
}

/** 演示用户 —— 覆盖不同角色、部门、密级。 */
const USERS = [
  { username: 'demo-finance-a', firstName: '张', lastName: '会计', email: 'demo-finance-a@example.com', role: 'employee', deptId: 'dept-finance', sensitivity: 'internal' },
  { username: 'demo-hr-b', firstName: '李', lastName: '人事', email: 'demo-hr-b@example.com', role: 'employee', deptId: 'dept-hr', sensitivity: 'confidential' },
  { username: 'demo-sales-c', firstName: '王', lastName: '销售', email: 'demo-sales-c@example.com', role: 'employee', deptId: 'dept-sales', sensitivity: 'public' },
  { username: 'demo-legal-d', firstName: '赵', lastName: '法务', email: 'demo-legal-d@example.com', role: 'manager', deptId: 'dept-legal', sensitivity: 'confidential' },
  { username: 'demo-eng-e', firstName: '孙', lastName: '工程师', email: 'demo-eng-e@example.com', role: 'employee', deptId: 'dept-eng', sensitivity: 'internal' },
];

const KNOWLEDGE_DOCS = [
  { title: '差旅费管理办法（2026 修订）', deptId: 'dept-general', sensitivity: 'internal', content: '一、住宿标准：一线城市每晚 600 元，二线城市 450 元，其他城市 350 元。\n二、餐补：按出差自然日计算，每人每天 100 元。\n三、市内交通：单次 30 元以内凭票报销。\n四、超标部分由本人承担，特殊情况需部门主管书面批准。' },
  { title: '员工手册：入职与考勤', deptId: 'dept-general', sensitivity: 'public', content: '入职当日请到前台领取工牌并在 IT 系统开通账号。\n考勤以打卡记录为准，忘记打卡的当日补卡一次，逾期不予受理。\n弹性工作时间为 09:00–10:00、18:00–19:00 打卡，其余时间自行安排。' },
  { title: '薪酬结构与调薪规则（机密）', deptId: 'dept-hr', sensitivity: 'confidential', content: '薪酬由基本工资、岗位工资、绩效奖金与年度调薪构成。\n调薪每年一次，参考绩效等级与市场分位值。\n本文件仅限 HR 与直属主管查阅，不得转发。' },
  { title: '销售合同模板与条款要点', deptId: 'dept-sales', sensitivity: 'internal', content: '标准合同包含：服务范围、交付期限、验收标准、付款节奏（3-4-3）、保密与违约。\n非标条款必须经法务会签后方可对外签署。' },
  { title: '信息安全规范：数据分级与外发', deptId: 'dept-legal', sensitivity: 'confidential', content: '数据分为公开、内部、机密三级。\n内部及以上数据禁止通过个人邮箱、公开网盘外发。\n机密数据的导出需部门负责人与安全负责人双签，并保留审计记录。' },
  { title: '报销单填写指引', deptId: 'dept-general', sensitivity: 'public', content: '报销单需附：发票原件、行程单、事由说明三样。\n电子发票请同时上传 PDF 原件。\n每月 25 日前提交，跨月的可在下月 5 日前补交。' },
  { title: '各部门年度预算与执行率', deptId: 'dept-finance', sensitivity: 'internal', content: '财务部：执行率 62%；销售部：78%；技术部：55%；法务部：41%。\n超出 80% 的部门需提交追加预算说明，经 CFO 审批。' },
];

const LIBRARY_ITEMS = [
  { space: 'personal', name: '季度汇报提纲.md', kind: 'file', content: '# 季度汇报提纲\n\n1. 本季完成的关键事项\n2. 未完成项与原因\n3. 下季计划\n4. 需要协同的事项\n', mimeType: 'text/markdown', sensitivity: 'internal' },
  { space: 'personal', name: '会议纪要 2026-12-10.md', kind: 'file', content: '# 会议纪要\n\n- 确认资料空间一期范围\n- 明确容量按空间与租户两层\n- 下周演示\n', mimeType: 'text/markdown', sensitivity: 'internal' },
  { space: 'personal', name: '常用链接', kind: 'link', url: 'https://example.com/platform/docs', sensitivity: 'public' },
  // 团队空间：落在**调用者自己的部门**（部门由令牌决定，写别人部门会被 403）
  { space: 'team', name: '部门模板：合同评审', kind: 'file', content: '# 合同评审要点\n\n- 范围与验收\n- 付款节奏\n- 违约与保密\n', mimeType: 'text/markdown', sensitivity: 'internal' },
  { space: 'team', name: '部门公告', kind: 'link', url: 'https://example.com/dept/announce', sensitivity: 'public' },
];

const SESSIONS = [
  {
    title: '差旅报销标准是多少？',
    messages: [
      { role: 'user', content: '出差到二线城市，住宿和餐补分别能报多少？' },
      { role: 'assistant', content: '按《差旅费管理办法（2026 修订）》：二线城市住宿每晚 450 元，餐补每人每天 100 元。市内交通单次 30 元以内凭票报销，超标部分需主管书面批准。' },
      { role: 'user', content: '那出差三天大概需要提交多少预算？' },
      { role: 'assistant', content: '按上述标准，三天住宿约 1350 元、餐补 300 元、交通按实报销，合计约 1650 元起。' },
    ],
  },
  {
    title: '知识库里有哪些保密资料？',
    messages: [
      { role: 'user', content: '帮我找一下跟信息安全相关的文档。' },
      { role: 'assistant', content: '检索到《信息安全规范：数据分级与外发》（机密，法务部）与《薪酬结构与调薪规则（机密）》（HR 部）。按你的数据密级权限，只能看到第一篇的摘要。' },
      { role: 'user', content: '第一条讲了什么？' },
      { role: 'assistant', content: '数据分公开、内部、机密三级；内部及以上禁止通过个人邮箱或公开网盘外发；机密数据导出需双签并留审计。' },
    ],
  },
  {
    title: '工作流发布需要谁审批？',
    messages: [
      { role: 'user', content: '工作流从草稿到发布要走哪些步骤？' },
      { role: 'assistant', content: '草稿 → 校验 → 提交评审 → 评审通过 → 发布。评审需要具备审批权限的角色，发布后版本不可变，再改动会生成新的草稿版本。' },
    ],
  },
  {
    title: '预算超了怎么办',
    messages: [
      { role: 'user', content: '我们部门预算执行到 90% 了，还能继续申请吗？' },
      { role: 'assistant', content: '按《各部门年度预算与执行率》，超过 80% 的部门需提交追加预算说明并由 CFO 审批，审批通过后才能继续支出。' },
      { role: 'user', content: '追加说明要写什么？' },
      { role: 'assistant', content: '说明应包含：超支原因、剩余需求、必要性与时间窗、压缩方案，以及不追加的后果。' },
    ],
  },
  {
    title: '新建工作流草稿',
    messages: [
      { role: 'user', content: '帮我起一个合同评审工作流的草稿结构。' },
      { role: 'assistant', content: '建议节点：输入（合同要素）→ 人工审核（法务会签）→ 输出（评审结论）。输入字段用 title、amount、counterparty；审核节点把标题与摘要填好，输出字段用 decision 与 notes。' },
    ],
  },
];

/* ────────────────────────────── 4. 各播种步骤 ────────────────────────────── */

async function seedUsers(ctx: SeedContext): Promise<void> {
  const report = ctx.report;
  console.log('\n▸ 用户');
  const existing = await api(ctx.args.gateway, '/v1/admin/users', { token: ctx.adminToken }) as { data: { username: string }[] };
  const known = new Set((existing.data ?? []).map((user) => user.username));

  for (const user of USERS) {
    if (known.has(user.username)) {
      report.skipped += 1;
      note(report, `${user.username} 已存在，跳过`);
      continue;
    }
    if (ctx.args.dryRun) {
      report.skipped += 1;
      note(report, `[dry-run] 将创建 ${user.username}（${user.role} / ${user.deptId} / ${user.sensitivity}）`);
      continue;
    }
    await api(ctx.args.gateway, '/v1/admin/users', {
      method: 'POST',
      token: ctx.adminToken,
      body: { ...user, tenantId: ctx.tenantId },
    });
    report.created += 1;
    note(report, `创建 ${user.username}（${user.role} / ${user.deptId} / ${user.sensitivity}）`);
  }
}

async function seedKnowledge(ctx: SeedContext): Promise<void> {
  const report = ctx.report;
  console.log('\n▸ 知识库文档（走真实审批流：提交 → 审批 → 落库）');
  const listed = await api(ctx.args.gateway, '/v1/knowledge/docs', { token: ctx.adminToken }) as { data: { title: string }[] };
  const known = new Set((listed.data ?? []).map((doc) => doc.title));

  for (const doc of KNOWLEDGE_DOCS) {
    if (known.has(doc.title)) {
      report.skipped += 1;
      note(report, `「${doc.title}」已存在，跳过`);
      continue;
    }
    if (ctx.args.dryRun) {
      report.skipped += 1;
      note(report, `[dry-run] 将写入「${doc.title}」`);
      continue;
    }
    const submitted = await api(ctx.args.gateway, '/v1/knowledge/docs', {
      method: 'POST',
      token: ctx.adminToken,
      body: doc,
    }) as { data?: { approvalId?: string } };
    const approvalId = submitted.data?.approvalId;
    if (!approvalId) {
      report.skipped += 1;
      note(report, `「${doc.title}」未返回审批单号，需人工确认`);
      continue;
    }
    // 提交者是租户管理员 → 审批必须换人（自批会被 403 拒）
    await api(ctx.args.gateway, `/v1/admin/approvals/${encodeURIComponent(approvalId)}/decide`, {
      method: 'POST',
      token: ctx.platformAdminToken,
      body: { decision: 'approved', comment: '演示数据播种：自动通过' },
    });
    report.created += 1;
    note(report, `写入「${doc.title}」（${doc.sensitivity} / ${doc.deptId}）并完成审批`);
  }
}

async function seedLibrary(ctx: SeedContext): Promise<void> {
  const report = ctx.report;
  console.log('\n▸ 资料空间');
  const listed = await api(ctx.args.gateway, '/v1/library/items', { token: ctx.demoToken }) as { data: { name: string }[] };
  const known = new Set((listed.data ?? []).map((item) => item.name));

  for (const item of LIBRARY_ITEMS) {
    if (known.has(item.name)) {
      report.skipped += 1;
      note(report, `「${item.name}」已存在，跳过`);
      continue;
    }
    if (ctx.args.dryRun) {
      report.skipped += 1;
      note(report, `[dry-run] 将创建资料「${item.name}」`);
      continue;
    }
    const query = new URLSearchParams({
      name: item.name,
      space: item.space,
      sensitivity: item.sensitivity,
    });
    if (item.space === 'team') query.set('spaceId', ctx.demoDeptId);
    if (item.kind === 'link') {
      await api(ctx.args.gateway, '/v1/library/items', {
        method: 'POST',
        token: ctx.demoToken,
        body: { kind: 'link', name: item.name, space: item.space, spaceId: ctx.demoDeptId, url: item.url, sensitivity: item.sensitivity },
      });
    } else {
      await api(ctx.args.gateway, `/v1/library/files?${query}`, {
        method: 'POST',
        token: ctx.demoToken,
        binary: item.content ?? '',
        contentType: 'application/octet-stream',
      });
    }
    report.created += 1;
    note(report, `创建资料「${item.name}」（${item.space}）`);
  }
}

/** 工作流定义 —— 全部用不依赖模型的节点：input → approval → output。 */
function workflowDefinition(reviewTitle: string, summary: string): unknown {
  return {
    // schemaVersion 管定义结构、implVersion 管单节点执行语义 —— 两者都要给。
    schemaVersion: 1,
    // 审批等待时限拉到平台上限（15 分钟）：演示里的「运行挂起」要能真的挂着，
    // 默认 5 分钟一到就变成 approval_timeout 失败态，挂起演示就没了。
    limits: { timeoutMs: 3_600_000, approvalTimeoutMs: 900_000 },
    nodes: [
      { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
      {
        id: 'review',
        type: 'approval',
        implVersion: 1,
        // approval 节点没有内置输出字段，要让下游引用它就得自己声明 outputSchema。
        outputSchema: { type: 'object', properties: { approved: { type: 'boolean' }, approvalId: { type: 'string' } } },
        config: { title: reviewTitle, description: '请确认后继续执行', summary },
      },
      // 人工审核节点的输出是 approved / approvalId / decidedBy / decidedAt。
      { id: 'done', type: 'output', implVersion: 1, config: { fields: { approved: { $ref: 'nodes.review.output.approved' }, approvalId: { $ref: 'nodes.review.output.approvalId' } } } },
    ],
    edges: [
      { id: 'edge-start-review', source: 'start', target: 'review' },
      { id: 'edge-review-done', source: 'review', target: 'done' },
    ],
  };
}

type WorkflowPlan = {
  name: string;
  description: string;
  visibility: 'private' | 'department' | 'tenant';
  /** 简单流程的人工审核节点标题（复杂流程用 definition 自己带）。 */
  reviewTitle?: string;
  summary?: string;
  /** 归属部门（省略 = 用创建者自己的部门）。 */
  deptId?: string;
  /** 作者：demo = 普通员工（只能走评审发布）；admin = 管理员（可走直接发布）。 */
  author?: 'demo' | 'admin';
  /** 发布路径：review = 评审通过即发布；direct = 作者直接发布。 */
  publish?: 'review' | 'direct';
  /** 复杂流程直接给定义；简单流程用 reviewTitle/summary 现搭。 */
  definition?: unknown;
  /**
   * 每次运行用的输入；多项 = 多次运行（同一流程跑出不同分支/不同结果）。
   * 省略时用 `{ title: 流程名, amount: 1200 }` 这一份默认输入。
   */
  inputs?: Record<string, unknown>[];
  /** 走到哪一步：draft / in_review / rejected / published / running / completed */
  stage: 'draft' | 'in_review' | 'rejected' | 'published' | 'running' | 'completed';
};

/**
 * 复杂工作流定义 —— 覆盖知识检索、条件分支、工具节点、多级审批与 Agent。
 *
 * 关键点：
 * - **分支用边上的 `branch` 标记**表达（条件节点 true/false，审核节点 approved/rejected）；
 *   审核节点一旦带分支标记，就必须同时给出两条分支，且要返回布尔型 `output.approved`。
 * - **引用只有两种**：`input.<字段>` 与 `nodes.<节点>.output.<字段>`（受限引用）。
 * - 条件节点的输出没有内置字段，审核节点也没有 —— 要让下游引用就得自己声明 `outputSchema`。
 */

/** 合同评审：知识检索 → 金额条件分流 → 超阈值加一道法务会签。 */
function contractReviewDefinition(): unknown {
  return {
    schemaVersion: 1,
    // 输入节点的表单字段必须在顶层 inputSchema 里声明 —— 否则保存时
    // 就报「输入表单字段未在 inputSchema 中声明」。
    inputSchema: {
      type: 'object',
      properties: { title: { type: 'string' }, amount: { type: 'number' } },
      required: ['title', 'amount'],
    },
    nodes: [
      { id: 'start', type: 'input', implVersion: 1, config: { fields: ['title', 'amount'] } },
      { id: 'search', type: 'knowledge', implVersion: 1, config: { query: { $ref: 'input.title' }, topK: 3 } },
      { id: 'gate', type: 'condition', implVersion: 1, config: { condition: { left: { $ref: 'input.amount' }, operator: 'gt', right: 100000 } } },
      // 超阈值才走会签：小额合同直接落到输出节点。
      {
        id: 'legal',
        type: 'approval',
        implVersion: 1,
        outputSchema: { type: 'object', properties: { approved: { type: 'boolean' }, approvalId: { type: 'string' } } },
        config: { title: '法务会签', description: '金额超阈值，需要法务确认', summary: '合同金额超过 10 万，请法务会签。' },
      },
      { id: 'done', type: 'output', implVersion: 1, config: { fields: { 结论: '评审完成', 金额: { $ref: 'input.amount' }, 检索摘要: { $ref: 'nodes.search.output.text' } } } },
    ],
    edges: [
      { id: 'e-start-search', source: 'start', target: 'search' },
      { id: 'e-search-gate', source: 'search', target: 'gate' },
      { id: 'e-gate-legal', source: 'gate', target: 'legal', branch: 'true' },
      { id: 'e-legal-done', source: 'legal', target: 'done' },
      { id: 'e-gate-done', source: 'gate', target: 'done', branch: 'false' },
    ],
  };
}

/** 费用报销全流程：写工具（自带审批）→ 主管审核 → 输出工具结果。 */
function expenseFlowDefinition(): unknown {
  return {
    schemaVersion: 1,
    inputSchema: {
      type: 'object',
      properties: { title: { type: 'string' }, amount: { type: 'number' } },
      required: ['title', 'amount'],
    },
    nodes: [
      { id: 'start', type: 'input', implVersion: 1, config: { fields: ['title', 'amount'] } },
      {
        id: 'submit',
        type: 'tool',
        implVersion: 1,
        // 写工具的关键参数不能缺：显式声明必填引用，取不到值就直接失败，
        // 而不是把残缺参数照样提交给外部系统。
        requiredRefs: ['input.title', 'input.amount'],
        config: {
          serverId: 'business',
          tool: 'business.write.submit_expense',
          args: { title: { $ref: 'input.title' }, amount: { $ref: 'input.amount' } },
        },
      },
      {
        id: 'lead',
        type: 'approval',
        implVersion: 1,
        outputSchema: { type: 'object', properties: { approved: { type: 'boolean' }, approvalId: { type: 'string' } } },
        config: { title: '主管审批报销单', description: '核对金额与事由', summary: '报销单已生成，请审批。' },
      },
      { id: 'done', type: 'output', implVersion: 1, config: { fields: { 结果: { $ref: 'nodes.submit.output.content' }, 通过: { $ref: 'nodes.lead.output.approved' } } } },
    ],
    edges: [
      { id: 'e-start-submit', source: 'start', target: 'submit' },
      { id: 'e-submit-lead', source: 'submit', target: 'lead' },
      { id: 'e-lead-done', source: 'lead', target: 'done' },
    ],
  };
}

/** 知识问答：检索 → 模型作答 → 输出。 */
function knowledgeQaDefinition(): unknown {
  return {
    schemaVersion: 1,
    inputSchema: {
      type: 'object',
      properties: { question: { type: 'string' } },
      required: ['question'],
    },
    nodes: [
      { id: 'start', type: 'input', implVersion: 1, config: { fields: ['question'] } },
      { id: 'search', type: 'knowledge', implVersion: 1, config: { query: { $ref: 'input.question' }, topK: 5 } },
      {
        id: 'ask',
        type: 'llm',
        implVersion: 1,
        config: {
          model: 'smart-model',
          systemPrompt: '你是企业制度助手。只依据检索到的资料回答；资料不足就明说不知道。',
          userPrompt: [{ $ref: 'nodes.search.output.text' }],
          maxOutputTokens: 512,
        },
      },
      { id: 'done', type: 'output', implVersion: 1, config: { fields: { 回答: { $ref: 'nodes.ask.output.text' } } } },
    ],
    edges: [
      { id: 'e-start-search', source: 'start', target: 'search' },
      { id: 'e-search-ask', source: 'search', target: 'ask' },
      { id: 'e-ask-done', source: 'ask', target: 'done' },
    ],
  };
}

/** 多级审批：部门主管 → 财务复核 → 输出。 */
function multiApprovalDefinition(): unknown {
  const approval = (id: string, title: string, summary: string) => ({
    id,
    type: 'approval',
    implVersion: 1,
    outputSchema: { type: 'object', properties: { approved: { type: 'boolean' }, approvalId: { type: 'string' } } },
    config: { title, description: '请确认后继续', summary },
  });
  return {
    schemaVersion: 1,
    inputSchema: {
      type: 'object',
      properties: { title: { type: 'string' } },
      required: ['title'],
    },
    nodes: [
      { id: 'start', type: 'input', implVersion: 1, config: { fields: ['title'] } },
      approval('lead', '部门主管审批', '先由部门主管确认事项。'),
      approval('finance', '财务复核', '再由财务复核金额与预算。'),
      { id: 'done', type: 'output', implVersion: 1, config: { fields: { 结论: { $ref: 'nodes.finance.output.approved' } } } },
    ],
    edges: [
      { id: 'e-start-lead', source: 'start', target: 'lead' },
      { id: 'e-lead-finance', source: 'lead', target: 'finance' },
      { id: 'e-finance-done', source: 'finance', target: 'done' },
    ],
  };
}

/** Agent 自主处理：只允许调用只读工具。 */
function agentWorkerDefinition(): unknown {
  return {
    schemaVersion: 1,
    inputSchema: {
      type: 'object',
      properties: { task: { type: 'string' } },
      required: ['task'],
    },
    nodes: [
      { id: 'start', type: 'input', implVersion: 1, config: { fields: ['task'] } },
      {
        id: 'worker',
        type: 'agent',
        implVersion: 1,
        config: {
          model: 'smart-model',
          instruction: '请查询当前待办事项，按紧急程度给出结论与建议。最多调用一次查询工具，拿到结果后必须直接给出最终结论，不要重复查询。',
          maxIterations: 5,
          // allowedTools 用 serverId/tool 格式，与服务端资源口径一致 ——
          // 工具名本身已经带服务前缀（business.query_todo），所以这里是
          // business/business.query_todo。
          allowedTools: ['business/business.query_todo'],
        },
      },
      { id: 'done', type: 'output', implVersion: 1, config: { fields: { 结论: { $ref: 'nodes.worker.output.content' } } } },
    ],
    edges: [
      { id: 'e-start-worker', source: 'start', target: 'worker' },
      { id: 'e-worker-done', source: 'worker', target: 'done' },
    ],
  };
}

const WORKFLOWS: WorkflowPlan[] = [
  { name: '演示·合同评审（草稿）', description: '走「人工审核」节点；当前停在草稿，等你补充槽位。', visibility: 'private', reviewTitle: '合同评审确认', summary: '请确认合同要素是否完整。', stage: 'draft' },
  { name: '演示·费用报销（评审中）', description: '已提交评审，等待审批人处理。', visibility: 'department', reviewTitle: '费用报销审批', summary: '金额与事由如下，请审批。', stage: 'in_review' },
  { name: '演示·预算追加（评审驳回）', description: '评审被驳回，演示 rejected 状态与再次提交。', visibility: 'department', reviewTitle: '预算追加审批', summary: '超支原因与压缩方案。', stage: 'rejected' },
  { name: '演示·合同评审（已发布）', description: '管理员直接发布，未运行，展示 published 态。', visibility: 'tenant', reviewTitle: '合同评审确认', summary: '请确认合同要素是否完整。', stage: 'published', author: 'admin', publish: 'direct' },
  { name: '演示·费用报销（运行挂起）', description: '已发布并运行，停在人工审核节点等待处理。', visibility: 'department', reviewTitle: '费用报销审批', summary: '金额与事由如下，请审批。', stage: 'running' },
  { name: '演示·预算追加（运行完成）', description: '已发布、已运行、审批通过并跑完，展示 completed 态。', visibility: 'tenant', reviewTitle: '预算追加审批', summary: '超支原因与压缩方案。', stage: 'completed' },

  // —— 复杂流程：知识检索 / 条件分支 / 工具节点 / 多级审批 / Agent ——
  {
    name: '演示·合同评审（知识检索 + 条件分支）',
    description: '检索合同要点 → 按金额条件分流 → 两条出口。不依赖模型，可直接跑。',
    visibility: 'tenant',
    definition: contractReviewDefinition(),
    // 三份输入 = 三次运行：一次 25 万走「法务会签」，两次小额跳过会签，
    // 两个分支出口在运行历史里都能看到。
    inputs: [
      { title: '2026 年度云资源采购框架合同', amount: 250000 },
      { title: '2026 年度办公耗材采购合同', amount: 80000 },
      { title: '2026 年度会议室设备采购合同', amount: 1200 },
    ],
    stage: 'completed',
  },
  {
    name: '演示·费用报销全流程（写工具 + 主管审核）',
    description: '调用受治理的写工具（自带审批）→ 主管审核 → 输出工具结果。两个审批点。',
    visibility: 'tenant',
    definition: expenseFlowDefinition(),
    inputs: [{ title: '客户现场差旅报销', amount: 8600 }],
    stage: 'completed',
  },
  {
    name: '演示·知识问答（检索 + 模型作答）',
    description: '检索企业知识库 → 模型依据检索结果作答 → 输出。需要模型凭证。',
    visibility: 'tenant',
    definition: knowledgeQaDefinition(),
    // 两个问题 = 两次模型作答，知识问答页有两条可翻的运行记录。
    inputs: [
      { question: '公司差旅住宿标准是多少？超标了怎么办？' },
      { question: '保密等级有哪些？申请机密资料要走什么流程？' },
    ],
    stage: 'completed',
  },
  {
    name: '演示·多级审批（主管 → 财务）',
    description: '两级人工审核串联，演示一次运行里产生两张审批单。',
    visibility: 'tenant',
    definition: multiApprovalDefinition(),
    inputs: [{ title: '2026 年度部门预算追加' }],
    stage: 'completed',
  },
  {
    name: '演示·Agent 自主处理（只读工具）',
    description: 'Agent 自主循环，只允许调用只读工具；需要模型凭证。',
    visibility: 'tenant',
    definition: agentWorkerDefinition(),
    inputs: [{ task: '看看我当前有哪些待办，并按紧急程度给建议' }],
    stage: 'completed',
  },
];

async function seedWorkflows(ctx: SeedContext): Promise<void> {
  const report = ctx.report;
  console.log('\n▸ 工作流（草稿 / 评审中 / 驳回 / 已发布 / 运行挂起 / 运行完成）');
  const listed = await api(ctx.args.agent, '/api/workflows?limit=100', { token: ctx.adminToken }) as { data: { id: string; name: string; currentDraftVersion?: number }[] };

  // —— 第一步：按**目标状态**分三类。
  //
  // 早期失败运行会留下「结构合法但流程没走完」的工作流（定义少了 approval 节点、
  // 版本停在 draft 却以为在评审中）—— 只看「有没有这个名字」会把半成品当成已完成。
  //
  // 「定义没问题、只是运行掉线」必须与「定义有问题」分开处理：
  // 挂起的运行等到审批超时会变成 failed，这时只需要补一次运行，
  // 不该把整个工作流删了重建 —— 重建会换工作流 ID，演示时已经打开的页面会指向一个不存在的流程。
  type PlanItem = { plan: WorkflowPlan; existing?: { id: string; name: string; currentDraftVersion?: number } };
  const toCreate: PlanItem[] = [];
  const toRun: PlanItem[] = [];
  for (const plan of WORKFLOWS) {
    const existing = (listed.data ?? []).find((workflow) => workflow.name === plan.name);
    if (!existing) {
      toCreate.push({ plan });
      continue;
    }
    if (await definitionMismatches(ctx, existing, plan)) {
      toCreate.push({ plan, existing });
      continue;
    }
    if (plan.stage === 'running' || plan.stage === 'completed') {
      toRun.push({ plan, existing });
      continue;
    }
    report.skipped += 1;
    note(report, `「${plan.name}」已是目标状态（${plan.stage}），跳过`);
  }

  // —— 第二步：重建前先取消这些工作流上**陈旧的非终态运行**。
  // 并发上限是每用户 3（WORKFLOW_CONCURRENCY_PER_USER），挂起的运行会占额度。
  for (const { existing } of toCreate) {
    if (!existing?.id) continue;
    await cancelStaleRuns(ctx, existing.id, existing.name);
  }

  // —— 第三步：新建或重建。
  for (const { plan, existing } of toCreate) {
    if (existing?.id) {
      if (!ctx.args.dryRun) {
        await api(ctx.args.agent, `/api/workflows/${encodeURIComponent(existing.id)}`, { method: 'DELETE', token: ctx.adminToken });
      }
      note(report, `「${plan.name}」定义或状态不符，删除重建`);
    }
    if (ctx.args.dryRun) {
      report.skipped += 1;
      note(report, `[dry-run] 将创建工作流「${plan.name}」（${plan.stage}）`);
      continue;
    }
    await createWorkflow(ctx, plan);
  }

  // —— 第四步：定义没问题的，只补运行。
  for (const { plan, existing } of toRun) {
    if (existing) await refreshRuns(ctx, plan, existing);
  }
}

/** 新建一个工作流：建 → 写草稿 → 校验 → 发布（评审或直发）→ 跑。 */
async function createWorkflow(ctx: SeedContext, plan: WorkflowPlan): Promise<void> {
  const report = ctx.report;
  // 作者决定身份：demo = 普通员工（只能走评审），admin = 管理员（可直接发布）
  const authorToken = plan.author === 'admin' ? ctx.adminToken : ctx.demoToken;
  const created = await api(ctx.args.agent, '/api/workflows', {
    method: 'POST',
    token: authorToken,
    body: { name: plan.name, description: plan.description, visibility: plan.visibility, deptId: plan.deptId ?? ctx.demoDeptId },
  }) as { id?: string; data?: { id?: string } };
  const id = created.id ?? created.data?.id;
  if (!id) {
    report.skipped += 1;
    note(report, `「${plan.name}」创建失败（未返回 ID）`);
    return;
  }
  const definition = plannedDefinition(plan);
  await api(ctx.args.agent, `/api/workflows/${encodeURIComponent(id)}/draft`, {
    method: 'PUT',
    token: authorToken,
    body: { definition, name: plan.name, description: plan.description, visibility: plan.visibility, deptId: plan.deptId ?? ctx.demoDeptId },
  });
  await api(ctx.args.agent, `/api/workflows/${encodeURIComponent(id)}/validate`, {
    method: 'POST',
    token: authorToken,
    body: { definition },
  });

  if (plan.stage === 'draft') {
    report.created += 1;
    note(report, `「${plan.name}」= 草稿`);
    return;
  }

  if (plan.publish === 'direct') {
    // 作者直接发布（只有管理员能发自己的草稿）—— 不经过评审。
    await api(ctx.args.agent, `/api/workflows/${encodeURIComponent(id)}/publish`, {
      method: 'POST',
      token: authorToken,
      body: {},
    });
    report.created += 1;
    note(report, `「${plan.name}」= 已发布（作者直接发布）`);
    return;
  }

  await api(ctx.args.agent, `/api/workflows/${encodeURIComponent(id)}/submit-review`, {
    method: 'POST',
    token: ctx.demoToken,
    body: {},
  });
  if (plan.stage === 'in_review') {
    report.created += 1;
    note(report, `「${plan.name}」= 评审中`);
    return;
  }

  const decision = plan.stage === 'rejected' ? 'rejected' : 'approved';
  await api(ctx.args.agent, `/api/workflows/${encodeURIComponent(id)}/review`, {
    method: 'POST',
    token: ctx.adminToken,
    body: { decision, comment: plan.stage === 'rejected' ? '演示数据播种：驳回以展示 rejected 态' : '演示数据播种：通过' },
  });
  if (plan.stage === 'rejected') {
    report.created += 1;
    note(report, `「${plan.name}」= 评审驳回`);
    return;
  }

  // 评审通过即发布（服务端在 review 里直接 publishWorkflowVersion）—— 不再多调一次 publish。
  if (plan.stage === 'published') {
    report.created += 1;
    note(report, `「${plan.name}」= 已发布`);
    return;
  }

  await runWorkflow(ctx, plan, id, plan.inputs ?? [{ title: plan.name, amount: 1200 }]);
}

/**
 * 定义没问题的流程，只补运行：
 * - running：挂起的运行等到审批超时后会变成 failed，这时再挂一次；
 * - completed：成功次数不够计划次数时补跑。
 */
async function refreshRuns(
  ctx: SeedContext,
  plan: WorkflowPlan,
  existing: { id: string; name: string },
): Promise<void> {
  const report = ctx.report;
  const runs = await listRuns(ctx, existing.id);
  const inputs = plan.inputs ?? [{ title: plan.name, amount: 1200 }];

  if (plan.stage === 'running') {
    if (runs.some((run) => run.status === 'waiting_approval')) {
      report.skipped += 1;
      note(report, `「${plan.name}」已有挂起的运行，跳过`);
      return;
    }
    await runWorkflow(ctx, plan, existing.id, [inputs[0]]);
    return;
  }

  const expected = inputs.length;
  const succeeded = runs.filter((run) => run.status === 'succeeded').length;
  if (succeeded >= expected) {
    report.skipped += 1;
    note(report, `「${plan.name}」已有 ${succeeded} 次成功运行，跳过`);
    return;
  }
  // 反复失败过就不再叠运行：演示数据不该无限堆积失败记录。
  if (runs.length >= expected + 2) {
    report.skipped += 1;
    note(report, `「${plan.name}」运行未成功过（${runs.length} 次），不再重试`);
    return;
  }
  await runWorkflow(ctx, plan, existing.id, inputs.slice(succeeded));
}

/** 按计划跑这个工作流：挂起（running）或一路跑到终态（completed）。 */
async function runWorkflow(
  ctx: SeedContext,
  plan: WorkflowPlan,
  workflowId: string,
  inputs: Record<string, unknown>[],
): Promise<void> {
  const report = ctx.report;
  if (plan.stage === 'running') {
    // 停在人工审核节点：等运行真的进入 waiting_approval 再收手，
    // 让界面上的「运行挂起」是真的挂着，而不是「刚好还没开始跑」。
    const runId = await startRun(ctx, workflowId, inputs[0]).catch((err: unknown) => {
      note(report, `启动运行失败：${String(err).slice(0, 160)}`);
      return '';
    });
    if (!runId) {
      report.skipped += 1;
      return;
    }
    const outcome = await driveRun(ctx, runId, { stopAtApproval: true });
    report.created += 1;
    note(report, `「${plan.name}」= 运行挂起（${outcome.status}）`);
    return;
  }

  // completed：每次输入跑一遍，逐张批准审批单，直到运行走到终态。
  let approvals = 0;
  let failed = 0;
  for (const input of inputs) {
    const runId = await startRun(ctx, workflowId, input).catch((err: unknown) => {
      note(report, `启动运行失败：${String(err).slice(0, 160)}`);
      return '';
    });
    if (!runId) {
      failed += 1;
      continue;
    }
    const outcome = await driveRun(ctx, runId, { stopAtApproval: false });
    approvals += outcome.approvals;
    if (outcome.status !== 'succeeded') failed += 1;
    note(report, `「${plan.name}」运行 ${runId.slice(0, 8)} → ${outcome.status}（审批 ${outcome.approvals} 张）`);
  }
  report.created += 1;
  if (failed > 0) {
    note(report, `「${plan.name}」= 有 ${failed} 次运行未成功（见上方明细）`);
  } else {
    note(report, `「${plan.name}」= 运行完成（${inputs.length} 次运行，${approvals} 张审批单）`);
  }
}

/** 取消某个工作流上陈旧的非终态运行（挂起的运行会占并发额度）。 */
async function cancelStaleRuns(ctx: SeedContext, workflowId: string, workflowName: string): Promise<void> {
  const runs = await listRuns(ctx, workflowId);
  for (const run of runs) {
    if (run.status !== 'waiting_approval' && run.status !== 'running' && run.status !== 'queued') continue;
    if (!ctx.args.dryRun) {
      await api(ctx.args.agent, `/api/workflow-runs/${encodeURIComponent(run.id)}/cancel`, { method: 'POST', token: ctx.demoToken, body: {} }).catch(() => undefined);
    }
    note(ctx.report, `取消「${workflowName}」的陈旧运行 ${run.id.slice(0, 8)}（${run.status}）`);
  }
}

/** 列出某个工作流的运行。 */
async function listRuns(
  ctx: SeedContext,
  workflowId: string,
): Promise<{ id: string; status: string }[]> {
  const runs = await api(ctx.args.agent, `/api/workflow-runs?workflowId=${encodeURIComponent(workflowId)}&limit=20`, { token: ctx.adminToken }) as { data?: { id: string; status: string }[] };
  return runs.data ?? [];
}

/** 计划里的工作流定义（复杂流程自带，简单流程现搭）。 */
function plannedDefinition(plan: WorkflowPlan): unknown {
  return plan.definition ?? workflowDefinition(plan.reviewTitle ?? '人工审核', plan.summary ?? '');
}

/** 键序无关的 JSON 规范化（与服务端 checksum 口径一致）。 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(',')}}`;
  }
  return 'null';
}

/** 运行的终态 —— 到了这里就不再往前推进了。 */
const TERMINAL_RUN_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'interrupted']);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

/** 启动一次运行，返回运行 ID。 */
async function startRun(
  ctx: SeedContext,
  workflowId: string,
  input: Record<string, unknown>,
): Promise<string> {
  const created = await api(ctx.args.agent, `/api/workflows/${encodeURIComponent(workflowId)}/runs`, {
    method: 'POST',
    token: ctx.demoToken,
    body: { input },
  }) as { id?: string; data?: { id?: string } };
  const runId = created.id ?? created.data?.id;
  if (!runId) throw new Error(`启动运行失败：未返回运行 ID（工作流 ${workflowId}）`);
  return runId;
}

/**
 * 把一次运行推到终态：遇到审批单就自动批准，再**以发起人身份**恢复运行。
 *
 * 一次运行可能产生**多张**审批单 —— 写工具节点自带确认、人工审核节点还能串联 ——
 * 所以这里必须循环：批完一张，等运行再挂起，再批下一张。
 * 只批一张就收工会把「多级审批」留在半路（运行永远停在 waiting_approval）。
 */
async function driveRun(
  ctx: SeedContext,
  runId: string,
  options: { stopAtApproval?: boolean } = {},
): Promise<{ status: string; approvals: number }> {
  const decided = new Set<string>();
  let approvals = 0;
  let status = 'queued';
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const run = await api(ctx.args.agent, `/api/workflow-runs/${encodeURIComponent(runId)}`, { token: ctx.demoToken }) as { data?: { status?: string } };
    status = run.data?.status ?? status;
    if (TERMINAL_RUN_STATUSES.has(status)) break;
    if (status === 'waiting_approval') {
      if (options.stopAtApproval) break;
      const approval = await findPendingApproval(ctx, runId, decided);
      if (!approval) {
        // 审批单还没落库（或刚被批掉还没恢复）—— 等一下再看。
        await sleep(400);
        continue;
      }
      decided.add(approval.id);
      await api(ctx.args.gateway, `/v1/admin/approvals/${encodeURIComponent(approval.id)}/decide`, {
        method: 'POST',
        token: ctx.platformAdminToken,
        body: { decision: 'approved', comment: '演示数据播种：自动通过' },
      });
      approvals += 1;
      // 恢复必须由**原发起人**发起：别人代跑等于绕过「不用审批人令牌代跑」。
      await api(ctx.args.agent, `/api/workflow-runs/${encodeURIComponent(runId)}/resume`, {
        method: 'POST',
        token: ctx.demoToken,
        body: {},
      });
      continue;
    }
    await sleep(400);
  }
  return { status, approvals };
}

/** 找出这次运行产生的待审批单（sessionId = 运行 ID）。 */
async function findPendingApproval(
  ctx: SeedContext,
  runId: string,
  exclude: Set<string>,
): Promise<{ id: string } | undefined> {
  const approvals = await api(ctx.args.gateway, '/v1/admin/approvals?status=pending&limit=50', { token: ctx.platformAdminToken }) as { data: { id: string; sessionId?: string }[] };
  // 工作流的审批单：sessionId = 运行 ID（agent-core 用 context.run.id 落单）
  return (approvals.data ?? []).find((item) => item.sessionId === runId && !exclude.has(item.id));
}

/**
 * 已有工作流的**定义与状态**是否与计划的目标不符。
 *
 * 早期失败运行会留下「结构合法但流程没走完」的工作流（例如定义少了
 * approval 节点，版本停在 draft 却以为在评审中）—— 只看「有没有这个名字」
 * 会把这些半成品当成已完成，所以要按**目标状态**逐项比对。
 *
 * 定义按**内容**比（键序无关的规范化 JSON），不只看节点数：
 * 改了提示词、加了必填引用这类改动，节点数不变但流程已经不是同一个了。
 */
async function definitionMismatches(
  ctx: SeedContext,
  workflow: { id: string; currentDraftVersion?: number },
  plan: { stage: string; name: string; definition?: unknown; reviewTitle?: string; summary?: string },
): Promise<boolean> {
  try {
    const version = await api(ctx.args.agent, `/api/workflows/${encodeURIComponent(workflow.id)}/versions/${workflow.currentDraftVersion ?? 1}`, { token: ctx.adminToken }) as { data?: { status?: string; definition?: unknown } };
    const status = version.data?.status;
    const expectedVersionStatus: Record<string, string> = {
      draft: 'draft', in_review: 'in_review', rejected: 'rejected', published: 'published', running: 'published', completed: 'published',
    };
    if (status !== expectedVersionStatus[plan.stage]) return true;
    // 服务端存的是「定义 + name」（见 agent-core 的 definition()），
    // 比对时要把 name 补上，否则每次都判成不一致（无限重建）。
    const planned = { ...(plannedDefinition(plan as WorkflowPlan) as Record<string, unknown>), name: plan.name };
    if (canonicalJson(version.data?.definition) !== canonicalJson(planned)) return true;
    return false;
  } catch {
    return true;
  }
}

/**
 * 模板计划 —— 每个模板从哪个**已发布**工作流派生、装到哪个名字。
 *
 * 模板的价值在于「流程结构可以带着走，租户资源不能」：模型、知识范围、逻辑工具
 * 在模板里一律抽成槽位，安装时由调用者绑定成自己有权用的资源。
 * 所以要做出**有槽位**的模板，源工作流必须真的用到模型或工具 ——
 * 只用 input/approval/output 的流程抽不出槽位，演示不出「安装时要选资源」这件事。
 */
const TEMPLATE_PLANS: {
  source: string;
  template: string;
  description: string;
  installed: string;
}[] = [
  {
    source: '演示·合同评审（已发布）',
    template: '演示模板·合同评审',
    description: '以「合同评审」工作流为源，可在别的租户/部门安装成副本。',
    installed: '演示·合同评审（模板安装）',
  },
  {
    source: '演示·合同评审（知识检索 + 条件分支）',
    template: '演示模板·合同评审（条件分支 + 法务会签）',
    description: '检索合同要点 → 按金额分流 → 超阈值加一道法务会签。装成副本后仍要绑定调用者自己的资源。',
    installed: '演示·合同评审（模板安装·条件分支）',
  },
  {
    source: '演示·费用报销全流程（写工具 + 主管审核）',
    template: '演示模板·费用报销（写工具 + 主管审核）',
    description: '写工具（自带确认）+ 主管审批 + 输出工具结果。含一个「逻辑工具」槽位。',
    installed: '演示·费用报销（模板安装·写工具）',
  },
  {
    source: '演示·知识问答（检索 + 模型作答）',
    template: '演示模板·知识问答（检索 + 模型作答）',
    description: '检索企业知识库 → 模型依据检索结果作答 → 输出。含一个「对话模型」槽位。',
    installed: '演示·知识问答（模板安装）',
  },
  {
    source: '演示·多级审批（主管 → 财务）',
    template: '演示模板·多级审批（主管 → 财务）',
    description: '两级人工审核串联，一次运行两张审批单。纯流程模板，没有资源槽位。',
    installed: '演示·多级审批（模板安装）',
  },
  {
    source: '演示·Agent 自主处理（只读工具）',
    template: '演示模板·Agent 自主处理（只读工具）',
    description: 'Agent 自主循环，只允许调用只读工具。含「对话模型」与「逻辑工具」两个槽位。',
    installed: '演示·Agent 自主处理（模板安装）',
  },
];

/**
 * 按模板的槽位，算出安装时要绑定的资源。
 *
 * 槽位只带类别与节点 id，**不带资源名**（模板是跨租户载体，资源名不能外泄），
 * 所以绑定值要从**源工作流的定义**里反查：
 * - `model` 槽 → LLM / Agent 节点的 `config.model`；
 * - `knowledge` 槽 → 知识节点的 `config.knowledgeScope`；
 * - `tool` 槽 → 工具节点的 `serverId/tool`；Agent 节点的 `allowedTools` 每个条目各成一个槽位，
 *   按出现顺序消耗。
 *
 * 反查出来的值必然是**源工作流本来就在用**的资源，也就是作者有权用的那些 ——
 * 安装时的二次校验（绑定值必须在安装者权限内）才拦得住越权安装。
 */
async function templateBindings(
  ctx: SeedContext,
  source: { id: string; currentDraftVersion?: number },
  slots: { name: string; kind: string; nodeIds?: string[] }[],
): Promise<{ slot: string; value: string }[]> {
  if (!slots.length) return [];
  const version = await api(
    ctx.args.agent,
    `/api/workflows/${encodeURIComponent(source.id)}/versions/${source.currentDraftVersion ?? 1}`,
    { token: ctx.adminToken },
  ) as { data?: { definition?: { nodes?: { id: string; type: string; config?: Record<string, unknown> }[] } } };
  const nodes = version.data?.definition?.nodes ?? [];
  // Agent 节点的多个 allowedTools 条目各成一个槽位，按出现顺序取。
  const agentCursor = new Map<string, number>();
  const bindings: { slot: string; value: string }[] = [];
  for (const slot of slots) {
    let value: string | undefined;
    for (const nodeId of slot.nodeIds ?? []) {
      const node = nodes.find((item) => item.id === nodeId);
      if (!node) continue;
      const config = node.config ?? {};
      if (slot.kind === 'model' && typeof config.model === 'string') value = config.model;
      if (slot.kind === 'knowledge' && typeof config.knowledgeScope === 'string') value = config.knowledgeScope;
      if (slot.kind === 'tool') {
        if (node.type === 'tool' && typeof config.serverId === 'string' && typeof config.tool === 'string') {
          value = `${config.serverId}/${config.tool}`;
        } else if (node.type === 'agent' && Array.isArray(config.allowedTools)) {
          const index = agentCursor.get(node.id) ?? 0;
          const entry = config.allowedTools[index];
          if (typeof entry === 'string') value = entry;
          agentCursor.set(node.id, index + 1);
        }
      }
      if (value) break;
    }
    if (!value) throw new Error(`模板槽位 ${slot.name} 找不到对应资源`);
    bindings.push({ slot: slot.name, value });
  }
  return bindings;
}

async function seedTemplates(ctx: SeedContext): Promise<void> {
  const report = ctx.report;
  console.log('\n▸ 工作流模板（含安装）');
  const workflows = await api(ctx.args.agent, '/api/workflows?limit=100', { token: ctx.adminToken }) as { data: { id: string; name: string; currentDraftVersion?: number }[] };
  const templates = await api(ctx.args.agent, '/api/workflow-templates?limit=100', { token: ctx.adminToken }) as { data: { id: string; name: string }[] };
  const known = new Set((templates.data ?? []).map((template) => template.name));
  const installedNames = new Set((workflows.data ?? []).map((workflow) => workflow.name));

  for (const plan of TEMPLATE_PLANS) {
    const source = (workflows.data ?? []).find((workflow) => workflow.name === plan.source);
    if (!source) {
      report.skipped += 1;
      note(report, `缺少可作为模板来源的已发布工作流「${plan.source}」，跳过`);
      continue;
    }

    let templateId = (templates.data ?? []).find((template) => template.name === plan.template)?.id;
    if (!templateId) {
      if (ctx.args.dryRun) {
        report.skipped += 1;
        note(report, `[dry-run] 将创建模板「${plan.template}」并安装`);
        continue;
      }
      const template = await api(ctx.args.agent, '/api/workflow-templates', {
        method: 'POST',
        token: ctx.adminToken,
        body: {
          name: plan.template,
          description: plan.description,
          scope: 'tenant',
          workflowId: source.id,
        },
      }) as { id?: string; data?: { id?: string } };
      templateId = template.id ?? template.data?.id;
      if (!templateId) {
        report.skipped += 1;
        note(report, `模板「${plan.template}」创建失败（未返回 ID）`);
        continue;
      }
      await api(ctx.args.agent, `/api/workflow-templates/${encodeURIComponent(templateId)}/publish`, {
        method: 'POST',
        token: ctx.adminToken,
        body: {},
      });
      report.created += 1;
      note(report, `创建并发布模板「${plan.template}」`);
    } else {
      report.skipped += 1;
      note(report, `「${plan.template}」已存在，跳过`);
    }

    if (installedNames.has(plan.installed)) {
      report.skipped += 1;
      note(report, `安装副本「${plan.installed}」已存在，跳过`);
      continue;
    }
    if (ctx.args.dryRun) {
      report.skipped += 1;
      note(report, `[dry-run] 将安装模板「${plan.template}」→ 生成「${plan.installed}」`);
      continue;
    }

    // 装副本：槽位按源工作流里**本来就在用的**资源绑定。
    const published = await api(ctx.args.agent, `/api/workflow-templates/${encodeURIComponent(templateId)}`, { token: ctx.adminToken }) as { data?: { versions?: { resourceSlots?: { name: string; kind: string; nodeIds?: string[] }[] }[] } };
    const slots = published.data?.versions?.find((item) => item.resourceSlots)?.resourceSlots ?? [];
    const bindings = await templateBindings(ctx, source, slots);
    await api(ctx.args.agent, `/api/workflow-templates/${encodeURIComponent(templateId)}/install`, {
      method: 'POST',
      token: ctx.adminToken,
      body: { bindings, name: plan.installed },
    }).catch((err: unknown) => {
      report.skipped += 1;
      note(report, `模板「${plan.template}」安装跳过：${String(err).slice(0, 140)}`);
    });
    report.created += 1;
    note(report, `安装模板「${plan.template}」→ 生成「${plan.installed}」草稿（绑定 ${bindings.length} 个槽位）`);
  }
}

async function seedSessions(ctx: SeedContext): Promise<void> {
  const report = ctx.report;
  console.log('\n▸ 工作任务（会话与消息）');
  if (ctx.args.dryRun) {
    report.skipped += SESSIONS.length;
    note(report, `[dry-run] 将写入 ${SESSIONS.length} 个会话`);
    return;
  }
  const { createMetadataStore } = await import('@eap/platform-core');
  const metadata = createMetadataStore();
  const existing = await metadata.listSessions(ctx.tenantId, ctx.demoUserId);
  // 早期版本把 userId 写成用户名，那些会话在界面上看不到 —— 一并清掉。
  for (const orphan of await metadata.listSessions(ctx.tenantId, 'eap-demo')) {
    await metadata.deleteSession(orphan.id);
    note(report, `清理孤儿会话「${orphan.title}」（userId 写成了用户名，界面看不到）`);
  }
  for (const session of SESSIONS) {
    const sameTitle = existing.filter((item) => item.title === session.title);
    if (sameTitle.length > 0) {
      // 同名只留最新的一条，其余删掉（重复播种不留垃圾）
      sameTitle.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      for (const stale of sameTitle.slice(1)) await metadata.deleteSession(stale.id);
      report.skipped += 1;
      note(report, `会话「${session.title}」已存在${sameTitle.length > 1 ? `（清理 ${sameTitle.length - 1} 条重复）` : ''}，跳过`);
      continue;
    }
    const id = `seed-session-${Math.random().toString(36).slice(2, 10)}`;
    const now = new Date().toISOString();
    await metadata.createSession({
      id,
      tenantId: ctx.tenantId,
      userId: ctx.demoUserId,
      title: session.title,
      createdAt: now,
      updatedAt: now,
    });
    let index = 0;
    for (const message of session.messages) {
      index += 1;
      await metadata.appendMessage({
        id: `${id}-m${index}`,
        sessionId: id,
        role: message.role as 'system' | 'user' | 'assistant' | 'tool',
        content: message.content,
        createdAt: new Date(Date.now() + index * 1000).toISOString(),
      });
    }
    report.created += 1;
    note(report, `会话「${session.title}」（${session.messages.length} 条消息）`);
  }
  await metadata.close();
}

/* ────────────────────────────── 5. 主流程 ────────────────────────────── */

type SeedContext = {
  args: Args;
  report: Report;
  /** 租户管理员（eap-admin）—— 用户管理、知识库写入、工作流评审。 */
  adminToken: string;
  /** 平台管理员（eap-ops）—— 审批单的**决定**（提交者不能自批）。 */
  platformAdminToken: string;
  /** 普通员工（eap-demo）—— 工作流的作者/运行者、资料空间的主人。 */
  demoToken: string;
  /** 演示员工的真实部门（从令牌里读，写团队空间要用它）。 */
  demoDeptId: string;
  tenantId: string;
  demoUserId: string;
};

const SECTIONS: Record<string, (ctx: SeedContext) => Promise<void>> = {
  users: seedUsers,
  knowledge: seedKnowledge,
  library: seedLibrary,
  workflows: seedWorkflows,
  templates: seedTemplates,
  sessions: seedSessions,
};

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  loadEnv();

  console.log(`播种目标：网关 ${args.gateway} · Agent ${args.agent} · Keycloak ${args.keycloak}`);
  if (args.dryRun) console.log('（dry-run：只报告将要做什么，不落数据）');

  const adminToken = await tokenFor('eap-admin', args.keycloak, args.realm, args.clientId);
  const platformAdminToken = await tokenFor('eap-ops', args.keycloak, args.realm, args.clientId);
  const demoToken = await tokenFor('eap-demo', args.keycloak, args.realm, args.clientId);
  const identity = await api(args.gateway, '/v1/auth/config', {}) as { defaultTenantId?: string };
  const tenantId = identity.defaultTenantId ?? process.env.EAP_DEFAULT_TENANT_ID ?? 't-default';
  // 会话的 userId 必须是 Keycloak subject（UUID）—— 列表按 identity.userId 过滤，
  // 写用户名的话会话建了也不会出现在界面里。
  const demoUserId = String(jwtClaims(demoToken).sub ?? 'eap-demo');

  const report = newReport();
  const demoDeptId = String(jwtClaims(demoToken).dept_id ?? 'dept-general');
  const ctx: SeedContext = { args, report, adminToken, platformAdminToken, demoToken, demoDeptId, tenantId, demoUserId };
  const wanted = args.only.size > 0 ? [...args.only] : Object.keys(SECTIONS);
  for (const name of wanted) {
    const section = SECTIONS[name];
    if (!section) {
      console.log(`\n▸ ${name}：未知分段，跳过`);
      continue;
    }
    await section(ctx);
  }

  console.log('\n══ 汇总 ══');
  console.log(`新建 ${report.created} 项 · 跳过 ${report.skipped} 项`);
  if (report.notes.length > 0) {
    console.log('明细：');
    for (const item of report.notes) console.log(`  - ${item}`);
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`播种失败：${message}`);
  process.exit(1);
});
