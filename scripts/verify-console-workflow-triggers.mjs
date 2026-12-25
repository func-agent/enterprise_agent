#!/usr/bin/env node
/**
 * 控制台工作流触发器管理 + 列表页快捷发起入口的浏览器验收。
 *
 * 覆盖：
 *   ① 工作流列表「发起运行」入口：打开对话框、非法 JSON 被前端拦住（不发请求）；
 *   ② 编辑器「触发器」对话框：选应用上下文（config.appId）→ 创建定时（cron）触发器 →
 *      展示下次触发时间 → 停用 → 启用 → 立即触发（真实拉起运行并跳到运行详情，
 *      运行的 appId 与触发器一致）；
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
  // 立即触发真跑要求工作流已发布（worker 会拒绝草稿）——优先挑已发布的演示工作流
  const workflowId = await admin.evaluate(async () => {
    const response = await fetch('/api/workflows?limit=50', {
      headers: { Authorization: `Bearer ${localStorage.getItem('eap.token')}` },
    });
    const payload = await response.json();
    const items = payload.data ?? [];
    return (items.find((item) => item.latestPublishedVersion) ?? items[0])?.id ?? '';
  });
  assert(workflowId, '需要至少一个工作流（演示数据应已播种）');
  await admin.evaluate((id) => { window.location.hash = `#/workflows/${encodeURIComponent(id)}`; }, workflowId);
  await admin.getByRole('button', { name: '触发器', exact: true }).waitFor({ timeout: 20000 });
  // 编辑器顶部的应用上下文选择器（节点技能下拉与运行请求共用 appId）
  const appSelector = admin.getByRole('combobox', { name: '工作流应用上下文' });
  await appSelector.waitFor({ state: 'visible' });
  await admin.waitForFunction(() => document.querySelector('select[aria-label="工作流应用上下文"] option[value="app-finance"]'));
  await appSelector.selectOption('app-finance');
  assert.equal(await appSelector.inputValue(), 'app-finance');
  await appSelector.selectOption('');
  console.log('通过：工作流编辑器有应用上下文选择器，可选财务应用');
  await admin.getByRole('button', { name: '触发器', exact: true }).click();
  let dialog = admin.getByRole('dialog');
  await dialog.waitFor();
  await dialog.getByText(/触发器 ·/).waitFor({ timeout: 5000 });
  // 等打开时的列表加载完成（vite preview 反代偶有百毫秒级延迟；过早提交会与初始 load 竞争）
  await admin.waitForTimeout(1200);

  // 记录基线触发器：本轮只清理自己创建的，绝不误删用户已有触发器
  const listTriggersViaApi = () => admin.evaluate(async (id) => {
    const res = await fetch(`/api/workflow-triggers?workflowId=${encodeURIComponent(id)}`, {
      headers: { Authorization: `Bearer ${localStorage.getItem('eap.token')}` },
    });
    const payload = await res.json();
    return (payload.data ?? []).map((item) => ({ id: item.id, kind: item.kind, config: item.config }));
  }, workflowId);
  const baseline = await listTriggersViaApi();
  const baselineIds = new Set(baseline.map((item) => item.id));

  // ② 定时触发器：选应用上下文（config.appId）→ 创建（唯一 cron）→ 下次触发时间 → 停用 → 启用
  const triggerApp = dialog.getByRole('combobox', { name: '触发器应用上下文' });
  await triggerApp.waitFor({ state: 'visible' });
  await triggerApp.selectOption('app-finance');
  assert.equal(await triggerApp.inputValue(), 'app-finance');
  const cron = `${Math.floor(Math.random() * 60)} ${Math.floor(Math.random() * 24)} * * *`;
  await dialog.getByLabel('cron 表达式').fill(cron);
  await dialog.getByRole('button', { name: '添加触发器', exact: true }).click();
  const scheduleRow = dialog.locator('li', { hasText: cron }).first();
  await scheduleRow.waitFor({ timeout: 15000 });
  assert((await scheduleRow.innerText()).includes('已启用'), '新定时触发器应为已启用');
  const createdTrigger = (await listTriggersViaApi()).find((item) => !baselineIds.has(item.id) && item.kind === 'schedule');
  assert(createdTrigger, '应能经 API 查到新建的定时触发器');
  assert.equal(createdTrigger.config?.appId, 'app-finance', '触发器 config.appId 应保存所选应用上下文');
  // 定时触发器展示下次触发时间（来自 Temporal schedule describe；最多等几秒）
  await scheduleRow.getByText(/下次触发：/).waitFor({ timeout: 8000 }).catch(() => undefined);
  assert((await scheduleRow.innerText()).includes('下次触发：'), '定时触发器应展示下次触发时间');
  assert.equal(await scheduleRow.getByRole('button', { name: '立即触发', exact: true }).count(), 1, '应有「立即触发」按钮');
  await scheduleRow.getByRole('button', { name: '停用', exact: true }).click();
  await admin.waitForFunction((needle) => {
    const rows = [...document.querySelectorAll('[role="dialog"] li')];
    const row = rows.find((item) => item.textContent?.includes(needle));
    return row?.textContent?.includes('已停用');
  }, cron);
  await scheduleRow.getByRole('button', { name: '启用', exact: true }).click();
  await admin.waitForFunction((needle) => {
    const rows = [...document.querySelectorAll('[role="dialog"] li')];
    const row = rows.find((item) => item.textContent?.includes(needle));
    return row?.textContent?.includes('已启用');
  }, cron);
  console.log('通过：定时触发器可创建（含下次触发时间与立即触发按钮）、停用并重新启用');

  // 立即触发真跑：202 返回 runId → 关闭对话框并跳运行详情；运行 appId 继承触发器配置
  await scheduleRow.getByRole('button', { name: '立即触发', exact: true }).click();
  await admin.waitForFunction(() => /#\/workflows\/[^/]+\/runs\/[^/]+/.test(location.hash), undefined, { timeout: 20000 });
  const firedRunId = await admin.evaluate(() => decodeURIComponent(location.hash.split('/runs/')[1] ?? ''));
  assert(firedRunId, '立即触发后应跳转到运行详情（hash 带 runId）');
  const firedRun = await admin.evaluate(async (runId) => {
    const res = await fetch(`/api/workflow-runs/${encodeURIComponent(runId)}`, {
      headers: { Authorization: `Bearer ${localStorage.getItem('eap.token')}` },
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  }, firedRunId);
  assert.equal(firedRun.status, 200, '刚触发的运行应可查询');
  assert.equal(firedRun.body?.data?.appId, 'app-finance', '立即触发的运行 appId 应继承触发器 config.appId');
  console.log(`通过：立即触发真实拉起运行 ${firedRunId.slice(0, 8)} 且继承 appId=app-finance`);

  // 回到编辑器重新打开触发器对话框，继续 Webhook 与清理步骤
  await admin.evaluate((id) => { window.location.hash = `#/workflows/${encodeURIComponent(id)}`; }, workflowId);
  await admin.getByRole('button', { name: '触发器', exact: true }).waitFor({ timeout: 20000 });
  await admin.getByRole('button', { name: '触发器', exact: true }).click();
  const dialog2 = admin.getByRole('dialog');
  await dialog2.waitFor();
  // 重新绑定外层的 dialog 变量为新的对话框（后续 Webhook/清理都操作它）
  // eslint-disable-next-line no-global-assign
  dialog = dialog2;
  await admin.waitForTimeout(1200);

  // ③ Webhook 触发器：一次性私钥提示
  await dialog.getByLabel('触发器类型').selectOption('webhook');
  await dialog.getByRole('button', { name: '添加触发器', exact: true }).click();
  await dialog.locator('li', { hasText: 'Webhook' }).first().waitFor({ timeout: 10000 });
  await dialog.getByText('Webhook 私钥仅显示这一次').waitFor({ timeout: 5000 });
  await dialog.getByText(/回调路径：\/api\/workflow-hooks\//).waitFor({ timeout: 5000 });
  console.log('通过：Webhook 触发器创建后显示一次性私钥与回调路径');

  // ④ 只删除本轮新建的两个触发器（经 UI 二次确认），基线触发器必须保持不动
  const created = (await listTriggersViaApi()).filter((item) => !baselineIds.has(item.id));
  assert(created.length >= 2, `应至少新建 2 个触发器，实际 ${created.length}`);
  for (const item of created) {
    const deleteBtn = dialog.locator(`button[aria-label="删除触发器：${item.id}"]`);
    await deleteBtn.waitFor({ timeout: 5000 });
    await deleteBtn.click();
    await dialog.getByRole('button', { name: '确认删除', exact: true }).click();
    // 确认后 DELETE 是异步的：等到 API 里该触发器真的消失，再继续下一个（不能只看按钮消失——
    // 点「删除」进入二次确认时删按钮就已经被替换掉了）
    await admin.waitForFunction(async (id) => {
      const res = await fetch(`/api/workflow-triggers?workflowId=${encodeURIComponent(window.location.hash.split('/')[2] ?? '')}`, {
        headers: { Authorization: `Bearer ${localStorage.getItem('eap.token')}` },
      });
      const payload = await res.json();
      return !(payload.data ?? []).some((trigger) => trigger.id === id);
    }, item.id, { timeout: 8000 });
  }
  const after = await listTriggersViaApi();
  const remainingIds = new Set(after.map((item) => item.id));
  assert(!after.some((item) => !baselineIds.has(item.id)), '本轮新建的触发器应全部删除');
  for (const id of baselineIds) assert(remainingIds.has(id), `基线触发器 ${id} 不应被误删`);
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  console.log('通过：仅临时触发器被删除并二次确认，基线触发器不受影响');

  assert.equal(errors.length, 0, `控制台不应有异常：${errors.join(' | ')}`);
  console.log('工作流触发器与发起入口验收通过。');
} finally {
  for (const context of contexts) await context.close().catch(() => undefined);
  await browser.close().catch(() => undefined);
}
