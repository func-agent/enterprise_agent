#!/usr/bin/env node
import { requiredPasswordFor } from './demo-credentials.mjs';

/**
 * 技能的两条「取正文」路径验收：
 *
 *   A. **用户显式 @（`@技能` 选择器）** —— 控制台输入框里挑中的技能，
 *      它的**正文**会被直接拼进本轮 system 提示（`<skills-active>` 段）。
 *      证据：网关 trace 里的 system 消息。
 *   B. **模型自动取（`AGENT_SKILL_AUTO_INVOKE`，默认开）** —— 注册 `skill.read` 工具，
 *      模型自己决定取哪个技能。证据：网关的工具目录里出现 `skill.read`。
 *
 * 需要 Keycloak + 全栈（不在 CI）。A 用 internal 密级账号跑
 * （confidential 身份会被 `deny-confidential-egress` 策略拦住 —— 那是策略故意 fail-closed）。
 */
import { chromium } from 'playwright';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONSOLE_URL = process.argv[2] ?? process.env.EAP_CONSOLE_URL ?? 'http://127.0.0.1:5173';
const GATEWAY_URL = process.env.EAP_GATEWAY_URL ?? 'http://127.0.0.1:8080';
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

async function login(user, password) {
  const browser = await chromium.launch({ headless: true, channel: 'chromium', env: BROWSER_ENV });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(CONSOLE_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.login-card', { timeout: 20000 });
  await page.locator('button', { hasText: '使用企业账号登录' }).first().click();
  await page.waitForURL(/protocol\/openid-connect\/auth/, { timeout: 20000 });
  await page.fill('#username', user);
  await page.fill('#password', password);
  await Promise.all([page.waitForURL(/\/auth\/callback/, { timeout: 20000 }), page.click('#kc-login')]);
  await page.waitForSelector('.app-shell', { timeout: 20000 });
  const token = await page.evaluate(() => localStorage.getItem('eap.token'));
  return { browser, page, token };
}

/* ---------- A. 用户显式 @ 技能 ---------- */
const demo = await login(USER, PASSWORD);
const catalog = await (await fetch(`${GATEWAY_URL}/v1/skills/catalog`, {
  headers: { Authorization: `Bearer ${demo.token}` },
})).json();
const entries = Array.isArray(catalog.data) ? catalog.data : [];
check(entries.length > 0, '运行面目录接口返回技能', `${entries.length} 个`);

// —— 在输入框里用「@技能」选择器挑一张 ——
const picker = demo.page.getByRole('button', { name: '选择技能' });
await picker.waitFor({ timeout: 20000 });
await picker.click();
// ⚠ 必须限定在浮层内：侧边栏的「最近工作任务」标题里也可能出现技能名
//   （比如历史会话的标题），不限定的 .first() 会点到侧边栏条目而不是选项。
const option = demo.page.locator('[data-slot="popover-content"] button').filter({ hasText: 'hr-leave-calculator' }).first();
await option.waitFor({ timeout: 10000 });
await option.click();
await demo.page.keyboard.press('Escape');
await demo.page.waitForTimeout(500);
// 触发按钮的可访问名恒为「选择技能」（aria-label），可见文案才随选中数变
// —— 不能用 /技能/ 这种模糊匹配去点它：问题文本或其它按钮里也可能出现「技能」二字。
const triggerText = await demo.page.getByRole('button', { name: '选择技能', exact: true }).innerText();
check(triggerText.includes('1'), '选择器里勾选后按钮显示已选数量', triggerText.trim());

const composer = demo.page.locator('textarea.aui-composer-input');
await composer.waitFor({ timeout: 20000 });
await composer.fill('按技能给我算一下入职第一年的年假天数。');
await demo.page.locator('.aui-composer-send').click();
await demo.page.waitForFunction(() => {
  const nodes = document.querySelectorAll('[data-slot="aui_assistant-message-content"]');
  return [...nodes].some((n) => (n.textContent ?? '').trim().length > 20);
}, undefined, { timeout: 180000 });
await demo.page.waitForSelector('.aui-composer-send', { timeout: 180000 });
const answer = await demo.page.evaluate(() => {
  const nodes = document.querySelectorAll('[data-slot="aui_assistant-message-content"]');
  return [...nodes].map((n) => (n.textContent ?? '').trim()).join('\n');
});
await demo.browser.close();

// —— 证据：trace 里的 system 消息 ——
const admin = await login('eap-admin', requiredPasswordFor('eap-admin'));
const traces = await (await fetch(`${GATEWAY_URL}/v1/admin/traces?limit=20`, {
  headers: { Authorization: `Bearer ${admin.token}` },
})).json();
await admin.browser.close();
const systemPrompts = (traces.data ?? [])
  .map((trace) => (Array.isArray(trace.input) ? trace.input : []))
  .flat()
  .filter((message) => message?.role === 'system')
  .map((message) => String(message.content ?? ''));
const withActive = systemPrompts.filter((content) => content.includes('<skills-active>'));
check(withActive.length > 0, 'system 消息里带 `<skills-active>` 段（用户 @ 的技能正文）', `${withActive.length} 条命中`);
check(
  withActive.some((content) => content.includes('hr-leave-calculator')),
  '激活段里是所选技能（hr-leave-calculator）',
);
check(
  answer.length > 20,
  '模型给出了回答',
  `${answer.length} 字`,
);
console.log(`\n—— 模型回答节选 ——\n${answer.slice(0, 500)}`);

/* ---------- B. 模型自动取（AGENT_SKILL_AUTO_INVOKE） ---------- */
const tools = await (await fetch(`${GATEWAY_URL}/v1/mcp/tools`, {
  headers: { Authorization: `Bearer ${demo.token}` },
})).json().catch(() => ({ data: [] }));
const names = (tools.data ?? []).map((tool) => String(tool.name ?? ''));
const autoInvoke = names.includes('skill.read');
console.log(
  `\n（参考）工具目录共 ${names.length} 个；skill.read ${autoInvoke ? '已注册' : '未注册（AGENT_SKILL_AUTO_INVOKE=false）'}`,
);
// `AGENT_SKILL_AUTO_INVOKE` 默认是开（见第五节：默认打开自动触发）——
// 只有显式传 EAP_EXPECT_SKILL_AUTO_INVOKE=false（关掉开关后重启服务）才期望不注册。
if (process.env.EAP_EXPECT_SKILL_AUTO_INVOKE === 'false') {
  check(!autoInvoke, '关掉自动触发后不应注册 skill.read（只做显示）');
} else {
  check(autoInvoke, '默认打开自动触发，工具目录里应有 skill.read', names.join(', ').slice(0, 120));
}

if (failures.length > 0) {
  console.error(`\n技能两条路径验收失败：${failures.length} 项`);
  process.exit(1);
}
console.log('\n技能两条路径（用户 @ / 模型自动取）验收通过。');
