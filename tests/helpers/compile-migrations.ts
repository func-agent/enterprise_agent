/**
 * 把**版本化迁移模块**从源码编译到临时目录，给**子进程**用。
 *
 * ## 为什么需要它
 *
 * 演练 ①（`kill -9` 中断）必须在**另一个进程**里跑迁移 ——
 * 被 `kill -9` 的进程不能是测试自己。
 * 而子进程要 import 迁移模块，有三条路，**每条都有问题**：
 *
 * | 方案 | 问题 |
 * |---|---|
 * | import 包入口 `@eap/platform-core` | 走 **dist** —— 忘了 `tsc -b` 就测到**旧产物**，反向验证时**假绿** |
 * | import `dist` 的子路径 | 同上；而且 dist 缺了整个演练跑不起来 |
 * | `node --experimental-strip-types` | **实验特性**；且模块内部的 `./types.js` 说明符解析不到 `types.ts` |
 *
 * → **在这里把源码编译成临时目录里的 `.js`**：
 *
 * - TypeScript 编译器本来就是 devDependency（`tests/arch-boundaries.test.ts` 已在用）；
 * - `transpileModule` **保留** `import ... from './types.js'` 这类说明符 ——
 *   临时目录里正好有 `types.js`，**说明符天然解析得上**，不需要任何 loader 钩子；
 * - 于是子进程跑的是**当前源码**：不依赖 dist、不依赖实验特性、
 *   也不会因为「改了源码忘了构建」而测到旧代码。
 *
 * ## 临时目录里的三个细节
 *
 * 1. **必须写 `package.json`（`{"type":"module"}`）** ——
 *    `/tmp` 下没有 package.json，Node 会按 CommonJS 解释 `.js`，
 *    而迁移模块是 ESM（`export *` / `import`）。
 * 2. **必须软链 `node_modules`** ——
 *    临时目录在仓库外，Node 逐级向上找 `node_modules` 找不到 `/opt/agent/node_modules`，
 *    `better-sqlite3` / `pg` 就**解析不上**。
 * 3. **必须保留源码的相对目录结构** ——
 *    两端 driver 会 `import { config } from '../../config.js'`
 *    （超时预算走平台配置项，AGENTS.md §1.3）——
 *    这个说明符**逃出了迁移目录**，所以临时布局里也得能解析到：
 *    `<module>/store/migrations/*.js` + `<module>/config.js`。
 *    扁平布局（`<module>/*.js`）会让它解析到**临时目录之外** → 子进程起不来。
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

/**
 * 仓库根的路径。
 *
 * 本文件在 `tests/helpers/` 下，比 `tests/` 深一层 ——
 * 所以是 `../../` 而不是 `../`。
 */
const repo = (rel: string) => fileURLToPath(new URL(`../../${rel}`, import.meta.url));

/** 迁移模块的源码目录（相对仓库根）。 */
const MIGRATIONS_SRC = 'packages/platform-core/src/store/migrations';

/**
 * 迁移模块**之外**、但被它引用的源码文件（相对仓库根）。
 *
 * 目前有：
 *  · 平台配置（`config.ts`）—— 它**没有自己的 import**；
 *  · 技能模块（`store/skill.ts`）—— 迁移 0007 从它 import 技能表的 DDL 常量
 *    （**单一来源**：init() 的实时建表与迁移脚本必须是同一份文本，
 *    否则结构 diff 引擎会报「多表/少表」）。它只有 `import type`（编译期擦除），
 *    所以搬一份就够，不需要把整个 `src` 树搬过来。
 */
const EXTRA_SOURCES = [
  'packages/platform-core/src/config.ts',
  'packages/platform-core/src/store/skill.ts',
];

/** 递归列出目录下的 `.ts` 文件。 */
function listTsFiles(root: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) out.push(...listTsFiles(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out.sort();
}

/** 编译产物所在的临时目录（含 `node_modules` 软链）。 */
export interface CompiledMigrations {
  /** 模块目录 —— 子进程从这里 `import` 迁移模块（`store/migrations/index.js`）。 */
  moduleDir: string;
  /** 清理临时目录。 */
  cleanup(): void;
}

/**
 * 把迁移模块编译到临时目录。
 *
 * @returns 编译产物位置与清理函数。
 */
export function compileMigrations(): CompiledMigrations {
  const root = mkdtempSync(join(tmpdir(), 'eap-migration-'));
  const moduleDir = join(root, 'module');
  mkdirSync(moduleDir, { recursive: true });

  // ① 临时目录里的 .js 必须按 ESM 解释。
  writeFileSync(join(moduleDir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
  // ② 让子进程在临时目录里也能解析 better-sqlite3 / pg。
  symlinkSync(repo('node_modules'), join(moduleDir, 'node_modules'), 'dir');

  const sourceRoot = repo(MIGRATIONS_SRC);
  // —— 保留**源码的相对结构**：`<module>/store/migrations/**`。
  //    两端 driver 的 `../../config.js` 靠它才解析得到。
  const srcRoot = repo('packages/platform-core/src');
  const files = [
    ...listTsFiles(sourceRoot),
    ...EXTRA_SOURCES.map((rel) => repo(rel)),
  ];
  for (const file of files) {
    const outputPath = join(moduleDir, relative(srcRoot, file).replace(/\.ts$/, '.js'));
    mkdirSync(dirname(outputPath), { recursive: true });
    const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
      fileName: file,
    });
    writeFileSync(outputPath, outputText, 'utf8');
  }

  return {
    moduleDir,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
