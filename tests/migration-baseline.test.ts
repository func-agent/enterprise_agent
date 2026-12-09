/**
 * **V1 baseline 冻结快照的守卫**（Batch 1 / B6）。
 *
 * ## 这道守卫挡的是什么
 *
 * V1 是「把今天的结构固化下来」的**拷贝**，不是活引用 ——
 * 如果 V1 直接 `import` 活的 DDL 常量，那么**任何人改一次 DDL，V1 的 checksum 就变了**，
 * 而 V1 可能已经应用到生产库上了 →
 * **所有库都会在下次启动时报「checksum 不一致」** → 平台集体拒绝启动。
 *
 * `scripts/gen-migration-baseline.mjs` 的**拒绝覆盖**是这道守卫的唯一执行点 ——
 * 所以它必须被测到，否则「V1 是冻结的」只是一句注释。
 *
 * ## 判据自检：**正反成对**
 *
 * - **正**：V1 已存在 → 脚本**拒绝**（退出码 1 + 指名道姓的提示），
 *   且 **V1 的内容一字未变**；
 * - **反**：把 V1 暂时挪开 → 脚本**不再拒绝**（它不是「永远失败」——
 *   否则这道守卫恒红，等于没有）。
 *
 * ## 为什么反例要用 `--dry-run`
 *
 * 反例里脚本会**走到生成分支** —— 真跑一遍就会把 V1 覆写掉。
 * `--dry-run` 只打印「将生成什么」不落盘 ✓
 * （而且 V1 已被挪开，守卫本该放行 —— 这正是要验的）。
 *
 * ## 挪动 V1 的安全性
 *
 * 挪动与还原都在 `try / finally` 里；还原用的是**原文件**（先 `copyFileSync` 备份，
 * 不依赖 `renameSync` 回来）—— 万一脚本真的写了文件，还原也覆盖得回去。
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..');
const SCRIPT = join(ROOT, 'scripts', 'gen-migration-baseline.mjs');
const OUT_DIR = join(ROOT, 'packages/platform-core/src/store/migrations/0001_baseline');
const V1_FILES = [join(OUT_DIR, 'sqlite.ts'), join(OUT_DIR, 'postgres.ts')];

/** 跑脚本，返回退出码与合并输出。 */
function runScript(args: string[]): { code: number; output: string } {
  try {
    const stdout = execFileSync('node', [SCRIPT, ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, output: stdout };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return {
      code: failure.status ?? -1,
      output: `${failure.stdout ?? ''}${failure.stderr ?? ''}`,
    };
  }
}

/** 读文件内容（用于比对「一字未变」）。 */
function read(file: string): string {
  return execFileSync('node', ['-e', `process.stdout.write(require('fs').readFileSync(process.argv[1],'utf8'))`, file], {
    encoding: 'utf8',
  });
}

describe('V1 baseline 冻结快照的守卫', () => {
  it('V1 已存在 → 脚本**拒绝覆盖**（退出码 1），且 V1 一字未变', () => {
    const before = V1_FILES.map(read);
    const result = runScript([]);

    expect(result.code, '必须以非 0 退出码拒绝').toBe(1);
    expect(result.output).toContain('拒绝覆盖');
    // —— 提示要**指名**是哪些文件（人得知道该新增 `0002_xxx` 而不是删了重生成）。
    expect(result.output).toContain('0001_baseline');

    // —— 最关键的一条：**它一个字都没改**。
    const after = V1_FILES.map(read);
    expect(after).toEqual(before);
  });

  it('反向对照：V1 不存在 → 脚本**不再拒绝**（守卫不是「永远失败」）', () => {
    // —— 把 V1 挪开（先复制备份，还原时覆盖回去，不怕脚本真的写了文件）。
    const backups = V1_FILES.map((file) => {
      const backup = `${file}.guard-test-backup`;
      copyFileSync(file, backup);
      rmSync(file);
      return backup;
    });
    try {
      const result = runScript(['--dry-run']);
      // —— 关键：输出里**不能再有**「拒绝覆盖」。
      expect(result.output).not.toContain('拒绝覆盖');
      // —— 退出码：0（生成成功）或 2（没有构建产物，读不到 DDL）——
      //    **不能是 1**（1 = 拒绝覆盖 = 守卫还在生效）。
      expect(result.code, 'V1 不存在时不该被守卫拦下').not.toBe(1);
    } finally {
      for (const [index, file] of V1_FILES.entries()) {
        copyFileSync(backups[index]!, file);
        rmSync(backups[index]!);
      }
    }

    // —— 还原后 V1 必须还在（守卫测试不能把仓库搞坏）。
    for (const file of V1_FILES) {
      expect(existsSync(file)).toBe(true);
    }
  });
});
