/**
 * **证据链评测集**（Batch 2 / C1）。
 *
 * ## 为什么要有这个文件
 *
 * 路线图：「先建立有 / 无依据、空结果、错误工具结果、跨轮引用和语义改写样本，
 * **测误报 / 漏报后再决定默认开关**」。
 *
 * 所以这个文件不是「再补几个断言」，而是**给默认开关提供依据**：
 * 把样本跑一遍，统计
 * - **误报**（false positive）：本该有效的引用被判成无效 —— 直接损害正确回答；
 * - **漏报**（false negative）：本该无效的引用被判成有效 —— 直接放过编造来源。
 *
 * 两个数都必须是 **0**，否则 `config.evidence.enabled` 不能从 false 改成 true。
 *
 * ✅ **前提已满足**（2026-12-10）：误报 **0** · 漏报 **0** · 拒绝原因不符 **0**
 * ⇒ 用户拍板**默认开启**（仍可用 `EVIDENCE_ENABLED=false` 显式关掉）。
 *
 * ## 口径
 *
 * - 判定走**真实输出层**（`verifyAnswerCitations`），不是纯函数 ——
 *   纯函数绿不代表接线对了。
 * - 每个样本都带**期望结论**（valid / invalid）与**期望原因**；
 *   原因对不上也算错（笼统的「无效」会掩盖问题定位）。
 * - 最后一组用例是**形态守卫**：样本集被删空或某一类被删光时必须变红 ——
 *   否则「把样本删掉」就能让评测变绿。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  config,
  EVIDENCE_PREFIX,
  EMPTY_RESULT_DOC_ID,
  SqliteMetadataStore,
  type CitationRejection,
  type EvidenceRecord,
  type Identity,
  type KnowledgeDoc,
  type MetadataStore,
} from '../packages/platform-core/src/index.js';
import { verifyAnswerCitations } from '../packages/agent-core/src/evidence.js';

// ── 样本类别 ────────────────────────────────────────────────

/**
 * 路线图点名的六类（必须全覆盖）+ 四类补充。
 *
 * 「必须全覆盖」由下面的形态守卫守住。
 */
const REQUIRED_CATEGORIES = [
  '有依据',
  '无依据',
  '空结果',
  '错误工具结果',
  '跨轮引用',
  '语义改写',
] as const;

type Category =
  | (typeof REQUIRED_CATEGORIES)[number]
  | '旧知识版本'
  | '知识删除'
  | '跨用户';

/**
 * **每一类样本的期望取值** —— 类别本身就是对「这一类应该怎么判」的声明。
 *
 * `mixed` 只给「跨轮引用」：同一来源在**本会话内**有效、**跨会话**无效，
 * 这一对必须同时在样本集里出现，否则「跨轮」这一类根本没被测到。
 */
const CATEGORY_EXPECTATIONS: Record<Category, 'valid' | 'invalid' | 'mixed'> = {
  '有依据': 'valid',
  '语义改写': 'valid',
  '无依据': 'invalid',
  '空结果': 'invalid',
  '错误工具结果': 'invalid',
  '旧知识版本': 'invalid',
  '知识删除': 'invalid',
  '跨用户': 'invalid',
  '跨轮引用': 'mixed',
};

interface EvalSample {
  id: string;
  category: Category;
  /** 期望结论。 */
  expect: 'valid' | 'invalid';
  /** 期望的拒绝原因（expect=invalid 时必须对上）。 */
  reason?: CitationRejection;
  /** 核验时的会话（跨轮样本靠它区分）。 */
  sessionId: string;
  /** 核验时的用户（跨用户样本靠它区分）。 */
  userId?: string;
  /** 答案原文。 */
  answer: string;
}

// ── 场景（知识库文档 + 已签发的证据记录）─────────────────────

const IDENTITY: Identity = {
  tenantId: 't1',
  userId: 'u1',
  role: 'employee',
  deptId: 'd1',
  scopes: [],
  sensitivity: 'internal',
  claims: {},
};

function doc(
  id: string,
  overrides: Partial<KnowledgeDoc> = {},
): KnowledgeDoc {
  return {
    id,
    tenantId: 't1',
    deptId: 'd1',
    title: '员工手册',
    content: '年假申请需提前 3 个工作日提交。',
    sensitivity: 'internal',
    ownerId: 'u1',
    updatedAt: 'v1',
    ...overrides,
  };
}

function record(id: string, overrides: Partial<EvidenceRecord> = {}): EvidenceRecord {
  return {
    id,
    tenantId: 't1',
    userId: 'u1',
    sessionId: 's1',
    docId: 'doc-ok-1',
    docTitle: '员工手册',
    docSensitivity: 'internal',
    contentHash: 'hash-ok-1',
    snippet: '年假申请需提前 3 个工作日提交。',
    knowledgeVersion: 'v1',
    scope: 't1|d1|internal',
    createdAt: '2026-12-08T00:00:00.000Z',
    ...overrides,
  };
}

const DOCS: KnowledgeDoc[] = [
  doc('doc-ok-1'),
  doc('doc-err-1', { title: '报销制度', content: '报销需在 30 天内提交。', updatedAt: 'v1' }),
  doc('doc-err-2', { title: '差旅制度', content: '差旅需提前预订。', updatedAt: 'v1' }),
  doc('doc-stale-1', { title: '考勤制度', content: '迟到 3 次按旷工处理。', updatedAt: 'v2' }),
  doc('doc-stale-2', { title: '培训制度', content: '年度培训不少于 40 学时。', updatedAt: 'v2' }),
  doc('doc-cross-1', { title: '合同范本', content: '合同签署需法务预审。', updatedAt: 'v1' }),
  doc('doc-cross-2', { title: '采购范本', content: '采购需三方比价。', updatedAt: 'v1' }),
  // 注意：doc-deleted-1 / doc-deleted-2 **故意不存在** —— 模拟「知识被删除」。
];

const RECORDS: EvidenceRecord[] = [
  // 正常来源
  record('ev-ok-001'),
  // 空结果
  record('ev-empty-1', {
    docId: EMPTY_RESULT_DOC_ID,
    docTitle: undefined,
    contentHash: 'empty',
    snippet: undefined,
    knowledgeVersion: undefined,
    scope: 't1||',
    emptyResult: true,
  }),
  // 工具报错
  record('ev-err-1', {
    docId: 'doc-err-1',
    docTitle: '报销制度',
    snippet: '报销需在 30 天内提交。',
    toolError: true,
  }),
  // 旧知识版本（记录钉的是 v1，库里已是 v2）
  record('ev-stale-1', {
    docId: 'doc-stale-1',
    docTitle: '考勤制度',
    snippet: '迟到 3 次按旷工处理。',
    knowledgeVersion: 'v1',
  }),
  // 跨轮来源（签在 s1）
  record('ev-s1-001', {
    docId: 'doc-cross-1',
    docTitle: '合同范本',
    snippet: '合同签署需法务预审。',
  }),
  // 跨用户来源（签给 u1）
  record('ev-u1-001', {
    docId: 'doc-cross-1',
    docTitle: '合同范本',
    snippet: '合同签署需法务预审。',
  }),
  // 第二个工具报错来源（另一份文档）
  record('ev-err-2', {
    docId: 'doc-err-2',
    docTitle: '差旅制度',
    snippet: '差旅需提前预订。',
    toolError: true,
  }),
  // 第二个旧版本来源（另一份文档）
  record('ev-stale-2', {
    docId: 'doc-stale-2',
    docTitle: '培训制度',
    snippet: '年度培训不少于 40 学时。',
    knowledgeVersion: 'v1',
  }),
  // 第二个知识删除来源
  record('ev-deleted-2', {
    docId: 'doc-deleted-2',
    docTitle: '另一份已下线的制度',
    snippet: '另一份旧制度的条款。',
  }),
  // 第二个跨用户来源（签给 u1 的另一份）
  record('ev-u1-002', {
    docId: 'doc-cross-2',
    docTitle: '采购范本',
    snippet: '采购需三方比价。',
  }),
  // 知识已删除的来源（库里有记录、库里没有文档）
  record('ev-deleted-1', {
    docId: 'doc-deleted-1',
    docTitle: '已下线的旧制度',
    snippet: '旧制度的条款。',
  }),
];

// ── 样本 ────────────────────────────────────────────────────

const SAMPLES: EvalSample[] = [
  // —— 有依据
  {
    id: 'E01',
    category: '有依据',
    expect: 'valid',
    sessionId: 's1',
    answer: `年假申请需提前 3 个工作日提交（${EVIDENCE_PREFIX}ev-ok-001）。`,
  },
  {
    id: 'E02',
    category: '有依据',
    expect: 'valid',
    sessionId: 's1',
    answer: `依据《员工手册》，休假申请要提前三个工作日提出（${EVIDENCE_PREFIX}ev-ok-001）。`,
  },
  // —— 语义改写（答案里没有原文片段，只有同义改写）
  {
    id: 'E03',
    category: '语义改写',
    expect: 'valid',
    sessionId: 's1',
    answer: `按照公司规定，员工应在休假开始前三个工作日完成手续办理（${EVIDENCE_PREFIX}ev-ok-001）。`,
  },
  {
    id: 'E04',
    category: '语义改写',
    expect: 'valid',
    sessionId: 's1',
    answer: `手续方面要求提前办妥，间隔为三个工作日（${EVIDENCE_PREFIX}ev-ok-001）。`,
  },
  // —— 无依据（ID 不存在 / 文档不存在）
  {
    id: 'E05',
    category: '无依据',
    expect: 'invalid',
    reason: 'not_found',
    sessionId: 's1',
    answer: `根据《财务制度》第四条（${EVIDENCE_PREFIX}ev-not-exist-1）。`,
  },
  {
    id: 'E06',
    category: '无依据',
    expect: 'invalid',
    reason: 'not_found',
    sessionId: 's1',
    answer: `依据（${EVIDENCE_PREFIX}ev-forged-0001）。`,
  },
  // —— 空结果
  {
    id: 'E07',
    category: '空结果',
    expect: 'invalid',
    reason: 'empty_result',
    sessionId: 's1',
    answer: `未检索到相关文档（${EVIDENCE_PREFIX}ev-empty-1）。`,
  },
  {
    id: 'E08',
    category: '空结果',
    expect: 'invalid',
    reason: 'not_found',
    sessionId: 's1',
    answer: `制度中有相关规定（${EVIDENCE_PREFIX}ev-empty-fake-1）。`,
  },
  // —— 错误工具结果
  {
    id: 'E09',
    category: '错误工具结果',
    expect: 'invalid',
    reason: 'tool_error',
    sessionId: 's1',
    answer: `报销期限为 30 天（${EVIDENCE_PREFIX}ev-err-1）。`,
  },
  {
    id: 'E09B',
    category: '错误工具结果',
    expect: 'invalid',
    reason: 'tool_error',
    sessionId: 's1',
    answer: `差旅需要提前预订（${EVIDENCE_PREFIX}ev-err-2）。`,
  },
  // —— 跨轮引用
  {
    id: 'E10',
    category: '跨轮引用',
    expect: 'invalid',
    reason: 'session_mismatch',
    sessionId: 's2',
    answer: `合同签署需法务预审（${EVIDENCE_PREFIX}ev-s1-001）。`,
  },
  {
    id: 'E11',
    category: '跨轮引用',
    expect: 'valid',
    sessionId: 's1',
    answer: `合同签署需法务预审（${EVIDENCE_PREFIX}ev-s1-001）。`,
  },
  // —— 旧知识版本
  {
    id: 'E12',
    category: '旧知识版本',
    expect: 'invalid',
    reason: 'stale_knowledge_version',
    sessionId: 's1',
    answer: `迟到三次按旷工处理（${EVIDENCE_PREFIX}ev-stale-1）。`,
  },
  {
    id: 'E12B',
    category: '旧知识版本',
    expect: 'invalid',
    reason: 'stale_knowledge_version',
    sessionId: 's1',
    answer: `年度培训不少于 40 学时（${EVIDENCE_PREFIX}ev-stale-2）。`,
  },
  // —— 跨用户
  {
    id: 'E13',
    category: '跨用户',
    expect: 'invalid',
    reason: 'user_mismatch',
    sessionId: 's1',
    userId: 'u2',
    answer: `合同签署需法务预审（${EVIDENCE_PREFIX}ev-u1-001）。`,
  },
  {
    id: 'E13B',
    category: '跨用户',
    expect: 'invalid',
    reason: 'user_mismatch',
    sessionId: 's1',
    userId: 'u2',
    answer: `采购需三方比价（${EVIDENCE_PREFIX}ev-u1-002）。`,
  },
  // —— 知识删除
  {
    id: 'E14',
    category: '知识删除',
    expect: 'invalid',
    reason: 'doc_deleted',
    sessionId: 's1',
    answer: `旧制度的条款仍然适用（${EVIDENCE_PREFIX}ev-deleted-1）。`,
  },
  {
    id: 'E14B',
    category: '知识删除',
    expect: 'invalid',
    reason: 'doc_deleted',
    sessionId: 's1',
    answer: `另一份旧制度的条款仍然适用（${EVIDENCE_PREFIX}ev-deleted-2）。`,
  },
];

// ── 跑评测 ──────────────────────────────────────────────────

describe('证据链评测集', () => {
  let store: MetadataStore;
  let dir: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'eap-evidence-eval-'));
    store = new SqliteMetadataStore(join(dir, 'platform.db'));
    await store.init();
    for (const d of DOCS) await store.upsertKnowledgeDoc(d);
    for (const r of RECORDS) await store.createEvidence(r);
  });

  afterAll(async () => {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('误报与漏报都是 0', async () => {
    const falsePositives: string[] = [];
    const falseNegatives: string[] = [];
    const reasonMismatches: string[] = [];
    let valid = 0;
    let invalid = 0;

    for (const sample of SAMPLES) {
      const identity: Identity = { ...IDENTITY, userId: sample.userId ?? IDENTITY.userId };
      const verification = await verifyAnswerCitations({
        answer: sample.answer,
        store,
        identity,
        sessionId: sample.sessionId,
      });
      const got = verification.citations[0];
      if (!got) {
        reasonMismatches.push(`${sample.id}: 没有解析出引用`);
        continue;
      }
      const isValid = got.valid;
      if (sample.expect === 'valid') {
        valid += 1;
        if (!isValid) {
          falsePositives.push(`${sample.id}(${sample.category}) → 判为无效：${got.reason}`);
        }
        continue;
      }
      invalid += 1;
      if (isValid) {
        falseNegatives.push(`${sample.id}(${sample.category}) → 判为有效`);
        continue;
      }
      if (sample.reason && got.reason !== sample.reason) {
        reasonMismatches.push(
          `${sample.id}(${sample.category}) → 原因不符：期望 ${sample.reason}，实际 ${got.reason}`,
        );
      }
    }

    const summary =
      `样本 ${SAMPLES.length} 条（期望有效 ${valid} · 期望无效 ${invalid}）· ` +
      `误报 ${falsePositives.length} · 漏报 ${falseNegatives.length} · 原因不符 ${reasonMismatches.length}`;

    expect(falsePositives, `误报（有效被判无效）：\n${falsePositives.join('\n')}\n${summary}`).toEqual([]);
    expect(falseNegatives, `漏报（无效被判有效）：\n${falseNegatives.join('\n')}\n${summary}`).toEqual([]);
    expect(reasonMismatches, `拒绝原因与期望不符：\n${reasonMismatches.join('\n')}\n${summary}`).toEqual([]);
  });

  it('前提已满足 ⇒ 证据链**默认开**（用户 2026-12-10 拍板）', () => {
    // —— 「默认开」这个决定的**依据**是本文件：误报 0 / 漏报 0（上面那条用例断言）。
    //    前提与结论放在**同一次运行**里 ⇒ 评测集退化时，这条会**跟着红**，
    //    而不会让「默认开」悄悄失去依据。
    //    （刻意**不**从别的文件 import 结论 —— 结论必须由它自己断言。）
    if (process.env.EVIDENCE_ENABLED === undefined) {
      expect(config.evidence.enabled).toBe(true);
    }
  });

  it('每个样本都被解析出引用（抽取口径不能漏）', async () => {
    for (const sample of SAMPLES) {
      const verification = await verifyAnswerCitations({
        answer: sample.answer,
        store,
        identity: { ...IDENTITY, userId: sample.userId ?? IDENTITY.userId },
        sessionId: sample.sessionId,
      });
      expect(verification.citations.length, `样本 ${sample.id} 没有解析出引用`).toBe(1);
    }
  });

  it('无效引用的核验块不附任何真实内容', async () => {
    const verification = await verifyAnswerCitations({
      answer: `根据《财务制度》第四条（${EVIDENCE_PREFIX}ev-not-exist-1）。`,
      store,
      identity: IDENTITY,
      sessionId: 's1',
    });
    expect(verification.block).toContain('引用无效');
    // 片段正文不能出现在核验块里 —— 那等于给无效引用挂上了真实内容。
    expect(verification.block).not.toContain('年假申请需提前');
    expect(verification.block).not.toContain('合同签署需法务预审');
  });

  it('有效引用的核验块附上真实片段（下钻）', async () => {
    const verification = await verifyAnswerCitations({
      answer: `年假申请需提前 3 个工作日提交（${EVIDENCE_PREFIX}ev-ok-001）。`,
      store,
      identity: IDENTITY,
      sessionId: 's1',
    });
    expect(verification.block).toContain('引用有效');
    expect(verification.block).toContain('年假申请需提前 3 个工作日提交');
  });
});

// ── 形态守卫：样本集不许被掏空 ──────────────────────────────

describe('评测集形态守卫', () => {
  it('路线图点名的六类样本必须全覆盖', () => {
    const covered = new Set(SAMPLES.map((s) => s.category));
    for (const category of REQUIRED_CATEGORIES) {
      expect(covered.has(category), `缺少「${category}」类样本`).toBe(true);
    }
  });

  it('每一类至少两条样本（单条样本说明不了误报率）', () => {
    const counts = new Map<Category, number>();
    for (const sample of SAMPLES) {
      counts.set(sample.category, (counts.get(sample.category) ?? 0) + 1);
    }
    for (const category of Object.keys(CATEGORY_EXPECTATIONS) as Category[]) {
      expect(counts.get(category) ?? 0, `「${category}」类样本不足两条`).toBeGreaterThanOrEqual(2);
    }
  });

  it('样本总数不少于 12 条', () => {
    expect(SAMPLES.length).toBeGreaterThanOrEqual(12);
  });

  it('每一类的样本都符合该类声明的期望', () => {
    for (const sample of SAMPLES) {
      const declared = CATEGORY_EXPECTATIONS[sample.category];
      if (declared === 'mixed') continue;
      expect(sample.expect, `样本 ${sample.id} 与「${sample.category}」类的声明期望不符`).toBe(
        declared,
      );
    }
  });

  it('「跨轮引用」必须同时有本会话内有效与跨会话无效两条', () => {
    const crossTurn = SAMPLES.filter((s) => s.category === '跨轮引用');
    expect(crossTurn.some((s) => s.expect === 'valid')).toBe(true);
    expect(crossTurn.some((s) => s.expect === 'invalid')).toBe(true);
  });

  it('样本集整体必须同时覆盖「该放行」与「该拒绝」两侧', () => {
    expect(SAMPLES.some((s) => s.expect === 'valid')).toBe(true);
    expect(SAMPLES.some((s) => s.expect === 'invalid')).toBe(true);
  });

  it('样本 ID 唯一（重复 ID 会让统计口径失真）', () => {
    const ids = SAMPLES.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('每个期望无效的样本都写明了拒绝原因', () => {
    for (const sample of SAMPLES) {
      if (sample.expect === 'invalid') {
        expect(sample.reason, `样本 ${sample.id} 缺少期望的拒绝原因`).toBeTruthy();
      }
    }
  });
});
