#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { requiredPasswordFor } from './demo-credentials.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LIB_DIR = resolve(ROOT, '.cache/chromium-libs');
if (existsSync(LIB_DIR) && !process.env.LD_LIBRARY_PATH?.includes(LIB_DIR)) {
  process.env.LD_LIBRARY_PATH = `${LIB_DIR}:${process.env.LD_LIBRARY_PATH ?? ''}`;
}
const CONSOLE_URL = process.env.EAP_CONSOLE_URL ?? 'http://127.0.0.1:5173';
const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const approvalIds = [];
const results = [];
let failures = 0;

function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  if (!ok) failures += 1;
  console.log(`  ${ok ? '✅' : '❌'} ${name}${detail ? ` —— ${detail}` : ''}`);
}

async function login(page, username) {
  await page.goto(CONSOLE_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.login-card', { timeout: 20000 });
  await page.getByRole('button', { name: '使用企业账号登录', exact: true }).click();
  await page.waitForURL(/protocol\/openid-connect\/auth/, { timeout: 20000 });
  await page.fill('#username', username);
  await page.fill('#password', requiredPasswordFor(username));
  await Promise.all([
    page.waitForURL(/\/auth\/callback/, { timeout: 25000 }),
    page.click('#kc-login'),
  ]);
  await page.waitForSelector('.app-shell', { timeout: 25000 });
}

async function createApproval(page, index) {
  const result = await page.evaluate(async ({ index: current, marker }) => {
    const token = localStorage.getItem('eap.token');
    const response = await fetch('/v1/knowledge/docs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({
        id: `verify-approval-pagination-${marker}-${current}`,
        title: `审批分页-${marker}-${current}`,
        content: '审批服务端游标分页浏览器验收，不执行真实写入。',
        deptId: 'dept-general',
        sensitivity: 'internal',
      }),
    });
    const body = await response.json().catch(() => ({}));
    return { status: response.status, approvalId: body.data?.approvalId };
  }, { index, marker: suffix });
  if (result.status === 202 && result.approvalId) approvalIds.push(result.approvalId);
  return result;
}

async function decide(page, id) {
  return page.evaluate(async (approvalId) => {
    const token = localStorage.getItem('eap.token');
    const response = await fetch(`/v1/admin/approvals/${approvalId}/decide`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ decision: 'rejected' }),
    });
    return response.status;
  }, id);
}

const browserEnv = { ...process.env };
delete browserEnv.DISPLAY;
const browser = await chromium.launch({ headless: true, channel: 'chromium', env: browserEnv });
let admin;
let manager;
try {
  admin = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  manager = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await login(admin, 'eap-admin');
  await login(manager, 'eap-manager');
  for (let index = 0; index < 11; index += 1) {
    const created = await createApproval(admin, index);
    if (created.status !== 202) throw new Error(`创建第 ${index + 1} 条审批失败：HTTP ${created.status}`);
  }
  await manager.getByRole('button', { name: '审批中心', exact: true }).click();
  await manager.waitForSelector('h1:has-text("审批中心")');
  const pager = manager.getByRole('navigation', { name: '审批列表分页', exact: true });
  await pager.waitFor();
  check('第一页恰好 10 条可见审批', await manager.locator('.approval-list article:visible').count() === 10);
  const firstPageText = await manager.locator('.approval-list').innerText();
  await pager.getByRole('button', { name: '下一页', exact: true }).click();
  await manager.locator(`article:visible:has-text("审批分页-${suffix}-0")`).waitFor({ timeout: 15000 });
  const secondPageText = await manager.locator('.approval-list').innerText();
  const secondLabel = await pager.locator('span').filter({ hasText: /^第 \d+ 页$/ }).innerText();
  check('下一页使用服务端游标到达最老记录', secondLabel.includes('第 2 页')
    && !firstPageText.includes(`审批分页-${suffix}-0`) && secondPageText.includes(`审批分页-${suffix}-0`));
  await pager.getByRole('button', { name: '上一页', exact: true }).click();
  await manager.locator(`article:visible:has-text("审批分页-${suffix}-10")`).waitFor({ timeout: 15000 });
  check('上一页恢复第一页且最新记录可见', (await pager.innerText()).includes('第 1 页'));

  // 审批 CSV 导出：当前状态筛选下真实下载并校验文件名/BOM/表头与内容
  const [download] = await Promise.all([
    manager.waitForEvent('download'),
    manager.getByRole('button', { name: '导出 CSV', exact: true }).click(),
  ]);
  const csvPath = await download.path();
  const csvText = csvPath ? readFileSync(csvPath, 'utf8') : '';
  check('审批导出 CSV 可下载（文件名/UTF-8 BOM/表头/待审批内容）',
    download.suggestedFilename().startsWith('approvals-')
    && download.suggestedFilename().endsWith('.csv')
    && csvText.includes('\uFEFF')
    && csvText.includes('id,status,tenant_id,user_id')
    && csvText.includes(`审批分页-${suffix}-10`)
    && csvText.includes(`审批分页-${suffix}-0`));
} catch (error) {
  check('审批分页浏览器验收完成', false, error instanceof Error ? error.message : String(error));
} finally {
  const cleanupErrors = [];
  if (manager) {
    for (const id of approvalIds) {
      const status = await decide(manager, id).catch(() => 0);
      if (![200, 404, 409].includes(status)) cleanupErrors.push(`${id}:${status}`);
    }
  }
  check('分页临时审批全部清理', cleanupErrors.length === 0, cleanupErrors.join(' | '));
  await browser.close();
}
console.log(`\n审批分页浏览器验收：通过 ${results.length - failures} 项，失败 ${failures} 项`);
process.exit(failures ? 1 : 0);
