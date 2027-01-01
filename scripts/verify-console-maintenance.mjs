#!/usr/bin/env node
/**
 * 存储维护开关浏览器验收（审计与 Trace 页）：
 *   回收站保留期 + 孤儿 GC 模式 → 保存二次确认 → 生效值/来源展示 → 立即运行（observe/apply）
 *   → 恢复配置默认 → /metrics 暴露维护指标。全程不调用模型。
 * 结束时（含失败）把开关恢复为配置默认（off / 0），避免遗留 apply 影响后续套件。
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { requiredPasswordFor } from './demo-credentials.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONSOLE_URL = process.env.EAP_CONSOLE_URL ?? 'http://127.0.0.1:5173';
const GATEWAY_URL = process.env.EAP_GATEWAY_URL ?? 'http://127.0.0.1:8080';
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

async function openAudit(page) {
  await page.getByRole('button', { name: '审计与 Trace', exact: true }).click();
  await page.getByRole('heading', { name: '审计与 Trace', exact: true }).waitFor();
  const tabs = page.getByRole('tablist', { name: '审计与 Trace 内容', exact: true });
  await tabs.waitFor({ timeout: 15000 });
  assert.equal(await page.getByRole('tab', { name: '审计事件', exact: true }).getAttribute('aria-selected'), 'true');
  const orphanTab = page.getByRole('tab', { name: '对象存储孤儿巡检', exact: true });
  await orphanTab.click();
  assert.equal(await orphanTab.getAttribute('aria-selected'), 'true');
  await page.getByLabel('存储维护开关').waitFor({ timeout: 10000 });
}

const browser = await chromium.launch({ headless: true, channel: 'chromium', env: BROWSER_ENV });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await context.newPage();
const errors = [];
page.on('console', (message) => {
  if (message.type() === 'error') errors.push(message.text());
});
page.on('pageerror', (error) => errors.push(String(error)));

async function resetViaApi() {
  await page.evaluate(async () => {
    const token = localStorage.getItem('eap.token');
    await fetch('/v1/admin/storage/maintenance/settings', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    }).catch(() => undefined);
  });
}

try {
  await login(page, process.env.EAP_ADMIN_USER ?? 'eap-ops');
  await openAudit(page);
  const status = page.getByLabel('后台维护状态');
  const initialText = await status.innerText();
  assert(initialText.includes('来自环境配置'), '初始状态应标注来自环境配置');
  console.log('通过：审计与 Trace 页展示维护状态与开关');

  // —— 保存 observe + 14 天（二次确认）——
  await page.getByLabel('孤儿 GC 模式', { exact: true }).selectOption('observe');
  await page.getByLabel('回收站保留期天数', { exact: true }).fill('14');
  await page.getByRole('button', { name: '保存维护开关', exact: true }).click();
  const saveDialog = page.getByRole('dialog');
  await saveDialog.getByRole('heading', { name: '确认保存存储维护开关', exact: true }).waitFor();
  const saveDesc = await saveDialog.innerText();
  assert(saveDesc.includes('observe') && saveDesc.includes('14 天'), '保存确认应展示目标模式与保留期');
  await saveDialog.getByRole('button', { name: '确认', exact: true }).click();
  await saveDialog.waitFor({ state: 'detached', timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('[aria-label="后台维护状态"]')?.innerText.includes('控制台覆盖'), null, { timeout: 10000 });
  const overridden = await status.innerText();
  assert(overridden.includes('14 天') && overridden.includes('observe'), '状态应展示生效的 14 天与 observe');
  const maintenance = await page.evaluate(async () => {
    const res = await fetch('/v1/admin/storage/maintenance', {
      headers: { Authorization: `Bearer ${localStorage.getItem('eap.token')}` },
    });
    return (await res.json()).data;
  });
  assert.equal(maintenance.orphanGc.mode, 'observe');
  assert.equal(maintenance.orphanGc.overrideMode, 'observe');
  assert.equal(maintenance.trash.retentionDays, 14);
  assert.equal(maintenance.trash.overrideRetentionDays, 14);
  console.log('通过：保存维护开关经二次确认生效并持久化覆盖值');

  // —— 立即运行（observe：只扫描不删除）——
  await page.getByRole('button', { name: '立即运行孤儿 GC', exact: true }).click();
  const runDialog = page.getByRole('dialog');
  await runDialog.getByRole('heading', { name: '确认立即运行孤儿 GC', exact: true }).waitFor();
  assert((await runDialog.innerText()).includes('不会删除任何对象'), 'observe 运行确认应说明不删除');
  await runDialog.getByRole('button', { name: '确认', exact: true }).click();
  await runDialog.waitFor({ state: 'detached', timeout: 15000 });
  await page.getByText('最近手动运行（observe）', { exact: false }).waitFor({ timeout: 10000 });

  // —— 切 apply 并运行一次（空库 0 删除；确认按钮为危险样式）——
  await page.getByLabel('孤儿 GC 模式', { exact: true }).selectOption('apply');
  await page.getByRole('button', { name: '保存维护开关', exact: true }).click();
  const applyDialog = page.getByRole('dialog');
  await applyDialog.getByRole('heading', { name: '确认保存存储维护开关', exact: true }).waitFor();
  assert((await applyDialog.innerText()).includes('真实删除'), 'apply 保存确认应提示会真实删除');
  await applyDialog.getByRole('button', { name: '确认', exact: true }).click();
  await applyDialog.waitFor({ state: 'detached', timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('[aria-label="后台维护状态"]')?.innerText.includes('孤儿 GC 模式：apply'), null, { timeout: 10000 });

  await page.getByRole('button', { name: '立即运行孤儿 GC', exact: true }).click();
  const applyRunDialog = page.getByRole('dialog');
  await applyRunDialog.getByRole('heading', { name: '确认立即运行孤儿 GC', exact: true }).waitFor();
  assert((await applyRunDialog.innerText()).includes('真实删除'), 'apply 运行确认应提示真实删除');
  assert.equal(await applyRunDialog.locator('button.btn-danger').count(), 1, 'apply 运行确认按钮应使用危险样式');
  await applyRunDialog.getByRole('button', { name: '确认', exact: true }).click();
  await applyRunDialog.waitFor({ state: 'detached', timeout: 15000 });
  await page.getByText('最近手动运行（apply）', { exact: false }).waitFor({ timeout: 10000 });
  const runState = await page.evaluate(async () => {
    const res = await fetch('/v1/admin/storage/maintenance', {
      headers: { Authorization: `Bearer ${localStorage.getItem('eap.token')}` },
    });
    return (await res.json()).data;
  });
  assert.equal(runState.orphanGc.lastRun.mode, 'apply');
  assert.equal(runState.orphanGc.lastRun.deletedCount, 0, '空库 apply 巡检不应删除对象');
  console.log('通过：立即运行按生效模式执行（observe 不删除 / apply 空库 0 删除）');

  // —— /metrics 暴露维护指标（网关根路径，不在控制台 Vite 代理里 → 由 Node 直接带令牌请求）——
  const token = await page.evaluate(() => localStorage.getItem('eap.token'));
  const metricsResponse = await fetch(`${GATEWAY_URL}/metrics`, {
    headers: { Authorization: `Bearer ${token ?? ''}` },
  });
  assert.equal(metricsResponse.status, 200, `/metrics 应返回 200（实际 ${metricsResponse.status}）`);
  const metrics = await metricsResponse.text();
  assert(metrics.includes('eap_storage_trash_retention_days 14'), '指标应暴露回收站保留期 14');
  assert(metrics.includes('eap_storage_orphan_gc_mode{mode="apply"} 1'), '指标应暴露当前 GC 模式 apply');
  assert(metrics.includes('eap_storage_orphan_gc_config_mode{mode="off"} 1'), '指标应暴露环境配置模式 off');
  assert(/eap_storage_orphan_gc_runs_total\{mode="observe"\} [1-9]\d*/.test(metrics), '指标应累计 observe 运行次数');
  assert(/eap_storage_orphan_gc_runs_total\{mode="apply"\} [1-9]\d*/.test(metrics), '指标应累计 apply 运行次数');
  assert(metrics.includes('eap_storage_orphan_gc_last_run_orphan_count'), '指标应暴露最近孤儿数');
  console.log('通过：/metrics 暴露维护模式、最近运行与累计计数');

  // —— 恢复配置默认（二次确认）——
  await page.getByRole('button', { name: '恢复配置默认', exact: true }).click();
  const resetDialog = page.getByRole('dialog');
  await resetDialog.getByRole('heading', { name: '确认恢复配置默认', exact: true }).waitFor();
  await resetDialog.getByRole('button', { name: '确认', exact: true }).click();
  await resetDialog.waitFor({ state: 'detached', timeout: 15000 });
  await page.waitForFunction(() => {
    const text = document.querySelector('[aria-label="后台维护状态"]')?.innerText ?? '';
    return text.includes('孤儿 GC 模式：off（来自环境配置') && text.includes('未开启（0）（来自环境配置');
  }, null, { timeout: 10000 });
  assert.equal(await page.getByRole('button', { name: '恢复配置默认', exact: true }).count(), 0, '恢复默认后不再显示恢复按钮');
  console.log('通过：恢复配置默认回落到环境配置（off / 0）');

  assert.deepEqual(errors, [], `控制台不应有异常：${errors.join(' | ')}`);
  console.log('存储维护开关浏览器验收全部通过；未调用模型。');
} catch (error) {
  console.error('浏览器运行错误', errors);
  throw error;
} finally {
  try {
    if (await page.locator('.app-shell').count()) await resetViaApi();
  } catch (error) {
    console.error('恢复默认维护开关失败', error);
  }
  await browser.close();
}
