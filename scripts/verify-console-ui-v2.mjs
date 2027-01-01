#!/usr/bin/env node
import assert from 'node:assert/strict';
import { requiredPasswordFor } from './demo-credentials.mjs';
import { existsSync, readFileSync } from 'node:fs';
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
  // 应用/模型异步加载；有技能目录时技能下拉一并渲染（全新轻栈可能没有技能目录，按 2 个起等）
  await page.waitForFunction(() => document.querySelectorAll('.composer-field').length >= 2, null, { timeout: 15000 });
  await page.waitForTimeout(1200);

  assert.equal(
    await page.evaluate(() => document.documentElement.classList.contains('dark')),
    true,
    '登录后应保持默认暗色主题',
  );

  // 页头：导航开关占原 page-title 左缘，标题/说明整体右移 36px；内容块回到容器对称边距
  // 空会话：欢迎区 + 示例卡与输入框同组（同一 footer 容器），三个下拉统一外壳，间距受控
  const initialLayout = await page.evaluate(() => {
    const rect = (el) => (el ? el.getBoundingClientRect() : null);
    const visibleHead = [...document.querySelectorAll('.page-head')].find((el) => rect(el)?.width > 0);
    const trigger = visibleHead?.querySelector('button[data-slot="sidebar-trigger"]');
    const title = visibleHead?.querySelector('h1');
    const lines = visibleHead ? [...visibleHead.querySelectorAll('p')] : [];
    const first = visibleHead?.parentElement
      ? [...visibleHead.parentElement.children].find((el) => el !== visibleHead && rect(el)?.width > 0)
      : null;
    const footer = document.querySelector('.aui-thread-viewport-footer');
    const welcome = document.querySelector('.aui-thread-welcome-root');
    const cardsGrid = welcome?.querySelector('.grid');
    const composer = document.querySelector('[data-slot="aui_composer-shell"]');
    const disclaimer = [...document.querySelectorAll('p')].find((p) => p.textContent?.includes('AI 生成内容仅供参考'));
    const fields = [...document.querySelectorAll('.composer-field')];
    const sidebar = document.querySelector('[data-sidebar="sidebar"]');
    const pane = visibleHead?.closest('.scroll-pane');
    const paneRect = rect(pane);
    const gutter = pane ? pane.offsetWidth - pane.clientWidth : 0;
    const ambient = document.querySelector('.app-ambient');
    return {
      ambientGrid: Boolean(ambient?.querySelector('.login-grid')),
      ambientOrbs: ambient ? ambient.querySelectorAll('.login-orb').length : 0,
      triggerX: trigger ? Math.round(rect(trigger).x) : null,
      titleX: title ? Math.round(rect(title).x) : null,
      lineX: lines.map((line) => Math.round(rect(line).x)),
      firstBlockX: first ? Math.round(rect(first).x) : null,
      firstBlockRight: first ? Math.round(rect(first).right) : null,
      sidebarRight: sidebar ? Math.round(rect(sidebar).right) : null,
      paneContentRight: paneRect ? Math.round(paneRect.right - gutter) : null,
      welcomeInFooter: Boolean(welcome && footer && welcome.parentElement === footer),
      cardsToComposerGap: cardsGrid && composer
        ? Math.round(rect(composer).top - rect(cardsGrid).bottom)
        : null,
      disclaimerGap: disclaimer && composer
        ? Math.round(rect(disclaimer).top - rect(composer).bottom)
        : null,
      fieldCount: fields.length,
      fieldHeights: fields.map((el) => Math.round(rect(el).height)),
      fieldRadii: [...new Set(fields.map((el) => getComputedStyle(el).borderTopLeftRadius))],
      fieldBorders: [...new Set(fields.map((el) => getComputedStyle(el).borderTopWidth))],
    };
  });
  assert(initialLayout.ambientGrid && initialLayout.ambientOrbs === 3, '登录后页面应共享登录页同款极光+网格环境层');
  assert(initialLayout.triggerX !== null && initialLayout.titleX !== null, '应能定位页头导航开关与标题');
  assert(initialLayout.triggerX < initialLayout.titleX, '导航开关应在页面标题之前');
  if (initialLayout.firstBlockX !== null) {
    assert.equal(
      initialLayout.titleX - initialLayout.firstBlockX,
      36,
      `标题应相对内容块右移 36px（标题 ${initialLayout.titleX} / 内容块 ${initialLayout.firstBlockX}）`,
    );
  }
  assert(
    initialLayout.lineX.every((x) => x === initialLayout.titleX),
    '说明行应与标题文字左对齐（整体右移）',
  );
  assert(initialLayout.welcomeInFooter, '欢迎区/示例卡应与输入框处于同一底部容器');
  assert(
    initialLayout.cardsToComposerGap !== null
      && initialLayout.cardsToComposerGap >= 12
      && initialLayout.cardsToComposerGap <= 32,
    `示例卡与输入框间距应受控（实测 ${initialLayout.cardsToComposerGap}px）`,
  );
  assert(
    initialLayout.disclaimerGap !== null && initialLayout.disclaimerGap >= 4 && initialLayout.disclaimerGap <= 16,
    `AI 提示与输入框间距应受控（实测 ${initialLayout.disclaimerGap}px）`,
  );
  assert(initialLayout.fieldCount >= 2, `输入区应至少有应用与模型两个下拉控件（实测 ${initialLayout.fieldCount}）`);
  assert(
    initialLayout.fieldHeights.every((h) => h === 32),
    `输入区下拉控件高度应统一为 32px（实测 ${initialLayout.fieldHeights.join('/')}）`,
  );
  assert(
    initialLayout.fieldRadii.length === 1 && initialLayout.fieldBorders.length === 1,
    '输入区下拉控件圆角与边框应一致',
  );
  const skillTriggerCount = await page.getByRole('button', { name: '选择技能', exact: true }).count();
  if (skillTriggerCount > 0) {
    assert.equal(
      await page.getByRole('button', { name: '选择技能', exact: true }).getAttribute('class'),
      'composer-field',
      '技能下拉触发按钮应与其他下拉共用 composer-field 外壳',
    );
  }
  console.log(
    `通过：页头左导轨/内容对称边距、欢迎区与输入框整合间距、输入区下拉样式统一（${initialLayout.fieldCount} 个下拉统一为 32px；技能目录${skillTriggerCount > 0 ? '已' : '未'}加载）`,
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
  // 管理页：开关在标题前、标题/说明右移 36px、内容块左右边距对称
  const libraryMargins = await page.evaluate(() => {
    const rect = (el) => (el ? el.getBoundingClientRect() : null);
    const head = [...document.querySelectorAll('.page-head')].find((el) => rect(el)?.width > 0);
    const trigger = head?.querySelector('button[data-slot="sidebar-trigger"]');
    const title = head?.querySelector('h1');
    const lines = head ? [...head.querySelectorAll('p')] : [];
    const first = head?.parentElement
      ? [...head.parentElement.children].find((el) => el !== head && rect(el)?.width > 0)
      : null;
    const sidebar = document.querySelector('[data-sidebar="sidebar"]');
    const pane = head?.closest('.scroll-pane');
    const paneRect = rect(pane);
    const gutter = pane ? pane.offsetWidth - pane.clientWidth : 0;
    return {
      triggerX: trigger ? Math.round(rect(trigger).x) : null,
      titleX: title ? Math.round(rect(title).x) : null,
      lineXs: lines.map((line) => Math.round(rect(line).x)),
      firstX: first ? Math.round(rect(first).x) : null,
      firstRight: first ? Math.round(rect(first).right) : null,
      sidebarRight: sidebar ? Math.round(rect(sidebar).right) : null,
      paneContentRight: paneRect ? Math.round(paneRect.right - gutter) : null,
    };
  });
  const glassStyles = await page.evaluate(() => {
    const panel = document.querySelector('.glass-panel');
    if (!panel) return null;
    const style = getComputedStyle(panel);
    return { backgroundImage: style.backgroundImage, backdropFilter: style.backdropFilter };
  });
  assert(
    glassStyles?.backgroundImage.includes('gradient') && glassStyles.backdropFilter.includes('blur'),
    '管理页面板应与登录/聊天共用渐变玻璃材质',
  );
  assert(libraryMargins.firstX !== null, '资料空间页应存在首个内容块');
  assert(libraryMargins.triggerX < libraryMargins.titleX, '开关应在标题之前');
  assert.equal(
    libraryMargins.titleX - libraryMargins.firstX,
    36,
    `标题应相对内容块右移 36px（标题 ${libraryMargins.titleX} / 内容块 ${libraryMargins.firstX}）`,
  );
  assert(libraryMargins.lineXs.every((x) => x === libraryMargins.titleX), '说明行应与标题左对齐');
  const leftGap = libraryMargins.firstX - libraryMargins.sidebarRight;
  const rightGap = libraryMargins.paneContentRight - libraryMargins.firstRight;
  assert(
    Math.abs(leftGap - rightGap) <= 1,
    `内容块左右边距应对称（左 ${leftGap} / 右 ${rightGap}）`,
  );
  await page.keyboard.press('Control+k');
  await palette.waitFor({ timeout: 10000 });
  await palette.getByLabel('搜索命令', { exact: true }).fill('工作任务');
  await palette.getByRole('option', { name: /工作任务/ }).first().waitFor({ timeout: 10000 });
  await palette.getByLabel('搜索命令', { exact: true }).press('Enter');
  await page.waitForSelector('h1:has-text("工作任务")', { timeout: 15000 });
  console.log('通过：命令面板筛选与键盘跳页');

  let lastThreadId = '';
  await page.route('**/ag-ui', async (route) => {
    const input = route.request().postDataJSON();
    lastThreadId = String(input.threadId ?? '');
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

  // 页头不再放重复导出按钮：导出只在「产物与引用」抽屉内（仍校验真实下载）
  const headerExportCount = await page
    .locator('.page-head:visible')
    .first()
    .getByRole('button', { name: /^导出 (Markdown|JSON)$/ })
    .count();
  assert.equal(headerExportCount, 0, '对话页页头不应再出现会话导出按钮');
  await page.getByRole('button', { name: '产物与引用', exact: true }).click();
  const artifactDialog = page.getByRole('dialog');
  await artifactDialog.getByRole('heading', { name: '产物与引用', exact: true }).waitFor({ timeout: 10000 });
  assert.deepEqual(
    await artifactDialog.getByRole('button', { name: /^导出 (Markdown|JSON)$/ }).allTextContents(),
    ['导出 Markdown', '导出 JSON'],
    '产物与引用抽屉应保留 Markdown / JSON 两个导出按钮',
  );
  const [artifactDownload] = await Promise.all([
    page.waitForEvent('download'),
    artifactDialog.getByRole('button', { name: '导出 JSON', exact: true }).click(),
  ]);
  assert.equal(artifactDownload.suggestedFilename(), 'artifacts.json');
  const artifactJson = artifactDownload.path()
    ? JSON.parse(readFileSync(await artifactDownload.path(), 'utf8'))
    : null;
  assert(artifactJson && Array.isArray(artifactJson.citations) && Array.isArray(artifactJson.files),
    '产物与引用导出 JSON 应包含 citations / files 数组');
  await page.keyboard.press('Escape');
  await artifactDialog.waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
  console.log('通过：对话页页头无重复导出按钮，导出仅保留在产物与引用抽屉（JSON 下载可解析）');

  // 外部身份接入固定三家预设：钉钉 / 飞书 / 企业微信（按钮式接入 / 取消接入）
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
  const usersTabs = page.getByRole('tablist', { name: '用户与权限内容', exact: true });
  await usersTabs.waitFor({ timeout: 15000 });
  // 统计卡片只属于「人员账号」Tab，切到外部身份接入后应隐藏
  assert((await page.locator('.stat-row').count()) >= 1, '人员账号 Tab 应展示统计卡片');
  await page.getByRole('tab', { name: '外部身份接入', exact: true }).click();
  assert.equal(await page.getByRole('tab', { name: '外部身份接入', exact: true }).getAttribute('aria-selected'), 'true');
  assert.equal(await page.locator('.stat-row').count(), 0, '切到外部身份接入 Tab 后不应显示人员账号统计卡片');
  const idpPanel = page
    .locator('section.glass-panel')
    .filter({ hasText: '外部身份接入（钉钉 / 飞书 / 企业微信）' })
    .first();
  await idpPanel.waitFor({ timeout: 15000 });
  const presets = [['dingtalk', '钉钉'], ['feishu', '飞书'], ['wecom', '企业微信']];
  for (const [alias, label] of presets) {
    assert.equal(await idpPanel.locator(`[data-idp-preset="${alias}"]`).count(), 1, `应展示${label}接入卡片`);
  }
  let target = presets.find(([alias]) => !initialConfig.some((entry) => entry.alias === alias));
  if (!target) {
    // 环境变量把三家都预先接入时，先断开一家以便验证按钮接入流程
    const [, label] = presets[0];
    await idpPanel.getByRole('button', { name: `取消接入${label}`, exact: true }).click();
    await idpPanel.getByRole('button', { name: `接入${label}`, exact: true }).waitFor({ timeout: 10000 });
    target = presets[0];
  }
  const [targetAlias, targetLabel] = target;
  await idpPanel.getByRole('button', { name: `接入${targetLabel}`, exact: true }).click();
  await idpPanel.getByRole('button', { name: `取消接入${targetLabel}`, exact: true }).waitFor({ timeout: 10000 });
  await idpPanel.getByText('控制台配置', { exact: true }).waitFor({ timeout: 10000 });
  await idpPanel.getByText(`${targetLabel}（${targetAlias}）`).waitFor({ timeout: 10000 });
  const savedConfig = await page.evaluate(async () => {
    const response = await fetch('/v1/auth/config');
    return (await response.json()).externalIdps ?? [];
  });
  assert(
    savedConfig.some((entry) => entry.alias === targetAlias && entry.label === targetLabel),
    `点击接入按钮后登录配置 /v1/auth/config 应包含 ${targetLabel}（${targetAlias}）`,
  );
  await idpPanel.getByRole('button', { name: `取消接入${targetLabel}`, exact: true }).click();
  await idpPanel.getByRole('button', { name: `接入${targetLabel}`, exact: true }).waitFor({ timeout: 10000 });
  const cancelledConfig = await page.evaluate(async () => {
    const response = await fetch('/v1/auth/config');
    return (await response.json()).externalIdps ?? [];
  });
  assert(
    !cancelledConfig.some((entry) => entry.alias === targetAlias),
    '取消接入后登录配置不应再包含该身份源',
  );
  await idpPanel.getByRole('button', { name: '恢复环境配置', exact: true }).click();
  await idpPanel
    .getByText(initialConfig.length > 0 ? '环境变量配置' : '未配置', { exact: true })
    .waitFor({ timeout: 10000 });
  const restoredConfig = await page.evaluate(async () => {
    const response = await fetch('/v1/auth/config');
    return (await response.json()).externalIdps ?? [];
  });
  const configKey = (entry) => `${entry.alias}=${entry.label}`;
  assert.deepEqual(
    restoredConfig.map(configKey).sort(),
    initialConfig.map(configKey).sort(),
    '恢复环境配置后登录配置应与初始状态一致',
  );
  console.log('通过：用户与权限页外部身份接入固定三家预设（按钮接入→登录配置生效→取消接入→恢复环境配置）');

  assert.deepEqual(consoleErrors, [], `控制台不应有错误：${consoleErrors.slice(0, 3).join(' / ')}`);
  console.log('视觉 v2 与聊天工作台浏览器验收全部通过；AG-UI 为拦截响应，未调用真实模型。');
} finally {
  await context.close();
  await browser.close();
}
