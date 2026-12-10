/**
 * **知识检索证据链的契约测试**（Batch 2 / C1）。
 *
 * 要证明的五件事：
 *
 * 1. **判定逻辑**（纯函数）：伪造 ID、跨用户复用、跨轮复用、旧知识版本、
 *    空结果、`isError` **都不能成为有效引用**；反过来，正常引用必须放行。
 * 2. **判语义还是判 ID**：正确改写原文**不应**因字面不同被误判 ——
 *    判定只看 ID，不看答案里有没有原文片段。
 * 3. **签发**：命中一条 → 记录一条；命中为空 → 留一条 `emptyResult` 记录；
 *    片段超长要截断；范围串要能拆回来。
 * 4. **存储契约**：SQLite 与 PostgreSQL **两端同构**（同一份契约跑两遍），
 *    重复签发同一 ID 幂等、标志位往返不丢。
 * 5. **输出层核验**：有效引用才附真实片段；无效引用**一个字都不附**。
 *
 * 判据自检：**正反成对** —— 每条判据既断言「该放行时放行」，
 * 也断言「该拒绝时拒绝」。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import {
  buildEvidenceRecords,
  canViewKnowledgeDoc,
  config,
  EVIDENCE_PREFIX,
  EMPTY_RESULT_DOC_ID,
  extractEvidenceCitations,
  PgMetadataStore,
  parseEvidenceScope,
  renderEvidenceBlock,
  resolveEvidenceCitations,
  SqliteMetadataStore,
  validateEvidenceCitation,
  type CitationContext,
  type EvidenceRecord,
  type MetadataStore,
} from '../packages/platform-core/src/index.js';
import { verifyAnswerCitations } from '../packages/agent-core/src/evidence.js';

// ── 测试夹具 ──────────────────────────────────────────────

function makeRecord(overrides: Partial<EvidenceRecord> = {}): EvidenceRecord {
  return {
    id: 'ev00000001',
    tenantId: 't1',
    userId: 'u1',
    sessionId: 's1',
    runId: 'r1',
    docId: 'doc-1',
    docTitle: '员工手册',
    docSensitivity: 'internal',
    contentHash: 'hash-1',
    snippet: '年假申请需提前 3 个工作日提交。',
    knowledgeVersion: 'v1',
    scope: 't1|d1|internal',
    createdAt: '2026-12-08T00:00:00.000Z',
    ...overrides,
  };
}

function makeContext(overrides: Partial<CitationContext> = {}): CitationContext {
  return {
    tenantId: 't1',
    userId: 'u1',
    sessionId: 's1',
    runId: 'r1',
    docExists: true,
    docVersion: 'v1',
    docVisible: true,
    ...overrides,
  };
}

// ── 1. 判定逻辑（纯函数）───────────────────────────────────

describe('证据引用判定', () => {
  it('正常引用放行', () => {
    const decision = validateEvidenceCitation(makeRecord(), makeContext());
    expect(decision.valid).toBe(true);
    expect(decision.reason).toBeUndefined();
  });

  it('伪造的 ID 被拒（not_found）', () => {
    const decision = validateEvidenceCitation(undefined, makeContext());
    expect(decision.valid).toBe(false);
    expect(decision.reason).toBe('not_found');
  });

  it('跨租户引用被拒', () => {
    const decision = validateEvidenceCitation(makeRecord(), makeContext({ tenantId: 't2' }));
    expect(decision).toEqual({ valid: false, reason: 'tenant_mismatch' });
  });

  it('跨用户复用被拒', () => {
    const decision = validateEvidenceCitation(makeRecord(), makeContext({ userId: 'u2' }));
    expect(decision).toEqual({ valid: false, reason: 'user_mismatch' });
  });

  it('跨会话（跨轮）复用被拒', () => {
    const decision = validateEvidenceCitation(makeRecord(), makeContext({ sessionId: 's2' }));
    expect(decision).toEqual({ valid: false, reason: 'session_mismatch' });
  });

  it('跨运行复用被拒', () => {
    const decision = validateEvidenceCitation(makeRecord(), makeContext({ runId: 'r2' }));
    expect(decision).toEqual({ valid: false, reason: 'run_mismatch' });
  });

  it('文档被删除后引用失效', () => {
    const decision = validateEvidenceCitation(
      makeRecord(),
      makeContext({ docExists: false, docVisible: false }),
    );
    expect(decision).toEqual({ valid: false, reason: 'doc_deleted' });
  });

  it('文档当前不可见（降密 / 换部门）时引用失效', () => {
    const decision = validateEvidenceCitation(makeRecord(), makeContext({ docVisible: false }));
    expect(decision).toEqual({ valid: false, reason: 'doc_not_visible' });
  });

  it('引用的是旧知识版本时失效', () => {
    const decision = validateEvidenceCitation(
      makeRecord(),
      makeContext({ docVersion: 'v2' }),
    );
    expect(decision).toEqual({ valid: false, reason: 'stale_knowledge_version' });
  });

  it('空结果来源的引用无效', () => {
    const decision = validateEvidenceCitation(
      makeRecord({ emptyResult: true, docId: EMPTY_RESULT_DOC_ID }),
      makeContext(),
    );
    expect(decision).toEqual({ valid: false, reason: 'empty_result' });
  });

  it('工具报错来源的引用无效', () => {
    const decision = validateEvidenceCitation(makeRecord({ toolError: true }), makeContext());
    expect(decision).toEqual({ valid: false, reason: 'tool_error' });
  });

  it('记录里没有会话时不做会话门控（普通对话不误伤）', () => {
    const decision = validateEvidenceCitation(
      makeRecord({ sessionId: undefined, runId: undefined }),
      makeContext({ sessionId: 's9', runId: 'r9' }),
    );
    expect(decision.valid).toBe(true);
  });

  it('上下文没有会话时不与记录的会话比对', () => {
    const decision = validateEvidenceCitation(
      makeRecord(),
      makeContext({ sessionId: undefined, runId: undefined }),
    );
    expect(decision.valid).toBe(true);
  });

  it('判定顺序：先看人对不对，再看文档在不在', () => {
    // 既跨用户又文档被删 —— 要报「跨用户」，不能笼统报「无效」。
    const decision = validateEvidenceCitation(
      makeRecord(),
      makeContext({ userId: 'u2', docExists: false }),
    );
    expect(decision.reason).toBe('user_mismatch');
  });
});

// ── 2. 判 ID 不判语义 ──────────────────────────────────────

describe('只判 ID 不判语义', () => {
  it('正确改写原文（字面完全不同）不被误判', async () => {
    const record = makeRecord();
    // 答案里没有任何原文片段，只有 ID。
    const answer = '员工应于休假前三个工作日提交申请，依据见 ' + EVIDENCE_PREFIX + record.id + '。';
    const resolved = await resolveEvidenceCitations(answer, () => ({ record, context: makeContext() }));
    expect(resolved).toHaveLength(1);
    expect(resolved[0]!.valid).toBe(true);
  });

  it('答案里有原文但 ID 是伪造的，照样被拒', async () => {
    const answer = '员工应于休假前三个工作日提交申请，依据见 ' + EVIDENCE_PREFIX + 'deadbeefdeadbeef。';
    const resolved = await resolveEvidenceCitations(answer, () => ({
      record: undefined,
      context: makeContext(),
    }));
    expect(resolved[0]!.valid).toBe(false);
    expect(resolved[0]!.reason).toBe('not_found');
  });

  it('无效引用不携带任何内容（不能成为有效引用）', async () => {
    const answer = `依据 ${EVIDENCE_PREFIX}deadbeefdeadbeef`;
    const resolved = await resolveEvidenceCitations(answer, () => ({
      record: undefined,
      context: makeContext(),
    }));
    expect(resolved[0]!.snippet).toBeUndefined();
    expect(resolved[0]!.docId).toBeUndefined();
    expect(resolved[0]!.docTitle).toBeUndefined();
  });
});

describe('引用抽取', () => {
  it('按出现顺序去重', () => {
    const text = `${EVIDENCE_PREFIX}aaa11111 ${EVIDENCE_PREFIX}bbb22222 ${EVIDENCE_PREFIX}aaa11111`;
    expect(extractEvidenceCitations(text)).toEqual(['aaa11111', 'bbb22222']);
  });

  it('不把没有前缀的裸 ID 当成引用', () => {
    expect(extractEvidenceCitations('来源 aaa11111')).toEqual([]);
  });

  it('太短的片段不当作引用（避免把普通词误抓）', () => {
    expect(extractEvidenceCitations(`${EVIDENCE_PREFIX}ab`)).toEqual([]);
  });
});

// ── 3. 签发 ────────────────────────────────────────────────

describe('证据签发', () => {
  const docs = new Map([
    [
      'doc-1',
      {
        contentHash: 'hash-1',
        knowledgeVersion: 'v1',
        deptId: 'd1',
        sensitivity: 'internal',
        title: '员工手册',
      },
    ],
  ]);

  it('一条命中签一条记录', () => {
    const records = buildEvidenceRecords({
      tenantId: 't1',
      userId: 'u1',
      sessionId: 's1',
      runId: 'r1',
      toolCallId: 'call-1',
      hits: [{ docId: 'doc-1', title: '员工手册', snippet: '原文片段' }],
      docs,
      newId: () => 'ev00000001',
      now: () => '2026-12-08T00:00:00.000Z',
    });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      id: 'ev00000001',
      tenantId: 't1',
      userId: 'u1',
      sessionId: 's1',
      runId: 'r1',
      toolCallId: 'call-1',
      docId: 'doc-1',
      contentHash: 'hash-1',
      knowledgeVersion: 'v1',
      snippet: '原文片段',
    });
  });

  it('命中为空时签一条 emptyResult 记录', () => {
    const records = buildEvidenceRecords({
      tenantId: 't1',
      userId: 'u1',
      hits: [],
      docs: new Map(),
      newId: () => 'ev00000002',
    });
    expect(records).toHaveLength(1);
    expect(records[0]!.emptyResult).toBe(true);
    expect(records[0]!.docId).toBe(EMPTY_RESULT_DOC_ID);
  });

  it('工具报错时记录带 toolError 标记', () => {
    const records = buildEvidenceRecords({
      tenantId: 't1',
      userId: 'u1',
      hits: [{ docId: 'doc-1' }],
      docs,
      toolError: true,
      newId: () => 'ev00000003',
    });
    expect(records[0]!.toolError).toBe(true);
  });

  it('片段超长要截断', () => {
    const records = buildEvidenceRecords({
      tenantId: 't1',
      userId: 'u1',
      hits: [{ docId: 'doc-1', snippet: 'x'.repeat(500) }],
      docs,
      maxSnippetChars: 50,
      newId: () => 'ev00000004',
    });
    expect(records[0]!.snippet!.length).toBeLessThanOrEqual(51);
    expect(records[0]!.snippet!.endsWith('…')).toBe(true);
  });

  it('范围串能拆回结构（租户 / 部门 / 密级）', () => {
    const records = buildEvidenceRecords({
      tenantId: 't1',
      userId: 'u1',
      hits: [{ docId: 'doc-1' }],
      docs,
      newId: () => 'ev00000005',
    });
    expect(parseEvidenceScope(records[0]!.scope)).toEqual({
      tenantId: 't1',
      deptId: 'd1',
      sensitivity: 'internal',
    });
  });

  it('证据块里带 ID 与来源，模型才知道该引用什么', () => {
    const records = buildEvidenceRecords({
      tenantId: 't1',
      userId: 'u1',
      hits: [{ docId: 'doc-1', title: '员工手册', snippet: '原文片段' }],
      docs,
      newId: () => 'ev00000006',
    });
    const block = renderEvidenceBlock(records);
    expect(block).toContain(`${EVIDENCE_PREFIX}ev00000006`);
    expect(block).toContain('员工手册');
    expect(block).toContain('doc-1');
  });
});

// ── 4. 可见性口径 ──────────────────────────────────────────

describe('知识可见性口径（检索侧与引用侧同源）', () => {
  const viewer = { tenantId: 't1', deptIds: ['d1'], sensitivity: 'internal' as const };

  it('同租户同部门同密级可见', () => {
    expect(
      canViewKnowledgeDoc(viewer, { tenantId: 't1', deptId: 'd1', sensitivity: 'internal' }),
    ).toBe(true);
  });

  it('跨租户不可见', () => {
    expect(
      canViewKnowledgeDoc(viewer, { tenantId: 't2', deptId: 'd1', sensitivity: 'internal' }),
    ).toBe(false);
  });

  it('密级高于调用方不可见', () => {
    expect(
      canViewKnowledgeDoc(viewer, { tenantId: 't1', deptId: 'd1', sensitivity: 'confidential' }),
    ).toBe(false);
  });

  it('别的部门不可见', () => {
    expect(
      canViewKnowledgeDoc(viewer, { tenantId: 't1', deptId: 'd2', sensitivity: 'internal' }),
    ).toBe(false);
  });

  it('受限身份只能读取全员非涉密文档，部门与角色声明不改变边界', () => {
    const restricted = { ...viewer, restricted: true };
    expect(canViewKnowledgeDoc(restricted, { tenantId: 't1', deptId: 'd1', sensitivity: 'internal' })).toBe(false);
    expect(canViewKnowledgeDoc(restricted, { tenantId: 't1', deptId: 'all', sensitivity: 'internal' })).toBe(true);
    expect(canViewKnowledgeDoc(restricted, { tenantId: 't1', deptId: 'all', sensitivity: 'confidential' })).toBe(false);
  });

  it('全员文档可见', () => {
    expect(
      canViewKnowledgeDoc(viewer, { tenantId: 't1', deptId: 'all', sensitivity: 'public' }),
    ).toBe(true);
  });

  it('签发时的部门范围（deptScope）算进可见范围', () => {
    expect(
      canViewKnowledgeDoc(
        { ...viewer, extraDeptIds: ['d2'] },
        { tenantId: 't1', deptId: 'd2', sensitivity: 'internal' },
      ),
    ).toBe(true);
  });
});

// ── 5. 存储契约（SQLite / PostgreSQL 两端同构）─────────────

interface Backend {
  name: string;
  available: boolean;
  prepare?: () => Promise<void>;
  create: () => Promise<MetadataStore>;
  cleanup?: () => Promise<void>;
}

function withDatabase(url: string, db: string): string {
  return url.replace(/\/[^/]*$/, `/${db}`);
}

/**
 * 证据链用**独立数据库**。
 *
 * 理由同 `tests/auth-epoch.test.ts`：vitest **并行跑测试文件**，
 * 共用 `WORKFLOW_TEST_POSTGRES_URL` 那个库会互相 DROP 表。
 */
const EVIDENCE_DB = 'eap_evidence_test';

const tempDirs: string[] = [];

const backends: Backend[] = [
  {
    name: 'SQLite',
    available: true,
    create: async () => {
      const dir = mkdtempSync(join(tmpdir(), 'eap-evidence-'));
      tempDirs.push(dir);
      const store = new SqliteMetadataStore(join(dir, 'platform.db'));
      await store.init();
      return store;
    },
    cleanup: async () => {
      for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    },
  },
  {
    name: 'PostgreSQL',
    available: Boolean(process.env.WORKFLOW_TEST_POSTGRES_URL),
    prepare: async () => {
      const url = process.env.WORKFLOW_TEST_POSTGRES_URL!;
      const admin = new Client({ connectionString: withDatabase(url, 'postgres') });
      await admin.connect();
      try {
        await admin.query('DROP DATABASE IF EXISTS ' + EVIDENCE_DB);
        await admin.query('CREATE DATABASE ' + EVIDENCE_DB);
      } finally {
        await admin.end();
      }
    },
    create: async () => {
      const url = withDatabase(process.env.WORKFLOW_TEST_POSTGRES_URL!, EVIDENCE_DB);
      const store = new PgMetadataStore(url);
      await store.init();
      const cleaner = new Client({ connectionString: url });
      await cleaner.connect();
      try {
        await cleaner.query('TRUNCATE evidence_records');
      } finally {
        await cleaner.end();
      }
      return store;
    },
    cleanup: async () => {
      const url = process.env.WORKFLOW_TEST_POSTGRES_URL!;
      const admin = new Client({ connectionString: withDatabase(url, 'postgres') });
      await admin.connect();
      try {
        await admin.query(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1',
          [EVIDENCE_DB],
        );
        await admin.query('DROP DATABASE IF EXISTS ' + EVIDENCE_DB);
      } finally {
        await admin.end();
      }
    },
  },
];

describe('证据存储契约（两端同构）', () => {
  for (const backend of backends) {
    // ⚠ 不能把 `it` 包进箭头函数再调用 —— vitest 里那样注册不到用例
    // （实测报 "No test found in suite"）。直接三元取函数本体。
    const suite = backend.available ? describe : describe.skip;
    suite(`${backend.name} 证据存储契约`, () => {
      let store: MetadataStore;

      beforeAll(async () => {
        await backend.prepare?.();
      });

      beforeEach(async () => {
        store = await backend.create();
      });

      afterEach(async () => {
        await store.close();
      });

      afterAll(async () => {
        await backend.cleanup?.();
      });

      it('写入后能按 ID 取回', async () => {
        const record = makeRecord();
        await store.createEvidence(record);
        const got = await store.getEvidence(record.id);
        expect(got).toEqual(record);
      });

      it('取不存在的 ID 返回 undefined', async () => {
        expect(await store.getEvidence('不存在')).toBeUndefined();
      });

      it('重复签发同一 ID 幂等（不覆盖、不报错）', async () => {
        const record = makeRecord();
        await store.createEvidence(record);
        const again = await store.createEvidence({ ...record, docTitle: '被篡改的标题' });
        expect(again.docTitle).toBe('员工手册');
      });

      it('标志位（空结果 / 工具报错）往返不丢', async () => {
        const record = makeRecord({ emptyResult: true, toolError: true });
        await store.createEvidence(record);
        const got = await store.getEvidence(record.id);
        expect(got!.emptyResult).toBe(true);
        expect(got!.toolError).toBe(true);
      });

      it('没有标志位时读出来是 undefined（不是 false）', async () => {
        const record = makeRecord();
        await store.createEvidence(record);
        const got = await store.getEvidence(record.id);
        expect(got!.emptyResult).toBeUndefined();
        expect(got!.toolError).toBeUndefined();
      });

      it('可按归属筛选列出', async () => {
        await store.createEvidence(makeRecord({ id: 'ev00000011', sessionId: 's1' }));
        await store.createEvidence(makeRecord({ id: 'ev00000012', sessionId: 's2' }));
        const listed = await store.listEvidence({ tenantId: 't1', sessionId: 's1' });
        expect(listed.map((r) => r.id)).toEqual(['ev00000011']);
      });

      it('可按文档筛选列出', async () => {
        await store.createEvidence(makeRecord({ id: 'ev00000021', docId: 'doc-1' }));
        await store.createEvidence(makeRecord({ id: 'ev00000022', docId: 'doc-2' }));
        const listed = await store.listEvidence({ docId: 'doc-2' });
        expect(listed.map((r) => r.id)).toEqual(['ev00000022']);
      });
    });
  }
});

// ── 6. 输出层核验（集成）────────────────────────────────────

describe('输出层引用核验', () => {
  let store: MetadataStore;

  const identity = {
    tenantId: 't1',
    userId: 'u1',
    role: 'employee',
    deptId: 'd1',
    scopes: [],
    sensitivity: 'internal' as const,
    claims: {},
  };

  beforeEach(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eap-evidence-out-'));
    tempDirs.push(dir);
    store = new SqliteMetadataStore(join(dir, 'platform.db'));
    await store.init();
    await store.upsertKnowledgeDoc({
      id: 'doc-1',
      tenantId: 't1',
      deptId: 'd1',
      title: '员工手册',
      content: '年假申请需提前 3 个工作日提交。',
      sensitivity: 'internal',
      ownerId: 'u1',
      updatedAt: 'v1',
    });
  });

  afterEach(async () => {
    await store.close();
  });

  it('有效引用附上真实片段', async () => {
    const record = makeRecord();
    await store.createEvidence(record);
    const answer = `年假要提前三个工作日申请（${EVIDENCE_PREFIX}${record.id}）。`;
    const verification = await verifyAnswerCitations({ answer, store, identity, sessionId: 's1' });
    expect(verification.citations).toHaveLength(1);
    expect(verification.citations[0]!.valid).toBe(true);
    expect(verification.block).toContain('引用有效');
    expect(verification.block).toContain('年假申请需提前 3 个工作日提交');
  });

  it('伪造 ID 的引用不附任何内容', async () => {
    const answer = `年假要提前三个工作日申请（${EVIDENCE_PREFIX}deadbeefdeadbeef）。`;
    const verification = await verifyAnswerCitations({ answer, store, identity, sessionId: 's1' });
    expect(verification.citations[0]!.valid).toBe(false);
    expect(verification.citations[0]!.snippet).toBeUndefined();
    expect(verification.block).toContain('引用无效');
    expect(verification.block).not.toContain('年假申请需提前');
  });

  it('文档更新后旧引用失效', async () => {
    const record = makeRecord();
    await store.createEvidence(record);
    await store.upsertKnowledgeDoc({
      id: 'doc-1',
      tenantId: 't1',
      deptId: 'd1',
      title: '员工手册',
      content: '年假申请需提前 5 个工作日提交。',
      sensitivity: 'internal',
      ownerId: 'u1',
      updatedAt: 'v2',
    });
    const answer = `年假要提前三个工作日申请（${EVIDENCE_PREFIX}${record.id}）。`;
    const verification = await verifyAnswerCitations({ answer, store, identity, sessionId: 's1' });
    expect(verification.citations[0]!.valid).toBe(false);
    expect(verification.citations[0]!.reason).toBe('stale_knowledge_version');
  });

  it('文档删除后引用失效', async () => {
    const record = makeRecord();
    await store.createEvidence(record);
    await store.deleteKnowledgeDoc('doc-1', 't1');
    const answer = `依据（${EVIDENCE_PREFIX}${record.id}）`;
    const verification = await verifyAnswerCitations({ answer, store, identity, sessionId: 's1' });
    expect(verification.citations[0]!.reason).toBe('doc_deleted');
  });

  it('跨用户引用被拒', async () => {
    const record = makeRecord();
    await store.createEvidence(record);
    const answer = `依据（${EVIDENCE_PREFIX}${record.id}）`;
    const verification = await verifyAnswerCitations({
      answer,
      store,
      identity: { ...identity, userId: 'u2' },
      sessionId: 's1',
    });
    expect(verification.citations[0]!.reason).toBe('user_mismatch');
  });

  it('跨会话引用被拒', async () => {
    const record = makeRecord();
    await store.createEvidence(record);
    const answer = `依据（${EVIDENCE_PREFIX}${record.id}）`;
    const verification = await verifyAnswerCitations({ answer, store, identity, sessionId: 's2' });
    expect(verification.citations[0]!.reason).toBe('session_mismatch');
  });

  it('答案里没有引用时不产生任何附加内容', async () => {
    const verification = await verifyAnswerCitations({
      answer: '年假要提前三个工作日申请。',
      store,
      identity,
      sessionId: 's1',
    });
    expect(verification.citations).toHaveLength(0);
    expect(verification.block).toBeUndefined();
  });
});

// ── 7. 默认开关 ────────────────────────────────────────────

describe('证据链默认开关', () => {
  it('默认**开**（2026-12-10 用户拍板 —— 评测集已跑出误报 0 / 漏报 0）', () => {
    // 用配置项的默认语义断言：显式没设环境变量时必须是 true。
    // （有环境变量时以环境变量为准 —— CI 与本地都允许覆盖。）
    if (process.env.EVIDENCE_ENABLED === undefined) {
      expect(config.evidence.enabled).toBe(true);
    }
  });

});
