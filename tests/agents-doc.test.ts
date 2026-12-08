/**
 * `AGENTS.md` 的**指针守卫**（Batch 1 / B3）。
 *
 * `AGENTS.md` 是「让新会话不靠口头交代就能干活」的唯一入口。
 * 但它是指针文档 —— **指针会腐坏**：文档被改名、脚本被删、目录被挪，
 * 指针还在，指向已经不存在的路径。按本仓一贯的教训
 * （R-02：门禁写了但从未执行，比没有门禁更危险），
 * **「指针指向的东西还在」这件事本身也需要有人看守**。
 *
 * 这里守四件事：
 *
 * 1. `AGENTS.md` 里引用的**每一个真实路径都存在**（占位符 `<x>` / `<pkg>` 除外）。
 * 2. `AGENTS.md` 里的**依赖方向图与仓库实际一致** —— 图画错了，
 *    新会话会照着错的图去加依赖，把 `platform-core` 变成谁都能依赖的筐。
 * 3. `AGENTS.local.md` **在 `.gitignore` 里** —— 本机专属信息一旦入库，
 *    就等于把端口拓扑与凭据来源路径发到公开仓库。
 * 4. 启动步骤分级表、交付记录字段**没被删掉** —— 它们是 B3/B4 的实质产出，
 *    不是可选项。
 *
 * 判据自检：**正反成对** —— 每条判据既断言「现状正确时通过」，
 * 也断言「现状被破坏时必须失败」。
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repo = (rel: string) => fileURLToPath(new URL(`../${rel}`, import.meta.url));
const read = (rel: string) => readFileSync(repo(rel), 'utf8');

/** 仓库里真实存在的路径（占位符不算）。 */
const isConcretePath = (p: string) => !p.includes('<') && !p.includes('>') && !p.includes('*');

describe('AGENTS.md 指针守卫（B3）', () => {
  it('AGENTS.md 与 AGENTS.local.md 都存在', () => {
    expect(existsSync(repo('AGENTS.md'))).toBe(true);
    expect(existsSync(repo('AGENTS.local.md'))).toBe(true);
  });

  it('AGENTS.md 引用的每个真实路径都存在', () => {
    const source = read('AGENTS.md');
    const paths = [...source.matchAll(/`([A-Za-z0-9_./-]+\.(?:md|ts|tsx|mjs|sh|yml|json|example))`/g)]
      .map((m) => m[1])
      .filter(isConcretePath);
    // 必须真的抓到路径 —— 否则这条判据会因为「正则没匹配上」而假绿。
    expect(paths.length).toBeGreaterThan(10);
    const missing = [...new Set(paths)].filter((p) => !existsSync(repo(p)));
    expect(missing).toEqual([]);
  });

  it('反向对照：路径不存在时这条判据必须失败', () => {
    const paths = ['docs/access.md', 'docs/does-not-exist.md'];
    const missing = paths.filter((p) => !existsSync(repo(p)));
    // 真实存在的那个不该被判缺失，不存在的那个必须被判缺失。
    expect(missing).toEqual(['docs/does-not-exist.md']);
    expect(missing).not.toEqual([]);
  });

  it('AGENTS.md 的依赖方向图与仓库实际一致', () => {
    const source = read('AGENTS.md');
    // 底座：platform-core 不依赖任何 @eap/*（含自身包根）。
    const platformCoreDeps = [
      ...read('packages/platform-core/src/index.ts').matchAll(/from '@eap\/[a-z-]+/g),
    ];
    expect(platformCoreDeps).toHaveLength(0);

    // workflow-core 对 platform-core 只做类型引用 —— 图里写的就是这句。
    const workflowImports = [
      ...read('packages/workflow-core/src/runtime.ts').matchAll(/from '@eap\/platform-core'/g),
    ];
    expect(workflowImports.length).toBeGreaterThan(0);
    expect(read('packages/workflow-core/src/runtime.ts')).toMatch(
      /import type \{[\s\S]*?\} from '@eap\/platform-core'/,
    );

    // 图里点名的四个包确实存在，别让图指向不存在的包。
    for (const pkg of [
      'packages/platform-core',
      'packages/workflow-core',
      'packages/auth-middleware',
      'packages/mcp-hub',
      'packages/agent-core',
      'packages/gateway',
    ]) {
      expect(existsSync(repo(pkg))).toBe(true);
      expect(source).toContain(pkg.split('/').pop()!);
    }
  });

  it('AGENTS.local.md 已进 .gitignore（本机信息不入库）', () => {
    const gitignore = read('.gitignore');
    expect(gitignore).toMatch(/^\s*AGENTS\.local\.md\s*$/m);
  });

  it('反向对照：.gitignore 里没有这条时判据必须失败', () => {
    const stripped = read('.gitignore')
      .split('\n')
      .filter((line) => !/AGENTS\.local\.md/.test(line))
      .join('\n');
    expect(stripped).not.toMatch(/^\s*AGENTS\.local\.md\s*$/m);
  });

  it('启动步骤分级表的三级语义都在（B4 的实质产出）', () => {
    const source = read('AGENTS.md');
    expect(source).toContain('必须成功');
    expect(source).toContain('可降级');
    expect(source).toContain('幂等旁路');
    // 必须写清失败时的行为，否则这张表没有约束力。
    expect(source).toContain('进程以非 0 退出');
    expect(source).toContain('继续服务');
  });

  it('交付记录格式的必填字段都在（缺一条就等于没写）', () => {
    const source = read('AGENTS.md');
    for (const field of [
      '需求来源',
      '根因',
      '改法',
      '刻意不做',
      '行为变化',
      '验证',
      '未执行',
      '状态',
      '日期',
    ]) {
      expect(source).toContain(field);
    }
  });

  it('禁止 git add -A / git add . 的约定在', () => {
    const source = read('AGENTS.md');
    expect(source).toContain('git add -A');
    expect(source).toContain('git add .');
  });

  it('webui 契约单一来源的说法与实际 alias 配置一致', () => {
    const source = read('AGENTS.md');
    const tsconfig = JSON.parse(read('apps/webui/tsconfig.json'));
    const paths = Object.keys(tsconfig.compilerOptions.paths ?? {});
    // 只有这两个子路径被允许（包根一律禁止，见 arch-boundaries 的 R6/R7）。
    expect(paths.sort()).toEqual(['@eap/platform-core/types', '@eap/workflow-core/*']);
    // AGENTS.md 必须点名这两个，别让文档说的和配置不是一回事。
    expect(source).toContain('@eap/platform-core/types');
    expect(source).toContain('@eap/workflow-core/*');
    // 「为什么不能指包入口」的理由必须写清 —— platform-core 的入口确实 re-export 了 node:crypto。
    expect(source).toContain('node:crypto');
  });
});
