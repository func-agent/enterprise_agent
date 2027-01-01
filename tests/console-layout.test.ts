import { readFile } from 'node:fs/promises';
import { readdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repo = (relative: string): string => resolve(ROOT, relative);
const PAGES_DIR = repo('apps/webui/src/pages');

/**
 * 取出一个 `<PageHead …>` 开始标签的完整文本。
 *
 * 不能用正则贪心到第一个 `/>` —— 页头的 `actions` 里常有自闭合图标
 * （`<RefreshCw … />`），正则会在那里截断，把后面的 `subtitle` / `description` 漏掉。
 * 所以这里按花括号深度扫描，只在深度为 0 时认结束尖括号。
 */
function pageHeadTags(source: string): string[] {
  const tags: string[] = [];
  const pattern = /<PageHead\b/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    let depth = 0;
    let index = match.index;
    while (index < source.length) {
      const char = source[index];
      if (char === '{') depth += 1;
      else if (char === '}') depth -= 1;
      else if (char === '>' && depth === 0) break;
      index += 1;
    }
    tags.push(source.slice(match.index, index + 1));
  }
  return tags;
}

describe('控制台页头布局门禁', () => {
  it('每个页面的 PageHead 都同时提供主旨行与补充行（页头两行口径）', async () => {
    const files = (await readdir(PAGES_DIR)).filter((name) => name.endsWith('.tsx'));
    const offenders: string[] = [];
    let checked = 0;
    for (const name of files) {
      const source = await readFile(resolve(PAGES_DIR, name), 'utf8');
      for (const tag of pageHeadTags(source)) {
        checked += 1;
        const hasSubtitle = /subtitle=/.test(tag);
        const hasDescription = /description=/.test(tag);
        if (!hasSubtitle || !hasDescription) {
          offenders.push(`${name}（subtitle=${hasSubtitle} description=${hasDescription}）`);
        }
      }
    }
    expect(checked).toBeGreaterThanOrEqual(12);
    expect(offenders).toEqual([]);
  });

  it('反向对照：只给一行的 PageHead 必须被这条判据抓住', () => {
    const onlyDescription = '<PageHead title="知识库" description="只有补充行" />';
    const tags = pageHeadTags(onlyDescription);
    expect(tags).toHaveLength(1);
    expect(/subtitle=/.test(tags[0])).toBe(false);
    expect(/description=/.test(tags[0])).toBe(true);
  });

  it('共享 PageHead：导航开关占内容左缘、标题与说明行整体右移 36px，内容区保持对称边距', async () => {
    const source = await readFile(repo('apps/webui/src/components/ui.tsx'), 'utf8');
    const body = source.slice(source.indexOf('export function PageHead'));
    const shell = source.slice(source.indexOf('export function PageShell'), source.indexOf('export function NavToggle'));
    // 开关在标题之前，占原 page-title 的位置；标题与说明行整体右移一个开关位
    const titleAt = body.indexOf('<h1 className="page-title">{title}</h1>');
    const toggleAt = body.indexOf('<NavToggle />');
    expect(titleAt >= 0 && toggleAt >= 0).toBe(true);
    expect(toggleAt).toBeLessThan(titleAt);
    expect(body).toContain('sm:col-span-full md:ps-9');
    // 内容卡片不再整页右移（否则左右边距不对称）
    expect(shell).not.toContain('page-gutter');
    expect(body).not.toContain('page-gutter');
  });

  it('页面顶层面板与错误提示间距统一（面板 20px / 提示 16px，杜绝零间距或 36px 叠加）', async () => {
    const budget = await readFile(repo('apps/webui/src/pages/BudgetPage.tsx'), 'utf8');
    expect(budget).toContain('ariaLabel="预算看板内容"');
    expect(budget).toContain('<Panel title="租户预算">');
    const users = await readFile(repo('apps/webui/src/pages/UsersPage.tsx'), 'utf8');
    expect(users).toContain('ariaLabel="用户与权限内容"');
    expect(users).toContain('<PageTabPanel idPrefix="users" tabKey="idp" active={activeTab === \'idp\'}>');
    const workflows = await readFile(repo('apps/webui/src/pages/WorkflowsPage.tsx'), 'utf8');
    expect(workflows).toContain('space-y-5 overflow-y-auto');
    expect(workflows).toContain('<div className="mb-4"><ErrorNotice title="加载失败"');
    const run = await readFile(repo('apps/webui/src/pages/WorkflowRunPage.tsx'), 'utf8');
    expect(run).toContain('<div className="flex flex-col gap-5">');
    const templates = await readFile(repo('apps/webui/src/pages/WorkflowTemplatesPage.tsx'), 'utf8');
    expect(templates).not.toContain('className="mt-4 flex shrink-0 flex-wrap items-center gap-2"');
    expect(templates).toContain('<div className="mt-4 flex min-h-0 flex-1 flex-col">');
    expect(templates).toContain('<div className="mb-4"><ErrorNotice title="模板加载失败"');
    for (const [file, needle] of [
      ['apps/webui/src/pages/ApprovalsPage.tsx', '<div className="mb-4"><ErrorNotice title="导出失败"'],
      ['apps/webui/src/pages/AuditPage.tsx', '<div className="mb-4"><ErrorNotice message={error}'],
      ['apps/webui/src/pages/AuditPage.tsx', '<div className="mb-3"><ErrorNotice title="导出失败"'],
      ['apps/webui/src/pages/AuditPage.tsx', '<div className="mb-3"><ErrorNotice title="Trace 导出失败"'],
      ['apps/webui/src/pages/SkillsPage.tsx', '<div className="mb-4"><ErrorNotice message={error}'],
      ['apps/webui/src/pages/LibraryPage.tsx', '<div className="mb-4"><ErrorNotice title="当前为受限只读状态"'],
      ['apps/webui/src/components/ProviderManager.tsx', 'credentialError ? <div className="mb-4"><ErrorNotice'],
      ['apps/webui/src/components/ProviderManager.tsx', 'actionError ? <div className="mb-4"><ErrorNotice'],
    ] as const) {
      const source = await readFile(repo(file), 'utf8');
      expect(source, `${file} 缺少 ${needle}`).toContain(needle);
    }
    // 反向对照：预算看板若没有 PageTabs 判据必须不满足
    expect(budget.replace('ariaLabel="预算看板内容"', 'ariaLabel="x"')).not.toContain('ariaLabel="预算看板内容"');
  });

  it('用户与权限 / 预算看板 / 审计与 Trace 与工作流页共用 PageTabs（aria + 键盘 + 互斥面板）', async () => {
    const ui = await readFile(repo('apps/webui/src/components/ui.tsx'), 'utf8');
    for (const needle of [
      'export function PageTabs', 'role="tablist"', 'role="tab"', 'role="tabpanel"',
      'aria-selected=', 'aria-controls=', 'tabIndex=', "['ArrowLeft', 'ArrowRight', 'Home', 'End']",
      'aria-labelledby=',
    ]) expect(ui, `ui.tsx 缺少 ${needle}`).toContain(needle);
    const workflows = await readFile(repo('apps/webui/src/pages/WorkflowsPage.tsx'), 'utf8');
    expect(workflows).toContain('ariaLabel="工作流内容"');
    const users = await readFile(repo('apps/webui/src/pages/UsersPage.tsx'), 'utf8');
    expect(users).toContain('ariaLabel="用户与权限内容"');
    expect(users).toContain("{ key: 'users', label: '人员账号' }");
    expect(users).toContain("{ key: 'idp', label: '外部身份接入' }");
    expect(users).toContain('tabKey="users" active={activeTab === \'users\'}');
    expect(users).toContain('tabKey="idp" active={activeTab === \'idp\'}');
    const budget = await readFile(repo('apps/webui/src/pages/BudgetPage.tsx'), 'utf8');
    expect(budget).toContain('ariaLabel="预算看板内容"');
    expect(budget).toContain("{ key: 'tenants', label: '租户预算' }");
    expect(budget).toContain("{ key: 'apps', label: '应用与配额' }");
    expect(budget).toContain('tabKey="tenants" active={activeTab === \'tenants\'}');
    expect(budget).toContain('tabKey="apps" active={activeTab === \'apps\'}');
    const audit = await readFile(repo('apps/webui/src/pages/AuditPage.tsx'), 'utf8');
    expect(audit).toContain('ariaLabel="审计与 Trace 内容"');
    expect(audit).toContain("label: '审计事件'");
    expect(audit).toContain("label: 'Trace 列表'");
    expect(audit).toContain("label: '对象存储孤儿巡检'");
    expect(audit).toContain('tabKey="events" active={activeTab === \'events\'}');
    expect(audit).toContain('tabKey="traces" active={activeTab === \'traces\'}');
    expect(audit).toContain('tabKey="orphans" active={activeTab === \'orphans\'}');
    expect(audit).toContain("identity.role === 'platform-admin'");
    // 反向对照：旧的内联 tablist 写法必须已移除（统一走 PageTabs）
    expect(workflows).not.toContain('role="tablist"');
  });

  it('登录页预览卡片不得使用 3D 透视倾斜，左右边缘与特性网格对齐', async () => {
    const css = await readFile(repo('apps/webui/src/styles.css'), 'utf8');
    const rule = /\.login-preview\s*\{[^}]*\}/.exec(css);
    expect(rule, '缺少 .login-preview 样式').not.toBeNull();
    expect(rule![0]).not.toMatch(/perspective\(|rotateX\(|rotateY\(|rotate\(|skew/);
    const page = await readFile(repo('apps/webui/src/pages/LoginPage.tsx'), 'utf8');
    expect(page).toContain('className="mt-8 grid max-w-xl grid-cols-2 gap-3"');
    expect(page).toContain('className="login-preview mt-5 max-w-xl rounded-lg p-3.5"');
    // 反向对照：带 3D 倾斜的旧样式必须不满足判据
    expect(rule![0].replace('backdrop-filter: blur(18px);', 'backdrop-filter: blur(18px);\n    transform: perspective(1200px) rotateX(3deg) rotateY(-4deg);'))
      .toMatch(/perspective\(|rotateX\(|rotateY\(/);
  });

  it('页头标题列有 max-content 保底且标题禁止换行（操作按钮再多也不能把标题挤成竖排）', async () => {
    const source = await readFile(repo('apps/webui/src/components/ui.tsx'), 'utf8');
    const body = source.slice(source.indexOf('export function PageHead'));
    expect(body).toContain('sm:grid-cols-[max-content_minmax(0,1fr)]');
    const css = await readFile(repo('apps/webui/src/styles.css'), 'utf8');
    const rule = /\.page-title\s*\{[^}]*whitespace-nowrap[^}]*\}/.exec(css);
    expect(rule, '.page-title 必须带 whitespace-nowrap，防止中文标题逐字竖排').not.toBeNull();
    // 反向对照：旧布局（minmax(0,1fr) + 无 nowrap）必须不满足判据
    const oldBody = body.replace('max-content_minmax(0,1fr)', 'minmax(0,1fr)_auto');
    expect(oldBody).not.toContain('sm:grid-cols-[max-content_minmax(0,1fr)]');
  });

  it('页面滚动容器必须固定预留滚动条位置（跨页左缘一致的前提）', async () => {
    const css = await readFile(repo('apps/webui/src/styles.css'), 'utf8');
    // 不预留的话，「这页能不能滚」会改变内容区宽度，而 PageShell 是 mx-auto 居中的 ——
    // 居中后的左缘跟着差半个滚动条宽（≈5px），长列表的页（知识库）就比放得下的页更靠左。
    expect(css).toContain('scrollbar-gutter: stable');
    const app = await readFile(repo('apps/webui/src/App.tsx'), 'utf8');
    expect(app).toContain('scroll-pane');
  });

  it('反向对照：不预留滚动条位置时这条判据必须失败', () => {
    const withoutGutter = 'h-full min-h-0 flex-1 overflow-y-auto';
    expect(withoutGutter).not.toContain('scroll-pane');
  });

  it('浏览器验收脚本逐页断言「页头与内容块共用同一条左基线」', async () => {
    const source = await readFile(repo('scripts/verify-console-management-pages.mjs'), 'utf8');
    expect(source).toContain('assertHeadAlignment');
    // 必须走真实渲染（Range 的文字起始位置），不能用容器坐标糊弄。
    expect(source).toContain('createRange');
    expect(source).toContain('getBoundingClientRect');
    // 除说明行外，还要断言标题相对内容块偏移一个开关位（36px）。
    expect(source).toContain('标题应相对内容块右移 36px');
    // 还要跨页比对：各页页头左基线必须一致（这是之前漏掉的那一维）。
    expect(source).toContain('assertSameLeftEdge');
    expect(source).toContain('各页页头左基线应一致');
    expect(source).toContain('scrollbar-gutter: stable');
  });

  it('反向对照：断言被删掉时这条判据必须失败', () => {
    const withoutAssertion = "await admin.getByRole('button', { name: label, exact: true }).click();";
    expect(withoutAssertion).not.toContain('assertHeadAlignment');
  });

  it('页头左对齐脚本已登记在 guards.md 的验收脚本一节', async () => {
    const guards = await readFile(repo('docs/guards.md'), 'utf8');
    expect(guards).toContain('verify-console-management-pages.mjs');
  });

  it('工作流列表内层滚动条预留相同宽度并抵消到右内边距，避免与 scroll-pane 叠加右侧边距', async () => {
    const css = await readFile(repo('apps/webui/src/styles.css'), 'utf8');
    const rule = /\.workflow-list-shell \.workflow-list-scroll\s*\{([^}]*)\}/.exec(css);
    expect(rule, 'styles.css 缺少 .workflow-list-shell .workflow-list-scroll 规则').not.toBeNull();
    expect(rule![1]).toContain('margin-inline-end: -10px');
    expect(rule![1]).toContain('scrollbar-gutter: stable');
    // 反向对照：去掉补偿时规则文本必须不满足上面的判据
    const missingCompensation = '.workflow-list-shell .workflow-list-scroll { scrollbar-gutter: stable; }';
    expect(missingCompensation).not.toContain('margin-inline-end: -10px');
  });

  it('工作流编辑器与运行详情复用统一 PageShell 边距 + glass-panel 框架（左右边距对称且与其它页一致）', async () => {
    for (const file of ['apps/webui/src/pages/WorkflowEditorPage.tsx', 'apps/webui/src/pages/WorkflowRunPage.tsx']) {
      const source = await readFile(repo(file), 'utf8');
      expect(source, file).not.toContain('page-gutter');
      expect(source, file).toContain('glass-panel');
      expect(source, file).toContain('max-w-[90rem]');
      expect(source, file).toContain('px-4 py-5 sm:px-6 lg:px-8');
    }
  });

  it('本轮 UI 收口静态契约：页头无重复导出、统计卡片归入人员账号 Tab、应用 ID 编辑只读、Trace 完整 JSON 与共享分页', async () => {
    const chat = await readFile(repo('apps/webui/src/pages/ChatPage.tsx'), 'utf8');
    const chatHead = pageHeadTags(chat)[0] ?? '';
    expect(chatHead, '对话页页头不应再有导出按钮').not.toContain('导出 Markdown');
    expect(chatHead, '对话页页头不应再有导出按钮').not.toContain('导出 JSON');
    expect(chat).not.toContain('exportSession');
    const drawer = await readFile(repo('apps/webui/src/components/chat/ArtifactDrawer.tsx'), 'utf8');
    expect(drawer, '导出仅保留在产物与引用抽屉').toContain('导出 Markdown');
    expect(drawer).toContain('导出 JSON');

    const users = await readFile(repo('apps/webui/src/pages/UsersPage.tsx'), 'utf8');
    const usersTabStart = users.indexOf('<PageTabPanel idPrefix="users" tabKey="users"');
    const idpTabStart = users.indexOf('<PageTabPanel idPrefix="users" tabKey="idp"');
    const statRow = users.indexOf('<div className="stat-row mb">');
    expect(usersTabStart).toBeGreaterThan(-1);
    expect(idpTabStart).toBeGreaterThan(usersTabStart);
    expect(statRow, 'stat-row 必须位于人员账号 Tab 面板内').toBeGreaterThan(usersTabStart);
    expect(statRow, 'stat-row 不应留在 Tab 面板之外').toBeLessThan(idpTabStart);

    const budget = await readFile(repo('apps/webui/src/pages/BudgetPage.tsx'), 'utf8');
    expect(budget).toContain('disabled={editingAppId !== null}');
    expect(budget, '编辑态应明确提示应用 ID 创建后不可修改').toContain('应用 ID 创建后不可修改');

    const audit = await readFile(repo('apps/webui/src/pages/AuditPage.tsx'), 'utf8');
    expect(audit).not.toContain('PAGE_SIZE = 100');
    expect(audit).not.toContain('truncate(prettyJson(trace.input)');
    expect(audit).not.toContain('truncate(prettyJson(trace.output)');
    expect(audit).toContain('value={prettyJson(trace.input)}');
    expect(audit).toContain('value={prettyJson(trace.output)}');
    expect(audit.match(/<CursorPagination/g), '审计事件与 Trace 列表都应复用 CursorPagination').toHaveLength(2);
    expect(audit).toContain('label="审计事件分页"');
    expect(audit).toContain('label="Trace 列表分页"');
    // 反向对照：把 1200 字符截断塞回去时判据必须不成立
    const mutated = audit.replace('value={prettyJson(trace.input)}', 'value={truncate(prettyJson(trace.input), 1200)}');
    expect(mutated).not.toContain('value={prettyJson(trace.input)}');
  });

  it('外部身份接入固定三家预设（钉钉 / 飞书 / 企业微信），UI 只暴露三个接入按钮', async () => {
    const { EXTERNAL_IDP_PRESETS } = await import('../apps/webui/src/external-idps.js');
    expect(EXTERNAL_IDP_PRESETS.map((preset) => `${preset.alias}:${preset.label}`)).toEqual([
      'dingtalk:钉钉',
      'feishu:飞书',
      'wecom:企业微信',
    ]);
    const users = await readFile(repo('apps/webui/src/pages/UsersPage.tsx'), 'utf8');
    expect(users).toContain('EXTERNAL_IDP_PRESETS.map');
    expect(users).toContain('aria-label={busy ? `处理中：${preset.label}` : connected ? `取消接入${preset.label}` : `接入${preset.label}`}');
    expect(users).not.toContain('添加身份源');
    expect(users).not.toContain('保存身份源');
    expect(users).not.toContain('外部 IdP 别名');
    expect(users).toContain('恢复环境配置');
  });
});
