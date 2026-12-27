import { readFile, readdir, stat } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

/**
 * 工作流代码包的依赖面守卫。
 *
 * `packages/workflow-core` 只把 `@eap/platform-core` 当作**类型**来源，
 * 运行时不加载它 —— 因此它必须留在 devDependencies，
 * 否则会把整个 platform-core 拖进生产安装面。
 */

/** G-5：包依赖矩阵（生产运行时允许的 `@eap/*` 内部依赖，来自 AGENTS.md 依赖方向图）。 */
const INTERNAL_RUNTIME_MATRIX: Record<string, readonly string[]> = {
  'platform-core': [],
  // workflow-core 只允许 `import type` 引用 platform-core（下面的矩阵只查运行时导入）
  'workflow-core': [],
  'auth-middleware': ['platform-core'],
  'mcp-hub': ['platform-core'],
  gateway: ['platform-core', 'auth-middleware', 'mcp-hub'],
  'agent-core': ['platform-core', 'auth-middleware', 'workflow-core'],
  'workflow-worker': ['platform-core', 'workflow-core', 'agent-core'],
};

/** 抽出一段源码里的运行时 `@eap/*` 导入包名（先剔除 `import type`）。 */
function runtimeInternalImports(content: string): string[] {
  const stripped = content.replace(/import\s+type\s+[^;]*?from\s+'[^']+';/g, '');
  const found = new Set<string>();
  for (const match of stripped.matchAll(/from\s+'@eap\/([a-z-]+)(?:\/[^']*)?'/g)) {
    found.add(match[1]);
  }
  return [...found].sort();
}

/** 清单层面的内部依赖（只查 dependencies，devDependencies 不算生产运行时依赖）。 */
function manifestInternalViolations(
  pkg: string,
  dependencies: Record<string, string> | undefined,
  matrix: Record<string, readonly string[]> = INTERNAL_RUNTIME_MATRIX,
): string[] {
  const allowed = new Set(matrix[pkg] ?? []);
  const declared = Object.keys(dependencies ?? {}).filter((name) => name.startsWith('@eap/'));
  return declared
    .filter((name) => !allowed.has(name.slice('@eap/'.length)))
    .sort();
}

/** 构建产物里是否出现 platform-core 的运行时引用（G-4 判据，单独抽出便于变异自检）。 */
function distHasPlatformCore(content: string): boolean {
  return content.includes('@eap/platform-core');
}
describe('工作流代码包依赖面', () => {
  it('platform-core 只是开发期依赖，不进入生产安装面', async () => {
    const manifest = JSON.parse(
      await readFile(new URL('../packages/workflow-core/package.json', import.meta.url), 'utf8'),
    );
    expect(manifest.dependencies ?? {}).not.toHaveProperty('@eap/platform-core');
    expect(manifest.devDependencies?.['@eap/platform-core']).toBe('1.0.0');
  });

  it('源码只做类型导入，不产生运行时依赖', async () => {
    const sourceDir = new URL('../packages/workflow-core/src/', import.meta.url);
    // G-4：递归扫描 —— 子目录里的源码不能被静默漏掉。
    const files = await readdir(sourceDir, { recursive: true });
    const offenders: string[] = [];
    for (const file of files) {
      const name = String(file);
      if (!name.endsWith('.ts')) continue;
      const content = await readFile(new URL(name, sourceDir), 'utf8');
      // 先去掉类型导入，剩下的才是真正的运行时导入。
      const runtimeImports = content
        .replace(/import\s+type\s+[^;]*?from\s+'[^']+';/g, '')
        .matchAll(/import\s+[^;]*?from\s+'@eap\/platform-core'/g);
      for (const match of runtimeImports) offenders.push(`${name}: ${match[0]}`);
    }
    expect(offenders).toEqual([]);
  });

  it('G-5：全部 workspace 包的内部依赖矩阵与架构方向一致（含 workflow-worker）', async () => {
    const packagesDir = new URL('../packages/', import.meta.url);
    const entries = await readdir(packagesDir, { withFileTypes: true });
    const workspace = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
    expect(workspace).toEqual(Object.keys(INTERNAL_RUNTIME_MATRIX).sort());
    for (const pkg of workspace) {
      const manifest = JSON.parse(await readFile(new URL(`${pkg}/package.json`, packagesDir), 'utf8'));
      expect(
        manifestInternalViolations(pkg, manifest.dependencies),
        `${pkg}/package.json 声明了未经允许的内部运行时依赖`,
      ).toEqual([]);
    }
  });

  it('G-5：全部包源码的运行时 @eap 导入不越界（含 workflow-worker）', async () => {
    const packagesDir = new URL('../packages/', import.meta.url);
    const offenders: string[] = [];
    for (const [pkg, allowed] of Object.entries(INTERNAL_RUNTIME_MATRIX)) {
      const srcDir = new URL(`${pkg}/src/`, packagesDir);
      const files = await readdir(srcDir, { recursive: true }).catch(() => []);
      for (const file of files) {
        const name = String(file);
        if (!/\.tsx?$/.test(name)) continue;
        const content = await readFile(new URL(name, srcDir), 'utf8');
        for (const dep of runtimeInternalImports(content)) {
          if (dep === pkg || !allowed.includes(dep)) offenders.push(`${pkg}/src/${name} → @eap/${dep}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('生产源码不再包含 V1 整图调度器、审批定时器或手动 resume 协议', async () => {
    const runtime = await readFile(new URL('../packages/workflow-core/src/runtime.ts', import.meta.url), 'utf8');
    for (const legacy of ['runActive', 'scheduleApprovalTimeout', 'approvalTimers', 'async execute(', 'async resume(']) {
      expect(runtime).not.toContain(legacy);
    }
    const service = await readFile(new URL('../packages/agent-core/src/workflow/service.ts', import.meta.url), 'utf8');
    expect(service).not.toContain('this.runtime.execute(');
    expect(service).not.toContain('this.runtime.resume(');
    const routes = await readFile(new URL('../packages/agent-core/src/workflow/run-routes.ts', import.meta.url), 'utf8');
    expect(routes).not.toContain("'/:id/resume'");
  });

  it('已失效的 V1 配置项不得回到配置中心', async () => {
    // V1 调度器删掉后，这几个配置项已无消费方 —— 留着只会让人以为改它们有用。
    // 守卫必须覆盖 config.ts：V1 调度相关的配置正是从那里删的。
    const config = await readFile(new URL('../packages/platform-core/src/config.ts', import.meta.url), 'utf8');
    for (const dead of [
      'WORKFLOW_MAX_RETRIES',
      'WORKFLOW_RETRY_DELAY_MS',
      'WORKFLOW_WAITING_APPROVAL_WARN_MS',
    ]) {
      expect(config).not.toContain(dead);
    }
    // 反向验证：把配置项塞回去，判据必须变红（否则这条守卫只是摆设）。
    const polluted = config.replace(
      "  workflow: {",
      "  workflow: {\n    maxRetries: num('WORKFLOW_MAX_RETRIES', 2),",
    );
    expect(polluted).toContain('WORKFLOW_MAX_RETRIES');
  });

  it('构建产物没有 platform-core 的运行时导入', async () => {
    const distDir = new URL('../packages/workflow-core/dist/', import.meta.url);
    let exists = true;
    try {
      await stat(distDir);
    } catch {
      exists = false;
    }
    // G-4：缺产物不再静默跳过 —— 这是产物级守卫，本地/CI 都先 `npm run build`。
    expect(exists, 'packages/workflow-core/dist 不存在：请先运行 npm run build（G-4 守卫不静默跳过）').toBe(true);
    const files = await readdir(distDir, { recursive: true });
    const offenders: string[] = [];
    for (const file of files) {
      const name = String(file);
      if (!name.endsWith('.js')) continue;
      const content = await readFile(new URL(name, distDir), 'utf8');
      if (distHasPlatformCore(content)) offenders.push(name);
    }
    expect(offenders).toEqual([]);
  });

  it('G-7：依赖矩阵与产物扫描判据的变异自检（故意写坏必须被抓到）', () => {
    expect(manifestInternalViolations('platform-core', { '@eap/gateway': '1.0.0' })).toEqual(['@eap/gateway']);
    expect(manifestInternalViolations('gateway', { '@eap/agent-core': '1.0.0' })).toEqual(['@eap/agent-core']);
    expect(manifestInternalViolations('gateway', { '@eap/platform-core': '1.0.0' })).toEqual([]);
    expect(runtimeInternalImports("import { x } from '@eap/gateway';")).toEqual(['gateway']);
    expect(runtimeInternalImports("import type { X } from '@eap/gateway';")).toEqual([]);
    expect(runtimeInternalImports("import { y } from './local.js';")).toEqual([]);
    expect(distHasPlatformCore("import { a } from '@eap/platform-core';")).toBe(true);
    expect(distHasPlatformCore("export const ok = 1;")).toBe(false);
  });
});
