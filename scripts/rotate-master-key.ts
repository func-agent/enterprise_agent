/**
 * **凭证主密钥轮换命令**（Batch 2 / C3）。
 *
 * 用法：
 *   npx tsx scripts/rotate-master-key.ts --to-file <新密钥文件> [--from-file <旧密钥文件>] [--dry-run]
 *
 * ## 为什么只接受文件路径
 *
 * **禁止用 `--from <旧钥> --to <新钥>` 传明文密钥**：
 * 命令行参数会进 shell 历史（`~/.bash_history`）、进进程列表
 * （`ps aux` 谁都能看）、还可能进 CI 日志。
 * 密钥只能从**权限受限的本机文件**读（0600），或者从 Secret 管理器取
 * （本轮**未实现** Secret 管理器取钥，见 `docs/security.md` 的已知边界）。
 *
 * ## 轮换顺序（不要跳步）
 *
 * 1. 把**旧**密钥写进文件（0600），放到 `EAP_CREDENTIAL_PREVIOUS_KEY_FILES`；
 * 2. 把**新**密钥写进文件（0600），配到 `EAP_CREDENTIAL_MASTER_KEY_FILE`；
 * 3. 重启网关 —— 新写入用新密钥，旧密文照读（v1/v2 双读）；
 * 4. 跑本命令把存量迁到 v2（`--from-file` 指旧密钥文件）；
 * 5. **观察一个备份恢复窗口**；
 * 6. 才把旧密钥从配置里移除。
 *
 * 第 6 步的时机由**备份恢复窗口**决定，不是「迁完就删」——
 * 备份里可能还有用旧密钥加密的快照。
 */
import { pathToFileURL } from 'node:url';
import {
  buildKeyring,
  createMetadataStore,
  readMasterKeyFile,
  renderRotationReport,
  rotateProviderCredentials,
} from '@eap/platform-core';
import { resolveMasterKeyAsync } from '../packages/gateway/src/llm/master-key.js';

interface Args {
  toFiles: string[];
  fromFiles: string[];
  dryRun: boolean;
}

/** 解析命令行参数。**明文密钥参数直接拒绝。 */
export function parseArgs(argv: string[]): Args {
  const args: Args = { toFiles: [], fromFiles: [], dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--dry-run') {
      args.dryRun = true;
      continue;
    }
    // 明文密钥参数：明确拒绝，并指向文件形态。
    if (arg === '--to' || arg === '--from' || arg === '--new-key' || arg === '--old-key') {
      throw new Error(
        `拒绝 ${arg}：明文密钥会进 shell 历史、进程列表与 CI 日志。`
        + `请改用 --to-file <文件路径> / --from-file <文件路径>（文件权限需为 0600）。`,
      );
    }
    if (arg === '--to-file' || arg === '--from-file') {
      const value = argv[++i];
      if (!value) throw new Error(`${arg} 缺少文件路径`);
      if (arg === '--to-file') args.toFiles.push(value);
      else args.fromFiles.push(value);
      continue;
    }
    if (arg.startsWith('--to-file=')) {
      args.toFiles.push(arg.slice('--to-file='.length));
      continue;
    }
    if (arg.startsWith('--from-file=')) {
      args.fromFiles.push(arg.slice('--from-file='.length));
      continue;
    }
    throw new Error(`未知参数 ${arg}（可用：--to-file / --from-file / --dry-run）`);
  }
  return args;
}

/** 读一个密钥文件；不合格就抛错（**不回显密钥**）。 */
function loadKey(path: string): string {
  const result = readMasterKeyFile(path);
  if (!result.ok) throw new Error(result.message);
  return result.key;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  // —— 目标密钥（新钥）：优先用 --to-file，否则用当前配置的密钥
  let toRing;
  if (args.toFiles.length) {
    const keys = args.toFiles.map(loadKey);
    toRing = buildKeyring(keys[0]!, keys.slice(1));
  } else {
    const state = await resolveMasterKeyAsync();
    if (state.status !== 'ok' || !state.ring) {
      throw new Error(
        `无法确定目标密钥：${state.message ?? '当前配置的凭证主密钥不可用'}`
        + `（也可以用 --to-file <新密钥文件> 显式指定）`,
      );
    }
    toRing = buildKeyring(state.ring.current.key);
  }

  // —— 源密钥（旧钥）：优先用 --from-file，否则用配置的 EAP_CREDENTIAL_PREVIOUS_KEY_FILES
  const fromKeys = args.fromFiles.length
    ? args.fromFiles.map(loadKey)
    : ((await resolveMasterKeyAsync()).ring?.previous.map((entry) => entry.key) ?? []);
  const fromRing = buildKeyring(fromKeys[0] ?? '', fromKeys.slice(1));

  const store = createMetadataStore();
  await store.init();
  try {
    const report = await rotateProviderCredentials({
      store,
      fromRing,
      toRing,
      dryRun: args.dryRun,
    });
    process.stdout.write(renderRotationReport(report) + '\n');
    // 有失败的行 → 非 0 退出码，让自动化流程看得见。
    process.exitCode = report.failed > 0 ? 2 : 0;
  } finally {
    await store.close();
  }
}

/**
 * 只有**直接运行**本文件时才执行命令。
 *
 * 原因：测试会 import 本模块来验证参数纪律
 * （`--to` / `--from` 必须被拒绝）。如果不加这道闸，
 * import 一下就把命令跑起来了 —— 测试直接被 `process.exit` 打断。
 */
const invokedDirectly =
  !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main().catch((err) => {
    console.error(String(err?.message ?? err));
    process.exit(1);
  });
}
