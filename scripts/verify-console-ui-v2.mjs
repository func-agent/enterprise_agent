#!/usr/bin/env node
import assert from 'node:assert/strict';
import { requiredPasswordFor } from './demo-credentials.mjs';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

/**
 * 视觉 v2 / 聊天工作台浏览器验收（不调用真实模型）。
 *
 * 覆盖：
 *   1. 默认暗色主题、登录页运行态预览卡、深浅主题切换；
 *   2. ⌘/Ctrl+K 命令面板：筛选、Enter 跳页、再跳回工作任务；
 *   3. 拦截 /ag-ui 返回完整 SSE：REASONING_MESSAGE_*、语义化 knowledge.search 工具卡、
 *      eap.token_usage、STATE_SNAPSHOT 全阶段与右侧「任务动态」面板（用量/步骤/状态）；
 *   4. 右侧面板收起/展开；
 *   5. 无控制台错误。
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONSOLE_URL = process.env.EAP_CONSOLE_URL ?? 'http://127.0.0.1:5173';
const LIB_DIR = resolve(ROOT, '.cache/chromium-libs');
if (existsSync(LIB_DIR) && !process.env.LD_LIBRARY_PATH?.includes(LIB_DIR)) {
  process.env.LD_LIBRARY_PATH = `${LIB_DIR}:${process.env.LD_LIBRARY_PATH ?? ''}`;
}
const FONT_CONFIG = resolve(ROOT, '.cache/fonts/fonts.conf');
if (existsSync(FONT_CONFIG)) process.env.FONTCONFIG_FILE = FONT_CONFIG;
const BROWSER_ENV = { ...process.env };
delete BROWSER_ENV.DISPLAY;

function snapshot(runId, phase, patch = {}) {
  const steps = patch.steps ?? [];
  const toolSteps = steps.filter((step) => step.kind === 'tool');
  return {
    runId,
    phase,
    iteration: patch.iteration ?? 1,
    startedAt: 1_000,
    updatedAt: 1_000 + (patch.elapsedMs ?? 0),
    elapsedMs: patch.elapsedMs ?? 0,
    steps,
    tools: {
      total: toolSteps.length,
      running: toolSteps.filter((step) => step.status === 'running').length,
      succeeded: toolSteps.filter((step) => step.status === 'succeeded').length,
      failed: toolSteps.filter((step) => step.status === 'failed').length,
    },
    tokens: patch.tokens ?? { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    ...(patch.model ? { model: patch.model } : {}),
    subagents: patch.subagents ?? [],
  };
}

function eventStream(input) {
  const runId = input.runId;
  const msg1 = `${runId}-msg1`;
  const msg2 = `${runId}-msg2`;
  const reasonId = `${runId}-reason`;
  const stepsRunning = [
    { id: 'reason-1-1', kind: 'reasoning', name: '思考过程', status: 'running', startedAt: 1_100, iteration: 1 },
  ];
  const stepsTool = [
    { id: 'reason-1-1', kind: 'reasoning', name: '思考过程', status: 'succeeded', startedAt: 1_100, endedAt: 1_400, iteration: 1 },
    { id: 'c1', kind: 'tool', name: 'knowledge.search', status: 'running', startedAt: 1_500, iteration: 1, detail: '{"query":"年假制度"}' },
  ];
  const stepsDone = [
    { id: 'reason-1-1', kind: 'reasoning', name: '思考过程', status: 'succeeded', startedAt: 1_100, endedAt: 1_400, iteration: 1 },
    { id: 'c1', kind: 'tool', name: 'knowledge.search', status: 'succeeded', startedAt: 1_500, endedAt: 1_900, iteration: 1, detail: '{"query":"年假制度"}' },
  ];
  const events = [
    { type: 'RUN_STARTED', threadId: input.threadId, runId },
    { type: 'CUSTOM', name: 'eap.session', value: { sessionId: input.threadId, threadId: input.threadId, runId } },
    { type: 'STATE_SNAPSHOT', snapshot: snapshot(runId, 'starting') },
    { type: 'TEXT_MESSAGE_START', messageId: msg1, role: 'assistant' },
    { type: 'STATE_SNAPSHOT', snapshot: snapshot(runId, 'thinking') },
    { type: 'REASONING_MESSAGE_START', messageId: reasonId, role: 'reasoning' },
    { type: 'REASONING_MESSAGE_CONTENT', messageId: reasonId, delta: '先检索年假制度，再给出结论。' },
    { type: 'REASONING_MESSAGE_END', messageId: reasonId },
    {
      type: 'STATE_SNAPSHOT',
      snapshot: snapshot(runId, 'reasoning', { steps: stepsRunning, elapsedMs: 100 }),
    },
    { type: 'TOOL_CALL_START', toolCallId: 'c1', toolCallName: 'knowledge.search', parentMessageId: msg1 },
    { type: 'TOOL_CALL_ARGS', toolCallId: 'c1', delta: '{"query":"年假制度"}' },
    { type: 'TOOL_CALL_END', toolCallId: 'c1' },
    { type: 'STATE_SNAPSHOT', snapshot: snapshot(runId, 'tool', { steps: stepsTool, elapsedMs: 500 }) },
    {
      type: 'TOOL_CALL_RESULT',
      messageId: `${msg1}:c1`,
      toolCallId: 'c1',
      role: 'tool',
      content: [
        '[1] 《员工年假管理制度》，第 3 页 [员工年假管理制度, p.3]（来源 doc-1，章节「休假」，密级 internal，得分 0.92）',
        '入职满 1 年可享受 5 天带薪年假。',
      ].join('\n'),
    },
    {
      type: 'STATE_SNAPSHOT',
      snapshot: snapshot(runId, 'thinking', { steps: stepsDone, elapsedMs: 900 }),
    },
    { type: 'TEXT_MESSAGE_END', messageId: msg1 },
    { type: 'TEXT_MESSAGE_START', messageId: msg2, role: 'assistant' },
    { type: 'TEXT_MESSAGE_CONTENT', messageId: msg2, delta: '员工入职满 1 年可享受 5 天带薪年假。' },
    { type: 'TEXT_MESSAGE_END', messageId: msg2 },
    {
      type: 'CUSTOM',
      name: 'eap.token_usage',
      value: {
        iteration: 2, final: false, model: 'smart-model',
        promptTokens: 1284, completionTokens: 320, totalTokens: 1604, durationMs: 860,
        cumulative: { promptTokens: 1284, completionTokens: 320, totalTokens: 1604 },
      },
    },
    {
      type: 'STATE_SNAPSHOT',
      snapshot: snapshot(runId, 'done', {
        iteration: 2, elapsedMs: 1200, steps: stepsDone, model: 'smart-model',
        tokens: { promptTokens: 1284, completionTokens: 320, totalTokens: 1604 },
      }),
    },
    {
      type: 'RUN_FINISHED', threadId: input.threadId, runId,
      result: {
        sessionId: input.threadId,
        content: '员工入职满 1 年可享受 5 天带薪年假。',
        iterations: 2,
        toolCalls: [{ name: 'knowledge.search', ok: true }],
        traceId: 'ui-v2-test',
      },
    },
  ];
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
}

const browser = await chromium.launch({ headless: true, channel: 'chromium', env: BROWSER_ENV });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const consoleErrors = [];
page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
page.on('pageerror', (err) => consoleErrors.push(String(err)));

try {
  await page.goto(CONSOLE_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.login-card', { timeout: 20000 });
  assert.equal(
    await page.evaluate(() => document.documentElement.classList.contains('dark')),
    true,
    '无存储偏好时默认应为暗色主题',
  );
  assert(await page.locator('.login-preview').isVisible(), '登录页应展示 Agent 运行态预览卡');
  console.log('通过：默认暗色主题与登录页运行态预览卡');

  await page.getByRole('button', { name: '使用企业账号登录', exact: true }).click();
  await page.waitForURL(/protocol\/openid-connect\/auth/, { timeout: 20000 });
  await page.waitForSelector('#username', { timeout: 20000 });
  await page.fill('#username', process.env.EAP_ADMIN_USER ?? 'eap-ops');
  await page.fill('#password', requiredPasswordFor(process.env.EAP_ADMIN_USER ?? 'eap-ops'));
  await Promise.all([
    page.waitForURL(/\/auth\/callback/, { timeout: 25000 }),
    page.click('#kc-login'),
  ]);
  await page.waitForSelector('.app-shell', { timeout: 25000 });
  await page.waitForSelector('.chat-run-panel', { timeout: 15000 });

  assert.equal(
    await page.evaluate(() => document.documentElement.classList.contains('dark')),
    true,
    '登录后应保持默认暗色主题',
  );
  // 深浅主题切换（切回浅色再切回暗色），并确认两套主题的视觉令牌与背景光晕都不同
  const darkVisuals = await page.evaluate(() => ({
    glow: getComputedStyle(document.documentElement).getPropertyValue('--glow-a').trim(),
    background: getComputedStyle(document.body).backgroundImage,
  }));
  await page.getByRole('button', { name: '切换到浅色模式', exact: true }).click();
  await page.waitForFunction(() => !document.documentElement.classList.contains('dark'));
  const lightVisuals = await page.evaluate(() => ({
    glow: getComputedStyle(document.documentElement).getPropertyValue('--glow-a').trim(),
    background: getComputedStyle(document.body).backgroundImage,
  }));
  assert(darkVisuals.glow.length > 0 && lightVisuals.glow.length > 0, '深浅主题都应定义微光令牌');
  assert(darkVisuals.glow !== lightVisuals.glow, '深色与浅色模式的微光令牌应有对应变化');
  assert(darkVisuals.background !== lightVisuals.background, '深色与浅色模式的背景光晕应不同');
  await page.getByRole('button', { name: '切换到深色模式', exact: true }).click();
  await page.waitForFunction(() => document.documentElement.classList.contains('dark'));
  console.log('通过：深浅主题切换（两套令牌与背景光晕均有对应变化）');

  // 命令面板：Ctrl+K → 搜索「资料」→ Enter 跳转 → 再次打开跳回工作任务
  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', { name: '命令面板' });
  await palette.waitFor({ timeout: 10000 });
  await palette.getByLabel('搜索命令', { exact: true }).fill('资料');
  await palette.getByRole('option', { name: /资料空间/ }).waitFor({ timeout: 10000 });
  await palette.getByLabel('搜索命令', { exact: true }).press('Enter');
  await palette.waitFor({ state: 'detached', timeout: 10000 });
  await page.waitForSelector('h1:has-text("资料空间")', { timeout: 15000 });
  await page.keyboard.press('Control+k');
  await palette.waitFor({ timeout: 10000 });
  await palette.getByLabel('搜索命令', { exact: true }).fill('工作任务');
  await palette.getByRole('option', { name: /工作任务/ }).first().waitFor({ timeout: 10000 });
  await palette.getByLabel('搜索命令', { exact: true }).press('Enter');
  await page.waitForSelector('h1:has-text("工作任务")', { timeout: 15000 });
  console.log('通过：命令面板筛选与键盘跳页');

  await page.route('**/ag-ui', async (route) => {
    const input = route.request().postDataJSON();
    await route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      body: eventStream(input),
    });
  });

  const input = page.getByRole('textbox', { name: '消息输入框', exact: true });
  await input.fill('年假有几天？');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();

  await page.waitForFunction(() => {
    const content = [...document.querySelectorAll('[data-slot="aui_assistant-message-content"]')]
      .map((element) => element.textContent ?? '').join('');
    return content.includes('员工入职满 1 年可享受 5 天带薪年假。');
  }, null, { timeout: 20000 });

  // 思考过程
  const reasoning = page.locator('[data-slot="reasoning-trigger"]').filter({ hasText: '思考过程' }).first();
  await reasoning.waitFor({ timeout: 10000 });
  assert((await reasoning.innerText()).includes('思考过程'), '应展示中文「思考过程」触发条');
  await reasoning.click().catch(() => {});
  await page.getByText('先检索年假制度，再给出结论。', { exact: false }).first().waitFor({ timeout: 10000 });
  console.log('通过：思考过程（REASONING_MESSAGE_*）折叠面板渲染');

  // 工具组：结束后收起为「工具调用 1 步」摘要，点击展开后检查语义化知识检索工具卡
  const toolGroupTrigger = page.locator('[data-slot="tool-group-trigger"]').first();
  await toolGroupTrigger.waitFor({ timeout: 10000 });
  assert((await toolGroupTrigger.innerText()).includes('工具调用 1 步'), '工具组应展示步骤摘要');
  if ((await toolGroupTrigger.getAttribute('data-state')) === 'closed') {
    await toolGroupTrigger.click();
  }
  const toolCard = page.locator('[data-slot="aui-tool-result"][data-tool-name="knowledge.search"]').first();
  await toolCard.waitFor({ timeout: 10000 });
  const toolText = await toolCard.innerText();
  assert(toolText.includes('knowledge.search'), '工具卡应显示工具名');
  assert(toolText.includes('命中 1 条'), `知识卡应显示命中条数：${toolText.slice(0, 120)}`);
  assert(toolText.includes('《员工年假管理制度》'), '知识卡应展示命中标题');
  assert(toolText.includes('第 3 页'), '知识卡应展示页码');
  assert(toolText.includes('0.92'), '知识卡应展示得分');
  assert(toolText.includes('已完成'), '知识卡应显示完成状态');
  console.log('通过：语义化知识检索工具卡（标题/页码/得分/命中数）');

  // 右侧任务动态面板
  const runPanel = page.locator('aside.chat-run-panel');
  await runPanel.waitFor({ timeout: 10000 });
  await page.waitForFunction(() => {
    const aside = document.querySelector('aside.chat-run-panel');
    return aside?.textContent?.includes('已完成') && aside?.textContent?.includes('1,604');
  }, null, { timeout: 10000 });
  const panelText = await runPanel.innerText();
  assert(panelText.includes('任务动态'), '右侧面板应显示任务动态标题');
  assert(panelText.includes('已完成'), '右侧面板应显示运行阶段已完成');
  assert(panelText.includes('1,284') && panelText.includes('320') && panelText.includes('1,604'), '右侧面板应显示输入/输出/总 token');
  assert(panelText.includes('smart-model'), '右侧面板应显示模型名');
  assert(panelText.includes('knowledge.search'), '右侧面板应列出工具步骤');
  assert(panelText.includes('工具 1/1'), '右侧面板应显示工具完成计数');
  assert(panelText.includes('1.2s'), '右侧面板应显示运行耗时');
  console.log('通过：右侧任务动态面板（阶段/用量/模型/步骤/耗时）');

  // 收起/展开任务动态：按钮位于「新建工作任务」右侧同一行；收起后右侧不保留空白列
  const newTaskButton = page.getByRole('button', { name: '新建工作任务', exact: true });
  const collapseButton = page.getByRole('button', { name: '收起任务动态', exact: true });
  await collapseButton.waitFor({ timeout: 10000 });
  const newTaskBox = await newTaskButton.boundingBox();
  const collapseBox = await collapseButton.boundingBox();
  assert(newTaskBox && collapseBox, '应能定位新建工作任务与任务动态折叠按钮');
  assert(
    collapseBox.x > newTaskBox.x && Math.abs(collapseBox.y - newTaskBox.y) <= 8,
    `折叠按钮应位于新建工作任务右侧同一行（新建 x=${newTaskBox.x} / 折叠 x=${collapseBox.x}）`,
  );
  await collapseButton.click();
  await page.getByRole('button', { name: '展开任务动态', exact: true }).waitFor({ timeout: 10000 });
  assert.equal(await page.locator('aside.chat-run-panel').count(), 0, '折叠后不应保留右侧空白列');
  await page.getByRole('button', { name: '展开任务动态', exact: true }).click();
  await page.locator('aside.chat-run-panel').waitFor({ timeout: 10000 });
  await page.getByRole('button', { name: '收起任务动态', exact: true }).waitFor({ timeout: 10000 });
  console.log('通过：任务动态折叠按钮位于新建工作任务右侧，收起无空白列且可展开');

  // 外部身份接入（OIDC / 企业 IdP）管理入口：用户与权限页新增/保存/生效/恢复
  const initialConfig = await page.evaluate(async () => {
    const response = await fetch('/v1/auth/config');
    return (await response.json()).externalIdps ?? [];
  });
  await page.keyboard.press('Control+k');
  const idpPalette = page.getByRole('dialog', { name: '命令面板' });
  await idpPalette.waitFor({ timeout: 10000 });
  await idpPalette.getByLabel('搜索命令', { exact: true }).fill('用户与权限');
  await idpPalette.getByRole('option', { name: /用户与权限/ }).waitFor({ timeout: 10000 });
  await idpPalette.getByLabel('搜索命令', { exact: true }).press('Enter');
  await page.waitForSelector('h1:has-text("用户与权限")', { timeout: 15000 });
  const idpPanel = page
    .locator('section.glass-panel')
    .filter({ hasText: '外部身份接入（OIDC / 企业 IdP）' })
    .first();
  await idpPanel.waitFor({ timeout: 15000 });
  await idpPanel.getByRole('button', { name: '添加身份源', exact: true }).click();
  // 轻栈可能通过 AUTH_EXTERNAL_IDPS 注入了默认行；新行始终是最后一行，按当前行数定位
  const idpRowCount = await idpPanel.locator('input[aria-label^="外部 IdP 别名 "]').count();
  await idpPanel.getByLabel(`外部 IdP 别名 ${idpRowCount}`, { exact: true }).fill('ui-test-idp');
  await idpPanel.getByLabel(`外部 IdP 显示名 ${idpRowCount}`, { exact: true }).fill('验收身份源');
  await idpPanel.getByRole('button', { name: '保存身份源', exact: true }).click();
  await idpPanel.getByText('控制台配置', { exact: true }).waitFor({ timeout: 10000 });
  await idpPanel.getByText(/验收身份源（ui-test-idp）/).waitFor({ timeout: 10000 });
  const savedConfig = await page.evaluate(async () => {
    const response = await fetch('/v1/auth/config');
    return (await response.json()).externalIdps ?? [];
  });
  assert(
    savedConfig.some((entry) => entry.alias === 'ui-test-idp' && entry.label === '验收身份源'),
    '保存后登录配置 /v1/auth/config 应包含新的外部身份源',
  );
  await idpPanel.getByRole('button', { name: '恢复环境配置', exact: true }).click();
  await idpPanel
    .getByText(initialConfig.length > 0 ? '环境变量配置' : '未配置', { exact: true })
    .waitFor({ timeout: 10000 });
  const restoredConfig = await page.evaluate(async () => {
    const response = await fetch('/v1/auth/config');
    return (await response.json()).externalIdps ?? [];
  });
  assert(
    !restoredConfig.some((entry) => entry.alias === 'ui-test-idp'),
    '恢复环境配置后不应保留测试外部身份源',
  );
  console.log('通过：用户与权限页外部身份接入入口（新增→保存→登录配置生效→恢复环境配置）');

  assert.deepEqual(consoleErrors, [], `控制台不应有错误：${consoleErrors.slice(0, 3).join(' / ')}`);
  console.log('视觉 v2 与聊天工作台浏览器验收全部通过；AG-UI 为拦截响应，未调用真实模型。');
} finally {
  await context.close();
  await browser.close();
}
