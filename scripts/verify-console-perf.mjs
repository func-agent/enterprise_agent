/**
 * 控制台首屏性能预算验收（本地轻栈/全栈，纳入 full 套件）。
 * 预算：聊天首屏 JS 传输 <= 2.5MB 且 LCP <= 5000ms；知识库/资料空间按需增量 JS 各 <= 350KB/300KB 且 LCP <= 6000ms。
 * 用法：node scripts/verify-console-perf.mjs [控制台地址]
 */
import { requiredPasswordFor } from './demo-credentials.mjs';
import { chromium } from 'playwright';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LIB_DIR = resolve(ROOT, '.cache/chromium-libs');
if (existsSync(LIB_DIR) && !process.env.LD_LIBRARY_PATH?.includes(LIB_DIR)) {
  process.env.LD_LIBRARY_PATH = `${LIB_DIR}:${process.env.LD_LIBRARY_PATH ?? ''}`;
}
const BROWSER_ENV = { ...process.env };
delete BROWSER_ENV.DISPLAY;
const CONSOLE_URL = process.argv[2] ?? process.env.EAP_CONSOLE_URL ?? 'http://127.0.0.1:5173';
const ADMIN_USER = process.env.EAP_ADMIN_USER ?? 'eap-admin';
const CHAT_JS_BUDGET = 2_500_000;
const LCP_BUDGET = 5000;

let failures = 0;
function check(name, ok, detail = '') {
  if (!ok) failures += 1;
  console.log(`  ${ok ? '✅' : '❌'} ${name}${detail ? ` —— ${detail}` : ''}`);
}

async function login(page, username) {
  await page.goto(CONSOLE_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.login-card', { timeout: 20000 });
  await page.locator('button', { hasText: '使用企业账号登录' }).first().click();
  await page.waitForURL(/protocol\/openid-connect\/auth/, { timeout: 20000 });
  await page.fill('#username', username);
  await page.fill('#password', requiredPasswordFor(username));
  await Promise.all([page.waitForURL(/\/auth\/callback/, { timeout: 25000 }), page.click('#kc-login')]);
  await page.waitForSelector('.app-shell', { timeout: 25000 });
}

async function metrics(page) {
  return page.evaluate(() => {
    const resources = performance.getEntriesByType('resource');
    const jsBytes = resources
      .filter((entry) => entry.name.includes('.js'))
      .reduce((sum, entry) => sum + (entry.transferSize || entry.encodedBodySize || 0), 0);
    return { jsBytes, lcp: window.__eapLcp ?? 0 };
  });
}

async function main() {
  const browser = await chromium.launch({ headless: true, channel: 'chromium', env: BROWSER_ENV });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.addInitScript(() => {
    window.__eapLcp = 0;
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) window.__eapLcp = Math.max(window.__eapLcp, entry.startTime);
      }).observe({ type: 'largest-contentful-paint', buffered: true });
    } catch { /* unsupported */ }
  });
  try {
    await login(page, ADMIN_USER);
    await page.waitForTimeout(1000);
    const chat = await metrics(page);
    check('聊天首屏 JS 传输 <= 2.5MB', chat.jsBytes > 0 && chat.jsBytes <= CHAT_JS_BUDGET, `${(chat.jsBytes / 1024).toFixed(0)} KB`);
    check('聊天首屏 LCP <= 5000ms', chat.lcp === 0 || chat.lcp <= LCP_BUDGET, `${chat.lcp.toFixed(0)} ms`);

    const beforeKnowledge = chat.jsBytes;
    await page.getByRole('button', { name: '知识库', exact: true }).click();
    await page.waitForSelector('h1:has-text("知识库")', { timeout: 15000 });
    await page.waitForTimeout(600);
    const knowledge = await metrics(page);
    check('知识库按需增量 JS <= 350KB', knowledge.jsBytes - beforeKnowledge <= 350_000,
      `+${((knowledge.jsBytes - beforeKnowledge) / 1024).toFixed(0)} KB`);
    check('知识库首屏 LCP <= 6000ms', knowledge.lcp === 0 || knowledge.lcp <= 6000, `${knowledge.lcp.toFixed(0)} ms`);

    const beforeLibrary = knowledge.jsBytes;
    await page.getByRole('button', { name: '资料空间', exact: true }).click();
    await page.waitForSelector('h1:has-text("资料空间")', { timeout: 15000 });
    await page.waitForTimeout(600);
    const library = await metrics(page);
    check('资料空间按需增量 JS <= 300KB', library.jsBytes - beforeLibrary <= 300_000,
      `+${((library.jsBytes - beforeLibrary) / 1024).toFixed(0)} KB`);
    check('资料空间首屏 LCP <= 6000ms', library.lcp === 0 || library.lcp <= 6000, `${library.lcp.toFixed(0)} ms`);
  } finally {
    await browser.close();
  }
  console.log('\n════════════════════════════════════════════════════');
  if (failures === 0) {
    console.log(' ✅ 首屏性能预算验收通过');
    process.exit(0);
  }
  console.log(` ❌ 首屏性能预算验收失败：${failures} 项`);
  process.exit(1);
}

main().catch((err) => { console.error(err); process.exit(1); });
