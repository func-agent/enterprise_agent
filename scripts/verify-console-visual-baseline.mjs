/**
 * 本地视觉回归基线（截图 sha256 比对，不依赖外部服务）。
 * 用法：
 *   node scripts/verify-console-visual-baseline.mjs --update   # 重建本地基线
 *   node scripts/verify-console-visual-baseline.mjs            # 比对基线
 * 基线（7 张）：登录页桌面/移动、知识库上传对话框、命令面板、工作任务/审批中心/审计页头（元素截图，关闭动画与光标闪烁）。
 */
import { requiredPasswordFor } from './demo-credentials.mjs';
import { chromium } from 'playwright';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LIB_DIR = resolve(ROOT, '.cache/chromium-libs');
if (existsSync(LIB_DIR) && !process.env.LD_LIBRARY_PATH?.includes(LIB_DIR)) {
  process.env.LD_LIBRARY_PATH = `${LIB_DIR}:${process.env.LD_LIBRARY_PATH ?? ''}`;
}
const BROWSER_ENV = { ...process.env };
delete BROWSER_ENV.DISPLAY;
const URL_ARG = process.argv.slice(2).find((arg) => !arg.startsWith('--'));
const CONSOLE_URL = URL_ARG ?? process.env.EAP_CONSOLE_URL ?? 'http://127.0.0.1:5173';
const ADMIN_USER = process.env.EAP_ADMIN_USER ?? 'eap-admin';
const UPDATE = process.argv.includes('--update');
const BASELINE_DIR = resolve(ROOT, 'tests/fixtures/visual-baseline');
const DISABLE_ANIMATIONS = `
  *, *::before, *::after { animation: none !important; transition: none !important; }
  .app-ambient .login-orb, .login-orb { opacity: 0.42 !important; transform: none !important; animation: none !important; }
  .login-grid { animation: none !important; }
  input, textarea { caret-color: transparent !important; }
`;

let failures = 0;
function check(name, ok, detail = '') {
  if (!ok) failures += 1;
  console.log(`  ${ok ? '✅' : '❌'} ${name}${detail ? ` —— ${detail}` : ''}`);
}
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

async function login(page) {
  await page.goto(CONSOLE_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.login-card', { timeout: 20000 });
  await page.getByRole('button', { name: /使用企业账号登录/ }).first().waitFor({ timeout: 20000 });
  await page.addStyleTag({ content: DISABLE_ANIMATIONS });
  await page.waitForLoadState('networkidle').catch(() => {});
  await page.waitForTimeout(400);
}


async function comparePng(browser, expected, actual) {
  const probe = await browser.newPage();
  try {
    return await probe.evaluate(async ({ a, b }) => {
      const load = async (base64) => {
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        return createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      };
      const [imgA, imgB] = await Promise.all([load(a), load(b)]);
      if (imgA.width !== imgB.width || imgA.height !== imgB.height) {
        return { ok: false, reason: `尺寸不同 ${imgA.width}x${imgA.height} vs ${imgB.width}x${imgB.height}`, ratio: 1 };
      }
      const canvas = document.createElement('canvas');
      canvas.width = imgA.width;
      canvas.height = imgA.height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(imgA, 0, 0);
      const dataA = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(imgB, 0, 0);
      const dataB = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let diff = 0;
      const threshold = 24;
      for (let i = 0; i < dataA.length; i += 4) {
        if (Math.abs(dataA[i] - dataB[i]) > threshold
          || Math.abs(dataA[i + 1] - dataB[i + 1]) > threshold
          || Math.abs(dataA[i + 2] - dataB[i + 2]) > threshold
          || Math.abs(dataA[i + 3] - dataB[i + 3]) > threshold) diff += 1;
      }
      const pixels = canvas.width * canvas.height;
      return { ok: true, ratio: diff / pixels, diff, pixels };
    }, { a: expected.toString('base64'), b: actual.toString('base64') });
  } finally {
    await probe.close();
  }
}

async function checkShot(browser, name, filename, shot, maxRatio = 0.005) {
  const baselinePath = resolve(BASELINE_DIR, filename);
  if (UPDATE) {
    mkdirSync(BASELINE_DIR, { recursive: true });
    writeFileSync(baselinePath, shot);
    check(`重建${name}基线`, true, `${(shot.length / 1024).toFixed(0)} KB`);
    return;
  }
  const expected = existsSync(baselinePath) ? readFileSync(baselinePath) : null;
  if (!expected) { check(`${name}与基线一致`, false, '缺少基线，先运行 --update'); return; }
  const result = await comparePng(browser, expected, shot);
  check(`${name}与基线一致（像素差异 ≤ ${(maxRatio * 100).toFixed(1)}%）`, result.ok && result.ratio <= maxRatio,
    result.ok ? `差异 ${(result.ratio * 100).toFixed(3)}%` : result.reason);
}

async function main() {
  const browser = await chromium.launch({ headless: true, channel: 'chromium', env: BROWSER_ENV });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  try {
    await login(page);
    await page.waitForTimeout(300);
    const loginAlign = await page.evaluate(() => {
      const grid = document.querySelector('.login-shell main section .grid.max-w-xl');
      const preview = document.querySelector('.login-preview');
      const brand = document.querySelector('.login-shell main section > div.flex.items-center.gap-3');
      const h1 = document.querySelector('.login-hero-title');
      const card = document.querySelector('.login-card');
      const toggle = [...document.querySelectorAll('.login-shell button[aria-label^="切换到"]')]
        .find((button) => button.offsetParent !== null);
      if (!grid || !preview || !brand || !h1 || !card || !toggle) return null;
      const g = grid.getBoundingClientRect();
      const p = preview.getBoundingClientRect();
      const b = brand.getBoundingClientRect();
      const t = h1.getBoundingClientRect();
      const c = card.getBoundingClientRect();
      const tg = toggle.getBoundingClientRect();
      return {
        leftDiff: Math.abs(g.left - p.left),
        rightDiff: Math.abs(g.right - p.right),
        transform: getComputedStyle(preview).transform,
        toggleCenterDiff: Math.abs((b.top + b.height / 2) - (tg.top + tg.height / 2)),
        toggleRightDiff: Math.abs(c.right - tg.right),
        cardTopDiff: Math.abs(c.top - t.top),
      };
    });
    check('登录页预览卡片与特性网格左右对齐且无 3D 倾斜',
      Boolean(loginAlign) && loginAlign.leftDiff <= 1 && loginAlign.rightDiff <= 1
      && (loginAlign.transform === 'none' || loginAlign.transform === ''),
      loginAlign ? `left±${loginAlign.leftDiff.toFixed(1)}px right±${loginAlign.rightDiff.toFixed(1)}px transform=${loginAlign.transform}` : '未找到元素');
    check('登录页暗色切换与品牌行同高且右缘对齐登录卡、登录卡顶对齐「一个入口」',
      Boolean(loginAlign) && loginAlign.toggleCenterDiff <= 1 && loginAlign.toggleRightDiff <= 1 && loginAlign.cardTopDiff <= 1,
      loginAlign ? `toggleCenter±${loginAlign.toggleCenterDiff.toFixed(1)}px toggleRight±${loginAlign.toggleRightDiff.toFixed(1)}px cardTop±${loginAlign.cardTopDiff.toFixed(1)}px` : '未找到元素');
    const loginShot = await page.locator('.login-card').screenshot({ type: 'png' });
    await checkShot(browser, '登录页截图', 'login.png', loginShot);

    // 登录并截取知识库「上传文档」对话框（元素截图，避免列表数据时间变化）。
    await page.locator('button', { hasText: '使用企业账号登录' }).first().click();
    await page.waitForURL(/protocol\/openid-connect\/auth/, { timeout: 20000 });
    await page.fill('#username', ADMIN_USER);
    await page.fill('#password', requiredPasswordFor(ADMIN_USER));
    await Promise.all([page.waitForURL(/\/auth\/callback/, { timeout: 25000 }), page.click('#kc-login')]);
    await page.waitForSelector('.app-shell', { timeout: 25000 });
    await page.waitForSelector('h1:has-text("工作任务")', { timeout: 15000 });
    await page.addStyleTag({ content: DISABLE_ANIMATIONS });
    await page.waitForTimeout(300);
    const chatHeadShot = await page.locator('.page-head:visible').first().screenshot({ type: 'png' });
    await checkShot(browser, '工作任务页头（导出仅在产物与引用抽屉）截图', 'chat-page-head.png', chatHeadShot);
    await page.getByRole('button', { name: '知识库', exact: true }).click();
    await page.waitForSelector('h1:has-text("知识库")', { timeout: 15000 });
    await page.getByRole('button', { name: '上传文档', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('heading', { name: '上传文档', exact: true }).waitFor({ timeout: 10000 });
    await page.addStyleTag({ content: DISABLE_ANIMATIONS });
    await page.waitForTimeout(300);
    const dialogShot = await dialog.screenshot({ type: 'png' });
    await checkShot(browser, '知识库上传对话框截图', 'knowledge-upload-dialog.png', dialogShot);

    // 命令面板截图（关闭动画/光标）
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
    await page.getByRole('button', { name: '工作任务', exact: true }).click().catch(() => {});
    await page.waitForTimeout(200);
    await page.keyboard.press('Control+k');
    const palette = page.getByRole('dialog');
    await palette.waitFor({ timeout: 10000 });
    await page.addStyleTag({ content: DISABLE_ANIMATIONS });
    await page.waitForTimeout(200);
    const paletteShot = await palette.screenshot({ type: 'png' });
    await checkShot(browser, '命令面板截图', 'command-palette.png', paletteShot);
    await page.keyboard.press('Escape');

    // 审批中心 / 审计与 Trace 页头（静态控件区，避免列表数据时间变化）
    await page.getByRole('button', { name: '审批中心', exact: true }).click();
    await page.waitForSelector('h1:has-text("审批中心")', { timeout: 15000 });
    await page.addStyleTag({ content: DISABLE_ANIMATIONS });
    await page.waitForTimeout(250);
    const approvalsHeadShot = await page.locator('.page-head:visible').first().screenshot({ type: 'png' });
    await checkShot(browser, '审批中心页头（筛选与导出）截图', 'approvals-page-head.png', approvalsHeadShot);
    await page.getByRole('button', { name: '审计与 Trace', exact: true }).click();
    await page.waitForSelector('h1:has-text("审计与 Trace")', { timeout: 15000 });
    await page.addStyleTag({ content: DISABLE_ANIMATIONS });
    await page.waitForTimeout(250);
    const auditHeadShot = await page.locator('.page-head:visible').first().screenshot({ type: 'png' });
    await checkShot(browser, '审计与 Trace 页头（导出操作）截图', 'audit-page-head.png', auditHeadShot);

    // 移动端登录页截图基线
    const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await mobile.emulateMedia({ reducedMotion: 'reduce' });
    await mobile.goto(CONSOLE_URL, { waitUntil: 'domcontentloaded' });
    await mobile.waitForSelector('.login-card', { timeout: 20000 });
    await mobile.getByRole('button', { name: /使用企业账号登录/ }).first().waitFor({ timeout: 20000 });
    await mobile.addStyleTag({ content: DISABLE_ANIMATIONS });
    await mobile.waitForLoadState('networkidle').catch(() => {});
    await mobile.waitForTimeout(400);
    const mobileShot = await mobile.locator('.login-card').screenshot({ type: 'png' });
    await checkShot(browser, '移动端登录页截图', 'login-mobile.png', mobileShot);
    await mobile.close();
  } finally {
    await browser.close();
  }
  if (failures > 0) {
    console.error(`视觉回归基线失败：${failures} 项`);
    process.exit(1);
  }
  console.log('视觉回归基线通过');
  process.exit(0);
}
main().catch((err) => { console.error(err); process.exit(1); });
