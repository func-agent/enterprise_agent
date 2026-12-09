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
 * - **反**：在一个**临时的仓库布局**里让 V1 不存在 → 脚本**不再拒绝**
 *   （它不是「永远失败」—— 否则这道守卫恒红，等于没有）。
 *
 * ## ⚠ 为什么反例**不碰**真实的 V1
 *
 * 第一版把真实的 V1 文件**临时挪开**再跑脚本 —— 结果**害了别的测试文件**：
 * vitest 并行跑文件，而 `tests/storage-migration*.test.ts` 都要
 * `import` `0001_baseline/index.js` → 那个窗口里任何文件加载迁移模块都会
 * **找不到模块** → 别的文件整份套件加载失败（且**时好时坏**，最难查的那种）。
 *
 * → 反例改用**临时布局**：把脚本复制到临时目录，临时目录里的
 * `packages/platform-core/dist` 指向**真实** dist（符号链接），
 * 而 `0001_baseline` 在临时目录里**不存在** ——
 * 脚本按**自己的位置**推算根目录，所以它只会看到临时布局。
 * **真实仓库一个字节都不动。**
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..');
const SCRIPT = join(ROOT, 'scripts', 'gen-migration-baseline.mjs');
const OUT_DIR = join(ROOT, 'packages/platform-core/src/store/migrations/0001_baseline');
const V1_FILES = [join(OUT_DIR, 'sqlite.ts'), join(OUT_DIR, 'postgres.ts')];
const DIST_ENTRY = join(ROOT, 'packages/platform-core/dist/index.js');

/** 跑脚本，返回退出码与合并输出。 */
function runScript(
  scriptPath: string,
  args: string[],
  cwd: string,
): { code: number; output: string } {
  try {
    const stdout = execFileSync('node', [scriptPath, ...args], {
      cwd,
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

describe('V1 baseline 冻结快照的守卫', () => {
  let tempRoot: string;

  beforeAll(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'eap-baseline-guard-'));
  });

  afterAll(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('V1 已存在 → 脚本**拒绝覆盖**（退出码 1），且 V1 一字未变', () => {
    const before = V1_FILES.map((file) => readFileSync(file, 'utf8'));
    const result = runScript(SCRIPT, [], ROOT);

    expect(result.code, '必须以非 0 退出码拒绝').toBe(1);
    expect(result.output).toContain('拒绝覆盖');
    // —— 提示要**指名**是哪些文件（人得知道该新增 `0002_xxx` 而不是删了重生成）。
    expect(result.output).toContain('0001_baseline');

    // —— 最关键的一条：**它一个字都没改**。
    const after = V1_FILES.map((file) => readFileSync(file, 'utf8'));
    expect(after).toEqual(before);
  });

  // —— 反例需要 dist（脚本要从构建产物里读 DDL）——
  //    CI 里 `npm run build` 先跑，所以那里一定有。
  it.skipIf(!existsSync(DIST_ENTRY))(
    '反向对照：V1 不存在 → 脚本**不再拒绝**（守卫不是「永远失败」）',
    () => {
      // —— 搭一个**临时布局**：脚本按自己的位置推算根目录。
      mkdirSync(join(tempRoot, 'scripts'), { recursive: true });
      mkdirSync(join(tempRoot, 'packages/platform-core'), { recursive: true });
      copyFileSync(SCRIPT, join(tempRoot, 'scripts', 'gen-migration-baseline.mjs'));
      // —— dist 指向**真实**构建产物（符号链接，不复制）。
      symlinkSync(join(ROOT, 'packages/platform-core/dist'), join(tempRoot, 'packages/platform-core/dist'));
      // —— 故意**不建** `0001_baseline` → 守卫本该放行。

      const result = runScript(join(tempRoot, 'scripts', 'gen-migration-baseline.mjs'), ['--dry-run'], tempRoot);

      // —— 关键：输出里**不能再有**「拒绝覆盖」。
      expect(result.output).not.toContain('拒绝覆盖');
      // —— 退出码 0（生成成功）—— 不是 1（拒绝覆盖 = 守卫还在生效）。
      expect(result.code, 'V1 不存在时不该被守卫拦下').toBe(0);
      expect(result.output).toContain('将生成');

      // —— 真实 V1 必须**原封不动**（这道测试不许碰仓库）。
      for (const file of V1_FILES) {
        expect(existsSync(file)).toBe(true);
      }
    },
  );
});
