/**
 * 工作流韧性契约 —— 节点级超时、必填引用、修复回路。
 *
 * 这三项能力此前只有「写死在代码里」或「完全没有」两种状态：
 *   · 节点超时恒为 60 秒且不可配，推理型模型必然撞线；
 *   · 引用取不到就丢字段，写工具拿着残缺参数照常调用外部系统；
 *   · 模型输出不合 schema 直接判死，已消耗的额度全部作废。
 */
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import {
  SqliteMetadataStore,
  type MetadataStore,
  type WorkflowRunRecord,
} from '../packages/platform-core/src/index.js';
import {
  WorkflowRuntime,
  WorkflowNodeError,
  validateDefinition,
  type WorkflowDefinition,
  type WorkflowNode,
  type WorkflowNodeHandler,
  type WorkflowRuntimeOptions,
  type WorkflowStartRequest,
} from '../packages/workflow-core/src/index.js';

const T0 = Date.parse('2026-11-27T00:00:00.000Z');
const tenantId = 't-1';
const resources = {
  models: ['smart-model'],
  tools: ['mcp/read', 'mcp/write'],
  knowledgeScopes: ['scope-1'],
};

function startNode(): WorkflowNode {
  return { id: 'start', type: 'input', implVersion: 1, config: { fields: ['question'] } };
}

function outputNode(fields: Record<string, unknown>): WorkflowNode {
  return { id: 'done', type: 'output', implVersion: 1, config: { fields } };
}

/** LLM 节点：userPrompt 引用 input.question，可选节点级超时与必填引用声明。 */
function llmNode(overrides: Partial<WorkflowNode> = {}): WorkflowNode {
  return {
    id: 'review',
    type: 'llm',
    implVersion: 1,
    config: { model: 'smart-model', userPrompt: [{ $ref: 'input.question' }], maxOutputTokens: 128 },
    ...overrides,
  };
}

function definitionOf(nodes: WorkflowNode[], edges: WorkflowDefinition['edges']): WorkflowDefinition {
  return {
    schemaVersion: 1,
    name: '韧性契约',
    inputSchema: { type: 'object', properties: { question: { type: 'string' } } },
    nodes,
    edges,
  };
}

describe('节点级超时与重试策略可配', () => {
  let store: MetadataStore;
  let clock: number;
  let sequence: number;

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
    clock = T0;
    sequence = 0;
  });

  afterEach(async () => {
    await store.close();
  });

  function runtime(
    handlers: Record<string, WorkflowNodeHandler>,
    options: Partial<WorkflowRuntimeOptions> = {},
  ): WorkflowRuntime {
    return new WorkflowRuntime({
      store,
      handlers,
      now: () => clock,
      createRunId: () => `run-${++sequence}`,
      createTraceId: () => `trace-${++sequence}`,
      ...options,
    });
  }

  async function seed(definition: WorkflowDefinition): Promise<void> {
    await store.upsertWorkflow({
      id: 'wf-1', tenantId, ownerId: 'u-1', name: definition.name, visibility: 'private',
      currentDraftVersion: 1, latestPublishedVersion: 1,
      createdAt: new Date(clock).toISOString(), updatedAt: new Date(clock).toISOString(),
    });
    await store.upsertWorkflowVersion({
      workflowId: 'wf-1', version: 1, tenantId, definition, checksum: 'checksum-1', status: 'draft',
      createdBy: 'u-1', createdAt: new Date(clock).toISOString(),
    });
    await store.submitWorkflowVersionForReview(tenantId, 'wf-1', 1);
    await store.publishWorkflowVersion(tenantId, 'wf-1', 1, {
      reviewer: 'admin', at: new Date(clock).toISOString(),
    });
  }

  function request(definition: WorkflowDefinition): WorkflowStartRequest {
    return {
      tenantId,
      workflowId: 'wf-1',
      workflowVersion: 1,
      initiatorId: 'u-1',
      identitySnapshot: { sub: 'u-1', tenantId, role: 'employee' },
      input: { question: '审查制度' },
      mode: 'debug',
      definition,
      definitionChecksum: 'checksum-1',
      resources,
    };
  }

  async function runOnce(
    executor: WorkflowRuntime,
    definition: WorkflowDefinition,
  ): Promise<WorkflowRunRecord> {
    await seed(definition);
    const started = await executor.start(request(definition));
    return executor.execute(tenantId, started.id, { resources });
  }

  it('节点 config.timeoutMs 生效：短于全局默认时按节点值超时', async () => {
    let invoked = 0;
    const definition = definitionOf(
      [startNode(), llmNode({ config: { model: 'smart-model', userPrompt: 'x', timeoutMs: 40 } }), outputNode({ text: { $ref: 'nodes.review.output.text' } })],
      [
        { id: 'e1', source: 'start', target: 'review' },
        { id: 'e2', source: 'review', target: 'done' },
      ],
    );
    const executor = runtime({
      'llm:1': async () => {
        invoked += 1;
        // 真实挂起，等待超时信号
        await new Promise((resolve) => setTimeout(resolve, 400));
        return { kind: 'success', output: { text: '迟到的答案' } };
      },
      'output:1': ({ config }) => ({ kind: 'success', output: (config.fields ?? {}) as Record<string, unknown> }),
    }, { nodeTimeoutMs: 60_000 });

    const finished = await runOnce(executor, definition);
    expect(finished.status).toBe('failed');
    expect(finished.errorCode).toBe('node_timeout');
    expect(invoked).toBe(1);
  });

  it('全局 nodeTimeoutMs 生效：部署侧可放宽到远超 60 秒', async () => {
    let invoked = 0;
    const definition = definitionOf(
      [startNode(), llmNode(), outputNode({ text: { $ref: 'nodes.review.output.text' } })],
      [
        { id: 'e1', source: 'start', target: 'review' },
        { id: 'e2', source: 'review', target: 'done' },
      ],
    );
    const executor = runtime({
      'llm:1': async () => {
        invoked += 1;
        await new Promise((resolve) => setTimeout(resolve, 120));
        return { kind: 'success', output: { text: '慢但完整' } };
      },
      'output:1': ({ config }) => ({ kind: 'success', output: (config.fields ?? {}) as Record<string, unknown> }),
    }, { nodeTimeoutMs: 5_000 });

    const finished = await runOnce(executor, definition);
    expect(finished.status).toBe('succeeded');
    expect(invoked).toBe(1);
  });

  it('节点级 timeoutMs 在发布期被校验：非正整数与超上限都拒绝', async () => {
    const bad = definitionOf(
      [startNode(), llmNode({ config: { model: 'smart-model', userPrompt: 'x', timeoutMs: 0 } }), outputNode({ text: { $ref: 'nodes.review.output.text' } })],
      [
        { id: 'e1', source: 'start', target: 'review' },
        { id: 'e2', source: 'review', target: 'done' },
      ],
    );
    const issues = validateDefinition(bad, { resources });
    expect(issues.issues.some((i) => i.message.includes('timeoutMs'))).toBe(true);

    const tooLarge = definitionOf(
      [startNode(), llmNode({ config: { model: 'smart-model', userPrompt: 'x', timeoutMs: 3_600_001 } }), outputNode({ text: { $ref: 'nodes.review.output.text' } })],
      [
        { id: 'e1', source: 'start', target: 'review' },
        { id: 'e2', source: 'review', target: 'done' },
      ],
    );
    const largeIssues = validateDefinition(tooLarge, { resources });
    expect(largeIssues.issues.some((i) => i.message.includes('timeoutMs'))).toBe(true);
  });

  it('必填引用缺失时运行失败，处理器一次都不会被调用', async () => {
    let invoked = 0;
    const definition = definitionOf(
      [
        startNode(),
        llmNode({ requiredRefs: ['input.question'] }),
        outputNode({ text: { $ref: 'nodes.review.output.text' } }),
      ],
      [
        { id: 'e1', source: 'start', target: 'review' },
        { id: 'e2', source: 'review', target: 'done' },
      ],
    );
    const executor = runtime({
      'llm:1': () => {
        invoked += 1;
        return { kind: 'success', output: { text: '不该被调用' } };
      },
      'output:1': ({ config }) => ({ kind: 'success', output: (config.fields ?? {}) as Record<string, unknown> }),
    });

    // 输入里没有 question —— 引用取不到值
    await seed(definition);
    const started = await executor.start({ ...request(definition), input: {} });
    const finished = await executor.execute(tenantId, started.id, { resources });

    expect(finished.status).toBe('failed');
    expect(finished.errorCode).toBe('missing_required_ref');
    expect(invoked).toBe(0);
  });

  it('未声明为必填的引用缺失仍只留痕、不阻断运行', async () => {
    const definition = definitionOf(
      [startNode(), llmNode(), outputNode({ text: { $ref: 'nodes.review.output.text' } })],
      [
        { id: 'e1', source: 'start', target: 'review' },
        { id: 'e2', source: 'review', target: 'done' },
      ],
    );
    const executor = runtime({
      'llm:1': () => ({ kind: 'success', output: { text: '照常执行' } }),
      'output:1': ({ config }) => ({ kind: 'success', output: (config.fields ?? {}) as Record<string, unknown> }),
    });

    await seed(definition);
    const started = await executor.start({ ...request(definition), input: {} });
    const finished = await executor.execute(tenantId, started.id, { resources });

    expect(finished.status).toBe('succeeded');
    expect(finished.missingRefs).toContain('input.question');
  });

  it('数组元素引用缺失只丢该元素，其余元素照常保留', async () => {
    let received: unknown;
    const definition = definitionOf(
      [
        startNode(),
        {
          id: 'submit', type: 'tool', implVersion: 1,
          config: {
            serverId: 'mcp', tool: 'write',
            // optional 字段在输入 Schema 里已声明，但运行时没有提供
            args: { items: [{ $ref: 'input.question' }, { $ref: 'input.optional' }, '固定项'] },
          },
        },
        outputNode({ ok: { $ref: 'nodes.submit.output.ok' } }),
      ],
      [
        { id: 'e1', source: 'start', target: 'submit' },
        { id: 'e2', source: 'submit', target: 'done' },
      ],
    );
    definition.inputSchema = {
      type: 'object',
      properties: { question: { type: 'string' }, optional: { type: 'string' } },
    };
    const executor = runtime({
      'tool:1': ({ config }) => {
        received = (config.args as { items?: unknown } | undefined)?.items;
        return { kind: 'success', output: { ok: true } };
      },
      'output:1': ({ config }) => ({ kind: 'success', output: (config.fields ?? {}) as Record<string, unknown> }),
    });

    const finished = await runOnce(executor, definition);
    expect(finished.status).toBe('succeeded');
    // 第二个元素因引用缺失被丢掉，第一、第三个保留
    expect(received).toEqual(['审查制度', '固定项']);
  });

  it('输出违反 schema 时自动重问一次：修复提示带进模型，第二次合规即成功', async () => {
    const hints: Array<string | undefined> = [];
    let calls = 0;
    const definition = definitionOf(
      [
        startNode(),
        {
          id: 'review', type: 'llm', implVersion: 1,
          config: { model: 'smart-model', userPrompt: 'x', maxOutputTokens: 128 },
          outputSchema: {
            type: 'object',
            properties: { verdict: { type: 'string' } },
            required: ['verdict'],
          },
        },
        outputNode({ verdict: { $ref: 'nodes.review.output.verdict' } }),
      ],
      [
        { id: 'e1', source: 'start', target: 'review' },
        { id: 'e2', source: 'review', target: 'done' },
      ],
    );
    const executor = runtime({
      'llm:1': (context) => {
        calls += 1;
        hints.push(context.repairHint);
        // 第一次故意不产出 verdict，第二次补上
        return {
          kind: 'success',
          output: calls === 1 ? { text: '缺字段' } : { text: '合规', verdict: 'ok' },
        };
      },
      'output:1': ({ config }) => ({ kind: 'success', output: (config.fields ?? {}) as Record<string, unknown> }),
    });

    const finished = await runOnce(executor, definition);
    expect(finished.status).toBe('succeeded');
    expect(calls).toBe(2);
    expect(hints[0]).toBeUndefined();
    expect(hints[1]).toBeTruthy();
    expect(hints[1]).toContain('verdict');
  });

  it('修复额度用尽后仍然判死，不会无限重问模型', async () => {
    let calls = 0;
    const definition = definitionOf(
      [
        startNode(),
        {
          id: 'review', type: 'llm', implVersion: 1,
          config: { model: 'smart-model', userPrompt: 'x', maxOutputTokens: 128 },
          outputSchema: {
            type: 'object',
            properties: { verdict: { type: 'string' } },
            required: ['verdict'],
          },
        },
        outputNode({ verdict: { $ref: 'nodes.review.output.verdict' } }),
      ],
      [
        { id: 'e1', source: 'start', target: 'review' },
        { id: 'e2', source: 'review', target: 'done' },
      ],
    );
    const executor = runtime({
      'llm:1': () => {
        calls += 1;
        return { kind: 'success', output: { text: '一直缺字段' } };
      },
      'output:1': ({ config }) => ({ kind: 'success', output: (config.fields ?? {}) as Record<string, unknown> }),
    }, { maxRepairs: 0 });

    const finished = await runOnce(executor, definition);
    expect(finished.status).toBe('failed');
    expect(finished.errorCode).toBe('invalid_output');
    expect(calls).toBe(1);
  });

  it('普通重试与输出修复分别计数，瞬时故障不会吃掉修复额度', async () => {
    let calls = 0;
    const definition = definitionOf(
      [
        startNode(),
        {
          id: 'review', type: 'llm', implVersion: 1,
          config: { model: 'smart-model', userPrompt: 'x', maxOutputTokens: 128 },
          outputSchema: {
            type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'],
          },
        },
        outputNode({ verdict: { $ref: 'nodes.review.output.verdict' } }),
      ],
      [
        { id: 'e1', source: 'start', target: 'review' },
        { id: 'e2', source: 'review', target: 'done' },
      ],
    );
    const executor = runtime({
      'llm:1': () => {
        calls += 1;
        if (calls === 1) {
          throw new WorkflowNodeError('temporary_unavailable', '瞬时故障', {
            sideEffect: 'read', requestSent: true, retryable: true,
          });
        }
        return {
          kind: 'success',
          output: calls === 2 ? { text: '缺字段' } : { text: '合规', verdict: 'ok' },
        };
      },
      'output:1': ({ config }) => ({ kind: 'success', output: (config.fields ?? {}) as Record<string, unknown> }),
    }, { maxRetries: 1, maxRepairs: 1, retryDelayMs: 0 });

    const finished = await runOnce(executor, definition);
    expect(finished.status).toBe('succeeded');
    expect(calls).toBe(3);
  });

  it('审批恢复不重置瞬时重试额度：已用掉的次数不能在续跑时重新获得', async () => {
    let calls = 0;
    const definition = definitionOf(
      [
        startNode(),
        llmNode(),
        outputNode({ text: { $ref: 'nodes.review.output.text' } }),
      ],
      [
        { id: 'e1', source: 'start', target: 'review' },
        { id: 'e2', source: 'review', target: 'done' },
      ],
    );
    const executor = runtime({
      'llm:1': () => {
        calls += 1;
        if (calls === 1) {
          throw new WorkflowNodeError('temporary_unavailable', '瞬时故障', {
            sideEffect: 'read', requestSent: true, retryable: true,
          });
        }
        if (calls === 2) {
          // 第二次尝试挂起等审批：attempt 已经因为那次重试涨到 2
          return { kind: 'waiting_approval', approvalId: 'approval-1' };
        }
        throw new WorkflowNodeError('temporary_unavailable', '恢复后再次瞬时故障', {
          sideEffect: 'read', requestSent: true, retryable: true,
        });
      },
      'output:1': ({ config }) => ({ kind: 'success', output: (config.fields ?? {}) as Record<string, unknown> }),
    }, { maxRetries: 1, maxRepairs: 1, retryDelayMs: 0 });

    await seed(definition);
    const started = await executor.start(request(definition));
    const waiting = await executor.execute(tenantId, started.id, { resources });
    expect(waiting.status).toBe('waiting_approval');
    // 一次瞬时重试已经用掉（attempt 1 → 2），额度只剩 0
    expect(await store.getWorkflowStepRun(tenantId, started.id, 'review')).toMatchObject({ attempt: 2 });

    const resumed = await executor.resume(tenantId, started.id, { resources });
    // 恢复执行不能凭空再拿到一次重试额度：直接判失败，处理器只被调用 3 次
    expect(resumed.status).toBe('failed');
    expect(resumed.errorCode).toBe('temporary_unavailable');
    expect(calls).toBe(3);
  });

  it('修复后审批恢复不混算普通重试，已用修复额度也不会重置', async () => {
    let calls = 0;
    const definition = definitionOf(
      [
        startNode(),
        llmNode({
          outputSchema: {
            type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'],
          },
        }),
        outputNode({ text: { $ref: 'nodes.review.output.text' } }),
      ],
      [
        { id: 'e1', source: 'start', target: 'review' },
        { id: 'e2', source: 'review', target: 'done' },
      ],
    );
    const executor = runtime({
      'llm:1': () => {
        calls += 1;
        if (calls === 1 || calls === 4) return { kind: 'success', output: { text: '缺少 verdict' } };
        if (calls === 2) return { kind: 'waiting_approval', approvalId: 'approval-repair' };
        throw new WorkflowNodeError('temporary_unavailable', '恢复后的瞬时故障', {
          sideEffect: 'read', requestSent: true, retryable: true,
        });
      },
      'output:1': ({ config }) => ({ kind: 'success', output: (config.fields ?? {}) as Record<string, unknown> }),
    }, { maxRetries: 1, maxRepairs: 1, retryDelayMs: 0 });

    await seed(definition);
    const started = await executor.start(request(definition));
    expect((await executor.execute(tenantId, started.id, { resources })).status).toBe('waiting_approval');
    const resumed = await executor.resume(tenantId, started.id, { resources });

    // 修复不计入普通重试，所以第 3 次失败后必须真的执行第 4 次；
    // 修复额度已在第 1 次用尽，第 4 次输出仍不合规时不得再发第 5 次。
    expect(resumed.status).toBe('failed');
    expect(resumed.errorCode).toBe('invalid_output');
    expect(calls).toBe(4);
    expect(await store.getWorkflowStepRun(tenantId, started.id, 'review')).toMatchObject({
      attempt: 3, transientRetries: 1, repairAttempts: 1,
    });
  });

  it('必填引用声明本身也要被校验：格式非法或没出现在配置里都拒绝', async () => {
    const badFormat = definitionOf(
      [startNode(), llmNode({ requiredRefs: ['不是合法引用'] }), outputNode({ text: { $ref: 'nodes.review.output.text' } })],
      [
        { id: 'e1', source: 'start', target: 'review' },
        { id: 'e2', source: 'review', target: 'done' },
      ],
    );
    expect(validateDefinition(badFormat, { resources }).issues.some((i) => i.message.includes('引用格式非法'))).toBe(true);

    const notDeclared = definitionOf(
      [startNode(), llmNode({ requiredRefs: ['input.other'] }), outputNode({ text: { $ref: 'nodes.review.output.text' } })],
      [
        { id: 'e1', source: 'start', target: 'review' },
        { id: 'e2', source: 'review', target: 'done' },
      ],
    );
    expect(validateDefinition(notDeclared, { resources }).issues.some((i) => i.message.includes('未出现在节点配置中'))).toBe(true);
  });
});
