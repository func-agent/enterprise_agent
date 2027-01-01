#!/usr/bin/env node
/**
 * **应用（应用与配额）管理**浏览器验收。
 *
 * 覆盖：平台管理员在「预算看板」看到「应用与配额」（含应用级用量列：已用成本 / 已用 Token /
 * 请求数 / 使用率）→ 新建应用 → 列表出现且状态启用 → 编辑改名并停用 → 状态变停用，
 * 且停用后不出现在 `/v1/apps`（应用上下文选择器的数据源）里 → 未引用应用可二次确认删除；
 * 控制台无异常。
 *
 * 用法：node scripts/verify-console-app-admin.mjs
 * 前置：本地全栈运行（网关 8080 / 控制台 5173）＋企业账号。
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { requiredPasswordFor } from './demo-credentials.mjs';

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
try {
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  const errors = [];
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('pageerror', (error) => errors.push(String(error)));

  // 登录平台管理员
  await page.goto(CONSOLE_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.login-card', { timeout: 20000 });
  await page.getByRole('button', { name: '使用企业账号登录', exact: true }).click();
  await page.waitForURL(/protocol\/openid-connect\/auth/, { timeout: 20000 });
  await page.fill('#username', 'eap-admin');
  await page.fill('#password', requiredPasswordFor('eap-admin'));
  await Promise.all([
    page.waitForURL(/\/auth\/callback/, { timeout: 25000 }),
    page.click('#kc-login'),
  ]);
  await page.waitForSelector('.app-shell', { timeout: 25000 });

  await page.getByRole('button', { name: '预算看板', exact: true }).first().click();
  await page.waitForSelector('h1:has-text("预算看板")', { timeout: 15000 });
  const budgetTabs = page.getByRole('tablist', { name: '预算看板内容', exact: true });
  await budgetTabs.waitFor({ timeout: 15000 });
  assert.equal(await page.getByRole('tab', { name: '租户预算', exact: true }).getAttribute('aria-selected'), 'true');
  const appTab = page.getByRole('tab', { name: '应用与配额', exact: true });
  await appTab.click();
  assert.equal(await appTab.getAttribute('aria-selected'), 'true');
  await page.getByRole('heading', { name: '应用与配额', exact: true }).waitFor({ timeout: 15000 });
  console.log('通过：预算看板使用「租户预算 / 应用与配额」Tab 切换');
  const tableText = await page.locator('table').first().innerText();
  for (const header of ['已用成本', '已用 Token', '请求数', '使用率']) {
    assert(tableText.includes(header), `应用与配额表应含列「${header}」`);
  }
  console.log('通过：应用与配额表含应用级用量列');

  const stamp = Date.now();
  const appId = `app-e2e-${stamp}`;
  const appName = `E2E应用${stamp}`;
  await page.getByRole('button', { name: '新建应用', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();
  await dialog.locator('#app-form-id').fill(appId);
  await dialog.locator('#app-form-name').fill(appName);
  await dialog.locator('#app-form-qps').fill('15');
  await dialog.locator('#app-form-tokens').fill('12000');
  await dialog.locator('#app-form-budget').fill('12.5');
  await dialog.getByRole('button', { name: '保存应用', exact: true }).click();
  await dialog.waitFor({ state: 'detached', timeout: 10000 });

  const row = page.locator('table tbody tr', { hasText: appId }).first();
  await row.waitFor({ timeout: 10000 });
  const createdText = await row.innerText();
  assert(createdText.includes(appName) && createdText.includes('启用'), `新建应用行不符：${createdText}`);
  console.log(`通过：新建应用 ${appId} 成功并显示启用`);

  // 编辑：改名 + 停用
  await row.getByRole('button', { name: `编辑应用 ${appName}` }).click();
  const editDialog = page.getByRole('dialog');
  await editDialog.waitFor();
  await editDialog.locator('#app-form-name').fill(`${appName}-停用`);
  await editDialog.locator('input[type="checkbox"]').uncheck();
  await editDialog.getByRole('button', { name: '保存应用', exact: true }).click();
  await editDialog.waitFor({ state: 'detached', timeout: 10000 });
  const disabledRow = page.locator('table tbody tr', { hasText: appId }).first();
  await page.waitForFunction((id) => {
    const rows = [...document.querySelectorAll('table tbody tr')];
    const target = rows.find((item) => item.textContent?.includes(id));
    return Boolean(target?.textContent?.includes('停用'));
  }, appId, { timeout: 10000 });
  assert((await disabledRow.innerText()).includes(`${appName}-停用`), '编辑后的应用名应更新');
  console.log('通过：编辑应用改名并停用成功');

  // 停用后不再出现在 /v1/apps（应用上下文选择器只列启用应用）
  const visibleIds = await page.evaluate(async () => {
    const res = await fetch('/v1/apps', { headers: { Authorization: `Bearer ${localStorage.getItem('eap.token')}` } });
    const payload = await res.json();
    return (payload.data ?? []).map((item) => item.id);
  });
  assert(!visibleIds.includes(appId), '停用后的应用不应出现在 /v1/apps');
  console.log('通过：停用应用不出现在 /v1/apps 选择器数据源');

  // 预算看板下发应用级用量（apps 数组含该应用）
  const budgetApps = await page.evaluate(async () => {
    const res = await fetch('/v1/admin/budget', { headers: { Authorization: `Bearer ${localStorage.getItem('eap.token')}` } });
    const payload = await res.json();
    return Array.isArray(payload.apps) ? payload.apps : null;
  });
  assert(budgetApps, '预算看板应返回 apps 数组');
  const appUsage = budgetApps.find((item) => item.appId === appId);
  assert(appUsage, '预算看板 apps 应包含刚创建的应用');
  assert.equal(appUsage.requests, 0, '未使用应用的请求数应为 0');
  assert.equal(typeof appUsage.ratio, 'number', '应用用量应带 ratio');
  console.log('通过：预算看板返回应用级用量（成本/Token/请求数/使用率）');

  // 未引用应用：对话框内二次确认删除
  await disabledRow.getByRole('button', { name: `编辑应用 ${appName}-停用` }).click();
  const deleteDialog = page.getByRole('dialog');
  await deleteDialog.waitFor();
  await deleteDialog.getByRole('button', { name: '删除应用', exact: true }).click();
  await deleteDialog.getByRole('button', { name: '确认删除（不可恢复）', exact: true }).click();
  await deleteDialog.waitFor({ state: 'detached', timeout: 10000 });
  await page.waitForFunction((id) => {
    const rows = [...document.querySelectorAll('table tbody tr')];
    return !rows.some((item) => item.textContent?.includes(id));
  }, appId, { timeout: 10000 });
  console.log('通过：未引用应用可二次确认删除并从列表消失');

  assert.equal(errors.length, 0, `控制台不应有异常：${errors.join(' | ')}`);
  console.log('应用管理浏览器验收通过。');
} finally {
  await browser.close().catch(() => undefined);
}
