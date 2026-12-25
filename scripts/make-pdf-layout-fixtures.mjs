#!/usr/bin/env node
/**
 * 生成 PDF 版面/书签夹具（产物入库，CI 不跑生成器）：
 *   - `tests/fixtures/knowledge/two-column.pdf`：Chromium 渲染的真实双栏版面（左栏读完再读右栏）；
 *   - `tests/fixtures/knowledge/outlined.pdf`：带 /Outlines 书签大纲（3 页 3 条）的 PDF。
 *
 * 用途：`tests/knowledge-pdf.test.ts` 用真实入库文件回归「书签大纲 → sectionPath」与
 * 「双栏检测重排 + 不误报 multi_column_suspect」。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = resolve(ROOT, 'tests/fixtures/knowledge');
const LIB_DIR = resolve(ROOT, '.cache/chromium-libs');
if (existsSync(LIB_DIR) && !process.env.LD_LIBRARY_PATH?.includes(LIB_DIR)) {
  process.env.LD_LIBRARY_PATH = `${LIB_DIR}:${process.env.LD_LIBRARY_PATH ?? ''}`;
}
const FONT_CONFIG = resolve(ROOT, '.cache/fonts/fonts.conf');
if (existsSync(FONT_CONFIG)) process.env.FONTCONFIG_FILE = FONT_CONFIG;
const BROWSER_ENV = { ...process.env };
delete BROWSER_ENV.DISPLAY;

const twoColumnHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  @page { size: A4; margin: 20mm 16mm; }
  body { font-family: "Droid Sans Fallback", sans-serif; font-size: 11pt; line-height: 1.6; color: #111; }
  .cols { column-count: 2; column-gap: 30mm; column-rule: 1px solid #999; }
  p { margin: 0 0 8pt; break-inside: avoid; }
</style>
</head>
<body>
  <div class="cols">
    <p>LEFT-ALPHA one: quarterly review agenda and project milestones.</p>
    <p>LEFT-BETA two: risk register updates from the operations team.</p>
    <p>LEFT-GAMMA three: supplier onboarding checklist and approvals.</p>
    <p>LEFT-DELTA four: compliance training schedule for next quarter.</p>
    <p>RIGHT-OMEGA one: budget allocation summary by department.</p>
    <p>RIGHT-SIGMA two: travel expense reimbursement policy reminder.</p>
    <p>RIGHT-TAU three: annual audit preparation timeline and owners.</p>
    <p>RIGHT-PHI four: closing notes and next meeting follow-ups.</p>
  </div>
</body>
</html>`;

function makeOutlinedPdf(pages, outline) {
  const n = pages.length;
  const pageIds = [];
  let nextId = 4;
  for (let i = 0; i < n; i += 1) {
    pageIds.push(nextId);
    nextId += 2;
  }
  const outlineIds = outline.map(() => nextId++);
  const rootOutlineId = outline.length ? nextId++ : 0;
  const objs = [];
  objs.push(`<< /Type /Catalog /Pages 2 0 R${outline.length ? ` /Outlines ${rootOutlineId} 0 R` : ''} >>`);
  objs.push(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${n} >>`);
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  pages.forEach((lines, i) => {
    const pageId = pageIds[i];
    const contentId = pageId + 1;
    const esc = (line) => line.replace(/[()\\]/g, (ch) => `\\${ch}`);
    const stream = lines.length
      ? `BT /F1 12 Tf 72 720 Td ${lines
        .map((line, idx) => `${idx ? '0 -20 Td ' : ''}(${esc(line)}) Tj`)
        .join(' ')} ET`
      : '';
    objs.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    objs.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  });
  outline.forEach((item, i) => {
    const esc = (value) => value.replace(/[()\\]/g, (ch) => `\\${ch}`);
    const pageId = pageIds[Math.min(n - 1, Math.max(0, item.page - 1))];
    const prev = i > 0 ? ` /Prev ${outlineIds[i - 1]} 0 R` : '';
    const next = i < outline.length - 1 ? ` /Next ${outlineIds[i + 1]} 0 R` : '';
    objs.push(
      `<< /Title (${esc(item.title)}) /Parent ${rootOutlineId} 0 R /Dest [${pageId} 0 R /Fit]${prev}${next} >>`,
    );
  });
  if (outline.length) {
    objs.push(
      `<< /Type /Outlines /First ${outlineIds[0]} 0 R /Last ${outlineIds[outlineIds.length - 1]} 0 R /Count ${outline.length} >>`,
    );
  }
  let out = '%PDF-1.4\n';
  const offsets = [0];
  objs.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefPos = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i += 1) out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

mkdirSync(OUT_DIR, { recursive: true });

const browser = await chromium.launch({ headless: true, channel: 'chromium', env: BROWSER_ENV });
try {
  const page = await browser.newPage();
  try {
    await page.setContent(twoColumnHtml, { waitUntil: 'load' });
    const pdf = await page.pdf({ format: 'A4', printBackground: false });
    const out = resolve(OUT_DIR, 'two-column.pdf');
    writeFileSync(out, pdf);
    console.log(`已生成 ${out}（${Math.max(1, Math.round(pdf.length / 1024))} KB）`);
  } finally {
    await page.close();
  }
} finally {
  await browser.close();
}

const outlined = makeOutlinedPdf(
  [
    ['Chapter 1 Introduction', 'Opening paragraph for chapter one.'],
    ['Chapter 2 Budget', 'Opening paragraph for chapter two with numbers 2026.'],
    ['Chapter 3 Appendix', 'Closing paragraph for chapter three.'],
  ],
  [
    { title: 'Chapter One Overview', page: 1 },
    { title: 'Chapter 2 Budget', page: 2 },
    { title: 'Appendix Notes', page: 3 },
  ],
);
const outlinedOut = resolve(OUT_DIR, 'outlined.pdf');
writeFileSync(outlinedOut, outlined);
console.log(`已生成 ${outlinedOut}（${outlined.length} B）`);
