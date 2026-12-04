/**
 * 把被新制度取代的旧版差旅费文档改成「指向权威版本」的说明，消除口径冲突。
 *
 * 背景：知识库里原本有一篇 dept-general 的《差旅费报销管理办法》，写的是
 *   一线城市 600 元/晚（不分职级）、市内交通实报实销；
 * 而 2026 版《企业费用报销管理办法》（财行〔2026〕7号）写的是
 *   一线城市总监级 600 元/晚、其他职级 400 元/晚，市内交通 80 元/天包干。
 * 两份口径不一致，且旧版在 dept-general 用户的检索里排在首位。
 * 这里把旧版替换为指向权威条款的说明（原文已备份，可随时还原）。
 *
 * 用法：node demo/expense-preaudit/retire-legacy-policy.mjs
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requiredPassword } from '../../scripts/demo-credentials.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const KC = process.env.EAP_KEYCLOAK_URL ?? 'http://127.0.0.1:8082';
const REALM = process.env.EAP_KEYCLOAK_REALM ?? 'enterprise';
const GW = process.env.EAP_GATEWAY_URL ?? 'http://127.0.0.1:8080';
if (process.env.EAP_DEMO_ALLOW_WRITE !== '1') {
  console.error('该脚本会修改知识库。确认专用演示环境后，请设置 EAP_DEMO_ALLOW_WRITE=1 再执行。');
  process.exit(1);
}

const ACCOUNTS = {
  admin: { u: 'eap-admin', p: requiredPassword('EAP_ADMIN_PASSWORD') },
  ops: { u: 'eap-ops', p: requiredPassword('EAP_OPS_PASSWORD') },
};

async function token(name) {
  const { u, p } = ACCOUNTS[name];
  const res = await fetch(`${KC}/realms/${REALM}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'password', client_id: 'eap-webui', username: u, password: p }),
  });
  const body = await res.json();
  if (!body.access_token) throw new Error(`取令牌失败(${name})：${JSON.stringify(body).slice(0, 200)}`);
  return body.access_token;
}

async function api(path, { method = 'GET', body, jwt } = {}) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (jwt) headers.Authorization = `Bearer ${jwt}`;
  const res = await fetch(`${GW}${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let payload;
  try { payload = text ? JSON.parse(text) : undefined; } catch { payload = text; }
  return { status: res.status, payload };
}

const DOC_ID = 'doc-policy-expense';
const NEW_TITLE = '差旅费报销管理办法（已并入 财行〔2026〕7号）';
const NEW_CONTENT = '本部门差旅费报销一律以《企业费用报销管理办法》（财行〔2026〕7号）为准，本文档不再单独列示限额，避免出现两套口径。'
  + '具体标准按该办法执行：住宿费限额见第六条（按出差城市分档、按职级区分）；'
  + '城市间交通费标准见第五条；伙食补助与市内交通费包干见第七条与第八条；'
  + '差旅费单据填写要求与时限见第九条与第十条；单笔金额的分级审批权限见《报销票据合规要求与分级审批权限表》（财行〔2026〕9号）第四条。';

const adminJwt = await token('admin');
const opsJwt = await token('ops');

const detail = await api(`/v1/knowledge/docs/${DOC_ID}`, { jwt: adminJwt });
if (detail.status !== 200) {
  console.error(`读取原文档失败 HTTP ${detail.status}`);
  process.exit(1);
}
const old = detail.payload.data;
if (old.title === NEW_TITLE && old.content === NEW_CONTENT) {
  console.log('旧版文档已处于退场状态，无需重复改写');
  process.exit(0);
}
const backup = JSON.parse(readFileSync(resolve(HERE, 'legacy-doc-policy-expense.backup.json'), 'utf8'));
if (old.content !== backup.content) {
  console.error('当前正文与备份不一致，可能已被人工修改；为避免覆盖他人数据，本次未执行退场。');
  process.exit(1);
}

const req = await api('/v1/knowledge/docs', {
  method: 'POST', jwt: adminJwt,
  body: { id: DOC_ID, title: NEW_TITLE, content: NEW_CONTENT, deptId: old.deptId, sensitivity: old.sensitivity },
});
if (req.status !== 202) {
  console.error(`发起写入失败 HTTP ${req.status}：${JSON.stringify(req.payload).slice(0, 240)}`);
  process.exit(1);
}
const dec = await api(`/v1/admin/approvals/${req.payload.data.approvalId}/decide`, {
  method: 'POST', jwt: opsJwt, body: { decision: 'approved' },
});
const ok = dec.status === 200 && dec.payload.executed?.ok === true;
console.log(`${ok ? '✓' : '✗'} 旧版差旅费文档已改为指向权威版本：${dec.payload.executed?.message ?? ''}`);
console.log(`  标题：${old.title}  →  ${NEW_TITLE}`);
process.exit(ok ? 0 : 1);
