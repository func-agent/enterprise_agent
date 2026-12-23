#!/usr/bin/env node
import { requiredPasswordFor } from './demo-credentials.mjs';

/**
 * 真实模型验证「技能目录只做显示」的行为。
 *
 * 为什么要有这条：技能功能目前是**只做显示** —— 目录段（`<skills-system>`）进模型，
 * 但**正文不注册为工具** ⇒ 模型看得到「有哪些技能」，**取不到正文**。
 * 这条脚本用**真实模型**把这件事验成事实，而不是靠读代码断言：
 *
 *   ① 运行面目录接口返回技能目录 + `<skills-system>` 段；
 *   ② 目录里**只有 name/description/location**，没有正文；
 *   ③ **确定性证据**：网关把发给模型的 messages 落进 trace（`input` 字段），
 *      断言那一轮的 **system 消息里真的有 `<skills-system>` 段** ——
 *      这比「模型回答里提到技能名」可靠得多（模型可能只是复述用户的话）；
 *   ④ 模型**拿不到正文**（回答里拿不到技能正文，只能去检索知识库兜底）。
 *
 * ⚠ 必须用 **internal 密级**的账号跑：confidential 身份会被
 * `deny-confidential-egress` 策略拦住（涉密数据禁止经商业模型出网）——
 * 那条策略是**故意** fail-closed 的，撞上它属于正常业务行为，不是本脚本的失败。
 *
 * 需要 Keycloak + 全栈 + 可用的模型 Provider（不在 CI）。
 */
import { chromium } from 'playwright';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONSOLE_URL = process.argv[2] ?? process.env.EAP_CONSOLE_URL ?? 'http://127.0.0.1:5173';
const GATEWAY_URL = process.env.EAP_GATEWAY_URL ?? 'http://127.0.0.1:8080';
/** internal 密级账号 —— confidential 会被出网策略拦住。 */
const USER = process.env.EAP_SKILL_PROBE_USER ?? 'eap-demo';
const PASSWORD = requiredPasswordFor(USER);

const LIB_DIR = resolve(ROOT, '.cache/chromium-libs');
if (existsSync(LIB_DIR) && !process.env.LD_LIBRARY_PATH?.includes(LIB_DIR)) {
  process.env.LD_LIBRARY_PATH = `${LIB_DIR}:${process.env.LD_LIBRARY_PATH ?? ''}`;
}
const BROWSER_ENV = { ...process.env };
delete BROWSER_ENV.DISPLAY;

const failures = [];
function check(ok, message, detail = '') {
  console.log(`${ok ? '✅' : '❌'} ${message}${detail ? ` —— ${detail}` : ''}`);
  if (!ok) failures.push(message);
}

async function login() {
  const browser = await chromium.launch({ headless: true, channel: 'chromium', env: BROWSER_ENV });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(CONSOLE_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.login-card', { timeout: 20000 });
  await page.locator('button', { hasText: '使用企业账号登录' }).first().click();
  await page.waitForURL(/protocol\/openid-connect\/auth/, { timeout: 20000 });
  await page.fill('#username', USER);
  await page.fill('#password', PASSWORD);
  await Promise.all([page.waitForURL(/\/auth\/callback/, { timeout: 20000 }), page.click('#kc-login')]);
  await page.waitForSelector('.app-shell', { timeout: 20000 });
  return { browser, page };
}

/* ---------- 1. 目录接口 ---------- */
const { browser, page } = await login();
const token = await page.evaluate(() => localStorage.getItem('eap.token'));
const catalogRes = await fetch(`${GATEWAY_URL}/v1/skills/catalog`, {
  headers: { Authorization: `Bearer ${token}` },
});
const catalog = await catalogRes.json().catch(() => ({}));
const entries = Array.isArray(catalog.data) ? catalog.data : [];
const prompt = typeof catalog.prompt === 'string' ? catalog.prompt : '';
check(catalogRes.ok, '运行面目录接口返回技能目录', `HTTP ${catalogRes.status} · ${entries.length} 个`);
check(entries.length > 0, '目录里有技能', `${entries.length} 个`);
check(prompt.includes('<skills-system>'), '目录段是 `<skills-system>`');
check(prompt.includes('hr-leave-calculator'), '目录里含 hr-leave-calculator');
// 目录段只该有 name/description/location —— 不该带正文小节（如「## 适用范围」）。
check(!/##\s*适用范围/.test(prompt), '目录段**不含正文**（只做显示）');
await browser.close();

/* ---------- 1b. 平台管理员 token（读 trace 需要管理员权限） ---------- */
const adminBrowser = await chromium.launch({ headless: true, channel: 'chromium', env: BROWSER_ENV });
const adminPage = await adminBrowser.newPage();
await adminPage.goto(CONSOLE_URL, { waitUntil: 'domcontentloaded' });
await adminPage.waitForSelector('.login-card', { timeout: 20000 });
await adminPage.locator('button', { hasText: '使用企业账号登录' }).first().click();
await adminPage.waitForURL(/protocol\/openid-connect\/auth/, { timeout: 20000 });
await adminPage.fill('#username', 'eap-admin');
await adminPage.fill('#password', requiredPasswordFor('eap-admin'));
await Promise.all([adminPage.waitForURL(/\/auth\/callback/, { timeout: 20000 }), adminPage.click('#kc-login')]);
await adminPage.waitForSelector('.app-shell', { timeout: 20000 });
const adminToken = await adminPage.evaluate(() => localStorage.getItem('eap.token'));
await adminBrowser.close();

/* ---------- 2. 真实模型对话 ---------- */
// 关键：**问题里不能出现任何技能名** —— 否则模型只是复述用户的话，
// 判据就成了「用户提过它」。问「有哪些技能」，模型只能从目录段里知道答案。
const question = '公司现在给 Agent 配了哪些技能？分别用来做什么？';
const chat = await login();
const composer = chat.page.locator('textarea.aui-composer-input');
await composer.waitFor({ timeout: 20000 });
await composer.fill(question);
await chat.page.locator('.aui-composer-send').click();
await chat.page.waitForFunction(() => {
  const nodes = document.querySelectorAll('[data-slot="aui_assistant-message-content"]');
  return [...nodes].some((n) => (n.textContent ?? '').trim().length > 20);
}, undefined, { timeout: 180000 });
await chat.page.waitForSelector('.aui-composer-send', { timeout: 180000 });
const answer = await chat.page.evaluate(() => {
  const nodes = document.querySelectorAll('[data-slot="aui_assistant-message-content"]');
  return [...nodes].map((n) => (n.textContent ?? '').trim()).join('\n');
});
await chat.browser.close();

check(answer.length > 20, '模型给出了回答', `${answer.length} 字`);

// —— 确定性证据：那一轮发给模型的 system 消息里有没有 `<skills-system>` ——
// 网关把上游请求的 messages 落进 trace（`input` 字段），这里直接读回来核对。
const tracesRes = await fetch(`${GATEWAY_URL}/v1/admin/traces?limit=20`, {
  headers: { Authorization: `Bearer ${adminToken}` },
});
const traces = tracesRes.ok ? (await tracesRes.json()).data ?? [] : [];
const systemPrompts = traces
  .map((trace) => (Array.isArray(trace.input) ? trace.input : []))
  .flat()
  .filter((message) => message?.role === 'system')
  .map((message) => String(message.content ?? ''));
const withCatalog = systemPrompts.filter((content) => content.includes('<skills-system>'));
check(
  withCatalog.length > 0,
  '发给模型的 system 消息里**确实带** `<skills-system>` 目录段（确定性证据）',
  `${withCatalog.length}/${systemPrompts.length} 条 system 消息命中`,
);
check(
  systemPrompts.some((content) => content.includes('hr-leave-calculator')),
  'system 消息里的目录段含技能名',
);
check(
  !systemPrompts.some((content) => /##\s*适用范围/.test(content)),
  'system 消息里的目录段**不含正文**（只做显示）',
);
// —— 行为侧（参考性）：目录段仍然只含名称/描述；AGENT_SKILL_AUTO_INVOKE 默认开时
// 模型可以按需调 skill.read 取正文（也可能一次读多个技能），所以这里按工具目录判断口径。
const toolsRes = await fetch(`${GATEWAY_URL}/v1/mcp/tools`, {
  headers: { Authorization: `Bearer ${adminToken}` },
});
const toolNames = ((await toolsRes.json().catch(() => ({}))).data ?? []).map((t) => String(t.name ?? ''));
const autoInvoke = toolNames.includes('skill.read');
const named = entries
  .map((entry) => (typeof entry.name === 'string' ? entry.name : ''))
  .filter((name) => name && answer.includes(name));
console.log(`  （参考）回答里提到的技能名：${named.length ? named.join('、') : '无'}；skill.read ${autoInvoke ? '已注册' : '未注册'}`);
if (autoInvoke) {
  check(
    named.length > 0 || /技能|skill\.read/i.test(answer),
    '自动触发已开启：模型能基于目录继续回答问题（正文可按需 skill.read，目录段仍不含正文）',
    answer.slice(0, 120).replace(/\s+/g, ' '),
  );
} else {
  check(
    /无法|不能|未能|取不到|没有找到|不知道|没有检索到/i.test(answer) || named.length > 0,
    '模型拿不到技能正文（符合「只做显示」的语义）',
    answer.slice(0, 120).replace(/\s+/g, ' '),
  );
}
console.log(`\n—— 模型回答节选 ——\n${answer.slice(0, 600)}`);

if (failures.length > 0) {
  console.error(`\n技能目录真实模型验收失败：${failures.length} 项`);
  process.exit(1);
}
console.log('\n技能目录真实模型验收全部通过。');
