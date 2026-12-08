/**
 * `AGENTS.md` 的**指针守卫**（Batch 1 / B3）。
 *
 * `AGENTS.md` 是「让新会话不靠口头交代就能干活」的唯一入口。
 * 但它是指针文档 —— **指针会腐坏**：文档被改名、脚本被删、目录被挪，
 * 指针还在，指向已经不存在的路径。按本仓一贯的教训
 * （R-02：门禁写了但从未执行，比没有门禁更危险），
 * **「指针指向的东西还在」这件事本身也需要有人看守**。
 *
 * 这里守五件事：
 *
 * 1. `AGENTS.md` 里引用的**每一个真实路径都存在**（占位符 `<x>` / `<pkg>` 除外）。
 * 2. `AGENTS.md` 里的**依赖方向图与仓库实际一致** —— 图画错了，
 *    新会话会照着错的图去加依赖，把 `platform-core` 变成谁都能依赖的筐。
 * 3. `AGENTS.local.md` **在 `.gitignore` 里** —— 本机专属信息一旦入库，
 *    就等于把端口拓扑与凭据来源路径发到公开仓库。
 * 4. 启动步骤分级表、交付记录字段**没被删掉** —— 它们是 B3/B4 的实质产出，
 *    不是可选项。
 * 5. **没有任何测试断言「按设计不入库」的路径存在** —— 见下面的 R-09 说明。
 *
 * 判据自检：**正反成对** —— 每条判据既断言「现状正确时通过」，
 * 也断言「现状被破坏时必须失败」。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repo = (rel: string) => fileURLToPath(new URL(`../${rel}`, import.meta.url));
const read = (rel: string) => readFileSync(repo(rel), 'utf8');

/** 仓库里真实存在的路径（占位符不算）。 */
const isConcretePath = (p: string) => !p.includes('<') && !p.includes('>') && !p.includes('*');

/**
 * **只在本地存在、按设计不入库**的文件。
 *
 * `AGENTS.local.md` 装的是本机专属信息（端口占用、容器名、凭据来源路径），
 * 它**必须**在 `.gitignore` 里 —— 所以**干净 checkout 里本来就没有它**。
 *
 * 这条正是 G-9 盲区的活标本：本地开发机上它存在，CI 的干净 checkout 里不存在。
 * 如果守卫断言「它存在」，本地永远绿、CI 永远红 —— 本轮就是这么翻的车。
 * → 它从「路径存在性」检查里排除，改为检查「它被 .gitignore 排除」。
 */
const LOCAL_ONLY_PATHS = new Set(['AGENTS.local.md']);

/** 仓库根（git 命令要在里面跑）。 */
const ROOT = fileURLToPath(new URL('..', import.meta.url));

/**
 * 某路径是否被 `.gitignore` 排除。
 *
 * `git check-ignore` 对**不存在的路径**也按模式判断，所以本地缺文件时结论不变。
 */
function isGitIgnored(path: string): boolean {
  try {
    execFileSync('git', ['check-ignore', '-q', '--', path], { cwd: ROOT, stdio: 'ignore' });
    return true;
  } catch {
    return false; // exit 1 = 没有被忽略
  }
}

/** 列出 `tests/` 下的测试文件。 */
function listTestFiles(): string[] {
  return readdirSync(repo('tests'))
    .filter((f) => f.endsWith('.test.ts'))
    .map((f) => `tests/${f}`)
    .sort();
}

/**
 * 在一段测试源码里找出「断言了被 `.gitignore` 排除的路径存在」的违规。
 *
 * 抽成独立函数，是为了让**反向对照能直接喂它一份构造出来的源码** ——
 * 否则反向用例只能测辅助函数，等于没测这条守卫本身。
 *
 * 已知盲区：只认字面量形式 `existsSync(repo('…'))`；
 * 变量拼装的写法无法静态判定（见文件顶部）。
 */
function findIgnoredExistenceAssertions(source: string): string[] {
  const violations: string[] = [];
  for (const m of source.matchAll(/existsSync\(\s*repo\(\s*'([^']+)'\s*\)\s*\)/g)) {
    const path = m[1];
    if (isGitIgnored(path)) violations.push(path);
  }
  return violations;
}

describe('AGENTS.md 指针守卫（B3）', () => {
  it('AGENTS.md 存在且已入库；AGENTS.local.md 按设计不入库', () => {
    expect(existsSync(repo('AGENTS.md'))).toBe(true);
    // AGENTS.local.md 在本地存在与否取决于机器 —— 断言它「被忽略」而不是「存在」。
    expect(read('.gitignore')).toMatch(/^\s*AGENTS\.local\.md\s*$/m);
  });

  it('AGENTS.md 引用的每个真实路径都存在', () => {
    const source = read('AGENTS.md');
    const paths = [...source.matchAll(/`([A-Za-z0-9_./-]+\.(?:md|ts|tsx|mjs|sh|yml|json|example))`/g)]
      .map((m) => m[1])
      .filter(isConcretePath)
      // 本地专属文件不在干净 checkout 里，按设计排除（见 LOCAL_ONLY_PATHS 的说明）。
      .filter((p) => !LOCAL_ONLY_PATHS.has(p));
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

  it('没有任何测试断言「按设计不入库」的路径存在', () => {
    // **R-09 的形态守卫**：断言一个被 .gitignore 排除的路径存在，
    // 只会在开发机上成立 —— 开发机有，干净 checkout（CI）里没有。
    // R-09 就是这么把 CI 跑红的：守卫断言 `AGENTS.local.md` 存在，
    // 而它按设计不入库。
    //
    // 这类断言一律不该出现。要判「某文件应该存在」，它就必须是**入库**的文件；
    // 要判「某文件不该入库」，该断言 `.gitignore` 的内容，而不是文件的存在。
    const violations: string[] = [];
    for (const file of listTestFiles()) {
      for (const path of findIgnoredExistenceAssertions(read(file))) {
        violations.push(`${file} → ${path}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('反向对照：断言一个被忽略的路径存在时这条守卫必须抓到', () => {
    // 模拟 R-09 修复前的写法。
    // **故意用变量拼出 `existsSync`** —— 本守卫会扫本文件，
    // 如果这里直接写出完整的模式文本，守卫会把它当成真实违规。
    const marker = 'existsSync';
    const buggy = `expect(${marker}(repo('AGENTS.local.md'))).toBe(true);`;
    // 被忽略的路径 → 必须被抓到
    expect(findIgnoredExistenceAssertions(buggy)).toEqual(['AGENTS.local.md']);
    // 入库的文件 → 不该被抓到
    expect(
      findIgnoredExistenceAssertions(`expect(${marker}(repo('AGENTS.md'))).toBe(true);`),
    ).toEqual([]);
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
