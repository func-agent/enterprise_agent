/**
 * **判据不得依赖机器速度**（Batch 1 / R-10 的形态守卫）。
 *
 * R-10 的真根因不是「CI 机器慢」，而是**判据本身写错了**：
 * `tests/start-all.test.ts` 用「等固定 100ms」去同步
 * 「子进程从启动到变成僵尸」这件**由机器速度决定**的事，
 * 于是慢机器上必然把「还活着」误判成「不是僵尸」。
 *
 * 同类判据还有别的形态：等固定时长就断言某个异步副作用发生。
 * 它们在开发机上都成立（机器够快），在 CI runner 上就翻车 ——
 * **这就是「本地绿 / CI 红」的一种，与 G-9 是同一族问题**：
 * 判据只在某个环境下成立。
 *
 * 这里守一条：
 *
 * > **凡是观察进程状态的测试，不得用「固定时长的等待」去同步状态变化** ——
 * > 必须轮询到状态成立为止。
 *
 * 判据自检：**正反成对** —— 既断言「现状正确时通过」，
 * 也断言「现状被破坏时必须失败」（见下面的反向对照用例）。
 *
 * **已知盲区**（写在文件顶部，不靠「守卫足够好」的自满掩盖）：
 *
 * | 盲区 | 说明 |
 * | --- | --- |
 * | 阈值 50ms 是启发式 | 低于 50ms 的一次性同步等待抓不到；≥50ms 的轮询间隔会被误伤 |
 * | 只看「等待之后的 12 行」 | 把同步等待和状态读取隔开写就抓不到 |
 * | 只认字面量时长 | `setTimeout(resolve, SOME_CONST)` 抓不到 |
 * | 只扫 `tests/` 顶层 | `tests/**` 子目录将来新增需要扩 `listTestFiles()` |
 */
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repo = (rel: string) => fileURLToPath(new URL(`../${rel}`, import.meta.url));
const read = (rel: string) => readFileSync(repo(rel), 'utf8');

/** 观察进程状态的标记（`/proc` 读取、进程存活判定）。 */
const PROCESS_STATE_MARKERS = [/process_alive/, /processState\(/, /\/proc\//];

/**
 * 固定时长的等待。
 *
 * 两种写法都认：`new Promise(r => setTimeout(r, N))` 与 `await delay(N)`。
 */
const FIXED_SLEEP = /(?:setTimeout\(\s*resolve\s*,\s*(\d+)\s*\)|await\s+delay\(\s*(\d+)\s*\))/g;

/**
 * 多长的等待算「同步等待」。
 *
 * 50ms 是启发式阈值：一次性同步等待通常在 100ms 量级，
 * 轮询间隔通常在 5–20ms 量级。**这个阈值本身也可能出错** ——
 * 它把「慢轮询」当成违规，也把「很快的一次性等待」漏掉。
 */
const SYNC_SLEEP_MS = 50;

/** 等待之后多少行内出现状态读取才算「用等待来同步状态」。 */
const LOOKAHEAD_LINES = 12;

/** 列出 `tests/` 下的测试文件。 */
function listTestFiles(): string[] {
  return readdirSync(repo('tests'))
    .filter((f) => f.endsWith('.test.ts'))
    .map((f) => `tests/${f}`)
    .sort();
}

/**
 * 找出「用固定时长的等待去同步进程状态变化」的违规。
 *
 * 抽成独立函数，好让**反向对照能直接喂它一份构造出来的源码** ——
 * 否则反向用例只能测辅助函数，等于没测这条守卫本身。
 */
function findSyncSleepViolations(source: string): string[] {
  const lines = source.split('\n');
  const violations: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    for (const m of line.matchAll(FIXED_SLEEP)) {
      const ms = Number(m[1] ?? m[2]);
      if (!Number.isFinite(ms) || ms < SYNC_SLEEP_MS) continue;
      // 等待之后的若干行里出现「观察进程状态」—— 才算用它做了同步。
      const after = lines.slice(i + 1, i + 1 + LOOKAHEAD_LINES).join('\n');
      if (PROCESS_STATE_MARKERS.some((re) => re.test(after))) {
        violations.push(`第 ${i + 1} 行：固定等待 ${ms}ms 之后立刻观察进程状态`);
      }
    }
  }
  return violations;
}

describe('判据不得依赖机器速度（定时同步守卫）', () => {
  it('观察进程状态的测试不得用固定时长的等待去同步状态变化', () => {
    const violations: string[] = [];
    for (const file of listTestFiles()) {
      for (const v of findSyncSleepViolations(read(file))) {
        violations.push(`${file} → ${v}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('反向对照：用固定等待同步进程状态时这条守卫必须抓到', () => {
    // 模拟 R-10 修复前的写法。
    // **故意用变量拼出 `setTimeout`** —— 本守卫会扫本文件，
    // 如果这里直接写出完整的模式文本，守卫会把它当成真实违规。
    const marker = 'setTimeout';
    const buggy = [
      'await new Promise((resolve) => ' + marker + '(resolve, 100));',
      'const result = shell(dir, file, `process_alive ${pid}`);',
    ].join('\n');
    expect(findSyncSleepViolations(buggy)).toHaveLength(1);

    // 轮询（短间隔）不算违规 —— 那是「等状态成立」的正确写法。
    const polling = [
      'await delay(10);',
      'const state = processState(pid);',
    ].join('\n');
    expect(findSyncSleepViolations(polling)).toEqual([]);

    // 固定等待但**没有**观察进程状态 —— 也不算违规。
    const unrelated = [
      'await new Promise((resolve) => ' + marker + '(resolve, 100));',
      'expect(body.ok).toBe(true);',
    ].join('\n');
    expect(findSyncSleepViolations(unrelated)).toEqual([]);
  });

  it('仓库里的 start-all 判据确实改成轮询了（正向对照）', () => {
    // 不是只看守卫自己绿 —— 还要确认被守的那条判据真的换了写法。
    const source = read('tests/start-all.test.ts');
    expect(source).toContain('waitForZombie');
    // 固定等待必须从「同步手段」降级成「轮询间隔」。
    expect(source).toMatch(/await delay\((\d+)\)/);
    const pollInterval = Number(source.match(/await delay\((\d+)\)/)![1]);
    expect(pollInterval).toBeLessThan(SYNC_SLEEP_MS);
  });
});
