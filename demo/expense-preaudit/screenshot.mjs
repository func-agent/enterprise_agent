/**
 * 控制台截图。
 * 用法：EAP_WORKFLOW_ID=<工作流ID> [EAP_RUN_ID=<运行ID>] node demo/expense-preaudit/screenshot.mjs
 */
import { chromium } from 'playwright';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requiredPassword } from '../../scripts/demo-credentials.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const LIB_DIR = `${ROOT}/.cache/chromium-libs`;
if (existsSync(LIB_DIR) && !process.env.LD_LIBRARY_PATH?.includes(LIB_DIR)) {
  process.env.LD_LIBRARY_PATH = `${LIB_DIR}:${process.env.LD_LIBRARY_PATH ?? ''}`;
}
const BROWSER_ENV = { ...process.env };
delete BROWSER_ENV.DISPLAY;

const CONSOLE = process.env.EAP_CONSOLE_URL ?? 'http://127.0.0.1:5173';
const WORKFLOW_ID = process.env.EAP_WORKFLOW_ID;
const RUN_ID = process.argv[2] ?? process.env.EAP_RUN_ID ?? '';
mkdirSync(resolve(HERE, 'screenshots'), { recursive: true });

async function login(page, username, password) {
  await page.goto(CONSOLE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.login-card', { timeout: 20000 });
  await page.locator('button', { hasText: '使用企业账号登录' }).first().click();
  await page.waitForURL(/protocol\/openid-connect\/auth/, { timeout: 20000 });
  await page.waitForSelector('#username', { timeout: 20000 });
  await page.fill('#username', username);
  await page.fill('#password', password);
  await Promise.all([
    page.waitForURL(/\/auth\/callback/, { timeout: 25000 }),
    page.click('#kc-login'),
  ]);
  await page.waitForSelector('.app-shell', { timeout: 25000 });
}

if (!WORKFLOW_ID) {
  console.error('缺少 EAP_WORKFLOW_ID，请先执行 setup-workflow.mjs');
  process.exit(1);
}

const browser = await chromium.launch({ env: BROWSER_ENV, args: ['--no-sandbox'] });
try {
  const context = await browser.newContext({ viewport: { width: 1680, height: 1050 } });
  const page = await context.newPage();
  await login(page, 'eap-demo', requiredPassword('EAP_DEMO_PASSWORD'));
  await page.goto(`${CONSOLE}/#/workflows/${WORKFLOW_ID}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.react-flow', { timeout: 25000 });
  await page.screenshot({ path: resolve(HERE, 'screenshots/editor.png') });
  console.log('截图：editor.png');

  if (RUN_ID) {
    await page.goto(`${CONSOLE}/#/workflows/${WORKFLOW_ID}/runs/${RUN_ID}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('text=步骤时间线', { timeout: 25000 });
    await page.screenshot({ path: resolve(HERE, 'screenshots/run.png') });
    console.log('截图：run.png');
  }
  await context.close();

  const adminContext = await browser.newContext({ viewport: { width: 1680, height: 1050 } });
  const adminPage = await adminContext.newPage();
  await login(adminPage, 'eap-admin', requiredPassword('EAP_ADMIN_PASSWORD'));
  await adminPage.getByRole('button', { name: '知识库', exact: true }).click();
  await adminPage.waitForSelector('h1:has-text("知识库")', { timeout: 15000 });
  await adminPage.screenshot({ path: resolve(HERE, 'screenshots/knowledge.png') });
  console.log('截图：knowledge.png');
  await adminContext.close();
} finally {
  await browser.close();
}
