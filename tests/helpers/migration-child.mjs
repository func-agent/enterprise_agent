/**
 * **迁移中断演练的子进程**（Batch 1 / B6 设计稿 §6 演练 ① · 场景 9）。
 *
 * ## 它为什么必须是一个**独立的进程**
 *
 * 演练 ① 要的是「迁移进行到第 k 步时 `kill -9`」——
 * **被杀的进程不能是测试自己**（测试进程死了，断言也没了）。
 * 场景 9 要的是「**多副本**并发启动」——
 * 副本必须是**另一个进程**，否则 better-sqlite3 的同步 API
 * 会让第二个连接在同一个事件循环里死等写锁（SQLite 的延迟升级锁就是这么咬人的）。
 *
 * ## 「停在第 k 步」怎么做到**确定性**
 *
 * 不靠「等固定时长」（那是 R-10 踩过的坑：判据只在够快的机器上成立），
 * 而是靠一个**可观测的停点**：
 *
 * - **SQLite**：迁移脚本里调 `SELECT pause_marker()`；
 *   子进程注册了这个函数，它**写下 marker 文件后阻塞**，
 *   父进程**轮询**到 marker 出现才 `kill -9`。
 * - **PostgreSQL**：迁移脚本里 `SELECT pg_sleep(30)`；
 *   父进程**轮询** `pg_stat_activity` 看到子进程的查询在跑，才 `kill -9`。
 *
 * 两条路径都是「**轮询到条件成立**」，不是「等 N 毫秒」。
 *
 * ## 退出码
 *
 * | 码 | 含义 |
 * |---|---|
 * | 0 | 迁移正常结束（没被 kill） |
 * | 2 | 用法错误 |
 * | 3 | 迁移报错（栈打到 stderr） |
 * | 9 | 停点等太久没人来杀 —— 避免挂死测试 |
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** 停点最多等多久（毫秒）—— 超过就自己退，避免把测试挂死。 */
const PAUSE_DEADLINE_MS = 120_000;

/**
 * 阻塞到被 `SIGKILL`。
 *
 * 用 `Atomics.wait` 而不是忙等 —— 不烧 CPU，
 * 也不会让父进程以为子进程「卡死了」。
 */
function blockUntilKilled() {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + PAUSE_DEADLINE_MS;
  while (Date.now() < deadline) {
    Atomics.wait(shared, 0, 0, 100);
  }
  // 没人来杀 —— 自己退，把「等太久」变成一个明确的退出码而不是挂死。
  process.exit(9);
}

async function main() {
  const planPath = process.argv[2];
  if (!planPath) {
    process.stderr.write('用法：migration-child.mjs <plan.json>\n');
    process.exit(2);
  }
  const plan = JSON.parse(readFileSync(planPath, 'utf8'));

  const migrations = await import(
    pathToFileURL(join(plan.moduleDir, 'store/migrations/index.js')).href
  );
  const { PgMigrationDriver, SqliteMigrationDriver, runMigrations } = migrations;

  if (plan.dialect === 'sqlite') {
    const { default: Database } = await import('better-sqlite3');
    const db = new Database(plan.sqlitePath);
    if (plan.pauseMarker) {
      // 注册停点：写下 marker 文件后阻塞，直到父进程 kill -9。
      db.function('pause_marker', () => {
        writeFileSync(plan.pauseMarker, String(process.pid), 'utf8');
        return blockUntilKilled();
      });
    }
    try {
      await runMigrations(new SqliteMigrationDriver(db), plan.definitions, {
        appliedBy: plan.appliedBy,
      });
    } finally {
      db.close();
    }
    return;
  }

  const { Pool } = await import('pg');
  const pool = new Pool({ connectionString: plan.connectionString });
  try {
    await runMigrations(new PgMigrationDriver(pool), plan.definitions, {
      appliedBy: plan.appliedBy,
    });
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(3);
});
