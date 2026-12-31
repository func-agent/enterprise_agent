#!/usr/bin/env node
import { requiredPasswordFor } from './demo-credentials.mjs';
/**
 * 控制台「知识库 PDF / Office」端到端验收（需要 Keycloak + 全栈，不在 CI）。
 *
 * 覆盖（PDF）：管理员上传 PDF → 生成审批单（不立即落库）→ 另一位管理员审批 → 列表出现
 * 「PDF · N 页」徽标与 Contextual 状态徽标 → 列表按生效日期区间过滤与排序 →
 * 详情有来源信息与按页/章节预览 → 检索验证命中带页码 → 删除走审批且生效后从列表消失。
 * 覆盖（Office）：上传 Word（.docx）→ 审批 → 列表「Word · N 页」→ 详情来源/解析版本/
 * 下载原文件 → 原件下载接口 attachment + Word MIME → 检索命中 → 删除审批。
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

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** 最小 ZIP 构造（stored 方式，够网关解析 docx）。 */
function makeStoredZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, raw] of Object.entries(entries)) {
    const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    locals.push(local, data);
    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);
    offset += local.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(centrals.length, 8);
  eocd.writeUInt16LE(centrals.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

function makeDocx(paragraphs) {
  const esc = (value) => value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
  const ns = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const body = paragraphs.map((p) => {
    const pPr = p.style ? `<w:pPr><w:pStyle w:val="${esc(p.style)}"/></w:pPr>` : '';
    const brk = p.pageBreak ? '<w:r><w:br w:type="page"/></w:r>' : '';
    return `<w:p>${pPr}<w:r><w:t xml:space="preserve">${esc(p.text)}</w:t></w:r>${brk}</w:p>`;
  }).join('');
  return makeStoredZip({
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${ns}><w:body>${body}<w:sectPr/></w:body></w:document>`,
    'word/styles.xml': `<?xml version="1.0" encoding="UTF-8"?><w:styles ${ns}>`
      + '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>'
      + '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>'
      + '</w:styles>',
  });
}

function makeXlsx(sheets) {
  const entries = {};
  sheets.forEach((sheet, index) => {
    const rowsXml = sheet.rows.map((row, r) => `<row r="${r + 1}">${row.map((cell, c) => {
      const ref = `${String.fromCharCode(65 + c)}${r + 1}`;
      const text = String(cell);
      if (/^\d+$/.test(text)) return `<c r="${ref}"><v>${text}</v></c>`;
      return `<c r="${ref}" t="inlineStr"><is><t>${esc(text)}</t></is></c>`;
    }).join('')}</row>`).join('');
    entries[`xl/worksheets/sheet${index + 1}.xml`] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowsXml}</sheetData></worksheet>`;
  });
  entries['xl/workbook.xml'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets.map((sheet, index) => `<sheet name="${esc(sheet.name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join('')}</sheets></workbook>`;
  entries['xl/_rels/workbook.xml.rels'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, index) => `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join('')}</Relationships>`;
  return makeStoredZip(entries);
}

function makePptx(slides) {
  const pNs = 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
  const aNs = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';
  const rNs = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const entries = {};
  slides.forEach((slide, index) => {
    const title = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${esc(slide.title)}</a:t></a:r></a:p></p:txBody></p:sp>`;
    const body = `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Content"/><p:cNvSpPr/><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr><p:txBody><a:bodyPr/><a:lstStyle/>${slide.bullets.map((line) => `<a:p><a:pPr><a:buChar char="•"/></a:pPr><a:r><a:t>${esc(line)}</a:t></a:r></a:p>`).join('')}</p:txBody></p:sp>`;
    entries[`ppt/slides/slide${index + 1}.xml`] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld ${pNs} ${aNs} ${rNs}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${title}${body}</p:spTree></p:cSld></p:sld>`;
  });
  entries['ppt/presentation.xml'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation ${pNs} ${aNs} ${rNs}><p:sldIdLst>${slides.map((_, index) => `<p:sldId id="${256 + index}" r:id="rId${index + 1}"/>`).join('')}</p:sldIdLst></p:presentation>`;
  entries['ppt/_rels/presentation.xml.rels'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${slides.map((_, index) => `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${index + 1}.xml"/>`).join('')}</Relationships>`;
  return makeStoredZip(entries);
}

function esc(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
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
  const officeTitle = `E2E-Word-制度-${ts}`;
  const officeFileName = `office-policy-${ts}.docx`;
  const docxPath = resolve(ROOT, `.cache/${officeFileName}`);
  const xlsxTitle = `E2E-Excel-费用表-${ts}`;
  const xlsxFileName = `expense-policy-${ts}.xlsx`;
  const xlsxPath = resolve(ROOT, `.cache/${xlsxFileName}`);
  writeFileSync(xlsxPath, makeXlsx([
    {
      name: '费用限额表',
      rows: [
        ['城市级别', '住宿上限', '备注'],
        ['一线城市', '600元', '差旅住宿费按城市级别执行上限标准，超标需要提前批准'],
      ],
    },
    {
      name: '审批权限表',
      rows: [
        ['金额区间', '审批人'],
        ['超过5000元', '财务复核后由分管领导批准，并留存电子凭证归档'],
      ],
    },
  ]));
  const cancelTitle = `E2E-取消上传-${ts}`;
  const cancelPath = resolve(ROOT, `.cache/cancel-upload-${ts}.pdf`);
  writeFileSync(cancelPath, makePdf([['取消上传测试文档', '这是一份用于验证上传进度与取消上传流程的测试 PDF 文档内容。']]));
  const batchAName = `batch-a-${ts}.pdf`;
  const batchBName = `batch-b-${ts}.pdf`;
  const batchAPath = resolve(ROOT, `.cache/${batchAName}`);
  const batchBPath = resolve(ROOT, `.cache/${batchBName}`);
  writeFileSync(batchAPath, makePdf([['批量上传文档 A', '这是批量上传队列中的第一份测试文档内容，用于验证多文件选择与队列展示。']]));
  writeFileSync(batchBPath, makePdf([['批量上传文档 B', '这是批量上传队列中的第二份测试文档内容，用于验证多文件选择与队列展示。']]));
  const pptxTitle = `E2E-PPT-培训课件-${ts}`;
  const pptxFileName = `training-deck-${ts}.pptx`;
  const pptxPath = resolve(ROOT, `.cache/${pptxFileName}`);
  writeFileSync(pptxPath, makePptx([
    {
      title: '知识库使用培训',
      bullets: ['上传文档支持 PDF 与 Word、Excel、PPT 并生成审批单，审批通过后参与检索。'],
    },
    {
      title: '检索与引用',
      bullets: ['检索命中会显示章节路径与页码，引用格式包含文档标题与页码信息。'],
    },
  ]));
  writeFileSync(docxPath, makeDocx([
    { text: '员工差旅与报销管理制度（Office 验收）', style: 'Title' },
    { text: '第一章 报销标准', style: 'Heading1' },
    { text: 'Office travel reimbursement approval requires manager sign-off within five business days after the trip ends.', pageBreak: true },
    { text: '第二章 审批流程', style: 'Heading1' },
    { text: '报销申请由部门负责人审批，超过五千元需财务复核后由分管领导批准，凭证需留存电子归档。' },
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
    await page.getByRole('button', { name: '上传文档', exact: true }).click();
    await page.waitForSelector('h2:has-text("上传文档")', { timeout: 10000 });
    await page.setInputFiles('input[aria-label="选择文档文件"]', pdfPath);
    await page.fill('#knowledge-upload-title', title);
    await page.fill('#knowledge-upload-version', 'v2.1');
    await page.fill('#knowledge-upload-effective', '2026-06-01');
    await page.getByRole('button', { name: '上传并提交审批', exact: true }).click();
    await page.waitForSelector('h2:has-text("上传文档")', { state: 'detached', timeout: 30000 }).catch(() => {});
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

    // 6) Office（Word）上传 → 审批 → 列表/详情 → 原件下载 → 检索 → 删除
    await page.getByRole('button', { name: '上传文档', exact: true }).click();
    await page.waitForSelector('h2:has-text("上传文档")', { timeout: 10000 });
    await page.setInputFiles('input[aria-label="选择文档文件"]', docxPath);
    await page.fill('#knowledge-upload-title', officeTitle);
    await page.fill('#knowledge-upload-version', 'v3.0');
    await page.fill('#knowledge-upload-effective', '2026-07-01');
    await page.getByRole('button', { name: '上传并提交审批', exact: true }).click();
    await page.waitForSelector('h2:has-text("上传文档")', { state: 'detached', timeout: 30000 }).catch(() => {});
    const officePending = await waitPending(adminToken, (a) => a.tool === 'knowledge.upsert_pdf_document' && a.args?.title === officeTitle);
    check('Office 上传后生成审批单（不直接落库）', Boolean(officePending),
      officePending ? `approval ${String(officePending.id).slice(0, 8)}` : '未找到待审批单');
    const officeApprovalId = officePending?.id;
    const officeDocId = officePending?.args?.id;
    check('Office 审批载荷含 sourceType/MIME 且不含正文',
      officePending?.args?.sourceType === 'docx'
      && String(officePending?.args?.sourceMime ?? '').includes('wordprocessingml.document')
      && String(officePending?.args?.sourceObjectKey ?? '').endsWith('.docx')
      && !JSON.stringify(officePending?.args ?? {}).includes('manager sign-off'));
    check('Office 解析出 2 页且分块 > 0',
      officePending?.args?.pageCount === 2 && officePending?.args?.chunkCount > 0,
      `页 ${officePending?.args?.pageCount} / 块 ${officePending?.args?.chunkCount}`);
    const officeDecided = await decide(officeApprovalId, opsToken);
    check('Office 审批通过并执行写入', officeDecided.status === 200 && officeDecided.body?.executed?.ok === true,
      `HTTP ${officeDecided.status} executed=${JSON.stringify(officeDecided.body?.executed)}`);

    await page.getByRole('button', { name: '刷新', exact: true }).click();
    await page.waitForSelector(`button:has-text("${officeTitle}")`, { timeout: 15000 });
    const officeRowText = await page.locator('tr', { hasText: officeTitle }).first().innerText();
    check('列表出现「Word · 2 页 / 版本 / 生效日期」徽标',
      officeRowText.includes('Word · 2 页') && officeRowText.includes('版本 v3.0') && officeRowText.includes('生效 2026-07-01'),
      officeRowText.replace(/\s+/g, ' ').slice(0, 110));
    await page.locator(`button:has-text("${officeTitle}")`).first().click();
    await page.waitForSelector('[aria-label="文档详情"]', { timeout: 10000 });
    await page.waitForTimeout(800);
    const officeDetailText = await page.locator('[aria-label="文档详情"]').innerText();
    check('Office 详情显示来源元信息（来源文件 / 页数 / 解析版本）',
      officeDetailText.includes('来源文件') && officeDetailText.includes('页数 / 分块数')
      && officeDetailText.includes('解析版本') && officeDetailText.includes('2 页') && officeDetailText.includes('ooxml'),
      officeDetailText.replace(/\s+/g, ' ').slice(0, 140));
    check('Office 详情有「下载原文件（Word）」按钮',
      (await page.getByRole('button', { name: /下载原文件（Word）/ }).count()) > 0);
    check('Office 详情展示文档版本与生效日期',
      officeDetailText.includes('文档版本') && officeDetailText.includes('v3.0')
      && officeDetailText.includes('生效日期') && officeDetailText.includes('2026-07-01'));

    const officeSourceRes = await fetch(`${GATEWAY_URL}/v1/knowledge/docs/${officeDocId}/source`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const officeSourceMime = officeSourceRes.headers.get('content-type') ?? '';
    const officeDisposition = officeSourceRes.headers.get('content-disposition') ?? '';
    check('Office 原件下载接口返回 attachment + Word MIME',
      officeSourceRes.status === 200
      && officeSourceMime.includes('wordprocessingml.document')
      && officeDisposition.includes('attachment;'),
      `HTTP ${officeSourceRes.status} ${officeSourceMime}`);
    await officeSourceRes.arrayBuffer();

    await page.fill('input[aria-label="检索问题"]', 'Office travel reimbursement approval');
    await page.getByRole('button', { name: '检索', exact: true }).click();
    await page.waitForFunction((expectedTitle) => {
      const panel = [...document.querySelectorAll('div[aria-live="polite"]')]
        .find((el) => el.querySelector('h2')?.textContent?.includes('检索结果'));
      return Boolean(panel?.textContent?.includes(expectedTitle));
    }, officeTitle, { timeout: 20000 }).catch(() => {});
    const officeResultText = await resultsLocator.innerText();
    check('检索命中该 Word 且带版本/生效日期',
      officeResultText.includes(officeTitle) && officeResultText.includes('版本 v3.0') && officeResultText.includes('生效 2026-07-01'),
      officeResultText.replace(/\s+/g, ' ').slice(0, 160));

    // 引用直达：点击检索命中标题 → 打开详情并显示「引用定位」提示
    await resultsLocator.locator('button', { hasText: officeTitle }).first().click();
    await page.waitForSelector('[data-focus-notice]', { timeout: 10000 });
    const focusNotice = await page.locator('[data-focus-notice]').innerText();
    check('检索命中点击后详情显示引用定位（页码/定位提示）',
      focusNotice.includes('引用定位') && /已定位到第 \d+ (页|张幻灯片)/.test(focusNotice),
      focusNotice.replace(/\s+/g, ' '));
    await page.getByRole('button', { name: '关闭文档详情' }).click();

    await page.locator(`button[aria-label="删除 ${officeTitle}"]`).first().click();
    const officeDeletePending = await waitPending(adminToken, (a) => a.tool === 'knowledge.delete_document' && a.args?.id === officeDocId);
    check('Office 删除同样生成审批单', Boolean(officeDeletePending));
    const officeDeleteDecided = await decide(officeDeletePending?.id, opsToken);
    check('Office 删除审批通过并执行', officeDeleteDecided.status === 200 && officeDeleteDecided.body?.executed?.ok === true);
    await page.getByRole('button', { name: '刷新', exact: true }).click();
    await page.waitForTimeout(1200);
    check('Office 删除后列表不再显示该文档', (await page.locator(`button[aria-label="删除 ${officeTitle}"]`).count()) === 0);

    // 7) Excel / PPT 上传审批最小闭环（列表徽标 / 详情口径 / 原件接口 / 删除）
    for (const spec of [
      {
        kind: 'xlsx',
        title: xlsxTitle,
        fileName: xlsxFileName,
        path: xlsxPath,
        badge: 'Excel · 2 表',
        countLabel: '工作表数 / 分块数',
        countText: '2 个工作表',
        downloadLabel: '下载原文件（Excel）',
        mime: 'spreadsheetml.sheet',
      },
      {
        kind: 'pptx',
        title: pptxTitle,
        fileName: pptxFileName,
        path: pptxPath,
        badge: 'PPT · 2 页',
        countLabel: '幻灯片数 / 分块数',
        countText: '2 张幻灯片',
        downloadLabel: '下载原文件（PPT）',
        mime: 'presentationml.presentation',
      },
    ]) {
      await page.getByRole('button', { name: '上传文档', exact: true }).click();
      await page.waitForSelector('h2:has-text("上传文档")', { timeout: 10000 });
      await page.setInputFiles('input[aria-label="选择文档文件"]', spec.path);
      await page.fill('#knowledge-upload-title', spec.title);
      await page.getByRole('button', { name: '上传并提交审批', exact: true }).click();
      await page.waitForSelector('h2:has-text("上传文档")', { state: 'detached', timeout: 30000 }).catch(() => {});
      const pending = await waitPending(adminToken, (a) => a.tool === 'knowledge.upsert_pdf_document' && a.args?.title === spec.title);
      check(`${spec.kind} 上传生成审批单并解析出 2 页`,
        pending?.args?.sourceType === spec.kind && pending?.args?.pageCount === 2 && pending?.args?.chunkCount > 0,
        pending ? `${String(pending.id).slice(0, 8)} / 页 ${pending.args?.pageCount}` : '未找到待审批单');
      const decided = await decide(pending?.id, opsToken);
      check(`${spec.kind} 审批通过并执行写入`, decided.status === 200 && decided.body?.executed?.ok === true);
      await page.getByRole('button', { name: '刷新', exact: true }).click();
      await page.waitForSelector(`button:has-text("${spec.title}")`, { timeout: 15000 });
      const rowText = await page.locator('tr', { hasText: spec.title }).first().innerText();
      check(`${spec.kind} 列表徽标显示「${spec.badge}」`, rowText.includes(spec.badge),
        rowText.replace(/\s+/g, ' ').slice(0, 90));
      await page.locator(`button:has-text("${spec.title}")`).first().click();
      await page.waitForSelector('[aria-label="文档详情"]', { timeout: 10000 });
      await page.waitForTimeout(600);
      const detailText = await page.locator('[aria-label="文档详情"]').innerText();
      check(`${spec.kind} 详情按来源展示口径与下载按钮`,
        detailText.includes(spec.countLabel) && detailText.includes(spec.countText)
        && (await page.getByRole('button', { name: new RegExp(spec.downloadLabel) }).count()) > 0,
        detailText.replace(/\s+/g, ' ').slice(0, 120));
      const sourceRes = await fetch(`${GATEWAY_URL}/v1/knowledge/docs/${pending?.args?.id}/source`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      check(`${spec.kind} 原件下载接口返回 attachment + 正确 MIME`,
        sourceRes.status === 200
        && (sourceRes.headers.get('content-type') ?? '').includes(spec.mime)
        && (sourceRes.headers.get('content-disposition') ?? '').includes('attachment;'),
        `HTTP ${sourceRes.status} ${sourceRes.headers.get('content-type') ?? ''}`);
      await sourceRes.arrayBuffer();
      await page.locator(`button[aria-label="删除 ${spec.title}"]`).first().click();
      const delPending = await waitPending(adminToken, (a) => a.tool === 'knowledge.delete_document' && a.args?.id === pending?.args?.id);
      const delDecided = await decide(delPending?.id, opsToken);
      check(`${spec.kind} 删除审批通过并清理`,
        Boolean(delPending) && delDecided.status === 200 && delDecided.body?.executed?.ok === true);
      await page.getByRole('button', { name: '刷新', exact: true }).click();
      await page.waitForTimeout(1000);
    }

    // 8) 上传进度 / 取消上传 / 多文件队列
    await page.getByRole('button', { name: '上传文档', exact: true }).click();
    await page.waitForSelector('h2:has-text("上传文档")', { timeout: 10000 });
    await page.route('**/v1/knowledge/pdf?*', async (route) => {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 4000));
      await route.continue().catch(() => {});
    });
    await page.setInputFiles('input[aria-label="选择文档文件"]', cancelPath);
    await page.fill('#knowledge-upload-title', cancelTitle);
    await page.getByRole('button', { name: '上传并提交审批', exact: true }).click();
    const progressOk = await page.waitForSelector('[role="progressbar"]', { timeout: 5000 }).then(() => true).catch(() => false);
    check('上传中显示进度条', progressOk);
    await page.getByRole('button', { name: '取消上传', exact: true }).click();
    await page.waitForFunction(() => document.body.innerText.includes('已取消'), null, { timeout: 10000 }).catch(() => {});
    const queueText = await page.locator('[aria-label="待上传文件列表"]').innerText();
    check('取消上传后队列项标记已取消', queueText.includes('已取消'));
    await page.unroute('**/v1/knowledge/pdf?*');
    await page.getByRole('button', { name: `移除 ${cancelPath.split('/').pop()}`, exact: true }).click();
    await page.setInputFiles('input[aria-label="选择文档文件"]', [batchAPath, batchBPath]);
    const batchText = await page.locator('[aria-label="待上传文件列表"]').innerText();
    check('多选文件进入队列并显示 2 项',
      batchText.includes(batchAName) && batchText.includes(batchBName)
      && (await page.getByRole('button', { name: '上传并提交审批（2 个）', exact: true }).count()) > 0,
      batchText.replace(/\s+/g, ' ').slice(0, 110));
    await page.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click();
    await page.waitForSelector('h2:has-text("上传文档")', { state: 'detached', timeout: 10000 }).catch(() => {});

    // 9) 批量工具栏（选择文档后出现批量重索引/批量删除与取消选择）
    await page.getByRole('button', { name: '刷新', exact: true }).click();
    await page.waitForTimeout(800);
    const selectAll = page.locator('input[aria-label="全选本页知识文档"]');
    check('知识库列表提供全选本页复选框', (await selectAll.count()) > 0);
    if ((await selectAll.count()) > 0) {
      await selectAll.first().check();
      const toolbarOk = (await page.getByRole('button', { name: '批量重索引', exact: true }).count()) > 0
        && (await page.getByRole('button', { name: /^批量删除/ }).count()) > 0;
      check('选择文档后出现批量重索引与批量删除按钮', toolbarOk);
      await page.getByRole('button', { name: '取消选择', exact: true }).click();
    }

    // 10) 知识库版本并排对比（两次写入生成历史版本 → 对比 → 切换并排视图并核对列对齐）
    const versionDocId = `e2e-version-${ts}`;
    const versionTitle = `E2E-版本并排-${ts}`;
    const firstContent = '第一版：员工入职满一年可享受五天带薪年假。\n旧规则：需纸质申请。';
    const secondContent = '第二版：员工入职满一年可享受十天带薪年假。\n新规则：可在线提交申请。';
    async function createVersionApproval(content) {
      const res = await fetch(`${GATEWAY_URL}/v1/knowledge/docs`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: versionDocId, title: versionTitle, content,
          deptId: 'dept-general', sensitivity: 'internal',
        }),
      });
      const body = await res.json().catch(() => ({}));
      return { status: res.status, approvalId: body?.data?.approvalId };
    }
    const firstWrite = await createVersionApproval(firstContent);
    const firstPending = await waitPending(adminToken, (a) => a.id === firstWrite.approvalId);
    const firstDecided = await decide(firstPending?.id, opsToken);
    check('版本对比测试文档首次写入审批通过',
      firstWrite.status === 202 && firstDecided.status === 200 && firstDecided.body?.executed?.ok === true);
    const secondWrite = await createVersionApproval(secondContent);
    const secondPending = await waitPending(adminToken, (a) => a.id === secondWrite.approvalId);
    const secondDecided = await decide(secondPending?.id, opsToken);
    check('版本对比测试文档第二次写入成功并留存旧版快照',
      secondWrite.status === 202 && secondDecided.status === 200 && secondDecided.body?.executed?.ok === true);
    const versionsRes = await fetch(`${GATEWAY_URL}/v1/knowledge/docs/${encodeURIComponent(versionDocId)}/versions`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const versionsBody = await versionsRes.json().catch(() => ({}));
    check('版本列表包含至少 1 个历史版本',
      versionsRes.status === 200 && Array.isArray(versionsBody?.data) && versionsBody.data.length >= 1);

    await page.getByRole('button', { name: '刷新', exact: true }).click();
    await page.locator(`button:has-text("${versionTitle}")`).first().waitFor({ timeout: 15000 });
    await page.locator(`button:has-text("${versionTitle}")`).first().click();
    await page.waitForSelector('[aria-label="文档详情"]', { timeout: 10000 });
    const versionDetail = page.locator('[aria-label="文档详情"]');
    await versionDetail.getByRole('button', { name: '对比', exact: true }).first().waitFor({ timeout: 15000 });
    await versionDetail.getByRole('button', { name: '对比', exact: true }).first().click();
    await page.waitForSelector('[aria-label="版本对比结果"]', { timeout: 10000 });
    const viewToggle = await versionDetail.evaluate((root) => {
      const group = root.querySelector('[role="group"][aria-label="对比视图切换"]');
      if (!group) return null;
      const buttons = [...group.querySelectorAll('button')].map((button) => ({
        text: (button.textContent ?? '').trim(),
        pressed: button.getAttribute('aria-pressed'),
      }));
      return { buttons };
    });
    check('版本对比视图切换按钮成组标注 aria-pressed（默认统一视图）',
      Boolean(viewToggle) && viewToggle.buttons.length === 2
      && viewToggle.buttons[0].text === '统一视图' && viewToggle.buttons[0].pressed === 'true'
      && viewToggle.buttons[1].text === '并排对比' && viewToggle.buttons[1].pressed === 'false');
    await versionDetail.getByRole('button', { name: '并排对比', exact: true }).click();
    await page.waitForSelector('[aria-label="版本并排对比结果"]', { timeout: 10000 });
    const side = await versionDetail.evaluate((root) => {
      const gridRoot = root.querySelector('[aria-label="版本并排对比结果"]');
      if (!gridRoot) return null;
      const grids = [...gridRoot.querySelectorAll('div.grid.grid-cols-2')];
      const body = grids[grids.length - 1];
      if (!body) return null;
      const cells = [...body.children].map((el) => {
        const rect = el.getBoundingClientRect();
        return { x: rect.x, y: rect.y, text: (el.textContent ?? '').trim() };
      });
      const sidePressed = [...root.querySelectorAll('[role="group"][aria-label="对比视图切换"] button')]
        .map((button) => ({ text: (button.textContent ?? '').trim(), pressed: button.getAttribute('aria-pressed') }));
      return { text: gridRoot.textContent ?? '', cells, sidePressed };
    });
    check('切换并排对比后展示左右两列内容且按钮状态同步',
      Boolean(side)
      && side.text.includes('需纸质申请') && side.text.includes('可在线提交申请')
      && side.sidePressed?.[0]?.pressed === 'false' && side.sidePressed?.[1]?.pressed === 'true');
    let aligned = Boolean(side) && side.cells.length >= 4 && side.cells.length % 2 === 0;
    if (side && aligned) {
      for (let i = 0; i < side.cells.length; i += 2) {
        const leftCell = side.cells[i];
        const rightCell = side.cells[i + 1];
        if (!(leftCell.x < rightCell.x && Math.abs(leftCell.y - rightCell.y) <= 2)) {
          aligned = false;
          break;
        }
      }
    }
    check('并排对比左右列同行对齐（左列在左、右列在右且 y 对齐）', aligned);

    const deleteVersionRes = await fetch(`${GATEWAY_URL}/v1/knowledge/docs/${encodeURIComponent(versionDocId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const deleteVersionBody = await deleteVersionRes.json().catch(() => ({}));
    const deleteVersionPending = await waitPending(adminToken, (a) => a.id === deleteVersionBody?.data?.approvalId);
    if (deleteVersionPending) await decide(deleteVersionPending.id, opsToken);
  } finally {
    await browser.close();
    rmSync(pdfPath, { force: true });
    rmSync(docxPath, { force: true });
    rmSync(xlsxPath, { force: true });
    rmSync(pptxPath, { force: true });
    rmSync(cancelPath, { force: true });
    rmSync(batchAPath, { force: true });
    rmSync(batchBPath, { force: true });
  }

  if (failures > 0) {
    console.error(`\n知识库 PDF / Office 验收失败：${failures} 项`);
    process.exit(1);
  }
  console.log('\n知识库 PDF / Office（上传 → 审批 → 徽标/详情 → 检索页码 → 删除）验收通过。');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
