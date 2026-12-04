/**
 * 护栏验证：模型输出被 max_tokens 截断时，预审节点必须**显式失败**，
 * 而不是带着半截 JSON 继续跑出一个「看起来成功」的垃圾结论。
 *
 * 做法：复制一份定义，把预审节点的 maxOutputTokens 压到极小（必然截断），
 *       建一个一次性工作流，跑一条，然后断言：
 *         1) 预审节点 status = failed 且 errorCode = invalid_output；
 *         2) 运行最终状态是 failed，而不是 succeeded；
 *         3) 输出节点没有拿到半截 JSON 当结论。
 *       跑完删掉这个一次性工作流。
 *
 * 用法：node demo/expense-preaudit/verify-truncation-guard.mjs
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requiredPassword } from '../../scripts/demo-credentials.mjs';

/** 本目录（示例资产与脚本放在一起）。 */
const HERE = dirname(fileURLToPath(import.meta.url));


const KC = process.env.EAP_KEYCLOAK_URL ?? 'http://127.0.0.1:8082';
const REALM = process.env.EAP_KEYCLOAK_REALM ?? 'enterprise';
const GW = process.env.EAP_GATEWAY_URL ?? 'http://127.0.0.1:8080';
const AGENT = process.env.EAP_AGENT_URL ?? 'http://127.0.0.1:8090';

const ACCOUNTS = { demo: { u: 'eap-demo', p: requiredPassword('EAP_DEMO_PASSWORD') } };

async function token(name) {
  const { u, p } = ACCOUNTS[name];
  const res = await fetch(`${KC}/realms/${REALM}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'password', client_id: 'eap-webui', username: u, password: p }),
  });
  const body = await res.json();
  if (!body.access_token) throw new Error(`取令牌失败：${JSON.stringify(body).slice(0, 200)}`);
  return body.access_token;
}

async function api(base, path, { method = 'GET', body, jwt } = {}) {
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const def = JSON.parse(readFileSync(resolve(HERE, 'workflow.definition.json'), 'utf-8'));
// 把预审节点的输出预算压到 120 token：thinking 一上来就吃光，正文必然残缺。
for (const n of def.nodes) {
  if (n.id === 'preaudit') n.config.maxOutputTokens = 120;
}
def.name = '【一次性】截断护栏验证';

const jwt = await token('demo');
const created = await api(AGENT, '/api/workflows', {
  method: 'POST', jwt,
  body: { name: def.name, description: '一次性护栏验证用，跑完即删', visibility: 'private', definition: def },
});
if (created.status !== 201) {
  console.error(`创建失败 HTTP ${created.status}：${JSON.stringify(created.payload).slice(0, 300)}`);
  process.exit(1);
}
const wfId = created.payload.data.id;
console.log(`一次性工作流：${wfId}`);

let cleaned = false;
let cleanup = async () => {
  if (cleaned) return;
  cleaned = true;
  await api(AGENT, `/api/workflows/${wfId}`, { method: 'DELETE', jwt });
  console.log('已删除一次性工作流');
};

try {
  const started = await api(AGENT, `/api/workflows/${wfId}/debug-runs`, {
    method: 'POST', jwt,
    body: {
      input: {
        amount: 2320, title: '上海客户现场差旅费', category: '差旅', jobLevel: '普通职级',
        detail: '2026-11-20 至 2026-11-22，赴上海华东客户现场技术支持，出差2晚1人。住宿费每晚700元，合计1400元；城市间高铁二等座往返560元；市内交通包干2天160元；伙食补助2天200元。合计2320元。',
      },
    },
  });
  if (started.status !== 202 || !started.payload?.data?.id) {
    throw new Error(`启动截断验证失败 HTTP ${started.status}：${JSON.stringify(started.payload).slice(0, 300)}`);
  }
  const runId = started.payload.data.id;
  console.log(`运行：${runId}`);

  let status = 'queued';
  const deadline = Date.now() + 300_000;
  while (Date.now() < deadline) {
    await sleep(3000);
    const d = await api(AGENT, `/api/workflow-runs/${runId}`, { jwt });
    if (d.status !== 200 || !d.payload?.data) {
      throw new Error(`查询运行失败 HTTP ${d.status}：${JSON.stringify(d.payload).slice(0, 240)}`);
    }
    status = d.payload.data.status;
    if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(status)) break;
  }
  if (!['succeeded', 'failed', 'cancelled', 'interrupted'].includes(status)) {
    throw new Error(`截断验证超过 300 秒仍未结束，当前状态 ${status}`);
  }
  const steps = await api(AGENT, `/api/workflow-runs/${runId}/steps`, { jwt });
  if (steps.status !== 200 || !Array.isArray(steps.payload?.data)) {
    throw new Error(`读取步骤失败 HTTP ${steps.status}：${JSON.stringify(steps.payload).slice(0, 240)}`);
  }
  const byId = Object.fromEntries(steps.payload.data.map((s) => [s.nodeId, s]));
  const pre = byId.preaudit ?? {};
  const fin = byId.finish ?? {};

  console.log(`\n  运行状态      : ${status}`);
  console.log(`  预审节点状态  : ${pre.status}  errorCode=${pre.errorCode ?? '-'}`);
  console.log(`  预审节点输出  : ${JSON.stringify(pre.output ?? {}).slice(0, 180)}`);
  console.log(`  输出节点状态  : ${fin.status}`);

  const checks = [
    ['预审节点显式失败（不是静默成功）', pre.status === 'failed', `实际 ${pre.status}`],
    ['失败原因是输出校验不通过', pre.errorCode === 'invalid_output', `实际 ${pre.errorCode ?? '-'}`],
    ['运行整体判为失败', status === 'failed', `实际 ${status}`],
    ['输出节点没有拿到半截结论', fin.status !== 'succeeded', `实际 ${fin.status}`],
  ];
  console.log('\n  ── 断言 ──');
  let failed = 0;
  for (const [name, pass, detail] of checks) {
    console.log(`   ${pass ? '✅' : '❌'} ${name}  —— ${detail}`);
    if (!pass) failed += 1;
  }
  console.log(`\n结果：${checks.length - failed}/${checks.length} 通过\n`);
  await cleanup();
  process.exit(failed === 0 ? 0 : 1);
} catch (err) {
  console.error(String(err));
  await cleanup();
  process.exit(1);
}
