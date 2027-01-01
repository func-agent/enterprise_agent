#!/usr/bin/env node
import { requiredPasswordFor } from './demo-credentials.mjs';

/**
 * 控制台**布局几何基线**验收。
 *
 * 为什么是「几何」而不是「像素」：页面的**内容**是活的（文档列表、用户数、
 * 时间戳每次都不同），按像素比图必然天天红。但**版式**是死的 ——
 * 页头左基线、卡片左缘、滚动容器宽度、横向溢出，这些必须**逐页一致**。
 *
 * 这条脚本把每个页面在 4 档宽度下的关键几何量记下来，与仓库里的基线文件比对：
 *   · 标题文字左基线、首个内容块左缘、侧边栏右缘、滚动容器内容宽度、页面横向溢出。
 *
 * 它守住的是这轮反复出过问题的那一维：**跨页一致性**
 * （此前只校验「页内对齐」，没校验「页与页之间」）。
 *
 * 用法：
 *   node scripts/verify-console-layout-baseline.mjs              # 比对基线（不符即失败）
 *   node scripts/verify-console-layout-baseline.mjs --update     # 重新生成基线文件
 *
 * 需要 Keycloak + 全栈运行（不在 CI）。
 */
import { chromium } from 'playwright';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// 第一个**非 `--` 开头**的参数才是地址（`--update` 之类是开关，不是地址）。
const CONSOLE_URL = process.argv.slice(2).find((arg) => !arg.startsWith('--'))
  ?? process.env.EAP_CONSOLE_URL ?? 'http://127.0.0.1:5173';
const BASELINE_PATH = resolve(ROOT, 'tests/fixtures/console-layout-baseline.json');
const UPDATE = process.argv.includes('--update');
/** 允许的像素偏差：1px（不同浏览器的取整差异）。 */
const TOLERANCE = 1;

const WIDTHS = [
  { width: 1440, height: 900 },
  { width: 1280, height: 900 },
  { width: 768, height: 1024 },
  { width: 390, height: 844 },
];

const PAGES = [
  { tab: '工作任务', heading: null },
  { tab: '审批中心', heading: '审批中心' },
  { tab: '工作流', heading: '工作流' },
  { tab: '技能', heading: '技能' },
  { tab: '知识库', heading: '知识库' },
  { tab: '资料空间', heading: '资料空间' },
  { tab: '工具目录', heading: '工具目录' },
  { tab: '用户与权限', heading: '用户与权限' },
  { tab: '厂商接入与凭证', heading: '厂商接入与凭证' },
  { tab: '模型与路由', heading: '模型与路由' },
  { tab: '预算看板', heading: '预算看板' },
  { tab: '审计与 Trace', heading: '审计与 Trace' },
];

const LIB_DIR = resolve(ROOT, '.cache/chromium-libs');
if (existsSync(LIB_DIR) && !process.env.LD_LIBRARY_PATH?.includes(LIB_DIR)) {
  process.env.LD_LIBRARY_PATH = `${LIB_DIR}:${process.env.LD_LIBRARY_PATH ?? ''}`;
}
const FONT_CONFIG = resolve(ROOT, '.cache/fonts/fonts.conf');
if (existsSync(FONT_CONFIG)) process.env.FONTCONFIG_FILE = FONT_CONFIG;
const BROWSER_ENV = { ...process.env };
delete BROWSER_ENV.DISPLAY;

const ADMIN = {
  username: process.env.EAP_ADMIN_USER ?? 'eap-admin',
  password: requiredPasswordFor(process.env.EAP_ADMIN_USER ?? 'eap-admin'),
};

/** 取一个元素内文字的起始 x（Range 的文字盒，不是容器盒）。 */
const inkX = (element) => {
  if (!element || !element.firstChild) return null;
  const range = document.createRange();
  range.selectNodeContents(element);
  return Math.round(range.getBoundingClientRect().x);
};

async function measure(page) {
  return page.evaluate((inkSource) => {
    const inkX = eval(`(${inkSource})`);
    const visible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const de = document.documentElement;
    const head = [...document.querySelectorAll('.page-head')].find(visible);
    const h1 = head?.querySelector('h1') ?? null;
    const nav = document.querySelector('[data-sidebar="sidebar"]');
    const pane = head?.closest('.scroll-pane') ?? null;
    const firstBlock = head?.parentElement
      ? [...head.parentElement.children].find((el) => el !== head && visible(el))
      : null;
    const lines = head ? [...head.querySelectorAll('p')].filter(visible) : [];
    const titleRect = h1 ? h1.getBoundingClientRect() : null;
    const titleStyle = h1 ? getComputedStyle(h1) : null;
    const titleSingleLine = Boolean(titleRect && titleStyle && titleRect.height <= parseFloat(titleStyle.fontSize) * 1.8);
    // 相邻可见顶层卡片（.glass-panel）之间的垂直间距：统一 20px，不能贴在一起（0px）或被外边距叠加成 36px。
    const panels = [...document.querySelectorAll('.glass-panel')].filter(visible);
    const panelGaps = [];
    for (const panel of panels) {
      const next = panel.nextElementSibling;
      if (next && next.classList.contains('glass-panel') && visible(next)) {
        panelGaps.push(Math.round(next.getBoundingClientRect().top - panel.getBoundingClientRect().bottom));
      }
    }
    return {
      titleX: inkX(h1),
      titleSingleLine,
      titleHeight: titleRect ? Math.round(titleRect.height) : null,
      minPanelGap: panelGaps.length ? Math.min(...panelGaps) : null,
      // 说明行**各自**的左基线 —— 只记行数不够：说明行整体偏移不会被发现。
      lineXs: lines.map((line) => inkX(line)),
      headerRows: lines.length,
      firstBlockX: firstBlock ? Math.round(firstBlock.getBoundingClientRect().x) : null,
      sidebarRight: nav ? Math.round(nav.getBoundingClientRect().right) : null,
      paneClientWidth: pane ? pane.clientWidth : null,
      gutter: pane ? getComputedStyle(pane).scrollbarGutter : null,
      overflow: de.scrollWidth - de.clientWidth,
    };
  }, inkX.toString());
}

const failures = [];
function check(ok, message) {
  if (!ok) failures.push(message);
}

const browser = await chromium.launch({ headless: true, channel: 'chromium', env: BROWSER_ENV });
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
  const page = await context.newPage();
  await page.goto(CONSOLE_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.login-card', { timeout: 20000 });
  await page.locator('button', { hasText: '使用企业账号登录' }).first().click();
  await page.waitForURL(/protocol\/openid-connect\/auth/, { timeout: 20000 });
  await page.waitForSelector('#username', { timeout: 20000 });
  await page.fill('#username', ADMIN.username);
  await page.fill('#password', ADMIN.password);
  await Promise.all([page.waitForURL(/\/auth\/callback/, { timeout: 20000 }), page.click('#kc-login')]);
  await page.waitForSelector('.app-shell', { timeout: 20000 });
  await page.waitForTimeout(1500);

  const actual = {};
  for (const viewport of WIDTHS) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    for (const target of PAGES) {
      // 窄屏（<768px）侧边栏是抽屉：先点「打开导航」把它拉出来，再点页签。
      const drawerTrigger = page.getByRole('button', { name: '打开导航', exact: true });
      if (await drawerTrigger.count()) {
        await drawerTrigger.first().click().catch(() => {});
        await page.waitForTimeout(400);
      }
      const button = page.getByRole('button', { name: target.tab, exact: true });
      if (!(await button.count())) {
        failures.push(`找不到页签：${target.tab}`);
        continue;
      }
      await button.click();
      if (target.heading) {
        await page.getByRole('heading', { name: target.heading, exact: true }).waitFor({ timeout: 15000 });
      } else {
        await page.waitForTimeout(1200);
      }
      await page.waitForTimeout(600);
      const key = `${target.tab}@${viewport.width}`;
      actual[key] = await measure(page);
    }
  }

  if (UPDATE) {
    mkdirSync(dirname(BASELINE_PATH), { recursive: true });
    writeFileSync(BASELINE_PATH, `${JSON.stringify(actual, null, 2)}\n`, 'utf8');
    console.log(`基线已写入：${BASELINE_PATH}（${Object.keys(actual).length} 条）`);
  } else {
    if (!existsSync(BASELINE_PATH)) {
      throw new Error(`基线文件不存在：${BASELINE_PATH}，请先跑一次 --update`);
    }
    const expected = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));
    for (const key of Object.keys(expected)) {
      if (!actual[key]) {
        failures.push(`基线里的页面没跑到：${key}`);
        continue;
      }
      for (const field of ['titleX', 'firstBlockX', 'sidebarRight', 'paneClientWidth']) {
        const want = expected[key][field];
        const got = actual[key][field];
        if (want === null && got === null) continue;
        if (want === null || got === null) {
          failures.push(`${key} 的 ${field} 与基线不一致（基线 ${want} / 实测 ${got}）`);
          continue;
        }
        check(Math.abs(want - got) <= TOLERANCE, `${key} 的 ${field} 与基线不一致（基线 ${want} / 实测 ${got}）`);
      }
      // 说明行左基线：逐行与基线比，且必须与标题文字同线。
      const wantLines = expected[key].lineXs ?? [];
      const gotLines = actual[key].lineXs ?? [];
      check(wantLines.length === gotLines.length, `${key} 说明行数与基线不一致（基线 ${wantLines.length} / 实测 ${gotLines.length}）`);
      for (let i = 0; i < Math.min(wantLines.length, gotLines.length); i += 1) {
        check(
          wantLines[i] === null || gotLines[i] === null
            ? wantLines[i] === gotLines[i]
            : Math.abs(wantLines[i] - gotLines[i]) <= TOLERANCE,
          `${key} 第 ${i + 1} 行说明的左基线与基线不一致（基线 ${wantLines[i]} / 实测 ${gotLines[i]}）`,
        );
      }
      check(expected[key].overflow === actual[key].overflow, `${key} 出现横向溢出（基线 ${expected[key].overflow} / 实测 ${actual[key].overflow}）`);
      check(actual[key].overflow <= 0, `${key} 页面级横向溢出 ${actual[key].overflow}px`);
      // —— 页头相关断言只在**该宽度下确实有页头**时做：
      //    窄屏下的聊天页走的是另一套布局（没有 .page-head），不适用这些判据。
      if (actual[key].titleX !== null) {
        check(actual[key].gutter === 'stable', `${key} 的滚动容器未固定预留滚动条位置（${actual[key].gutter}）`);
        check(actual[key].headerRows >= 2, `${key} 页头说明行只有 ${actual[key].headerRows} 行（应为主旨行 + 补充行）`);
        check(actual[key].titleSingleLine, `${key} 页头标题被折成多行（高度 ${actual[key].titleHeight}px）`);
        check(actual[key].minPanelGap === null || actual[key].minPanelGap >= 12, `${key} 相邻卡片间距过窄（${actual[key].minPanelGap}px，应 ≥12px，标准 20px）`);
        // 页头导航开关占据原标题位置，标题（与说明行）在 md+ 相对内容块右移 36px；
        // 内容块保持容器左右对称边距。窄屏没有该开关，标题与内容块应同线。
        const width = Number(key.split('@')[1] ?? 0);
        const expectedTitleOffset = width >= 768 ? 36 : 0;
        check(
          actual[key].firstBlockX === null
            || Math.abs((actual[key].titleX - actual[key].firstBlockX) - expectedTitleOffset) <= TOLERANCE,
          `${key} 页头标题相对内容块偏移应为 ${expectedTitleOffset}px（标题 ${actual[key].titleX} / 内容块 ${actual[key].firstBlockX}）`,
        );
        for (const [index, lineX] of gotLines.entries()) {
          check(lineX === null || Math.abs(lineX - actual[key].titleX) <= TOLERANCE, `${key} 第 ${index + 1} 行说明与标题文字左缘不一致（${lineX} / ${actual[key].titleX}）`);
        }
      }
    }
    for (const key of Object.keys(actual)) {
      check(Boolean(expected[key]), `出现了基线里没有的页面：${key}`);
    }
  }
} finally {
  await browser.close();
}

if (failures.length > 0) {
  console.error(`布局基线验收失败（${failures.length} 项）：`);
  for (const item of failures.slice(0, 30)) console.error(`  · ${item}`);
  process.exit(1);
}
console.log(`控制台布局基线验收全部通过（${PAGES.length} 个页面 × ${WIDTHS.length} 档宽度）。`);
