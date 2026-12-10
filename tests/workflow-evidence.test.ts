/**
 * **工作流输出层的引用核验**（Batch 2 / C1 · 门控契约 §3 第 9 条）。
 *
 * ## 这条缺口是什么
 *
 * Agent 运行时（`packages/agent-core/src/runtime.ts` 的 `verifyCitations`）**已经**接了
 * 引用核验 —— 模型答案里的 `evidence:<id>` 会回到服务端**重新校验**
 * （记录还在吗 · 文档还在吗 · 还看得见吗 · 版本还是那一版吗）。
 *
 * **工作流节点那条路径没有** —— 模型写的 `evidence:<id>` 直接进最终输出，
 * 没有任何复核。
 *
 * ## 口径必须与 Agent 运行时**完全一致**
 *
 * - 开关关闭（`config.evidence.enabled`，**默认关**）→ 原样返回；
 * - 核验失败 → **不阻断**（宁可原样返回，也不吞掉用户的答案）；
 * - **无效引用不附加任何内容**（有效引用才附真实片段 = 「下钻」）。
 *
 * ## 为什么不能只看「判定函数」
 *
 * 判定函数（`verifyAnswerCitations`）在 `tests/evidence-eval.test.ts` 里已经测过。
 * 这里测的是**接线**：工作流的 LLM 节点**到底有没有**把输出交给它。
 * 「函数是对的但没接线」是这类缺口最常见的形态 —— 所以这里**驱动真实的节点处理器**。
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { config } from '@eap/platform-core';
import type { EvidenceRecord, Identity, KnowledgeDoc } from '../packages/platform-core/src/index.js';
import { SqliteMetadataStore } from '../packages/platform-core/src/index.js';
import {
  createWorkflowNodeHandlers,
  type WorkflowGatewayPort,
} from '../packages/agent-core/src/workflow/nodes.js';
import { HitlManager } from '../packages/agent-core/src/hitl.js';
import { mutableConfig } from './helpers/mutable-config.js';

const cfg = mutableConfig(config);

const identity: Identity = {
  tenantId: 't1',
  userId: 'u1',
  role: 'employee',
  deptId: 'd1',
  sensitivity: 'internal',
  scopes: [],
  claims: {},
};

const RUN_ID = 'run-1';
const DOC_ID = 'doc-1';
const EVIDENCE_ID = 'ev-00000001'; // ⚠ 引用 ID 至少 8 个字符（`extractEvidenceCitations` 的判据）

const doc: KnowledgeDoc = {
  id: DOC_ID,
  tenantId: 't1',
  deptId: 'd1',
  title: '年假制度',
  content: '入职满一年享 5 天年假。',
  sensitivity: 'internal',
  ownerId: 'u1',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const evidence: EvidenceRecord = {
  id: EVIDENCE_ID,
  tenantId: 't1',
  userId: 'u1',
  sessionId: RUN_ID,
  runId: RUN_ID,
  docId: DOC_ID,
  docTitle: doc.title,
  contentHash: 'hash-1',
  snippet: '入职满一年享 5 天年假。',
  knowledgeVersion: doc.updatedAt,
  scope: 't1|d1|internal',
  createdAt: '2026-01-01T00:00:00.000Z',
};

describe('工作流输出层的引用核验（门控契约 §3 第 9 条）', () => {
  let store: SqliteMetadataStore;
  let handlers: Record<string, (context: never) => Promise<{ kind: string; output?: Record<string, unknown> }>>;
  /** 假网关这次返回的答案（每个用例按需改）。 */
  let answerText: string;

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
    await store.upsertKnowledgeDoc(doc);
    await store.createEvidence(evidence);

    // —— 开关**打开**（默认关；这里显式打开才能验接线）。
    cfg.gateway.egressAllowedHosts = cfg.gateway.egressAllowedHosts;
    cfg.evidence.enabled = true;
    answerText = `年假按入职年限计算 [${'evidence:' + EVIDENCE_ID}]。`;

    const gateway = {
      chat: async () => ({
        content: answerText,
        toolCalls: [],
        promptTokens: 8,
        completionTokens: 3,
        traceId: 'llm-trace',
      }),
      callTool: async () => ({ ok: true, content: '', structured: {}, traceId: 't', httpStatus: 200 }),
      listTools: async () => [],
    } as unknown as WorkflowGatewayPort;

    handlers = createWorkflowNodeHandlers(gateway, new HitlManager(store), store) as never;
  });

  afterEach(async () => {
    cfg.evidence.enabled = false;
    await store.close();
  });

  function context(answer: string) {
    return {
      run: {
        id: RUN_ID,
        tenantId: 't1',
        initiatorId: 'u1',
        traceId: 'trace-1',
      },
      node: { id: 'n1', type: 'llm' },
      config: { model: 'local', systemPrompt: '你是助手', userPrompt: '问' },
      input: {},
      context: {},
      attempt: 1,
      resuming: false,
      signal: new AbortController().signal,
      remainingCalls: { llm: 5, tool: 5 },
      executionContext: { identity, accessToken: 'token-1', appId: 'app-1' },
    } as never;
  }

  async function runLlmNode(answer?: string): Promise<string> {
    if (answer !== undefined) answerText = answer;
    const handler = handlers['llm:1'];
    expect(handler, 'llm:1 处理器必须存在').toBeTruthy();
    const result = await handler!(context(answerText) as never);
    expect(result.kind).toBe('success');
    return String(result.output?.text ?? '');
  }

  it('**有效引用** → 输出带上核验块与真实片段（下钻）', async () => {
    const text = await runLlmNode();
    // —— 核验块里应当**带**文档标题与片段。
    expect(text).toContain(doc.title);
    expect(text).toContain('入职满一年享 5 天年假。');
    // —— 原文必须**保留**（核验块是追加，不是替换）。
    expect(text).toContain('年假按入职年限计算');
  });

  it('**伪造的引用 ID** → **不附加任何内容**（无标题、无片段）', async () => {
    const text = await runLlmNode('年假按入职年限计算 [evidence:ev-99999999]。');
    expect(text).not.toContain('年假制度');
    expect(text).not.toContain('入职满一年享 5 天年假。');
    // —— 原文仍在（首版只提示、不硬阻断）。
    expect(text).toContain('年假按入职年限计算');
  });

  it('**文档已被删除** → 不附加片段（引用失效）', async () => {
    await store.deleteKnowledgeDoc(DOC_ID, 't1');
    const text = await runLlmNode();
    expect(text).not.toContain('入职满一年享 5 天年假。');
    expect(text).toContain('年假按入职年限计算');
  });

  it('开关**关闭**时 → 输出**原样**（默认关，行为不变）', async () => {
    cfg.evidence.enabled = false;
    const text = await runLlmNode();
    expect(text).not.toContain(doc.title);
    expect(text).toContain('年假按入职年限计算');
  });
});
