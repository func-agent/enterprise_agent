#!/usr/bin/env node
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

async function assertDescriptionLayout(page) {
  const layouts = await page.locator('.page-head:visible p').evaluateAll((elements) =>
    elements.map((element) => ({
      whiteSpace: getComputedStyle(element).whiteSpace,
      overflowX: element.parentElement ? getComputedStyle(element.parentElement).overflowX : '',
    })),
  );
  assert(layouts.every((layout) => layout.whiteSpace === 'nowrap'), '页面两行说明均不应折行');
  assert(layouts.every((layout) => !['auto', 'scroll'].includes(layout.overflowX)), '页面说明不应使用滚动条');
}

/**
 * 页头左基线断言 —— **标题、说明行与页面内容块必须共用同一条左基线**。
 *
 * 页头第一行是「标题 + 导航开关」。开关原本在标题左边（`size-7` + `gap-2` = 36px），
 * 会把标题顶右 36px，于是同一页里出现三条左基线：标题 308、说明行 272、卡片 272 ——
 * 肉眼看到的就是「标题 / 页面头几行 / 卡片没对齐」。
 * 共享 `PageHead` 已把开关挪到标题之后、说明行不再额外缩进；
 * 这里逐页守住它，防止以后改样式时又飘回去。
 */
const headLeftEdges = [];

async function assertHeadAlignment(page) {
  const layout = await page.locator('.page-head:visible').evaluate((head) => {
    const inkX = (element) => {
      if (!element || !element.firstChild) return null;
      const range = document.createRange();
      range.selectNodeContents(element);
      return Math.round(range.getBoundingClientRect().x);
    };
    const title = head.querySelector('h1');
    const lines = [...head.querySelectorAll('p')];
    // 页头之后的第一个可见内容块（卡片 / 表格 / 提示条）
    const parent = head.parentElement;
    const firstBlock = parent
      ? [...parent.children].find((el) => el !== head && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0)
      : null;
    // 页面滚动容器的内容盒宽度：必须与「本页能不能滚」无关，
    // 否则居中的 PageShell 会跟着差半个滚动条宽（≈5px）。
    const pane = head.closest('.scroll-pane');
    return {
      title: inkX(title),
      lines: lines.map(inkX),
      blockX: firstBlock ? Math.round(firstBlock.getBoundingClientRect().x) : null,
      paneClientWidth: pane ? pane.clientWidth : null,
      paneScrolls: pane ? pane.scrollHeight > pane.clientHeight : null,
      // 直接断言「预留了滚动条位置」：不依赖浏览器用覆盖式还是经典滚动条，
      // headless（覆盖式）里也能抓住回归。
      paneGutter: pane ? getComputedStyle(pane).scrollbarGutter : null,
    };
  });
  assert(layout, '页面标题区应包含标题与说明');
  assert(layout.lines.length >= 2, '页头应有主旨行与补充行两行');
  for (const line of layout.lines) {
    assert(line !== null && Math.abs(line - layout.title) < 1, '页面说明行应与标题文字左对齐');
  }
  assert(
    layout.blockX !== null && Math.abs((layout.title - layout.blockX) - 36) < 1,
    '标题应相对内容块右移 36px（导航开关占内容块左缘，标题与说明整体右移）',
  );
  // 供跨页比对用（见 assertSameLeftEdge）
  assert(layout.paneGutter === 'stable', `页面滚动容器必须固定预留滚动条位置（scrollbar-gutter: stable），实测 ${layout.paneGutter ?? '未找到 .scroll-pane'}`);
  headLeftEdges.push({ title: layout.title, paneClientWidth: layout.paneClientWidth });
}

/**
 * 跨页左缘一致性 —— **所有页面的页头左基线必须相同**。
 *
 * 这是之前漏掉的那一维：页内对齐（标题/说明/卡片同线）每页都成立，
 * 但「不同页面之间」会不会一致没人比对过。而它恰恰会飘：
 * 页面滚动容器是独立滚动条（经典滚动条占 10px），PageShell 又用
 * `mx-auto max-w-[90rem]` 居中 —— 「这页能不能滚」会改变内容区宽度，
 * 居中后的左缘就跟着差 ≈5px。于是长列表的页（知识库）比放得下的页（技能）
 * 更靠近左边，肉眼就是「知识库和其它页面左边距不一样」。
 */
function assertSameLeftEdge() {
  assert(headLeftEdges.length >= 2, '至少要比对两个页面');
  const titles = new Set(headLeftEdges.map((item) => item.title));
  const widths = new Set(headLeftEdges.map((item) => item.paneClientWidth));
  assert(titles.size === 1, `各页页头左基线应一致，实测 ${[...titles].join(' / ')}`);
  assert(widths.size === 1, `各页滚动容器内容宽度应一致（与能否滚动无关），实测 ${[...widths].join(' / ')}`);
}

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
  const adminContext = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  contexts.push(adminContext);
  const admin = await adminContext.newPage();
  const errors = [];
  admin.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  admin.on('pageerror', (error) => errors.push(String(error)));
  await login(
    admin,
    process.env.EAP_ADMIN_USER ?? 'eap-ops',
    requiredPasswordFor(process.env.EAP_ADMIN_USER ?? 'eap-ops'),
  );

  // 拦截 Trace 列表：用超长输入（>1200 字符）验证输入/输出完整 JSON 展示且不被截断
  const longTraceInput = {
    messages: Array.from({ length: 80 }, (_, index) => ({
      index,
      role: index % 2 ? 'assistant' : 'user',
      content: `第 ${index} 段 Trace 输入样本-${'x'.repeat(24)}`,
    })),
  };
  const longTraceInputText = JSON.stringify(longTraceInput, null, 2);
  assert(longTraceInputText.length > 1200, 'Trace 长输入样本应超过旧版 1200 字符截断阈值');
  const traceOutput = { answer: '完整输出 JSON', tokens: 42 };
  let traceRequestCount = 0;
  await admin.route(/\/v1\/admin\/traces(?:\?|$)/, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname !== '/v1/admin/traces') {
      await route.continue();
      return;
    }
    traceRequestCount += 1;
    if (url.searchParams.has('cursor')) {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: [], nextCursor: null }) });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        data: [{
          traceId: 'trace-json-browser', tenantId: 't-default', userId: 'u-admin', name: 'chat',
          ts: '2026-12-30T12:00:00.000Z', input: longTraceInput, output: traceOutput,
          promptTokens: 10, completionTokens: 5, costUsd: 0.001, metadata: {},
        }],
        nextCursor: null,
      }),
    });
  });

  await admin.getByRole('button', { name: '厂商接入与凭证', exact: true }).click();
  await admin.getByRole('heading', { name: '厂商接入与凭证', exact: true }).waitFor();
  await assertTitleActions(admin);
  await assertDescriptionLayout(admin);
  await assertHeadAlignment(admin);
  const firstProvider = admin.locator('.provider-card:visible').first();
  await firstProvider.waitFor();
  assert.equal(await admin.locator('.model-card:not(.provider-card):visible').count(), 0);
  assert.equal(await admin.getByText(/密钥按账号独立加密/).count(), 0);
  assert.equal(await admin.locator('.provider-card input[type="password"]:visible').count(), 0);
  await firstProvider.locator('.model-head > button').click();
  await firstProvider.locator('.model-body').waitFor();
  assert((await admin.locator('.provider-card input[type="password"]:visible').count()) > 0);

  const deleteButtons = admin.getByRole('button', { name: /^删除厂商 / });
  assert.equal(await deleteButtons.count(), await admin.locator('.provider-card:visible').count());
  const builtInProvider = admin.locator('.provider-card:visible').filter({ has: admin.getByText('内置', { exact: true }) }).first();
  assert.equal(await builtInProvider.getByRole('button', { name: /^删除厂商 / }).isDisabled(), true);
  const customProvider = admin.locator('.provider-card:visible').filter({ has: admin.getByText('自定义', { exact: true }) }).first();
  if (await customProvider.count()) {
    const remove = customProvider.getByRole('button', { name: /^删除厂商 / });
    assert.equal(await remove.isEnabled(), true);
    await remove.click();
    await admin.getByRole('dialog').waitFor();
    await admin.getByRole('button', { name: '取消', exact: true }).click();
  }
  await admin.getByRole('button', { name: '新增厂商', exact: true }).click();
  await admin.getByRole('dialog').waitFor();
  await admin.getByRole('button', { name: '取消', exact: true }).click();
  console.log('通过：厂商列表与模型列表风格一致，删除按钮及内置厂商限制正确');

  await admin.getByRole('button', { name: '配置模型路由', exact: true }).click();
  await admin.getByRole('heading', { name: '模型与路由', exact: true }).waitFor();
  await assertTitleActions(admin);
  await assertDescriptionLayout(admin);
  await assertHeadAlignment(admin);
  await admin.locator('.model-card:visible').first().waitFor();
  assert.equal(await admin.locator('.provider-card:visible').count(), 0);
  assert.equal(await admin.locator('.page input[type="password"]:visible').count(), 0);
  await admin.getByRole('button', { name: '新增模型', exact: true }).click();
  const providerSelect = admin.getByRole('combobox', { name: '目标 1 的 Provider' });
  await providerSelect.waitFor();
  assert((await providerSelect.locator('option').count()) > 1);
  await admin.getByRole('button', { name: '取消', exact: true }).click();
  console.log('通过：模型页不再混入凭证管理，编辑器仍可选择厂商');

  await admin.getByRole('button', { name: '管理厂商凭证', exact: true }).click();
  await admin.getByRole('heading', { name: '厂商接入与凭证', exact: true }).waitFor();
  await assertTitleActions(admin);
  await assertDescriptionLayout(admin);
  await assertHeadAlignment(admin);
  await admin.locator('.provider-card:visible').first().waitFor();
  console.log('通过：两个管理页面可双向跳转');

  const paginationLabels = {
    审批中心: '审批列表分页',
    知识库: '知识文档分页',
    用户与权限: '用户列表分页',
    '审计与 Trace': '审计事件分页',
  };
  for (const label of ['审批中心', '知识库', '工具目录', '用户与权限', '预算看板', '审计与 Trace']) {
    await admin.getByRole('button', { name: label, exact: true }).click();
    await admin.getByRole('heading', { name: label, exact: true }).waitFor();
    await assertTitleActions(admin);
    await assertDescriptionLayout(admin);
    await assertHeadAlignment(admin);
    const paginationLabel = paginationLabels[label];
    if (paginationLabel) {
      const pager = admin.getByRole('navigation', { name: paginationLabel, exact: true });
      await pager.waitFor();
      assert.equal(await pager.getByRole('combobox', { name: '每页条数', exact: true }).inputValue(), '10');
      const next = pager.getByRole('button', { name: '下一页', exact: true });
      if (await next.isEnabled()) {
        await next.click();
        await admin.waitForFunction((name) => document.querySelector(`nav[aria-label="${name}"]`)?.textContent?.includes('第 2'), paginationLabel);
        await pager.getByRole('button', { name: '上一页', exact: true }).click();
        await admin.waitForFunction((name) => document.querySelector(`nav[aria-label="${name}"]`)?.textContent?.includes('第 1'), paginationLabel);
      }
    }
  }
  // 跨页比对：所有页面的页头左基线与滚动容器内容宽度必须一致
  assertSameLeftEdge();
  console.log(`通过：${headLeftEdges.length} 个页面的页头左基线一致`);

  // Trace 列表复用共享 CursorPagination（默认每页 10 条，可切到 20 条），输入/输出均为完整 JSON
  await admin.getByRole('tab', { name: 'Trace 列表', exact: true }).click();
  const traceCard = admin.locator('.trace-card').first();
  await traceCard.waitFor({ timeout: 10000 });
  assert((await traceCard.locator('.trace-name').innerText()).includes('chat'), 'Trace 卡片应展示被拦截的样本记录');
  const tracePager = admin.getByRole('navigation', { name: 'Trace 列表分页', exact: true });
  await tracePager.waitFor();
  assert.equal(await tracePager.getByRole('combobox', { name: '每页条数', exact: true }).inputValue(), '10');
  const traceReload = admin.waitForResponse((response) => /\/v1\/admin\/traces\?.*limit=20/.test(response.url()));
  await tracePager.getByRole('combobox', { name: '每页条数', exact: true }).selectOption('20');
  await traceReload;
  await admin.locator('.trace-card').first().waitFor({ timeout: 10000 });
  assert.equal(await tracePager.getByRole('combobox', { name: '每页条数', exact: true }).inputValue(), '20');
  assert(traceRequestCount >= 2, '切换每页条数应重新请求 Trace 列表');
  const traceDetails = admin.locator('.trace-card').first().locator('details.trace-detail');
  assert.equal(await traceDetails.count(), 2, 'Trace 卡片应保留输入/输出两个 JSON 详情区');
  for (const [index, summary, expected] of [[0, '输入摘要', longTraceInput], [1, '输出摘要', traceOutput]]) {
    const detail = traceDetails.nth(index);
    assert.equal((await detail.locator('summary').innerText()).trim(), summary);
    await detail.locator('summary').click();
    const raw = await detail.locator('pre').textContent();
    assert.deepEqual(JSON.parse(raw ?? ''), expected, `${summary} 应展示完整 JSON（不得被 1200 字符截断）`);
  }
  console.log('通过：Trace 列表复用共享游标分页，输入/输出完整 JSON 展示（超 1200 字符可解析）');
  // 切回审计事件 Tab，供后续筛选/导出断言继续使用
  await admin.getByRole('tab', { name: '审计事件', exact: true }).click();

  const fromInput = admin.getByRole('textbox', { name: '起始时间', exact: true });
  const exportButton = admin.getByRole('button', { name: '导出 CSV', exact: true });
  const exportError = admin.getByText('导出失败', { exact: true });
  await fromInput.fill('2026-13-45 09:30');
  await admin.getByRole('alert').filter({ hasText: '起始时间格式应为' }).waitFor();
  await exportButton.click();
  await exportError.waitFor();
  await fromInput.fill('2026-12-12 09:30');
  await exportError.waitFor({ state: 'detached' });
  await fromInput.fill('2026-13-45 09:30');
  await exportButton.click();
  await exportError.waitFor();
  await admin.getByRole('button', { name: '重置', exact: true }).click();
  await exportError.waitFor({ state: 'detached' });
  assert.equal(await fromInput.inputValue(), '');
  console.log('通过：非法时间拒绝导出，修正时间与重置筛选都会清除旧错误');

  assert.deepEqual(errors, []);
  console.log('通过：审批、知识库、用户与权限分页可用，各管理页标题栏一致，浏览器无运行错误');

  const userContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  contexts.push(userContext);
  const user = await userContext.newPage();
  await login(
    user,
    process.env.EAP_TEST_USER ?? 'eap-demo',
    requiredPasswordFor(process.env.EAP_TEST_USER ?? 'eap-demo'),
  );
  assert.equal(await user.getByRole('button', { name: '厂商接入与凭证', exact: true }).count(), 0);
  assert.equal(await user.getByRole('button', { name: '模型与路由', exact: true }).count(), 0);
  console.log('通过：普通用户不显示两个管理入口');
  console.log('管理页面浏览器验收全部通过；仅执行读取和弹窗操作，未修改配置或调用模型。');
} finally {
  await Promise.all(contexts.map((context) => context.close()));
  await browser.close();
}
