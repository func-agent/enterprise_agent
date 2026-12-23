#!/usr/bin/env node
/**
 * 原页图片渲染性能基准（非 CI）：
 *   合成 N 页 PDF → `renderPdfPageImages`（unpdf + @napi-rs/canvas）→ 量每页耗时与 PNG 体积。
 *
 * 用法：
 *   node scripts/bench-knowledge-page-images.mjs [--pages 30] [--scale 1] [--repeat 1]
 *      [--max-pages 30] [--json]
 *
 * 说明：
 *   - 先跑 `npm run build:backend`（脚本读的是 `packages/gateway/dist`）。
 *   - 这里**不设硬性阈值**：渲染耗时随机器与 CPU 负载浮动，硬阈值只会变成假红/假绿；
 *     脚本只负责把「页数 / 单页耗时 / 总耗时 / PNG 平均体积」打出来，用于前后对比。
 *   - 但「必须渲染成功、PNG 头必须合法」是硬断言 —— 渲染坏了直接非 0 退出。
 */
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function arg(name, fallback) {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}
const PAGES = Math.max(1, Number(arg('pages', '30')));
const SCALE = Math.max(0.5, Number(arg('scale', '1')));
const REPEAT = Math.max(1, Number(arg('repeat', '1')));
const MAX_PAGES = Math.max(1, Number(arg('max-pages', '30')));
const AS_JSON = process.argv.includes('--json');

/** 合成 N 页文本 PDF（Helvetica，ASCII），与 tests/helpers/make-pdf.ts 同构。 */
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
  let out = '%PDF-1.4\n';
  const offsets = [0];
  objs.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefPos = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

function synthPages(count) {
  const pages = [];
  for (let p = 1; p <= count; p++) {
    const lines = [`Benchmark Page ${p}`, `Section ${Math.ceil(p / 5)} approval workflow and leave policy`];
    for (let i = 0; i < 28; i++) {
      lines.push(`Line ${i + 1}: staff with 1 year service get 5 days leave (page ${p}).`);
    }
    pages.push(lines);
  }
  return pages;
}

async function main() {
  const mod = await import(pathToFileURL(resolve(ROOT, 'packages/gateway/dist/knowledge/page-images.js')).href);
  const { renderPdfPageImages } = mod;
  if (typeof renderPdfPageImages !== 'function') {
    throw new Error('dist 里找不到 renderPdfPageImages —— 先跑 `npm run build:backend`');
  }
  const buf = makePdf(synthPages(PAGES));
  const runs = [];
  for (let r = 0; r < REPEAT; r++) {
    const startedAt = performance.now();
    const rendered = await renderPdfPageImages(buf, { maxPages: MAX_PAGES, scale: SCALE });
    const elapsedMs = performance.now() - startedAt;
    const expected = Math.min(PAGES, MAX_PAGES);
    if (rendered.length !== expected) {
      throw new Error(`渲染页数不符：期望 ${expected}，实际 ${rendered.length}`);
    }
    for (const page of rendered) {
      const head = Buffer.from(page.png).subarray(0, 4).toString('hex');
      if (head !== '89504e47') throw new Error(`第 ${page.pageNo} 页不是合法 PNG（头 ${head}）`);
    }
    const bytes = rendered.reduce((sum, page) => sum + page.png.length, 0);
    runs.push({
      pages: rendered.length,
      totalMs: Math.round(elapsedMs),
      msPerPage: Number((elapsedMs / rendered.length).toFixed(1)),
      pngKB: Math.round(bytes / 1024),
      avgPngKB: Number((bytes / 1024 / rendered.length).toFixed(1)),
    });
  }
  const summary = {
    sourcePages: PAGES,
    maxPages: MAX_PAGES,
    scale: SCALE,
    pdfKB: Math.round(buf.length / 1024),
    runs,
  };
  if (AS_JSON) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  console.log(`PDF ${PAGES} 页（${summary.pdfKB} KB），渲染前 ${MAX_PAGES} 页，scale=${SCALE}`);
  for (const [index, run] of runs.entries()) {
    console.log(
      `  #${index + 1}: ${run.pages} 页 / ${run.totalMs} ms（${run.msPerPage} ms/页）/ PNG ${run.pngKB} KB（均 ${run.avgPngKB} KB）`,
    );
  }
}

main().catch((err) => {
  console.error('页图渲染基准失败：', err?.message ?? err);
  process.exit(1);
});
