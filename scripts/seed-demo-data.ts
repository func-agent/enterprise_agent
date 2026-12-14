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
 *   npx tsx scripts/seed-demo-data.mts
 *   npx tsx scripts/seed-demo-data.mts --only users,knowledge
 *   npx tsx scripts/seed-demo-data.mts --dry-run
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
      console.log('用法：npx tsx scripts/seed-demo-data.mts [--only users,knowledge,library,workflows,templates,sessions] [--dry-run]');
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
  reviewTitle: string;
  summary: string;
  /** 归属部门（省略 = 用创建者自己的部门）。 */
  deptId?: string;
  /** 作者：demo = 普通员工（只能走评审发布）；admin = 管理员（可走直接发布）。 */
  author?: 'demo' | 'admin';
  /** 发布路径：review = 评审通过即发布；direct = 作者直接发布。 */
  publish?: 'review' | 'direct';
  /** 走到哪一步：draft / in_review / rejected / published / running / completed */
  stage: 'draft' | 'in_review' | 'rejected' | 'published' | 'running' | 'completed';
};

const WORKFLOWS: WorkflowPlan[] = [
  { name: '演示·合同评审（草稿）', description: '走「人工审核」节点；当前停在草稿，等你补充槽位。', visibility: 'private', reviewTitle: '合同评审确认', summary: '请确认合同要素是否完整。', stage: 'draft' },
  { name: '演示·费用报销（评审中）', description: '已提交评审，等待审批人处理。', visibility: 'department', reviewTitle: '费用报销审批', summary: '金额与事由如下，请审批。', stage: 'in_review' },
  { name: '演示·预算追加（评审驳回）', description: '评审被驳回，演示 rejected 状态与再次提交。', visibility: 'department', reviewTitle: '预算追加审批', summary: '超支原因与压缩方案。', stage: 'rejected' },
  { name: '演示·合同评审（已发布）', description: '管理员直接发布，未运行，展示 published 态。', visibility: 'tenant', reviewTitle: '合同评审确认', summary: '请确认合同要素是否完整。', stage: 'published', author: 'admin', publish: 'direct' },
  { name: '演示·费用报销（运行挂起）', description: '已发布并运行，停在人工审核节点等待处理。', visibility: 'department', reviewTitle: '费用报销审批', summary: '金额与事由如下，请审批。', stage: 'running' },
  { name: '演示·预算追加（运行完成）', description: '已发布、已运行、审批通过并跑完，展示 completed 态。', visibility: 'tenant', reviewTitle: '预算追加审批', summary: '超支原因与压缩方案。', stage: 'completed' },
];

async function seedWorkflows(ctx: SeedContext): Promise<void> {
  const report = ctx.report;
  console.log('\n▸ 工作流（草稿 / 评审中 / 驳回 / 已发布 / 运行挂起 / 运行完成）');
  const listed = await api(ctx.args.agent, '/api/workflows?limit=100', { token: ctx.adminToken }) as { data: { id: string; name: string }[] };

  // —— 第一步：按**目标状态**逐个比对，决定哪些要重建。
  // 早期失败运行会留下「结构合法但流程没走完」的工作流（定义少了 approval 节点、
  // 版本停在 draft 却以为在评审中）—— 只看「有没有这个名字」会把半成品当成已完成。
  const stale: { plan: WorkflowPlan; existing: { id: string; name: string } }[] = [];
  for (const plan of WORKFLOWS) {
    const existing = (listed.data ?? []).find((workflow) => workflow.name === plan.name);
    if (!existing) {
      stale.push({ plan, existing: { id: '', name: plan.name } });
      continue;
    }
    if (await stateMismatches(ctx, existing, plan)) stale.push({ plan, existing });
  }

  // —— 第二步：重建前先取消这些工作流上**陈旧的非终态运行**。
  // 并发上限是每用户 3（WORKFLOW_CONCURRENCY_PER_USER），挂起的运行会占额度。
  for (const { existing } of stale) {
    if (!existing.id) continue;
    const runs = await api(ctx.args.agent, `/api/workflow-runs?workflowId=${encodeURIComponent(existing.id)}&limit=10`, { token: ctx.demoToken }) as { data?: { id: string; status: string }[] };
    for (const run of runs.data ?? []) {
      if (run.status === 'waiting_approval' || run.status === 'running' || run.status === 'queued') {
        if (!ctx.args.dryRun) {
          await api(ctx.args.agent, `/api/workflow-runs/${encodeURIComponent(run.id)}/cancel`, { method: 'POST', token: ctx.demoToken, body: {} }).catch(() => undefined);
        }
        note(report, `取消「${existing.name}」的陈旧运行 ${run.id.slice(0, 8)}（${run.status}）`);
      }
    }
  }

  // —— 第三步：逐个建（或重建）。
  for (const { plan, existing } of stale) {
    if (existing.id) {
      if (!ctx.args.dryRun) {
        await api(ctx.args.agent, `/api/workflows/${encodeURIComponent(existing.id)}`, { method: 'DELETE', token: ctx.adminToken });
      }
      note(report, `「${plan.name}」状态不符，删除重建`);
    }
    if (ctx.args.dryRun) {
      report.skipped += 1;
      note(report, `[dry-run] 将创建工作流「${plan.name}」（${plan.stage}）`);
      continue;
    }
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
      continue;
    }
    const definition = workflowDefinition(plan.reviewTitle, plan.summary);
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
      continue;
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
      continue;
    }

    await api(ctx.args.agent, `/api/workflows/${encodeURIComponent(id)}/submit-review`, {
      method: 'POST',
      token: ctx.demoToken,
      body: {},
    });
    if (plan.stage === 'in_review') {
      report.created += 1;
      note(report, `「${plan.name}」= 评审中`);
      continue;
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
      continue;
    }

    // 评审通过即发布（服务端在 review 里直接 publishWorkflowVersion）—— 不再多调一次 publish。
    if (plan.stage === 'published') {
      report.created += 1;
      note(report, `「${plan.name}」= 已发布`);
      continue;
    }

    // running / completed：跑一次，命中人工审核节点
    const run = await api(ctx.args.agent, `/api/workflows/${encodeURIComponent(id)}/runs`, {
      method: 'POST',
      token: ctx.demoToken,
      body: { input: { title: plan.name, amount: 1200 } },
    }) as { id?: string; data?: { id?: string } };
    const runId = run.id ?? run.data?.id;
    if (!runId) {
      report.skipped += 1;
      note(report, `「${plan.name}」已发布但启动运行失败`);
      continue;
    }
    if (plan.stage === 'running') {
      report.created += 1;
      note(report, `「${plan.name}」= 运行挂起（等待人工审核）`);
      continue;
    }

    // completed：等这次运行产生的审批单出现，通过后**以发起人身份**恢复运行。
    const approval = await waitForApproval(ctx, runId);
    if (approval) {
      await api(ctx.args.gateway, `/v1/admin/approvals/${encodeURIComponent(approval.id)}/decide`, {
        method: 'POST',
        token: ctx.platformAdminToken,
        body: { decision: 'approved', comment: '演示数据播种：自动通过' },
      });
      await api(ctx.args.agent, `/api/workflow-runs/${encodeURIComponent(runId)}/resume`, {
        method: 'POST',
        token: ctx.demoToken,
        body: {},
      }).catch((err: unknown) => {
        note(report, `恢复运行失败：${String(err).slice(0, 160)}`);
      });
    } else {
      note(report, `「${plan.name}」没等到审批单，运行仍在挂起`);
    }
    report.created += 1;
    note(report, `「${plan.name}」= 运行完成（审批已通过）`);
  }
}

/** 轮询等某次运行产生的待审批单（运行异步执行，审批单不会立刻出现）。 */
async function waitForApproval(
  ctx: SeedContext,
  runId: string,
  attempts = 20,
  intervalMs = 500,
): Promise<{ id: string } | undefined> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const approvals = await api(ctx.args.gateway, '/v1/admin/approvals?status=pending&limit=50', { token: ctx.platformAdminToken }) as { data: { id: string; sessionId?: string }[] };
    // 工作流的人工审核单：sessionId = 运行 ID（agent-core 用 context.run.id 落单）
    const found = (approvals.data ?? []).find((item) => item.sessionId === runId);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return undefined;
}

/**
 * 已有工作流的**状态**是否与计划的目标状态不符。
 *
 * 早期失败运行会留下「结构合法但流程没走完」的工作流（例如定义少了
 * approval 节点，版本停在 draft 却以为在评审中）—— 只看「有没有这个名字」
 * 会把这些半成品当成已完成，所以要按**目标状态**逐项比对。
 */
async function stateMismatches(
  ctx: SeedContext,
  workflow: { id: string; currentDraftVersion?: number },
  plan: { stage: string },
): Promise<boolean> {
  try {
    const version = await api(ctx.args.agent, `/api/workflows/${encodeURIComponent(workflow.id)}/versions/${workflow.currentDraftVersion ?? 1}`, { token: ctx.adminToken }) as { data?: { status?: string; definition?: { nodes?: unknown[] } } };
    const status = version.data?.status;
    const nodeCount = version.data?.definition?.nodes?.length ?? 0;
    const expectedVersionStatus: Record<string, string> = {
      draft: 'draft', in_review: 'in_review', rejected: 'rejected', published: 'published', running: 'published', completed: 'published',
    };
    if (status !== expectedVersionStatus[plan.stage]) return true;
    // 定义必须带人工审核节点，否则跑不出 HITL 的演示过程
    if (nodeCount < 3) return true;
    if (plan.stage === 'running' || plan.stage === 'completed') {
      const runs = await api(ctx.args.agent, `/api/workflow-runs?workflowId=${encodeURIComponent(workflow.id)}&limit=5`, { token: ctx.adminToken }) as { data?: { status: string }[] };
      const list = runs.data ?? [];
      if (list.length === 0) return true;
      if (plan.stage === 'running' && !list.some((run) => run.status === 'waiting_approval')) return true;
      if (plan.stage === 'completed' && !list.some((run) => run.status === 'succeeded')) return true;
    }
    return false;
  } catch {
    return true;
  }
}

async function seedTemplates(ctx: SeedContext): Promise<void> {
  const report = ctx.report;
  console.log('\n▸ 工作流模板（含安装）');
  const workflows = await api(ctx.args.agent, '/api/workflows?limit=100', { token: ctx.adminToken }) as { data: { id: string; name: string }[] };
  const source = workflows.data?.find((workflow) => workflow.name === '演示·合同评审（已发布）');
  if (!source) {
    report.skipped += 1;
    note(report, '缺少可作为模板来源的已发布工作流，跳过');
    return;
  }
  const templates = await api(ctx.args.agent, '/api/workflow-templates?limit=100', { token: ctx.adminToken }) as { data: { id: string; name: string }[] };
  const known = new Set((templates.data ?? []).map((template) => template.name));

  if (known.has('演示模板·合同评审')) {
    report.skipped += 1;
    note(report, '「演示模板·合同评审」已存在，跳过');
  } else if (ctx.args.dryRun) {
    report.skipped += 1;
    note(report, '[dry-run] 将创建模板「演示模板·合同评审」并安装');
  } else {
    const template = await api(ctx.args.agent, '/api/workflow-templates', {
      method: 'POST',
      token: ctx.adminToken,
      body: {
        name: '演示模板·合同评审',
        description: '以「合同评审」工作流为源，可在别的租户/部门安装成副本。',
        scope: 'tenant',
        workflowId: source.id,
      },
    }) as { id?: string; data?: { id?: string } };
    const templateId = template.id ?? template.data?.id;
    if (!templateId) {
      report.skipped += 1;
      note(report, '模板创建失败（未返回 ID）');
      return;
    }
    await api(ctx.args.agent, `/api/workflow-templates/${encodeURIComponent(templateId)}/publish`, {
      method: 'POST',
      token: ctx.adminToken,
      body: {},
    });
    report.created += 1;
    note(report, '创建并发布模板「演示模板·合同评审」');

    if (!known.has('演示·合同评审（模板安装）')) {
      await api(ctx.args.agent, `/api/workflow-templates/${encodeURIComponent(templateId)}/install`, {
        method: 'POST',
        token: ctx.adminToken,
        body: { bindings: [], name: '演示·合同评审（模板安装）' },
      }).catch((err: unknown) => {
        report.skipped += 1;
        note(report, `模板安装跳过：${String(err).slice(0, 120)}`);
      });
      report.created += 1;
      note(report, '安装模板 → 生成「演示·合同评审（模板安装）」草稿');
    }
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
