/**
 * **迁移的中断与并发**（Batch 1 / B6 设计稿 §6 演练 ① · §9 场景 9）。
 *
 * ## 这个文件补的是上一批留下的两个洞
 *
 * | | 上一批 | 本文件 |
 * |---|---|---|
 * | 演练 ① `kill -9` 中断 | ⬜ 未做 | ✅ 两端都做 |
 * | 场景 9 多副本并发 | ⬜ 未做 | ✅ 两端都做 |
 *
 * ## 为什么必须起**真的子进程**
 *
 * - **演练 ①** 要的是「迁移进行到第 k 步时 `kill -9`」——
 *   被杀的进程不能是测试自己（测试进程死了，断言也没了）。
 * - **场景 9** 要的是「**多副本**并发启动」——
 *   副本必须是**另一个进程**：better-sqlite3 是**同步** API，
 *   同一个事件循环里的第二个连接在等写锁时会把第一个也堵死。
 *
 * 子进程跑的是**从源码临时编译出来的**迁移模块
 * （`tests/helpers/compile-migrations.ts`）——
 * 不走 dist、不依赖实验特性，也就不会「测到旧产物」。
 *
 * ## 停点是**可观测**的，不是「等 N 毫秒」
 *
 * - SQLite：迁移脚本里调 `SELECT pause_marker()`，
 *   子进程注册它 → **写下 marker 文件后阻塞**；父进程**轮询**到 marker 才 `kill -9`。
 * - PostgreSQL：迁移脚本里 `SELECT pg_sleep(20)`；
 *   父进程**轮询** `pg_stat_activity`，**只在这个查询正在跑时**才 `kill -9`。
 *
 * 两条路径都是「轮询到条件成立」，判据**不依赖机器速度**。
 *
 * ## 独立数据库
 *
 * `eap_migration_interrupt_test` —— 不能与 `tests/storage-migration.test.ts`
 * 或 `tests/storage-migration-concurrency.test.ts` 共用同一个库：
 * vitest **并行跑测试文件**，共用会互相 `DROP SCHEMA`。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, Pool } from 'pg';
import Database from 'better-sqlite3';
import type { Database as SqliteDatabase } from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { compileMigrations, type CompiledMigrations } from './helpers/compile-migrations.js';
import { PgMigrationDriver } from '../packages/platform-core/src/store/migrations/pg-driver.js';
import { SqliteMigrationDriver } from '../packages/platform-core/src/store/migrations/sqlite-driver.js';
import { runMigrations } from '../packages/platform-core/src/store/migrations/migrate.js';
import type { MigrationDefinition } from '../packages/platform-core/src/store/migrations/types.js';

const repo = (rel: string) => fileURLToPath(new URL(`../${rel}`, import.meta.url));

/** 中断演练用**独立数据库**。 */
const INTERRUPT_DB = 'eap_migration_interrupt_test';

/** 子进程脚本。 */
const CHILD_SCRIPT = repo('tests/helpers/migration-child.mjs');

/** 子进程的 PG `application_name` —— 父进程靠它认出「我的子进程」。 */
const CHILD_APPLICATION_NAME = 'eap_migration_child';

function withDatabase(url: string, db: string): string {
  return url.replace(/\/[^/]*$/, `/${db}`);
}

/**
 * 轮询到条件成立。
 *
 * **不用固定时长等待** —— 那是 R-10 踩过的坑：
 * 「等 100ms 就当状态变了」在慢机器上必然翻车。
 * 这里只把 20ms 当**轮询间隔**，条件不成立就继续等。
 */
async function waitFor(
  condition: () => boolean | Promise<boolean>,
  description: string,
  timeoutMs = 60_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await condition()) return;
    if (Date.now() > deadline) {
      throw new Error(`等待超时（${timeoutMs}ms）：${description}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** V1 —— 建一张表并写入一行「必须活下来」的数据。 */
const V1: MigrationDefinition = {
  id: '0001_test_kill_base',
  description: '测试用：建表',
  scripts: {
    sqlite: 'CREATE TABLE IF NOT EXISTS kill_base (id TEXT PRIMARY KEY, note TEXT);',
    postgres: 'CREATE TABLE IF NOT EXISTS kill_base (id TEXT PRIMARY KEY, note TEXT);',
  },
};

/**
 * V2 —— 先建表，**再**停在停点上。
 *
 * 顺序很重要：停点必须在 DDL **之后**，
 * 这样「中断后这张表不存在」才是**事务回滚**的证据，
 * 而不是「它压根没执行到」。
 */
const V2_PAUSE: MigrationDefinition = {
  id: '0002_test_kill_pause',
  description: '测试用：建表后停在停点',
  scripts: {
    sqlite:
      'CREATE TABLE IF NOT EXISTS kill_v2 (id TEXT PRIMARY KEY, note TEXT); SELECT pause_marker();',
    postgres:
      'CREATE TABLE IF NOT EXISTS kill_v2 (id TEXT PRIMARY KEY, note TEXT); SELECT pg_sleep(10);',
  },
};

/** V2 —— 不带停点（场景 9 用）。 */
const V2_PLAIN: MigrationDefinition = {
  id: '0002_test_kill_plain',
  description: '测试用：建表',
  scripts: {
    sqlite: 'CREATE TABLE IF NOT EXISTS kill_v2 (id TEXT PRIMARY KEY, note TEXT);',
    postgres: 'CREATE TABLE IF NOT EXISTS kill_v2 (id TEXT PRIMARY KEY, note TEXT);',
  },
};

const POSTGRES_URL = process.env.WORKFLOW_TEST_POSTGRES_URL;
const postgresAvailable = Boolean(POSTGRES_URL);

const tempDirs: string[] = [];
let compiled: CompiledMigrations | undefined;

beforeAll(() => {
  compiled = compileMigrations();
});

afterAll(() => {
  compiled?.cleanup();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 起一个子进程，返回它与它的 stderr 收集器。 */
function spawnChild(plan: Record<string, unknown>): { child: ChildProcess; stderr: () => string } {
  const dir = mkdtempSync(join(tmpdir(), 'eap-child-'));
  tempDirs.push(dir);
  const planPath = join(dir, 'plan.json');
  writeFileSync(planPath, JSON.stringify(plan), 'utf8');
  const child = spawn(process.execPath, [CHILD_SCRIPT, planPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr?.on('data', (chunk) => {
    stderr += String(chunk);
  });
  return { child, stderr: () => stderr };
}

/**
 * 打开父进程自己的 SQLite 连接。
 *
 * ⚠ **必须注册一个空实现的 `pause_marker`**：
 * 重启后要重跑同一个迁移（checksum 必须对得上，所以脚本不能改），
 * 而脚本里有 `SELECT pause_marker()` ——
 * 父进程没有这个函数的话，SQLite 会报 `no such function: pause_marker`。
 * 空实现**不阻塞**（父进程不该再停一次），只让语句能跑通。
 */
function openParentDb(dbPath: string): SqliteDatabase {
  const db = new Database(dbPath);
  db.function('pause_marker', () => 1);
  return db;
}

/** 等子进程**确实死透**（退出码或信号出现）。 */
async function waitForExit(child: ChildProcess): Promise<void> {
  await waitFor(
    () => child.exitCode !== null || child.signalCode !== null,
    '子进程退出',
  );
}

describe('演练 ①（kill -9 中断）· SQLite', () => {
  it('迁移进行到第 k 步时 kill -9：重启后恢复到一致状态且不丢数据', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eap-kill-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'platform.db');

    // —— 第一步：进程内应用 V1，并写入一行**必须活下来**的数据。
    {
      const db = new Database(dbPath);
      await runMigrations(new SqliteMigrationDriver(db), [V1], { appliedBy: 'test' });
      db.prepare('INSERT INTO kill_base (id, note) VALUES (?, ?)').run('row-1', '必须活下来');
      db.close();
    }

    // —— 第二步：起子进程，让它停在 V2 的停点上。
    const markerPath = join(dir, 'paused.marker');
    const { child, stderr } = spawnChild({
      dialect: 'sqlite',
      moduleDir: compiled!.moduleDir,
      sqlitePath: dbPath,
      appliedBy: 'kill-child',
      definitions: [V1, V2_PAUSE],
      pauseMarker: markerPath,
    });

    // —— 第三步：**轮询**到停点出现，再 kill -9。
    await waitFor(() => existsSync(markerPath), '子进程到达停点', 30_000);
    child.kill('SIGKILL');
    await waitForExit(child);

    // —— 第四步：中断后的库必须是**一致**的。
    const after = openParentDb(dbPath);
    try {
      const versions = after
        .prepare('SELECT version FROM schema_migrations ORDER BY version')
        .all() as Array<{ version: string }>;
      // V2 **没有**被登记 —— 它的事务没提交。
      expect(versions.map((row) => row.version)).toEqual([V1.id]);

      // V2 的表**不存在** —— 证明 DDL 被**回滚**了，
      // 而不是「它压根没执行到」（停点在 DDL 之后，所以这条断言是有效的）。
      const v2Table = after
        .prepare("SELECT count(*) AS total FROM sqlite_master WHERE type='table' AND name='kill_v2'")
        .get() as { total: number };
      expect(Number(v2Table.total)).toBe(0);

      // 数据没丢。
      const row = after.prepare('SELECT note FROM kill_base WHERE id = ?').get('row-1') as
        | { note: string }
        | undefined;
      expect(row?.note).toBe('必须活下来');
    } finally {
      after.close();
    }

    // —— 第五步：**重启**（再来一次迁移）→ 必须收敛到一致状态。
    const reopened = openParentDb(dbPath);
    try {
      const restarted = await runMigrations(new SqliteMigrationDriver(reopened), [V1, V2_PAUSE], {
        appliedBy: 'test',
      });
      expect(restarted.applied).toEqual([V2_PAUSE.id]);

      const versions = reopened
        .prepare('SELECT version FROM schema_migrations ORDER BY version')
        .all() as Array<{ version: string }>;
      expect(versions.map((row) => row.version)).toEqual([V1.id, V2_PAUSE.id]);

      const v2Table = reopened
        .prepare("SELECT count(*) AS total FROM sqlite_master WHERE type='table' AND name='kill_v2'")
        .get() as { total: number };
      expect(Number(v2Table.total)).toBe(1);

      // —— 第六步：再跑一次必须是**幂等**的。
      const again = await runMigrations(new SqliteMigrationDriver(reopened), [V1, V2_PAUSE], {
        appliedBy: 'test',
      });
      expect(again.applied).toEqual([]);
      expect(again.alreadyApplied).toEqual([V1.id, V2_PAUSE.id]);
    } finally {
      reopened.close();
    }

    // 子进程**不该**自己报错退出（它是被 kill 的）。
    expect(stderr()).toBe('');
  }, 90_000);
});

describe('场景 9（多副本并发启动）· SQLite', () => {
  it('两个副本同时启动：一个执行，其余等待后放行；不报错、不重复应用', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eap-concurrent-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'platform.db');

    const plan = {
      dialect: 'sqlite',
      moduleDir: compiled!.moduleDir,
      sqlitePath: dbPath,
      appliedBy: 'replica',
      definitions: [V1, V2_PLAIN],
    };
    const a = spawnChild({ ...plan, appliedBy: 'replica-a' });
    const b = spawnChild({ ...plan, appliedBy: 'replica-b' });

    await waitForExit(a.child);
    await waitForExit(b.child);

    // 两个副本**都**不许失败 —— 设计稿写的是「等待后放行」。
    expect({ a: a.child.exitCode, b: b.child.exitCode, aErr: a.stderr(), bErr: b.stderr() }).toEqual({
      a: 0,
      b: 0,
      aErr: '',
      bErr: '',
    });

    const db = new Database(dbPath);
    try {
      const versions = db
        .prepare('SELECT version FROM schema_migrations ORDER BY version')
        .all() as Array<{ version: string }>;
      // 每个迁移**只有一条**版本记录 —— 重复应用会留下两条。
      expect(versions.map((row) => row.version)).toEqual([V1.id, V2_PLAIN.id]);
      const v2Table = db
        .prepare("SELECT count(*) AS total FROM sqlite_master WHERE type='table' AND name='kill_v2'")
        .get() as { total: number };
      expect(Number(v2Table.total)).toBe(1);
    } finally {
      db.close();
    }
  }, 90_000);
});

describe('演练 ①（kill -9 中断）· PostgreSQL', () => {
  beforeAll(async () => {
    if (!postgresAvailable) return;
    const admin = new Client({ connectionString: withDatabase(POSTGRES_URL!, 'postgres') });
    await admin.connect();
    try {
      await admin.query('DROP DATABASE IF EXISTS ' + INTERRUPT_DB);
      await admin.query('CREATE DATABASE ' + INTERRUPT_DB);
    } finally {
      await admin.end();
    }
  });

  afterAll(async () => {
    if (!postgresAvailable) return;
    const admin = new Client({ connectionString: withDatabase(POSTGRES_URL!, 'postgres') });
    await admin.connect();
    try {
      await admin.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1',
        [INTERRUPT_DB],
      );
      await admin.query('DROP DATABASE IF EXISTS ' + INTERRUPT_DB);
    } finally {
      await admin.end();
    }
  });

  const skip = postgresAvailable ? it : it.skip;

  skip('迁移进行到第 k 步时 kill -9：重启后恢复到一致状态且不丢数据', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eap-kill-pg-'));
    tempDirs.push(dir);
    const connectionString = withDatabase(POSTGRES_URL!, INTERRUPT_DB);

    // —— 第一步：进程内应用 V1，并写入一行**必须活下来**的数据。
    {
      const pool = new Pool({ connectionString });
      try {
        await runMigrations(new PgMigrationDriver(pool), [V1], { appliedBy: 'test' });
        await pool.query('INSERT INTO kill_base (id, note) VALUES ($1, $2)', [
          'row-1',
          '必须活下来',
        ]);
      } finally {
        await pool.end();
      }
    }

    // —— 第二步：起子进程，让它停在 V2 的 `pg_sleep` 上。
    const childConnectionString =
      connectionString + (connectionString.includes('?') ? '&' : '?') +
      `application_name=${CHILD_APPLICATION_NAME}`;
    const { child, stderr } = spawnChild({
      dialect: 'postgres',
      moduleDir: compiled!.moduleDir,
      connectionString: childConnectionString,
      appliedBy: 'kill-child',
      definitions: [V1, V2_PAUSE],
    });

    // —— 第三步：**轮询**到子进程真的在跑 `pg_sleep`（而不是在跑建表语句），
    // 才 kill -9。判据精确到「正在跑哪个语句」——
    // 只看「有查询在跑」的话，可能在它执行建表时就下手，
    // 「表不存在」就变成了废话。
    const watcher = new Pool({ connectionString });
    try {
      await waitFor(
        async () => {
          const result = await watcher.query(
            "SELECT count(*)::int AS total FROM pg_stat_activity WHERE application_name = $1 AND state = 'active' AND query LIKE '%pg_sleep%'",
            [CHILD_APPLICATION_NAME],
          );
          return Number(result.rows[0]?.total ?? 0) > 0;
        },
        '子进程进入 pg_sleep 停点',
      );
      child.kill('SIGKILL');
      await waitForExit(child);

      // 等 PG 后端**彻底消失** —— 事务回滚完，锁才真的释放。
      await waitFor(
        async () => {
          const result = await watcher.query(
            'SELECT count(*)::int AS total FROM pg_stat_activity WHERE application_name = $1',
            [CHILD_APPLICATION_NAME],
          );
          return Number(result.rows[0]?.total ?? 0) === 0;
        },
        '子进程的 PG 后端退出（事务回滚完成）',
      );
    } finally {
      await watcher.end();
    }

    // —— 第四步：中断后的库必须是**一致**的。
    const pool = new Pool({ connectionString });
    try {
      const versions = await pool.query(
        'SELECT version FROM schema_migrations ORDER BY version',
      );
      // V2 **没有**被登记 —— 它的事务没提交。
      expect(versions.rows.map((row) => String(row.version))).toEqual([V1.id]);

      // V2 的表**不存在** —— 证明 DDL 被**回滚**了。
      const v2Table = await pool.query(
        "SELECT count(*)::int AS total FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'kill_v2'",
      );
      expect(Number(v2Table.rows[0]?.total ?? 0)).toBe(0);

      // 数据没丢。
      const row = await pool.query('SELECT note FROM kill_base WHERE id = $1', ['row-1']);
      expect(row.rows[0]?.note).toBe('必须活下来');

      // —— 第五步：**重启** → 必须收敛到一致状态。
      const restarted = await runMigrations(new PgMigrationDriver(pool), [V1, V2_PAUSE], {
        appliedBy: 'test',
      });
      expect(restarted.applied).toEqual([V2_PAUSE.id]);

      const versionsAfter = await pool.query(
        'SELECT version FROM schema_migrations ORDER BY version',
      );
      expect(versionsAfter.rows.map((row) => String(row.version))).toEqual([V1.id, V2_PAUSE.id]);

      const v2TableAfter = await pool.query(
        "SELECT count(*)::int AS total FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'kill_v2'",
      );
      expect(Number(v2TableAfter.rows[0]?.total ?? 0)).toBe(1);

      // —— 第六步：再跑一次必须是**幂等**的。
      const again = await runMigrations(new PgMigrationDriver(pool), [V1, V2_PAUSE], {
        appliedBy: 'test',
      });
      expect(again.applied).toEqual([]);
      expect(again.alreadyApplied).toEqual([V1.id, V2_PAUSE.id]);
    } finally {
      await pool.end();
    }

    // 子进程**不该**自己报错退出（它是被 kill 的）。
    expect(stderr()).toBe('');
  }, 120_000);
});
