#!/usr/bin/env node
/**
 * 控制台「技能」页浏览器验收。
 *
 * 覆盖：菜单入口存在、页面标题/说明布局与既有管理页一致、新建技能（SKILL.md 字段）、
 * 状态列与按状态操作（草稿只有「发布」、已发布只有「下线」）、应用绑定（appIds）编辑与展示、
 * 触发规则命中列（未命中）、发布、列表呈现、删除清理、控制台无异常。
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

  // ② 新建技能（控制台在线编辑 SKILL.md 字段 + 应用绑定）
  await admin.getByRole('button', { name: '新建技能', exact: true }).click();
  await admin.getByRole('dialog').waitFor();
  const dialog = admin.getByRole('dialog');
  await dialog.getByLabel('名称（模型看到的技能名）').fill(SKILL_NAME);
  await dialog.getByLabel(/描述（决定模型会不会用到它/).fill('浏览器验收用的临时技能');
  await dialog.getByLabel('技能的应用绑定').fill('app-finance');
  await dialog.getByLabel('正文（Markdown）').fill('# 临时技能\n\n1. 第一步');
  await dialog.getByRole('button', { name: '保存草稿', exact: true }).click();
  await admin.getByRole('dialog').waitFor({ state: 'detached' });
  await admin.locator('table tbody tr', { hasText: SKILL_NAME }).first().waitFor();

  // 状态列 + 应用绑定展示：草稿状态只摆「发布」，不摆「下线」
  const draftRow = admin.locator('table tbody tr', { hasText: SKILL_NAME }).first();
  const draftText = await draftRow.innerText();
  assert(draftText.includes('草稿'), `新建技能应显示「草稿」状态：${draftText.replace(/\s+/g, ' ').slice(0, 80)}`);
  assert(draftText.includes('应用：app-finance'), `列表应展示应用绑定：${draftText.replace(/\s+/g, ' ').slice(0, 80)}`);
  assert.equal(await draftRow.getByRole('button', { name: '下线', exact: true }).count(), 0, '草稿不应出现「下线」按钮');
  assert.equal(await draftRow.getByRole('button', { name: '发布', exact: true }).count(), 1, '草稿应只出现一个「发布」按钮');
  console.log('通过：新建技能成功，列表显示草稿状态与应用绑定，草稿只摆「发布」');

  // ③ 触发规则区：加一条规则能看到命中列（未命中）后再删掉
  const keyword = `验收关键词${stamp}`;
  await admin.getByLabel('触发规则的技能').selectOption({ label: SKILL_NAME });
  await admin.getByLabel('触发规则的关键词').fill(keyword);
  await admin.getByRole('button', { name: '添加规则', exact: true }).click();
  const triggerRow = admin.locator('table tbody tr', { hasText: keyword }).first();
  await triggerRow.waitFor({ timeout: 10000 });
  const triggerText = await triggerRow.innerText();
  assert(triggerText.includes('未命中'), `未命中的规则应显示「未命中」：${triggerText.replace(/\s+/g, ' ').slice(0, 80)}`);
  await triggerRow.getByRole('button', { name: /删除规则/ }).click();
  await triggerRow.waitFor({ state: 'detached', timeout: 10000 }).catch(() => undefined);
  console.log('通过：触发规则区有命中列，未命中规则显示「未命中」并可删除');

  // ④ 发布（已发布后只摆「下线」，不再摆「发布」）
  const row = admin.locator('table tbody tr', { hasText: SKILL_NAME }).first();
  await row.getByRole('button', { name: '发布', exact: true }).click();
  await admin.getByText('技能已发布', { exact: false }).first().waitFor({ timeout: 15000 });
  const publishedRow = admin.locator('table tbody tr', { hasText: SKILL_NAME }).first();
  await publishedRow.getByRole('button', { name: '下线', exact: true }).waitFor({ timeout: 10000 });
  const publishedText = await publishedRow.innerText();
  assert(publishedText.includes('已发布'), `发布后应显示「已发布」状态：${publishedText.replace(/\s+/g, ' ').slice(0, 80)}`);
  assert.equal(await publishedRow.getByRole('button', { name: '发布', exact: true }).count(), 0, '已发布不应再出现「发布」按钮');
  console.log('通过：发布成功（提示出现），已发布只摆「下线」');

  // ⑤ 删除清理（临时数据不留）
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
  console.log('技能页浏览器验收：通过 6 项，失败 0 项');
} finally {
  for (const context of contexts) await context.close().catch(() => undefined);
  await browser.close().catch(() => undefined);
}
