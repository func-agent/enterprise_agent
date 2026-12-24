#!/usr/bin/env node
/**
 * 控制台工作流触发器管理 + 列表页快捷发起入口的浏览器验收。
 *
 * 覆盖：
 *   ① 工作流列表「发起运行」入口：打开对话框、非法 JSON 被前端拦住（不发请求）；
 *   ② 编辑器「触发器」对话框：创建定时（cron）触发器 → 停用 → 启用；
 *   ③ 创建 Webhook 触发器：一次性私钥提示出现（仅显示一次）；
 *   ④ 删除全部临时触发器并清理干净；控制台无异常。
 *
 * 用法：node scripts/verify-console-workflow-triggers.mjs
 * 前置：本地全栈运行（网关 8080 / agent-core 8090 / 控制台 5173）且已播种演示工作流与账号。
 */
import assert from 'node:assert/strict';
import { requiredPasswordFor } from './demo-credentials.mjs';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONSOLE_URL = process.env.EAP_CONSOLE_URL ?? 'http://127.0.0.1:5173';
const LIB_DIR = resolve(ROOT, '.cache/chromium-libs');
if (existsSync(LIB_DIR) && !process.env.LD_LIBRARY_PATH?.includes(LIB_DIR)) {
  process.env.LD_LIBRARY_PATH = `${LIB_DIR}:${process.env.LD_LIBRARY_PATH ?? ''}`;
}
const FONT_CONFIG = resolve(ROOT, '.cache/fonts/fonts.conf');
if (existsSync(FONT_CONFIG)) process.env.FONTCONFIG_FILE = FONT_CONFIG;
const BROWSER_ENV = { ...process.env };
delete BROWSER_ENV.DISPLAY;

const browser = await chromium.launch({ headless: true, channel: 'chromium', env: BROWSER_ENV });
const contexts = [];

async function login(page, username, password) {
  await page.goto(CONSOLE_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.login-card', { timeout: 20000 });
  await page.getByRole('button', { name: '使用企业账号登录', exact: true }).click();
  await page.waitForURL(/protocol\/openid-connect\/auth/, { timeout: 20000 });
  await page.fill('#username', username);
  await page.fill('#password', password);
  await Promise.all([
    page.waitForURL(/\/auth\/callback/, { timeout: 25000 }),
    page.click('#kc-login'),
  ]);
  await page.waitForSelector('.app-shell', { timeout: 25000 });
}

try {
  const adminContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  contexts.push(adminContext);
  const admin = await adminContext.newPage();
  const errors = [];
  admin.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  admin.on('pageerror', (error) => errors.push(String(error)));

  await login(
    admin,
    process.env.EAP_ADMIN_USER ?? 'eap-ops',
    requiredPasswordFor(process.env.EAP_ADMIN_USER ?? 'eap-ops'),
  );
  await admin.getByRole('button', { name: '工作流', exact: true }).first().click();
  await admin.waitForSelector('h1:has-text("工作流")', { timeout: 15000 });

  // ① 列表页「发起运行」快捷入口（输入非法 JSON 应被前端拦住，不发后端请求）
  const launch = admin.getByRole('button', { name: '发起运行', exact: true }).first();
  await launch.waitFor({ timeout: 15000 });
  await launch.click();
  const launchDialog = admin.getByRole('dialog');
  await launchDialog.waitFor();
  await launchDialog.getByLabel('运行输入（JSON）').fill('{bad json');
  await launchDialog.getByRole('button', { name: '发起运行', exact: true }).click();
  await launchDialog.getByText(/合法 JSON 对象/).waitFor({ timeout: 5000 });
  await launchDialog.getByRole('button', { name: '取消', exact: true }).click();
  await launchDialog.waitFor({ state: 'detached' });
  console.log('通过：工作流列表有「发起运行」入口，非法 JSON 被前端提示拦住');

  // 找一个工作流进入编辑器
  const workflowId = await admin.evaluate(async () => {
    const response = await fetch('/api/workflows?limit=5', {
      headers: { Authorization: `Bearer ${localStorage.getItem('eap.token')}` },
    });
    const payload = await response.json();
    return (payload.data ?? [])[0]?.id ?? '';
  });
  assert(workflowId, '需要至少一个工作流（演示数据应已播种）');
  await admin.evaluate((id) => { window.location.hash = `#/workflows/${encodeURIComponent(id)}`; }, workflowId);
  await admin.getByRole('button', { name: '触发器', exact: true }).waitFor({ timeout: 20000 });
  await admin.getByRole('button', { name: '触发器', exact: true }).click();
  const dialog = admin.getByRole('dialog');
  await dialog.waitFor();
  await dialog.getByText(/触发器 ·/).waitFor({ timeout: 5000 });

  // ② 定时触发器：创建 → 停用 → 启用
  await dialog.getByLabel('cron 表达式').fill('0 9 * * 1-5');
  await dialog.getByRole('button', { name: '添加触发器', exact: true }).click();
  const scheduleRow = dialog.locator('li', { hasText: '定时' }).first();
  await scheduleRow.waitFor({ timeout: 10000 });
  assert((await scheduleRow.innerText()).includes('已启用'), '新定时触发器应为已启用');
  await scheduleRow.getByRole('button', { name: '停用', exact: true }).click();
  await admin.waitForFunction(() => {
    const rows = [...document.querySelectorAll('[role="dialog"] li')];
    const row = rows.find((item) => item.textContent?.includes('定时'));
    return row?.textContent?.includes('已停用');
  });
  await scheduleRow.getByRole('button', { name: '启用', exact: true }).click();
  await admin.waitForFunction(() => {
    const rows = [...document.querySelectorAll('[role="dialog"] li')];
    const row = rows.find((item) => item.textContent?.includes('定时'));
    return row?.textContent?.includes('已启用');
  });
  console.log('通过：定时触发器可创建、停用并重新启用');

  // ③ Webhook 触发器：一次性私钥提示
  await dialog.getByLabel('触发器类型').selectOption('webhook');
  await dialog.getByRole('button', { name: '添加触发器', exact: true }).click();
  await dialog.locator('li', { hasText: 'Webhook' }).first().waitFor({ timeout: 10000 });
  await dialog.getByText('Webhook 私钥仅显示这一次').waitFor({ timeout: 5000 });
  await dialog.getByText(/回调路径：\/api\/workflow-hooks\//).waitFor({ timeout: 5000 });
  console.log('通过：Webhook 触发器创建后显示一次性私钥与回调路径');

  // ④ 删除全部临时触发器
  for (let i = 0; i < 5; i += 1) {
    const deleteBtn = dialog.locator('button[aria-label^="删除触发器"]').first();
    if ((await deleteBtn.count()) === 0) break;
    await deleteBtn.click();
    await dialog.getByRole('button', { name: '确认删除', exact: true }).click();
    await admin.waitForTimeout(400);
  }
  assert.equal(await dialog.locator('button[aria-label^="删除触发器"]').count(), 0, '临时触发器应全部删除');
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  console.log('通过：临时触发器全部删除并关闭对话框');

  assert.equal(errors.length, 0, `控制台不应有异常：${errors.join(' | ')}`);
  console.log('工作流触发器与发起入口验收通过。');
} finally {
  for (const context of contexts) await context.close().catch(() => undefined);
  await browser.close().catch(() => undefined);
}
