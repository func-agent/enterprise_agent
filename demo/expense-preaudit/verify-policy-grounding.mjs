/**
 * 报销制度依据性验证：完整运行、审批恢复、提交结果与制度依据断言。
 * 用法：EAP_WORKFLOW_ID=<已发布工作流ID> node demo/expense-preaudit/verify-policy-grounding.mjs [caseA|caseB|caseC|caseBdiff]
 */
import { buildGroundingChecks } from './grounding.mjs';
import { requiredPassword } from '../../scripts/demo-credentials.mjs';

const KC = process.env.EAP_KEYCLOAK_URL ?? 'http://127.0.0.1:8082';
const REALM = process.env.EAP_KEYCLOAK_REALM ?? 'enterprise';
const GW = process.env.EAP_GATEWAY_URL ?? 'http://127.0.0.1:8080';
const AGENT = process.env.EAP_AGENT_URL ?? 'http://127.0.0.1:8090';
const WORKFLOW_ID = process.env.EAP_WORKFLOW_ID;

const ACCOUNTS = {
  demo: { u: 'eap-demo', p: requiredPassword('EAP_DEMO_PASSWORD') },
  manager: { u: 'eap-manager', p: requiredPassword('EAP_MANAGER_PASSWORD') },
};

const CASES = {
  caseA: {
    label: '合规差旅（上海 2 晚，住宿 400/晚）',
    expect: { compliant: true, excessAmount: 0, submit: true },
    input: {
      amount: 1720, title: '上海客户现场差旅费', category: '差旅', jobLevel: '普通职级',
      detail: '2026-11-20 至 2026-11-22，赴上海华东客户现场技术支持，出差2晚1人。住宿费每晚400元，合计800元；城市间高铁二等座往返560元；市内交通包干2天160元；伙食补助2天200元。合计1720元。',
    },
  },
  caseB: {
    label: '超标差旅（上海 2 晚，住宿 700/晚）',
    expect: { compliant: false, excessAmount: 600, submit: false },
    input: {
      amount: 2320, title: '上海客户现场差旅费', category: '差旅', jobLevel: '普通职级',
      detail: '2026-11-20 至 2026-11-22，赴上海华东客户现场技术支持，出差2晚1人。住宿费每晚700元，合计1400元；城市间高铁二等座往返560元；市内交通包干2天160元；伙食补助2天200元。合计2320元。',
    },
  },
  caseC: {
    label: '招待费超标（客户 4 人，人均 400 元）',
    expect: { compliant: false, excessAmount: 400, submit: false },
    input: {
      amount: 1600, title: '客户商务宴请招待费', category: '招待', jobLevel: '普通职级',
      detail: '2026-11-25 招待北京华信科技有限公司客户代表4人，事由为年度框架协议续约洽谈，人均消费400元，合计1600元。',
    },
  },
  caseBdiff: {
    label: '差分实验：制度限额放宽后重跑',
    expect: { compliant: true, excessAmount: 0, submit: true },
    input: {
      amount: 2320, title: '上海客户现场差旅费', category: '差旅', jobLevel: '普通职级',
      detail: '2026-11-20 至 2026-11-22，赴上海华东客户现场技术支持，出差2晚1人。住宿费每晚700元，合计1400元；城市间高铁二等座往返560元；市内交通包干2天160元；伙食补助2天200元。合计2320元。',
    },
  },
};

const tokenCache = new Map();
async function token(name) {
  if (!tokenCache.has(name)) {
    const { u, p } = ACCOUNTS[name];
    const res = await fetch(`${KC}/realms/${REALM}/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'password', client_id: 'eap-webui', username: u, password: p }),
    });
    const body = await res.json();
    if (!body.access_token) throw new Error(`取令牌失败(${name})：${JSON.stringify(body).slice(0, 200)}`);
    tokenCache.set(name, body.access_token);
  }
  return tokenCache.get(name);
}

async function call(base, path, { method = 'GET', body, jwt } = {}) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (jwt) headers.Authorization = `Bearer ${jwt}`;
  const res = await fetch(`${base}${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let payload;
  try { payload = text ? JSON.parse(text) : undefined; } catch { payload = text; }
  return { status: res.status, payload };
}

function requireStatus(response, expected, action) {
  if (response.status !== expected || !response.payload?.data) {
    throw new Error(`${action}失败 HTTP ${response.status}：${JSON.stringify(response.payload).slice(0, 300)}`);
  }
  return response.payload.data;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function driveRun(caseKey) {
  const spec = CASES[caseKey];
  const demo = await token('demo');
  const manager = await token('manager');
  const started = await call(AGENT, `/api/workflows/${WORKFLOW_ID}/runs`, {
    method: 'POST', jwt: demo, body: { input: spec.input },
  });
  const run = requireStatus(started, 202, '发起正式运行');
  const runId = run.id;
  console.log(`  运行 ${runId.slice(0, 8)}（${spec.label}）`);

  const handledApprovals = new Set();
  const deadline = Date.now() + 300_000;
  let status = 'queued';
  while (Date.now() < deadline) {
    await sleep(3000);
    const detail = await call(AGENT, `/api/workflow-runs/${runId}`, { jwt: demo });
    status = requireStatus(detail, 200, '查询运行').status;
    if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(status)) break;

    if (status === 'waiting_approval') {
      const response = await call(AGENT, `/api/workflow-runs/${runId}/steps`, { jwt: demo });
      const steps = requireStatus(response, 200, '查询待审批步骤');
      const waiting = steps.filter((step) => step.status === 'waiting_approval');
      let shouldResume = false;
      for (const step of waiting) {
        if (!step.approvalId) throw new Error(`节点 ${step.nodeId} 缺少审批单 ID`);
        if (handledApprovals.has(step.approvalId)) continue;
        const decided = await call(GW, `/v1/admin/approvals/${step.approvalId}/decide`, {
          method: 'POST', jwt: manager, body: { decision: 'approved' },
        });
        console.log(`    审批 ${step.nodeId} → HTTP ${decided.status}`);
        if (decided.status !== 200 && decided.status !== 409) {
          throw new Error(`审批 ${step.approvalId} 失败：${JSON.stringify(decided.payload).slice(0, 240)}`);
        }
        handledApprovals.add(step.approvalId);
        shouldResume = true;
      }
      if (shouldResume) {
        const resumed = await call(AGENT, `/api/workflow-runs/${runId}/resume`, {
          method: 'POST', jwt: demo, body: {},
        });
        console.log(`    恢复 → HTTP ${resumed.status}`);
        requireStatus(resumed, 202, '恢复运行');
      }
    }
  }
  if (!['succeeded', 'failed', 'cancelled', 'interrupted'].includes(status)) {
    throw new Error(`运行 ${runId} 超过 300 秒仍未结束，当前状态 ${status}`);
  }

  const response = await call(AGENT, `/api/workflow-runs/${runId}/steps`, { jwt: demo });
  const steps = requireStatus(response, 200, '读取最终步骤');
  const byId = Object.fromEntries(steps.map((step) => [step.nodeId, step]));
  return { runId, status, byId };
}

async function main() {
  if (!WORKFLOW_ID) {
    console.error('缺少 EAP_WORKFLOW_ID。请先执行：export EAP_WORKFLOW_ID=$(node demo/expense-preaudit/setup-workflow.mjs)');
    process.exit(1);
  }
  const caseKey = process.argv[2] ?? 'caseA';
  if (!CASES[caseKey]) {
    console.error(`未知用例：${caseKey}；可选：${Object.keys(CASES).join(' / ')}`);
    process.exit(1);
  }

  console.log(`\n═══ 用例 ${caseKey}：${CASES[caseKey].label} ═══\n`);
  const { runId, status, byId } = await driveRun(caseKey);
  console.log(`  最终状态：${status}`);

  const expandText = byId.expand?.output?.text ?? '';
  const policyText = byId.policy?.output?.text ?? '';
  const sources = byId.policy?.output?.sources ?? [];
  const structured = byId.preaudit?.output?.structured;
  console.log(`\n  ── 检索词扩写 ──\n  ${expandText}`);
  console.log(`\n  ── 制度召回（${sources.length} 条）──`);
  for (const source of sources) console.log(`   · ${source.title ?? source.docId}`);
  console.log(`\n  ── 预审判定 ──\n  ${byId.preaudit?.output?.text ?? '(无)'}\n`);

  const checks = [];
  const push = (name, pass, detail = '') => checks.push({ name, pass, detail });
  const expected = CASES[caseKey].expect;
  push('运行跑到成功', status === 'succeeded', `实际 ${status}`);
  push('知识节点召回了制度文档', sources.length > 0, `召回 ${sources.length} 条`);
  push('模型给出了结构化判定', Boolean(structured && typeof structured.compliant === 'boolean'),
    structured ? `compliant=${structured.compliant}` : 'structured 缺失');

  if (structured) {
    push(`判定结论符合预期（${expected.compliant ? '合规' : '不合规'}）`,
      structured.compliant === expected.compliant, `模型判定 compliant=${structured.compliant}`);
    checks.push(...buildGroundingChecks(structured, sources, expected));
  }

  const submit = byId.submit;
  if (expected.submit) {
    push('报销单提交成功', submit?.status === 'succeeded' && submit?.output?.ok === true,
      submit ? `status=${submit.status} ok=${submit.output?.ok}` : '没有提交步骤');
  } else {
    push('不合规报销单未进入提交工具',
      !submit || ['pending', 'skipped'].includes(submit.status),
      submit ? `提交步骤状态=${submit.status}` : '没有提交步骤');
  }

  console.log('  ── 断言 ──');
  let failed = 0;
  for (const check of checks) {
    console.log(`   ${check.pass ? '✅' : '❌'} ${check.name}${check.detail ? `  —— ${check.detail}` : ''}`);
    if (!check.pass) failed += 1;
  }
  console.log(`\n结果：${checks.length - failed}/${checks.length} 通过  (runId=${runId})\n`);
  process.exit(failed === 0 ? 0 : 1);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
