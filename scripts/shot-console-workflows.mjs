#!/usr/bin/env node
import { requiredPasswordFor } from './demo-credentials.mjs';
/**
 * 控制台「工作流」页 README 截图 —— 真浏览器 + 真实数据。
 *
 * 产出四张桌面端截图：
 *   1. 最近运行（现存工作流筛选）；
 *   2. 编辑器全景（六种节点 + 条件分支 + 右侧配置栏）；
 *   3. 运行详情（画布状态徽标 + 步骤时间线 + 等待人工审批的审批入口）；
 *   4. 历史运行（软删除后的工作流保留追溯，并显示不可用标识）。
 *
 * 截图用的工作流是**临时造的**，脚本结束时删除，不留垃圾数据。
 *
 * 用法：node scripts/shot-console-workflows.mjs [控制台地址] [输出目录]
 */
import { chromium } from 'playwright';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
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
const OUT_DIR = process.argv[3] ?? resolve(ROOT, 'docs/screenshots');
const AGENT_URL = process.env.EAP_AGENT_URL ?? 'http://127.0.0.1:8090';
const KEYCLOAK_URL = process.env.EAP_KEYCLOAK_URL ?? 'http://127.0.0.1:8082';
const REALM = process.env.EAP_REALM ?? 'enterprise';
const USER = process.env.EAP_OPS_USER ?? 'eap-ops';
const PASS = requiredPasswordFor(USER);

/** README 统一口径：DPR 2.25、1138×711 CSS 视口 → 2560×1600 PNG。 */
const VIEWPORT = { width: 1138, height: 711 };
const DPR = 2.25;
const DESKTOP_IMAGE = { width: 2560, height: 1600 };

async function token() {
  const res = await fetch(
    `${KEYCLOAK_URL}/realms/${REALM}/protocol/openid-connect/token`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'password',
        client_id: 'eap-webui',
        username: USER,
        password: PASS,
      }),
    },
  );
  const payload = await res.json();
  if (!payload.access_token) throw new Error(`取令牌失败：${JSON.stringify(payload).slice(0, 200)}`);
  return payload.access_token;
}

async function api(path, options = {}, jwt) {
  const headers = { Accept: 'application/json' };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  headers.Authorization = `Bearer ${jwt}`;
  const res = await fetch(`${AGENT_URL}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await res.text();
  return { status: res.status, payload: text ? JSON.parse(text) : undefined };
}

/** 编辑器全景用的定义：六种节点 + 条件分支。 */
const EDITOR_DEFINITION = {
  schemaVersion: 1,
  name: '企业制度问答与复核',
  inputSchema: {
    type: 'object',
    properties: { question: { type: 'string', description: '员工提问' } },
    required: ['question'],
  },
  nodes: [
    {
      id: 'start',
      type: 'input',
      implVersion: 1,
      name: '开始',
      position: { x: 60, y: 220 },
      config: { fields: ['question'] },
    },
    {
      id: 'model',
      type: 'llm',
      implVersion: 1,
      name: '生成答复',
      position: { x: 300, y: 220 },
      config: {
        model: 'smart-model',
        systemPrompt: '你是企业制度助手，只依据检索到的制度条文回答。',
        userPrompt: [{ $ref: 'input.question' }],
        maxOutputTokens: 512,
      },
    },
    {
      id: 'kb',
      type: 'knowledge',
      implVersion: 1,
      name: '检索制度库',
      position: { x: 540, y: 120 },
      config: { query: { $ref: 'input.question' }, topK: 5 },
    },
    {
      id: 'check',
      type: 'condition',
      implVersion: 1,
      name: '是否紧急',
      position: { x: 780, y: 120 },
      config: { condition: { left: { $ref: 'input.question' }, operator: 'contains', right: '紧急' } },
    },
    {
      id: 'review',
      type: 'approval',
      implVersion: 1,
      name: '人工复核',
      position: { x: 1020, y: 40 },
      config: {
        title: '紧急事项人工复核',
        description: '命中「紧急」关键词，需管理员复核后再答复',
        summary: '',
      },
    },
    {
      id: 'done',
      type: 'output',
      implVersion: 1,
      name: '输出答复',
      position: { x: 1020, y: 240 },
      config: { fields: { reply: '已按制度给出答复' } },
    },
  ],
  edges: [
    { id: 'edge-start-model', source: 'start', target: 'model' },
    { id: 'edge-model-kb', source: 'model', target: 'kb' },
    { id: 'edge-kb-check', source: 'kb', target: 'check' },
    { id: 'edge-check-review', source: 'check', target: 'review', branch: 'true' },
    { id: 'edge-check-done', source: 'check', target: 'done', branch: 'false' },
    { id: 'edge-review-done', source: 'review', target: 'done' },
  ],
};

/** 运行详情用的定义：停在人工审核节点上，展示审批入口。 */
const RUN_DEFINITION = {
  schemaVersion: 1,
  name: '紧急事项复核流程',
  inputSchema: {
    type: 'object',
    properties: { question: { type: 'string' } },
    required: ['question'],
  },
  nodes: [
    {
      id: 'start',
      type: 'input',
      implVersion: 1,
      name: '开始',
      position: { x: 80, y: 180 },
      config: { fields: ['question'] },
    },
    {
      id: 'review',
      type: 'approval',
      implVersion: 1,
      name: '人工复核',
      position: { x: 380, y: 180 },
      config: {
        title: '紧急事项人工复核',
        description: '由平台管理员复核后放行',
        summary: '申请紧急处理',
      },
    },
    {
      id: 'done',
      type: 'output',
      implVersion: 1,
      name: '输出结果',
      position: { x: 680, y: 180 },
      config: { fields: { reply: '复核通过' } },
    },
  ],
  edges: [
    { id: 'edge-start-review', source: 'start', target: 'review' },
    { id: 'edge-review-done', source: 'review', target: 'done' },
  ],
};

async function createWorkflow(jwt, name, definition) {
  const created = await api('/api/workflows', {
    method: 'POST',
    body: { name, description: 'README 截图用临时工作流', visibility: 'private' },
  }, jwt);
  if (created.status !== 201) throw new Error(`创建失败：${JSON.stringify(created.payload).slice(0, 200)}`);
  const id = created.payload.data.id;
  const saved = await api(`/api/workflows/${id}/draft`, {
    method: 'PUT',
    body: { definition, name, description: 'README 截图用临时工作流', visibility: 'private' },
  }, jwt);
  if (saved.status !== 200) throw new Error(`存草稿失败：${JSON.stringify(saved.payload).slice(0, 300)}`);
  return id;
}

async function login(page) {
  await page.goto(CONSOLE_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.login-card', { timeout: 20000 });
  await page.locator('button', { hasText: '使用企业账号登录' }).first().click();
  await page.waitForURL(/protocol\/openid-connect\/auth/, { timeout: 20000 });
  await page.waitForSelector('#username', { timeout: 20000 });
  await page.fill('#username', USER);
  await page.fill('#password', PASS);
  await Promise.all([page.waitForURL(/\/auth\/callback/, { timeout: 25000 }), page.click('#kc-login')]);
  await page.waitForSelector('.app-shell', { timeout: 25000 });
}

async function captureView(page, filename) {
  const closeButtons = await page.getByRole('button', { name: '关闭提示', exact: true }).all();
  for (const button of closeButtons) await button.click();
  await page.evaluate(async () => {
    window.scrollTo(0, 0);
    for (const element of document.querySelectorAll('div.overflow-y-auto')) element.scrollTop = 0;
    await document.fonts.ready;
  });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const path = resolve(OUT_DIR, filename);
  const session = await page.context().newCDPSession(page);
  try {
    const scale = DESKTOP_IMAGE.width / VIEWPORT.width;
    const { data } = await session.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
      clip: {
        x: 0,
        y: 0,
        width: VIEWPORT.width,
        height: DESKTOP_IMAGE.height / scale,
        scale,
      },
    });
    writeFileSync(path, Buffer.from(data, 'base64'));
  } finally {
    await session.detach();
  }
  console.log('已保存：', path);
}

async function showRunList(page, history = false) {
  await page.goto(`${CONSOLE_URL}/#/workflows`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('tab', { name: '最近运行', exact: true }).click();
  if (history) await page.getByRole('button', { name: '历史运行', exact: true }).click();
  await page.waitForFunction(() => {
    const refresh = [...document.querySelectorAll('.page-actions button')].find((button) => button.textContent?.includes('刷新'));
    return refresh && !refresh.disabled;
  });
  const row = page.locator('.workflow-list-scroll li').filter({ hasText: RUN_DEFINITION.name }).first();
  await row.waitFor({ timeout: 15000 });
  if (history) await row.getByText('原工作流不可用', { exact: true }).waitFor();
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  const jwt = await token();
  const editorId = await createWorkflow(jwt, EDITOR_DEFINITION.name, EDITOR_DEFINITION);
  const runId = await createWorkflow(jwt, RUN_DEFINITION.name, RUN_DEFINITION);
  console.log('临时工作流已建：', editorId, runId);

  const started = await api(`/api/workflows/${runId}/debug-runs`, {
    method: 'POST',
    body: { input: { question: '紧急：差旅报销超标准怎么办' } },
  }, jwt);
  if (![200, 201, 202].includes(started.status)) {
    throw new Error(`调试运行未启动：${JSON.stringify(started.payload).slice(0, 300)}`);
  }
  const executionId = started.payload.data.id;

  // 等到停在人工审核节点上
  for (let i = 0; i < 20; i += 1) {
    await new Promise((r) => setTimeout(r, 700));
    const run = await api(`/api/workflow-runs/${executionId}`, {}, jwt);
    if (run.payload?.data?.status === 'waiting_approval') break;
  }

  const browser = await chromium.launch({ env: BROWSER_ENV, args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: DPR, colorScheme: 'light' });
  const page = await context.newPage();
  try {
    await login(page);
    await showRunList(page);
    await captureView(page, '07-workflow-list.png');

    await page.goto(`${CONSOLE_URL}/#/workflows/${editorId}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.react-flow__node', { timeout: 25000 });
    await page.waitForTimeout(1200);
    // 选中模型节点，让右侧配置栏有内容
    await page.locator('.react-flow__node[data-id="model"]').click();
    await page.waitForTimeout(900);
    await captureView(page, '07-workflow-editor.png');

    await page.goto(`${CONSOLE_URL}/#/workflows/${runId}/runs/${executionId}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('text=步骤时间线', { timeout: 25000 });
    await page.waitForTimeout(1500);
    await captureView(page, '08-workflow-run.png');

    // 删除后运行证据仍保留：专门拍一张带状态标识的历史运行列表。
    await api(`/api/workflow-runs/${executionId}/cancel`, { method: 'POST', body: {} }, jwt);
    await api(`/api/workflows/${runId}`, { method: 'DELETE' }, jwt);
    await showRunList(page, true);
    await captureView(page, '07-workflow-history.png');
  } finally {
    await browser.close();
    // 清理：取消运行 + 删除两个临时工作流
    await api(`/api/workflow-runs/${executionId}/cancel`, { method: 'POST', body: {} }, jwt);
    await api(`/api/workflows/${editorId}`, { method: 'DELETE' }, jwt);
    await api(`/api/workflows/${runId}`, { method: 'DELETE' }, jwt);
    console.log('临时数据已清理');
  }
}

main().catch((err) => {
  console.error('截图失败：', err?.message ?? err);
  process.exit(1);
});
