/**
 * 控制台可访问性验收（需要 Keycloak + 轻栈/全栈，不在默认 CI，纳入 full 套件）。
 *
 * 覆盖：
 *   - 登录后主导航地标与可访问名；
 *   - 知识库「上传文档」对话框：role=dialog/aria-modal、初始焦点落入对话框、
 *     Tab/Shift+Tab 焦点循环不逃逸、表单控件都有关联标签或 aria-label、
 *     对话框内按钮都有可访问名、Escape 关闭并归还焦点；
 *   - Toast 容器 role=status + aria-live=polite；
 *   - 当前页可见按钮不出现「无文字/无 aria-label/无 title」的无名按钮。
 *
 * 用法：node scripts/verify-console-a11y.mjs [控制台地址]
 */
import { requiredPasswordFor } from './demo-credentials.mjs';
import { chromium } from 'playwright';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LIB_DIR = resolve(ROOT, '.cache/chromium-libs');
if (existsSync(LIB_DIR) && !process.env.LD_LIBRARY_PATH?.includes(LIB_DIR)) {
  process.env.LD_LIBRARY_PATH = `${LIB_DIR}:${process.env.LD_LIBRARY_PATH ?? ''}`;
}
const BROWSER_ENV = { ...process.env };
delete BROWSER_ENV.DISPLAY;

const CONSOLE_URL = process.argv[2] ?? process.env.EAP_CONSOLE_URL ?? 'http://127.0.0.1:5173';
const ADMIN_USER = process.env.EAP_ADMIN_USER ?? 'eap-admin';

let failures = 0;
function check(name, ok, detail = '') {
  if (!ok) failures += 1;
  console.log(`  ${ok ? '✅' : '❌'} ${name}${detail ? ` —— ${detail}` : ''}`);
}

async function login(page, username) {
  await page.goto(CONSOLE_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.login-card', { timeout: 20000 });
  await page.locator('button', { hasText: '使用企业账号登录' }).first().click();
  await page.waitForURL(/protocol\/openid-connect\/auth/, { timeout: 20000 });
  await page.fill('#username', username);
  await page.fill('#password', requiredPasswordFor(username));
  await Promise.all([page.waitForURL(/\/auth\/callback/, { timeout: 25000 }), page.click('#kc-login')]);
  await page.waitForSelector('.app-shell', { timeout: 25000 });
}

async function main() {
  const browser = await chromium.launch({ headless: true, channel: 'chromium', env: BROWSER_ENV });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  try {
    await login(page, ADMIN_USER);

    const nav = page.locator('[aria-label="主导航"]');
    check('登录后存在「主导航」地标', (await nav.count()) > 0);
    check('主导航内按钮都有可访问名', await page.evaluate(() => {
      const root = document.querySelector('[aria-label="主导航"]');
      if (!root) return false;
      const buttons = [...root.querySelectorAll('button,[role="button"]')].filter((el) => (el).offsetParent !== null);
      return buttons.every((el) => {
        const name = (el.getAttribute('aria-label') ?? el.getAttribute('title') ?? el.textContent ?? '').trim();
        return name.length > 0;
      });
    }));

    check('Toast 容器声明 role=status + aria-live=polite', await page.locator('[role="status"][aria-live="polite"]').count() > 0);

    // —— 聊天页：产物与引用抽屉 ——
    await page.getByRole('button', { name: '产物与引用', exact: true }).click();
    const artifactDialog = page.getByRole('dialog');
    await artifactDialog.getByRole('heading', { name: '产物与引用', exact: true }).waitFor({ timeout: 10000 });
    check('产物与引用抽屉可打开且带 aria-modal', await artifactDialog.evaluate((el) => el.getAttribute('role') === 'dialog' && el.getAttribute('aria-modal') === 'true'));
    check('产物与引用抽屉含知识引用/附件分区与 Markdown/JSON 导出按钮',
      (await artifactDialog.locator('[data-artifact-drawer]').innerText()).includes('知识引用')
      && (await artifactDialog.locator('[data-artifact-drawer]').innerText()).includes('附件')
      && (await artifactDialog.getByRole('button', { name: '导出 Markdown', exact: true }).count()) === 1
      && (await artifactDialog.getByRole('button', { name: '导出 JSON', exact: true }).count()) === 1);
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
    check('Escape 可关闭产物与引用抽屉', (await page.getByRole('dialog').count()) === 0);

    await page.getByRole('button', { name: '知识库', exact: true }).click();
    await page.waitForSelector('h1:has-text("知识库")', { timeout: 15000 });

    const namelessButtons = await page.evaluate(() => {
      const buttons = [...document.querySelectorAll('main button, [role="main"] button, button')]
        .filter((el) => (el).offsetParent !== null && !el.closest('[role="dialog"]'));
      return buttons.filter((el) => {
        const name = (el.getAttribute('aria-label') ?? el.getAttribute('title') ?? el.textContent ?? '').trim();
        return name.length === 0;
      }).length;
    });
    check('知识库页可见按钮都有可访问名', namelessButtons === 0, `无名按钮 ${namelessButtons} 个`);
    const h1Count = await page.evaluate(() => [...document.querySelectorAll('h1')].filter((el) => el.offsetParent !== null).length);
    check('知识库页可见 h1 恰好一个', h1Count === 1, `可见 h1 ${h1Count} 个`);
    const headingJumps = await page.evaluate(() => {
      const levels = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')]
        .filter((el) => el.offsetParent !== null)
        .map((el) => Number(el.tagName.slice(1)));
      let jumps = 0;
      for (let i = 1; i < levels.length; i += 1) {
        if (levels[i] - levels[i - 1] > 1) jumps += 1;
      }
      return jumps;
    });
    check('标题层级不跳级（不出现 h2→h4 之类）', headingJumps === 0, `跳级 ${headingJumps} 处`);
    const missingAlt = await page.evaluate(() => [...document.images].filter((img) => !img.hasAttribute('alt')).length);
    check('可见图片均有 alt 属性', missingAlt === 0, `缺 alt ${missingAlt} 个`);

    const uploadButton = page.getByRole('button', { name: '上传文档', exact: true });
    await uploadButton.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('heading', { name: '上传文档', exact: true }).waitFor({ timeout: 10000 });
    await page.waitForTimeout(250);

    check('对话框具备 role=dialog 且标注 aria-modal', await dialog.evaluate((el) => el.getAttribute('role') === 'dialog' && el.getAttribute('aria-modal') === 'true'));

    const initialFocusInside = await page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]')));
    check('打开后初始焦点落在对话框内', initialFocusInside);

    let focusStayedInside = true;
    for (let i = 0; i < 15; i += 1) {
      await page.keyboard.press('Tab');
      const inside = await page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]')));
      if (!inside) {
        focusStayedInside = false;
        break;
      }
    }
    check('Tab 焦点在对话框内循环不逃逸', focusStayedInside);
    let shiftStayedInside = true;
    for (let i = 0; i < 6; i += 1) {
      await page.keyboard.press('Shift+Tab');
      const inside = await page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]')));
      if (!inside) {
        shiftStayedInside = false;
        break;
      }
    }
    check('Shift+Tab 反向焦点同样不逃逸', shiftStayedInside);

    const formLabels = await dialog.evaluate((root) => {
      const controls = [...root.querySelectorAll('input, select, textarea')];
      const missing = controls.filter((el) => {
        const id = el.getAttribute('id');
        const hasAria = Boolean(el.getAttribute('aria-label') || el.getAttribute('aria-labelledby'));
        const hasLabel = Boolean(id && root.querySelector(`label[for="${CSS.escape(id)}"]`));
        const wrapped = Boolean(el.closest('label'));
        return !hasAria && !hasLabel && !wrapped;
      }).length;
      return { total: controls.length, missing };
    });
    check('对话框表单控件都有关联标签或 aria-label', formLabels.total > 0 && formLabels.missing === 0, `控件 ${formLabels.total} 个 / 缺失 ${formLabels.missing}`);

    const namelessDialogButtons = await dialog.evaluate((root) => [...root.querySelectorAll('button')].filter((el) => {
      const name = (el.getAttribute('aria-label') ?? el.getAttribute('title') ?? el.textContent ?? '').trim();
      return name.length === 0;
    }).length);
    check('对话框内按钮都有可访问名', namelessDialogButtons === 0, `无名按钮 ${namelessDialogButtons} 个`);

    const dialogId = await dialog.getAttribute('id');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
    check('Escape 可关闭对话框', (await page.getByRole('dialog').count()) === 0);
    const focusRestored = await page.evaluate((previousDialogId) => {
      const active = document.activeElement;
      if (!active) return false;
      if (previousDialogId && active.closest?.(`#${CSS.escape(previousDialogId)}`)) return false;
      const label = (active.getAttribute('aria-label') ?? active.textContent ?? '').trim();
      return label.includes('上传文档') || Boolean(active.closest('[aria-label="主导航"]'));
    }, dialogId);
    check('关闭后焦点归还到触发按钮或导航区', focusRestored);

    // —— 资料空间页基础可访问性 ——
    await page.getByRole('button', { name: '资料空间', exact: true }).click();
    await page.waitForTimeout(400);
    const libraryPage = await page.evaluate(() => {
      const visible = (el) => el.offsetParent !== null;
      const buttons = [...document.querySelectorAll('button,[role="button"]')].filter(visible);
      const nameless = buttons.filter((el) => !(el.getAttribute('aria-label') ?? el.getAttribute('title') ?? el.textContent ?? '').trim()).length;
      const missingAlt = [...document.images].filter((img) => !img.hasAttribute('alt')).length;
      return { nameless, missingAlt };
    });
    check('资料空间页可见按钮都有可访问名', libraryPage.nameless === 0, `无名按钮 ${libraryPage.nameless} 个`);
    check('资料空间页可见图片都有 alt 属性', libraryPage.missingAlt === 0, `缺 alt ${libraryPage.missingAlt} 个`);
    await page.getByRole('button', { name: '知识库', exact: true }).click();
    await page.waitForSelector('h1:has-text("知识库")', { timeout: 15000 });

    // —— 扩面：新增知识文档对话框与命令面板 ——
    await page.getByRole('button', { name: '新增文档', exact: true }).click();
    const createDialog = page.getByRole('dialog');
    await createDialog.getByRole('heading', { name: '新增知识文档', exact: true }).waitFor({ timeout: 10000 });
    const createForm = await createDialog.evaluate((root) => {
      const controls = [...root.querySelectorAll('input, select, textarea')];
      const missing = controls.filter((el) => {
        const id = el.getAttribute('id');
        return !(el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') || (id && root.querySelector(`label[for="${CSS.escape(id)}"]`)) || el.closest('label'));
      }).length;
      return { total: controls.length, missing };
    });
    check('新增知识文档对话框表单控件都有关联标签（3+ 个）', createForm.total >= 4 && createForm.missing === 0, `控件 ${createForm.total} / 缺失 ${createForm.missing}`);
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
    check('Escape 可关闭新增知识文档对话框', (await page.getByRole('dialog').count()) === 0);

    await page.keyboard.press('Control+k');
    const palette = page.getByRole('dialog');
    await palette.getByText('搜索页面或操作…').waitFor({ timeout: 10000 }).catch(async () => {
      await page.waitForSelector('[role="dialog"] input', { timeout: 10000 });
    });
    check('命令面板可通过快捷键打开且输入框有可访问名', await palette.evaluate((root) => {
      const input = root.querySelector('input');
      return Boolean(input && (input.getAttribute('aria-label') || root.getAttribute('aria-label') === '命令面板'));
    }));
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
    check('Escape 可关闭命令面板', (await page.getByRole('dialog').count()) === 0);

    // —— 扩面：对话页页头导出按钮清理、审批中心与审计页的新增操作区 ——
    await page.getByRole('button', { name: '工作任务', exact: true }).click();
    await page.waitForSelector('h1:has-text("工作任务")', { timeout: 15000 });
    const chatHeaderExportButtons = await page.evaluate(() => [...document.querySelectorAll('.page-head button')]
      .filter((el) => el.offsetParent !== null
        && ['导出 Markdown', '导出 JSON'].some((label) => (el.textContent ?? '').includes(label))).length);
    check('对话页页头不再出现重复导出按钮（导出仅在产物与引用抽屉）',
      chatHeaderExportButtons === 0,
      `页头导出按钮 ${chatHeaderExportButtons} 个`);

    await page.getByRole('button', { name: '审批中心', exact: true }).click();
    await page.waitForSelector('h1:has-text("审批中心")', { timeout: 15000 });
    await page.waitForTimeout(300);
    const approvalsA11y = await page.evaluate(() => {
      const visible = (el) => el.offsetParent !== null;
      const buttons = [...document.querySelectorAll('button,[role="button"]')].filter(visible);
      const nameless = buttons.filter((el) => !(el.getAttribute('aria-label') ?? el.getAttribute('title') ?? el.textContent ?? '').trim()).length;
      const exportButton = buttons.find((el) => (el.textContent ?? '').includes('导出 CSV'));
      return {
        nameless,
        exportOk: Boolean(exportButton
          && (exportButton.getAttribute('aria-label') ?? exportButton.getAttribute('title') ?? exportButton.textContent ?? '').trim().length > 0
          && exportButton.getAttribute('type') === 'button'),
      };
    });
    check('审批中心可见按钮都有可访问名', approvalsA11y.nameless === 0, `无名按钮 ${approvalsA11y.nameless} 个`);
    check('审批中心「导出 CSV」按钮具备可访问名且为 type=button', approvalsA11y.exportOk);

    await page.getByRole('button', { name: '审计与 Trace', exact: true }).click();
    await page.waitForSelector('h1:has-text("审计与 Trace")', { timeout: 15000 });
    await page.waitForTimeout(300);
    const auditEventsA11y = await page.evaluate(() => {
      const visible = (el) => el.offsetParent !== null;
      const buttons = [...document.querySelectorAll('button,[role="button"]')].filter(visible);
      const nameOf = (el) => (el.getAttribute('aria-label') ?? el.getAttribute('title') ?? el.textContent ?? '').trim();
      const labelOf = (el) => (el.textContent ?? '').replace(/\s+/g, ' ').trim();
      return {
        nameless: buttons.filter((el) => nameOf(el).length === 0).length,
        auditExport: buttons.filter((el) => labelOf(el) === '导出 CSV' && el.getAttribute('type') === 'button').length,
      };
    });
    check('审计与 Trace 页可见按钮都有可访问名', auditEventsA11y.nameless === 0, `无名按钮 ${auditEventsA11y.nameless} 个`);
    const auditTablist = page.getByRole('tablist', { name: '审计与 Trace 内容', exact: true });
    await auditTablist.waitFor({ timeout: 10000 });
    await page.getByRole('tab', { name: 'Trace 列表', exact: true }).click();
    await page.getByRole('button', { name: '导出 Trace CSV', exact: true }).waitFor({ timeout: 10000 });
    const auditTraceA11y = await page.evaluate(() => {
      const visible = (el) => el.offsetParent !== null;
      const buttons = [...document.querySelectorAll('button,[role="button"]')].filter(visible);
      const nameOf = (el) => (el.getAttribute('aria-label') ?? el.getAttribute('title') ?? el.textContent ?? '').trim();
      const labelOf = (el) => (el.textContent ?? '').replace(/\s+/g, ' ').trim();
      return {
        nameless: buttons.filter((el) => nameOf(el).length === 0).length,
        traceExport: buttons.filter((el) => labelOf(el) === '导出 Trace CSV' && el.getAttribute('type') === 'button').length,
      };
    });
    check('审计页两个导出按钮名称唯一且可访问（导出 CSV / 导出 Trace CSV）',
      auditEventsA11y.auditExport === 1 && auditTraceA11y.traceExport === 1 && auditTraceA11y.nameless === 0,
      `audit=${auditEventsA11y.auditExport} trace=${auditTraceA11y.traceExport} traceNameless=${auditTraceA11y.nameless}`);
  } finally {
    await browser.close();
  }
  console.log('\n════════════════════════════════════════════════════');
  if (failures === 0) {
    console.log(' ✅ 可访问性验收通过');
    process.exit(0);
  }
  console.log(` ❌ 可访问性验收失败：${failures} 项`);
  process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
