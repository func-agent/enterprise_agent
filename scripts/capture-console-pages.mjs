#!/usr/bin/env node
import { requiredPasswordFor } from './demo-credentials.mjs';

/**
 * 生成 README 的桌面端暗色页面截图（视觉 v2 默认主题；可通过 EAP_SCREENSHOT_THEME=light 回退浅色）。
 *
 * 使用真实 OIDC 登录、服务端已持久化的真实 AG-UI 对话和平台 API，不伪造页面 DOM。
 * 复用历史对话可避免截图依赖当前模型凭证；用于展示待审批状态的临时知识写入单
 * 会在 finally 中由另一位平台管理员驳回，不会生成知识文档。
 *
 * 用法：node scripts/capture-console-pages.mjs [控制台地址] [输出目录]
 * 默认输出：docs/screenshots；输出 2560×1600，CSS 视口约 1138×711（DPR 2.25）。
 */
import { chromium } from 'playwright';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONSOLE_URL = process.argv[2] ?? process.env.EAP_CONSOLE_URL ?? 'http://127.0.0.1:5173';
const OUT_DIR = resolve(ROOT, process.argv[3] ?? 'docs/screenshots');
const IMAGE_WIDTH = 2560;
const IMAGE_HEIGHT = 1600;
const SCREENSHOT_DPR = Number(process.env.EAP_SCREENSHOT_DPR ?? 2.25);
if (!Number.isFinite(SCREENSHOT_DPR) || SCREENSHOT_DPR <= 0) {
  throw new Error('EAP_SCREENSHOT_DPR 必须是正数');
}
const CSS_VIEWPORT = {
  width: Math.round(IMAGE_WIDTH / SCREENSHOT_DPR),
  height: Math.round(IMAGE_HEIGHT / SCREENSHOT_DPR),
};
const ADMIN = {
  username: process.env.EAP_ADMIN_USER ?? 'eap-admin',
  password: requiredPasswordFor(process.env.EAP_ADMIN_USER ?? 'eap-admin'),
};
const OPS = {
  username: process.env.EAP_OPS_USER ?? 'eap-ops',
  password: requiredPasswordFor(process.env.EAP_OPS_USER ?? 'eap-ops'),
};

const LIB_DIR = resolve(ROOT, '.cache/chromium-libs');
if (existsSync(LIB_DIR) && !process.env.LD_LIBRARY_PATH?.includes(LIB_DIR)) {
  process.env.LD_LIBRARY_PATH = `${LIB_DIR}:${process.env.LD_LIBRARY_PATH ?? ''}`;
}
const FONT_CONFIG = resolve(ROOT, '.cache/fonts/fonts.conf');
if (existsSync(FONT_CONFIG)) process.env.FONTCONFIG_FILE = FONT_CONFIG;
const BROWSER_ENV = { ...process.env };
delete BROWSER_ENV.DISPLAY;

mkdirSync(OUT_DIR, { recursive: true });

const SCREENSHOT_THEME = process.env.EAP_SCREENSHOT_THEME === 'light' ? 'light' : 'dark';

function useScreenshotTheme(page) {
  return page.addInitScript((theme) => {
    try {
      localStorage.setItem('eap.theme', theme);
      document.documentElement.classList.toggle('dark', theme === 'dark');
      document.documentElement.style.colorScheme = theme;
    } catch {
      // 浏览器初始空页面没有可用的 localStorage。
    }
  }, SCREENSHOT_THEME);
}

async function dismissToasts(page) {
  const buttons = await page.getByRole('button', { name: '关闭提示', exact: true }).all();
  for (const button of buttons) await button.click();
}

async function capture(page, filename, resetScroll = true) {
  await dismissToasts(page);
  if (resetScroll) {
    await page.evaluate(() => {
      window.scrollTo(0, 0);
      for (const element of document.querySelectorAll('div.overflow-y-auto')) element.scrollTop = 0;
    });
  }
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const session = await page.context().newCDPSession(page);
  try {
    const { data } = await session.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
      clip: {
        x: 0,
        y: 0,
        width: CSS_VIEWPORT.width,
        height: IMAGE_HEIGHT / (IMAGE_WIDTH / CSS_VIEWPORT.width),
        scale: IMAGE_WIDTH / CSS_VIEWPORT.width,
      },
    });
    writeFileSync(resolve(OUT_DIR, filename), Buffer.from(data, 'base64'));
  } finally {
    await session.detach();
  }
  console.log(`已保存 ${filename}`);
}

async function login(page, account, loginScreenshot = false) {
  await page.goto(CONSOLE_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.login-card', { timeout: 20000 });
  if (loginScreenshot) {
    await page.getByRole('button', { name: '使用企业账号登录', exact: true }).waitFor();
    // 仅处理截图中的身份源地址，页面本身仍显示实际配置。
    await page.locator('.login-note code').evaluateAll((elements) => {
      for (const element of elements) element.style.filter = 'blur(5px)';
    });
    await capture(page, '01-login.png');
  }
  await page.getByRole('button', { name: '使用企业账号登录', exact: true }).click();
  await page.waitForURL(/protocol\/openid-connect\/auth/, { timeout: 20000 });
  await page.waitForSelector('#username', { timeout: 20000 });
  await page.fill('#username', account.username);
  await page.fill('#password', account.password);
  await Promise.all([
    page.waitForURL(/\/auth\/callback/, { timeout: 25000 }),
    page.click('#kc-login'),
  ]);
  await page.waitForSelector('.app-shell', { timeout: 25000 });
}

async function gotoTab(page, label, heading = label) {
  await page.getByRole('button', { name: label, exact: true }).click();
  await page.waitForSelector(`h1:has-text("${heading}")`, { timeout: 15000 });
}

const browser = await chromium.launch({ headless: true, channel: 'chromium', env: BROWSER_ENV });
const context = await browser.newContext({
  viewport: CSS_VIEWPORT,
  deviceScaleFactor: SCREENSHOT_DPR,
  colorScheme: SCREENSHOT_THEME,
});
const page = await context.newPage();
await useScreenshotTheme(page);

let approvalId = null;
let approvalTitle = null;
let adminContext = null;
let adminPage = null;
const screenshotMarker = '（README 示例）';
let mainPage = null;
const consoleErrors = [];
for (const current of [page]) {
  current.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  current.on('pageerror', (error) => consoleErrors.push(String(error)));
}

async function ensureAdminPage() {
  if (adminPage) return adminPage;
  adminContext = await browser.newContext({
    viewport: CSS_VIEWPORT,
    deviceScaleFactor: SCREENSHOT_DPR,
    colorScheme: SCREENSHOT_THEME,
  });
  adminPage = await adminContext.newPage();
  await useScreenshotTheme(adminPage);
  await login(adminPage, ADMIN);
  return adminPage;
}

async function cleanupApproval() {
  if (!approvalId) return;
  const result = await page.evaluate(async (id) => {
    const response = await fetch(`/v1/admin/approvals/${encodeURIComponent(id)}/decide`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${localStorage.getItem('eap.token')}`,
      },
      body: JSON.stringify({ decision: 'rejected' }),
    });
    return { status: response.status, body: await response.text() };
  }, approvalId);
  if (![200, 409].includes(result.status)) {
    throw new Error(`临时审批单清理失败：${JSON.stringify(result)}`);
  }
  console.log(`临时审批单已清理：${approvalId}`);
  approvalId = null;
}

async function cleanupScreenshotLibrary() {
  const target = mainPage ?? page;
  try {
    if (!target || target.isClosed()) return;
    const removed = await target.evaluate(async (prefix) => {
      const token = localStorage.getItem('eap.token');
      if (!token) return 0;
      const headers = { Authorization: `Bearer ${token}` };
      const list = await (await fetch(`/v1/library/items?q=${encodeURIComponent(prefix)}`, { headers })).json();
      const items = list.data ?? [];
      for (const item of items) {
        await fetch(`/v1/library/items/${encodeURIComponent(item.id)}`, { method: 'DELETE', headers });
        await fetch(`/v1/library/items/${encodeURIComponent(item.id)}/purge`, { method: 'DELETE', headers });
      }
      return items.length;
    }, screenshotMarker);
    if (removed > 0) console.log(`截图临时资料已清理：${removed} 项`);
  } catch (error) {
    console.warn('清理截图临时资料失败', error);
  }
}

try {
  mainPage = page;
  await login(page, OPS, true);

  const history = await page.evaluate(async () => {
    const headers = { Authorization: `Bearer ${localStorage.getItem('eap.token')}` };
    const sessionResponse = await fetch('/api/sessions', { headers });
    const sessionBody = await sessionResponse.json();
    const sessions = sessionBody.data ?? [];
    for (let index = 0; index < sessions.length; index += 1) {
      const session = sessions[index];
      const response = await fetch(`/api/sessions/${encodeURIComponent(session.id)}/messages`, { headers });
      const body = await response.json();
      const messages = body.data ?? [];
      const assistant = messages.find((message) => message.role === 'assistant' && message.content?.trim());
      const user = messages.find((message) => message.role === 'user' && message.content?.trim());
      if (assistant && user) {
        return {
          id: session.id,
          title: session.title,
          answer: assistant.content.trim().slice(0, 32),
        };
      }
    }
    return null;
  });
  if (!history) throw new Error('没有可用于截图的持久化对话，请先完成一次真实 Agent 对话。');
  await page.locator(`[data-session-id="${history.id}"]`).click();
  await page.waitForFunction(() => {
    return [...document.querySelectorAll('[data-slot="aui_assistant-message-content"]')]
      .some((element) => (element.textContent ?? '').trim().length > 20);
  }, undefined, { timeout: 15000 });
  await page.waitForFunction(() => {
    const select = document.querySelector('select[aria-label="选择对话模型"]');
    return select && !select.disabled && select.options.length > 1;
  });
  await page.waitForTimeout(500);
  await capture(page, '02-chat.png', false);

  const marker = Date.now().toString(36);
  approvalTitle = '2026 年差旅管理制度（修订稿）';
  const requester = await ensureAdminPage();
  const created = await requester.evaluate(async ({ title, id }) => {
    const response = await fetch('/v1/knowledge/docs', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${localStorage.getItem('eap.token')}`,
      },
      body: JSON.stringify({
        id,
        title,
        content: '更新国内差旅住宿与交通报销标准，明确审批权限、票据要求和特殊事项说明。',
        deptId: 'dept-general',
        sensitivity: 'internal',
      }),
    });
    const body = await response.json();
    if (!response.ok) throw new Error(JSON.stringify(body));
    return body.data;
  }, { title: approvalTitle, id: `readme-preview-${marker}` });
  approvalId = created.approvalId;

  await gotoTab(page, '审批中心');
  await page.waitForSelector(`article:visible:has-text("${approvalTitle}")`, { timeout: 15000 });
  await capture(page, '03-approvals.png');

  await gotoTab(page, '知识库');
  await page.waitForSelector('table tbody tr:visible', { timeout: 15000 });
  const annualLeave = page.locator('table tbody tr:visible', { hasText: '员工年假管理制度' });
  const documentRow = (await annualLeave.count()) > 0 ? annualLeave.first() : page.locator('table tbody tr:visible').first();
  await documentRow.locator('td:first-child button').click();
  await page.waitForSelector('section[aria-label="文档详情"] :is(h2,h3,h4):visible', { timeout: 15000 });
  await capture(page, '04-knowledge.png');

  await gotoTab(page, '资料空间');
  await page.waitForSelector('h1:has-text("资料空间")', { timeout: 15000 });
  await page.waitForSelector('table tbody tr:visible', { timeout: 15000 });
  await capture(page, '11-library.png');

  await gotoTab(page, '技能');
  await page.waitForSelector('h1:has-text("技能")', { timeout: 15000 });
  await page.waitForSelector('table tbody tr:visible', { timeout: 15000 });
  await capture(page, '12-skills.png');

  await gotoTab(page, '工具目录');
  // 工具目录已改成「单 Panel + 单张表」（健康摘要进 Panel extra），不再有 .health-card 卡片行。
  await page.waitForSelector('h2:has-text("可用工具")', { timeout: 15000 });
  await page.waitForSelector('.table tbody tr:visible', { timeout: 15000 });
  await capture(page, '05-tools.png');

  await gotoTab(page, '厂商接入与凭证');
  await page.waitForSelector('.provider-card:visible', { timeout: 15000 });
  const customProvider = page.locator('.provider-card:visible').filter({ has: page.getByText('自定义', { exact: true }) }).first();
  const expandedProvider = (await customProvider.count()) > 0 ? customProvider : page.locator('.provider-card:visible').first();
  await expandedProvider.locator('.model-head > button').click();
  await expandedProvider.locator('.model-body').waitFor();
  await capture(page, '06-providers.png');

  await gotoTab(page, '模型与路由');
  await page.waitForSelector('.model-card:not(.provider-card):visible', { timeout: 15000 });
  await page.locator('.model-card:not(.provider-card):visible .model-head > button').first().click();
  await page.waitForSelector('.model-card:not(.provider-card):visible .model-body', { timeout: 10000 });
  await capture(page, '07-models.png');

  await gotoTab(page, '预算看板');
  await page.waitForSelector('.stat-card:visible', { timeout: 15000 });
  await page.waitForSelector('.table tbody tr:visible', { timeout: 15000 });
  await capture(page, '08-budget.png');

  await gotoTab(page, '审计与 Trace', '审计与 Trace');
  await page.waitForSelector('.table-audit tbody tr', { timeout: 15000 });
  await page.locator('.table-audit tbody tr.row-clickable').first().click();
  // 选择器必须限定在审计表内：知识库页的文档详情行同样叫 .row-detail，
  // 而页面面板在切换后仍留在 DOM 里（只是外层 hidden），全局匹配会撞上隐藏的那一行。
  await page.waitForSelector('.table-audit .row-detail', { timeout: 10000 });
  await capture(page, '09-audit.png');

  await gotoTab(page, '用户与权限');
  await page.waitForSelector('table tbody tr:visible', { timeout: 15000 });
  await capture(page, '10-users.png');

  await gotoTab(page, '工作流');
  await page.getByRole('button', { name: '模板市场', exact: true }).click();
  await page.waitForSelector('h1:has-text("模板市场")', { timeout: 15000 });
  await page.waitForSelector('ul li:visible', { timeout: 15000 });
  await capture(page, '13-templates.png');

  // —— 新交互截图：资料空间批量版本对比 / PDF 历史版本预览与权限来源 / 存储维护二次确认 ——
  const fixturePdf1 = readFileSync(resolve(ROOT, 'tests/fixtures/knowledge/chinese-policy.pdf'));
  const fixturePdf2 = readFileSync(resolve(ROOT, 'tests/fixtures/knowledge/chinese-leave.pdf'));
  await cleanupScreenshotLibrary();
  const seeded = await page.evaluate(async ({ prefix, pdf1, pdf2 }) => {
    const token = localStorage.getItem('eap.token');
    const baseHeaders = { Authorization: `Bearer ${token}` };
    const createMarkdown = async (name, content) => {
      const params = new URLSearchParams({ name, space: 'personal', sensitivity: 'internal', mimeType: 'text/markdown' });
      const res = await fetch(`/v1/library/files?${params}`, {
        method: 'POST',
        headers: { ...baseHeaders, 'Content-Type': 'application/octet-stream' },
        body: content,
      });
      if (!res.ok) throw new Error(`创建截图资料失败 ${res.status}`);
      return (await res.json()).data;
    };
    const updateContent = async (id, content, mimeType) => {
      const res = await fetch(`/v1/library/files/${encodeURIComponent(id)}/content?mimeType=${encodeURIComponent(mimeType)}`, {
        method: 'PUT',
        headers: { ...baseHeaders, 'Content-Type': 'application/octet-stream' },
        body: content,
      });
      if (!res.ok) throw new Error(`更新截图资料失败 ${res.status}`);
    };
    const policyName = `差旅管理制度${prefix}.md`;
    const leaveName = `年假管理制度${prefix}.md`;
    const pdfName = `制度汇编${prefix}.pdf`;
    const policy = await createMarkdown(policyName, '# 差旅管理制度\n住宿费一线城市每晚不超过 500 元，超标需审批。');
    await updateContent(policy.id, '# 差旅管理制度\n住宿费一线城市每晚不超过 600 元，超标需部门负责人书面批准。', 'text/markdown');
    const leave = await createMarkdown(leaveName, '# 年假管理制度\n入职满一年享受五天带薪年假。');
    await updateContent(leave.id, '# 年假管理制度\n入职满一年享受五天带薪年假，司龄每满一年递增一天，上限十五天。', 'text/markdown');
    const pdfParams = new URLSearchParams({ name: pdfName, space: 'personal', sensitivity: 'internal', mimeType: 'application/pdf' });
    const toBytes = (b64) => Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
    const pdfRes = await fetch(`/v1/library/files?${pdfParams}`, {
      method: 'POST',
      headers: { ...baseHeaders, 'Content-Type': 'application/octet-stream' },
      body: toBytes(pdf1),
    });
    if (!pdfRes.ok) throw new Error(`创建 PDF 截图资料失败 ${pdfRes.status}`);
    const pdf = (await pdfRes.json()).data;
    await updateContent(pdf.id, toBytes(pdf2), 'application/pdf');
    return { policyName, leaveName, pdfName };
  }, { prefix: screenshotMarker, pdf1: fixturePdf1.toString('base64'), pdf2: fixturePdf2.toString('base64') });

  await page.reload({ waitUntil: 'domcontentloaded' });
  await gotoTab(page, '资料空间');
  const searchInput = page.getByRole('textbox', { name: '搜索资料名称', exact: true });
  await searchInput.fill('README 示例');
  await searchInput.press('Enter');
  await page.waitForTimeout(400);
  await page.locator('tbody button').filter({ hasText: seeded.policyName }).first().waitFor({ timeout: 15000 });
  await page.getByRole('checkbox', { name: `选择 ${seeded.policyName} 参与批量回滚`, exact: true }).check();
  await page.getByRole('checkbox', { name: `选择 ${seeded.leaveName} 参与批量回滚`, exact: true }).check();
  await page.getByRole('button', { name: '批量版本对比', exact: true }).click();
  const compareDialog = page.getByRole('dialog');
  await compareDialog.getByRole('heading', { name: '批量版本对比（当前 vs 上一版）', exact: true }).waitFor({ timeout: 10000 });
  await compareDialog.getByLabel(`批量对比结果 ${seeded.policyName}`, { exact: true }).waitFor({ timeout: 15000 });
  await page.waitForTimeout(400);
  await capture(page, '14-library-batch-compare.png');
  await compareDialog.getByRole('button', { name: '关闭', exact: true }).click();
  await compareDialog.waitFor({ state: 'detached', timeout: 10000 });
  await page.getByRole('button', { name: '清空选择', exact: true }).click();
  await page.locator('tbody button').filter({ hasText: seeded.pdfName }).first().click();
  const pdfDialog = page.getByRole('dialog');
  await pdfDialog.locator('iframe[title^="PDF 预览"]').waitFor({ timeout: 15000 });
  await page.waitForTimeout(800);
  await capture(page, '15-library-pdf-preview.png');
  await page.keyboard.press('Escape');
  await pdfDialog.waitFor({ state: 'detached', timeout: 10000 });
  await searchInput.fill('');
  await searchInput.press('Enter');
  await page.waitForTimeout(300);

  await gotoTab(page, '审计与 Trace', '审计与 Trace');
  await page.getByRole('button', { name: '保存维护开关', exact: true }).waitFor({ timeout: 15000 });
  await page.getByRole('button', { name: '保存维护开关', exact: true }).click();
  const maintenanceDialog = page.getByRole('dialog');
  await maintenanceDialog.getByRole('heading', { name: '确认保存存储维护开关', exact: true }).waitFor({ timeout: 10000 });
  await page.waitForTimeout(300);
  await capture(page, '16-maintenance-confirm.png');
  await maintenanceDialog.getByRole('button', { name: '取消', exact: true }).click();
  await maintenanceDialog.waitFor({ state: 'detached', timeout: 10000 });

  await cleanupScreenshotLibrary();
  await cleanupApproval();
  if (consoleErrors.length > 0) {
    throw new Error(`截图过程中出现浏览器错误：${consoleErrors.slice(0, 3).join(' | ')}`);
  }
  console.log(`\n16 张页面/交互截图已生成：${OUT_DIR}`);
} finally {
  try {
    await cleanupScreenshotLibrary();
    await cleanupApproval();
  } finally {
    await adminContext?.close();
    await context.close();
    await browser.close();
  }
}
