import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * 分层依赖守卫（路线图 Batch 1 / B1）。
 *
 * **为什么要有这条**：依赖方向一旦被悄悄改掉，编译仍然能过，
 * 但「内层不依赖外层」这条架构约束就悄悄没了 —— 直到某天出现循环依赖或打包体积问题。
 * 正则抓不到 `export * from` / `export { x } from` / `import type` 的区别，
 * 所以这里用 **TypeScript 的 compiler API** 解析真实 AST。
 *
 * **不用豁免清单**：当前依赖图本来就干净，直接「恒 0」断言。
 * 一旦真的需要豁免，那本身就是架构信号，应该走评审而不是加一行白名单。
 *
 * **判据自检**：`describe` 最后一块用合成样本钉住「必须报 / 必须过」，
 * 覆盖 `import`、`import type`、`export * from`、`export { x } from`、动态 `import()` 五种形态。
 */

/** 仓库根（测试文件在 `tests/` 下，所以要往上一级）。 */
const repo = (rel: string) => fileURLToPath(new URL(`../${rel}`, import.meta.url));

/** 被扫描的源码根目录。 */
const ROOTS: Record<string, string> = {
  'platform-core': 'packages/platform-core/src',
  'workflow-core': 'packages/workflow-core/src',
  'auth-middleware': 'packages/auth-middleware/src',
  'mcp-hub': 'packages/mcp-hub/src',
  'agent-core': 'packages/agent-core/src',
  gateway: 'packages/gateway/src',
  webui: 'apps/webui/src',
};

/** 规则：某包不得 import 的 `@eap/*` 包名（空数组 = 不得 import 任何 `@eap/*`）。 */
const FORBIDDEN: Record<string, string[]> = {
  // R1 内核层不依赖任何其它内部包 —— 也不允许走自己的包根（那是循环依赖）。
  'platform-core': ['platform-core', 'workflow-core', 'auth-middleware', 'mcp-hub', 'agent-core', 'gateway'],
  // R2 workflow-core 只向下依赖 platform-core。
  'workflow-core': ['agent-core', 'gateway', 'mcp-hub', 'auth-middleware'],
  // R3 auth-middleware 同上。
  'auth-middleware': ['workflow-core', 'agent-core', 'gateway', 'mcp-hub'],
  // R4 mcp-hub 不依赖工作流与 Agent 层。
  'mcp-hub': ['workflow-core', 'agent-core', 'gateway'],
  // R5 agent-core 不反向依赖网关与 MCP Hub（它们在上层）。
  'agent-core': ['gateway', 'mcp-hub'],
};

/** webui 允许的 `@eap/platform-core` 子路径（只允许类型）。 */
const WEBUI_ALLOWED_PLATFORM = ['@eap/platform-core/types'];
/** webui 允许的 `@eap/workflow-core` 子路径。 */
const WEBUI_ALLOWED_WORKFLOW = [
  '@eap/workflow-core/condition',
  '@eap/workflow-core/refs',
  '@eap/workflow-core/types',
  '@eap/workflow-core/validate',
];

/** 递归列出目录下的 .ts / .tsx 文件。 */
async function listSources(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      out.push(...(await listSources(full)));
    } else if (/\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/**
 * 用 compiler API 抽出一个文件里引用的所有模块说明符。
 *
 * 覆盖：import / import type / import 'x' / export * from / export { x } from /
 * export type { x } from / 动态 import('x')。
 */
export function collectModuleSpecifiers(source: string, fileName = 'sample.ts'): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.ESNext, true);
  const specs: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      specs.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      specs.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      specs.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return specs;
}

/** 从 `@eap/xxx/yyy` 里取出包名 `xxx`。 */
function packageOf(specifier: string): string | undefined {
  const m = /^@eap\/([a-z-]+)(?:\/|$)/.exec(specifier);
  return m?.[1];
}

/** 收集某个源码根下所有对指定包的引用（返回可读的位置列表）。 */
async function findImportsOf(root: string, target: string): Promise<string[]> {
  const offenders: string[] = [];
  for (const file of await listSources(repo(root))) {
    const source = await readFile(file, 'utf8');
    for (const spec of collectModuleSpecifiers(source, file)) {
      if (packageOf(spec) === target) {
        offenders.push(`${file.replace(repo(''), '')} → ${spec}`);
      }
    }
  }
  return offenders;
}

describe('分层依赖方向', () => {
  for (const [pkg, forbidden] of Object.entries(FORBIDDEN)) {
    it(`${pkg} 不得依赖 ${forbidden.map((f) => `@eap/${f}`).join(' / ')}`, async () => {
      const offenders: string[] = [];
      for (const target of forbidden) {
        offenders.push(...(await findImportsOf(ROOTS[pkg], target)));
      }
      expect(offenders).toEqual([]);
    });
  }

  it('webui 不得 import @eap/platform-core 包根，只能用 @eap/platform-core/types', async () => {
    const offenders: string[] = [];
    for (const file of await listSources(repo(ROOTS.webui))) {
      const source = await readFile(file, 'utf8');
      for (const spec of collectModuleSpecifiers(source, file)) {
        if (packageOf(spec) === 'platform-core' && !WEBUI_ALLOWED_PLATFORM.includes(spec)) {
          offenders.push(`${file.replace(repo(''), '')} → ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('webui 不得 import @eap/workflow-core 包根，只能用白名单子路径', async () => {
    const offenders: string[] = [];
    for (const file of await listSources(repo(ROOTS.webui))) {
      const source = await readFile(file, 'utf8');
      for (const spec of collectModuleSpecifiers(source, file)) {
        if (packageOf(spec) === 'workflow-core' && !WEBUI_ALLOWED_WORKFLOW.includes(spec)) {
          offenders.push(`${file.replace(repo(''), '')} → ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('分层依赖守卫的判据自检', () => {
  it('能识别五种模块引用形态', () => {
    const source = [
      "import { a } from '@eap/gateway';",
      "import type { B } from '@eap/gateway';",
      "import '@eap/gateway';",
      "export * from '@eap/gateway';",
      "export { c } from '@eap/gateway';",
      "export type { D } from '@eap/gateway';",
      "const e = await import('@eap/gateway');",
      "import { ok } from './local.js';",
    ].join('\n');
    const specs = collectModuleSpecifiers(source);
    expect(specs.filter((s) => s === '@eap/gateway')).toHaveLength(7);
    expect(specs).toContain('./local.js');
    expect(specs).not.toContain('@eap/agent-core');
  });

  it('必须过：合法的向下依赖不会被误报', () => {
    const source = [
      "import { config } from '@eap/platform-core';",
      "import type { Identity } from '@eap/platform-core/types';",
      "import { validateDefinition } from '@eap/workflow-core/validate';",
    ].join('\n');
    const specs = collectModuleSpecifiers(source);
    expect(specs.filter((s) => packageOf(s) === 'platform-core')).toHaveLength(2);
    expect(specs.filter((s) => packageOf(s) === 'workflow-core')).toHaveLength(1);
  });

  it('必须报：反向依赖会被抓到', () => {
    const source = "import { thing } from '@eap/gateway';";
    expect(packageOf(collectModuleSpecifiers(source)[0])).toBe('gateway');
    // 网关在上层，platform-core 依赖它就是反向。
    expect(FORBIDDEN['platform-core']).toContain('gateway');
  });
});
