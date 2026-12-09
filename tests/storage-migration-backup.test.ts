/**
 * **真实备份 + 恢复演练**（Batch 1 / B6 · 设计稿 §8「回滚方案」与 §10 前置条件第 4 条）。
 *
 * ## 要补的是什么
 *
 * 设计稿 §8 写得很直白：
 *
 * > **备份与恢复点**：进入 C7 前，必须有「一次真实备份 + 一次真实恢复演练」的记录，
 * > 而不是「我们有备份脚本」。
 *
 * 前面十批把迁移器本身做完了（结构 diff · adopt · 并发 · 中断 · 旧库升级演练），
 * 但 §10 那张清单里的第 4 条一直是空的，理由写的是「**阻塞于外部条件**」。
 *
 * ## 这条理由**站不住** —— 本批把它推翻
 *
 * 「真实备份」要的是**真实引擎的备份手段**，不是模拟：
 *
 * | 端 | 备份手段 | 恢复手段 |
 * |---|---|---|
 * | SQLite | `VACUUM INTO`（SQLite **官方备份 API** —— 产出一致快照，WAL 也能正确处理；**不是**简单拷文件） | 把备份文件放回库的位置 |
 * | PostgreSQL | `pg_dump -Fc`（**真实**备份工具） | `pg_restore` 到**另一个**库 |
 *
 * 这两样都**不需要外部系统**：
 * SQLite 的备份 API 就在本仓已经依赖的那个 SQLite 库里；
 * `pg_dump` / `pg_restore` 是 PostgreSQL 官方客户端（CI 里显式安装）。
 *
 * 所以「阻塞于外部条件」其实是**没做**，不是**做不了** —— 这一批把它做掉。
 *
 * ## 演练的是什么
 *
 * 真实的灾难恢复流程：**备份 → 灾难（原库没了）→ 恢复 → 迁移器对恢复后的库行为正确**。
 *
 * 只证明「备份文件能还原」是不够的 —— 真正要证明的是：
 *
 * 1. **恢复出来的库结构与备份前零差异**（备份产物**忠实**）；
 * 2. **数据没丢**；
 * 3. **迁移器对恢复后的库行为正确**：
 *    - 备份来自「还没被迁移器接管」的库 → 走 **adopt**（只登记不执行脚本）；
 *    - 备份来自「已被迁移器接管过」的库 → **什么都不做**（不重复应用）；
 * 4. **反向对照**：恢复出来的库若结构被动过 → 迁移器**必须拒绝**，
 *    不能静默接管。
 *
 * ## 判据自检：**正反成对**
 *
 * - **正**：备份 → 恢复 → 结构零差异 → 能被接管 → 不重复应用；
 * - **反**：恢复后被改了结构 → **必须被拒**（出报告，不自动改）。
 *
 * ## 本文件覆盖不到的部分（如实记录）
 *
 * - **真实生产库的非标准漂移** → 那是「脱敏旧库副本」的事（仍是外部条件）；
 * - **数据层面的迁移**（旧数据怎么变成新结构）→ 属 C7 接线；
 * - **备份窗口 / 增量备份 / PITR** → 属运维，不属迁移器。
 */
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { Client, Pool } from 'pg';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SqliteMetadataStore } from '../packages/platform-core/src/store/metadata.js';
import { PgMetadataStore } from '../packages/platform-core/src/store/pg.js';
import { SqliteMigrationDriver } from '../packages/platform-core/src/store/migrations/sqlite-driver.js';
import { PgMigrationDriver } from '../packages/platform-core/src/store/migrations/pg-driver.js';
import { runMigrations } from '../packages/platform-core/src/store/migrations/migrate.js';
import { DEFINITION as BASELINE_MIGRATION } from '../packages/platform-core/src/store/migrations/0001_baseline/index.js';
import {
  diffSchemas,
  formatDiffReport,
  isEmptyDiff,
} from '../packages/platform-core/src/store/migrations/schema/diff.js';
import { introspectPostgresSchema } from '../packages/platform-core/src/store/migrations/schema/pg-introspect.js';
import { introspectSqliteSchema } from '../packages/platform-core/src/store/migrations/schema/sqlite-introspect.js';
import type { MigrationError } from '../packages/platform-core/src/store/migrations/types.js';

// ———————————————————————————————————————————————————————————————————————————
// 常量
// ———————————————————————————————————————————————————————————————————————————

/**
 * 演练用**两个独立数据库**（vitest 并行跑文件，共用会互相 DROP DATABASE）。
 *
 * ⚠ **源库与恢复库必须分开** —— 恢复进「同一个库」证明不了备份产物**可搬迁**。
 */
const PG_SOURCE_DB = 'eap_migration_backup_source_test';
const PG_RESTORE_DB = 'eap_migration_backup_restore_test';

const POSTGRES_URL = process.env.WORKFLOW_TEST_POSTGRES_URL;
const postgresAvailable = Boolean(POSTGRES_URL);

const execFileAsync = promisify(execFile);

/** 一条种子数据 —— 用来证明恢复**不丢数据**。 */
const SEED_TENANT = {
  id: 'backup-tenant-1',
  name: '备份演练租户',
  models: '[]',
  tools: '[]',
  knowledge_bases: '[]',
};

function withDatabase(url: string, db: string): string {
  return url.replace(/\/[^/]*$/, `/${db}`);
}

// ———————————————————————————————————————————————————————————————————————————
// 工具
// ———————————————————————————————————————————————————————————————————————————

/** 在 `PATH` 里找可执行文件（不依赖 shell 的 `which`）。 */
function findOnPath(bin: string): string | null {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, bin);
    try {
      if (existsSync(candidate)) return candidate;
    } catch {
      // —— 不可读的目录：忽略，继续找下一个。
    }
  }
  return null;
}

/**
 * **真实备份工具必须在 PATH 上**。
 *
 * ⚠ 找不到就**直接失败**，不跳过 ——
 * 跳过等于「这个演练没做」，而这正是本批要关掉的那条缺口。
 * 找不到时的修法：`apt-get install -y postgresql-client`（Debian/Ubuntu）。
 */
function requireBackupTools(): void {
  const missing = ['pg_dump', 'pg_restore'].filter((bin) => findOnPath(bin) === null);
  if (missing.length > 0) {
    throw new Error(
      `真实备份 + 恢复演练需要 PostgreSQL 官方客户端：缺 ${missing.join('、')}。\n` +
        'Debian/Ubuntu 上装：apt-get install -y postgresql-client\n' +
        '（这个演练**刻意不跳过** —— 跳过就等于没做。）',
    );
  }
}

/** 跑一个外部命令，失败时把 stdout/stderr 一起带出来（排障要靠它）。 */
async function runTool(bin: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
  try {
    const { stdout } = await execFileAsync(bin, args, {
      env: { ...process.env, ...env },
      maxBuffer: 64 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; message: string };
    throw new Error(
      `${bin} 执行失败：\n${failure.message}\n--- stdout ---\n${failure.stdout ?? ''}\n--- stderr ---\n${failure.stderr ?? ''}`,
    );
  }
}

interface PgEndpoint {
  host: string;
  port: string;
  user: string;
  password: string;
}

function parsePostgresUrl(raw: string): PgEndpoint {
  const url = new URL(raw);
  return {
    host: url.hostname,
    port: url.port || '5432',
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  };
}

/** `pg_dump -Fc`（自定义格式）—— 这是运维里真正用的那一对。 */
async function pgDump(endpoint: PgEndpoint, database: string, file: string): Promise<void> {
  await runTool(
    'pg_dump',
    ['-h', endpoint.host, '-p', endpoint.port, '-U', endpoint.user, '-d', database, '-Fc', '-f', file],
    { PGPASSWORD: endpoint.password },
  );
}

/** `pg_restore` —— 带 `--exit-on-error`：恢复出错必须**响亮地失败**，不能只打个警告。 */
async function pgRestore(endpoint: PgEndpoint, database: string, file: string): Promise<void> {
  await runTool(
    'pg_restore',
    [
      '-h',
      endpoint.host,
      '-p',
      endpoint.port,
      '-U',
      endpoint.user,
      '-d',
      database,
      '--no-owner',
      '--no-privileges',
      '--exit-on-error',
      file,
    ],
    { PGPASSWORD: endpoint.password },
  );
}

/** SQLite 的**官方备份 API** —— 产出一致快照，WAL 也能正确处理。 */
function sqliteBackup(sourceFile: string, backupFile: string): void {
  const db = new Database(sourceFile);
  try {
    db.exec(`VACUUM INTO '${backupFile.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }
}

/**
 * 从 `pg_dump --version` 的输出里取**主版本**。
 *
 * 输出形如 `pg_dump (PostgreSQL) 18.1 (Ubuntu 18.1-0ubuntu0.24.04.1)` → **18**。
 */
export function parseClientMajorVersion(text: string): number | null {
  const match = /PostgreSQL\)\s+(\d+)/.exec(text);
  return match ? Number(match[1]) : null;
}

/**
 * **客户端比服务端新** → 恢复会失败，返回可执行的诊断；否则返回 `null`。
 *
 * ## 为什么这是个真问题（CI 上真的踩到了）
 *
 * PG 17 加了 `transaction_timeout` 这个参数，于是 **PG 17+ 的 `pg_dump`**
 * 写出的备份里会带一句 `SET transaction_timeout = 0;`。
 * 拿它去恢复一个 **PG 16** 的库 → 服务端**不认识**这个参数 →
 *
 * > `pg_restore: error: could not execute query: ERROR: unrecognized configuration
 * > parameter "transaction_timeout"`
 *
 * 客户端**比服务端旧**没问题（老客户端能连新服务端）；
 * 客户端**比服务端新**才会踩这个坑 —— 所以判据是 `客户端主版本 > 服务端主版本`。
 */
export function backupClientMismatch(
  clientMajor: number | null,
  serverVersionNum: number,
): string | null {
  if (clientMajor === null) return '无法从 `pg_dump --version` 的输出里读出客户端主版本。';
  const serverMajor = Math.floor(serverVersionNum / 10000);
  if (clientMajor <= serverMajor) return null;
  return (
    `备份客户端主版本 ${clientMajor} 比服务端主版本 ${serverMajor} **新** —— ` +
    `pg_dump ${clientMajor} 写出的备份里带着服务端不认识的参数` +
    `（PG 17 起有 transaction_timeout），pg_restore 会报 ` +
    `unrecognized configuration parameter。` +
    `必须装与服务端**同主版本**的客户端（apt-get install postgresql-client-${serverMajor}）。`
  );
}

/** 把某个库整个删掉再重建（= 灾难 / 清空目标库）。 */
async function resetDatabase(database: string): Promise<void> {
  const admin = new Client({ connectionString: withDatabase(POSTGRES_URL!, 'postgres') });
  await admin.connect();
  try {
    await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [
      database,
    ]);
    await admin.query('DROP DATABASE IF EXISTS ' + database);
    await admin.query('CREATE DATABASE ' + database);
  } finally {
    await admin.end();
  }
}

// ———————————————————————————————————————————————————————————————————————————
// SQLite 端
// ———————————————————————————————————————————————————————————————————————————

describe('真实备份 + 恢复演练 · SQLite', () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'eap-backup-'));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /**
   * 用**现有的 init() 路径**造一个「生产形状」的库，写一条种子数据，
   * 并且**保持连接打开** —— 也就是「**应用还在跑**」的状态。
   *
   * ⚠ 为什么要保持打开：SQLite 默认开 WAL，写入先进 `-wal` 文件，
   * **没落进 `.db` 主文件**。真实备份正是在这个时刻做的 ——
   * 这也正是**不能简单拷文件**的原因（拷走 `.db` 会连表带数据一起丢）。
   */
  async function openSourceDb(
    file: string,
  ): Promise<{ store: SqliteMetadataStore; live: Database.Database }> {
    const store = new SqliteMetadataStore(file);
    await store.init();

    const live = new Database(file);
    live
      .prepare('INSERT INTO tenants (id,name,models,tools,knowledge_bases) VALUES (?,?,?,?,?)')
      .run(
        SEED_TENANT.id,
        SEED_TENANT.name,
        SEED_TENANT.models,
        SEED_TENANT.tools,
        SEED_TENANT.knowledge_bases,
      );

    return { store, live };
  }

  it('备份 → 删库 → 恢复：结构零差异、数据不丢、备份产物是**真的**', async () => {
    const source = join(dir, 'source.db');
    const backup = join(dir, 'source.db.bak');

    // —— **应用还在跑**的时候做备份（写入还在 WAL 里，没落进 .db 主文件）。
    const { store, live } = await openSourceDb(source);

    // —— 备份前的结构。
    const before = introspectSqliteSchema(live);

    // —— **真实备份**（SQLite 官方备份 API）：它**读穿 WAL**。
    sqliteBackup(source, backup);

    live.close();
    await store.close();

    // —— 备份产物必须**真的是一个 SQLite 库**，不是空文件、不是半个文件。
    const header = readFileSync(backup).subarray(0, 15).toString('utf8');
    expect(header, '备份产物必须是 SQLite 库文件').toBe('SQLite format 3');

    // —— **灾难**：原库没了。
    rmSync(source, { force: true });
    expect(existsSync(source)).toBe(false);

    // —— **真实恢复**：把备份文件放回库的位置。
    const restored = join(dir, 'restored.db');
    copyFileSync(backup, restored);

    const db = new Database(restored);
    try {
      // —— 结构**零差异**。
      const after = introspectSqliteSchema(db);
      const diff = diffSchemas(before, after);
      expect(
        isEmptyDiff(diff),
        '恢复出来的库必须与备份前结构完全一致，否则备份产物**不忠实**：\n' +
          formatDiffReport(diff),
      ).toBe(true);

      // —— 数据没丢。
      const row = db.prepare('SELECT name FROM tenants WHERE id = ?').get(SEED_TENANT.id) as
        | { name: string }
        | undefined;
      expect(row?.name, '恢复后种子数据必须还在').toBe(SEED_TENANT.name);
    } finally {
      db.close();
    }
  });

  it('恢复出来的库能被迁移器**接管**：只登记不执行脚本，数据不丢', async () => {
    const source = join(dir, 'adopt-source.db');
    const backup = join(dir, 'adopt-source.db.bak');

    const { store, live } = await openSourceDb(source);
    sqliteBackup(source, backup);
    live.close();
    await store.close();
    rmSync(source, { force: true });

    const restored = join(dir, 'adopt-restored.db');
    copyFileSync(backup, restored);

    const db = new Database(restored);
    try {
      const before = introspectSqliteSchema(db);
      const result = await runMigrations(new SqliteMigrationDriver(db), [BASELINE_MIGRATION], {
        appliedBy: 'backup-drill',
      });

      // —— **接管**而不是**执行**。
      expect(result.adopted).toEqual(['0001_baseline']);

      // —— 脚本没跑 ⇒ **结构一点没变**（只多了一张版本记录表）。
      const after = introspectSqliteSchema(db);
      expect(Object.keys(after.tables)).toEqual(Object.keys(before.tables));
      for (const [name, table] of Object.entries(before.tables)) {
        expect(after.tables[name]?.columns, `表 ${name} 的列不应被改动`).toEqual(table.columns);
      }

      // —— 数据不丢。
      const row = db.prepare('SELECT name FROM tenants WHERE id = ?').get(SEED_TENANT.id) as
        | { name: string }
        | undefined;
      expect(row?.name).toBe(SEED_TENANT.name);
    } finally {
      db.close();
    }
  });

  it('**反向对照**：恢复出来的库被改了结构 → 迁移器必须**拒绝**（不自动改）', async () => {
    const source = join(dir, 'drift-source.db');
    const backup = join(dir, 'drift-source.db.bak');

    const { store, live } = await openSourceDb(source);
    sqliteBackup(source, backup);
    live.close();
    await store.close();
    rmSync(source, { force: true });

    const restored = join(dir, 'drift-restored.db');
    copyFileSync(backup, restored);

    const db = new Database(restored);
    try {
      // —— 恢复之后有人动了一列（多一列）。
      db.exec('ALTER TABLE workflow_runs ADD COLUMN drift_marker TEXT');

      let caught: unknown;
      try {
        await runMigrations(new SqliteMigrationDriver(db), [BASELINE_MIGRATION], {
          appliedBy: 'backup-drill',
        });
      } catch (error) {
        caught = error;
      }
      expect(caught, '结构漂移的库必须被拒，不能被静默接管').toBeDefined();
      const failure = caught as MigrationError;
      expect(failure.kind).toBe('adopt_rejected');
      // —— 报告要**指名**多出来的那一列。
      expect(failure.detail).toContain('drift_marker');
      expect(failure.detail).toContain('workflow_runs');
    } finally {
      db.close();
    }
  });

  it('备份一个**已被迁移器接管过**的库 → 恢复后迁移器**什么都不做**', async () => {
    const source = join(dir, 'migrated-source.db');
    const backup = join(dir, 'migrated-source.db.bak');

    const { store, live } = await openSourceDb(source);

    // —— 先让它被迁移器接管（于是有了 `schema_migrations`）。
    await runMigrations(new SqliteMigrationDriver(live), [BASELINE_MIGRATION], {
      appliedBy: 'backup-drill',
    });

    sqliteBackup(source, backup);
    live.close();
    await store.close();
    rmSync(source, { force: true });

    const restored = join(dir, 'migrated-restored.db');
    copyFileSync(backup, restored);

    const db = new Database(restored);
    try {
      const result = await runMigrations(new SqliteMigrationDriver(db), [BASELINE_MIGRATION], {
        appliedBy: 'backup-drill',
      });

      // —— 版本记录**跟着备份一起活过来了** → 不该重新接管、更不该重跑。
      expect(result.adopted).toEqual([]);
      expect(result.alreadyApplied).toEqual(['0001_baseline']);
      expect(result.applied).toEqual([]);

      const rows = db.prepare('SELECT count(*) AS total FROM schema_migrations').get() as {
        total: number;
      };
      expect(Number(rows.total)).toBe(1);
    } finally {
      db.close();
    }
  });
});

describe('备份客户端与服务端的**版本预检**（纯逻辑，不碰库）', () => {
  it('能从 `pg_dump --version` 的输出里读出主版本', () => {
    expect(parseClientMajorVersion('pg_dump (PostgreSQL) 16.16 (Ubuntu 16.16-0ubuntu0.24.04.1)')).toBe(16);
    expect(parseClientMajorVersion('pg_dump (PostgreSQL) 18.1 (Ubuntu 18.1-0ubuntu0.24.04.1)')).toBe(18);
    expect(parseClientMajorVersion('pg_dump (PostgreSQL) 9.6.24')).toBe(9);
    // —— 读不出来 → 返回 null（而不是编一个版本号）。
    expect(parseClientMajorVersion('some other tool')).toBeNull();
  });

  it('客户端**比服务端新** → 必须报错（恢复会失败）', () => {
    // —— 这正是 CI 上真的踩到的那一刀：
    //    PG 18 的 pg_dump 写出的备份，PG 16 的服务端恢复不了。
    const message = backupClientMismatch(18, 160016);
    expect(message).toBeTruthy();
    expect(message).toContain('transaction_timeout');
    expect(message).toContain('postgresql-client-16');
  });

  it('客户端与服务端**同主版本** → 放行', () => {
    expect(backupClientMismatch(16, 160016)).toBeNull();
  });

  it('客户端**比服务端旧** → 放行（老客户端能连新服务端）', () => {
    expect(backupClientMismatch(14, 160016)).toBeNull();
    expect(backupClientMismatch(16, 170002)).toBeNull();
  });

  it('读不出客户端版本 → **当成有问题**（不能猜）', () => {
    expect(backupClientMismatch(null, 160016)).toBeTruthy();
  });
});

// ———————————————————————————————————————————————————————————————————————————
// PostgreSQL 端
// ———————————————————————————————————————————————————————————————————————————

describe('真实备份 + 恢复演练 · PostgreSQL（pg_dump / pg_restore）', () => {
  let dir: string;

  beforeAll(async () => {
    if (!postgresAvailable) return;
    // —— **真实备份工具必须在 PATH 上**；缺了就**直接失败**，不跳过。
    requireBackupTools();

    // —— **版本预检**：客户端比服务端新 → 恢复会失败（见 `backupClientMismatch`）。
    //    这里提前失败并说清怎么修，而不是让它在恢复中途报一句天书。
    const clientText = await runTool('pg_dump', ['--version']);
    const clientMajor = parseClientMajorVersion(clientText);
    {
      const admin = new Client({ connectionString: withDatabase(POSTGRES_URL!, 'postgres') });
      await admin.connect();
      try {
        const rows = await admin.query('SHOW server_version_num');
        const serverVersionNum = Number(rows.rows[0]?.server_version_num ?? 0);
        const mismatch = backupClientMismatch(clientMajor, serverVersionNum);
        if (mismatch) {
          throw new Error(
            `真实备份 + 恢复演练的版本预检没过：\n${mismatch}\n` +
              `（客户端实际版本：${clientText.trim()}）`,
          );
        }
      } finally {
        await admin.end();
      }
    }

    dir = mkdtempSync(join(tmpdir(), 'eap-backup-pg-'));
    await resetDatabase(PG_SOURCE_DB);
    await resetDatabase(PG_RESTORE_DB);
  });

  afterAll(async () => {
    if (!postgresAvailable) return;
    rmSync(dir, { recursive: true, force: true });
    await resetDatabase(PG_SOURCE_DB);
    await resetDatabase(PG_RESTORE_DB);
  });

  const skip = postgresAvailable ? it : it.skip;

  /** 用**现有的 init() 路径**造一个「生产形状」的库，再写一条种子数据。 */
  async function buildSourceDb(url: string): Promise<void> {
    const store = new PgMetadataStore(url);
    try {
      await store.init();
    } finally {
      await store.close();
    }

    const pool = new Pool({ connectionString: url });
    try {
      await pool.query(
        'INSERT INTO tenants (id,name,models,tools,knowledge_bases) VALUES ($1,$2,$3,$4,$5)',
        [
          SEED_TENANT.id,
          SEED_TENANT.name,
          SEED_TENANT.models,
          SEED_TENANT.tools,
          SEED_TENANT.knowledge_bases,
        ],
      );
    } finally {
      await pool.end();
    }
  }

  skip(
    'pg_dump → DROP DATABASE → pg_restore：结构零差异、数据不丢、备份产物是**真的**',
    async () => {
      const endpoint = parsePostgresUrl(POSTGRES_URL!);
      const sourceUrl = withDatabase(POSTGRES_URL!, PG_SOURCE_DB);
      const restoreUrl = withDatabase(POSTGRES_URL!, PG_RESTORE_DB);
      const dumpFile = join(dir, 'source.dump');

      await buildSourceDb(sourceUrl);

      // —— 备份前的结构。
      const before = await (async () => {
        const pool = new Pool({ connectionString: sourceUrl });
        try {
          return await introspectPostgresSchema(pool, 'public');
        } finally {
          await pool.end();
        }
      })();

      // —— **真实备份**。
      await pgDump(endpoint, PG_SOURCE_DB, dumpFile);

      // —— 备份产物必须**真的能被 pg_restore 读懂**（`--list` 列出里面的对象）。
      const listing = await runTool('pg_restore', ['--list', dumpFile], {
        PGPASSWORD: endpoint.password,
      });
      expect(listing, 'pg_restore --list 必须能列出备份内容').toContain('TABLE');
      expect(listing).toContain('tenants');

      // —— **灾难**：源库整个没了。
      await resetDatabase(PG_SOURCE_DB);

      // —— **真实恢复**：恢复到**另一个库**（证明产物**可搬迁**）。
      await resetDatabase(PG_RESTORE_DB);
      await pgRestore(endpoint, PG_RESTORE_DB, dumpFile);

      const pool = new Pool({ connectionString: restoreUrl });
      try {
        const after = await introspectPostgresSchema(pool, 'public');
        const diff = diffSchemas(before, after);
        expect(
          isEmptyDiff(diff),
          '恢复出来的库必须与备份前结构完全一致，否则备份产物**不忠实**：\n' +
            formatDiffReport(diff),
        ).toBe(true);

        const row = await pool.query('SELECT name FROM tenants WHERE id = $1', [SEED_TENANT.id]);
        expect(row.rows[0]?.name, '恢复后种子数据必须还在').toBe(SEED_TENANT.name);
      } finally {
        await pool.end();
      }
    },
    180_000,
  );

  skip('恢复出来的库能被迁移器**接管**：只登记不执行脚本，数据不丢', async () => {
    const endpoint = parsePostgresUrl(POSTGRES_URL!);
    const sourceUrl = withDatabase(POSTGRES_URL!, PG_SOURCE_DB);
    const restoreUrl = withDatabase(POSTGRES_URL!, PG_RESTORE_DB);
    const dumpFile = join(dir, 'adopt.dump');

    await buildSourceDb(sourceUrl);
    await pgDump(endpoint, PG_SOURCE_DB, dumpFile);

    // —— 源库删掉（灾难），恢复库清空后从产物恢复。
    await resetDatabase(PG_SOURCE_DB);
    await resetDatabase(PG_RESTORE_DB);
    await pgRestore(endpoint, PG_RESTORE_DB, dumpFile);

    const pool = new Pool({ connectionString: restoreUrl });
    try {
      const before = await introspectPostgresSchema(pool, 'public');
      const result = await runMigrations(new PgMigrationDriver(pool), [BASELINE_MIGRATION], {
        appliedBy: 'backup-drill',
      });

      expect(result.adopted).toEqual(['0001_baseline']);

      const after = await introspectPostgresSchema(pool, 'public');
      expect(Object.keys(after.tables)).toEqual(Object.keys(before.tables));
      for (const [name, table] of Object.entries(before.tables)) {
        expect(after.tables[name]?.columns, `表 ${name} 的列不应被改动`).toEqual(table.columns);
      }

      const row = await pool.query('SELECT name FROM tenants WHERE id = $1', [SEED_TENANT.id]);
      expect(row.rows[0]?.name).toBe(SEED_TENANT.name);
    } finally {
      await pool.end();
    }
  }, 180_000);

  skip('**反向对照**：恢复出来的库被改了结构 → 迁移器必须**拒绝**（不自动改）', async () => {
    const endpoint = parsePostgresUrl(POSTGRES_URL!);
    const sourceUrl = withDatabase(POSTGRES_URL!, PG_SOURCE_DB);
    const restoreUrl = withDatabase(POSTGRES_URL!, PG_RESTORE_DB);
    const dumpFile = join(dir, 'drift.dump');

    await buildSourceDb(sourceUrl);
    await pgDump(endpoint, PG_SOURCE_DB, dumpFile);
    await resetDatabase(PG_SOURCE_DB);
    await resetDatabase(PG_RESTORE_DB);
    await pgRestore(endpoint, PG_RESTORE_DB, dumpFile);

    const pool = new Pool({ connectionString: restoreUrl });
    try {
      await pool.query('ALTER TABLE workflow_runs ADD COLUMN drift_marker TEXT');

      let caught: unknown;
      try {
        await runMigrations(new PgMigrationDriver(pool), [BASELINE_MIGRATION], {
          appliedBy: 'backup-drill',
        });
      } catch (error) {
        caught = error;
      }
      expect(caught, '结构漂移的库必须被拒，不能被静默接管').toBeDefined();
      const failure = caught as MigrationError;
      expect(failure.kind).toBe('adopt_rejected');
      expect(failure.detail).toContain('drift_marker');
      expect(failure.detail).toContain('workflow_runs');
    } finally {
      await pool.end();
    }
  }, 180_000);

  skip('备份一个**已被迁移器接管过**的库 → 恢复后迁移器**什么都不做**', async () => {
    const endpoint = parsePostgresUrl(POSTGRES_URL!);
    const sourceUrl = withDatabase(POSTGRES_URL!, PG_SOURCE_DB);
    const restoreUrl = withDatabase(POSTGRES_URL!, PG_RESTORE_DB);
    const dumpFile = join(dir, 'migrated.dump');

    await buildSourceDb(sourceUrl);

    // —— 先让它被迁移器接管（于是有了 `schema_migrations`）。
    {
      const pool = new Pool({ connectionString: sourceUrl });
      try {
        await runMigrations(new PgMigrationDriver(pool), [BASELINE_MIGRATION], {
          appliedBy: 'backup-drill',
        });
      } finally {
        await pool.end();
      }
    }

    await pgDump(endpoint, PG_SOURCE_DB, dumpFile);
    await resetDatabase(PG_SOURCE_DB);
    await resetDatabase(PG_RESTORE_DB);
    await pgRestore(endpoint, PG_RESTORE_DB, dumpFile);

    const pool = new Pool({ connectionString: restoreUrl });
    try {
      const result = await runMigrations(new PgMigrationDriver(pool), [BASELINE_MIGRATION], {
        appliedBy: 'backup-drill',
      });

      expect(result.adopted).toEqual([]);
      expect(result.alreadyApplied).toEqual(['0001_baseline']);
      expect(result.applied).toEqual([]);

      const rows = await pool.query('SELECT count(*)::int AS total FROM schema_migrations');
      expect(Number(rows.rows[0]?.total)).toBe(1);
    } finally {
      await pool.end();
    }
  }, 180_000);
});
