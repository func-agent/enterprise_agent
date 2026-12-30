/**
 * 本地视觉回归基线（截图 sha256 比对，不依赖外部服务）。
 * 用法：
 *   node scripts/verify-console-visual-baseline.mjs --update   # 重建本地基线
 *   node scripts/verify-console-visual-baseline.mjs            # 比对基线
 * 基线：登录页整页截图、知识库上传对话框元素截图（关闭动画、prefers-reduced-motion）。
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

async function main() {
  const browser = await chromium.launch({ headless: true, channel: 'chromium', env: BROWSER_ENV });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  try {
    const loginBaseline = resolve(BASELINE_DIR, 'login.png');
    await login(page);
    await page.waitForTimeout(300);
    const loginShot = await page.locator('.login-card').screenshot({ type: 'png' });
    if (UPDATE) {
      mkdirSync(BASELINE_DIR, { recursive: true });
      writeFileSync(loginBaseline, loginShot);
      check('重建登录页截图基线', true, `${(loginShot.length / 1024).toFixed(0)} KB`);
    } else {
      const expected = existsSync(loginBaseline) ? readFileSync(loginBaseline) : null;
      check('登录页截图与基线一致', expected !== null && sha256(expected) === sha256(loginShot),
        expected ? sha256(loginShot).slice(0, 12) : '缺少基线，先运行 --update');
    }

    // 登录并截取知识库「上传文档」对话框（元素截图，避免列表数据时间变化）。
    await page.locator('button', { hasText: '使用企业账号登录' }).first().click();
    await page.waitForURL(/protocol\/openid-connect\/auth/, { timeout: 20000 });
    await page.fill('#username', ADMIN_USER);
    await page.fill('#password', requiredPasswordFor(ADMIN_USER));
    await Promise.all([page.waitForURL(/\/auth\/callback/, { timeout: 25000 }), page.click('#kc-login')]);
    await page.waitForSelector('.app-shell', { timeout: 25000 });
    await page.getByRole('button', { name: '知识库', exact: true }).click();
    await page.waitForSelector('h1:has-text("知识库")', { timeout: 15000 });
    await page.getByRole('button', { name: '上传文档', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('heading', { name: '上传文档', exact: true }).waitFor({ timeout: 10000 });
    await page.addStyleTag({ content: DISABLE_ANIMATIONS });
    await page.waitForTimeout(300);
    const dialogShot = await dialog.screenshot({ type: 'png' });
    const dialogBaseline = resolve(BASELINE_DIR, 'knowledge-upload-dialog.png');
    if (UPDATE) {
      mkdirSync(BASELINE_DIR, { recursive: true });
      writeFileSync(dialogBaseline, dialogShot);
      check('重建知识库上传对话框截图基线', true, `${(dialogShot.length / 1024).toFixed(0)} KB`);
    } else {
      const expected = existsSync(dialogBaseline) ? readFileSync(dialogBaseline) : null;
      check('知识库上传对话框截图与基线一致', expected !== null && sha256(expected) === sha256(dialogShot),
        expected ? sha256(dialogShot).slice(0, 12) : '缺少基线，先运行 --update');
    }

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
    const paletteBaseline = resolve(BASELINE_DIR, 'command-palette.png');
    if (UPDATE) {
      mkdirSync(BASELINE_DIR, { recursive: true });
      writeFileSync(paletteBaseline, paletteShot);
      check('重建命令面板截图基线', true, `${(paletteShot.length / 1024).toFixed(0)} KB`);
    } else {
      const expected = existsSync(paletteBaseline) ? readFileSync(paletteBaseline) : null;
      check('命令面板截图与基线一致', expected !== null && sha256(expected) === sha256(paletteShot),
        expected ? sha256(paletteShot).slice(0, 12) : '缺少基线，先运行 --update');
    }
    await page.keyboard.press('Escape');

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
    const mobileBaseline = resolve(BASELINE_DIR, 'login-mobile.png');
    if (UPDATE) {
      mkdirSync(BASELINE_DIR, { recursive: true });
      writeFileSync(mobileBaseline, mobileShot);
      check('重建移动端登录页截图基线', true, `${(mobileShot.length / 1024).toFixed(0)} KB`);
    } else {
      const expected = existsSync(mobileBaseline) ? readFileSync(mobileBaseline) : null;
      check('移动端登录页截图与基线一致', expected !== null && sha256(expected) === sha256(mobileShot),
        expected ? sha256(mobileShot).slice(0, 12) : '缺少基线，先运行 --update');
    }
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
