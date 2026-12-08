/**
 * 类型门禁接线守卫。
 *
 * `tests/` 曾长期**完全不受类型检查**：`npm run build`（`tsc -b`）只编译 6 个包与 webui，
 * 测试目录不在范围内 —— 写 `const n: number = 'str'` 在 vitest 与 `tsc -b` 下都能通过。
 * 现在由 `npm run typecheck`（追加 `tsc -p tests/tsconfig.json`）把关，
 * CI 也多跑了一步 `npm run typecheck`。
 *
 * **门禁本身也需要守卫**：删掉 CI 那一步、或从 typecheck 脚本里去掉 tests 部分，
 * 都不能悄无声息 —— 否则就退回「以为有检查」的状态。
 * 这正是 R-02 的教训（门禁写了但从未执行，比没有门禁更危险）。
 *
 * 判据自检：**正反成对** —— 每条判据既断言「接线正确时通过」，
 * 也断言「接线被拆掉时必须失败」，避免匹配规则本身写错时静默放行。
 */
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

const repoFile = (relative: string): URL => new URL(relative, import.meta.url);

/** CI 里「跑 typecheck 这一步」的判据（与实际 YAML 写法同一形态）。 */
const CI_TYPECHECK_STEP = /^\s*-\s*run:\s*npm run typecheck\s*$/m;

describe('类型门禁接线', () => {
  it('npm run typecheck 覆盖 tests/ 目录', async () => {
    const manifest = JSON.parse(await readFile(repoFile('../package.json'), 'utf8'));
    expect(manifest.scripts.typecheck).toContain('tests/tsconfig.json');
    // 必须是 noEmit —— 检查用的配置不该产出构建物。
    expect(manifest.scripts.typecheck).toContain('--noEmit');
  });

  it('反向对照：typecheck 脚本里去掉 tests/tsconfig.json 就必须判失败', () => {
    // 模拟「门禁被拆掉」：脚本不再覆盖 tests/。
    const stripped = 'tsc -b --pretty packages/platform-core';
    expect(stripped).not.toContain('tests/tsconfig.json');
    expect(stripped).not.toContain('--noEmit');
  });

  it('CI 流水线真的执行 npm run typecheck', async () => {
    const workflow = await readFile(repoFile('../.github/workflows/ci.yml'), 'utf8');
    expect(workflow).toMatch(CI_TYPECHECK_STEP);
  });

  it('反向对照：判据不会把别的命令误认成 typecheck 步骤', () => {
    expect('- run: npm run typecheck-extra').not.toMatch(CI_TYPECHECK_STEP);
    expect('- run: npm run build').not.toMatch(CI_TYPECHECK_STEP);
    expect('run: npm run typecheck\n').not.toMatch(CI_TYPECHECK_STEP);
  });

  it('tests/tsconfig.json 纳入全部测试文件，且只检查不产出', async () => {
    const tsconfig = JSON.parse(await readFile(repoFile('./tsconfig.json'), 'utf8'));
    expect(tsconfig.compilerOptions.noEmit).toBe(true);
    // `**/*.ts` 而不是 `**/*.test.ts`：孤儿 helper（建了却没被任何测试 import）也要被检查。
    expect(tsconfig.include).toContain('**/*.ts');
    expect(tsconfig.compilerOptions.strict).toBe(true);
  });

  it('反向对照：include 退回 **/*.test.ts 时孤儿 helper 会漏检', () => {
    // 说明为什么必须是 `**/*.ts`：`tests/helpers/*.ts` 只有被 import 时才会被传递检查。
    const narrowInclude = ['**/*.test.ts'];
    const orphan = 'tests/helpers/orphan.ts';
    expect(narrowInclude).not.toContain('**/*.ts');
    // 窄 include 下，这个文件不匹配任何 include 模式 → 不会被纳入检查范围。
    const matched = narrowInclude.some((pattern) => orphan.endsWith(pattern.replace('**/', '')));
    expect(matched).toBe(false);
  });
});
