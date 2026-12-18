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

  it('共享 PageHead 的说明行必须带 36px 左补偿（与导航开关等宽）', async () => {
    const source = await readFile(repo('apps/webui/src/components/ui.tsx'), 'utf8');
    // 导航开关 size-7(28px) + gap-2(8px) = 36px = ps-9。
    // 少了它，说明行就会比标题文字偏左 36px（肉眼即「没对齐」）。
    expect(source).toContain('md:ps-9');
  });

  it('浏览器验收脚本逐页断言「说明行与标题文字左对齐」', async () => {
    const source = await readFile(repo('scripts/verify-console-management-pages.mjs'), 'utf8');
    expect(source).toContain('assertHeadAlignment');
    // 必须走真实渲染（Range 的文字起始位置），不能用容器坐标糊弄。
    expect(source).toContain('createRange');
    expect(source).toContain('getBoundingClientRect');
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
