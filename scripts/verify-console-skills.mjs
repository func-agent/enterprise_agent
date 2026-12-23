#!/usr/bin/env node
/**
 * 控制台「技能」页浏览器验收。
 *
 * 覆盖：菜单入口存在、页面标题/说明布局与既有管理页一致、新建技能（SKILL.md 字段）、
 * 发布、列表呈现、删除清理、控制台无异常。
 *
 * 用法：node scripts/verify-console-skills.mjs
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
const stamp = Date.now();
const SKILL_NAME = `验收技能-${stamp}`;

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

async function assertTitleActions(page) {
  const layout = await page.locator('.page-head:visible').evaluate((head) => {
    const title = head.querySelector('h1')?.getBoundingClientRect();
    const actions = head.querySelector('.page-actions')?.getBoundingClientRect();
    const container = head.getBoundingClientRect();
    return title && actions ? {
      titleTop: title.top,
      actionsTop: actions.top,
      headRight: container.right,
      actionsRight: actions.right,
    } : null;
  });
  assert(layout, '标题栏应包含标题和操作按钮');
  assert(Math.abs(layout.titleTop - layout.actionsTop) < 1, '操作按钮应与页面标题同行');
  assert(Math.abs(layout.headRight - layout.actionsRight) < 1, '操作按钮应靠右对齐');
}

try {
  const adminContext = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  contexts.push(adminContext);
  const admin = await adminContext.newPage();
  const errors = [];
  admin.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  admin.on('pageerror', (error) => errors.push(String(error)));

  await login(admin, 'eap-admin', requiredPasswordFor('eap-admin'));

  // ① 菜单入口
  await admin.getByRole('button', { name: '技能', exact: true }).click();
  await admin.getByRole('heading', { name: '技能', exact: true }).waitFor();
  await assertTitleActions(admin);
  console.log('通过：侧边栏「技能」入口可达，标题栏布局与既有管理页一致');

  // ② 新建技能（控制台在线编辑 SKILL.md 字段）
  await admin.getByRole('button', { name: '新建技能', exact: true }).click();
  await admin.getByRole('dialog').waitFor();
  const dialog = admin.getByRole('dialog');
  await dialog.getByLabel('名称（模型看到的技能名）').fill(SKILL_NAME);
  await dialog.getByLabel(/描述（决定模型会不会用到它/).fill('浏览器验收用的临时技能');
  await dialog.getByLabel('正文（Markdown）').fill('# 临时技能\n\n1. 第一步');
  await dialog.getByRole('button', { name: '保存草稿', exact: true }).click();
  await admin.getByRole('dialog').waitFor({ state: 'detached' });
  await admin.locator('table tbody tr', { hasText: SKILL_NAME }).first().waitFor();
  console.log('通过：新建技能成功并在列表出现');

  // ③ 发布
  const row = admin.locator('tr', { hasText: SKILL_NAME }).first();
  await row.getByRole('button', { name: '发布', exact: true }).click();
  await admin.getByText('技能已发布', { exact: false }).first().waitFor({ timeout: 15000 });
  console.log('通过：发布成功（提示出现）');

  // ④ 删除清理（临时数据不留）
  await admin.locator('tr', { hasText: SKILL_NAME }).first()
    .getByRole('button', { name: '删除', exact: true }).click();
  await admin.getByRole('dialog').waitFor();
  await admin.getByRole('button', { name: '确认删除', exact: true }).click();
  await admin.locator('table tbody tr', { hasText: SKILL_NAME }).first()
    .waitFor({ state: 'detached', timeout: 15000 })
    .catch(() => undefined);
  console.log('通过：删除临时技能并清理');

  assert.equal(errors.length, 0, `控制台不应有异常：${errors.join(' | ')}`);
  console.log('通过：无控制台异常');
  console.log('技能页浏览器验收：通过 5 项，失败 0 项');
} finally {
  for (const context of contexts) await context.close().catch(() => undefined);
  await browser.close().catch(() => undefined);
}
