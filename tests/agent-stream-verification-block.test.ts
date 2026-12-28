/**
 * **流式路径必须把「来源核验」块推给客户端**（第二十八批 · C1 收尾）。
 *
 * ## 缺陷（浏览器端到端实测发现，不是推测）
 *
 * 真实控制台跑一轮对话后：
 *
 * - 库里那条 assistant 消息**带**【来源核验】块（引用有效，附真实片段）；
 * - 界面**只有**模型的原始正文 —— 【来源核验】**整块不见**。
 *
 * ⇒ 核验本身没问题，问题是**算完之后没推给客户端**：
 * 【来源核验】是**流结束后**才算出来的（要读库复核），算完只写库 + 作为返回值；
 * 而客户端只认已经收到的 `text_delta`（模型原始正文）⇒ 界面永远看不到那一块。
 *
 * 证据（修复前）：
 *   `packages/agent-core/src/runtime.ts` —— `verifyCitations()` 的返回值只进了
 *   `store.appendMessage()` 与 `AgentResult.content`，**没有任何 `emit`**；
 *   `packages/agent-core/src/agui.ts` —— `runStream()` 一返回就 `mapper.finish()`
 *   （TEXT_MESSAGE_END）把消息收口，客户端此时手里的正文已经没有核验块了。
 *
 * ## 判据（正反成对）
 *
 * | # | 方向 | 断言 |
 * |---|---|---|
 * | 1 | 正 | 答案带引用 → **事件流**里有【来源核验】且该条「引用有效」 |
 * | 2 | 正 | 事件流拼出的正文 **===** `runStream()` 的返回值（不能推一半） |
 * | 3 | 正 | 非流式 `run()` 仍然带块（别把既有行为改坏） |
 * | 4 | 反 | 答案**没有**引用 → 事件流里**不得**凭空出现核验块 |
 * | 5 | 反 | 引用无效（记录不存在）→ 块出现但标「引用无效」，且**答案没被吞掉** |
 *
 * 前提（先验）：证据链默认开（`config.evidence.enabled`）——
 * 前提不成立时下面几条判据没有意义，所以单独断言一次。
 */
import { describe, expect, it } from 'vitest';
import { config, type Identity, type MetadataStore } from '@eap/platform-core';
import { AgentRuntime, type AgentRunEvent } from '../packages/agent-core/src/runtime.js';
import { Toolkit } from '../packages/agent-core/src/toolkit.js';

// ── 夹具 ──────────────────────────────────────────────────

const identity: Identity = {
  tenantId: 't1',
  userId: 'u1',
  role: 'employee',
  deptId: 'd1',
  sensitivity: 'internal',
  scopes: [],
  claims: {},
};

const EVIDENCE_ID = 'ev00000001';

/** 一条**真实签发**的证据记录（与网关 `issueEvidence` 的字段同构）。 */
const evidenceRecord = {
  id: EVIDENCE_ID,
  tenantId: 't1',
  userId: 'u1',
  docId: 'doc-1',
  docTitle: '员工手册',
  docSensitivity: 'internal',
  contentHash: 'hash-1',
  snippet: '年假申请需提前 3 个工作日提交。',
  knowledgeVersion: 'v1',
  scope: 't1|d1|internal',
  createdAt: '2026-12-11T00:00:00.000Z',
};

/** 文档的**当前**状态（核验时现读，不是签发时的快照）。 */
const knowledgeDoc = {
  id: 'doc-1',
  tenantId: 't1',
  deptId: 'd1',
  sensitivity: 'internal',
  updatedAt: 'v1',
};

function makeStore(opts: { evidenceExists?: boolean } = {}): MetadataStore {
  const exists = opts.evidenceExists ?? true;
  return {
    listMessages: async () => [],
    appendMessage: async () => undefined,
    getEvidence: async (id: string) =>
      exists && id === EVIDENCE_ID ? (evidenceRecord as never) : undefined,
    getKnowledgeDoc: async (_tenant: string, id: string) =>
      id === knowledgeDoc.id ? (knowledgeDoc as never) : undefined,
    listKnowledgeDocs: async () => [knowledgeDoc as never],
  } as unknown as MetadataStore;
}

/**
 * 假网关 —— 把正文**分两片**吐出来，模拟真实流式。
 *
 * ⚠ 分片是故意的：如果实现只按「最后一片」或「整段一次性」处理，
 * 补发的那一段就会被算错。
 */
function makeGateway(text: string) {
  // 第一轮先发起一次检索工具调用 —— 本轮签发的证据 ID 才会被记入「本轮可引用集合」；
  // 第二轮才吐最终答案（带 evidence:<ID> 引用）。
  const toolCall = { id: 'c1', name: 'knowledge_search', arguments: {} };
  const evidenceBlock =
    '【可引用来源】引用时请按 evidence:<ID> 形式标注依据；只有这里列出的 ID 才会被核验通过。\n' +
    `- evidence:${EVIDENCE_ID} 《员工手册》（来源 doc-1）`;
  let round = 0;
  return {
    chat: async () => {
      round++;
      if (round === 1) return { content: '', toolCalls: [toolCall], promptTokens: 0, completionTokens: 0 };
      return { content: text, toolCalls: [], promptTokens: 0, completionTokens: 0 };
    },
    streamChat: async (
      _token: string,
      _opts: unknown,
      onDelta: (delta: Record<string, unknown>) => void,
    ) => {
      round++;
      if (round === 1) {
        onDelta({ toolCallDelta: { index: 0, id: 'c1', name: 'knowledge_search', argumentsDelta: '{}' } });
        return { content: '', toolCalls: [toolCall], promptTokens: 0, completionTokens: 0 };
      }
      const half = Math.ceil(text.length / 2);
      onDelta({ contentDelta: text.slice(0, half) });
      onDelta({ contentDelta: text.slice(half) });
      return { content: text, toolCalls: [], promptTokens: 0, completionTokens: 0 };
    },
    callTool: async () => ({
      ok: true,
      content: `检索到年假规则。\n\n${evidenceBlock}`,
      traceId: 'tr',
      httpStatus: 200,
    }),
  };
}

function makeRuntime(text: string, store: MetadataStore) {
  return new AgentRuntime(makeGateway(text) as never, new Toolkit(), {} as never, store, {
    maxIterations: 3,
    approvalTimeoutMs: 100,
    defaultModel: 'smart-model',
  });
}

/** 把事件流里的正文增量拼起来 —— 这就是客户端实际看到的文本。 */
function streamedText(events: AgentRunEvent[]): string {
  return events
    .filter((e): e is Extract<AgentRunEvent, { type: 'text_delta' }> => e.type === 'text_delta')
    .map((e) => e.delta)
    .join('');
}

const ANSWER_WITH_CITATION =
  '员工入职满 1 年可享受 5 天带薪年假。年假需提前 3 个工作日在 OA 系统提交申请。\n\n依据 evidence:ev00000001';

// ── 前提 ──────────────────────────────────────────────────

describe('前提：证据链默认开', () => {
  it('config.evidence.enabled 为真（否则下面几条判据没有意义）', () => {
    expect(config.evidence.enabled).toBe(true);
  });
});

// ── 判据 ──────────────────────────────────────────────────

describe('流式路径的来源核验块', () => {
  it('1 正：答案带引用 → 事件流里有【来源核验】且该条引用有效', async () => {
    const runtime = makeRuntime(ANSWER_WITH_CITATION, makeStore());
    const events: AgentRunEvent[] = [];
    await runtime.runStream(
      { identity, token: 't', sessionId: 's1', message: '年假几天？' },
      (ev) => events.push(ev),
    );

    const text = streamedText(events);
    expect(text).toContain('【来源核验】');
    expect(text).toContain('引用有效');
    expect(text).toContain('《员工手册》');
  });

  it('1b 正：推理增量与 token 用量通过事件流抛出', async () => {
    const gateway = {
      chat: async () => ({ content: '', toolCalls: [], promptTokens: 0, completionTokens: 0 }),
      streamChat: async (
        _token: string,
        _opts: unknown,
        onDelta: (delta: Record<string, unknown>) => void,
      ) => {
        onDelta({ reasoningDelta: '先查制度' });
        onDelta({ reasoningDelta: '再核对' });
        onDelta({ contentDelta: '最终答案' });
        return { content: '最终答案', toolCalls: [], promptTokens: 12, completionTokens: 8 };
      },
      callTool: async () => ({ ok: true, content: '', traceId: 'tr', httpStatus: 200 }),
    };
    const runtime = new AgentRuntime(gateway as never, new Toolkit(), {} as never, makeStore(), {
      maxIterations: 3,
      approvalTimeoutMs: 100,
      defaultModel: 'smart-model',
    });
    const events: AgentRunEvent[] = [];
    const result = await runtime.runStream(
      { identity, token: 't', sessionId: 's1', message: '年假几天？' },
      (ev) => events.push(ev),
    );
    expect(result.content).toBe('最终答案');
    expect(events.filter((ev) => ev.type === 'reasoning_delta')).toEqual([
      { type: 'reasoning_delta', delta: '先查制度' },
      { type: 'reasoning_delta', delta: '再核对' },
    ]);
    const usages = events.filter(
      (ev): ev is Extract<AgentRunEvent, { type: 'token_usage' }> => ev.type === 'token_usage',
    );
    expect(usages).toHaveLength(1);
    expect(usages[0]).toMatchObject({
      type: 'token_usage', iteration: 1, model: 'smart-model',
      promptTokens: 12, completionTokens: 8,
    });
    expect(typeof usages[0]?.durationMs).toBe('number');
  });

  it('2 正：事件流拼出的正文 === runStream 返回的内容（不能只推一半）', async () => {
    const runtime = makeRuntime(ANSWER_WITH_CITATION, makeStore());
    const events: AgentRunEvent[] = [];
    const result = await runtime.runStream(
      { identity, token: 't', sessionId: 's1', message: '年假几天？' },
      (ev) => events.push(ev),
    );

    expect(streamedText(events)).toBe(result.content);
    expect(result.content).toContain('【来源核验】');
  });

  it('3 正：非流式路径仍然带核验块（别把既有行为改坏）', async () => {
    const runtime = makeRuntime(ANSWER_WITH_CITATION, makeStore());
    const result = await runtime.run({ identity, token: 't', sessionId: 's1', message: '年假几天？' });
    expect(result.content).toContain('【来源核验】');
    expect(result.content).toContain('引用有效');
  });

  it('4 反：答案没有引用 → 事件流里不得凭空出现核验块', async () => {
    const plain = '员工入职满 1 年可享受 5 天带薪年假。';
    const runtime = makeRuntime(plain, makeStore());
    const events: AgentRunEvent[] = [];
    const result = await runtime.runStream(
      { identity, token: 't', sessionId: 's1', message: '年假几天？' },
      (ev) => events.push(ev),
    );

    expect(streamedText(events)).not.toContain('【来源核验】');
    expect(streamedText(events)).toBe(plain);
    expect(result.content).toBe(plain);
  });

  it('5 反：引用无效 → 块出现但标「引用无效」，且答案没被吞掉', async () => {
    const runtime = makeRuntime(ANSWER_WITH_CITATION, makeStore({ evidenceExists: false }));
    const events: AgentRunEvent[] = [];
    const result = await runtime.runStream(
      { identity, token: 't', sessionId: 's1', message: '年假几天？' },
      (ev) => events.push(ev),
    );

    const text = streamedText(events);
    expect(text).toContain('【来源核验】');
    expect(text).toContain('引用无效');
    // 核验只是提示 —— **不阻断**回答：原文一个字都不能少。
    expect(text).toContain('员工入职满 1 年可享受 5 天带薪年假。');
    expect(result.content.startsWith('员工入职满 1 年可享受 5 天带薪年假。')).toBe(true);
  });
});
