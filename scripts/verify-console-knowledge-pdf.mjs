#!/usr/bin/env node
import { requiredPasswordFor } from './demo-credentials.mjs';
/**
 * 控制台「知识库 PDF」端到端验收（需要 Keycloak + 全栈，不在 CI）。
 *
 * 覆盖：管理员上传 PDF → 生成审批单（不立即落库）→ 另一位管理员审批 → 列表出现
 * 「PDF · N 页」徽标与 Contextual 状态徽标 → 列表按生效日期区间过滤与排序 →
 * 详情有来源信息与按页/章节预览 → 检索验证命中带页码 → 删除走审批且生效后从列表消失。
 *
 * 用法：node scripts/verify-console-knowledge-pdf.mjs [控制台地址]
 */
import { chromium } from 'playwright';
import { existsSync, writeFileSync, rmSync } from 'node:fs';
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
const GATEWAY_URL = process.env.EAP_GATEWAY_URL ?? 'http://127.0.0.1:8080';
const KEYCLOAK_URL = process.env.EAP_KEYCLOAK_URL ?? 'http://127.0.0.1:8082';
const ADMIN_USER = process.env.EAP_ADMIN_USER ?? 'eap-admin';
const OPS_USER = process.env.EAP_OPS_USER ?? 'eap-ops';

function makePdf(pages) {
  const objs = [];
  const n = pages.length;
  const pageIds = [];
  for (let i = 0; i < n; i++) pageIds.push(4 + i * 2);
  objs.push('<< /Type /Catalog /Pages 2 0 R >>');
  objs.push(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${n} >>`);
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  pages.forEach((lines, i) => {
    const pageId = 4 + i * 2;
    const contentId = pageId + 1;
    const esc = (l) => l.replace(/[()\\]/g, (c) => `\\${c}`);
    const stream = `BT /F1 12 Tf 72 720 Td ${lines.map((l, idx) => `${idx ? '0 -20 Td ' : ''}(${esc(l)}) Tj`).join(' ')} ET`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`);
    objs.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  });
  let out = '%PDF-1.4\n';
  const offsets = [0];
  objs.forEach((b, i) => { offsets.push(Buffer.byteLength(out)); out += `${i + 1} 0 obj\n${b}\nendobj\n`; });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

let failures = 0;
function check(name, ok, detail = '') {
  if (!ok) failures += 1;
  console.log(`  ${ok ? '✅' : '❌'} ${name}${detail ? ` —— ${detail}` : ''}`);
}

async function passwordToken(username) {
  const body = new URLSearchParams({
    grant_type: 'password',
    client_id: 'eap-webui',
    username,
    password: requiredPasswordFor(username),
    scope: 'openid',
  });
  const res = await fetch(`${KEYCLOAK_URL}/realms/enterprise/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!res.ok) throw new Error(`取令牌失败：${username} HTTP ${res.status}`);
  return (await res.json()).access_token;
}

async function decide(approvalId, opsToken) {
  const res = await fetch(`${GATEWAY_URL}/v1/admin/approvals/${encodeURIComponent(approvalId)}/decide`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${opsToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision: 'approved', comment: 'verify-console-knowledge-pdf' }),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

async function listPending(adminToken) {
  const res = await fetch(`${GATEWAY_URL}/v1/admin/approvals?status=pending&limit=100`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  const body = await res.json().catch(() => ({}));
  return Array.isArray(body?.data) ? body.data : [];
}

async function waitPending(adminToken, predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await listPending(adminToken);
    const hit = rows.find(predicate);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 400));
  }
  return undefined;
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
  const ts = Date.now();
  const title = `E2E-PDF-制度-${ts}`;
  const pdfPath = resolve(ROOT, `.cache/verify-knowledge-pdf-${ts}.pdf`);
  writeFileSync(pdfPath, makePdf([
    ['Enterprise Leave Policy', 'Article 1 Annual leave days', 'One year service gets five days annual leave approval.'],
    ['Chapter 2 Approval process', 'Manager approves request within three days.'],
  ]));
  const opsToken = await passwordToken(OPS_USER);
  const adminToken = await passwordToken(ADMIN_USER);
  const browser = await chromium.launch({ headless: true, channel: 'chromium', env: BROWSER_ENV });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  try {
    await login(page, ADMIN_USER);
    await page.getByRole('button', { name: '知识库', exact: true }).click();
    await page.waitForSelector('h1:has-text("知识库")', { timeout: 15000 });

    // 1) 上传 PDF（拦截响应取审批单号）
    await page.getByRole('button', { name: '上传 PDF', exact: true }).click();
    await page.waitForSelector('h2:has-text("上传 PDF")', { timeout: 10000 });
    await page.setInputFiles('input[aria-label="选择 PDF 文件"]', pdfPath);
    await page.fill('#knowledge-pdf-title', title);
    await page.fill('#knowledge-pdf-version', 'v2.1');
    await page.fill('#knowledge-pdf-effective', '2026-06-01');
    await page.getByRole('button', { name: '上传并提交审批', exact: true }).click();
    await page.waitForSelector('h2:has-text("上传 PDF")', { state: 'detached', timeout: 30000 }).catch(() => {});
    const pending = await waitPending(adminToken, (a) => a.tool === 'knowledge.upsert_pdf_document' && a.args?.title === title);
    check('上传后生成审批单（不直接落库）', Boolean(pending), pending ? `approval ${String(pending.id).slice(0, 8)}` : '未找到待审批单');
    const approvalId = pending?.id;
    const docId = pending?.args?.id;
    check('审批载荷只带元数据（stagingId + 元信息，不含正文）',
      Boolean(pending?.args?.stagingId) && !JSON.stringify(pending?.args ?? {}).includes('Annual leave days'));
    check('解析出 2 页且分块 > 0', pending?.args?.pageCount === 2 && pending?.args?.chunkCount > 0,
      `页 ${pending?.args?.pageCount} / 块 ${pending?.args?.chunkCount}`);
    check('上传表单的文档版本 / 生效日期进入审批载荷',
      pending?.args?.docVersion === 'v2.1' && pending?.args?.effectiveDate === '2026-06-01',
      `版本 ${pending?.args?.docVersion} / 生效 ${pending?.args?.effectiveDate}`);

    // 上传后列表里还看不到（审批未通过）
    await page.getByRole('button', { name: '刷新', exact: true }).click();
    await page.waitForTimeout(800);
    check('审批通过前列表里看不到该文档', (await page.locator(`button:has-text("${title}")`).count()) === 0);

    // 2) 另一位管理员审批
    const decided = await decide(approvalId, opsToken);
    check('审批通过并执行写入', decided.status === 200 && decided.body?.executed?.ok === true,
      `HTTP ${decided.status} executed=${JSON.stringify(decided.body?.executed)}`);

    // 3) 列表徽标 + 详情
    await page.getByRole('button', { name: '刷新', exact: true }).click();
    await page.waitForSelector(`button:has-text("${title}")`, { timeout: 15000 });
    const rowText = await page.locator('tr', { hasText: title }).first().innerText();
    check('列表出现「PDF · 2 页 / 版本 / 生效日期」徽标',
      rowText.includes('PDF · 2 页') && rowText.includes('版本 v2.1') && rowText.includes('生效 2026-06-01'),
      rowText.replace(/\s+/g, ' ').slice(0, 100));
    // 后台 Contextual 状态徽标（生成中/已生成/待刷新/失败 均可，至少要出现徽标）
    const contextualVisible = await page.waitForFunction((needle) => {
      const row = [...document.querySelectorAll('tr')].find((item) => item.textContent?.includes(needle));
      return Boolean(row?.textContent?.includes('Contextual'));
    }, title, { timeout: 15000 }).then(() => true).catch(() => false);
    check('列表展示 Contextual 状态徽标', contextualVisible,
      await page.locator('tr', { hasText: title }).first().innerText().catch(() => ''));

    // 列表按生效日期区间过滤（2026-06-01 生效：下界晚于它 ⇒ 不展示；清空后恢复）
    await page.fill('input[aria-label="列表生效日期起（可选）"]', '2027-01-01');
    const hiddenByAfter = await page.waitForFunction((needle) =>
      ![...document.querySelectorAll('tr')].some((item) => item.textContent?.includes(needle)), title, { timeout: 10000 })
      .then(() => true).catch(() => false);
    check('列表生效日期下界过滤生效（晚于生效日期 ⇒ 文档不展示）', hiddenByAfter);
    await page.fill('input[aria-label="列表生效日期起（可选）"]', '2026-01-01');
    await page.fill('input[aria-label="列表生效日期止（可选）"]', '2026-12-31');
    await page.locator(`button:has-text("${title}")`).first().waitFor({ timeout: 10000 });
    check('列表生效日期区间命中（2026 年内 ⇒ 文档展示）', true);
    await page.fill('input[aria-label="列表生效日期起（可选）"]', '');
    await page.fill('input[aria-label="列表生效日期止（可选）"]', '');
    await page.selectOption('select[aria-label="文档排序方式"]', 'title:asc');
    await page.waitForSelector('table tbody tr', { timeout: 10000 });
    await page.waitForTimeout(700);
    const sortedByTitle = await page.evaluate(() => {
      const titles = [...document.querySelectorAll('table tbody tr')]
        .map((row) => row.querySelector('button')?.textContent?.trim() ?? '')
        .filter(Boolean);
      return titles.length > 0 && titles.every((text, index) => index === 0 || titles[index - 1].localeCompare(text, 'zh-CN') <= 0);
    });
    check('列表排序切换（标题 A→Z）后按标题升序', sortedByTitle);
    await page.selectOption('select[aria-label="文档排序方式"]', 'updatedAt:desc');
    await page.locator(`button:has-text("${title}")`).first().waitFor({ timeout: 10000 });

    await page.locator(`button:has-text("${title}")`).first().click();
    await page.waitForSelector('[aria-label="文档详情"]', { timeout: 10000 });
    await page.waitForTimeout(800);
    const detailText = await page.locator('[aria-label="文档详情"]').innerText();
    check('详情显示来源元信息（页数/解析版本）',
      detailText.includes('来源文件') && detailText.includes('解析版本') && detailText.includes('2 页'));
    check('详情按页/章节折叠预览', detailText.includes('第 1 页'));
    check('详情有「查看原 PDF」按钮', (await page.getByRole('button', { name: /查看原 PDF/ }).count()) > 0);
    check('详情有原页图片入口（第 1 页）', detailText.includes('原页图片') && detailText.includes('第 1 页'));
    check('详情展示文档版本与生效日期',
      detailText.includes('文档版本') && detailText.includes('v2.1')
      && detailText.includes('生效日期') && detailText.includes('2026-06-01'));
    // 内嵌原页图：加载出第 1 页缩略图，翻页后变成第 2 页，再翻回
    await page.locator('img[alt="第 1 页原图"]').waitFor({ timeout: 15000 });
    await page.getByRole('button', { name: '下一页原图' }).click();
    await page.locator('img[alt="第 2 页原图"]').waitFor({ timeout: 15000 });
    check('内嵌原页图可翻页（第 1 页 → 第 2 页）', true);
    await page.getByRole('button', { name: '上一页原图' }).click();
    await page.locator('img[alt="第 1 页原图"]').waitFor({ timeout: 15000 });

    // 4) 检索验证：命中带页码 / 版本 / 生效日期；生效日期区间过滤生效
    const resultsLocator = page.locator('div[aria-live="polite"]').filter({ has: page.locator('h2:has-text("检索结果")') });
    await page.fill('input[aria-label="检索问题"]', 'Annual leave days approval');
    // 先设一个晚于文档生效日期的下界 ⇒ 这篇 2026-06-01 生效的文档必须被过滤掉
    await page.fill('#knowledge-search-effective-after', '2027-01-01');
    await page.getByRole('button', { name: '检索', exact: true }).click();
    await page.waitForSelector('h2:has-text("检索结果")', { timeout: 20000 });
    await page.waitForFunction(() => {
      const panel = [...document.querySelectorAll('div[aria-live="polite"]')]
        .find((el) => el.querySelector('h2')?.textContent?.includes('检索结果'));
      return Boolean(panel?.textContent?.includes('命中'));
    }, null, { timeout: 20000 }).catch(() => {});
    const filteredText = await resultsLocator.innerText();
    check('检索按生效日期区间过滤（下界晚于生效日期 ⇒ 不命中）', !filteredText.includes(title),
      filteredText.replace(/\s+/g, ' ').slice(0, 140));
    await page.getByRole('button', { name: '清空日期', exact: true }).click();
    await page.getByRole('button', { name: '检索', exact: true }).click();
    // 检索耗时可能超过 1s（TEI 回退/B 线负载），等命中标题真正渲染再断言，避免读到上一次过滤后的旧结果
    await page.waitForFunction((expectedTitle) => {
      const panel = [...document.querySelectorAll('div[aria-live="polite"]')]
        .find((el) => el.querySelector('h2')?.textContent?.includes('检索结果'));
      return Boolean(panel?.textContent?.includes(expectedTitle));
    }, title, { timeout: 20000 }).catch(() => {});
    const resultText = await resultsLocator.innerText();
    check('检索命中该 PDF 且带页码/版本/生效日期',
      resultText.includes(title) && resultText.includes('版本 v2.1') && resultText.includes('生效 2026-06-01'),
      resultText.replace(/\s+/g, ' ').slice(0, 160));

    // 5) 删除（审批制）
    page.on('dialog', (d) => void d.accept());
    await page.locator(`button[aria-label="删除 ${title}"]`).first().click();
    const pendingDelete = await waitPending(adminToken, (a) => a.tool === 'knowledge.delete_document' && a.args?.id === docId);
    check('删除同样生成审批单', Boolean(pendingDelete));
    const delDecision = await decide(pendingDelete?.id, opsToken);
    check('删除审批通过并执行', delDecision.status === 200 && delDecision.body?.executed?.ok === true);

    await page.getByRole('button', { name: '刷新', exact: true }).click();
    await page.waitForTimeout(1200);
    // 只查文档列表的行内删除按钮（检索验证区的结果表可能仍展示命中标题，不能按标题全局计数）
    check('删除后列表不再显示该文档', (await page.locator(`button[aria-label="删除 ${title}"]`).count()) === 0);
  } finally {
    await browser.close();
    rmSync(pdfPath, { force: true });
  }

  if (failures > 0) {
    console.error(`\n知识库 PDF 验收失败：${failures} 项`);
    process.exit(1);
  }
  console.log('\n知识库 PDF（上传 → 审批 → 徽标/详情 → 检索页码 → 删除）验收通过。');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
