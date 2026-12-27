#!/usr/bin/env node
/**
 * 资料空间「批量回滚」浏览器验收：
 *   列表多选（仅可编辑文件）→ 批量回滚对话框（逐文件选历史版本 / 无历史版本跳过）→
 *   二次确认 → 批量接口 → 新当前版生成且历史保留 → 单测/清理。
 * 不调用模型；临时资料在 finally 中软删 + 彻底删除。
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
if (existsSync(LIB_DIR)) process.env.LD_LIBRARY_PATH = `${LIB_DIR}:${process.env.LD_LIBRARY_PATH ?? ''}`;
const FONT_CONFIG = resolve(ROOT, '.cache/fonts/fonts.conf');
if (existsSync(FONT_CONFIG)) process.env.FONTCONFIG_FILE = FONT_CONFIG;
const BROWSER_ENV = { ...process.env };
delete BROWSER_ENV.DISPLAY;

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

async function gotoLibrary(page) {
  await page.getByRole('button', { name: '资料空间', exact: true }).click();
  await page.getByRole('heading', { name: '资料空间', exact: true }).waitFor();
}

async function search(page, keyword) {
  const input = page.getByRole('textbox', { name: '搜索资料名称', exact: true });
  await input.fill(keyword);
  await input.press('Enter');
  await page.waitForTimeout(250);
}

async function cleanup(page, marker) {
  const items = await page.evaluate(async (value) => {
    const response = await fetch(`/v1/library/items?q=${encodeURIComponent(value)}`, {
      headers: { Authorization: `Bearer ${localStorage.getItem('eap.token')}` },
    });
    if (!response.ok) return [];
    return (await response.json()).data ?? [];
  }, marker);
  for (const item of items) {
    for (const suffix of ['', '/purge']) {
      await page.evaluate(async ({ id, path }) => {
        await fetch(`/v1/library/items/${encodeURIComponent(id)}${path}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${localStorage.getItem('eap.token')}` },
        });
      }, { id: item.id, path: suffix });
    }
  }
}

const marker = `batch-${Date.now().toString(36)}`;
const fileA = `${marker}-甲.md`;
const fileB = `${marker}-乙.md`;
const fileSkip = `${marker}-无历史.md`;
const browser = await chromium.launch({ headless: true, channel: 'chromium', env: BROWSER_ENV });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on('console', (message) => {
  if (message.type() === 'error') errors.push(message.text());
});
page.on('pageerror', (error) => errors.push(String(error)));

try {
  await login(page, process.env.EAP_DEMO_USER ?? 'eap-demo');
  await gotoLibrary(page);

  // 通过真实接口准备：甲/乙 各两版（v1 → v2），无历史文件只有 v1。
  const seeded = await page.evaluate(async ({ fileA, fileB, fileSkip, marker }) => {
    const token = localStorage.getItem('eap.token');
    const create = async (name, content) => {
      const params = new URLSearchParams({
        name,
        space: 'personal',
        sensitivity: 'internal',
        mimeType: 'text/markdown',
      });
      const res = await fetch(`/v1/library/files?${params}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
        body: content,
      });
      const payload = await res.json();
      if (!res.ok) throw new Error(`创建 ${name} 失败：${res.status} ${JSON.stringify(payload)}`);
      return payload.data.id;
    };
    const update = async (id, content) => {
      const res = await fetch(`/v1/library/files/${encodeURIComponent(id)}/content?mimeType=text/markdown`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
        body: content,
      });
      if (!res.ok) throw new Error(`更新内容失败：${res.status}`);
    };
    const a = await create(fileA, `${marker}-甲-v1`);
    await update(a, `${marker}-甲-v2`);
    const b = await create(fileB, `${marker}-乙-v1`);
    await update(b, `${marker}-乙-v2`);
    const skip = await create(fileSkip, `${marker}-无历史-v1`);
    return { a, b, skip };
  }, { fileA, fileB, fileSkip, marker });

  await page.reload({ waitUntil: 'domcontentloaded' });
  await gotoLibrary(page);
  await search(page, marker);
  for (const name of [fileA, fileB, fileSkip]) {
    await page.locator('tbody button').filter({ hasText: name }).first().waitFor({ timeout: 10000 });
  }
  console.log('通过：准备两个双版本文件与一个无历史文件');

  // 勾选三个文件 → 工具条出现 → 打开批量回滚对话框
  for (const name of [fileA, fileB, fileSkip]) {
    await page.getByRole('checkbox', { name: `选择 ${name} 参与批量回滚`, exact: true }).check();
  }
  await page.getByText('已选 3 个文件可批量回滚', { exact: true }).waitFor();
  await page.getByRole('button', { name: '批量回滚所选版本', exact: true }).click();

  const dialog = page.getByRole('dialog');
  await dialog.getByRole('heading', { name: '批量回滚所选版本', exact: true }).waitFor();
  await dialog.getByLabel(`回滚 ${fileA} 到版本`, { exact: true }).waitFor({ timeout: 10000 });
  assert((await dialog.innerText()).includes('无历史版本（跳过）'), '无历史版本文件应显示跳过');
  await dialog.getByLabel(`回滚 ${fileA} 到版本`, { exact: true }).selectOption('1');
  await dialog.getByLabel(`回滚 ${fileB} 到版本`, { exact: true }).selectOption('1');
  const confirmLabel = `确认回滚所选（2）`;
  await dialog.getByRole('button', { name: confirmLabel, exact: true }).waitFor();
  console.log('通过：批量回滚对话框列出逐文件版本选择，无历史文件自动跳过');

  await dialog.getByRole('button', { name: confirmLabel, exact: true }).click();
  await dialog.waitFor({ state: 'detached', timeout: 15000 });

  // 校验：甲/乙 当前版升到 v3 且内容恢复 v1；无历史文件保持 v1
  const verified = await page.evaluate(async ({ a, b, skip }) => {
    const token = localStorage.getItem('eap.token');
    const getVersions = async (id) => {
      const res = await fetch(`/v1/library/items/${encodeURIComponent(id)}/versions`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const payload = await res.json();
      return { currentVersion: payload.data?.currentVersion, versions: (payload.data?.versions ?? []).map((v) => v.version).sort() };
    };
    const getContent = async (id) => {
      const res = await fetch(`/v1/library/files/${encodeURIComponent(id)}/content`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      return res.text();
    };
    return {
      a: await getVersions(a),
      b: await getVersions(b),
      skip: await getVersions(skip),
      aContent: await getContent(a),
      bContent: await getContent(b),
    };
  }, { a: seeded.a, b: seeded.b, skip: seeded.skip });
  assert.equal(verified.a.currentVersion, 3, '甲应生成新当前版 v3');
  assert.equal(verified.b.currentVersion, 3, '乙应生成新当前版 v3');
  assert.deepEqual(verified.a.versions, [1, 2, 3], '甲历史应保留 v1/v2/v3');
  assert.deepEqual(verified.b.versions, [1, 2, 3], '乙历史应保留 v1/v2/v3');
  assert.equal(verified.skip.currentVersion, 1, '无历史文件不应被回滚');
  assert.equal(verified.aContent, `${marker}-甲-v1`, '甲内容应恢复为 v1');
  assert.equal(verified.bContent, `${marker}-乙-v1`, '乙内容应恢复为 v1');
  console.log('通过：批量回滚生成新当前版并恢复指定版本内容，跳过无历史文件');

  // 列表刷新后仍可继续选择；勾选状态已清空
  assert.equal(await page.getByText('已选 3 个文件可批量回滚', { exact: true }).count(), 0, '成功后应清空勾选');

  // —— 批量版本对比：当前 v3(v1 内容) vs 上一版 v2；无历史文件标注原因 ——
  for (const name of [fileA, fileB, fileSkip]) {
    await page.getByRole('checkbox', { name: `选择 ${name} 参与批量回滚`, exact: true }).check();
  }
  await page.getByRole('button', { name: '批量版本对比', exact: true }).click();
  const compareDialog = page.getByRole('dialog');
  await compareDialog.getByRole('heading', { name: '批量版本对比（当前 vs 上一版）', exact: true }).waitFor();
  const resultA = compareDialog.getByLabel(`批量对比结果 ${fileA}`, { exact: true });
  await resultA.waitFor({ timeout: 15000 });
  const textA = await compareDialog.locator(`[aria-label="批量对比结果 ${fileA}"]`).innerText();
  assert(textA.includes(`${marker}-甲-v1`) && textA.includes(`${marker}-甲-v2`), '甲应对比当前 v3 与上一版 v2');
  assert((await compareDialog.getByLabel(`批量对比结果 ${fileB}`, { exact: true }).innerText()).includes(`${marker}-乙-v1`), '乙应对比当前与上一版');
  assert((await compareDialog.innerText()).includes('暂无历史版本可对比'), '无历史文件应标注原因');
  await compareDialog.getByRole('button', { name: '关闭', exact: true }).click();
  await compareDialog.waitFor({ state: 'detached', timeout: 10000 });
  await page.getByRole('button', { name: '清空选择', exact: true }).click();
  console.log('通过：批量版本对比（当前 vs 上一版，字符级高亮；无历史文件标注）');

  assert.deepEqual(errors, [], `控制台不应有异常：${errors.join(' | ')}`);
  console.log('批量回滚与版本对比浏览器验收全部通过；未调用模型。');
} catch (error) {
  console.error('浏览器运行错误', errors);
  throw error;
} finally {
  try {
    if (await page.locator('.app-shell').count()) await cleanup(page, marker);
  } catch (error) {
    console.error('清理临时资料失败', error);
  }
  await browser.close();
}

