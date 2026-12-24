#!/usr/bin/env node
/**
 * 生成「中文制度 PDF」合成夹具：`tests/fixtures/knowledge/chinese-policy.pdf`。
 *
 * 用途：给 `tests/knowledge-pdf-cn.test.ts` 这类离线用例提供一个**可复现的中文样本** ——
 * 含目录（点线引导 + 页码）、页眉水印、页脚页码、章节标题、正文段落与表格。
 * 生成器依赖本机 Chromium（Playwright）与中文字体，**不在 CI 跑**；产物 PDF 入库。
 *
 * 用法：node scripts/make-chinese-pdf-fixture.mjs
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = resolve(ROOT, 'tests/fixtures/knowledge/chinese-policy.pdf');
const LIB_DIR = resolve(ROOT, '.cache/chromium-libs');
if (existsSync(LIB_DIR) && !process.env.LD_LIBRARY_PATH?.includes(LIB_DIR)) {
  process.env.LD_LIBRARY_PATH = `${LIB_DIR}:${process.env.LD_LIBRARY_PATH ?? ''}`;
}
const FONT_CONFIG = resolve(ROOT, '.cache/fonts/fonts.conf');
if (existsSync(FONT_CONFIG)) process.env.FONTCONFIG_FILE = FONT_CONFIG;
const BROWSER_ENV = { ...process.env };
delete BROWSER_ENV.DISPLAY;

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  @page { size: A4; margin: 26mm 18mm 24mm 18mm; }
  body { font-family: "Droid Sans Fallback", sans-serif; font-size: 12pt; line-height: 1.7; color: #111; }
  h1 { font-size: 18pt; margin: 0 0 12pt; }
  h2 { font-size: 15pt; margin: 16pt 0 8pt; }
  p { margin: 0 0 8pt; }
  .page { page-break-after: always; }
  .page:last-child { page-break-after: auto; }
  table { width: 100%; border-collapse: collapse; margin: 10pt 0 12pt; font-size: 11pt; }
  th, td { border: 1px solid #444; padding: 5pt 8pt; text-align: left; }
  .toc p { letter-spacing: 0.5pt; }
</style>
</head>
<body>
  <section class="page toc">
    <h1>差旅与报销管理制度</h1>
    <p style="font-size: 15pt; margin-top: 16pt;">目 录</p>
    <p>第一章 总则 ........ 2</p>
    <p>第二章 报销标准 ........ 2</p>
    <p>第三章 附则 ........ 3</p>
  </section>

  <section class="page">
    <h2>第一章 总则</h2>
    <p>第一条 本制度适用于公司全体员工，自 2026 年 1 月 1 日起施行。</p>
    <p>第二条 员工因公出差发生的住宿费、餐饮补助与交通费，按本制度规定的标准报销。</p>
    <h2>第二章 报销标准</h2>
    <p>第三条 出差住宿与餐饮补助按城市等级执行下表标准。</p>
    <table>
      <thead>
        <tr><th>项目</th><th>标准</th><th>说明</th></tr>
      </thead>
      <tbody>
        <tr><td>住宿费</td><td>600 元</td><td>一线城市每晚上限</td></tr>
        <tr><td>餐饮补助</td><td>100 元</td><td>按出差自然日计算</td></tr>
        <tr><td>交通费</td><td>凭票报销</td><td>须为本人实名票据</td></tr>
      </tbody>
    </table>
    <p>第四条 超标部分原则上由个人承担，特殊情况须经部门负责人书面批准。</p>
  </section>

  <section class="page">
    <h2>第三章 附则</h2>
    <p>（一）员工应在出差结束后五个工作日内提交报销申请。</p>
    <p>第五条 本制度由财务部负责解释，自发布之日起施行。</p>
  </section>
</body>
</html>`;

const browser = await chromium.launch({ headless: true, channel: 'chromium', env: BROWSER_ENV });
try {
  const page = await browser.newPage();
  await page.setContent(html, { waitUntil: 'load' });
  const pdf = await page.pdf({
    format: 'A4',
    printBackground: false,
    displayHeaderFooter: true,
    headerTemplate: '<div style="font-size:8px;width:100%;text-align:center;color:#333;">内部资料</div>',
    footerTemplate: '<div style="font-size:8px;width:100%;text-align:center;color:#333;">第 <span class="pageNumber"></span> 页 / 共 <span class="totalPages"></span> 页</div>',
  });
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, pdf);
  console.log(`已生成 ${OUT}（${Math.max(1, Math.round(pdf.length / 1024))} KB）`);
} finally {
  await browser.close();
}
