/**
 * **`docs/guards.md` 登记与磁盘测试文件集合一致**（G-16 的机器守卫）。
 *
 * 背景：`docs/guards.md` §三 承诺「每个 `tests/*.test.ts` 都逐个登记」——
 * 但手工维护的清单曾落后于磁盘 20 个文件（G-16）。这条用例把集合差集变成门禁：
 * 磁盘上有、guards.md 里没提过 ⇒ 红。
 *
 * 自检（正反成对）：用一份**故意少登记一个文件**的合成文档调用同一个解析函数，
 * 必须返回那个缺失文件名 —— 否则正则写错了这条门禁会静默放行。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 从 guards.md 文本里提取登记过的测试文件集合（`tests/xxx.test.ts` 任意位置出现即算登记） */
function registeredTests(guardsText: string): Set<string> {
  const out = new Set<string>();
  for (const match of guardsText.matchAll(/tests\/([\w.-]+\.test\.ts)/g)) {
    out.add(match[1]!);
  }
  return out;
}

/** 磁盘上有、登记表里没有的测试文件（排序后返回，便于断言与报错定位） */
function unregisteredTests(guardsText: string, diskFiles: readonly string[]): string[] {
  const registered = registeredTests(guardsText);
  return diskFiles.filter((file) => !registered.has(file)).sort();
}

describe('guards.md 测试登记与实际测试文件一致', () => {
  const guardsText = readFileSync(resolve(ROOT, 'docs/guards.md'), 'utf8');
  const diskFiles = readdirSync(resolve(ROOT, 'tests'))
    .filter((name) => name.endsWith('.test.ts'))
    .sort();

  it('磁盘上每个 tests/*.test.ts 都在 docs/guards.md 登记过（G-16）', () => {
    const missing = unregisteredTests(guardsText, diskFiles);
    // 报错时直接给出缺哪几个文件，别让人去翻 300 行 markdown
    expect(missing, `未在 docs/guards.md 登记的测试文件：${missing.join(', ')}`).toEqual([]);
  });

  it('本文件自身也被登记（防止「新加的守卫自己没登记」）', () => {
    expect(registeredTests(guardsText).has('guards-registration.test.ts')).toBe(true);
  });

  it('反向自检：少登记一个文件的合成文档会被同一个函数抓出来', () => {
    const synthetic = '| `tests/alpha.test.ts` | 已登记 | — | ✅ |';
    expect(unregisteredTests(synthetic, ['alpha.test.ts', 'beta.test.ts'])).toEqual(['beta.test.ts']);
    // 正则写坏（比如只认行首）也会被这条挡住：文件名出现在正文/表格任意位置都应算登记
    expect(unregisteredTests('见 `tests/gamma.test.ts` 一节', ['gamma.test.ts'])).toEqual([]);
  });
});
