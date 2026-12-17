/**
 * **证据记录清理命令**（Batch 2 / C1 · 台账待办「证据记录没有清理机制」）。
 *
 * 用法：
 *   npx tsx scripts/purge-evidence.ts [--dry-run] [--retention-days <天数>]
 *
 * ## 为什么需要这个命令
 *
 * 证据记录是**只增不减**的：每检索一次就多一条，里面还存着**密级内容片段**
 * （`snippet`）⇒ 留存期越长越不划算。
 *
 * 清理有**两条**路径：
 * 1. **惰性** —— 写入新证据时顺手删过期的（节流，见 `EVIDENCE_PURGE_INTERVAL_MINUTES`）；
 * 2. **显式** —— 就是**这个命令**。
 *
 * ⚠ **为什么必须有第 2 条**：第 1 条只在**有写入**时触发 ——
 * 「平台不再产生证据」时（证据链默认关闭、或租户停用），
 * 过期记录会**一直留着** ⇒ 需要一个能**主动**调的入口。
 *
 * ## 保留期从哪来
 *
 * 默认 `EVIDENCE_RETENTION_DAYS`（30 天）。`--retention-days` 可**临时覆盖**
 * （用于「一次性把积压清掉」），**不改**进程配置。
 *
 * ⚠ **删掉就找不回来了**：证据记录被清理后，**引用它的旧答案会失去引用**
 * （输出层按 ID 回查，查不到 ⇒ 不附片段）—— 这是**正确**行为
 * （记录已过期），但要让使用者知道。
 */
import { pathToFileURL } from 'node:url';
import { config, createMetadataStore, evidenceCutoffIso } from '@eap/platform-core';

interface Args {
  dryRun: boolean;
  retentionDays?: number;
}

/** 解析命令行参数。 */
export function parseArgs(argv: string[]): Args {
  const args: Args = { dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--dry-run') {
      args.dryRun = true;
      continue;
    }
    if (arg === '--retention-days') {
      const value = Number(argv[++i]);
      if (!Number.isInteger(value) || value <= 0) {
        throw new Error(`--retention-days 需要正整数（天），收到：${argv[i] ?? ''}`);
      }
      args.retentionDays = value;
      continue;
    }
    throw new Error(`未知参数：${arg}（可用：--dry-run --retention-days <天数>）`);
  }
  return args;
}

/** 渲染清理报告。 */
export function renderPurgeReport(removed: number, dryRun: boolean, retentionDays?: number): string {
  const mode = dryRun ? '（预演，未实际删除）' : '';
  const window = retentionDays !== undefined ? `（保留期 ${retentionDays} 天）` : '';
  return `证据记录清理${mode}${window}：删除 ${removed} 条过期记录。`;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const store = createMetadataStore();
  await store.init();
  try {
    // 实际保留期：显式参数优先，否则用配置里的同一份默认值（与真正清理同一口径）
    const retentionDays = args.retentionDays ?? config.evidence.retentionDays;
    if (args.dryRun) {
      // —— 预演：只报数量，不删。**必须与实际清理使用同一个截止计算**（evidenceCutoffIso），
      //    否则不带 --retention-days 时会恒报「删除 0 条」，与真实行为相反。
      const all = await store.listEvidence({});
      const cutoff = evidenceCutoffIso(Date.now(), args.retentionDays);
      const expired = cutoff ? all.filter((r) => r.createdAt < cutoff).length : 0;
      process.stdout.write(renderPurgeReport(expired, true, retentionDays) + '\n');
      return;
    }
    const removed = await store.purgeExpiredEvidence(Date.now(), args.retentionDays);
    process.stdout.write(renderPurgeReport(removed, false, retentionDays) + '\n');
  } finally {
    await store.close();
  }
}

/**
 * 只有**直接运行**本文件时才执行命令。
 *
 * 原因：测试会 import 本模块来验证参数纪律；不加这道闸，
 * import 一下就把命令跑起来了。
 */
const invokedDirectly =
  !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main().catch((err) => {
    console.error(String(err?.message ?? err));
    process.exit(1);
  });
}
