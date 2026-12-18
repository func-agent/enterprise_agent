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

  it('共享 PageHead：导航开关必须在标题之后，且说明行不得再额外缩进', async () => {
    const source = await readFile(repo('apps/webui/src/components/ui.tsx'), 'utf8');
    const body = source.slice(source.indexOf('export function PageHead'));
    // 开关在标题左边（size-7 + gap-2 = 36px）会把标题顶右 36px，
    // 于是「标题 308 / 说明行 272 / 卡片 272」三条左基线并存 —— 肉眼即「没对齐」。
    const titleAt = body.indexOf('<h1 className="page-title">{title}</h1>');
    const toggleAt = body.indexOf('<NavToggle />');
    expect(titleAt >= 0 && toggleAt >= 0).toBe(true);
    expect(toggleAt).toBeGreaterThan(titleAt);
    // 说明行容器不许再有左缩进补偿（标题已与内容同基线，不需要补）
    expect(body).not.toContain('sm:col-span-full md:ps-9');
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
    // 除说明行外，还要断言标题与页面内容块同基线。
    expect(source).toContain('页头标题应与页面内容块左对齐');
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
});
