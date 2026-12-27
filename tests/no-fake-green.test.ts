/**
 * 防「假绿」守卫（台账 R-05）。
 *
 * ## 挡的是什么
 *
 * 用例体内写 `if (!someUrl) return;` —— vitest 看到的是一个**正常结束**的用例，
 * 于是计为 **passed**，但**一条断言都没跑**。它在计数里完全看不出来
 * （不像 `describe.skip` 那样出现在 skipped 里），于是「默认全绿」里藏着空洞。
 *
 * 现在这类门控必须写成 **`it.skipIf(...)`** —— 跳过时**可见**（进 skipped 计数），
 * 且依赖可用时**真的会跑**。
 *
 * ## 判据
 *
 * 扫描 `tests` 目录下所有 `.test.ts`：在 `it(...)` / `test(...)` 的**回调体**里，
 * 不允许出现「条件里带 URL 变量、命中就 return」的门控。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

function testFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...testFiles(full));
    else if (entry.endsWith('.test.ts')) out.push(full);
  }
  return out;
}

/** 在 `it(...)` 回调体里找「条件含 URL 变量就 return」的门控。 */
function findFakeGreenGates(file: string): string[] {
  const lines = readFileSync(file, 'utf8').split('\n');
  const hits: string[] = [];
  let inCase = false;
  let depth = 0;
  for (const [index, line] of lines.entries()) {
    if (!inCase && /\b(it|test)(\.\w+)?\s*\(/.test(line)) {
      inCase = true;
      depth = 0;
    }
    if (inCase) {
      depth += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
      // 命中形如 `if (!xxxUrl) return;` / `if (!xxxUrl) { return; }`
      const isComment = line.trim().startsWith('//') || line.trim().startsWith('*');
      if (!isComment && /\bif\s*\(\s*!\s*[A-Za-z_$][\w$]*([Uu]rl|URL)\w*\s*\)\s*(\{|return)/.test(line)) {
        hits.push(`${file}:${index + 1}: ${line.trim()}`);
      }
      if (depth <= 0 && /\{/.test(line)) inCase = false;
    }
  }
  return hits;
}

describe('R-05 防假绿：用例体内不得用「提前 return」伪装跳过', () => {
  const files = testFiles('tests');

  it('扫描得到用例文件（避免扫描器本身空转）', () => {
    expect(files.length).toBeGreaterThan(50);
  });

  it('没有用例把「缺依赖」写成提前 return（必须用 it.skipIf 显式跳过）', () => {
    const hits = files.flatMap((file) => findFakeGreenGates(file));
    expect(hits).toEqual([]);
  });

  it('R-05 记录的三处已改为 it.skipIf（可见跳过 + 依赖可用时真跑）', () => {
    const content = readFileSync('tests/workflow-store.test.ts', 'utf8');
    expect(content).toContain("it.skipIf(!ownPgUrl())('PostgreSQL：init() 补列后可以正常写入缺失引用'");
    expect(content).toContain("it.skipIf(!ownPgUrl())('PostgreSQL：多副本并发及重复 init() 均成功，幂等约束仍然有效'");
    expect(content).toContain("it.skipIf(!ownPgUrl())('PostgreSQL：幂等唯一索引建不上时 init() 必须报错，不能静默吞掉 23505'");
  });

  it('测试进程会**自动探测**本机 PG/Redis 并显式告警（默认路径不再静默跳过）', () => {
    const setup = readFileSync('tests/setup.ts', 'utf8');
    expect(setup).toContain('WORKFLOW_TEST_POSTGRES_URL');
    expect(setup).toContain('WORKFLOW_TEST_REDIS_URL');
    expect(setup).toContain('EAP_REQUIRE_EXTERNAL_DEPS');
  });


  it('CI 强制真实依赖（EAP_REQUIRE_EXTERNAL_DEPS）并运行离线 PDF 黄金集（G-1 收口）', () => {
    const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
    expect(ci).toContain('EAP_REQUIRE_EXTERNAL_DEPS');
    expect(ci).toContain('eval-knowledge-pdf.mjs --offline --fail-on-regression');
  });
});
