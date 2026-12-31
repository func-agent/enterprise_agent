#!/usr/bin/env node
/**
 * 自动调用入口的端到端验收（关键词规则 ＋ 会话常驻技能）。
 *
 * 验的是**真实链路**：
 *  · 管理面能建触发规则，普通用户不能（403）；
 *  · 运行面能读到规则；
 *  · 关键词命中 ⇒ 那一轮的 system 提示里出现 `<skills-recommended>`（只推荐，模型自己决定要不要取正文）；
 *  · 会话钉住技能 ⇒ 下一轮 system 提示里出现 `<skills-active>` 且**带的是正文**。
 *
 * 证据取自网关 trace 的 system 消息（网关把上游请求的 messages 落进 trace）。
 *
 * 需要 Keycloak + 全栈 + 可用的模型 Provider（不在 CI）。
 */
import { chromium } from '/opt/agent/node_modules/playwright/index.mjs';
import { requiredPasswordFor } from './demo-credentials.mjs';
import { existsSync } from 'node:fs';

const LIB_DIR = '/opt/agent/.cache/chromium-libs';
if (existsSync(LIB_DIR) && !process.env.LD_LIBRARY_PATH?.includes(LIB_DIR)) process.env.LD_LIBRARY_PATH = `${LIB_DIR}:${process.env.LD_LIBRARY_PATH ?? ''}`;
const BROWSER_ENV = { ...process.env }; delete BROWSER_ENV.DISPLAY;
const CONSOLE_URL = process.env.EAP_CONSOLE_URL ?? 'http://127.0.0.1:5173';
const GW = process.env.EAP_GATEWAY_URL ?? 'http://127.0.0.1:8080';
const AGENT_URL = process.env.EAP_AGENT_URL ?? 'http://127.0.0.1:8090';
const fails = [];
const check = (ok, msg, detail = '') => { console.log(`${ok ? '✅' : '❌'} ${msg}${detail ? ` —— ${detail}` : ''}`); if (!ok) fails.push(msg); };

async function login(user) {
  const browser = await chromium.launch({ headless: true, channel: 'chromium', env: BROWSER_ENV });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(CONSOLE_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.login-card', { timeout: 20000 });
  await page.locator('button', { hasText: '使用企业账号登录' }).first().click();
  await page.waitForURL(/protocol\/openid-connect\/auth/, { timeout: 20000 });
  await page.fill('#username', user);
  await page.fill('#password', requiredPasswordFor(user));
  await Promise.all([page.waitForURL(/\/auth\/callback/, { timeout: 20000 }), page.click('#kc-login')]);
  await page.waitForSelector('.app-shell', { timeout: 20000 });
  const token = await page.evaluate(() => localStorage.getItem('eap.token'));
  return { browser, page, token };
}

async function chat(token, sessionId, message) {
  const res = await fetch(`${AGENT_URL}/ag-ui`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      threadId: sessionId, runId: `${sessionId}-${Date.now().toString(36)}`,
      forwardedProps: { sessionId },
      messages: [{ id: 'm1', role: 'user', content: message }],
    }),
  });
  const text = await res.text();
  return { status: res.status, text };
}

async function lastSystemPrompts(adminToken, limit = 8) {
  const traces = await (await fetch(`${GW}/v1/admin/traces?limit=${limit}`, { headers: { Authorization: `Bearer ${adminToken}` } })).json();
  return (traces.data ?? [])
    .map((t) => (Array.isArray(t.input) ? t.input : []))
    .flat()
    .filter((m) => m?.role === 'system')
    .map((m) => String(m.content ?? ''));
}

const admin = await login('eap-admin');
const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}` };
const demo = await login('eap-demo');

const catalog = await (await fetch(`${GW}/v1/skills/catalog`, { headers: H })).json();
const skill = (catalog.data ?? [])[0];
const skillId = skill?.id;
check(Boolean(skillId), '目录接口返回技能', `${(catalog.data ?? []).length} 个`);

// —— 规则（G：只推荐）——
const rule = await (await fetch(`${GW}/v1/admin/skill-triggers`, { method: 'POST', headers: H, body: JSON.stringify({
  skillId, keywords: ['差旅标准'], mode: 'recommend',
}) })).json();
check(Boolean(rule.data?.id), '管理面可创建触发规则（只推荐）', rule.data?.id ?? '');

const denied = await fetch(`${GW}/v1/admin/skill-triggers`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${demo.token}` }, body: JSON.stringify({ skillId, keywords: ['x'], mode: 'body' }) });
check(denied.status === 403, '普通用户不能管理触发规则', `HTTP ${denied.status}`);

// —— 第一轮：命中规则 ⇒ system 里有 <skills-recommended> ——
const sid = `probe-${Date.now().toString(36)}`;
await chat(demo.token, sid, '问一下差旅标准是怎样的');
await new Promise((r) => setTimeout(r, 2500));
let prompts = await lastSystemPrompts(admin.token);
check(prompts.some((p) => p.includes('<skills-recommended>')), '规则命中 ⇒ system 里有 <skills-recommended>');
check(prompts.some((p) => p.includes('<skills-recommended>') && p.includes(skill.name)), '推荐段里是命中的技能', skill?.name);

// —— 钉住常驻 ⇒ 下一轮 system 里有 <skills-active> 与正文 ——
const pinned = await (await fetch(`${AGENT_URL}/api/sessions/${sid}/skills`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${demo.token}` }, body: JSON.stringify({ skillIds: [skillId] }) })).json();
check(pinned.data?.skillIds?.length === 1, '会话可钉住常驻技能', JSON.stringify(pinned.data?.skillIds));

await chat(demo.token, sid, '再补充一句：这是常驻卡');
await new Promise((r) => setTimeout(r, 2500));
prompts = await lastSystemPrompts(admin.token);
check(prompts.some((p) => p.includes('<skills-active>') && p.includes(skill.name)), '常驻技能 ⇒ system 里有 <skills-active>');
check(prompts.some((p) => p.includes('<skills-active>') && p.includes('适用范围')), '激活段里带的是**正文**（不是只有名字）');

// —— 清理 ——
await fetch(`${GW}/v1/admin/skill-triggers/${rule.data.id}`, { method: 'DELETE', headers: H });
await fetch(`${AGENT_URL}/api/sessions/${sid}`, { method: 'DELETE', headers: { Authorization: `Bearer ${demo.token}` } });
await admin.browser.close();
await demo.browser.close();
if (fails.length) { console.error(`失败 ${fails.length} 项`); process.exit(1); }
console.log('自动调用入口（规则命中 + 会话常驻）验收通过。');
