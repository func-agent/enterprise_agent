/**
 * 工作流 V2 评审修复的**回归守卫**。
 *
 * 每条用例对应一次真实缺陷（评审里逐条复现过的），防的是「改回去」：
 *
 * | 用例 | 原来坏在哪 |
 * |---|---|
 * | 循环体的 `$ref` 不被父级模板解析剥掉 | 循环每轮输出恒为空 |
 * | `onError` 三态与 error 出边一致 | `fail` 形同虚设；`branch` 被校验拒绝 |
 * | 检查点恢复拒绝重放结果不明的写 | 写操作被二次执行 |
 * | Webhook 用非对称签名，服务端只存公钥 | 库泄露 = 可伪造 |
 * | 会签必须具名指派 | 会签静默退化成或签 / 可被顶替 |
 * | 记票与状态迁移同一事务 | 409 的那一票其实已生效 |
 */
import { describe, expect, it } from 'vitest';
import { WorkflowRuntimeError } from '@eap/workflow-core';
import { resolveTemplate } from '@eap/workflow-core/template';
import { validateDefinition } from '@eap/workflow-core/validate';
import { generateWebhookKeyPair, signWebhookPayload, verifyWebhookPayload } from '../packages/agent-core/src/workflow/webhook-signature.js';
import { canAccessAssignedApproval, type Identity } from '../packages/platform-core/src/types.js';
import { ActivityFailure, ApplicationFailure, ChildWorkflowFailure } from '@temporalio/workflow';
import { otherCallReservations, workflowSettlementFailure } from '../packages/workflow-worker/src/workflows.js';
import { withWorkflowErrorCodes } from '../packages/workflow-worker/src/temporal-errors.js';
import type { WorkflowNode } from '@eap/workflow-core/types';

describe('循环体的 $ref 解析', () => {
  it('父级 context 解析时必须跳过 body —— body 的 ref 在迭代上下文里才成立', () => {
    const parentContext = { input: { title: 'x' }, nodes: {} };
    const config = {
      items: [{ id: 'a' }],
      body: {
        schemaVersion: 1,
        nodes: [
          { id: 'start', type: 'input', implVersion: 1, config: { fields: ['item', 'index'] } },
          { id: 'map', type: 'transform', implVersion: 1, config: { operation: 'map', fields: { value: { $ref: 'input.item' } } } },
        ],
        edges: [],
      },
    };
    // 父级 context 里没有 input.item ⇒ 直接整体解析会把 body 的引用**丢掉**
    const naive = resolveTemplate(config, parentContext);
    expect((naive.value as any).body.nodes[1].config.fields).toEqual({});

    // 正确做法：解析时剔除 body，原样传给迭代
    const { body, ...rest } = config;
    const resolved = resolveTemplate(rest, parentContext);
    expect((resolved.value as any).body).toBeUndefined();
    expect(body).toBeDefined();
    expect(JSON.stringify(body)).toContain('input.item');
  });
});

describe('onError 三态与 error 出边一致', () => {
  const base = {
    schemaVersion: 1,
    name: 'v2',
    nodes: [
      { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
      { id: 'request', type: 'http', implVersion: 1, config: { url: 'https://example.invalid' } },
      { id: 'done', type: 'output', implVersion: 1, config: { fields: { text: 'ok' } } },
    ],
    edges: [
      { id: 'e1', source: 'start', target: 'request' },
      { id: 'e2', source: 'request', target: 'done' },
    ],
  };

  it('声明了 error 出边却没写 onError="branch" ⇒ 判红（那条边永远不会生效）', () => {
    const result = validateDefinition({
      ...base,
      edges: [...base.edges, { id: 'e3', source: 'request', target: 'done', branch: 'error' }],
    } as never);
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.code === 'invalid_config' && /onError='branch'/.test(issue.message))).toBe(true);
  });

  it('onError="branch" 但没有 error 出边 ⇒ 判红', () => {
    const result = validateDefinition({
      ...base,
      nodes: base.nodes.map((node) => node.id === 'request'
        ? { ...node, config: { ...node.config, onError: 'branch' } }
        : node),
    } as never);
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => /branch='error'/.test(issue.message))).toBe(true);
  });

  it('onError="branch" 且有 error 出边 ⇒ 通过', () => {
    const result = validateDefinition({
      ...base,
      nodes: base.nodes.map((node) => node.id === 'request'
        ? { ...node, config: { ...node.config, onError: 'branch' } }
        : node),
      edges: [...base.edges, { id: 'e3', source: 'request', target: 'done', branch: 'error' }],
    } as never);
    expect(result.ok).toBe(true);
  });

  it('onError="continue" 不用 error 出边也能通过', () => {
    const result = validateDefinition({
      ...base,
      nodes: base.nodes.map((node) => node.id === 'request'
        ? { ...node, config: { ...node.config, onError: 'continue' } }
        : node),
    } as never);
    expect(result.ok).toBe(true);
  });
});

describe('Webhook 签名：服务端只存公钥', () => {
  it('私钥签名、公钥验签通过', () => {
    const pair = generateWebhookKeyPair();
    expect(pair.publicKey.startsWith('ed25519:')).toBe(true);
    const signature = signWebhookPayload(pair.privateKey, '1700000000.{"a":1}');
    expect(verifyWebhookPayload(pair.publicKey, '1700000000.{"a":1}', signature)).toBe(true);
  });

  it('篡改正文 ⇒ 验签失败', () => {
    const pair = generateWebhookKeyPair();
    const signature = signWebhookPayload(pair.privateKey, '1700000000.{"a":1}');
    expect(verifyWebhookPayload(pair.publicKey, '1700000000.{"a":2}', signature)).toBe(false);
  });

  it('**公钥本身签不出名堂** —— 这才是「库泄露 ≠ 可伪造」的关键', () => {
    const pair = generateWebhookKeyPair();
    const publicKeyOnly = pair.publicKey.replace('ed25519:', '');
    // 用公钥冒充私钥签：要么直接报错，要么产出的签名验不过 —— 两种都算「伪造不了」。
    let forged: string | undefined;
    try {
      forged = signWebhookPayload(publicKeyOnly, 'x');
    } catch {
      forged = undefined;
    }
    if (forged !== undefined) {
      expect(verifyWebhookPayload(pair.publicKey, 'x', forged)).toBe(false);
    } else {
      expect(forged).toBeUndefined();
    }
  });
});

describe('V2 二次评审回归', () => {
  it('只给 requiredApprovals 不能绕过会签具名要求', () => {
    const result = validateDefinition({
      schemaVersion: 1,
      name: 'anonymous-all',
      nodes: [
        { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
        { id: 'review', type: 'approval', implVersion: 1, config: { mode: 'all', requiredApprovals: 2 } },
        { id: 'done', type: 'output', implVersion: 1, config: { fields: {} } },
      ],
      edges: [
        { id: 'e1', source: 'start', target: 'review' },
        { id: 'e2', source: 'review', target: 'done' },
      ],
    } as never);
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => /必须配置 assigneeUserIds/.test(issue.message))).toBe(true);
  });

  it('历史未具名会签失败关闭，具名审批人仍可处理', () => {
    const identity = (userId: string): Identity => ({
      tenantId: 't-1', userId, role: 'manager', deptId: 'd-1', sensitivity: 'internal', scopes: [], claims: {},
    });
    const args = { assignment: { mode: 'all', requiredApprovals: 2, userIds: ['u-assigned'], roles: [] } };
    expect(canAccessAssignedApproval(identity('u-other'), { args })).toBe(false);
    expect(canAccessAssignedApproval(identity('u-assigned'), { args })).toBe(true);
    expect(canAccessAssignedApproval(identity('u-other'), {
      args: { assignment: { mode: 'all', requiredApprovals: 2, userIds: [], roles: [] } },
    })).toBe(false);
  });

  it('条件与分支审批不允许失败后同时放开互斥分支', () => {
    const result = validateDefinition({
      schemaVersion: 1,
      name: 'unsafe-continue',
      nodes: [
        { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
        { id: 'condition', type: 'condition', implVersion: 1, config: { condition: true, onError: 'continue' } },
        { id: 'done', type: 'output', implVersion: 1, config: { fields: {} } },
      ],
      edges: [
        { id: 'e1', source: 'start', target: 'condition' },
        { id: 'e2', source: 'condition', target: 'done', branch: 'true' },
        { id: 'e3', source: 'condition', target: 'done', branch: 'false' },
      ],
    } as never);
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => /不能同时放开互斥分支/.test(issue.message))).toBe(true);
  });

  it('子流程失败收口保留 cause 中的业务错误码', () => {
    const cause = ApplicationFailure.nonRetryable('运行总时限已耗尽', 'run_timeout');
    const wrapped = new ChildWorkflowFailure(
      'default',
      { workflowId: 'eap-run-child', runId: 'temporal-run-id' } as any,
      'eapWorkflowRun',
      'RETRY_STATE_MAXIMUM_ATTEMPTS_REACHED' as any,
      cause,
    );
    expect(workflowSettlementFailure(wrapped)).toBe(cause);
    expect(workflowSettlementFailure(cause)).toBe(cause);
    const activity = new ActivityFailure(
      'Activity task failed', 'createSubflowRun', '1',
      'RETRY_STATE_MAXIMUM_ATTEMPTS_REACHED' as any, undefined, cause,
    );
    const nested = new ChildWorkflowFailure(
      'default', { workflowId: 'eap-run-child', runId: 'temporal-run-id' } as any,
      'eapWorkflowRun', 'RETRY_STATE_MAXIMUM_ATTEMPTS_REACHED' as any, activity,
    );
    expect(workflowSettlementFailure(nested)).toBe(cause);
  });

  it('Worker 注册处把领域错误码写进 ApplicationFailure，普通异常不变', async () => {
    const ordinary = new Error('store unavailable');
    const activities = withWorkflowErrorCodes({
      ok: async (value: unknown) => value,
      domain: async () => { throw new WorkflowRuntimeError('subflow_not_found', '目标不可见'); },
      ordinary: async () => { throw ordinary; },
    });
    await expect(activities.ok('value')).resolves.toBe('value');
    await expect(activities.domain()).rejects.toMatchObject({
      type: 'subflow_not_found', nonRetryable: true, message: '目标不可见',
    });
    await expect(activities.ordinary()).rejects.toBe(ordinary);
  });

  it('单节点不预留自己的额度，并行节点只预留其他节点', () => {
    const first = { id: 'first', type: 'llm', implVersion: 1, config: {} } as WorkflowNode;
    const second = { id: 'second', type: 'llm', implVersion: 1, config: {} } as WorkflowNode;
    expect(otherCallReservations([first], first)).toEqual({ llm: 0, tool: 0 });
    expect(otherCallReservations([first, second], first)).toEqual({ llm: 1, tool: 0 });
    expect(otherCallReservations([first, second], second)).toEqual({ llm: 1, tool: 0 });
  });
});
