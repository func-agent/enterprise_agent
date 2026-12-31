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
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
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

/** 登记表里提到、但磁盘上不存在的测试文件（文档死链） */
function staleRegisteredTests(guardsText: string, diskFiles: readonly string[]): string[] {
  const disk = new Set(diskFiles);
  return [...registeredTests(guardsText)].filter((file) => !disk.has(file)).sort();
}

/** 任意文档文本里引用、但磁盘上不存在的 `tests/*.test.ts`（跨文档死链机检） */
function missingTestRefs(docText: string, diskFiles: readonly string[]): string[] {
  const disk = new Set(diskFiles);
  const missing = new Set<string>();
  for (const match of docText.matchAll(/tests\/([\w.-]+\.test\.ts)/g)) {
    if (!disk.has(match[1]!)) missing.add(match[1]!);
  }
  return [...missing].sort();
}

/**
 * 从 §六 汇总表里解析「✅ | **N 个测试文件**」的声明数。
 * 这一行长期靠人工同步，历史上多次落后于磁盘（如 132 / 137 / 138）；
 * 解析失败返回 undefined，由用例显式判红而不是静默跳过。
 */
function summaryTestFileCount(guardsText: string): number | undefined {
  const match = /^\|\s*✅\s*\|\s*\*\*(\d+)\s*个测试文件\*\*/m.exec(guardsText);
  return match ? Number(match[1]) : undefined;
}

interface GuardsSectionCount {
  name: string;
  declared: number | undefined;
  rows: number;
}

/**
 * 解析 §三 每个小节标题里的「N 个」与表内 `tests/` 行数。
 * 标题形态既有 `### 知识库与数据（24 个）` 也有 `### 技能（Skills，6 个）` / `### 平台…（45 个；…）`。
 */
function sectionRowCounts(guardsText: string): GuardsSectionCount[] {
  const lines = guardsText.split('\n');
  const start = lines.findIndex((line) => line.startsWith('## 三、'));
  const end = lines.findIndex((line, index) => index > start && line.startsWith('## 四、'));
  if (start < 0 || end < 0) return [];
  const out: GuardsSectionCount[] = [];
  let current: GuardsSectionCount | null = null;
  for (const line of lines.slice(start + 1, end)) {
    const heading = /^### (.+)$/.exec(line);
    if (heading) {
      const title = heading[1]!;
      const declaredMatch = /（[^）]*?(\d+)\s*个/.exec(title);
      const name = title.replace(/（.*$/, '').trim();
      current = { name, declared: declaredMatch ? Number(declaredMatch[1]) : undefined, rows: 0 };
      out.push(current);
      continue;
    }
    if (current && /^\| `tests\/[^`]+\.test\.ts`/.test(line)) current.rows += 1;
  }
  return out;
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

  it('反向：guards.md 提到的测试文件都必须真实存在（不许文档死链）', () => {
    const stale = staleRegisteredTests(guardsText, diskFiles);
    expect(stale, `guards.md 引用了不存在的测试文件：${stale.join(', ')}`).toEqual([]);
  });

  it('§六 汇总表「N 个测试文件」与磁盘实际测试文件数一致', () => {
    const declared = summaryTestFileCount(guardsText);
    expect(declared, 'docs/guards.md §六 汇总行缺少「**N 个测试文件**」').toBeDefined();
    expect(declared, `docs/guards.md §六 写 ${declared} 个测试文件、磁盘实际 ${diskFiles.length} 个`)
      .toBe(diskFiles.length);
  });

  it('反向自检：汇总行数字写错会被同一个函数抓出来', () => {
    const sample = '| ✅ | **138 个测试文件** + 1 个 CI 配置项 | 见 §一 |';
    expect(summaryTestFileCount(sample)).toBe(138);
    const broken = sample.replace('138', '132');
    expect(summaryTestFileCount(broken)).toBe(132);
    expect(summaryTestFileCount(broken)).not.toBe(138);
    expect(summaryTestFileCount('| ✅ | **若干测试文件** | x |')).toBeUndefined();
  });

  it('§三 每个小节标题里的「N 个」与表内 tests/ 行数一致', () => {
    const sections = sectionRowCounts(guardsText);
    expect(sections.length).toBeGreaterThanOrEqual(8);
    for (const section of sections) {
      expect(section.declared, `小节「${section.name}」标题缺少数目`).toBeDefined();
      expect(section.declared, `小节「${section.name}」标题写 ${section.declared} 个、表内实际 ${section.rows} 行`)
        .toBe(section.rows);
    }
  });

  it('docs/*.md 与 README 引用的 scripts/* 文件真实存在', () => {
    const docs = readdirSync(resolve(ROOT, 'docs'))
      .filter((name) => name.endsWith('.md'))
      .map((name) => resolve(ROOT, 'docs', name));
    docs.push(resolve(ROOT, 'README.md'));
    const missing: string[] = [];
    for (const file of docs) {
      const content = readFileSync(file, 'utf8');
      for (const match of content.matchAll(/scripts\/[A-Za-z0-9_.-]+\.(?:mjs|ts|sh)/g)) {
        if (!existsSync(resolve(ROOT, match[0]))) missing.push(`${match[0]}（${file.slice(ROOT.length + 1)}）`);
      }
    }
    expect(missing, `文档引用了不存在的脚本：${missing.join(', ')}`).toEqual([]);
  });

  it('docs/*.md 与 README 引用的 tests/*.test.ts 都真实存在（跨文档死链机检）', () => {
    const docs = readdirSync(resolve(ROOT, 'docs'))
      .filter((name) => name.endsWith('.md'))
      .map((name) => resolve(ROOT, 'docs', name));
    docs.push(resolve(ROOT, 'README.md'));
    const missing: string[] = [];
    for (const file of docs) {
      const content = readFileSync(file, 'utf8');
      for (const name of missingTestRefs(content, diskFiles)) {
        missing.push(`tests/${name}（${file.slice(ROOT.length + 1)}）`);
      }
    }
    expect(missing, `文档引用了不存在的测试文件：${missing.join(', ')}`).toEqual([]);
  });

  it('反向自检：跨文档死链会被同一个函数抓出来', () => {
    expect(missingTestRefs('见 `tests/ghost.test.ts`', ['real.test.ts'])).toEqual(['ghost.test.ts']);
    expect(missingTestRefs('见 `tests/real.test.ts`', ['real.test.ts'])).toEqual([]);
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

  it('反向自检：小节标题计数写错会被同一个解析函数抓出来', () => {
    const doc = [
      '## 三、行为质量门禁',
      '### 甲（2 个）',
      '| `tests/a.test.ts` | x | y | ✅ |',
      '| `tests/b.test.ts` | x | y | ✅ |',
      '### 乙（Skills，1 个）',
      '| `tests/c.test.ts` | x | y | ✅ |',
      '## 四、不在 CI',
    ].join('\n');
    const parsed = sectionRowCounts(doc);
    expect(parsed).toEqual([
      { name: '甲', declared: 2, rows: 2 },
      { name: '乙', declared: 1, rows: 1 },
    ]);
    const broken = doc.replace('### 甲（2 个）', '### 甲（3 个）');
    expect(sectionRowCounts(broken).find((item) => item.name === '甲')?.rows).not.toBe(3);
  });
});

describe('文档中的浏览器脚本断言数机检', () => {
  it('无循环计数的脚本：check( 调用数 = 文档声明项数（含反向自检）', () => {
    const guardsText = readFileSync(resolve(ROOT, 'docs/guards.md'), 'utf8');
    const samples = [
      { file: 'scripts/verify-console-a11y.mjs', declared: 29 },
      { file: 'scripts/verify-console-perf.mjs', declared: 6 },
    ];
    for (const sample of samples) {
      const source = readFileSync(resolve(ROOT, sample.file), 'utf8');
      const calls = (source.match(/\bcheck\(/g) ?? []).length - 1; // 减去函数定义 check(
      expect(calls, `${sample.file} 的 check( 调用数应为 ${sample.declared}`).toBe(sample.declared);
      expect(guardsText).toContain(`**${sample.declared} 项**`);
    }
    // 反向自检：声明数写错时能识别差异
    const wrong = 22 + 1;
    const source = readFileSync(resolve(ROOT, 'scripts/verify-console-a11y.mjs'), 'utf8');
    const calls = (source.match(/\bcheck\(/g) ?? []).length - 1;
    expect(calls).not.toBe(wrong);
  });
});

describe('前后端接口契约', () => {
  it('前端 API 模块里的 /v1 路径均在网关路由中登记', () => {
    const routesDir = resolve(ROOT, 'packages/gateway/src/routes');
    const routeSources = readdirSync(routesDir)
      .filter((name) => name.endsWith('.ts'))
      .map((name) => readFileSync(resolve(routesDir, name), 'utf8'))
      .join('\n');
    const routePaths: string[] = [];
    for (const match of routeSources.matchAll(/router\.(?:get|post|put|delete|patch)\(\s*'(\/v1\/[^']+)'/g)) {
      routePaths.push(match[1]!.split('?')[0]!.replace(/\/+$/, '') || '/');
    }
    for (const match of routeSources.matchAll(/router\.use\(\s*'(\/v1\/[^']+)'/g)) {
      routePaths.push(`${match[1]!.replace(/\/+$/, '')}/*`);
    }
    const matchesRoute = (candidate: string): boolean => {
      const cs = candidate.split('/');
      return routePaths.some((route) => {
        const rs = route.split('/');
        if (rs.length !== cs.length) return false;
        return cs.every((seg, idx) => seg === ':param' || rs[idx] === seg || rs[idx]?.startsWith(':'));
      });
    };
    const apiFiles = [
      ...readdirSync(resolve(ROOT, 'apps/webui/src/api')).filter((f) => f.endsWith('.ts')).map((f) => `api/${f}`),
      'api.ts',
    ];
    const missing: string[] = [];
    let checked = 0;
    for (const file of apiFiles) {
      const source = readFileSync(resolve(ROOT, 'apps/webui/src', file), 'utf8');
      for (const match of source.matchAll(/['"`](\/v1\/[^'"`]*)['"`]/g)) {
        let raw = match[1]!;
        // 截掉紧跟其后的模板表达式（如 `${query}`）与静态 query
        raw = raw.split('?')[0]!;
        let out = '';
        for (let i = 0; i < raw.length; i += 1) {
          if (raw[i] === '$' && raw[i + 1] === '{') {
            if (i === 0 || raw[i - 1] === '/') {
              out += ':param';
              const close = raw.indexOf('}', i);
              if (close < 0) break;
              i = close;
              continue;
            }
            break;
          }
          out += raw[i];
        }
        const candidate = out.replace(/\/+$/, '') || '/v1';
        checked += 1;
        if (!matchesRoute(candidate)) missing.push(`${file}: ${match[1]}`);
      }
    }
    expect(checked).toBeGreaterThan(30);
    expect(missing, `以下前端 /v1 路径在网关路由中找不到对应登记：\n${missing.join('\n')}`).toEqual([]);
  });
});

describe('路由地图与路由唯一性', () => {
  it('docs/route-map.md 覆盖网关全部 /v1 路由且无重复 method+path', () => {
    const routesDir = resolve(ROOT, 'packages/gateway/src/routes');
    const seen = new Set<string>();
    const duplicates: string[] = [];
    const allRoutes: string[] = [];
    for (const file of readdirSync(routesDir).filter((name) => name.endsWith('.ts'))) {
      const source = readFileSync(resolve(routesDir, file), 'utf8');
      for (const match of source.matchAll(/router\.(get|post|put|patch|delete)\(\s*'(\/v1\/[^']+)'/g)) {
        const key = `${match[1]!.toUpperCase()} ${match[2]}`;
        if (seen.has(key)) duplicates.push(key);
        seen.add(key);
        allRoutes.push(key);
      }
    }
    expect(duplicates).toEqual([]);
    expect(allRoutes.length).toBeGreaterThan(50);
    const mapText = readFileSync(resolve(ROOT, 'docs/route-map.md'), 'utf8');
    const missing = allRoutes.filter((line) => {
      const [method, route] = line.split(' ');
      return !mapText.includes(`| ${method} | \`${route}\``);
    });
    expect(missing, `以下路由未出现在 docs/route-map.md（请运行 node scripts/generate-route-map.mjs）：\n${missing.join('\n')}`).toEqual([]);
  });

  it('docs/openapi.json 覆盖网关全部 /v1 HTTP 路由且 operationId 唯一', () => {
    const routesDir = resolve(ROOT, 'packages/gateway/src/routes');
    const expected: string[] = [];
    for (const file of readdirSync(routesDir).filter((name) => name.endsWith('.ts'))) {
      const source = readFileSync(resolve(routesDir, file), 'utf8');
      for (const match of source.matchAll(/router\.(get|post|put|patch|delete)\(\s*'(\/v1\/[^']+)'/g)) {
        const template = match[2]!.replace(/:[A-Za-z0-9_]+/g, (param) => `{${param.slice(1)}}`);
        expected.push(`${match[1]!.toUpperCase()} ${template}`);
      }
    }
    // Agent Core 会话路由（main.ts 挂载前缀 /api/sessions）也纳入 OpenAPI
    const sessionRoutes = resolve(ROOT, 'packages/agent-core/src/session-routes.ts');
    const sessionSource = readFileSync(sessionRoutes, 'utf8');
    for (const match of sessionSource.matchAll(/router\.(get|post|put|patch|delete)\(\s*'([^']+)'/g)) {
      const suffix = match[2] === '/' ? '' : match[2]!;
      const template = `/api/sessions${suffix}`.replace(/:[A-Za-z0-9_]+/g, (param) => `{${param.slice(1)}}`);
      expected.push(`${match[1]!.toUpperCase()} ${template}`);
    }
    const doc = JSON.parse(readFileSync(resolve(ROOT, 'docs/openapi.json'), 'utf8')) as {
      openapi?: string;
      paths?: Record<string, Record<string, {
        operationId?: string;
        parameters?: Array<{ name?: string; in?: string }>;
        requestBody?: { content?: Record<string, { schema?: { $ref?: string } }> };
        responses?: Record<string, unknown>;
      }>>;
      components?: {
        schemas?: Record<string, unknown>;
        responses?: Record<string, unknown>;
      };
    };
    expect(doc.openapi).toMatch(/^3\./);
    const actual: string[] = [];
    const operationIds: string[] = [];
    for (const [routePath, methods] of Object.entries(doc.paths ?? {})) {
      for (const [method, operation] of Object.entries(methods)) {
        actual.push(`${method.toUpperCase()} ${routePath}`);
        if (operation.operationId) operationIds.push(operation.operationId);
      }
    }
    expect(new Set(actual).size).toBe(actual.length);
    expect(new Set(operationIds).size).toBe(operationIds.length);
    const missing = expected.filter((entry) => !actual.includes(entry));
    const stale = actual.filter((entry) => !expected.includes(entry));
    expect(missing, `OpenAPI 缺少路由（运行 node scripts/generate-openapi.mjs）：\n${missing.join('\n')}`).toEqual([]);
    expect(stale, `OpenAPI 含已移除路由（运行 node scripts/generate-openapi.mjs）：\n${stale.join('\n')}`).toEqual([]);

    // 关键接口的 schema 与 query 参数补充
    for (const schema of [
      'KnowledgeSearchRequest', 'KnowledgeSearchResponse', 'KnowledgeDocListResponse',
      'ApprovalRequest', 'ApprovalListResponse', 'ApprovalDecisionRequest',
      'AuditEvent', 'TraceRecord', 'SessionSummary', 'AgentMessage',
    ]) {
      expect(doc.components?.schemas?.[schema], `OpenAPI 缺少 schema ${schema}`).toBeTruthy();
    }
    expect(doc.paths?.['/v1/knowledge/search']?.post?.requestBody?.content?.['application/json']?.schema?.$ref)
      .toBe('#/components/schemas/KnowledgeSearchRequest');
    const approvalQuery = (doc.paths?.['/v1/admin/approvals']?.get?.parameters ?? [])
      .filter((item) => item.in === 'query').map((item) => item.name);
    expect(approvalQuery).toEqual(expect.arrayContaining(['status', 'user_id', 'limit', 'cursor']));
    expect(doc.paths?.['/v1/admin/approvals/export']?.get?.responses?.['200']).toEqual({ $ref: '#/components/responses/Csv' });
    expect(doc.paths?.['/v1/admin/traces/export']?.get?.responses?.['200']).toEqual({ $ref: '#/components/responses/Csv' });
    expect(doc.paths?.['/api/sessions/{id}/messages']?.get?.responses?.['200'])
      .toMatchObject({ content: { 'application/json': { schema: { $ref: '#/components/schemas/AgentMessageListResponse' } } } });
    // 所有本地 `$ref` 必须能解析，防止断链契约
    const text = JSON.stringify(doc);
    for (const match of text.matchAll(/#\/components\/(schemas|responses)\/([A-Za-z0-9_]+)/g)) {
      const bucket = match[1] === 'schemas' ? doc.components?.schemas : doc.components?.responses;
      expect(bucket?.[match[2]!], `OpenAPI 存在悬空引用 ${match[0]}`).toBeTruthy();
    }
  });
});

describe('用例数声明强制机检', () => {
  it('未声明用例数的快测试行会被判红，--write 补齐后复检通过（含 --docs 隔离）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eap-count-check-'));
    try {
      const report = join(dir, 'report.json');
      const target = resolve(ROOT, 'tests/guards-registration.test.ts');
      writeFileSync(report, JSON.stringify({
        testResults: [{
          name: target,
          assertionResults: Array.from({ length: 7 }, () => ({ status: 'passed' })),
        }],
      }));
      const docs = join(dir, 'guards.md');
      writeFileSync(docs, [
        '| 文件 | 覆盖什么 | 判据 |',
        '| --- | --- | --- |',
        '| `tests/guards-registration.test.ts` | 未声明用例数 | ✅ |',
      ].join('\n'));
      const script = resolve(ROOT, 'scripts/check-doc-test-counts.mjs');
      const failed = spawnSync(process.execPath, [script, report, '--docs', docs], { encoding: 'utf8' });
      expect(failed.status).toBe(1);
      expect(failed.stderr).toContain('未声明用例数');
      const written = spawnSync(process.execPath, [script, report, '--docs', docs, '--write'], { encoding: 'utf8' });
      expect(written.status).toBe(0);
      expect(readFileSync(docs, 'utf8')).toContain('（7 用例）');
      const passed = spawnSync(process.execPath, [script, report, '--docs', docs], { encoding: 'utf8' });
      expect(passed.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
