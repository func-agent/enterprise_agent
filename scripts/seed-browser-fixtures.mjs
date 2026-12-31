#!/usr/bin/env node
/**
 * 浏览器轻栈的确定性夹具：确保内置技能 `hr-leave-calculator` 已创建并发布。
 * 通过真实网关管理接口写入（平台管理员 OIDC direct grant 令牌），走正常审计链路。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { requiredPasswordFor } from './demo-credentials.mjs';

const GATEWAY = process.env.SEED_GATEWAY_URL ?? `http://127.0.0.1:${process.env.GATEWAY_PORT ?? '8080'}`;
const KEYCLOAK = process.env.SEED_KEYCLOAK_URL ?? `http://127.0.0.1:${process.env.KEYCLOAK_PORT ?? '8082'}`;
const REALM = process.env.KEYCLOAK_REALM ?? 'enterprise';
const CLIENT_ID = process.env.SEED_CLIENT_ID ?? 'eap-webui';

async function token() {
  const body = new URLSearchParams({
    grant_type: 'password',
    client_id: CLIENT_ID,
    username: process.env.EAP_ADMIN_USER ?? 'eap-admin',
    password: requiredPasswordFor(process.env.EAP_ADMIN_USER ?? 'eap-admin'),
  });
  const res = await fetch(`${KEYCLOAK}/realms/${REALM}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok || !payload.access_token) throw new Error(`取管理员令牌失败：${payload.error_description ?? payload.error ?? res.status}`);
  return payload.access_token;
}

const tokenValue = await token();
const headers = { authorization: `Bearer ${tokenValue}`, 'content-type': 'application/json' };
const listRes = await fetch(`${GATEWAY}/v1/skills`, { headers });
const list = await listRes.json().catch(() => ({}));
const existing = (list.data ?? []).find((item) => item.name === 'hr-leave-calculator');
if (existing) {
  console.log('[seed-browser-fixtures] hr-leave-calculator 已存在，跳过');
  process.exit(0);
}
const source = readFileSync(resolve('skills/hr-leave-calculator/SKILL.md'), 'utf8');
const bodyMd = source.replace(/^---\n[\s\S]*?\n---\n/, '').trim().replace('## 适用场景', '## 适用范围');
const description = /^description:\s*(.+)$/m.exec(source)?.[1]?.trim()
  ?? '按司龄与工龄核算年假/调休余额，给出结转截止日与申请口径。';
const createdRes = await fetch(`${GATEWAY}/v1/skills`, {
  method: 'POST',
  headers,
  body: JSON.stringify({
    name: 'hr-leave-calculator',
    description,
    bodyMd,
    scope: 'platform',
    appIds: [],
    sensitivity: 'internal',
    allowedTools: ['knowledge.search', 'knowledge.list_documents'],
  }),
});
const created = await createdRes.json().catch(() => ({}));
if (!createdRes.ok || !created.data?.id) {
  throw new Error(`创建演示技能失败：HTTP ${createdRes.status} ${JSON.stringify(created).slice(0, 200)}`);
}
const publishedRes = await fetch(`${GATEWAY}/v1/skills/${encodeURIComponent(created.data.id)}/publish`, {
  method: 'POST',
  headers,
});
if (!publishedRes.ok) throw new Error(`发布演示技能失败：HTTP ${publishedRes.status}`);
console.log('[seed-browser-fixtures] 已创建并发布 hr-leave-calculator');
