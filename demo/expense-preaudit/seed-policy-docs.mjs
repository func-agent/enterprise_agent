/**
 * 把报销制度条款写入平台知识库 —— 走平台自己的审批链，不绕过后端。
 *
 * 链路：eap-admin（平台管理员，有写权限）发起写请求 → 生成审批单
 *      → eap-ops（另一位平台管理员）审批 → 网关以审批人身份执行 MCP 写工具
 *
 * 用法：node demo/expense-preaudit/seed-policy-docs.mjs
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

const USERS = {
  admin: { u: 'eap-admin', p: requiredPassword('EAP_ADMIN_PASSWORD') },
  ops: { u: 'eap-ops', p: requiredPassword('EAP_OPS_PASSWORD') },
};

async function token(name) {
  const { u, p } = USERS[name];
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
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let payload;
  try { payload = text ? JSON.parse(text) : undefined; } catch { payload = text; }
  return { status: res.status, payload };
}

const docs = JSON.parse(readFileSync(resolve(HERE, 'policy-docs.json'), 'utf-8')).docs;
const adminJwt = await token('admin');
const opsJwt = await token('ops');

let ok = 0;
for (const doc of docs) {
  const req = await api('/v1/knowledge/docs', {
    method: 'POST',
    jwt: adminJwt,
    body: { id: doc.id, title: doc.title, content: doc.content, deptId: doc.deptId, sensitivity: doc.sensitivity },
  });
  if (req.status !== 202) {
    console.error(`  ✗ ${doc.id} 发起写入失败 HTTP ${req.status}：${JSON.stringify(req.payload).slice(0, 200)}`);
    continue;
  }
  const approvalId = req.payload.data.approvalId;

  // 另一位管理员审批：不能自己批自己（平台硬规则），也不能让发起人以外的普通用户代批
  // —— 非管理员无权写 deptId='all' 的公司级文档。
  const dec = await api(`/v1/admin/approvals/${approvalId}/decide`, {
    method: 'POST',
    jwt: opsJwt,
    body: { decision: 'approved' },
  });
  if (dec.status !== 200) {
    console.error(`  ✗ ${doc.id} 审批失败 HTTP ${dec.status}：${JSON.stringify(dec.payload).slice(0, 200)}`);
    continue;
  }
  const executed = dec.payload.executed;
  const good = executed?.ok === true;
  console.log(`  ${good ? '✓' : '✗'} ${doc.id}  ${executed?.message ?? ''}`);
  if (good) ok += 1;
}

console.log(`\n写入完成：${ok}/${docs.length} 片`);
process.exit(ok === docs.length ? 0 : 1);
