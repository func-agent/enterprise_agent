/**
 * 创建并发布示例工作流，stdout 只输出工作流 ID，便于 EAP_WORKFLOW_ID=$(...) 使用。
 * 已设置 EAP_WORKFLOW_ID 时仅校验并复用现有已发布工作流。
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requiredPassword } from '../../scripts/demo-credentials.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const KC = process.env.EAP_KEYCLOAK_URL ?? 'http://127.0.0.1:8082';
const REALM = process.env.EAP_KEYCLOAK_REALM ?? 'enterprise';
const AGENT = process.env.EAP_AGENT_URL ?? 'http://127.0.0.1:8090';
const USERS = {
  demo: { u: 'eap-demo', p: requiredPassword('EAP_DEMO_PASSWORD') },
  admin: { u: 'eap-admin', p: requiredPassword('EAP_ADMIN_PASSWORD') },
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
  headers.Authorization = `Bearer ${jwt}`;
  const res = await fetch(`${AGENT}${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let payload;
  try { payload = text ? JSON.parse(text) : undefined; } catch { payload = text; }
  return { status: res.status, payload };
}

function expect(response, status, action) {
  if (response.status !== status || !response.payload?.data) {
    throw new Error(`${action}失败 HTTP ${response.status}：${JSON.stringify(response.payload).slice(0, 300)}`);
  }
  return response.payload.data;
}

async function main() {
  const definition = JSON.parse(readFileSync(resolve(HERE, 'workflow.definition.json'), 'utf8'));
  const demo = await token('demo');
  if (process.env.EAP_WORKFLOW_ID) {
    const current = await api(`/api/workflows/${process.env.EAP_WORKFLOW_ID}`, { jwt: demo });
    const workflow = expect(current, 200, '读取现有工作流');
    if (!workflow.latestPublishedVersion) throw new Error('EAP_WORKFLOW_ID 对应的工作流尚未发布');
    console.log(workflow.id);
    return;
  }

  const admin = await token('admin');
  let workflowId = '';
  try {
    const created = await api('/api/workflows', {
      method: 'POST', jwt: demo,
      body: {
        name: definition.name,
        description: definition.description,
        visibility: 'tenant',
        definition,
      },
    });
    workflowId = expect(created, 201, '创建工作流').id;
    expect(await api(`/api/workflows/${workflowId}/draft`, {
      method: 'PUT', jwt: demo,
      body: { name: definition.name, description: definition.description, visibility: 'tenant', definition },
    }), 200, '保存工作流草稿');
    expect(await api(`/api/workflows/${workflowId}/submit-review`, {
      method: 'POST', jwt: demo, body: {},
    }), 200, '提交工作流审核');
    expect(await api(`/api/workflows/${workflowId}/review`, {
      method: 'POST', jwt: admin, body: { decision: 'approved' },
    }), 200, '审核并发布工作流');
    console.log(workflowId);
  } catch (error) {
    if (workflowId) await api(`/api/workflows/${workflowId}`, { method: 'DELETE', jwt: demo }).catch(() => undefined);
    throw error;
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
