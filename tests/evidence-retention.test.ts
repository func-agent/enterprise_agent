/**
 * **证据记录的保留期与清理**（C1 台账待办「证据记录没有清理机制」）。
 *
 * ## 这条待办是什么
 *
 * 证据记录是**只增不减**的：每检索一次就多一条，里面还存着**密级内容片段**
 * （`snippet`）⇒ 长期运行会一直涨，留存期越长越不划算。
 *
 * ## 现在的形态
 *
 * - **保留期**：`EVIDENCE_RETENTION_DAYS`（默认 30 天）；
 * - **惰性清理**：写入新证据时顺手删过期记录（**节流**，`EVIDENCE_PURGE_INTERVAL_MINUTES`）；
 * - **显式入口**：`scripts/purge-evidence.ts`（惰性清理只在**有写入**时触发 ——
 *   「平台不再产生证据」时旧记录会一直留着 ⇒ 必须能**主动**清）。
 *
 * ## 判据
 *
 * - 过期记录**真的被删**、未过期的**留着**（两端同构）；
 * - 保留期**边界**正确（刚好到期算过期、未到期不算）；
 * - 惰性清理**不阻塞写入**（清理失败也不影响证据落库）；
 * - CLI 参数纪律：未知参数拒绝 · `--retention-days` 必须是正整数 · `--dry-run` 不删。
 *
 * ## 盲区
 *
 * - **不测真实时间流逝**（用**构造的** `created_at` 代替）；
 * - 节流状态是**进程内**的 ⇒ **不覆盖多副本**各自的节流窗口；
 * - **不覆盖**「清理后旧答案的引用失效」这条**端到端**表现
 *   （只验证记录被删，引用侧行为由 `tests/evidence.test.ts` 覆盖）；
 * - **不覆盖** PostgreSQL 端的**性能**（清理是全表扫描）。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import {
  PgMetadataStore,
  SqliteMetadataStore,
  type EvidenceRecord,
  type MetadataStore,
} from '@eap/platform-core';
import { parseArgs, renderPurgeReport } from '../scripts/purge-evidence.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** 造一条证据记录（`createdAt` 可指定 ⇒ 能造出「过期」的）。 */
function record(id: string, createdAt: string): EvidenceRecord {
  return {
    id,
    tenantId: 't-1',
    userId: 'u-1',
    sessionId: 's-1',
    docId: 'd-1',
    docTitle: '文档',
    docSensitivity: 'internal',
    contentHash: `hash-${id}`,
    snippet: '片段',
    knowledgeVersion: 'v1',
    scope: 't-1/dept-east/internal',
    createdAt,
  };
}

describe('证据记录的保留期与清理（两端同构）', () => {
  let store: SqliteMetadataStore;

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
  });

  afterEach(async () => {
    await store.close();
  });

  it('显式清理：过期的**被删**，未过期的**留着**', async () => {
    const now = Date.now();
    await store.createEvidence(record('old', new Date(now - 40 * DAY_MS).toISOString()));
    await store.createEvidence(record('fresh', new Date(now - 1 * DAY_MS).toISOString()));

    const removed = await store.purgeExpiredEvidence(now);

    expect(removed).toBe(1);
    expect(await store.getEvidence('old')).toBeUndefined();
    expect(await store.getEvidence('fresh')).toBeDefined();
  });

  it('保留期边界：刚好到期**算过期**，未到期**不算**', async () => {
    const now = Date.now();
    await store.createEvidence(record('edge', new Date(now - 30 * DAY_MS - 1000).toISOString()));
    await store.createEvidence(record('inside', new Date(now - 29 * DAY_MS).toISOString()));

    const removed = await store.purgeExpiredEvidence(now);

    expect(removed).toBe(1);
    expect(await store.getEvidence('edge')).toBeUndefined();
    expect(await store.getEvidence('inside')).toBeDefined();
  });

  it('保留期**覆盖**（一次性清积压用）：只删比覆盖期限更旧的', async () => {
    const now = Date.now();
    await store.createEvidence(record('d60', new Date(now - 60 * DAY_MS).toISOString()));
    await store.createEvidence(record('d10', new Date(now - 10 * DAY_MS).toISOString()));

    // —— 覆盖成 5 天 ⇒ 10 天前那条也过期。
    const removed = await store.purgeExpiredEvidence(now, 5);

    expect(removed).toBe(2);
    expect(await store.getEvidence('d60')).toBeUndefined();
    expect(await store.getEvidence('d10')).toBeUndefined();
  });

  it('保留期**关闭**（<= 0）→ **不删任何**（显式覆盖）', async () => {
    const now = Date.now();
    await store.createEvidence(record('old', new Date(now - 400 * DAY_MS).toISOString()));

    const removed = await store.purgeExpiredEvidence(now, 0);

    expect(removed).toBe(0);
    expect(await store.getEvidence('old')).toBeDefined();
  });

  it('没有过期记录时 → 删 0 条（**不报错**）', async () => {
    const removed = await store.purgeExpiredEvidence(Date.now());
    expect(removed).toBe(0);
  });
});

describe('惰性清理：写入时顺手清', () => {
  let store: SqliteMetadataStore;

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
  });

  afterEach(async () => {
    await store.close();
  });

  it('写入新证据后，过期记录**已被清掉**（跨过节流窗口）', async () => {
    // ⚠ 自动清理是**节流**的（默认 60 分钟一次）⇒ 同一时刻连续两次写入，
    //   第二次**不会**清理 —— 所以这里用**假时钟**把时间推过节流窗口。
    //   这也是「节流」这个语义本身的判据。
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      await store.createEvidence(record('old', new Date(Date.now() - 400 * DAY_MS).toISOString()));
      expect(await store.getEvidence('old')).toBeDefined();

      // —— 跨过节流窗口（默认 60 分钟）。
      vi.setSystemTime(new Date(Date.now() + 61 * 60 * 1000));
      await store.createEvidence(record('fresh', new Date(Date.now()).toISOString()));

      expect(await store.getEvidence('old')).toBeUndefined();
      expect(await store.getEvidence('fresh')).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('**节流窗口内**不会重复清理（一次清理，够用即可）', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      await store.createEvidence(record('old', new Date(Date.now() - 400 * DAY_MS).toISOString()));
      // —— 窗口内再写一次 ⇒ **不**清理。
      vi.setSystemTime(new Date(Date.now() + 10 * 60 * 1000));
      await store.createEvidence(record('fresh', new Date(Date.now()).toISOString()));

      expect(await store.getEvidence('old')).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('**清理失败不阻塞写入** —— 证据链的可用性优先于「顺手清理」', async () => {
    // ⚠ 必须**保证清理真的被触发** —— 否则这条判据是**假绿**：
    //   自动清理是**节流**的，窗口内压根不会调用 ⇒ 注入「清理抛错」也没有效果。
    //   （反向验证第 4 组就是靠这一点暴露的。）
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      await store.createEvidence(record('old', new Date(Date.now() - 400 * DAY_MS).toISOString()));

      // —— 把清理打成会抛错的实现。
      const broken = store as unknown as { purgeExpiredEvidence: (n: number) => Promise<number> };
      const original = broken.purgeExpiredEvidence.bind(store);
      broken.purgeExpiredEvidence = async () => {
        throw new Error('清理失败（模拟）');
      };
      try {
        // —— 跨过节流窗口，确保清理**会被调用**。
        vi.setSystemTime(new Date(Date.now() + 61 * 60 * 1000));
        // —— 写入**不应**因此失败。
        await expect(store.createEvidence(record('fresh', new Date(Date.now()).toISOString()))).resolves.toBeDefined();
        expect(await store.getEvidence('fresh')).toBeDefined();
      } finally {
        broken.purgeExpiredEvidence = original;
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('清理命令的参数纪律', () => {
  it('未知参数 → 拒绝', () => {
    expect(() => parseArgs(['--wat'])).toThrow(/未知参数/);
  });

  it('`--retention-days` 必须是**正整数**', () => {
    expect(() => parseArgs(['--retention-days', '0'])).toThrow(/正整数/);
    expect(() => parseArgs(['--retention-days', '-1'])).toThrow(/正整数/);
    expect(() => parseArgs(['--retention-days', '1.5'])).toThrow(/正整数/);
    expect(parseArgs(['--retention-days', '7']).retentionDays).toBe(7);
  });

  it('`--dry-run` 只标记预演，不改别的', () => {
    const args = parseArgs(['--dry-run']);
    expect(args.dryRun).toBe(true);
    expect(args.retentionDays).toBeUndefined();
  });

  it('报告文案区分预演与实际', () => {
    expect(renderPurgeReport(3, true)).toContain('预演');
    expect(renderPurgeReport(3, false)).not.toContain('预演');
    expect(renderPurgeReport(3, false)).toContain('3');
  });
});

describe('PostgreSQL 端同构', () => {
  const DB = 'eap_evidence_retention_test';
  const available = Boolean(process.env.WORKFLOW_TEST_POSTGRES_URL);
  const suite = available ? describe : describe.skip;

  function withDatabase(url: string, db: string): string {
    return url.replace(/\/[^/]*$/, `/${db}`);
  }

  suite('PG 端清理', () => {
    let store: MetadataStore;

    beforeAll(async () => {
      const url = process.env.WORKFLOW_TEST_POSTGRES_URL!;
      const admin = new Client({ connectionString: withDatabase(url, 'postgres') });
      await admin.connect();
      try {
        await admin.query('DROP DATABASE IF EXISTS ' + DB);
        await admin.query('CREATE DATABASE ' + DB);
      } finally {
        await admin.end();
      }
      store = new PgMetadataStore(withDatabase(url, DB));
      await store.init();
    });

    afterAll(async () => {
      await store?.close();
      const url = process.env.WORKFLOW_TEST_POSTGRES_URL!;
      const admin = new Client({ connectionString: withDatabase(url, 'postgres') });
      await admin.connect();
      try {
        await admin.query(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1',
          [DB],
        );
        await admin.query('DROP DATABASE IF EXISTS ' + DB);
      } finally {
        await admin.end();
      }
    });

    it('过期记录被删、未过期留着（与 SQLite 端**同一套语义**）', async () => {
      const now = Date.now();
      await store.createEvidence(record('old', new Date(now - 40 * DAY_MS).toISOString()));
      await store.createEvidence(record('fresh', new Date(now - 1 * DAY_MS).toISOString()));

      const removed = await store.purgeExpiredEvidence(now);

      expect(removed).toBe(1);
      expect(await store.getEvidence('old')).toBeUndefined();
      expect(await store.getEvidence('fresh')).toBeDefined();
    });
  });
});
