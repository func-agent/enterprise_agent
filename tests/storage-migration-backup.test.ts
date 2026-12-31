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
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { Client, Pool } from 'pg';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SqliteMetadataStore } from '../packages/platform-core/src/store/metadata.js';
import { PgMetadataStore } from '../packages/platform-core/src/store/pg.js';
import { SqliteMigrationDriver } from '../packages/platform-core/src/store/migrations/sqlite-driver.js';
import { PgMigrationDriver } from '../packages/platform-core/src/store/migrations/pg-driver.js';
import { runMigrations } from '../packages/platform-core/src/store/migrations/migrate.js';
import { MIGRATIONS } from '../packages/platform-core/src/store/migrations/index.js';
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
const BACKUP_SHARD = process.env.EAP_BACKUP_SHARD ?? '';
const BACKUP_SHARD_CASES: Record<string, number[]> = { a: [1, 2], b: [3, 4] };
const PG_SOURCE_DB = `eap_migration_backup_source_test${BACKUP_SHARD ? `_${BACKUP_SHARD}` : ''}`;
const PG_RESTORE_DB = `eap_migration_backup_restore_test${BACKUP_SHARD ? `_${BACKUP_SHARD}` : ''}`;

const POSTGRES_URL = process.env.WORKFLOW_TEST_POSTGRES_URL;
const postgresAvailable = Boolean(POSTGRES_URL);

const execFileAsync = promisify(execFile);

/**
 * 钩子的**显式超时**。
 *
 * ⚠ vitest 的 `hookTimeout` **默认只有 10 秒** ——
 * 而本文件的每个钩子都要做 **2 次 `DROP DATABASE` + `CREATE DATABASE`**
 * （PG 里建/删库比删 schema 慢得多），机器一忙就**超时**。
 * 实测踩到过一次：全量 1256 条用例**全过**，但**一个文件**因为钩子超时而判红。
 * → 显式给足时间，别靠「重跑一次就绿」。
 */
const HOOK_TIMEOUT_MS = 120_000;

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

/** 备份客户端的来源。 */
export type ClientMode = 'path' | 'docker' | 'none';

/**
 * **选哪种客户端**（纯函数，好穷举）。
 *
 * - `path` —— `PATH` 上的客户端，**主版本不高于服务端** → 直接用；
 * - `docker` —— 用 `postgres:<服务端主版本>` 镜像里的客户端（版本天然一致）；
 * - `none` —— 两条路都走不通 → **直接失败**。
 *
 * ⚠ 客户端**比服务端旧**是可以的（老客户端能连新服务端），
 * 只有**比服务端新**才会踩 `transaction_timeout` 那个坑。
 */
export function chooseClientMode(
  clientMajor: number | null,
  serverVersionNum: number,
  hasDocker: boolean,
): ClientMode {
  // —— **同主版本**才用 PATH 上的客户端（两个方向不一致都会失败，见上）。
  if (clientMajor !== null && !backupClientMismatch(clientMajor, serverVersionNum)) return 'path';
  // —— 否则改用与服务端**同镜像**里的客户端（版本天然一致）。
  if (hasDocker) return 'docker';
  return 'none';
}

/**
 * **备份客户端怎么跑**。
 *
 * ## 为什么要有这层抽象
 *
 * 客户端主版本**不能比服务端新**（PG 17+ 的 `pg_dump` 会往备份里写
 * `SET transaction_timeout = 0;`，PG 16 的服务端不认）。
 * 所以客户端的来源有两条路：
 *
 * 1. `PATH` 上的 `pg_dump` / `pg_restore` —— **版本不高于服务端**时直接用；
 * 2. **docker**：跑 `postgres:<服务端主版本>` 镜像里的客户端 ——
 *    **与服务端同一个镜像，版本天然一致**。
 *
 * 两条都不行 → **直接失败**（见 `resolvePgToolRunner`）。
 */
interface PgToolRunner {
  /** 客户端主版本（读不出来为 null）。 */
  major: number | null;
  /** 这次用的是什么方式（写进报错信息里，方便排障）。 */
  how: string;
  /**
   * 跑一次客户端工具。
   *
   * `args` 里的 `{file}` 会被替换成**宿主文件路径**（docker 模式下映射到容器内
   * `/backup/dump.bin`）—— 这样调用方不必关心是哪条路。
   */
  run(
    tool: 'pg_dump' | 'pg_restore',
    args: string[],
    env: Record<string, string>,
    hostFile: string,
  ): Promise<string>;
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

/** 走 `PATH` 上的客户端。 */
function pathToolRunner(major: number | null): PgToolRunner {
  return {
    major,
    how: 'PATH 上的 pg_dump / pg_restore',
    async run(tool, args, env, hostFile) {
      return runTool(
        tool,
        args.map((arg) => (arg === '{file}' ? hostFile : arg)),
        env,
      );
    },
  };
}

/**
 * 走 docker：跑**与服务端同一个镜像**里的客户端。
 *
 * ⚠ `--network host` 让容器能访问宿主机的 `127.0.0.1:5432`。
 * （macOS 上的 Docker Desktop 需要 4.34+ 才支持 host networking。）
 */
function dockerToolRunner(serverMajor: number, backupDir: string): PgToolRunner {
  return {
    // —— 镜像 tag 就是服务端主版本 → 版本**天然一致**。
    major: serverMajor,
    how: `docker 里的 postgres:${serverMajor} 镜像（与服务端同版本）`,
    async run(tool, args, env, hostFile) {
      const dockerArgs = ['run', '--rm', '--network', 'host', '-v', `${backupDir}:/backup`];
      for (const [key, value] of Object.entries(env)) {
        dockerArgs.push('-e', `${key}=${value}`);
      }
      dockerArgs.push(`postgres:${serverMajor}`, tool);
      for (const arg of args) {
        // —— 宿主文件 → 容器内 /backup 下的**同名**文件。
        //    （早先这里一律映射成 `/backup/dump.bin`，于是**所有**备份产物
        //      共用同一个名字 —— 换个文件名就静默覆盖别人。已按真实文件名映射。）
        dockerArgs.push(arg === '{file}' ? `/backup/${basename(hostFile)}` : arg);
      }
      return runTool('docker', dockerArgs);
    },
  };
}

/** `pg_dump -Fc`（自定义格式）—— 这是运维里真正用的那一对。 */
async function pgDump(
  runner: PgToolRunner,
  endpoint: PgEndpoint,
  database: string,
  file: string,
): Promise<void> {
  await runner.run(
    'pg_dump',
    ['-h', endpoint.host, '-p', endpoint.port, '-U', endpoint.user, '-d', database, '-Fc', '-f', '{file}'],
    { PGPASSWORD: endpoint.password },
    file,
  );
}

/** `pg_restore` —— 带 `--exit-on-error`：恢复出错必须**响亮地失败**，不能只打个警告。 */
async function pgRestore(
  runner: PgToolRunner,
  endpoint: PgEndpoint,
  database: string,
  file: string,
): Promise<void> {
  await runner.run(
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
      '{file}',
    ],
    { PGPASSWORD: endpoint.password },
    file,
  );
}

/**
 * **解析「备份客户端怎么跑」**。
 *
 * 顺序：
 *
 * 1. `PATH` 上的客户端 —— **主版本不高于服务端**时直接用（本地开发走这条）；
 * 2. **docker**：跑 `postgres:<服务端主版本>` 镜像里的客户端 ——
 *    **与服务端同一个镜像，版本天然一致**（CI 走这条，不依赖 apt）；
 * 3. 两条都不行 → **直接失败**，并说清怎么修。
 */
async function resolvePgToolRunner(
  serverVersionNum: number,
  backupDir: string,
): Promise<PgToolRunner> {
  let pathProblem: string | null = null;
  let clientMajor: number | null = null;

  if (findOnPath('pg_dump') !== null && findOnPath('pg_restore') !== null) {
    const versionText = await runTool('pg_dump', ['--version']);
    clientMajor = parseClientMajorVersion(versionText);
    pathProblem = backupClientMismatch(clientMajor, serverVersionNum);
  }

  const mode = chooseClientMode(
    clientMajor,
    serverVersionNum,
    findOnPath('docker') !== null,
  );
  if (mode === 'path') return pathToolRunner(clientMajor);
  if (mode === 'docker') {
    return dockerToolRunner(Math.floor(serverVersionNum / 10000), backupDir);
  }

  throw new Error(
    `真实备份 + 恢复演练找不到**与服务端同主版本**的 pg_dump / pg_restore。\n` +
      (pathProblem ? `${pathProblem}\n` : '') +
      '两条路都走不通：\n' +
      '① `PATH` 上没有客户端，或它的主版本比服务端新（见上）；\n' +
      '② 机器上没有 docker（无法用与服务端同镜像里的客户端）。\n' +
      '修法：装与服务端**同主版本**的客户端（apt-get install postgresql-client-<服务端主版本>），' +
      '或者装 docker。\n' +
      '（这个演练**刻意不跳过** —— 跳过等于「这个演练没做」。）',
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
 * **客户端与服务端主版本不一致** → 备份或恢复必失败，返回可执行的诊断；
 * 一致则返回 `null`。
 *
 * ## 两个方向都会失败（实测，2026-12-09 第三轮复核）
 *
 * | 客户端 vs 服务端 | 结果 |
 * |---|---|
 * | **旧**（如 pg_dump 14 → PG 16） | **导出直接被拒**：`pg_dump: error: server version: 16.16; pg_dump version: 14.25` / `aborting because of server version mismatch` |
 * | **新**（如 pg_dump 18 → PG 16） | 导出**成功**，但备份里带着服务端**不认识**的参数（PG 17 起有 `transaction_timeout`）→ `pg_restore: error: could not execute query: ERROR: unrecognized configuration parameter "transaction_timeout"` |
 * | **同主版本** | ✅ 导出与恢复都正常 |
 *
 * → 所以判据是 **必须同主版本**（不是「不高于」）。
 *
 * ⚠ 复核前这里写的是「客户端**旧**没问题（老客户端能连新服务端）」——
 * **那是错的**：pg_dump 14 连 PG 16 服务端都**导不出**（上表第一行，实测）。
 */
export function backupClientMismatch(
  clientMajor: number | null,
  serverVersionNum: number,
): string | null {
  if (clientMajor === null) return '无法从 `pg_dump --version` 的输出里读出客户端主版本。';
  const serverMajor = Math.floor(serverVersionNum / 10000);
  if (clientMajor === serverMajor) return null;
  const why =
    clientMajor < serverMajor
      ? `pg_dump ${clientMajor} 比服务端**旧** → 导出会被直接拒绝` +
        `（"aborting because of server version mismatch"）。`
      : `pg_dump ${clientMajor} 比服务端**新** → 写出的备份里带着服务端**不认识**的参数` +
        `（PG 17 起有 transaction_timeout）→ pg_restore 会报 ` +
        `unrecognized configuration parameter。`;
  return (
    `备份客户端主版本 ${clientMajor} 与服务端主版本 ${serverMajor} **不一致** —— ${why}` +
    `必须用与服务端**同主版本**的客户端（apt-get install postgresql-client-${serverMajor}）。`
  );
}

/**
 * 删目录 —— **先放开权限**再删。
 *
 * docker 里跑出来的备份产物属主是 **root**，宿主用户（非 root）删它可能 EACCES。
 */
function removeDirForce(dir: string): void {
  try {
    chmodSync(dir, 0o777);
  } catch {
    // —— 目录可能已经不在了：忽略（rmSync 有 force）。
  }
  rmSync(dir, { recursive: true, force: true });
}

/** 问服务端的主版本（`server_version_num` → 160016 → 16）。 */
async function queryServerVersionNum(): Promise<number> {
  const admin = new Client({ connectionString: withDatabase(POSTGRES_URL!, 'postgres') });
  await admin.connect();
  try {
    const rows = await admin.query('SHOW server_version_num');
    return Number(rows.rows[0]?.server_version_num ?? 0);
  } finally {
    await admin.end();
  }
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

/**
 * 只**删**不建（收尾用）。
 *
 * ⚠ 收尾曾经用 `resetDatabase()` —— 那是「删掉再**重建**」，
 * 于是每次跑完全量都留下两个**空库**（`eap_migration_backup_source_test` /
 * `eap_migration_backup_restore_test`）在 PG 里躺着，看起来像遗留垃圾。
 * 演练用的库跑完就该**消失**，不留空壳。
 */
async function dropDatabase(database: string): Promise<void> {
  const admin = new Client({ connectionString: withDatabase(POSTGRES_URL!, 'postgres') });
  await admin.connect();
  try {
    await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [
      database,
    ]);
    await admin.query('DROP DATABASE IF EXISTS ' + database);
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
      const result = await runMigrations(new SqliteMigrationDriver(db), MIGRATIONS, {
        appliedBy: 'backup-drill',
      });

      // —— **接管**而不是**执行**。
      expect(result.adopted).toEqual(['0001_baseline', '0002_library_space', '0003_library_trash', '0004_workflow_v2_operations', '0005_workflow_tree_budget', '0006_workflow_budget_settled', '0007_skills', '0008_skill_triggers', '0009_knowledge_pdf', '0010_skill_app_and_trigger_stats', '0011_workflow_run_app_id', '0012_knowledge_contextual_status', '0013_library_acl_and_versions', '0014_library_item_acl', '0015_runtime_settings', '0016_knowledge_doc_versions', '0017_list_query_indexes', '0018_library_active_indexes']);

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
        await runMigrations(new SqliteMigrationDriver(db), MIGRATIONS, {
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
    await runMigrations(new SqliteMigrationDriver(live), MIGRATIONS, {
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
      const result = await runMigrations(new SqliteMigrationDriver(db), MIGRATIONS, {
        appliedBy: 'backup-drill',
      });

      // —— 版本记录**跟着备份一起活过来了** → 不该重新接管、更不该重跑。
      expect(result.adopted).toEqual([]);
      expect(result.alreadyApplied).toEqual(['0001_baseline', '0002_library_space', '0003_library_trash', '0004_workflow_v2_operations', '0005_workflow_tree_budget', '0006_workflow_budget_settled', '0007_skills', '0008_skill_triggers', '0009_knowledge_pdf', '0010_skill_app_and_trigger_stats', '0011_workflow_run_app_id', '0012_knowledge_contextual_status', '0013_library_acl_and_versions', '0014_library_item_acl', '0015_runtime_settings', '0016_knowledge_doc_versions', '0017_list_query_indexes', '0018_library_active_indexes']);
      expect(result.applied).toEqual([]);

      const rows = db.prepare('SELECT count(*) AS total FROM schema_migrations').get() as {
        total: number;
      };
      expect(Number(rows.total)).toBe(18);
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

  it('客户端**比服务端旧** → **也必须报错**（pg_dump 会拒绝导出）', () => {
    // —— 复核前这里写的是「客户端旧 → 放行」—— **那是错的**。
    //    实测：pg_dump 14.25 → PG 16.16 服务端 →
    //    `aborting because of server version mismatch`（导都导不出来）。
    const message = backupClientMismatch(14, 160016);
    expect(message).toBeTruthy();
    expect(message).toContain('server version mismatch');
    // —— 反向：客户端旧、服务端新 → 同样不行。
    expect(backupClientMismatch(16, 170002)).toBeTruthy();
  });

  it('读不出客户端版本 → **当成有问题**（不能猜）', () => {
    expect(backupClientMismatch(null, 160016)).toBeTruthy();
  });

  it('选客户端：**同主版本** → 用 `PATH` 上的', () => {
    expect(chooseClientMode(16, 160016, true)).toBe('path');
  });

  it('选客户端：主版本**不一致** → 不用 `PATH` 上的（两个方向都不行）', () => {
    // —— 客户端旧 → pg_dump 拒绝导出；客户端新 → 恢复时被服务端拒绝。
    expect(chooseClientMode(14, 160016, true)).toBe('docker');
    expect(chooseClientMode(16, 170002, true)).toBe('docker');
  });

  it('选客户端：客户端比服务端新 → **改用同版本镜像**（docker）', () => {
    // —— 这正是 CI 上踩到的那一刀：PG 18 的客户端配 PG 16 的服务端。
    expect(chooseClientMode(18, 160016, true)).toBe('docker');
    // —— 读不出客户端版本 → 也不能瞎用。
    expect(chooseClientMode(null, 160016, true)).toBe('docker');
  });

  it('选客户端：两条路都走不通 → `none`（**必须失败**，不能瞎来）', () => {
    expect(chooseClientMode(18, 160016, false)).toBe('none');
    expect(chooseClientMode(null, 160016, false)).toBe('none');
  });
});

// ———————————————————————————————————————————————————————————————————————————
// PostgreSQL 端
// ———————————————————————————————————————————————————————————————————————————

describe('真实备份 + 恢复演练 · PostgreSQL（pg_dump / pg_restore）', () => {
  let dir: string;
  /** 备份客户端怎么跑（PATH 上的 / docker 里的同版本镜像）。 */
  let runner: PgToolRunner;

  beforeAll(async () => {
    if (!postgresAvailable) return;
    dir = mkdtempSync(join(tmpdir(), 'eap-backup-pg-'));

    // —— 先问**服务端**的主版本（决定用哪个客户端）。
    const serverVersionNum = await queryServerVersionNum();
    // —— 解析「备份客户端怎么跑」：PATH 上的（版本不高于服务端时），
    //    否则用与服务端**同镜像**里的客户端（docker）。
    //    两条都不行 → **直接失败**，不跳过（见 `resolvePgToolRunner`）。
    runner = await resolvePgToolRunner(serverVersionNum, dir);
  }, HOOK_TIMEOUT_MS);

  /**
   * 每条用例**之前**都把两个库重置一遍。
   *
   * ⚠ **为什么必须这样**：原来只在 `beforeAll` 重置一次，靠「上一条用例的
   * 『灾难』步骤把源库删掉」来保证下一条从干净状态开始。
   * 于是**上一条一旦在中途失败**（没走到那一步），下一条 `buildSourceDb()`
   * 的种子数据 INSERT 就撞**主键重复** → **一条失败级联成四条**。
   *
   * 教训（和「并行跑文件会互相 DROP 表」同一类）：**用例之间不能有隐式依赖**。
   */
  beforeEach(async () => {
    if (!postgresAvailable) return;
    await resetDatabase(PG_SOURCE_DB);
    await resetDatabase(PG_RESTORE_DB);
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    // —— 收尾**只删不建**：演练库跑完就该消失。
    //    原来这里用 `resetDatabase()`（删掉再**重建**）⇒ 每次跑完全量都留下
    //    两个空库在 PG 里躺着，看起来像遗留垃圾。
    //
    // ⚠ 清理**不再挂在 `postgresAvailable` 上** ——
    //    那个判定只是「环境变量设了没」，**不是**「PG 真的连得上」。
    //    上一次跑崩了留下的残库，在没设环境变量的那次跑里会一直躺着 ⇒
    //    清理要**自己**去试，而不是跟着「要不要跑 PG 用例」的开关走。
    //
    //    清理失败（连不上 / 库被占用）**只记 warn，不把文件判红** ——
    //    清理是 housekeeping、不是被测对象；
    //    把一个已经跑完的文件因为删不掉残库再判一次红，是在惩罚无关的失败。
    //    但也**不静默**：残库叫什么、为什么没删掉，都写清楚。
    // —— docker 里跑出来的产物**属主是 root** → 宿主用户删它可能 EACCES。
    //    `removeDirForce` 先把权限放开再删（删目录里的文件靠的是**目录**的写权限，
    //    但万一目录本身被容器改过属主/权限，就会删不掉 → 收尾报错）。
    if (dir) removeDirForce(dir);
    if (!POSTGRES_URL) return;
    for (const database of [PG_SOURCE_DB, PG_RESTORE_DB]) {
      try {
        await dropDatabase(database);
      } catch (err) {
        console.warn(
          `[storage-migration-backup] 未能删除演练库 ${database}：${String(err)}` +
            '（残库会留在 PG 里，下次跑带 WORKFLOW_TEST_POSTGRES_URL 时会被清掉）',
        );
      }
    }
  }, HOOK_TIMEOUT_MS);

  let pgCaseNo = 0;
  const skip = (name: string, fn: () => Promise<void>, timeout?: number): void => {
    pgCaseNo += 1;
    const enabled = postgresAvailable
      && (!BACKUP_SHARD || (BACKUP_SHARD_CASES[BACKUP_SHARD] ?? []).includes(pgCaseNo));
    const testFn = enabled ? it : it.skip;
    testFn(name, fn, timeout);
  };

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
      await pgDump(runner, endpoint, PG_SOURCE_DB, dumpFile);

      // —— 备份产物必须**真的能被 pg_restore 读懂**（`--list` 列出里面的对象）。
      const listing = await runner.run(
        'pg_restore',
        ['--list', '{file}'],
        { PGPASSWORD: endpoint.password },
        dumpFile,
      );
      expect(listing, 'pg_restore --list 必须能列出备份内容').toContain('TABLE');
      expect(listing).toContain('tenants');

      // —— **灾难**：源库整个没了。
      await resetDatabase(PG_SOURCE_DB);

      // —— **真实恢复**：恢复到**另一个库**（证明产物**可搬迁**）。
      await resetDatabase(PG_RESTORE_DB);
      await pgRestore(runner, endpoint, PG_RESTORE_DB, dumpFile);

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
    // 真实 pg_dump/pg_restore 单条 110–124s，全量并发下会超过 180s；放宽到 300s
    300_000,
  );

  skip('恢复出来的库能被迁移器**接管**：只登记不执行脚本，数据不丢', async () => {
    const endpoint = parsePostgresUrl(POSTGRES_URL!);
    const sourceUrl = withDatabase(POSTGRES_URL!, PG_SOURCE_DB);
    const restoreUrl = withDatabase(POSTGRES_URL!, PG_RESTORE_DB);
    const dumpFile = join(dir, 'adopt.dump');

    await buildSourceDb(sourceUrl);
    await pgDump(runner, endpoint, PG_SOURCE_DB, dumpFile);

    // —— 源库删掉（灾难），恢复库清空后从产物恢复。
    await resetDatabase(PG_SOURCE_DB);
    await resetDatabase(PG_RESTORE_DB);
    await pgRestore(runner, endpoint, PG_RESTORE_DB, dumpFile);

    const pool = new Pool({ connectionString: restoreUrl });
    try {
      const before = await introspectPostgresSchema(pool, 'public');
      const result = await runMigrations(new PgMigrationDriver(pool), MIGRATIONS, {
        appliedBy: 'backup-drill',
      });

      expect(result.adopted).toEqual(['0001_baseline', '0002_library_space', '0003_library_trash', '0004_workflow_v2_operations', '0005_workflow_tree_budget', '0006_workflow_budget_settled', '0007_skills', '0008_skill_triggers', '0009_knowledge_pdf', '0010_skill_app_and_trigger_stats', '0011_workflow_run_app_id', '0012_knowledge_contextual_status', '0013_library_acl_and_versions', '0014_library_item_acl', '0015_runtime_settings', '0016_knowledge_doc_versions', '0017_list_query_indexes', '0018_library_active_indexes']);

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
  }, 300_000);

  skip('**反向对照**：恢复出来的库被改了结构 → 迁移器必须**拒绝**（不自动改）', async () => {
    const endpoint = parsePostgresUrl(POSTGRES_URL!);
    const sourceUrl = withDatabase(POSTGRES_URL!, PG_SOURCE_DB);
    const restoreUrl = withDatabase(POSTGRES_URL!, PG_RESTORE_DB);
    const dumpFile = join(dir, 'drift.dump');

    await buildSourceDb(sourceUrl);
    await pgDump(runner, endpoint, PG_SOURCE_DB, dumpFile);
    await resetDatabase(PG_SOURCE_DB);
    await resetDatabase(PG_RESTORE_DB);
    await pgRestore(runner, endpoint, PG_RESTORE_DB, dumpFile);

    const pool = new Pool({ connectionString: restoreUrl });
    try {
      await pool.query('ALTER TABLE workflow_runs ADD COLUMN drift_marker TEXT');

      let caught: unknown;
      try {
        await runMigrations(new PgMigrationDriver(pool), MIGRATIONS, {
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
  }, 300_000);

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
        await runMigrations(new PgMigrationDriver(pool), MIGRATIONS, {
          appliedBy: 'backup-drill',
        });
      } finally {
        await pool.end();
      }
    }

    await pgDump(runner, endpoint, PG_SOURCE_DB, dumpFile);
    await resetDatabase(PG_SOURCE_DB);
    await resetDatabase(PG_RESTORE_DB);
    await pgRestore(runner, endpoint, PG_RESTORE_DB, dumpFile);

    const pool = new Pool({ connectionString: restoreUrl });
    try {
      const result = await runMigrations(new PgMigrationDriver(pool), MIGRATIONS, {
        appliedBy: 'backup-drill',
      });

      expect(result.adopted).toEqual([]);
      expect(result.alreadyApplied).toEqual(['0001_baseline', '0002_library_space', '0003_library_trash', '0004_workflow_v2_operations', '0005_workflow_tree_budget', '0006_workflow_budget_settled', '0007_skills', '0008_skill_triggers', '0009_knowledge_pdf', '0010_skill_app_and_trigger_stats', '0011_workflow_run_app_id', '0012_knowledge_contextual_status', '0013_library_acl_and_versions', '0014_library_item_acl', '0015_runtime_settings', '0016_knowledge_doc_versions', '0017_list_query_indexes', '0018_library_active_indexes']);
      expect(result.applied).toEqual([]);

      const rows = await pool.query('SELECT count(*)::int AS total FROM schema_migrations');
      // 每个迁移一行 —— 当前共 18 个迁移。
      expect(Number(rows.rows[0]?.total)).toBe(18);
    } finally {
      await pool.end();
    }
  }, 300_000);
});
