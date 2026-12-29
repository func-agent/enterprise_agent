#!/usr/bin/env node
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { requiredPasswordFor } from './demo-credentials.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONSOLE_URL = process.env.EAP_CONSOLE_URL ?? 'http://127.0.0.1:5173';
const LIB_DIR = resolve(ROOT, '.cache/chromium-libs');
if (existsSync(LIB_DIR)) process.env.LD_LIBRARY_PATH = `${LIB_DIR}:${process.env.LD_LIBRARY_PATH ?? ''}`;
const FONT_CONFIG = resolve(ROOT, '.cache/fonts/fonts.conf');
if (existsSync(FONT_CONFIG)) process.env.FONTCONFIG_FILE = FONT_CONFIG;
const BROWSER_ENV = { ...process.env };
delete BROWSER_ENV.DISPLAY;

async function login(page, username) {
  await page.goto(CONSOLE_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.login-card', { timeout: 20000 });
  await page.getByRole('button', { name: '使用企业账号登录', exact: true }).click();
  await page.waitForURL(/protocol\/openid-connect\/auth/, { timeout: 20000 });
  await page.fill('#username', username);
  await page.fill('#password', requiredPasswordFor(username));
  await Promise.all([
    page.waitForURL(/\/auth\/callback/, { timeout: 25000 }),
    page.click('#kc-login'),
  ]);
  await page.waitForSelector('.app-shell', { timeout: 25000 });
}

async function gotoLibrary(page) {
  await page.getByRole('button', { name: '资料空间', exact: true }).click();
  await page.getByRole('heading', { name: '资料空间', exact: true }).waitFor();
}

async function selectSpace(page, name) {
  await page.getByRole('navigation', { name: '资料空间分类', exact: true }).getByRole('button', { name, exact: true }).click();
}

async function search(page, keyword) {
  const input = page.getByRole('textbox', { name: '搜索资料名称', exact: true });
  await input.fill(keyword);
  // 搜索图标已内嵌在共享 SearchInput 里，页面上不再有单独的「搜索」按钮；
  // 表单里只有一个输入框，按 Enter 即隐式提交。
  await input.press('Enter');
  await page.waitForTimeout(250);
}

async function clearSearch(page) {
  const clear = page.getByRole('button', { name: '清除', exact: true });
  if (await clear.count()) await clear.click();
  await page.waitForTimeout(200);
}

async function cleanup(page, marker) {
  const items = await page.evaluate(async (value) => {
    const response = await fetch(`/v1/library/items?q=${encodeURIComponent(value)}`, {
      headers: { Authorization: `Bearer ${localStorage.getItem('eap.token')}` },
    });
    if (!response.ok) return [];
    return (await response.json()).data ?? [];
  }, marker);
  items.sort((a, b) => (a.kind === 'folder' ? 1 : 0) - (b.kind === 'folder' ? 1 : 0));
  for (const item of items) {
    // 先软删除（进回收站），再彻底删除（清对象存储）—— 缺一步会留下回收站残留。
    for (const suffix of ['', '/purge']) {
      const status = await page.evaluate(async ({ id, path }) => {
        const response = await fetch(`/v1/library/items/${encodeURIComponent(id)}${path}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${localStorage.getItem('eap.token')}` },
        });
        return response.status;
      }, { id: item.id, path: suffix });
      assert([200, 404].includes(status), `清理资料 ${item.name} 返回 HTTP ${status}`);
    }
  }
}


function libraryCrc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function libraryStoredZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, raw] of Object.entries(entries)) {
    const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = libraryCrc32(data);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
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

function makeLibraryDocx() {
  const ns = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const cell = (text) => `<w:tc><w:tcPr/><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`;
  const body = `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>资料空间 Office 制度预览文档</w:t></w:r></w:p>`
    + `<w:p><w:r><w:t>这是一段足够长的 Word 正文内容，用于验证资料空间 Office 结构化预览、标题与表格渲染效果。</w:t></w:r></w:p>`
    + `<w:tbl><w:tr>${cell('项目')}${cell('内容')}</w:tr><w:tr>${cell('审批时限')}${cell('表格单元格内容')}</w:tr></w:tbl>`;
  return libraryStoredZip({
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${ns}><w:body>${body}<w:sectPr/></w:body></w:document>`,
    'word/styles.xml': `<?xml version="1.0" encoding="UTF-8"?><w:styles ${ns}><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style></w:styles>`,
  });
}

const marker = `library-${Date.now().toString(36)}`;
const folderName = `${marker}-目录`;
const documentName = `${marker}-周报.md`;
const csvName = `${marker}-数据.csv`;
const teamDocumentName = `${marker}-团队.md`;
const linkName = `${marker}-参考链接`;
const folderAclName = `${marker}-跨部门共享目录`;
const childAclName = `${marker}-目录继承文件.md`;
const otherAclName = `${marker}-目录外文件.md`;
const browser = await chromium.launch({ headless: true, channel: 'chromium', env: BROWSER_ENV });
const contexts = [];
let demo;
let admin;
const errors = [];

try {
  const demoContext = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  contexts.push(demoContext);
  demo = await demoContext.newPage();
  demo.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  demo.on('pageerror', (error) => errors.push(String(error)));
  await login(demo, process.env.EAP_DEMO_USER ?? 'eap-demo');
  await gotoLibrary(demo);

  await demo.getByRole('button', { name: '新建资料', exact: true }).click();
  const createDialog = demo.getByRole('dialog');
  assert((await createDialog.boundingBox()).width > 600, '新建资料弹窗应使用桌面端 2xl 宽度');
  await createDialog.getByLabel('类型', { exact: true }).selectOption('folder');
  await createDialog.getByLabel('名称', { exact: true }).fill(`${marker}-忙时关闭`);
  let releaseCreate;
  const createGate = new Promise((resolve) => { releaseCreate = resolve; });
  await demo.route('**/v1/library/items', async (route) => {
    await createGate;
    await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ data: {} }) });
  });
  await createDialog.getByRole('button', { name: '创建', exact: true }).click();
  await demo.waitForTimeout(150);
  await demo.keyboard.press('Escape');
  await demo.mouse.click(5, 5);
  await demo.waitForTimeout(150);
  assert(await createDialog.isVisible(), '忙时 Esc 或点击遮罩不得关闭弹窗');
  releaseCreate();
  await createDialog.waitFor({ state: 'hidden' });
  await demo.unroute('**/v1/library/items');
  console.log('通过：弹窗宽度、Select 标签与忙时关闭控制');

  await demo.getByRole('button', { name: '新建资料', exact: true }).click();
  await demo.getByLabel('类型', { exact: true }).selectOption('folder');
  await demo.getByLabel('名称', { exact: true }).fill(folderName);
  await demo.getByRole('button', { name: '创建', exact: true }).click();
  await search(demo, folderName);
  await demo.locator('tbody button').filter({ hasText: folderName }).first().waitFor();

  await demo.locator('tbody button').filter({ hasText: folderName }).first().click();
  await demo.getByRole('button', { name: '新建资料', exact: true }).click();
  await demo.getByLabel('类型', { exact: true }).selectOption('md');
  await demo.getByLabel('名称', { exact: true }).fill(documentName.replace(/\.md$/, ''));
  await demo.getByLabel('正文', { exact: true }).fill(`# 验收周报\n${marker}-第一版`);
  await demo.getByRole('button', { name: '创建', exact: true }).click();
  await search(demo, documentName);
  await demo.locator('tbody button').filter({ hasText: documentName }).first().waitFor();

  await demo.locator('tbody button').filter({ hasText: documentName }).first().click();
  const detail = demo.getByRole('dialog');
  assert((await detail.boundingBox()).width > 800, '文件详情弹窗应使用桌面端 4xl 宽度');
  await detail.getByText(`${marker}-第一版`, { exact: false }).waitFor();
  // 版本历史区块（当前 v1）+ 当前版徽标
  await detail.getByText('版本历史', { exact: true }).waitFor({ timeout: 10000 });
  const detailHeadText = await detail.innerText();
  assert(detailHeadText.includes('当前 v1'), '详情应展示当前版徽标 v1');
  console.log('通过：文件详情展示版本历史（当前 v1）');
  await detail.getByRole('button', { name: '编辑正文', exact: true }).click();
  await detail.getByRole('textbox', { name: '文件正文编辑', exact: true }).fill(`# 验收周报\n${marker}-第二版`);
  await detail.getByRole('button', { name: '保存内容', exact: true }).click();
  await detail.getByText(`${marker}-第二版`, { exact: false }).waitFor();
  // 保存内容 = 版本替换：当前版升为 v2，v1 进入历史并可下载（版本列表异步刷新，等待按钮出现）
  await detail.getByText('当前 v2', { exact: false }).waitFor({ timeout: 10000 });
  await detail.getByText('下载 v1', { exact: false }).waitFor({ timeout: 10000 });
  assert((await detail.innerText()).includes('下载 v1'), '保存后版本历史应出现可下载的 v1');
  // 版本对比：v1 → 当前 v2 的行级 diff 展示增删行
  await detail.getByRole('button', { name: `对比 ${documentName} v1`, exact: true }).click();
  const comparison = detail.getByLabel('版本对比结果');
  await comparison.waitFor({ timeout: 10000 });
  const diffText = await comparison.innerText();
  assert(diffText.includes(`- ${marker}-第一版`), '版本对比应标出被删除的旧内容行');
  assert(diffText.includes(`+ ${marker}-第二版`), '版本对比应标出新增的当前内容行');
  await detail.getByRole('button', { name: '关闭版本对比', exact: true }).click();
  console.log('通过：版本对比（v1 → 当前 v2）展示增删行');
  const downloadEvent = demo.waitForEvent('download');
  await detail.getByRole('button', { name: '下载', exact: true }).click();
  const downloaded = await downloadEvent;
  assert.equal(downloaded.suggestedFilename(), documentName);

  const aguiRequests = [];
  demo.on('request', (request) => {
    if (request.url().includes('/ag-ui')) aguiRequests.push(request.url());
  });
  await detail.getByRole('button', { name: '添加到工作任务', exact: true }).click();
  const composer = demo.getByRole('textbox', { name: '消息输入框', exact: true });
  await composer.waitFor();
  const draft = await composer.inputValue();
  assert(draft.includes(`${marker}-第二版`));
  assert(draft.includes('【资料结束】'));
  await demo.waitForTimeout(300);
  assert.equal(aguiRequests.length, 0, '添加资料不得自动调用模型');
  await composer.fill('');
  console.log('通过：个人目录、新建文档、预览编辑与加入任务草稿');
  // 回滚到 v1：生成新当前版 v3（历史保留 v2/v1），内容恢复第一版
  await gotoLibrary(demo);
  await demo.locator('tbody button').filter({ hasText: documentName }).first().click();
  const detail2 = demo.getByRole('dialog');
  await detail2.getByText('版本历史', { exact: true }).waitFor({ timeout: 10000 });
  await detail2.getByRole('button', { name: `回滚到 ${documentName} v1`, exact: true }).click();
  const restoreDialog = demo.getByRole('dialog', { name: '回滚到 v1' });
  await restoreDialog.waitFor();
  await restoreDialog.getByRole('button', { name: '确认回滚到 v1', exact: true }).click();
  await restoreDialog.waitFor({ state: 'detached', timeout: 15000 });
  await detail2.waitFor({ state: 'detached', timeout: 15000 });
  await demo.locator('tbody button').filter({ hasText: documentName }).first().click();
  const detail3 = demo.getByRole('dialog');
  await detail3.getByText('当前 v3', { exact: false }).waitFor({ timeout: 10000 });
  await detail3.getByText(`${marker}-第一版`, { exact: false }).waitFor({ timeout: 10000 });
  assert((await detail3.innerText()).includes('下载 v2'), '回滚后版本历史应保留 v2 可下载');
  console.log('通过：版本回滚（v1 复制为新当前版 v3，历史保留 v2/v1）');
  // 三方对比：以 v2 为基准，对比旧版 v1 与当前 v3 相对基准的差异
  await detail3.getByRole('button', { name: `对比 ${documentName} v1`, exact: true }).click();
  await detail3.getByLabel('版本对比结果').waitFor({ timeout: 10000 });
  await detail3.getByLabel('三方对比基准版本').selectOption('2');
  await detail3.getByLabel('三方对比结果').waitFor({ timeout: 10000 });
  const threeWayText = await detail3.getByLabel('三方对比结果').innerText();
  assert(threeWayText.includes(`+ ${marker}-第一版`), '三方对比应标出旧版相对基准新增的 v1 内容');
  assert(threeWayText.includes(`- ${marker}-第二版`), '三方对比应标出旧版相对基准删除的 v2 内容');
  await detail3.getByRole('button', { name: '关闭版本对比', exact: true }).click();
  console.log('通过：历史版本三方对比（基准 v2 → 旧版 v1 / 当前 v3）');
  await detail3.getByRole('button', { name: `对比 ${documentName} v1`, exact: true }).waitFor({ state: 'hidden' }).catch(() => undefined);
  await demo.keyboard.press('Escape');
  await detail3.waitFor({ state: 'detached', timeout: 10000 });

  await gotoLibrary(demo);
  await demo.keyboard.press('Escape');
  await clearSearch(demo);
  await demo.getByRole('button', { name: '上传文件', exact: true }).click();
  await demo.locator('input[type="file"]').setInputFiles({
    name: csvName,
    mimeType: 'text/csv',
    buffer: Buffer.from(`名称,数量\n${marker},1`),
  });
  await demo.getByRole('button', { name: '开始上传', exact: true }).click();
  await search(demo, csvName);
  const csvRow = demo.locator('tbody tr').filter({ hasText: csvName });
  await csvRow.waitFor();
  const dangerButton = demo.getByRole('button', { name: `移入回收站 ${csvName}`, exact: true });
  const dangerColorBefore = await dangerButton.evaluate((element) => getComputedStyle(element).color);
  await dangerButton.hover();
  assert.equal(await dangerButton.evaluate((element) => getComputedStyle(element).color), dangerColorBefore, '危险按钮悬停不得变灰');
  await dangerButton.click();
  await demo.getByRole('button', { name: '移入回收站', exact: true }).click();
  await csvRow.waitFor({ state: 'detached' });
  await clearSearch(demo);

  // 回收站：能看到被删掉的资料，可以还原
  await selectSpace(demo, '回收站');
  await demo.locator('tbody button').filter({ hasText: csvName }).first().waitFor();
  // 回收站横幅展示保留期提示，并可导出「待清理清单」CSV（带 BOM/表头）
  const trashExportButton = demo.getByRole('button', { name: '导出待清理清单', exact: true });
  await trashExportButton.waitFor();
  assert((await trashExportButton.locator('..').innerText()).includes('回收站保留'), '回收站顶部应展示保留期提示横幅');
  const trashDownloadEvent = demo.waitForEvent('download');
  await trashExportButton.click();
  const trashDownload = await trashDownloadEvent;
  assert(/^回收站待清理清单-\d{4}-\d{2}-\d{2}\.csv$/.test(trashDownload.suggestedFilename()), '待清理清单应下载带日期的 CSV');
  const trashCsv = readFileSync(await trashDownload.path(), 'utf8');
  assert(trashCsv.startsWith('\uFEFF名称,类型,密级,大小(字节),删除时间,剩余天数,更新人'), '待清理清单 CSV 应带 BOM 与表头');
  assert(trashCsv.includes(csvName), '待清理清单应包含回收站中的资料');
  console.log('通过：回收站保留期横幅与待清理清单 CSV 导出');
  await demo.getByRole('button', { name: `彻底删除 ${csvName}`, exact: true }).click();
  await demo.getByRole('dialog').getByText('彻底删除资料', { exact: true }).waitFor();
  await demo.getByRole('button', { name: '取消', exact: true }).click();
  await demo.getByRole('button', { name: `还原 ${csvName}`, exact: true }).click();
  // 等还原请求完成且回收站列表刷新（否则紧接着切空间/搜索可能抢在还原落库前，出现竞态）
  await demo.getByRole('button', { name: `还原 ${csvName}`, exact: true }).waitFor({ state: 'detached', timeout: 15000 });
  await selectSpace(demo, '我的资料');
  await search(demo, csvName);
  await demo.locator('tbody button').filter({ hasText: csvName }).first().waitFor();
  console.log('通过：删除进回收站并可还原');

  // 资料正文搜索：在可见文本/PDF 中搜索关键词，展示命中片段与扫描统计
  await demo.getByRole('button', { name: '搜正文', exact: true }).click();
  const contentSearchDialog = demo.getByRole('dialog');
  await contentSearchDialog.getByText('搜索资料正文', { exact: true }).waitFor({ timeout: 10000 });
  await contentSearchDialog.getByLabel('搜索资料正文关键词', { exact: true }).fill(`${marker}-第一版`);
  await contentSearchDialog.getByRole('button', { name: '开始搜索', exact: true }).click();
  await contentSearchDialog.getByRole('button', { name: documentName, exact: true }).waitFor({ timeout: 20000 });
  const contentSearchText = await contentSearchDialog.innerText();
  assert(contentSearchText.includes('命中'), '正文搜索应展示扫描/命中统计');
  assert(contentSearchText.includes(`${marker}-第一版`), '正文搜索结果应展示命中片段');
  await contentSearchDialog.getByRole('button', { name: '关闭', exact: true }).click();
  await contentSearchDialog.waitFor({ state: 'detached', timeout: 10000 });
  console.log('通过：资料正文搜索（命中片段与扫描统计）');

  await search(demo, documentName);
  await demo.getByRole('button', { name: `编辑 ${documentName}`, exact: true }).click();
  await demo.getByLabel('所在目录', { exact: true }).selectOption('');
  await demo.getByRole('button', { name: '保存', exact: true }).click();
  await demo.getByRole('dialog').waitFor({ state: 'hidden' });
  console.log('通过：二进制上传、删除与移动到根目录');

  // PDF 资料：上传 → 列表 PDF 类型 → 详情内嵌 iframe 预览（blob URL）→ 关闭
  await clearSearch(demo);
  const pdfName = `${marker}-制度.pdf`;
  await demo.getByRole('button', { name: '上传文件', exact: true }).click();
  await demo.locator('input[type="file"]').setInputFiles({
    name: pdfName,
    mimeType: 'application/pdf',
    buffer: readFileSync(resolve(ROOT, 'tests/fixtures/knowledge/chinese-policy.pdf')),
  });
  await demo.getByRole('button', { name: '开始上传', exact: true }).click();
  await search(demo, pdfName);
  const pdfRow = demo.locator('tbody tr').filter({ hasText: pdfName });
  await pdfRow.waitFor();
  assert((await pdfRow.innerText()).includes('PDF'), 'PDF 资料列表应显示 PDF 类型');
  const pdfAddTask = pdfRow.getByRole('button', { name: `添加 ${pdfName} 到工作任务`, exact: true });
  assert.equal(await pdfAddTask.isDisabled(), false, 'PDF 资料应可加入工作任务');
  // 把 PDF 更新到 v2（不同夹具）以验证历史版本预览切换
  const pdfChanged = await demo.evaluate(async ({ name, b64 }) => {
    const token = localStorage.getItem('eap.token');
    const headers = { Authorization: `Bearer ${token}` };
    const list = await (await fetch(`/v1/library/items?q=${encodeURIComponent(name)}`, { headers })).json();
    const item = (list.data ?? []).find((entry) => entry.name === name);
    if (!item) return false;
    const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
    const res = await fetch(`/v1/library/files/${encodeURIComponent(item.id)}/content?mimeType=application/pdf`, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/octet-stream' },
      body: bytes,
    });
    return res.ok;
  }, { name: pdfName, b64: readFileSync(resolve(ROOT, 'tests/fixtures/knowledge/chinese-leave.pdf')).toString('base64') });
  assert(pdfChanged, 'PDF 应能更新到 v2');
  await demo.reload({ waitUntil: 'domcontentloaded' });
  await gotoLibrary(demo);
  await search(demo, pdfName);
  await demo.locator('tbody button').filter({ hasText: pdfName }).first().click();
  const pdfDetail = demo.getByRole('dialog');
  const pdfFrame = pdfDetail.locator(`iframe[title="PDF 预览 ${pdfName}"]`);
  await pdfFrame.waitFor({ timeout: 10000 });
  assert((await pdfFrame.getAttribute('src') ?? '').startsWith('blob:'), 'PDF 详情应以内嵌 iframe + blob URL 预览');
  assert.equal(await pdfFrame.getAttribute('referrerpolicy'), 'no-referrer', 'PDF iframe 应设置 referrerpolicy=no-referrer');
  const pdfDetailText = await pdfDetail.innerText();
  assert(!pdfDetailText.includes('该文件类型暂不支持预览'), 'PDF 不应显示不支持预览提示');
  assert(pdfDetailText.includes('我的权限：') && pdfDetailText.includes('个人资料所有者'), '详情应展示我的权限来源');
  await pdfDetail.getByRole('button', { name: `预览 ${pdfName} v1`, exact: true }).click();
  await pdfDetail.locator(`iframe[title="PDF 预览 ${pdfName} v1"]`).waitFor({ timeout: 10000 });
  await pdfDetail.getByRole('button', { name: '回到当前版', exact: true }).click();
  await pdfDetail.locator(`iframe[title="PDF 预览 ${pdfName}"]`).waitFor({ timeout: 10000 });
  // PDF 版本文本对比：抽取 v1 与当前 v2 的文本做行级 diff
  await pdfDetail.getByRole('button', { name: `对比 ${pdfName} v1 与当前`, exact: true }).click();
  const pdfComparePanel = pdfDetail.getByLabel('PDF 版本文本对比');
  await pdfComparePanel.waitFor({ timeout: 20000 });
  const pdfCompareText = await pdfComparePanel.innerText();
  assert(pdfCompareText.includes('第四条'), 'PDF 版本文本对比应展示旧版抽取文本的差异行');
  assert(pdfCompareText.includes('- ') && pdfCompareText.includes('+ '), 'PDF 版本文本对比应同时展示删除与新增行');
  assert((await pdfDetail.innerText()).includes('PDF 文本对比：v1 → 当前 v2'), 'PDF 版本对比标题应标明版本方向');
  await pdfDetail.getByRole('button', { name: '关闭对比', exact: true }).click();
  await pdfComparePanel.waitFor({ state: 'detached', timeout: 10000 });
  await demo.keyboard.press('Escape');
  await pdfDetail.waitFor({ state: 'detached', timeout: 10000 });
  await clearSearch(demo);
  console.log('通过：PDF 上传、类型显示、加入任务可用、详情内嵌预览与历史版本切换');

  // Office 资料：上传 → 结构化预览（标题/正文/表格）→ 关闭
  await clearSearch(demo);
  const officeName = `${marker}-Office.docx`;
  await demo.getByRole('button', { name: '上传文件', exact: true }).click();
  await demo.locator('input[type="file"]').setInputFiles({
    name: officeName,
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    buffer: makeLibraryDocx(),
  });
  await demo.getByRole('button', { name: '开始上传', exact: true }).click();
  await search(demo, officeName);
  const officeRow = demo.locator('tbody tr').filter({ hasText: officeName });
  await officeRow.waitFor();
  await officeRow.locator('button').filter({ hasText: officeName }).first().click();
  const officePreview = demo.locator('[data-office-preview="docx"]');
  await officePreview.waitFor({ timeout: 10000 });
  const officePreviewText = await officePreview.innerText();
  assert(officePreviewText.includes('资料空间 Office 制度预览文档') && officePreviewText.includes('表格单元格内容'),
    'Office 预览应渲染标题、正文与表格单元格内容');
  assert((await officePreview.locator('table').count()) > 0, 'Office 预览应把表格渲染为 table 元素');
  await demo.keyboard.press('Escape');
  await officePreview.waitFor({ state: 'detached', timeout: 10000 }).catch(() => {});
  await clearSearch(demo);
  console.log('通过：Office 资料上传、结构化预览与表格渲染');

  await demo.getByRole('button', { name: '新建资料', exact: true }).click();
  await demo.getByLabel('类型', { exact: true }).selectOption('link');
  await demo.getByLabel('名称', { exact: true }).fill(linkName);
  await demo.getByLabel('HTTPS 链接', { exact: true }).fill(`https://example.com/${marker}`);
  await demo.getByRole('button', { name: '创建', exact: true }).click();
  await search(demo, linkName);
  await demo.locator('tbody button').filter({ hasText: linkName }).first().click();
  const link = demo.getByRole('dialog').getByRole('link', { name: `https://example.com/${marker}`, exact: true });
  assert.equal(await link.getAttribute('href'), `https://example.com/${marker}`);
  assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
  await demo.keyboard.press('Escape');
  await clearSearch(demo);
  console.log('通过：真实下载与 HTTPS 链接保存');

  await selectSpace(demo, '团队空间');
  await demo.getByRole('button', { name: '新建资料', exact: true }).click();
  await demo.getByLabel('类型', { exact: true }).selectOption('md');
  await demo.getByLabel('名称', { exact: true }).fill(teamDocumentName.replace(/\.md$/, ''));
  await demo.getByLabel('正文', { exact: true }).fill(`# 团队资料\n${marker}`);
  await demo.getByRole('button', { name: '创建', exact: true }).click();
  await search(demo, teamDocumentName);
  await demo.locator('tbody button').filter({ hasText: teamDocumentName }).first().waitFor();
  await clearSearch(demo);

  const adminContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  contexts.push(adminContext);
  admin = await adminContext.newPage();
  await login(admin, process.env.EAP_ADMIN_USER ?? 'eap-ops');
  await gotoLibrary(admin);
  await selectSpace(admin, '团队空间');
  await search(admin, teamDocumentName);
  await admin.locator('tbody button').filter({ hasText: teamDocumentName }).first().waitFor();
  // 管理员在团队空间管理成员 ACL（添加 viewer → 列表出现 → 移除）
  await clearSearch(admin);
  await admin.getByRole('button', { name: '管理成员', exact: true }).click();
  const membersDialog = admin.getByRole('dialog');
  await membersDialog.getByText(/团队空间成员权限/).waitFor({ timeout: 10000 });
  const tempMemberId = `u-e2e-${marker}`;
  await membersDialog.locator('#library-member-subject-id').fill(tempMemberId);
  await membersDialog.getByRole('button', { name: '添加成员', exact: true }).click();
  await membersDialog.getByText(tempMemberId, { exact: true }).waitFor({ timeout: 10000 });
  await membersDialog.getByRole('button', { name: `移除成员 user:${tempMemberId}` }).click();
  await membersDialog.getByText(tempMemberId, { exact: true }).waitFor({ state: 'detached', timeout: 10000 });
  // 批量授权：整批解析 + 保存后出现在成员列表，再逐条移除
  const batch1 = `u-b1-${marker}`;
  const batch2 = `u-b2-${marker}`;
  await membersDialog.locator('#library-member-batch').fill(
    `# 批量验收\nuser:${batch1}:viewer\ndepartment:${batch2}:editor`,
  );
  await membersDialog.getByRole('button', { name: '批量保存', exact: true }).click();
  await membersDialog.getByText(batch1, { exact: true }).waitFor({ timeout: 10000 });
  await membersDialog.getByText(batch2, { exact: true }).waitFor({ timeout: 10000 });
  await membersDialog.getByRole('button', { name: `移除成员 user:${batch1}` }).click();
  await membersDialog.getByText(batch1, { exact: true }).waitFor({ state: 'detached', timeout: 10000 });
  await membersDialog.getByRole('button', { name: `移除成员 department:${batch2}` }).click();
  await membersDialog.getByText(batch2, { exact: true }).waitFor({ state: 'detached', timeout: 10000 });
  await membersDialog.getByRole('button', { name: '关闭', exact: true }).click();
  await membersDialog.waitFor({ state: 'detached' });
  console.log('通过：团队空间成员权限对话框可添加/移除/批量授权成员');
  await selectSpace(admin, '我的资料');
  await search(admin, documentName);
  await admin.getByText('没有找到匹配的资料', { exact: true }).waitFor();
  console.log('通过：同部门团队资料共享，管理员也不能读取他人个人空间');

  // —— 目录级 ACL 跨账号回归：admin(dept-general) 在 dept-general 建目录与子孙文件，
  //    授予 manager(eap-manager / dept-finance / 非管理员) viewer；manager 浏览器只能看到授权子树、不可编辑 ——
  const managerContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  contexts.push(managerContext);
  const manager = await managerContext.newPage();
  await login(manager, process.env.EAP_MGR_USER ?? 'eap-manager');
  const managerSub = await manager.evaluate(() => {
    const token = localStorage.getItem('eap.token') ?? '';
    const part = token.split('.')[1] ?? '';
    return JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/'))).sub;
  });
  assert(managerSub, '应能从 manager 令牌解出 sub');
  const seededAcl = await admin.evaluate(async ({ folderName, childName, otherName }) => {
    const token = localStorage.getItem('eap.token');
    const authJson = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const folderRes = await fetch('/v1/library/items', {
      method: 'POST',
      headers: authJson,
      body: JSON.stringify({ kind: 'folder', name: folderName, space: 'team', spaceId: 'dept-general', sensitivity: 'internal' }),
    });
    const folder = (await folderRes.json()).data;
    const childRes = await fetch(`/v1/library/files?name=${encodeURIComponent(childName)}&space=team&spaceId=dept-general&parentId=${encodeURIComponent(folder.id)}&sensitivity=internal&mimeType=text/markdown`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
      body: 'manager-visible-content',
    });
    const child = (await childRes.json()).data;
    const otherRes = await fetch(`/v1/library/files?name=${encodeURIComponent(otherName)}&space=team&spaceId=dept-general&sensitivity=internal&mimeType=text/markdown`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
      body: 'sibling-hidden-content',
    });
    const other = (await otherRes.json()).data;
    return { folderId: folder.id, childId: child.id, otherId: other.id };
  }, { folderName: folderAclName, childName: childAclName, otherName: otherAclName });

  await admin.reload();
  await gotoLibrary(admin);
  await selectSpace(admin, '团队空间');
  await search(admin, folderAclName);
  await admin.getByRole('button', { name: `目录权限 ${folderAclName}`, exact: true }).click();
  const folderDialog = admin.getByRole('dialog');
  await folderDialog.getByText(`目录权限（${folderAclName}）`, { exact: true }).waitFor({ timeout: 10000 });
  await folderDialog.locator('#library-member-subject-id').fill(managerSub);
  await folderDialog.getByRole('button', { name: '添加成员', exact: true }).click();
  await folderDialog.getByText(managerSub, { exact: true }).waitFor({ timeout: 10000 });
  const dialogText = await folderDialog.innerText();
  assert(dialogText.includes('我的有效权限'), '目录权限对话框应展示我的目录继承权限');
  assert(dialogText.includes('最近权限变更'), '目录权限对话框应展示最近权限变更');
  assert(dialogText.includes('目录授权'), '目录权限历史应出现「目录授权」记录');
  await folderDialog.getByRole('button', { name: '关闭', exact: true }).click();
  await folderDialog.waitFor({ state: 'detached' });
  console.log('通过：管理员目录权限对话框可授予成员并显示权限变更历史');

  await manager.reload();
  await gotoLibrary(manager);
  await selectSpace(manager, '团队空间');
  await search(manager, childAclName);
  const managerChildRow = manager.locator('tbody tr').filter({ hasText: childAclName }).first();
  await managerChildRow.waitFor({ timeout: 10000 });
  const managerChildRowText = await managerChildRow.innerText();
  assert(managerChildRowText.includes('目录继承 · viewer'), '跨部门用户列表行应展示目录继承徽标与角色');
  assert((await managerChildRow.locator('[title*="有效权限来自目录"]').getAttribute('title') ?? '').includes(folderAclName),
    '目录继承徽标应说明来源目录名称');
  assert.equal(await manager.getByRole('button', { name: `编辑 ${childAclName}`, exact: true }).count(), 0,
    'viewer 不应看到子孙文件的编辑按钮');
  await manager.locator('tbody button').filter({ hasText: childAclName }).first().click();
  await manager.getByRole('dialog').getByText('manager-visible-content', { exact: false }).waitFor({ timeout: 10000 });
  const managerDetailText = await manager.getByRole('dialog').innerText();
  assert(managerDetailText.includes('我的权限：'), '详情应展示我的权限来源');
  assert(managerDetailText.includes(`目录「${folderAclName}」继承（viewer）`), '应展示目录继承来源与角色');
  await manager.keyboard.press('Escape');
  await clearSearch(manager);
  await search(manager, folderAclName);
  const managerFolderRow = manager.locator('tbody tr').filter({ hasText: folderAclName }).first();
  await managerFolderRow.waitFor({ timeout: 10000 });
  assert(!(await managerFolderRow.innerText()).includes('目录继承'),
    '目录自身被直接授权时不应显示目录继承徽标');
  await clearSearch(manager);
  await search(manager, otherAclName);
  await manager.getByText('没有找到匹配的资料', { exact: true }).waitFor({ timeout: 10000 });
  const deniedStatus = await manager.evaluate(async (id) => {
    const res = await fetch(`/v1/library/items/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${localStorage.getItem('eap.token')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '跨账号越权改名.md' }),
    });
    return res.status;
  }, seededAcl.childId);
  assert.equal(deniedStatus, 403, 'viewer 通过接口改名子孙文件应 403');
  console.log('通过：跨部门多账号浏览器 ACL 继承（可见授权子树 / 不可见目录外 / viewer 不可编辑）');

  await demo.setViewportSize({ width: 390, height: 844 });
  await demo.waitForTimeout(300);
  const mobileWidth = await demo.evaluate(() => ({ viewport: window.innerWidth, document: document.documentElement.scrollWidth }));
  assert(mobileWidth.document <= mobileWidth.viewport, `窄屏页面横向溢出：${JSON.stringify(mobileWidth)}`);
  console.log('通过：390px 窄屏无页面级横向溢出');

  assert.deepEqual(errors, []);
  console.log('资料空间浏览器验收全部通过；未调用模型，未改变全局样式。');
} catch (error) {
  console.error('浏览器运行错误', errors);
  throw error;
} finally {
  if (demo) {
    try {
      await cleanup(demo, marker);
      console.log('临时资料已清理');
    } catch (error) {
      console.error('临时资料清理失败', error);
      process.exitCode = 1;
    }
  }
  if (admin) {
    try {
      await cleanup(admin, marker);
    } catch (error) {
      console.error('管理员侧临时资料清理失败', error);
      process.exitCode = 1;
    }
  }
  await Promise.all(contexts.map((context) => context.close()));
  await browser.close();
}
