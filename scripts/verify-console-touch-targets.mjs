#!/usr/bin/env node
/**
 * 浏览器尺寸检查 —— 触控目标与**真实渲染**字号。
 *
 * 为什么必须单列（不在 `tests/ui-tokens.test.ts` 里）：
 * 静态门禁只能看源码字面量，看不到「渲染出来到底多大」。而 R3（触控目标 ≥ 24×24）
 * 与相对单位的字号（`em` / `%`）**只有拿到真实渲染值才能判**。
 *
 * 上一轮踩过的两个测量坑，这里明确避开：
 *   1. **压缩后 CSS 的 grep 形式** —— 不 grep 样式表，直接读 `getComputedStyle`；
 *   2. **正则只认 `rgba()`** —— 不解析颜色字面量，只读 `fontSize` / `getBoundingClientRect`。
 *
 * 前置条件：平台已启动（网关 8080 / 控制台 5173），Keycloak 可用，账号口令走环境变量
 * （见 `scripts/demo-credentials.mjs`）。浏览器：npx playwright install chromium
 *
 * ── 覆盖范围与盲区（写在这里留档，改判据时一并更新）─────────────────────────────
 *
 * 1. **覆盖范围**：侧栏 11 个页签的已渲染状态（桌面 1440×900）；7 个代表性对话框
 *    （资料空间「上传文件」/「新建资料」、审计页「保存维护开关」确认框、用户与权限「新增用户」、
 *    知识库「上传文档」、工作流「新建工作流」、模型与路由「删除虚拟模型」确认框）；
 *    侧栏账号信息浮层（Popover）；窄屏 390×844 / 375×812（工作任务 / 侧栏抽屉 / 资料空间）
 *    与 768×1024、1024×768、844×390 横屏（工作任务 / 资料空间或抽屉）；登录页键盘 Tab
 *    焦点可见样式检查。
 *    **仍未覆盖**：审批决定、工作流节点配置等其余弹窗/下拉，其它宽度/断点与焦点顺序。
 * 2. **只量可见元素**：`display:none` / `visibility:hidden` / 零尺寸的元素一律跳过。
 *    因此「折叠起来的侧栏里的按钮」不在覆盖范围内。
 * 3. **侧栏导轨按 WCAG 2.5.8「等效控件」豁免，且豁免是条件式的** ——
 *    当页找不到达标的可点击等价控件时，导轨照常判失败。详见 `hasEquivalentControl`。
 * 4. **行内链接放行**：正文里的 `a` 是 inline 布局，按 WCAG 2.5.8 的行内例外放过。
 * 5. **本脚本不在默认 `verify` CI**：需要 Keycloak + 全栈/轻栈运行；已纳入可选
 *    `Browser E2E (可选)` 工作流的 `full` 轻栈套件（`scripts/ci-browser-smoke.sh`）。
 *
 * 用法：node scripts/verify-console-touch-targets.mjs
 * 退出码：0 = 全部达标；1 = 有不达标项。
 */
import { chromium } from 'playwright';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requiredPasswordFor } from './demo-credentials.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Chromium 在精简系统上可能缺少数个 GTK/ATK 共享库。 */
const LIB_DIR = resolve(ROOT, '.cache/chromium-libs');
if (existsSync(LIB_DIR) && !process.env.LD_LIBRARY_PATH?.includes(LIB_DIR)) {
  process.env.LD_LIBRARY_PATH = `${LIB_DIR}:${process.env.LD_LIBRARY_PATH ?? ''}`;
}

/** 必须清掉 DISPLAY：本机残留了失效的 X server，Chromium 会去连它导致合成器不出帧。 */
const BROWSER_ENV = { ...process.env };
delete BROWSER_ENV.DISPLAY;

const CONSOLE_URL = process.env.EAP_CONSOLE_URL ?? 'http://127.0.0.1:5173';

/** 触控目标最小边长（px）。 */
const MIN_TARGET_PX = 24;
/** 最小渲染字号（px）。 */
const MIN_FONT_PX = 12;

/** 需要检查的页签（侧栏按钮名）。 */
/** 在指定视口下登录并量工作任务 + 资料空间（窄屏走侧栏抽屉，宽屏走可见导航）。 */
async function measureViewport(width, height, label, account) {
  const viewportPage = await browser.newPage({ viewport: { width, height } });
  try {
    await login(viewportPage, account, requiredPasswordFor(account));
    await viewportPage.waitForTimeout(500);
    await measureAndCheck(`${label} 工作任务`, viewportPage);
    const visibleNav = viewportPage.getByRole('button', { name: '资料空间', exact: true }).locator('visible=true');
    if ((await visibleNav.count()) > 0) {
      await visibleNav.first().click();
      await viewportPage.waitForTimeout(700);
      await measureAndCheck(`${label} 资料空间`, viewportPage);
    } else {
      const trigger = viewportPage.locator('button[data-slot="sidebar-trigger"]:visible').first();
      await trigger.click();
      const sheet = viewportPage.locator('[role="dialog"]').first();
      await sheet.waitFor({ timeout: 10000 });
      await viewportPage.waitForTimeout(300);
      await measureAndCheck(`${label} 侧栏抽屉`, viewportPage, '[role="dialog"]');
      await sheet.getByRole('button', { name: '资料空间', exact: true }).click();
      await viewportPage.waitForTimeout(700);
      await measureAndCheck(`${label} 资料空间`, viewportPage);
    }
  } finally {
    await viewportPage.close();
  }
}

/** 登录页键盘 Tab 焦点可见性：至少有一个可聚焦控件带可见 outline 或 box-shadow。 */
async function checkKeyboardFocusVisible() {
  const focusPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await focusPage.goto(CONSOLE_URL, { waitUntil: 'domcontentloaded' });
    await focusPage.waitForSelector('.login-card', { timeout: 20000 });
    let visible = false;
    let detail = '未找到可聚焦控件';
    for (let step = 0; step < 12; step += 1) {
      await focusPage.keyboard.press('Tab');
      const info = await focusPage.evaluate(() => {
        const element = document.activeElement;
        if (!(element instanceof HTMLElement)) return null;
        if (!element.matches('button, a, input, select, textarea, [tabindex]')) return null;
        const style = getComputedStyle(element);
        return {
          tag: element.tagName.toLowerCase(),
          text: (element.innerText || element.getAttribute('aria-label') || '').trim().slice(0, 40),
          focusVisible: element.matches(':focus-visible'),
          outlineStyle: style.outlineStyle,
          outlineWidth: style.outlineWidth,
          boxShadow: style.boxShadow,
        };
      });
      if (!info) continue;
      const hasOutline = info.outlineStyle !== 'none' && parseFloat(info.outlineWidth) > 0;
      const hasShadow = info.boxShadow !== 'none' && info.boxShadow !== '';
      detail = `${info.tag}「${info.text}」 outline=${info.outlineStyle}/${info.outlineWidth} shadow=${hasShadow ? 'yes' : 'no'}`;
      if (info.focusVisible && (hasOutline || hasShadow)) {
        visible = true;
        break;
      }
    }
    check('登录页键盘 Tab 焦点可见样式', visible, visible ? detail : `未检测到可见焦点：${detail}`);
  } finally {
    await focusPage.close();
  }
}

const TABS = [
  { label: '工作任务', user: true },
  { label: '审批中心', user: true },
  { label: '工作流', user: true },
  { label: '知识库', user: true },
  { label: '资料空间', user: true },
  { label: '工具目录', user: true },
  { label: '用户与权限', user: false },
  { label: '厂商接入与凭证', user: false },
  { label: '模型与路由', user: false },
  { label: '预算看板', user: false },
  { label: '审计与 Trace', user: false },
];

const results = [];
let failures = 0;

function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  if (!ok) failures += 1;
  console.log(`  ${ok ? '✅' : '❌'} ${name}${detail ? ` —— ${detail}` : ''}`);
}

/** 描述一个元素，便于人工定位。 */
const describe = `((el) => {
  const text = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || '')
    .replace(/\\s+/g, ' ')
    .trim()
    .slice(0, 40);
  const cls = (el.className && typeof el.className === 'string' ? el.className : '')
    .split(/\\s+/)
    .filter(Boolean)
    .slice(0, 3)
    .join('.');
  return el.tagName.toLowerCase() + (cls ? '.' + cls : '') + (text ? ' «' + text + '»' : '');
})`;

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

/** 在浏览器里量一遍当前页（scopeSelector 非空时只量该容器，如对话框/抽屉）。 */
async function measure(page, scopeSelector = null) {
  return page.evaluate(
    ({ minTarget, minFont, scope }) => {
      const root = scope ? document.querySelector(scope) : document;
      const INTERACTIVE = 'button, a[href], input, select, textarea, [role="button"], [role="tab"], [role="menuitem"], [role="switch"], [role="checkbox"], [role="radio"]';
      const describe = (el) => {
        const text = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 40);
        const cls = (el.className && typeof el.className === 'string' ? el.className : '')
          .split(/\s+/)
          .filter(Boolean)
          .slice(0, 3)
          .join('.');
        return el.tagName.toLowerCase() + (cls ? '.' + cls : '') + (text ? ' «' + text + '»' : '');
      };

      /** 元素是否真的在渲染树上（有盒子、没被 display:none / visibility:hidden 藏掉）。 */
      const isRendered = (el) => {
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };

      /**
       * WCAG 2.5.8「等效控件」豁免 —— 条件式，不是无条件放行。
       *
       * 侧栏拖拽导轨（`[data-slot="sidebar-rail"]`）只有 16px 宽，但它是 `w-4` 的
       * **装饰性拖拽条**：真正可点击、可聚焦、能用键盘操作的等价控件是同一侧的
       * `SidebarTrigger`（28×28，见 `components/ui.tsx` 的 `NavToggle`）。
       *
       * **为什么必须写成条件式**：如果只按选择器白名单放过这个导轨，
       * 哪天有人把 `NavToggle` 删了（或它被窄屏隐藏规则藏掉了），
       * 平台上就只剩下一个 16px 的、唯一的开合入口 —— 门禁却还在报绿。
       * 所以豁免的前提是**当页确实存在一个达标的等价控件**：
       * 找不到就照常判失败。
       *
       * **判据必须限定在「同一个功能」上**：不能写成「页面上随便有个够大的按钮就放行」——
       * 那样等于把豁免变成无条件放行（本页到处是 ≥24px 的按钮，导轨永远豁免）。
       * 这里要求等价控件**本身就是侧栏开合控件**（`data-slot="sidebar-trigger"`）：
       * 同一个动作、同一组 aria-label，导轨只是它的拖拽替身。
       *
       * 判据：当页存在**可见的** `button[data-slot="sidebar-trigger"]`，
       * 且其渲染尺寸 ≥ 24×24。
       */
      const hasEquivalentControl = (el) => {
        if (el.getAttribute('data-slot') !== 'sidebar-rail') return false;
        for (const other of document.querySelectorAll('button[data-slot="sidebar-trigger"]')) {
          if (other === el) continue;
          if (!isRendered(other)) continue;
          const r = other.getBoundingClientRect();
          if (Math.round(r.width) >= minTarget && Math.round(r.height) >= minTarget) return true;
        }
        return false;
      };

      if (!root) return { small: [], tiny: [], missing: true };
      const small = [];
      for (const el of root.querySelectorAll(INTERACTIVE)) {
        if (!isRendered(el)) continue;
        // 行内正文里的链接不是「UI 组件」，按 WCAG 2.5.8 的行内豁免放过。
        const style = getComputedStyle(el);
        if (el.tagName === 'A' && style.display.startsWith('inline')) continue;
        const r = el.getBoundingClientRect();
        const w = Math.round(r.width);
        const h = Math.round(r.height);
        if (w < minTarget || h < minTarget) {
          if (hasEquivalentControl(el)) continue;
          small.push({ desc: describe(el), w, h });
        }
      }

      const tiny = [];
      for (const el of root.querySelectorAll('*')) {
        // 只看直接含可见文字的元素（避免把容器算进去）。
        const hasText = [...el.childNodes].some(
          (n) => n.nodeType === 3 && n.textContent.trim().length > 0,
        );
        if (!hasText) continue;
        if (!isRendered(el)) continue;
        const size = Math.round(parseFloat(getComputedStyle(el).fontSize));
        if (size < minFont) {
          tiny.push({ desc: describe(el), size });
        }
      }

      return { small, tiny, missing: false };
    },
    { minTarget: MIN_TARGET_PX, minFont: MIN_FONT_PX, scope: scopeSelector },
  );
}

/** 测量前等待容器内有限入场/缩放动画结束（对话框 zoom-in-95 等瞬时缩放会造成 23×23 假阴性）。 */
async function settleAnimations(page, scopeSelector) {
  if (!scopeSelector) return;
  await page.evaluate(async (scope) => {
    const root = document.querySelector(scope);
    if (!root) return;
    const animations = root.getAnimations({ subtree: true }).filter((animation) => {
      const timing = animation.effect?.getComputedTiming();
      return timing && timing.iterations !== Infinity;
    });
    await Promise.all(animations.map((animation) => animation.finished.catch(() => undefined)));
  }, scopeSelector);
}

/** 对当前页面/指定容器跑两项检查并记录结果。 */
async function measureAndCheck(label, page, scopeSelector = null) {
  await settleAnimations(page, scopeSelector);
  const { small, tiny, missing } = await measure(page, scopeSelector);
  check(
    `${label}：触控目标 ≥ ${MIN_TARGET_PX}×${MIN_TARGET_PX} px`,
    !missing && small.length === 0,
    missing
      ? `未找到测量容器 ${scopeSelector}`
      : small.length === 0
        ? ''
        : `${small.length} 个偏小：` +
          small.slice(0, 5).map((s) => `${s.w}×${s.h} ${s.desc}`).join('；'),
  );
  check(
    `${label}：渲染字号 ≥ ${MIN_FONT_PX}px`,
    !missing && tiny.length === 0,
    missing
      ? `未找到测量容器 ${scopeSelector}`
      : tiny.length === 0
        ? ''
        : `${tiny.length} 处偏小：` + tiny.slice(0, 5).map((t) => `${t.size}px ${t.desc}`).join('；'),
  );
}

const browser = await chromium.launch({ headless: true, channel: 'chromium', env: BROWSER_ENV });
try {
  const adminUser = process.env.EAP_ADMIN_USER ?? 'eap-ops';
  const admin = await browser.newPage();
  await login(admin, adminUser, requiredPasswordFor(adminUser));

  const userName = process.env.EAP_TEST_USER ?? 'eap-demo';
  const user = await browser.newPage();
  await login(user, userName, requiredPasswordFor(userName));

  for (const tab of TABS) {
    const page = tab.user ? user : admin;
    const button = page.getByRole('button', { name: tab.label, exact: true });
    if ((await button.count()) === 0) continue;
    await button.first().click();
    await page.waitForTimeout(700);

    await measureAndCheck(tab.label, page);
  }

  // —— 代表性对话框（桌面）：资料空间「上传文件」 ——
  await user.getByRole('button', { name: '资料空间', exact: true }).click();
  await user.getByRole('heading', { name: '资料空间', exact: true }).waitFor();
  await user.getByRole('button', { name: '上传文件', exact: true }).click();
  await user.locator('[role="dialog"]').waitFor({ timeout: 10000 });
  await user.waitForTimeout(300);
  await measureAndCheck('对话框（资料空间上传文件）', user, '[role="dialog"]');
  await user.keyboard.press('Escape');
  await user.locator('[role="dialog"]').waitFor({ state: 'hidden', timeout: 10000 });

  // —— 代表性对话框（桌面）：资料空间「新建资料」 ——
  await user.getByRole('button', { name: '新建资料', exact: true }).click();
  await user.getByRole('dialog').getByRole('heading', { name: '新建资料', exact: true }).waitFor({ timeout: 10000 });
  await user.waitForTimeout(300);
  await measureAndCheck('对话框（资料空间新建资料）', user, '[role="dialog"]');
  await user.keyboard.press('Escape');
  await user.locator('[role="dialog"]').waitFor({ state: 'hidden', timeout: 10000 });

  // —— 下拉/浮层（桌面）：侧栏账号信息浮层 ——
  await user.locator('button[aria-label="查看当前登录身份"]:visible').first().click();
  await user.locator('[data-slot="popover-content"]').waitFor({ timeout: 10000 });
  await user.waitForTimeout(300);
  await measureAndCheck('账号信息浮层', user, '[data-slot="popover-content"]');
  await user.keyboard.press('Escape');
  await user.locator('[data-slot="popover-content"]').waitFor({ state: 'hidden', timeout: 10000 });

  // —— 代表性对话框（桌面）：审计与 Trace 的维护开关二次确认 ——
  await admin.getByRole('heading', { name: '审计与 Trace', exact: true }).waitFor();
  await admin.getByRole('tab', { name: '对象存储孤儿巡检', exact: true }).click();
  await admin.getByRole('button', { name: '保存维护开关', exact: true }).waitFor({ timeout: 10000 });
  await admin.getByRole('button', { name: '保存维护开关', exact: true }).click();
  await admin.getByRole('dialog').waitFor({ timeout: 10000 });
  await admin.waitForTimeout(300);
  await measureAndCheck('对话框（维护开关二次确认）', admin, '[role="dialog"]');
  await admin.getByRole('button', { name: '取消', exact: true }).click();
  await admin.locator('[role="dialog"]').waitFor({ state: 'hidden', timeout: 10000 });

  // —— 代表性对话框（桌面）：用户与权限「新增用户」 ——
  await admin.getByRole('button', { name: '用户与权限', exact: true }).click();
  await admin.getByRole('button', { name: '新增用户', exact: true }).click();
  await admin.getByRole('dialog').getByRole('heading', { name: '新增用户', exact: true }).waitFor({ timeout: 10000 });
  await admin.waitForTimeout(300);
  await measureAndCheck('对话框（用户与权限新增用户）', admin, '[role="dialog"]');
  await admin.keyboard.press('Escape');
  await admin.locator('[role="dialog"]').waitFor({ state: 'hidden', timeout: 10000 });

  // —— 代表性对话框（桌面）：知识库「上传文档」 ——
  await admin.getByRole('button', { name: '知识库', exact: true }).click();
  await admin.getByRole('button', { name: '上传文档', exact: true }).click();
  await admin.getByRole('dialog').getByRole('heading', { name: '上传文档', exact: true }).waitFor({ timeout: 10000 });
  await admin.waitForTimeout(300);
  await measureAndCheck('对话框（知识库上传文档）', admin, '[role="dialog"]');
  await admin.keyboard.press('Escape');
  await admin.locator('[role="dialog"]').waitFor({ state: 'hidden', timeout: 10000 });

  // —— 代表性对话框（桌面）：工作流「新建工作流」 ——
  await admin.getByRole('button', { name: '工作流', exact: true }).click();
  await admin.getByRole('button', { name: '新建工作流', exact: true }).click();
  await admin.getByRole('dialog').getByRole('heading', { name: '新建工作流', exact: true }).waitFor({ timeout: 10000 });
  await admin.waitForTimeout(300);
  await measureAndCheck('对话框（工作流新建工作流）', admin, '[role="dialog"]');
  await admin.keyboard.press('Escape');
  await admin.locator('[role="dialog"]').waitFor({ state: 'hidden', timeout: 10000 });

  // —— 代表性对话框（桌面）：模型与路由「删除虚拟模型」确认 ——
  await admin.getByRole('button', { name: '模型与路由', exact: true }).click();
  const deleteModelButton = admin.locator('button[aria-label^="删除 "]:visible:not([disabled])').first();
  await deleteModelButton.waitFor({ timeout: 10000 });
  await deleteModelButton.click();
  await admin.getByRole('dialog').getByRole('heading', { name: '删除虚拟模型', exact: true }).waitFor({ timeout: 10000 });
  await admin.waitForTimeout(300);
  await measureAndCheck('对话框（删除虚拟模型确认）', admin, '[role="dialog"]');
  await admin.getByRole('button', { name: '取消', exact: true }).click();
  await admin.locator('[role="dialog"]').waitFor({ state: 'hidden', timeout: 10000 });

  // —— 键盘 Tab 焦点可见样式（登录页，新页面） ——
  await checkKeyboardFocusVisible();

  // —— 多视口：窄屏 390 / 375，平板 768 / 1024，横屏 844×390 ——
  await measureViewport(390, 844, '窄屏 390×844', userName);
  await measureViewport(375, 812, '窄屏 375×812', userName);
  await measureViewport(768, 1024, '平板 768×1024', userName);
  await measureViewport(1024, 768, '桌面窄幅 1024×768', userName);
  await measureViewport(844, 390, '横屏 844×390', userName);
} finally {
  await browser.close();
}

console.log('\n════════════════════════════════════════════════════');
if (failures === 0) {
  console.log(` ✅ 全部 ${results.length} 项达标`);
  console.log('════════════════════════════════════════════════════');
  process.exit(0);
}
console.log(` ❌ ${failures} 项不达标（共 ${results.length} 项）`);
console.log('════════════════════════════════════════════════════');
process.exit(1);
