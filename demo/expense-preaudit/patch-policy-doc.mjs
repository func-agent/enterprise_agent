/**
 * 改写知识库里的某条制度条款 —— 同样走平台审批链（发起 + 另一位管理员审批）。
 *
 * 用法：node demo/expense-preaudit/patch-policy-doc.mjs <docId> <旧片段> <新片段>
 * 例：  node demo/expense-preaudit/patch-policy-doc.mjs policy-expense-7-hotel \
 *          "其他职级每人每晚不超过400元" "其他职级每人每晚不超过800元"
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

const [docId, oldText, newText] = process.argv.slice(2);
if (!docId || oldText === undefined || newText === undefined) {
  console.error('用法：node demo/expense-preaudit/patch-policy-doc.mjs <docId> <旧片段> <新片段>');
  process.exit(1);
}

const all = JSON.parse(readFileSync(resolve(HERE, 'policy-docs.json'), 'utf-8')).docs;
const meta = all.find((d) => d.id === docId);
if (!meta) {
  console.error(`找不到文档元信息：${docId}`);
  process.exit(1);
}

const adminJwt = await token('admin');
const opsJwt = await token('ops');

// **必须以平台里的实际正文为基准**：本地 JSON 只是种库时的原始快照，
// 之前改写过的条款在本地已经过期，直接拿它做替换会「找不到旧片段」而失败。
const listed = await api('/v1/knowledge/docs?pageSize=200', { jwt: adminJwt });
const live = (listed.payload?.data ?? []).find((d) => d.id === docId);
if (!live) {
  console.error(`平台知识库里找不到文档：${docId}`);
  process.exit(1);
}
const detail = await api(`/v1/knowledge/docs/${docId}`, { jwt: adminJwt });
const content0 = detail.payload?.data?.content ?? '';
if (!content0.includes(oldText)) {
  console.error(`旧片段不在平台文档正文里：${oldText}`);
  console.error(`平台当前正文：${content0.slice(0, 300)}`);
  process.exit(1);
}
const content = content0.replace(oldText, newText);
const title = detail.payload?.data?.title ?? meta.title;
const deptId = detail.payload?.data?.deptId ?? meta.deptId;
const sensitivity = detail.payload?.data?.sensitivity ?? meta.sensitivity;

const req = await api('/v1/knowledge/docs', {
  method: 'POST', jwt: adminJwt,
  body: { id: docId, title, content, deptId, sensitivity },
});
if (req.status !== 202) {
  console.error(`发起写入失败 HTTP ${req.status}：${JSON.stringify(req.payload).slice(0, 240)}`);
  process.exit(1);
}
const dec = await api(`/v1/admin/approvals/${req.payload.data.approvalId}/decide`, {
  method: 'POST', jwt: opsJwt, body: { decision: 'approved' },
});
const ok = dec.status === 200 && dec.payload.executed?.ok === true;
console.log(`${ok ? '✓' : '✗'} ${docId} 已更新：${dec.payload.executed?.message ?? JSON.stringify(dec.payload).slice(0, 200)}`);
console.log(`  改写：${oldText}  →  ${newText}`);
process.exit(ok ? 0 : 1);
