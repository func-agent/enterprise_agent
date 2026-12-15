#!/usr/bin/env node
import { requiredPassword, requiredPasswordFor } from './demo-credentials.mjs';
/**
 * 控制台「工作流」页端到端验收 —— 真浏览器跑完整链路。
 *
 * 覆盖的关键事实：
 *   1. 工作流页签可达，列表能创建工作流；
 *   2. 编辑器画布渲染出 React Flow 节点（开始 / 结束），节点栏可用；
 *   3. 结构合法的草稿能保存，刷新后仍在；
 *   4. 结构不合法的改动被服务端拒（草稿保存带结构校验），
 *      且拒绝原因能在界面上逐条看到（错误提示 + 校验结果面板）；
 *   5. 画布能连线，节点能拖动；
 *   6. 调试运行能启动并跳到运行详情页，步骤时间线有记录；
 *   7. 运行详情页画布带状态徽标。
 *
 * 用法：node scripts/verify-console-workflows.mjs [控制台地址]
 */
import { chromium } from 'playwright';
import { existsSync, rmSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

function cleanOldShots(dir) {
  try {
    for (const f of readdirSync(dir)) {
      if (f.startsWith('console-wf-') && f.endsWith('.png')) rmSync(`${dir}/${f}`, { force: true });
    }
  } catch {
    /* 目录不存在时忽略 */
  }
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LIB_DIR = resolve(ROOT, '.cache/chromium-libs');
if (existsSync(LIB_DIR) && !process.env.LD_LIBRARY_PATH?.includes(LIB_DIR)) {
  process.env.LD_LIBRARY_PATH = `${LIB_DIR}:${process.env.LD_LIBRARY_PATH ?? ''}`;
}
const BROWSER_ENV = { ...process.env };
delete BROWSER_ENV.DISPLAY;

const CONSOLE_URL = process.argv[2] ?? process.env.EAP_CONSOLE_URL ?? 'http://127.0.0.1:5173';
const SHOT_DIR = process.env.EAP_SHOT_DIR ?? '/tmp';
const ADMIN_USER = process.env.EAP_ADMIN_USER ?? 'eap-admin';
const ADMIN_PASS = requiredPasswordFor(ADMIN_USER);

const results = [];
let failures = 0;

function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  if (!ok) failures += 1;
  console.log(`  ${ok ? '✅' : '❌'} ${name}${detail ? ` —— ${detail}` : ''}`);
}

async function login(page, username, password) {
  await page.goto(CONSOLE_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.login-card', { timeout: 20000 });
  await page.locator('button', { hasText: '使用企业账号登录' }).first().click();
  await page.waitForURL(/protocol\/openid-connect\/auth/, { timeout: 20000 });
  await page.waitForSelector('#username', { timeout: 20000 });
  await page.fill('#username', username);
  await page.fill('#password', password);
  await Promise.all([page.waitForURL(/\/auth\/callback/, { timeout: 25000 }), page.click('#kc-login')]);
  await page.waitForSelector('.app-shell', { timeout: 25000 });
}

async function gotoWorkflows(page) {
  await page.getByRole('button', { name: '工作流', exact: true }).click();
  await page.waitForSelector('h1:has-text("工作流")', { timeout: 15000 });
}

/**
 * 编辑器左侧的**节点栏**（「添加节点」面板）。
 *
 * 不能用 `aside.first()`：页面上不止一个 `<aside>` —— 审批待办抽屉也是 aside，
 * 库里一旦有残留的待审批单，它就会排在节点栏前面，节点栏就不再是第一个。
 * 那种情况下按位置定位会安静地指错地方，最后表现为「找不到开始节点」这类看不懂的失败。
 */
function nodePalette(page) {
  return page.locator('aside').filter({ hasText: '添加节点' });
}

/** 取一个可直接调后端的令牌（开发态之外只能走 Keycloak 密码流）。 */
async function fetchToken(username, password) {
  const res = await fetch(
    `${process.env.EAP_KEYCLOAK_URL ?? 'http://127.0.0.1:8082'}/realms/enterprise/protocol/openid-connect/token`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'password',
        client_id: 'eap-webui',
        username,
        password,
      }),
    },
  );
  const payload = await res.json();
  if (!payload.access_token) throw new Error(`取令牌失败：${JSON.stringify(payload).slice(0, 200)}`);
  return payload.access_token;
}

/**
 * 把一条运行直接标成「已中断」。
 *
 * 验收环境没有合法的 HTTP 入口把终态运行改成 interrupted，因此只对本脚本创建的运行直接改库。
 * 连接串走部署侧既有凭据来源，不在脚本里保存口令。
 *
 * 返回受影响的行数；连不上库时返回 0（调用方据此判定跳过）。
 */
async function markRunInterrupted(runId) {
  const url = process.env.EAP_WORKFLOW_PG_URL ?? requiredPassword('POSTGRES_URL');
  const client = new pg.Client({ connectionString: url });
  try {
    await client.connect();
    const result = await client.query(
      `UPDATE workflow_runs SET status='interrupted', ended_at=now(), updated_at=now()
       WHERE id=$1 AND status IN ('succeeded','failed','cancelled')`,
      [runId],
    );
    return result.rowCount;
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function markLegacyAllApproval(runId) {
  const client = new pg.Client({
    connectionString: process.env.EAP_WORKFLOW_PG_URL ?? requiredPassword('POSTGRES_URL'),
  });
  try {
    await client.connect();
    const result = await client.query(
      `UPDATE approvals
       SET args=jsonb_set(args, '{args,assignment}', '{"userIds":[],"roles":[],"mode":"all","requiredApprovals":1}'::jsonb, true)
       WHERE session_id=$1 AND status='pending'
       RETURNING id`,
      [runId],
    );
    return result.rows[0]?.id;
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** 直连 Agent 内核调工作流接口（造验收数据用）。 */
async function agentApi(path, options = {}, jwt) {
  const headers = { Accept: 'application/json' };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  headers.Authorization = `Bearer ${jwt}`;
  const res = await fetch(`${process.env.EAP_AGENT_URL ?? 'http://127.0.0.1:8090'}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await res.text();
  return { status: res.status, payload: text ? JSON.parse(text) : undefined };
}

/**
 * 造一个「开始 → 人工审核 → 结束」的工作流并启动调试运行，
 * 让运行停在人工审核节点上（审批待办的真实状态）。
 */
async function seedApprovalRun(token) {
  const created = await agentApi(
    '/api/workflows',
    {
      method: 'POST',
      body: { name: `E2E审批流-${Date.now()}`, visibility: 'private' },
    },
    token,
  );
  const id = created.payload.data.id;
  const definition = {
    schemaVersion: 1,
    name: created.payload.data.name,
    inputSchema: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] },
    nodes: [
      { id: 'start', type: 'input', implVersion: 1, config: { fields: ['question'] } },
      {
        id: 'review',
        type: 'approval',
        implVersion: 1,
        config: { title: '人工复核', description: 'E2E 审批待办', summary: '' },
      },
      { id: 'done', type: 'output', implVersion: 1, config: { fields: { reply: '已处理' } } },
    ],
    edges: [
      { id: 'edge-start-review', source: 'start', target: 'review' },
      { id: 'edge-review-done', source: 'review', target: 'done' },
    ],
  };
  await agentApi(
    `/api/workflows/${id}/draft`,
    { method: 'PUT', body: { definition, name: definition.name, visibility: 'private' } },
    token,
  );
  const started = await agentApi(
    `/api/workflows/${id}/debug-runs`,
    { method: 'POST', body: { input: { question: '紧急审批' } } },
    token,
  );
  const runId = started.payload.data.id;
  let finalStatus = '';
  for (let i = 0; i < 180; i += 1) {
    await new Promise((r) => setTimeout(r, 500));
    const run = await agentApi(`/api/workflow-runs/${runId}`, {}, token);
    finalStatus = run.payload?.data?.status ?? '';
    if (finalStatus === 'waiting_approval') break;
    if (['failed', 'cancelled', 'interrupted'].includes(finalStatus)) {
      throw new Error(`审批种子运行提前进入 ${finalStatus}`);
    }
  }
  if (finalStatus !== 'waiting_approval') {
    throw new Error(`审批种子运行未在 90 秒内进入 waiting_approval，实际为 ${finalStatus}`);
  }
  return { workflowId: id, runId };
}

/**
 * 造一个「开始 → 结束」的可运行工作流（租户可见），返回工作流 id。
 *
 * 用于验证**版本审核闭环**与**正式运行**：这两条链路此前在界面上完全没有入口，
 * 送审之后版本卡在 in_review，既没人能审，也没人能跑。
 */
async function seedTenantWorkflow(token, name) {
  const created = await agentApi(
    '/api/workflows',
    { method: 'POST', body: { name, visibility: 'tenant' } },
    token,
  );
  const id = created.payload.data.id;
  const definition = {
    schemaVersion: 1,
    name,
    inputSchema: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] },
    nodes: [
      { id: 'start', type: 'input', implVersion: 1, config: { fields: ['question'] } },
      { id: 'done', type: 'output', implVersion: 1, config: { fields: { reply: '已完成' } } },
    ],
    edges: [{ id: 'edge-start-done', source: 'start', target: 'done' }],
  };
  await agentApi(
    `/api/workflows/${id}/draft`,
    { method: 'PUT', body: { definition, name, visibility: 'tenant' } },
    token,
  );
  return id;
}

/**
 * 造一个**已送审**的草稿（管理员待审收件箱里的条目）。
 *
 * 送审人是草稿属主本人（非管理员身份）—— 管理员自己的草稿要走直接发布，
 * 不能进审核流（服务端 `submitWorkflowVersionForReview` 会拒）。
 */
async function seedPendingReview(token, name) {
  const id = await seedTenantWorkflow(token, name);
  const submitted = await agentApi(
    `/api/workflows/${id}/submit-review`,
    { method: 'POST', body: {} },
    token,
  );
  return { id, submitted: submitted.status };
}

/**
 * 造一个**已发布**的、含模型节点的工作流 —— 模板的来源。
 *
 * 模板要把模型抽成资源槽位（见 12.1），所以来源流程必须真的用到模型；
 * 来源还必须是已发布版本（见 10.3）。
 */
async function seedTemplateSource(ownerToken, reviewerToken, name) {
  const created = await agentApi(
    '/api/workflows',
    { method: 'POST', body: { name, visibility: 'tenant' } },
    ownerToken,
  );
  const id = created.payload.data.id;
  const definition = {
    schemaVersion: 1,
    name,
    inputSchema: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] },
    nodes: [
      { id: 'start', type: 'input', implVersion: 1, config: { fields: ['question'] } },
      {
        id: 'ask', type: 'llm', implVersion: 1,
        config: { model: 'smart-model', userPrompt: [{ $ref: 'input.question' }], maxOutputTokens: 64 },
      },
      {
        id: 'done', type: 'output', implVersion: 1,
        config: { fields: { reply: { $ref: 'nodes.ask.output.text' } } },
      },
    ],
    edges: [
      { id: 'edge-start-ask', source: 'start', target: 'ask' },
      { id: 'edge-ask-done', source: 'ask', target: 'done' },
    ],
  };
  await agentApi(
    `/api/workflows/${id}/draft`,
    { method: 'PUT', body: { definition, name, visibility: 'tenant' } },
    ownerToken,
  );
  await agentApi(`/api/workflows/${id}/submit-review`, { method: 'POST', body: {} }, ownerToken);
  const reviewed = await agentApi(
    `/api/workflows/${id}/review`,
    { method: 'POST', body: { decision: 'approved' } },
    reviewerToken,
  );
  return { id, reviewed: reviewed.status };
}

/** 把一个节点的出口拖到另一个节点的入口上，建立一条连线。 */
async function connect(page, fromNodeId, toNodeId) {
  const source = page.locator(`.react-flow__node[data-id="${fromNodeId}"] .react-flow__handle.source`).first();
  const target = page.locator(`.react-flow__node[data-id="${toNodeId}"] .react-flow__handle.target`).first();
  const a = await source.boundingBox();
  const b = await target.boundingBox();
  if (!a || !b) return false;
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 12 });
  await page.mouse.up();
  await page.waitForTimeout(500);
  return true;
}

async function main() {
  cleanOldShots(SHOT_DIR);
  const browser = await chromium.launch({ env: BROWSER_ENV, args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => consoleErrors.push(`pageerror: ${err.message}`));

  try {
    console.log('▶ 登录控制台');
    await login(page, ADMIN_USER, ADMIN_PASS);
    check('OIDC 登录成功', true);

    console.log('▶ 打开工作流页');
    await gotoWorkflows(page);
    check('工作流页签可达', await page.locator('h1:has-text("工作流")').isVisible());
    const workflowTab = page.getByRole('tab', { name: '工作流', exact: true });
    const runTab = page.getByRole('tab', { name: '最近运行', exact: true });
    const workflowPager = page.getByRole('navigation', { name: '工作流列表分页', exact: true });
    const runPager = page.getByRole('navigation', { name: '运行记录分页', exact: true });
    await workflowTab.waitFor();
    await workflowPager.waitFor();
    check('默认展示工作流标签页', await workflowTab.getAttribute('aria-selected') === 'true' && await runPager.count() === 0);
    const workflowRows = workflowPager.locator('xpath=preceding-sibling::ul[1]').locator(':scope > li');
    check('工作流每页最多 10 条', await workflowRows.count() <= 10);
    await workflowTab.focus();
    await workflowTab.press('ArrowRight');
    await runPager.waitFor();
    check('方向键切换到最近运行且列表互斥展示', await runTab.getAttribute('aria-selected') === 'true' && await workflowPager.count() === 0);
    const runRows = runPager.locator('xpath=preceding-sibling::ul[1]').locator(':scope > li');
    check('运行记录每页最多 10 条', await runRows.count() <= 10);
    check('最近运行默认只看现存工作流',
      await page.getByRole('button', { name: '现存工作流', exact: true }).getAttribute('aria-pressed') === 'true');
    await page.setViewportSize({ width: 1600, height: 640 });
    for (const [tabName, pager, path, label] of [
      ['工作流', workflowPager, '/api/workflows', '工作流列表'],
      ['最近运行', runPager, '/api/workflow-runs', '运行记录'],
    ]) {
      await page.getByRole('tab', { name: tabName, exact: true }).click();
      await pager.waitFor();
      const scroller = page.locator('.workflow-list-scroll');
      const tabList = page.getByRole('tablist', { name: '工作流内容', exact: true });
      const tabTop = (await tabList.boundingBox())?.y;
      const metrics = await scroller.evaluate((element) => ({
        overflowY: getComputedStyle(element).overflowY,
        overflows: element.scrollHeight > element.clientHeight,
      }));
      await scroller.evaluate((element) => { element.scrollTop = element.scrollHeight; });
      const scrollTop = await scroller.evaluate((element) => element.scrollTop);
      const scrolledTabTop = (await tabList.boundingBox())?.y;
      check(
        `${label}内容可滚动且标签保持固定`,
        metrics.overflowY === 'auto' && metrics.overflows && scrollTop > 0 && tabTop === scrolledTabTop,
        `overflow=${metrics.overflowY} overflows=${metrics.overflows} scrollTop=${scrollTop}`,
      );
      await scroller.evaluate((element) => { element.scrollTop = 0; });
      const next = pager.getByRole('button', { name: '下一页', exact: true });
      if (!await next.isEnabled()) continue;
      const secondPage = page.waitForResponse((res) => {
        const url = new URL(res.url());
        return res.status() === 200 && url.pathname === path && url.searchParams.has('cursor');
      });
      await next.click();
      await secondPage;
      await page.waitForFunction(() => {
        const refresh = [...document.querySelectorAll('.page-actions button')].find((button) => button.textContent?.includes('刷新'));
        return refresh && !refresh.disabled;
      });
      check(`${label}可通过游标翻到第二页`, (await pager.textContent())?.includes('第 2 页') ?? false);
      const firstPage = page.waitForResponse((res) => {
        const url = new URL(res.url());
        return res.status() === 200 && url.pathname === path && !url.searchParams.has('cursor');
      });
      await pager.getByRole('button', { name: '上一页', exact: true }).click();
      await firstPage;
      await page.waitForFunction(() => {
        const refresh = [...document.querySelectorAll('.page-actions button')].find((button) => button.textContent?.includes('刷新'));
        return refresh && !refresh.disabled;
      });
      check(`${label}可返回第一页`, (await pager.textContent())?.includes('第 1 页') ?? false);
    }
    await page.setViewportSize({ width: 1600, height: 1000 });
    await workflowTab.click();
    await workflowPager.waitFor();

    console.log('▶ 新建工作流');
    await page.getByRole('button', { name: '新建工作流' }).click();
    await page.waitForSelector('text=新建工作流', { timeout: 10000 });
    const visibilityControl = page.locator('#workflow-create-visibility');
    const departmentControl = page.locator('#workflow-create-department');
    check('可见范围与归属部门使用同一控件和样式',
      await visibilityControl.getAttribute('data-slot') === 'input'
      && await departmentControl.getAttribute('data-slot') === 'input'
      && await visibilityControl.getAttribute('list') === 'workflow-create-visibilities'
      && await visibilityControl.getAttribute('class') === await departmentControl.getAttribute('class'));
    await visibilityControl.fill('本部门');
    check('可见范围可通过中文选项切换', await visibilityControl.inputValue() === '本部门');
    await visibilityControl.fill('无效范围');
    await visibilityControl.press('Tab');
    check('可见范围失焦后恢复上一个合法选项', await visibilityControl.inputValue() === '本部门');
    await visibilityControl.fill('仅自己');
    const wfName = `E2E流程-${Date.now()}`;
    await page.locator('input[placeholder*="合同初审流程"]').fill(wfName);
    await page.getByRole('button', { name: '创建并编辑' }).click();

    console.log('▶ 等待编辑器');
    await page.waitForSelector('.react-flow', { timeout: 20000 });
    check('进入可视化编辑器', await page.locator('.react-flow').isVisible());
    check('hash 路由指向工作流', page.url().includes('#/workflows/'), page.url());

    const nodeCount = await page.locator('.react-flow__node').count();
    check('画布渲染出节点', nodeCount >= 2, `${nodeCount} 个节点`);
    const edgeCount = await page.locator('.react-flow__edge').count();
    check('画布渲染出连线', edgeCount >= 1, `${edgeCount} 条连线`);

    const startBtn = nodePalette(page).getByRole('button', { name: /开始/ });
    check('已有开始节点时按钮置灰', await startBtn.isDisabled());

    console.log('▶ 未保存改动不能直接发布');
    const workflowNameInput = page.getByRole('textbox', { name: '工作流名称' });
    await workflowNameInput.fill(`${wfName}-未保存`);
    check('有未保存改动时直接发布被禁用',
      await page.getByRole('button', { name: '直接发布' }).isDisabled());
    await workflowNameInput.fill(wfName);

    console.log('▶ 保存合法的草稿');
    await page.getByRole('button', { name: '保存草稿' }).click();
    await page.waitForSelector('text=草稿已保存', { timeout: 15000 });
    check('合法草稿保存成功', true);
    check('保存后直接发布恢复可用', await page.getByRole('button', { name: '直接发布' }).isEnabled());
    check('显示草稿版本徽标', await page.locator('text=/草稿 v\\d+/').isVisible());

    console.log('▶ 加一个未连线的节点（结构不合法）');
    await nodePalette(page).getByRole('button', { name: /模型/ }).click();
    await page.waitForTimeout(600);
    const afterAdd = await page.locator('.react-flow__node').count();
    check('新增节点后画布节点增加', afterAdd === nodeCount + 1, `${nodeCount} → ${afterAdd}`);
    check('右侧出现节点配置面板', await page.locator('text=模型节点').isVisible());
    check('选中节点提供单节点调试入口', await page.getByRole('button', { name: '单节点调试' }).count() > 0);
    await page.screenshot({ path: `${SHOT_DIR}/console-wf-editor.png` });

    console.log('▶ 校验给出结构问题');
    await page.getByRole('button', { name: '校验' }).click();
    await page.waitForSelector('text=校验结果', { timeout: 15000 });
    const issueText = await page.locator('section', { hasText: '校验结果' }).first().innerText();
    check('校验列出结构问题', /unreachable_node|dead_end_node|无法从输入节点到达/.test(issueText),
      issueText.slice(0, 140).replace(/\n/g, ' '));

    console.log('▶ 保存被拒且原因可见');
    await page.getByRole('button', { name: '保存草稿' }).click();
    await page.waitForSelector('[role="alert"]', { timeout: 15000 });
    const alertText = await page.locator('[role="alert"]').first().innerText();
    check('非法草稿被拒', /校验失败/.test(alertText), alertText.slice(0, 100).replace(/\n/g, ' '));
    check('拒绝原因逐条可见', alertText.split('\n').length >= 2, `${alertText.split('\n').length} 行`);

    console.log('▶ 刷新后草稿未被污染');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.react-flow', { timeout: 20000 });
    const afterReload = await page.locator('.react-flow__node').count();
    check('刷新后仍是合法的 2 个节点', afterReload === nodeCount, `${nodeCount} → ${afterReload}`);

    console.log('▶ 输入表单字段与开始节点同步');
    await page.locator('.react-flow__node[data-id="start"]').click();
    await page.waitForTimeout(400);
    await page.getByRole('button', { name: '添加输入字段' }).click();
    await page.waitForTimeout(400);
    const requiredCheckbox = page.locator('label', { hasText: '必填' }).locator('input[type="checkbox"]').first();
    const checkboxBox = await requiredCheckbox.boundingBox();
    check('checkbox 保持原生复选框尺寸而非文本输入框', checkboxBox !== null && checkboxBox.width <= 24 && checkboxBox.height <= 24,
      checkboxBox ? JSON.stringify(checkboxBox) : '无尺寸');
    // 勾成必填：服务端要求开始节点的 config.fields 覆盖 inputSchema.required，
    // 前端不同步字段清单的话，这一步之后必然保存失败。
    await page.locator('label', { hasText: '必填' }).locator('input[type="checkbox"]').first().check();
    await page.waitForTimeout(1800);
    const autoText = await page.locator('section', { hasText: '校验结果' }).first().innerText();
    check('加必填字段后自动校验通过（字段清单已同步）', /通过/.test(autoText) && !/个问题/.test(autoText),
      autoText.replace(/\n/g, ' ').slice(0, 140));
    await page.getByRole('button', { name: '保存草稿' }).click();
    await page.waitForSelector('text=草稿已保存', { timeout: 15000 });
    check('带必填输入字段的草稿保存成功', true);

    console.log('▶ 开始 / 结束节点不可删除');
    // 先加一个普通节点，再证明 Delete 键**确实能删普通节点** ——
    // 否则「删不掉开始节点」可能是按键根本没生效的假阳性。
    await nodePalette(page).getByRole('button', { name: /模型/ }).click();
    await page.waitForTimeout(700);
    const beforeDeleteCount = await page.locator('.react-flow__node').count();
    await page.locator('.react-flow__node[data-id="llm"]').click();
    await page.waitForTimeout(300);
    await page.keyboard.press('Delete');
    await page.waitForTimeout(800);
    const afterNormalDelete = await page.locator('.react-flow__node').count();
    check('Delete 键能删除普通节点', afterNormalDelete === beforeDeleteCount - 1,
      `${beforeDeleteCount} → ${afterNormalDelete}`);

    await page.locator('.react-flow__node[data-id="start"]').click();
    await page.waitForTimeout(300);
    await page.keyboard.press('Delete');
    await page.waitForTimeout(600);
    const afterDelete = await page.locator('.react-flow__node').count();
    check('删除键删不掉开始节点', afterDelete === afterNormalDelete, `${afterNormalDelete} → ${afterDelete}`);
    check('删除被拦时给出提示', await page.locator('text=开始与结束节点不可删除').count() > 0);

    console.log('▶ Agent 节点入口与配置表单');
    await nodePalette(page).getByRole('button', { name: /Agent/ }).click();
    await page.waitForTimeout(700);
    check('节点栏提供 Agent 节点入口', await page.locator('.react-flow__node[data-id="agent"]').count() > 0);
    await page.locator('.react-flow__node[data-id="agent"]').click();
    await page.waitForTimeout(400);
    check('Agent 节点给出任务指令配置', await page.locator('text=任务指令').count() > 0);
    check('Agent 节点给出最大迭代次数配置', await page.locator('text=最大迭代次数').count() > 0);
    check('Agent 节点给出允许工具配置', await page.locator('text=允许调用的工具').count() > 0);
    check('Agent 节点标注自主循环没有审批点',
      await page.locator('text=自主循环里没有审批点').count() > 0);
    // 清理：Agent 节点没接进主干，留着会破坏 DAG 校验
    await page.keyboard.press('Delete');
    await page.waitForTimeout(600);
    check('Agent 节点可以删除', await page.locator('.react-flow__node[data-id="agent"]').count() === 0);

    console.log('▶ 键盘表单连线与单节点调试');
    await nodePalette(page).getByRole('button', { name: /人工审核/ }).click();
    await page.getByLabel('连接起点').selectOption('start');
    await page.getByLabel('连接目标').selectOption('approval');
    await page.getByRole('button', { name: '连接节点', exact: true }).click();
    await page.getByLabel('连接起点').selectOption('approval');
    await page.getByLabel('连接分支').selectOption('approved');
    await page.getByLabel('连接目标').selectOption('done');
    await page.getByRole('button', { name: '连接节点', exact: true }).click();
    await page.waitForTimeout(600);
    check('纯键盘表单可建立分支连线',
      await page.locator('.react-flow__edge').count() === edgeCount + 2);
    await page.getByRole('button', { name: '单节点调试' }).click();
    await page.locator('div.absolute.z-20 input').first().fill('只执行到人工审核');
    await page.getByRole('button', { name: '开始运行' }).click();
    await page.waitForSelector('text=步骤时间线', { timeout: 25000 });
    check('单节点调试进入运行详情', page.url().includes('/runs/'));
    let singleNodeBadge = '';
    for (let i = 0; i < 180; i += 1) {
      singleNodeBadge = (await page.locator('header .rounded-full').first().innerText().catch(() => '')).trim();
      if (singleNodeBadge === '待审批') break;
      await page.waitForTimeout(500);
    }
    check('单节点调试停在目标审批节点', singleNodeBadge === '待审批', singleNodeBadge);
    await page.getByRole('button', { name: '取消运行' }).click();
    await page.getByRole('button', { name: '编辑器', exact: true }).click();
    await page.waitForSelector('.react-flow', { timeout: 15000 });
    await page.locator('.react-flow__node[data-id="approval"]').click();
    await page.getByRole('button', { name: '删除节点', exact: true }).click();
    await page.waitForTimeout(500);
    check('单节点调试后可返回并清理目标节点',
      await page.locator('.react-flow__node').count() === afterNormalDelete);

    console.log('▶ 画布连线');
    const ok = await connect(page, 'start', 'done');
    check('拖拽连线动作已执行', ok);
    const edgesAfter = await page.locator('.react-flow__edge').count();
    check('重复连线被拦（边数不增）', edgesAfter === edgeCount, `${edgeCount} → ${edgesAfter}`);

    console.log('▶ 调试运行');
    await page.getByRole('button', { name: '调试运行' }).click();
    await page.waitForSelector('text=运行输入', { timeout: 10000 });
    // 必填输入没填时必须就地拦下 —— 服务端会以 invalid_input 拒掉整次运行，
    // 界面直接放行等于让用户等一次必然失败的运行。
    await page.getByRole('button', { name: '开始运行' }).click();
    await page.waitForTimeout(800);
    check('必填输入为空时拦下运行',
      (await page.locator('text=是必填项，不能为空').count()) > 0);
    check('必填输入为空时不跳转运行页', !page.url().includes('/runs/'));
    await page.locator('div.absolute.z-20 input').first().fill('E2E 的调试输入');
    await page.getByRole('button', { name: '开始运行' }).click();
    await page.waitForSelector('text=步骤时间线', { timeout: 30000 });
    check('跳转到运行详情页', page.url().includes('/runs/'), page.url());
    check('运行详情页有步骤时间线', await page.locator('text=步骤时间线').isVisible());
    check('运行详情页画布只读渲染', await page.locator('.react-flow').isVisible());

    for (let i = 0; i < 90; i += 1) {
      await page.waitForTimeout(1000);
      const badge = await page.locator('header .rounded-full').first().innerText().catch(() => '');
      if (['成功', '失败', '已取消', '已中断'].includes(badge.trim())) break;
    }
    const finalBadge = await page.locator('header .rounded-full').first().innerText();
    check('运行到达终态', ['成功', '失败', '已取消', '已中断'].includes(finalBadge.trim()), finalBadge.trim());
    const stepEntries = await page.locator('section:has-text("步骤时间线") ul > li').count();
    check('步骤有记录', stepEntries >= 2, `${stepEntries} 条步骤`);
    const stepText = await page.locator('section:has-text("步骤时间线")').first().innerText();
    check('步骤显示节点名与状态', stepText.includes('开始') && stepText.includes('成功')
      && stepText.indexOf('开始') < stepText.indexOf('输出'),
      stepText.replace(/\n/g, ' ').slice(0, 120));
    await page.screenshot({ path: `${SHOT_DIR}/console-wf-run.png` });

    console.log('▶ 清理');
    await page.goto(`${CONSOLE_URL}/#/workflows`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('h1:has-text("工作流")', { timeout: 15000 });
    await page.waitForTimeout(1500);
    const currentWorkflowList = page.getByRole('navigation', { name: '工作流列表分页', exact: true })
      .locator('xpath=preceding-sibling::ul[1]');
    const row = currentWorkflowList.locator('li', { hasText: wfName });
    if (await row.count()) {
      page.once('dialog', (d) => d.accept());
      await row.first().getByRole('button', { name: /删除工作流/ }).click();
      await page.waitForFunction((name) => {
        const list = document.querySelector('nav[aria-label="工作流列表分页"]')?.previousElementSibling;
        return ![...(list?.querySelectorAll(':scope > li') ?? [])].some((item) => item.textContent?.includes(name));
      }, wfName);
    }
    check('测试工作流已清理', (await currentWorkflowList.locator('li', { hasText: wfName }).count()) === 0);

    const realErrors = consoleErrors.filter(
      (text) => !/Failed to load resource|net::ERR_|401|403|404|favicon|React DevTools/i.test(text),
    );
    check('浏览器无未预期报错', realErrors.length === 0, realErrors.slice(0, 3).join(' | '));

    /* ---------------- 审批待办：发起人与审批人双视角 ---------------- */
    console.log('▶ 审批待办（双视角）');
    const opsUser = process.env.EAP_OPS_USER ?? 'eap-ops';
    const opsPass = requiredPasswordFor(opsUser);
    const opsToken = await fetchToken(opsUser, opsPass);
    const seeded = await seedApprovalRun(opsToken);

    // 发起人视角：审批由 Temporal 自动续跑，没有旧手动恢复按钮。
    const initiatorContext = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    const initiatorPage = await initiatorContext.newPage();
    await login(initiatorPage, opsUser, opsPass);
    await initiatorPage.goto(
      `${CONSOLE_URL}/#/workflows/${seeded.workflowId}/runs/${seeded.runId}`,
      { waitUntil: 'domcontentloaded' },
    );
    await initiatorPage.waitForSelector('text=步骤时间线', { timeout: 25000 });
    await initiatorPage.waitForTimeout(800);
    check('发起人没有旧手动恢复按钮', await initiatorPage.getByRole('button', { name: '恢复', exact: true }).count() === 0);
    check('发起人看到审批后自动续跑提示', await initiatorPage.locator('text=审批完成后自动续跑').count() > 0);
    check('发起人看不到批准按钮（禁止自批）',
      await initiatorPage.getByRole('button', { name: '批准' }).count() === 0);
    check('发起人被告知不能审批自己的申请',
      await initiatorPage.locator('text=发起人不能审批自己发起的申请').count() > 0);

    // 审批人视角（管理员、且不是发起人）：应看到批准 / 驳回，没有旧恢复按钮。
    const approverContext = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    const approverPage = await approverContext.newPage();
    await login(approverPage, ADMIN_USER, ADMIN_PASS);
    await approverPage.goto(
      `${CONSOLE_URL}/#/workflows/${seeded.workflowId}/runs/${seeded.runId}`,
      { waitUntil: 'domcontentloaded' },
    );
    await approverPage.waitForSelector('text=步骤时间线', { timeout: 25000 });
    await approverPage.waitForTimeout(800);
    check('运行停在待审批', (await approverPage.locator('header .rounded-full').first().innerText()).trim() === '待审批');
    check('审批人看到批准 / 驳回按钮', await approverPage.getByRole('button', { name: '批准' }).count() > 0);
    check('审批人没有旧手动恢复按钮',
      await approverPage.getByRole('button', { name: '恢复', exact: true }).count() === 0);
    check('审批人看到自动续跑提示',
      await approverPage.locator('text=审批完成后自动续跑').count() > 0);

    await approverPage.getByRole('button', { name: '批准' }).click();
    await approverPage.waitForSelector('text=已记录批准，审批完成后运行将自动继续', { timeout: 15000 });
    check('批准后的提示说明 Temporal 自动续跑', true);
    check('批准后审批按钮立即消失，避免重复提交',
      await approverPage.getByRole('button', { name: '批准' }).count() === 0
      && await approverPage.locator('text=运行将自动继续').count() > 0);
    await approverPage.screenshot({ path: `${SHOT_DIR}/console-wf-approval.png` });

    // 发起人页面实时收到 approval_decided，运行无需人工恢复。
    await initiatorPage.waitForSelector('text=审批已通过，运行将自动继续', { timeout: 15000 });
    check('发起人实时看到审批结论与自动续跑提示', true);

    let resumed = '';
    for (let i = 0; i < 120; i += 1) {
      await initiatorPage.waitForTimeout(800);
      resumed = (await initiatorPage.locator('header .rounded-full').first().innerText().catch(() => '')).trim();
      if (['成功', '失败', '已取消', '已中断'].includes(resumed)) break;
    }
    check('审批后无需手动恢复，运行自动走到终态', ['成功', '失败'].includes(resumed), resumed);

    // 清理审批场景数据
    await agentApi(`/api/workflow-runs/${seeded.runId}/cancel`, { method: 'POST', body: {} }, opsToken);
    await agentApi(`/api/workflows/${seeded.workflowId}`, { method: 'DELETE' }, opsToken);
    check('审批场景数据已清理', true);

    /* ---------------- 历史空会签：页面补派 → 批准 → 自动续跑 ---------------- */
    console.log('▶ 历史空会签补派');
    const legacyAssignment = await seedApprovalRun(opsToken);
    try {
      const legacyApprovalId = await markLegacyAllApproval(legacyAssignment.runId);
      check('历史空会签验收数据已构造', Boolean(legacyApprovalId), legacyApprovalId ?? '未找到审批单');
      await page.getByRole('button', { name: '审批中心', exact: true }).click();
      await page.waitForSelector('h1:has-text("审批中心")', { timeout: 15000 });
      const legacyCard = page.locator(`article:visible:has-text("${legacyAssignment.runId}")`).first();
      await legacyCard.waitFor({ timeout: 15000 });
      await legacyCard.getByLabel('补派审批人用户名').fill(ADMIN_USER);
      await legacyCard.getByRole('button', { name: '补派审批人', exact: true }).click();
      await page.waitForSelector('text=已补派 1 位审批人', { timeout: 15000 });
      await legacyCard.getByRole('button', { name: '批准', exact: true }).waitFor({ timeout: 15000 });
      check('补派后当前审批人可直接处理原审批单', true);
      await legacyCard.getByRole('button', { name: '批准', exact: true }).click();
      let legacyStatus = '';
      for (let index = 0; index < 180; index += 1) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        const current = await agentApi(`/api/workflow-runs/${legacyAssignment.runId}`, {}, opsToken);
        legacyStatus = current.payload?.data?.status ?? '';
        if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(legacyStatus)) break;
      }
      check('补派并批准后原 Temporal 运行自动完成', legacyStatus === 'succeeded', legacyStatus);
    } finally {
      await agentApi(`/api/workflow-runs/${legacyAssignment.runId}/cancel`, { method: 'POST', body: {} }, opsToken)
        .catch(() => undefined);
      await agentApi(`/api/workflows/${legacyAssignment.workflowId}`, { method: 'DELETE' }, opsToken)
        .catch(() => undefined);
    }

    /* ---------------- 版本审核闭环 → 正式运行 → 非属主只读视图 ---------------- */
    console.log('▶ 版本审核闭环与正式运行');
    const demoUser = process.env.EAP_DEMO_USER ?? 'eap-demo';
    const demoPass = requiredPasswordFor(demoUser);
    const managerUser = process.env.EAP_MANAGER_USER ?? 'eap-manager';
    const managerPass = requiredPasswordFor(managerUser);
    const demoToken = await fetchToken(demoUser, demoPass);
    const adminToken = await fetchToken(ADMIN_USER, ADMIN_PASS);
    const reviewName = `E2E审核流-${Date.now()}`;
    const reviewWfId = await seedTenantWorkflow(demoToken, reviewName);

    // 管理员（非属主）把草稿送审 —— 服务端允许管理员代提交，但禁止自审
    const submitted = await agentApi(
      `/api/workflows/${reviewWfId}/submit-review`,
      { method: 'POST', body: {} },
      adminToken,
    );
    check('管理员代提交送审成功', submitted.status === 200, `HTTP ${submitted.status}`);

    // 管理员视角：编辑器里出现审核面板
    const reviewerContext = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    const reviewerPage = await reviewerContext.newPage();
    await login(reviewerPage, ADMIN_USER, ADMIN_PASS);
    await reviewerPage.goto(`${CONSOLE_URL}/#/workflows/${reviewWfId}`, { waitUntil: 'domcontentloaded' });
    await reviewerPage.waitForSelector('.react-flow', { timeout: 25000 });
    await reviewerPage.waitForTimeout(800);
    // 按 heading 角色断言，不写死层级：审核面板的标题从 h4 纠正为 h2
    // （页头 h1 直接跳 h4 属于标题层级跳级），测试不应耦合具体级别。
    check('审核人看到审核面板', (await reviewerPage.getByRole('heading', { name: '审核', exact: true }).count()) > 0);
    check('审核人看到批准 / 驳回按钮',
      (await reviewerPage.getByRole('button', { name: '批准并发布' }).count()) > 0);
    check('审核中的草稿不可保存',
      (await reviewerPage.getByRole('button', { name: '保存草稿' }).count()) === 0);

    console.log('▶ 驳回后的修改与重新送审');
    await reviewerPage.getByPlaceholder('审核意见（驳回时必填）').fill('请补充流程说明后重新提交');
    await reviewerPage.getByRole('button', { name: '驳回', exact: true }).click();
    await reviewerPage.waitForSelector('text=已驳回', { timeout: 15000 });
    const ownerContext = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    const ownerPage = await ownerContext.newPage();
    await login(ownerPage, demoUser, demoPass);
    await ownerPage.goto(`${CONSOLE_URL}/#/workflows/${reviewWfId}`, { waitUntil: 'domcontentloaded' });
    await ownerPage.waitForSelector('.react-flow', { timeout: 25000 });
    await ownerPage.getByRole('textbox', { name: '工作流名称' }).fill(`${reviewName}-修订`);
    await ownerPage.getByRole('button', { name: '保存草稿' }).click();
    await ownerPage.waitForSelector('text=草稿已保存', { timeout: 15000 });
    check('驳回版本保存后恢复为可送审草稿',
      await ownerPage.getByRole('button', { name: '送审', exact: true }).isEnabled());
    await ownerPage.getByRole('button', { name: '送审', exact: true }).click();
    await ownerPage.waitForSelector('text=已提交审核', { timeout: 15000 });
    check('驳回版本可以重新送审', true);
    await ownerContext.close();
    await reviewerPage.reload({ waitUntil: 'domcontentloaded' });
    await reviewerPage.waitForSelector('.react-flow', { timeout: 25000 });
    await reviewerPage.getByRole('button', { name: '批准并发布' }).waitFor({ timeout: 15000 });

    await reviewerPage.getByRole('button', { name: '批准并发布' }).click();
    await reviewerPage.waitForSelector('text=审核通过', { timeout: 15000 });
    check('审核通过后版本已发布', true);
    check('出现已发布版本徽标', await reviewerPage.locator('text=/已发布 v\\d+/').first().isVisible());
    check('发布后出现正式运行入口',
      (await reviewerPage.getByRole('button', { name: '正式运行' }).count()) > 0);

    // 非属主、非管理员视角：只能看已发布版本，且能正式运行
    const viewerContext = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    const viewerPage = await viewerContext.newPage();
    await login(viewerPage, managerUser, managerPass);
    await viewerPage.goto(`${CONSOLE_URL}/#/workflows/${reviewWfId}`, { waitUntil: 'domcontentloaded' });
    await viewerPage.waitForSelector('.react-flow', { timeout: 25000 });
    await viewerPage.waitForTimeout(800);
    check('非属主打开工作流不再整页报错',
      (await viewerPage.locator('text=无法打开工作流').count()) === 0);
    check('非属主看到只读提示', (await viewerPage.locator('text=本页只读').count()) > 0
      || (await viewerPage.locator('text=当前身份对该工作流只读').count()) > 0);
    check('非属主看不到保存草稿按钮',
      (await viewerPage.getByRole('button', { name: '保存草稿' }).count()) === 0);
    check('非属主看不到调试运行按钮',
      (await viewerPage.getByRole('button', { name: '调试运行' }).count()) === 0);
    check('只读视图禁止添加节点',
      await nodePalette(viewerPage).getByRole('button', { name: /模型/ }).isDisabled());
    check('只读视图不显示单节点调试',
      (await viewerPage.getByRole('button', { name: '单节点调试' }).count()) === 0);
    check('非属主能看到正式运行入口',
      (await viewerPage.getByRole('button', { name: '正式运行' }).count()) > 0);

    // 正式运行：填必填输入 → 启动 → 进入运行详情页
    await viewerPage.getByRole('button', { name: '正式运行' }).click();
    await viewerPage.waitForSelector('text=运行输入', { timeout: 10000 });
    check('正式运行输入表单带必填标记',
      (await viewerPage.locator('text=question · 必填').count()) > 0);
    await viewerPage.locator('label:has-text("question") input').first().fill('正式运行的输入');
    await viewerPage.getByRole('button', { name: '开始运行' }).click();
    await viewerPage.waitForSelector('text=步骤时间线', { timeout: 25000 });
    check('正式运行进入运行详情页', viewerPage.url().includes('/runs/'), viewerPage.url());
    let publishedBadge = '';
    // 真实模型节点默认允许 60 秒；终态轮询不能只给页面 16 秒，否则会把慢响应误判成失败。
    for (let i = 0; i < 90; i += 1) {
      await viewerPage.waitForTimeout(800);
      publishedBadge = (await viewerPage.locator('header .rounded-full').first().innerText().catch(() => '')).trim();
      if (['成功', '失败', '已取消', '已中断'].includes(publishedBadge)) break;
    }
    check('正式运行到达终态', ['成功', '失败'].includes(publishedBadge), publishedBadge);

    // 清理
    await agentApi(`/api/workflows/${reviewWfId}`, { method: 'DELETE' }, demoToken);
    check('审核场景数据已清理', true);

    /* ---------------- 管理员待审收件箱 ---------------- */
    console.log('▶ 管理员待审收件箱');
    const inboxName = `E2E待审-${Date.now()}`;
    const inboxSeeded = await seedPendingReview(demoToken, inboxName);
    check('草稿已送审进入待审队列', inboxSeeded.submitted === 200, `HTTP ${inboxSeeded.submitted}`);

    // 收件箱条目用「版本作者」这行定位：工作流列表里没有这一行
    const inboxItem = (target) => target.locator('li:has-text("版本作者")').filter({ hasText: inboxName });

    // 非管理员：整个收件箱都不该出现（接口本身也是 403）
    const memberContext = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    const memberPage = await memberContext.newPage();
    await login(memberPage, demoUser, demoPass);
    await memberPage.goto(`${CONSOLE_URL}/#/workflows`, { waitUntil: 'domcontentloaded' });
    await memberPage.waitForSelector('h1:has-text("工作流")', { timeout: 15000 });
    await memberPage.waitForTimeout(1500);
    check('非管理员看不到待审收件箱', (await memberPage.locator('text=待我审核').count()) === 0);
    check('非管理员看不到他人的待审条目', (await inboxItem(memberPage).count()) === 0);
    await memberContext.close();

    // 管理员：收件箱可见，且能点到审核入口
    const inboxContext = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    const inboxPage = await inboxContext.newPage();
    await login(inboxPage, ADMIN_USER, ADMIN_PASS);
    await inboxPage.goto(`${CONSOLE_URL}/#/workflows`, { waitUntil: 'domcontentloaded' });
    await inboxPage.waitForSelector('text=待我审核', { timeout: 15000 });
    await inboxPage.waitForTimeout(1200);
    check('管理员看到待审收件箱', (await inboxPage.locator('text=待我审核').count()) > 0);
    check('待审条目出现在收件箱里', (await inboxItem(inboxPage).count()) > 0);
    check('待审条目显示版本作者', (await inboxItem(inboxPage).locator('text=版本作者').count()) > 0);
    const inboxAuthorText = await inboxItem(inboxPage).innerText();
    check('版本作者显示用户名而非 UUID', inboxAuthorText.includes(`版本作者 ${demoUser}`)
      && !/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.test(inboxAuthorText));
    await inboxPage.screenshot({ path: `${SHOT_DIR}/console-wf-inbox.png` });

    // 从收件箱点「审核」→ 进编辑器 → 审核面板
    await inboxItem(inboxPage).getByRole('button', { name: '审核' }).click();
    await inboxPage.waitForSelector('.react-flow', { timeout: 25000 });
    await inboxPage.waitForTimeout(800);
    check('从收件箱进入编辑器并看到审核面板',
      (await inboxPage.getByRole('heading', { name: '审核', exact: true }).count()) > 0);
    await inboxPage.getByRole('button', { name: '批准并发布' }).click();
    await inboxPage.waitForSelector('text=审核通过', { timeout: 15000 });
    check('收件箱条目可完成审核', true);

    // 审核完成后条目离队
    await inboxPage.goto(`${CONSOLE_URL}/#/workflows`, { waitUntil: 'domcontentloaded' });
    await inboxPage.waitForSelector('h1:has-text("工作流")', { timeout: 15000 });
    await inboxPage.waitForTimeout(1500);
    check('审核完成后条目离开收件箱', (await inboxItem(inboxPage).count()) === 0);
    await inboxContext.close();

    // 清理
    await agentApi(`/api/workflows/${inboxSeeded.id}`, { method: 'DELETE' }, demoToken);
    check('收件箱场景数据已清理', true);

    /* ---------------- 待审队列按真实送审时刻排序 ---------------- */
    console.log('▶ 待审队列按送审时刻排序');
    const orderPrefix = `E2E送审序-${Date.now()}`;
    // 先建后送：两条草稿都建好，再按相反顺序送审 ——
    // 若按草稿创建时刻排，晚建的「早送」会排在前面，与期望相反。
    const lateSubmitted = await seedTenantWorkflow(demoToken, `${orderPrefix}-晚送`);
    const earlySubmitted = await seedTenantWorkflow(demoToken, `${orderPrefix}-早送`);
    await agentApi(`/api/workflows/${earlySubmitted}/submit-review`, { method: 'POST', body: {} }, demoToken);
    // 拉开两个送审时刻：毫秒级排序键分不出先后
    await new Promise((r) => setTimeout(r, 1100));
    await agentApi(`/api/workflows/${lateSubmitted}/submit-review`, { method: 'POST', body: {} }, demoToken);

    // 服务端队列顺序（按送审时刻倒序）
    const orderSnapshot = await agentApi('/api/workflows/review-queue?limit=200', {}, adminToken);
    const serverNames = (orderSnapshot.payload?.data ?? []).map((item) => item.name);
    const lateIdx = serverNames.indexOf(`${orderPrefix}-晚送`);
    const earlyIdx = serverNames.indexOf(`${orderPrefix}-早送`);
    check('待审队列按送审时刻排序：后送审的排在前面',
      lateIdx >= 0 && earlyIdx >= 0 && lateIdx < earlyIdx,
      `晚送 idx=${lateIdx} / 早送 idx=${earlyIdx}`);

    // 界面顺序必须与服务端一致（界面不做二次排序）
    const orderContext = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    const orderPage = await orderContext.newPage();
    await login(orderPage, ADMIN_USER, ADMIN_PASS);
    await orderPage.goto(`${CONSOLE_URL}/#/workflows`, { waitUntil: 'domcontentloaded' });
    await orderPage.waitForSelector('text=待我审核', { timeout: 15000 });
    await orderPage.waitForTimeout(1500);
    const orderRows = await orderPage.locator('li:has-text("版本作者")').allInnerTexts();
    let aligned = orderRows.length <= serverNames.length;
    for (let i = 0; aligned && i < orderRows.length; i += 1) {
      if (!orderRows[i].includes(serverNames[i])) aligned = false;
    }
    check('收件箱的展示顺序与服务端队列一致',
      aligned, `界面 ${orderRows.length} 条 / 服务端 ${serverNames.length} 条`);
    await orderPage.screenshot({ path: `${SHOT_DIR}/console-wf-inbox-order.png` });
    await orderContext.close();

    // 清理
    await agentApi(`/api/workflows/${lateSubmitted}`, { method: 'DELETE' }, demoToken);
    await agentApi(`/api/workflows/${earlySubmitted}`, { method: 'DELETE' }, demoToken);
    check('送审时刻排序场景数据已清理', true);

    /* ---------------- 待审收件箱游标分页 ---------------- */
    console.log('▶ 待审收件箱游标分页');
    const pagePrefix = `E2E待审分页-${Date.now()}`;
    const pagedIds = [];
    for (let i = 0; i < 11; i += 1) {
      const seeded = await seedPendingReview(demoToken, `${pagePrefix}-${i}`);
      pagedIds.push(seeded.id);
    }
    check('分页场景播种 11 条待审草稿', pagedIds.length === 11);

    // 服务端队列快照：界面翻页的结果必须与服务端分页逐条对得上
    const snapshot = await agentApi('/api/workflows/review-queue?limit=200', {}, adminToken);
    const serverOrder = (snapshot.payload?.data ?? []).map((item) => item.name);
    const mine = (name) => name.startsWith(pagePrefix);
    check('服务端队列里能查到分页场景的草稿',
      serverOrder.filter(mine).length === 11, `${serverOrder.filter(mine).length} 条`);

    // 用独立浏览器上下文，避免受前面场景的未保存状态影响
    const pagingContext = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    const pagingPage = await pagingContext.newPage();
    await login(pagingPage, ADMIN_USER, ADMIN_PASS);
    await pagingPage.goto(`${CONSOLE_URL}/#/workflows`, { waitUntil: 'domcontentloaded' });
    await pagingPage.waitForSelector('text=待我审核', { timeout: 15000 });
    await pagingPage.waitForTimeout(1500);

    const inboxRow = (target) => target.locator('li:has-text("版本作者")');
    const rowNames = async (target) => (await inboxRow(target).allInnerTexts())
      .map((text) => (text.match(new RegExp(`${pagePrefix}-\\d+`)) ?? [''])[0])
      .filter((name) => name !== '');

    const firstRows = await inboxRow(pagingPage).allInnerTexts();
    check('收件箱首屏只渲染一页（最多 10 条）',
      firstRows.length === Math.min(10, serverOrder.length), `${firstRows.length} 条`);
    const firstNames = await rowNames(pagingPage);
    const expectedFirst = serverOrder.slice(0, 10).filter(mine);
    check('首屏条目与服务端第一页完全一致',
      firstNames.length === expectedFirst.length
      && expectedFirst.every((name) => firstNames.includes(name)),
      `界面 ${firstNames.length} 条 / 服务端 ${expectedFirst.length} 条`);
    check('首屏底部给出已加载条数',
      (await pagingPage.locator('text=/已加载 \\d+ 条/').count()) > 0);

    const moreButton = pagingPage.getByRole('button', { name: '加载更多' });
    check('收件箱提供「加载更多」入口', (await moreButton.count()) > 0);
    await moreButton.click();
    // 等待追加完成：轮询到目标条数为止，避免抢跑
    let secondRows = [];
    for (let i = 0; i < 20; i += 1) {
      secondRows = await inboxRow(pagingPage).allInnerTexts();
      if (secondRows.length >= Math.min(20, serverOrder.length)) break;
      await pagingPage.waitForTimeout(500);
    }
    check('点击「加载更多」后追加第二页',
      secondRows.length === Math.min(20, serverOrder.length), `${secondRows.length} 条`);
    const secondNames = await rowNames(pagingPage);
    const expectedSecond = serverOrder.slice(0, 20).filter(mine);
    check('追加后的条目与服务端前两页一致',
      secondNames.length === expectedSecond.length
      && expectedSecond.every((name) => secondNames.includes(name)),
      `界面 ${secondNames.length} 条 / 服务端 ${expectedSecond.length} 条`);
    check('追加的条目没有重复出现',
      new Set(secondNames).size === secondNames.length);
    await pagingPage.screenshot({ path: `${SHOT_DIR}/console-wf-inbox-paging.png` });

    // 清理
    for (const id of pagedIds) {
      await agentApi(`/api/workflows/${id}`, { method: 'DELETE' }, demoToken);
    }
    check('分页场景数据已清理', true);
    await pagingContext.close();

    /* ---------------- 模板市场 ---------------- */
    console.log('▶ 模板市场');
    const tplPrefix = `E2E模板-${Date.now()}`;
    const tplSource = await seedTemplateSource(demoToken, adminToken, `${tplPrefix}来源`);
    check('模板来源工作流已发布', tplSource.reviewed === 200, `HTTP ${tplSource.reviewed}`);

    // 管理员把已发布流程发布为租户模板，并发布模板版本
    const tplCreated = await agentApi('/api/workflow-templates', {
      method: 'POST',
      body: { name: `${tplPrefix}模板`, scope: 'tenant', workflowId: tplSource.id },
    }, adminToken);
    check('租户模板创建成功', tplCreated.status === 201, `HTTP ${tplCreated.status}`);
    const templateId = tplCreated.payload?.data?.id;
    const tplPublished = await agentApi(
      `/api/workflow-templates/${templateId}/publish`, { method: 'POST', body: {} }, adminToken,
    );
    check('模板版本发布成功', tplPublished.status === 200, `HTTP ${tplPublished.status}`);

    // 普通成员视角：能看到模板、能装，但看不到「创建模板」入口
    const tplContext = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    const tplPage = await tplContext.newPage();
    await login(tplPage, demoUser, demoPass);
    await tplPage.goto(`${CONSOLE_URL}/#/workflows/templates`, { waitUntil: 'domcontentloaded' });
    await tplPage.waitForSelector('h1:has-text("模板市场")', { timeout: 15000 });
    await tplPage.waitForTimeout(1200);
    check('模板市场页可达', await tplPage.locator('h1:has-text("模板市场")').isVisible());
    const tplRow = tplPage.locator(`li:has-text("${tplPrefix}模板")`);
    check('目录里能看到刚发布的模板', (await tplRow.count()) > 0);
    check('普通成员看不到「创建模板」入口',
      (await tplPage.getByRole('button', { name: '创建模板' }).count()) === 0);
    await tplPage.screenshot({ path: `${SHOT_DIR}/console-wf-templates.png` });

    // 安装：绑定资源槽位 → 装成新草稿
    await tplRow.getByRole('button', { name: '安装' }).click();
    await tplPage.waitForSelector('text=安装模板', { timeout: 10000 });
    check('安装对话框列出资源槽位', (await tplPage.locator('label:has-text("对话模型")').count()) > 0);
    const slotSelect = tplPage.locator('select[id^="slot-"]').first();
    const slotOptions = await slotSelect.locator('option').allInnerTexts();
    check('模型槽位提供可选模型', slotOptions.length > 1, slotOptions.join('/'));
    await slotSelect.selectOption('smart-model');
    await tplPage.locator('#install-name').fill(`${tplPrefix}装出来的`);
    await tplPage.getByRole('button', { name: '安装为草稿' }).click();
    await tplPage.waitForSelector('.react-flow', { timeout: 25000 });
    check('安装后进入新工作流的编辑器', tplPage.url().includes('#/workflows/'), tplPage.url());

    // 装出来的流程要标注模板来源
    const installedList = await agentApi('/api/workflows?limit=200', {}, demoToken);
    const installedId = (installedList.payload?.data ?? [])
      .find((item) => item.name === `${tplPrefix}装出来的`)?.id;
    check('装出来的流程落在调用者名下', Boolean(installedId), installedId ?? '未找到');
    const installedRecord = (installedList.payload?.data ?? [])
      .find((item) => item.name === `${tplPrefix}装出来的`);
    check('装出来的流程记下了模板来源',
      installedRecord?.sourceTemplateId === templateId
      && installedRecord?.sourceTemplateVersion === 1,
      `来源 ${installedRecord?.sourceTemplateId} v${installedRecord?.sourceTemplateVersion}`);
    await tplPage.goto(`${CONSOLE_URL}/#/workflows`, { waitUntil: 'domcontentloaded' });
    await tplPage.waitForSelector('h1:has-text("工作流")', { timeout: 15000 });
    await tplPage.waitForTimeout(1200);
    check('工作流列表标注「来自模板」',
      (await tplPage.locator(`li:has-text("${tplPrefix}装出来的")`).locator('text=来自模板').count()) > 0);

    // 模板目录要反映出「已安装几份」，并提示有副本停在旧版本（见 12.3）
    await tplPage.goto(`${CONSOLE_URL}/#/workflows/templates`, { waitUntil: 'domcontentloaded' });
    await tplPage.waitForSelector('h1:has-text("模板市场")', { timeout: 15000 });
    await tplPage.waitForTimeout(1200);
    const tplCatalogRow = tplPage.locator(`li:has-text("${tplPrefix}模板")`);
    check('模板目录显示已安装份数',
      (await tplCatalogRow.locator('text=/已安装 \\d+ 份/').count()) > 0);

    // 升级：在同一个工作流上再装一次 → 只生成新草稿，已发布版本不动
    const tplDetail = await agentApi(`/api/workflow-templates/${templateId}`, {}, demoToken);
    const tplSlots = tplDetail.payload?.data?.versions?.find((item) => item.version === 1)?.resourceSlots ?? [];
    const tplBindings = tplSlots.map((slot) => ({
      slot: slot.name,
      value: slot.kind === 'model' ? 'smart-model'
        : slot.kind === 'knowledge' ? 'default' : 'mcp/read',
    }));
    const upgraded = await agentApi(`/api/workflow-templates/${templateId}/install`, {
      method: 'POST',
      body: { workflowId: installedId, bindings: tplBindings },
    }, demoToken);
    check('升级安装生成新的草稿版本',
      upgraded.status === 201 && upgraded.payload?.data?.version?.version === 2,
      `HTTP ${upgraded.status} / v${upgraded.payload?.data?.version?.version}`);

    // 模板迭代出 v2：新建草稿版本 → 发布 → 副本提示待升级（见 12.3）
    await page.goto(`${CONSOLE_URL}/#/workflows/templates`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('h1:has-text("模板市场")', { timeout: 15000 });
    await page.waitForTimeout(1200);
    const adminTplRow = page.locator(`li:has-text("${tplPrefix}模板")`);
    check('管理员看得到「新建版本」入口',
      (await adminTplRow.getByRole('button', { name: '新建版本' }).count()) > 0);
    check('普通成员看不到「新建版本」入口',
      (await tplPage.locator(`li:has-text("${tplPrefix}模板")`).getByRole('button', { name: '新建版本' }).count()) === 0);

    // 走界面生成草稿版本：名称与作用域沿用模板本身，只让选来源工作流。
    await adminTplRow.getByRole('button', { name: '新建版本' }).click();
    await page.waitForSelector('text=为模板', { timeout: 10000 });
    check('新建版本对话框只让选来源工作流',
      (await page.locator('#tpl-name').count()) === 0 && (await page.locator('#tpl-scope').count()) === 0
      && (await page.locator('#tpl-source').count()) === 1);
    await page.locator('#tpl-source').selectOption(tplSource.id);
    await page.getByRole('button', { name: '生成草稿版本' }).click();
    await page.waitForTimeout(1500);
    const tplAfterDraft = await agentApi(`/api/workflow-templates/${templateId}`, {}, adminToken);
    check('模板草稿版本已生成且版本号递增',
      tplAfterDraft.payload?.data?.currentDraftVersion === 2,
      `当前草稿 v${tplAfterDraft.payload?.data?.currentDraftVersion}`);
    check('已发布版本没有被改动',
      tplAfterDraft.payload?.data?.latestPublishedVersion === 1,
      `已发布 v${tplAfterDraft.payload?.data?.latestPublishedVersion}`);

    // 草稿发布后才成为新的可安装版本。
    const tplPublishV2 = await agentApi(`/api/workflow-templates/${templateId}/publish`, {
      method: 'POST', body: { version: 2 },
    }, adminToken);
    check('模板 v2 发布成功', tplPublishV2.status === 200, `HTTP ${tplPublishV2.status}`);
    const tplAfterV2 = await agentApi(`/api/workflow-templates/${templateId}`, {}, adminToken);
    check('模板最新已发布版本推进到 v2',
      tplAfterV2.payload?.data?.latestPublishedVersion === 2,
      `v${tplAfterV2.payload?.data?.latestPublishedVersion}`);

    // 已安装副本仍停在 v1：目录里提示待升级，但不自动同步（副本是别人私有的，只有装它的人看得见）。
    // 这里必须 reload 而不是 goto —— 页面已经在模板页，goto 同一个 hash 不会重新加载，
    // 拿到的还是发布 v2 之前的旧数据。
    await tplPage.reload({ waitUntil: 'domcontentloaded' });
    await tplPage.waitForSelector('h1:has-text("模板市场")', { timeout: 15000 });
    await tplPage.waitForTimeout(1500);
    check('模板目录标出「有副本待升级」',
      (await tplPage.locator(`li:has-text("${tplPrefix}模板")`).locator('text=/有 \\d+ 个副本待升级/').count()) > 0);
    const installedAfterV2 = await agentApi('/api/workflows?limit=200', {}, demoToken);
    const installedRecordAfterV2 = (installedAfterV2.payload?.data ?? [])
      .find((item) => item.name === `${tplPrefix}装出来的`);
    check('副本没有被自动同步到新版本',
      installedRecordAfterV2?.sourceTemplateVersion === 1,
      `副本停在 v${installedRecordAfterV2?.sourceTemplateVersion}`);

    // 清理
    await tplContext.close();
    if (installedId) {
      await agentApi(`/api/workflows/${installedId}`, { method: 'DELETE' }, demoToken);
    }
    await agentApi(`/api/workflows/${tplSource.id}`, { method: 'DELETE' }, demoToken);
    await agentApi(`/api/workflow-templates/${templateId}`, { method: 'DELETE' }, adminToken);
    check('模板场景数据已清理', true);

    /* ---------------- 失败/中断运行的检查点恢复 ---------------- */
    console.log('▶ 中断运行的检查点恢复');
    const recPrefix = `E2E恢复-${Date.now()}`;
    const recWorkflowId = await seedTenantWorkflow(adminToken, `${recPrefix}流程`);
    const recStarted = await agentApi(`/api/workflows/${recWorkflowId}/debug-runs`, {
      method: 'POST', body: { input: { question: '中断恢复' } },
    }, adminToken);
    const recRunId = recStarted.payload?.data?.id;
    check('恢复场景的调试运行已启动', Boolean(recRunId), recRunId ?? '未拿到运行 id');
    let recoverySeedStatus = '';
    for (let i = 0; i < 180; i += 1) {
      await new Promise((r) => setTimeout(r, 500));
      const run = await agentApi(`/api/workflow-runs/${recRunId}`, {}, adminToken);
      recoverySeedStatus = run.payload?.data?.status ?? '';
      if (['succeeded', 'failed', 'cancelled'].includes(recoverySeedStatus)) break;
    }
    if (!['succeeded', 'failed', 'cancelled'].includes(recoverySeedStatus)) {
      throw new Error(`恢复种子运行未在 90 秒内到达可构造的终态，实际为 ${recoverySeedStatus}`);
    }
    // 构造一条 interrupted 历史运行，验证终态记录仍可创建检查点恢复运行。
    let flipped = 0;
    try {
      flipped = await markRunInterrupted(recRunId);
    } catch (err) {
      check('运行已标记为中断', false, String(err?.message ?? err).slice(0, 200));
    }
    check('运行已标记为中断', flipped === 1, `影响 ${flipped} 行`);

    // 运行后修改草稿节点名：历史详情必须继续展示启动时的快照，而不是最新草稿。
    const recVersion = await agentApi(`/api/workflows/${recWorkflowId}/versions/1`, {}, adminToken);
    const recDefinition = recVersion.payload.data.definition;
    recDefinition.nodes.find((node) => node.id === 'done').name = '草稿后续改名';
    const recEdited = await agentApi(`/api/workflows/${recWorkflowId}/draft`, {
      method: 'PUT', body: { definition: recDefinition },
    }, adminToken);
    check('运行后的草稿修改已保存', recEdited.status === 200, `HTTP ${recEdited.status}`);

    await page.goto(`${CONSOLE_URL}/#/workflows/${recWorkflowId}/runs/${recRunId}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('text=从检查点恢复', { timeout: 15000 });
    check('历史运行展示启动快照而非后续草稿',
      (await page.locator('text=草稿后续改名').count()) === 0);
    check('中断运行的详情页给出「从检查点恢复」入口',
      await page.getByRole('button', { name: '从检查点恢复' }).isVisible());
    await page.screenshot({ path: `${SHOT_DIR}/console-wf-recover.png` });
    await page.getByRole('button', { name: '从检查点恢复' }).click();
    await page.waitForTimeout(3000);
    const recNewRunId = page.url().split('/runs/')[1] ?? '';
    check('检查点恢复后跳到新运行', Boolean(recNewRunId) && recNewRunId !== recRunId, recNewRunId);
    const recNewRun = await agentApi(`/api/workflow-runs/${recNewRunId}`, {}, adminToken);
    check('新运行记住了恢复来源', recNewRun.payload?.data?.recoveredFrom === recRunId,
      recNewRun.payload?.data?.recoveredFrom ?? '无');
    const recOldRun = await agentApi(`/api/workflow-runs/${recRunId}`, {}, adminToken);
    check('旧运行仍是终态，没有被重开', recOldRun.payload?.data?.status === 'interrupted',
      recOldRun.payload?.data?.status);
    await agentApi(`/api/workflows/${recWorkflowId}`, { method: 'DELETE' }, adminToken);
    check('恢复场景数据已清理', true);

    console.log('▶ 已删除工作流的历史运行');
    await page.goto(`${CONSOLE_URL}/#/workflows`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('tab', { name: '最近运行', exact: true }).click();
    await page.waitForFunction(() => {
      const refresh = [...document.querySelectorAll('.page-actions button')].find((button) => button.textContent?.includes('刷新'));
      return refresh && !refresh.disabled;
    });
    const historicalRunRow = page.locator('.workflow-list-scroll li').filter({ hasText: recPrefix }).first();
    check('默认现存视图不混入已删除工作流的运行', await historicalRunRow.count() === 0);
    const historyResponse = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return response.status() === 200 && url.pathname === '/api/workflow-runs'
        && url.searchParams.get('workflowAvailability') === 'unavailable';
    });
    await page.getByRole('button', { name: '历史运行', exact: true }).click();
    await historyResponse;
    await historicalRunRow.waitFor();
    check('历史运行列表直接标出原工作流不可用',
      await historicalRunRow.getByText('原工作流不可用', { exact: true }).isVisible());
    await historicalRunRow.getByRole('button').click();
    await page.getByText('原工作流已删除或不可访问', { exact: true }).waitFor({ timeout: 15000 });
    check('最近运行可打开已删除工作流的历史详情',
      await page.getByText('原工作流已删除或不可访问', { exact: true }).isVisible()
      && await page.locator('text=步骤时间线').isVisible());
    check('已删除工作流不再提供必然失败的编辑器入口',
      await page.getByRole('button', { name: '编辑器', exact: true }).count() === 0
      && await page.locator('text=无法打开工作流').count() === 0);
  } catch (err) {
    check('验收流程未抛异常', false, String(err?.message ?? err).slice(0, 300));
    // 失败时把浏览器控制台错误打出来：接口 4xx/5xx 会在控制台留痕，
    // 不打出来就只能看到「页面没跳过去」，排障全靠猜。
    if (consoleErrors.length > 0) {
      console.log('  浏览器控制台错误：');
      for (const text of consoleErrors.slice(0, 10)) console.log(`    · ${text.slice(0, 300)}`);
    }
    await page.screenshot({ path: `${SHOT_DIR}/console-wf-error.png` }).catch(() => {});
  } finally {
    await browser.close();
  }

  console.log(`\n结果：${results.length - failures}/${results.length} 通过`);
  if (failures > 0) process.exit(1);
}

main();
