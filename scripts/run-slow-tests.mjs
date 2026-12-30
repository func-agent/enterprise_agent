/**
 * 重型存储测试分片并行执行器：
 *   - storage-migration-legacy 的 5 个 PG 演练拆成 a(1-3) / b(4-5) 两个独立进程/独立库；
 *   - storage-migration-backup 的 4 个 PG 演练拆成 a(1-2) / b(3-4) 两个独立进程/独立库。
 * SQLite 用例很快，随各分片各自执行；总 wall time 由最长分片决定。
 */
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VITEST = resolve(ROOT, 'node_modules/vitest/vitest.mjs');

const shards = [
  { file: 'tests/storage-migration-legacy.test.ts', env: { EAP_LEGACY_SHARD: 'a' } },
  { file: 'tests/storage-migration-legacy.test.ts', env: { EAP_LEGACY_SHARD: 'b' } },
  { file: 'tests/storage-migration-backup.test.ts', env: { EAP_BACKUP_SHARD: 'a' } },
  { file: 'tests/storage-migration-backup.test.ts', env: { EAP_BACKUP_SHARD: 'b' } },
];

const children = [];
let failed = 0;
for (const shard of shards) {
  const label = shard.env.EAP_LEGACY_SHARD ? `legacy-${shard.env.EAP_LEGACY_SHARD}` : `backup-${shard.env.EAP_BACKUP_SHARD}`;
  const reportFile = `test-results-slow-${label}.json`;
  const child = spawn(process.execPath, [VITEST, 'run', shard.file, '--reporter=default', '--reporter=json', `--outputFile.json=${reportFile}`], {
    cwd: ROOT,
    env: { ...process.env, ...shard.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const forward = (stream, target) => {
    let buffer = '';
    stream.on('data', (chunk) => {
      buffer += chunk.toString();
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        target.write(`[${label}] ${line}\n`);
      }
    });
    stream.on('end', () => { if (buffer) target.write(`[${label}] ${buffer}\n`); });
  };
  forward(child.stdout, process.stdout);
  forward(child.stderr, process.stderr);
  children.push(new Promise((resolveChild) => {
    child.on('exit', (code, signal) => {
      if (code !== 0) {
        failed += 1;
        console.error(`[slow] ${label} 失败：code=${code} signal=${signal}`);
      }
      resolveChild();
    });
  }));
}
await Promise.all(children);
process.exit(failed > 0 ? 1 : 0);
