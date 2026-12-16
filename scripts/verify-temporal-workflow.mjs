#!/usr/bin/env node
import { createPrivateKey, sign } from 'node:crypto';
import { Client, Connection } from '@temporalio/client';
import { requiredPasswordFor } from './demo-credentials.mjs';

const AGENT = process.env.EAP_AGENT_URL ?? 'http://127.0.0.1:8090';
const GATEWAY = process.env.EAP_GATEWAY_URL ?? 'http://127.0.0.1:8080';
const KEYCLOAK = process.env.KEYCLOAK_BASE_URL ?? 'http://127.0.0.1:8082';
const results = [];
const created = [];
let failures = 0;

function check(name, ok, detail = '') {
  results.push({ name, ok });
  if (!ok) failures += 1;
  console.log(`  ${ok ? '✅' : '❌'} ${name}${detail ? ` —— ${detail}` : ''}`);
}

async function token(username) {
  const response = await fetch(`${KEYCLOAK}/realms/enterprise/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password', client_id: 'eap-webui', username,
      password: requiredPasswordFor(username), scope: 'openid profile email',
    }),
  });
  if (!response.ok) throw new Error(`${username} 登录失败 HTTP ${response.status}`);
  return (await response.json()).access_token;
}

async function api(path, method, accessToken, body, root = AGENT) {
  const response = await fetch(`${root}${path}`, {
    method,
    headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  const json = text ? JSON.parse(text) : {};
  if (!response.ok) throw new Error(`${method} ${path} -> HTTP ${response.status}: ${text.slice(0, 500)}`);
  return json.data ?? json;
}

async function waitRun(id, accessToken, expected, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = await api(`/api/workflow-runs/${id}`, 'GET', accessToken);
    if (expected.includes(run.status)) return run;
    if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(run.status)) {
      throw new Error(`运行 ${id} 提前进入 ${run.status}: ${run.errorCode ?? ''} ${run.errorMessage ?? ''}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`运行 ${id} 等待 ${expected.join('/')} 超时`);
}

async function waitSteps(id, accessToken, predicate, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const steps = await api(`/api/workflow-runs/${id}/steps`, 'GET', accessToken);
    if (predicate(steps)) return steps;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`运行 ${id} 等待步骤状态超时`);
}

async function waitTriggeredRun(workflowId, accessToken, question, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const runs = await api(`/api/workflow-runs?workflowId=${workflowId}`, 'GET', accessToken);
    const run = runs.find((item) => item.input?.question === question);
    if (run) return run;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error('触发工作流已受理，但未在时限内创建业务运行');
}

async function waitTemporalExecutionStatus(runId, expected, timeoutMs = 30000) {
  const apiKey = process.env.TEMPORAL_API_KEY || undefined;
  const connection = await Connection.connect({
    address: process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233',
    ...(apiKey ? { apiKey, tls: true } : {}),
  });
  try {
    const client = new Client({ connection, namespace: process.env.TEMPORAL_NAMESPACE ?? 'default' });
    const handle = client.workflow.getHandle(`eap-run-${runId}`);
    const deadline = Date.now() + timeoutMs;
    let status = '';
    while (Date.now() < deadline) {
      status = (await handle.describe()).status.name ?? '';
      if (status === expected) return status;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    throw new Error(`Temporal 执行 ${runId} 等待 ${expected} 超时，实际为 ${status}`);
  } finally {
    connection.close();
  }
}

async function main() {
  const admin = await token('eap-admin');
  const ops = await token('eap-ops');
  const manager = await token('eap-manager');
  const demo = await token('eap-demo');
  // 会签要具名指派 ⇒ 这里取两位审批人的 user id（令牌的 sub）。
  const userIdOf = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8')).sub;
  const opsUserId = userIdOf(ops);
  const managerUserId = userIdOf(manager);
  const suffix = Date.now().toString(36);
  try {
    const workflow = await api('/api/workflows', 'POST', admin, {
      name: `Temporal 审批自动续跑-${suffix}`,
      visibility: 'private',
      definition: {
        schemaVersion: 1,
        name: '审批自动续跑',
        inputSchema: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] },
        nodes: [
          { id: 'start', type: 'input', implVersion: 1, config: { fields: ['question'] } },
          { id: 'prepare', type: 'transform', implVersion: 1, config: { operation: 'template', template: [{ $ref: 'input.question' }] } },
          { id: 'review', type: 'approval', implVersion: 1, config: {
            title: 'Temporal 自动续跑审核', summary: { $ref: 'input.question' },
            // 会签必须**具名**：只给角色时「要几个人」无从得知，会签会静默退化成或签，
            // 而且角色参与可达集合却不参与计数 → 同角色的人能顶替具名审批人。
            assigneeUserIds: [opsUserId, managerUserId], mode: 'all', requiredApprovals: 2, commentRequired: true,
          } },
          { id: 'done', type: 'output', implVersion: 1, config: { fields: {
            text: { $ref: 'nodes.prepare.output.text' },
            approved: { $ref: 'nodes.review.output.approved' },
          } } },
        ],
        edges: [
          { id: 'e1', source: 'start', target: 'prepare' },
          { id: 'e2', source: 'prepare', target: 'review' },
          { id: 'e3', source: 'review', target: 'done' },
        ],
      },
    });
    created.push(workflow.id);
    const started = await api(`/api/workflows/${workflow.id}/debug-runs`, 'POST', admin, {
      input: { question: '真实 Temporal 审批' },
    });
    await waitRun(started.id, admin, ['waiting_approval']);
    check('Temporal 将审批节点持久化为 waiting_approval', true, started.id);
    const pending = await api('/v1/admin/approvals?status=pending', 'GET', ops, undefined, GATEWAY);
    const approval = pending.find((item) => item.sessionId === started.id);
    check('审批单可在既有审批中心读取', Boolean(approval));
    if (!approval) throw new Error('找不到 Temporal 审批单');
    // 等过至少一个轮询周期再投票，覆盖「第一次查询仍 pending」的慢审批路径。
    await new Promise((resolve) => setTimeout(resolve, 2500));
    const firstVote = await api(`/v1/admin/approvals/${approval.id}/decide`, 'POST', manager, { decision: 'approved', comment: '第一位同意' }, GATEWAY);
    check('会签第一人处理后仍保持 pending', firstVote.status === 'pending');
    const firstWake = await api(`/api/workflow-runs/${started.id}/approval-decided`, 'POST', manager, { approvalId: approval.id });
    check('私有工作流的具名主管可在记票后直接唤醒', firstWake.notified === true);
    await waitRun(started.id, admin, ['waiting_approval']);
    await new Promise((resolve) => setTimeout(resolve, 2500));
    await api(`/v1/admin/approvals/${approval.id}/decide`, 'POST', ops, { decision: 'approved', comment: '第二位同意' }, GATEWAY);
    const finished = await waitRun(started.id, admin, ['succeeded']);
    check('审批后无需手动 resume，Temporal 自动续跑成功', finished.status === 'succeeded');
    const steps = await api(`/api/workflow-runs/${started.id}/steps`, 'GET', admin);
    const output = steps.find((step) => step.nodeId === 'done')?.output;
    check('转换节点与审批分支输出正确', output?.approved === true && output?.text === '真实 Temporal 审批');

    const expiring = await api('/api/workflows', 'POST', admin, {
      name: `Temporal 审批超时-${suffix}`,
      visibility: 'private',
      definition: {
        schemaVersion: 1,
        name: '审批超时不得成功',
        limits: { timeoutMs: 60000, approvalTimeoutMs: 2000 },
        nodes: [
          { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
          { id: 'review', type: 'approval', implVersion: 1, config: {
            title: '短超时审批', assigneeUserIds: [opsUserId],
          } },
          { id: 'done', type: 'output', implVersion: 1, config: { fields: { ok: true } } },
        ],
        edges: [
          { id: 'e1', source: 'start', target: 'review' },
          { id: 'e2', source: 'review', target: 'done' },
        ],
      },
    });
    created.push(expiring.id);
    const expiringRun = await api(`/api/workflows/${expiring.id}/debug-runs`, 'POST', admin, { input: {} });
    const expiredRun = await waitRun(expiringRun.id, admin, ['failed']);
    check('审批超时按 onError=fail 收口为失败运行', expiredRun.errorCode === 'approval_timeout', expiredRun.errorCode);
    check('Temporal 执行本身也已关闭为 FAILED', await waitTemporalExecutionStatus(expiringRun.id, 'FAILED') === 'FAILED');
    const expiredApprovals = await api('/v1/admin/approvals', 'GET', ops, undefined, GATEWAY);
    const expiredApproval = expiredApprovals.find((item) => item.sessionId === expiringRun.id);
    check('审批超时同时关闭审批单且下游不执行', expiredApproval?.status === 'expired'
      && (await api(`/api/workflow-runs/${expiringRun.id}/steps`, 'GET', admin))
        .find((step) => step.nodeId === 'done')?.status === 'pending');

    const fallback = await api('/api/workflows', 'POST', admin, {
      name: `Temporal 失败边-${suffix}`,
      visibility: 'private',
      definition: {
        schemaVersion: 1,
        name: '失败边',
        nodes: [
          { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
          // 声明了 error 出口就必须写 onError='branch' —— 否则那条边永远不会被选中
          // （校验层直接挡住，避免「配置写了却不生效」）。
          { id: 'request', type: 'http', implVersion: 1, config: { url: 'https://blocked.invalid/api', onError: 'branch' } },
          { id: 'done', type: 'output', implVersion: 1, config: { fields: { outcome: 'error-branch-ok' } } },
        ],
        edges: [
          { id: 'e1', source: 'start', target: 'request' },
          { id: 'e2', source: 'request', target: 'done' },
          { id: 'e3', source: 'request', target: 'done', branch: 'error' },
        ],
      },
    });
    created.push(fallback.id);
    const recovered = await api(`/api/workflows/${fallback.id}/debug-runs`, 'POST', admin, { input: {} });
    await waitRun(recovered.id, admin, ['succeeded']);
    check('节点失败后由 Temporal 选择 error 出边并继续', true, recovered.id);
    const [httpAudits, httpTraces] = await Promise.all([
      api('/v1/admin/audit?tool=http.request&limit=200', 'GET', admin, undefined, GATEWAY),
      api('/v1/admin/traces?limit=1000', 'GET', admin, undefined, GATEWAY),
    ]);
    check('HTTP 节点审计与 Trace 使用同一节点 Trace 且不记正文',
      httpAudits.some((event) => event.detail?.runId === recovered.id && event.traceId
        && httpTraces.some((trace) => trace.traceId === event.traceId && trace.metadata?.runTraceId === recovered.traceId))
      && !JSON.stringify({ httpAudits, httpTraces }).includes('blocked.invalid/api'));

    const triggered = await api('/api/workflows', 'POST', admin, {
      name: `Temporal Webhook-${suffix}`,
      visibility: 'private',
      definition: {
        schemaVersion: 1,
        name: 'Webhook 输入输出',
        inputSchema: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] },
        nodes: [
          { id: 'start', type: 'input', implVersion: 1, config: { fields: ['question'] } },
          { id: 'done', type: 'output', implVersion: 1, config: { fields: { text: { $ref: 'input.question' } } } },
        ],
        edges: [{ id: 'e1', source: 'start', target: 'done' }],
      },
    });
    created.push(triggered.id);
    await api(`/api/workflows/${triggered.id}/publish`, 'POST', admin, { version: 1 });
    const hook = await api('/api/workflow-triggers', 'POST', admin, {
      workflowId: triggered.id, kind: 'webhook', enabled: true, config: {},
    });
    check('Webhook 创建时只返回一次密钥', Boolean(hook.secret && hook.webhookPath));
    const payload = JSON.stringify({ question: '真实 Webhook 触发' });
    const timestamp = String(Math.floor(Date.now() / 1000));
    // 非对称签名：服务端只存**公钥**，客户端持**私钥**签名 ——
    // 库里泄露也伪造不了请求（对称的「存摘要当 HMAC key」做不到这一点）。
    const webhookKey = createPrivateKey({ key: Buffer.from(hook.secret, 'base64'), format: 'der', type: 'pkcs8' });
    const signature = sign(null, Buffer.from(`${timestamp}.${payload}`, 'utf8'), webhookKey).toString('base64');
    const accepted = await fetch(`${AGENT}${hook.webhookPath}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-eap-timestamp': timestamp,
        'x-eap-signature': signature,
      },
      body: payload,
    });
    check('有效 Ed25519 签名可启动触发工作流', accepted.status === 202);
    const acceptedBody = await accepted.json();
    const triggeredRun = await waitTriggeredRun(triggered.id, admin, '真实 Webhook 触发');
    check('Webhook 产生独立真实运行', Boolean(triggeredRun));
    await waitRun(triggeredRun.id, admin, ['succeeded']);
    const duplicate = await fetch(`${AGENT}${hook.webhookPath}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-eap-timestamp': timestamp,
        'x-eap-signature': signature,
      },
      body: payload,
    });
    const duplicateBody = await duplicate.json();
    check('重复 Webhook 被去重且返回既有事件', duplicate.status === 200
      && duplicateBody.data?.duplicate === true && acceptedBody.data?.eventId === duplicateBody.data?.eventId);

    const schedule = await api('/api/workflow-triggers', 'POST', admin, {
      workflowId: triggered.id, kind: 'schedule', enabled: true,
      config: { cron: '*/5 * * * *', timezone: 'UTC', input: { question: '定时触发' } },
    });
    check('Temporal Schedule 创建成功', Boolean(schedule.temporalScheduleId));
    await api(`/api/workflow-triggers/${schedule.id}/disable`, 'POST', admin);
    check('Temporal Schedule 可停用', true, schedule.temporalScheduleId);
    await api(`/api/workflows/${triggered.id}/disable`, 'POST', admin);
    const blocked = await fetch(`${AGENT}/api/workflows/${triggered.id}/runs`, {
      method: 'POST', headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' },
      body: JSON.stringify({ input: { question: '停用后不允许启动' } }),
    });
    check('工作流停用后拒绝新运行', blocked.status === 409);
    await api(`/api/workflows/${triggered.id}/enable`, 'POST', admin);
    const versions = await api(`/api/workflows/${triggered.id}/versions`, 'GET', admin);
    check('版本历史接口返回发布版本', versions.length >= 1);
    const exported = await api(`/api/workflows/${triggered.id}/export?version=1`, 'GET', admin);
    check('鉴权导出返回完整定义', exported.schemaVersion === 1 && exported.nodes.length === 2);
    const copied = await api(`/api/workflows/${triggered.id}/versions/1/copy`, 'POST', admin);
    check('历史版本可复制为新草稿', copied.version === 2 && copied.status === 'draft');
    const mocked = await api(`/api/workflows/${triggered.id}/debug-runs`, 'POST', admin, {
      input: { question: '真实输入不会使用' },
      mockOutputs: { start: { question: '模拟输入' }, done: { text: '模拟输出' } },
    });
    await waitRun(mocked.id, admin, ['succeeded']);
    const mockSteps = await api(`/api/workflow-runs/${mocked.id}/steps`, 'GET', admin);
    check('Mock 调试不调用真实节点即可返回模拟输出', mockSteps.find((step) => step.nodeId === 'done')?.output?.text === '模拟输出');
    await api(`/api/workflow-triggers/${hook.id}`, 'DELETE', admin);
    await api(`/api/workflow-triggers/${schedule.id}`, 'DELETE', admin);

    const childDefinition = {
      schemaVersion: 1,
      name: '循环子图',
      inputSchema: {
        type: 'object', properties: { item: { type: 'number' }, index: { type: 'integer' } }, required: ['item', 'index'],
      },
      nodes: [
        { id: 'start', type: 'input', implVersion: 1, config: { fields: ['item', 'index'] } },
        { id: 'map', type: 'transform', implVersion: 1, config: { operation: 'map', fields: { value: { $ref: 'input.item' } } } },
        { id: 'done', type: 'output', implVersion: 1, config: { fields: { result: { $ref: 'nodes.map.output.value' } } } },
      ],
      edges: [{ id: 'e1', source: 'start', target: 'map' }, { id: 'e2', source: 'map', target: 'done' }],
    };
    const complex = await api('/api/workflows', 'POST', admin, {
      name: `Temporal 循环与子流程-${suffix}`,
      visibility: 'private',
      definition: {
        schemaVersion: 1,
        name: '循环与子流程',
        nodes: [
          { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
          { id: 'batch', type: 'loop', implVersion: 1, config: {
            items: [1, 2, 3], maxIterations: 3, concurrency: 2, body: childDefinition,
          } },
          { id: 'child', type: 'subflow', implVersion: 1,
            outputSchema: { type: 'object', properties: { text: { type: 'string' } } },
            config: { workflowId: triggered.id, version: 1, input: { question: '固定版本子流程' } } },
          { id: 'done', type: 'output', implVersion: 1, config: { fields: {
            items: { $ref: 'nodes.batch.output.items' }, text: { $ref: 'nodes.child.output.text' },
          } } },
        ],
        edges: [
          { id: 'e1', source: 'start', target: 'batch' },
          { id: 'e2', source: 'batch', target: 'child' },
          { id: 'e3', source: 'child', target: 'done' },
        ],
      },
    });
    created.push(complex.id);
    const complexRun = await api(`/api/workflows/${complex.id}/debug-runs`, 'POST', admin, { input: {} });
    // 循环 + 子流程会拉起 3 个迭代 Child Workflow + 1 个固定版本子流程，
    // 每个都是独立的工作流执行 + 若干 Activity 往返 —— 给足时间。
    await waitRun(complexRun.id, admin, ['succeeded'], 180000);
    const complexSteps = await api(`/api/workflow-runs/${complexRun.id}/steps`, 'GET', admin);
    const batchOutput = complexSteps.find((step) => step.nodeId === 'batch')?.output;
    const childOutput = complexSteps.find((step) => step.nodeId === 'child')?.output;
    check('循环逐项 Child Workflow 全部成功', Array.isArray(batchOutput?.items)
      && batchOutput.items.length === 3 && batchOutput.errors.length === 0);
    check('固定发布版本的子流程成功', childOutput?.text === '固定版本子流程');

    const parallel = await api('/api/workflows', 'POST', admin, {
      name: `Temporal 并行-${suffix}`,
      visibility: 'private',
      definition: {
        schemaVersion: 1,
        name: '并行分支',
        execution: { mode: 'parallel', maxParallelism: 2 },
        nodes: [
          { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
          { id: 'left', type: 'transform', implVersion: 1, config: { operation: 'template', template: 'left' } },
          { id: 'right', type: 'transform', implVersion: 1, config: { operation: 'template', template: 'right' } },
          { id: 'done', type: 'output', implVersion: 1, config: { fields: {
            left: { $ref: 'nodes.left.output.text' }, right: { $ref: 'nodes.right.output.text' },
          } } },
        ],
        edges: [
          { id: 'e1', source: 'start', target: 'left' },
          { id: 'e2', source: 'start', target: 'right' },
          { id: 'e3', source: 'left', target: 'done' },
          { id: 'e4', source: 'right', target: 'done' },
        ],
      },
    });
    created.push(parallel.id);
    const parallelRun = await api(`/api/workflows/${parallel.id}/debug-runs`, 'POST', admin, { input: {} });
    await waitRun(parallelRun.id, admin, ['succeeded']);
    check('无依赖节点可并行执行并合流', true, parallelRun.id);

    const parallelApprovals = await api('/api/workflows', 'POST', admin, {
      name: `Temporal 并行审批-${suffix}`,
      visibility: 'private',
      definition: {
        schemaVersion: 1,
        name: '并行审批不冻结',
        execution: { mode: 'parallel', maxParallelism: 3 },
        nodes: [
          { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
          { id: 'review-a', type: 'approval', implVersion: 1, config: {
            title: '并行审批 A', assigneeUserIds: [opsUserId],
          } },
          { id: 'review-b', type: 'approval', implVersion: 1, config: {
            title: '并行审批 B', assigneeUserIds: [managerUserId],
          } },
          { id: 'side', type: 'transform', implVersion: 1, config: { operation: 'template', template: 'not-blocked' } },
          { id: 'done', type: 'output', implVersion: 1, config: { fields: {
            first: { $ref: 'nodes.review-a.output.approved' },
            second: { $ref: 'nodes.review-b.output.approved' },
            side: { $ref: 'nodes.side.output.text' },
          } } },
        ],
        edges: [
          { id: 'e1', source: 'start', target: 'review-a' },
          { id: 'e2', source: 'start', target: 'review-b' },
          { id: 'e3', source: 'start', target: 'side' },
          { id: 'e4', source: 'review-a', target: 'done' },
          { id: 'e5', source: 'review-b', target: 'done' },
          { id: 'e6', source: 'side', target: 'done' },
        ],
      },
    });
    created.push(parallelApprovals.id);
    const parallelApprovalRun = await api(`/api/workflows/${parallelApprovals.id}/debug-runs`, 'POST', admin, { input: {} });
    const parkedSteps = await waitSteps(parallelApprovalRun.id, admin, (steps) => (
      ['review-a', 'review-b'].every((nodeId) => steps.some((step) => step.nodeId === nodeId && step.status === 'waiting_approval'))
      && steps.some((step) => step.nodeId === 'side' && step.status === 'succeeded')
    ));
    check('两个审批同时挂起且普通并行分支已完成', parkedSteps.find((step) => step.nodeId === 'side')?.output?.text === 'not-blocked');
    const [opsPending, managerPending] = await Promise.all([
      api('/v1/admin/approvals?status=pending', 'GET', ops, undefined, GATEWAY),
      api('/v1/admin/approvals?status=pending', 'GET', manager, undefined, GATEWAY),
    ]);
    const firstApproval = opsPending.find((item) => item.sessionId === parallelApprovalRun.id && item.args?.title === '并行审批 A');
    const secondApproval = managerPending.find((item) => item.sessionId === parallelApprovalRun.id && item.args?.title === '并行审批 B');
    if (!firstApproval || !secondApproval) throw new Error('并行审批单未按指派人分别出现');
    await api(`/v1/admin/approvals/${firstApproval.id}/decide`, 'POST', ops, { decision: 'approved' }, GATEWAY);
    const afterFirst = await waitSteps(parallelApprovalRun.id, admin, (steps) => (
      steps.some((step) => step.nodeId === 'review-a' && step.status === 'succeeded')
    ), 30000);
    const afterFirstRun = await api(`/api/workflow-runs/${parallelApprovalRun.id}`, 'GET', admin);
    check('第一张审批决定即唤醒，第二张仍保持等待', afterFirst.find((step) => step.nodeId === 'review-b')?.status === 'waiting_approval'
      && afterFirstRun.status === 'waiting_approval');
    await api(`/v1/admin/approvals/${secondApproval.id}/decide`, 'POST', manager, { decision: 'approved' }, GATEWAY);
    await waitRun(parallelApprovalRun.id, admin, ['succeeded']);
    const approvalOutput = (await api(`/api/workflow-runs/${parallelApprovalRun.id}/steps`, 'GET', admin))
      .find((step) => step.nodeId === 'done')?.output;
    check('两张并行审批分别续跑后正确合流', approvalOutput?.first === true
      && approvalOutput?.second === true && approvalOutput?.side === 'not-blocked');

    const deadlineChild = await api('/api/workflows', 'POST', admin, {
      name: `Temporal 总时限子流程-${suffix}`,
      visibility: 'private',
      definition: {
        schemaVersion: 1,
        name: '长审批子流程',
        limits: { timeoutMs: 120000, approvalTimeoutMs: 120000 },
        nodes: [
          { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
          { id: 'review', type: 'approval', implVersion: 1, config: {
            title: '继承父截止时间的审批', assigneeUserIds: [opsUserId],
          } },
          { id: 'done', type: 'output', implVersion: 1, config: { fields: { ok: true } } },
        ],
        edges: [
          { id: 'e1', source: 'start', target: 'review' },
          { id: 'e2', source: 'review', target: 'done' },
        ],
      },
    });
    created.push(deadlineChild.id);
    await api(`/api/workflows/${deadlineChild.id}/publish`, 'POST', admin, { version: 1 });
    const deadlineParent = await api('/api/workflows', 'POST', admin, {
      name: `Temporal 总时限父流程-${suffix}`,
      visibility: 'private',
      definition: {
        schemaVersion: 1,
        name: '短总时限父流程',
        limits: { timeoutMs: 45000, approvalTimeoutMs: 45000 },
        nodes: [
          { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
          { id: 'prepare', type: 'transform', implVersion: 1, config: { operation: 'template', template: 'checkpoint-kept' } },
          { id: 'child', type: 'subflow', implVersion: 1, config: {
            workflowId: deadlineChild.id, version: 1, input: {},
          } },
          { id: 'done', type: 'output', implVersion: 1, config: { fields: { ok: true } } },
        ],
        edges: [
          { id: 'e1', source: 'start', target: 'prepare' },
          { id: 'e2', source: 'prepare', target: 'child' },
          { id: 'e3', source: 'child', target: 'done' },
        ],
      },
    });
    created.push(deadlineParent.id);
    const deadlineStarted = await api(`/api/workflows/${deadlineParent.id}/debug-runs`, 'POST', admin, { input: {} });
    // 等待窗口放宽：这套用例的判定依赖**子审批在父运行总时限前挂起**，
    // 机器负载高时（并行跑全量测试）子工作流启动会慢，窗口太窄会偶发判红。
    await waitSteps(deadlineStarted.id, admin, (steps) => (
      steps.some((step) => step.nodeId === 'prepare' && step.status === 'succeeded')
    ), 30000);
    let waitingDeadlineChildId = '';
    for (let index = 0; index < 150 && !waitingDeadlineChildId; index += 1) {
      const childRuns = await api(`/api/workflow-runs?workflowId=${encodeURIComponent(deadlineChild.id)}&limit=20`, 'GET', admin);
      const child = childRuns.find((run) => run.parentRunId === deadlineStarted.id);
      if (child) {
        const childSteps = await api(`/api/workflow-runs/${child.id}/steps`, 'GET', admin);
        if (childSteps.some((step) => step.nodeId === 'review' && step.status === 'waiting_approval')) {
          waitingDeadlineChildId = child.id;
          break;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!waitingDeadlineChildId) throw new Error('子审批未在父运行总时限前实际挂起，无法验证审批收口');
    const deadlineRun = await waitRun(deadlineStarted.id, admin, ['failed'], 80000);
    check('子流程继承父运行总截止时间，不等待自身 120 秒审批超时', deadlineRun.errorCode === 'run_timeout', deadlineRun.errorCode);
    let deadlineChildRun;
    for (let index = 0; index < 30; index += 1) {
      const childRuns = await api(`/api/workflow-runs?workflowId=${encodeURIComponent(deadlineChild.id)}&limit=20`, 'GET', admin);
      deadlineChildRun = childRuns.find((run) => run.parentRunId === deadlineRun.id && run.status === 'failed');
      if (deadlineChildRun) break;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    check('子运行与父运行都按 run_timeout 收口', deadlineChildRun?.status === 'failed'
      && deadlineChildRun?.errorCode === 'run_timeout', deadlineChildRun?.errorCode);
    const deadlineApprovals = await api('/v1/admin/approvals', 'GET', ops, undefined, GATEWAY);
    check('总时限到达后子流程审批单同步过期', deadlineApprovals.find((item) => item.sessionId === deadlineChildRun?.id)?.status === 'expired');

    const checkpointStarted = await api(`/api/workflow-runs/${deadlineRun.id}/recover`, 'POST', admin, {});
    check('失败运行可创建检查点恢复运行', checkpointStarted.recoveredFrom === deadlineRun.id);
    const checkpointRun = await waitRun(checkpointStarted.id, admin, ['failed'], 80000);
    const [sourceCheckpointSteps, restoredCheckpointSteps] = await Promise.all([
      api(`/api/workflow-runs/${deadlineRun.id}/steps`, 'GET', admin),
      api(`/api/workflow-runs/${checkpointRun.id}/steps`, 'GET', admin),
    ]);
    const sourcePrepare = sourceCheckpointSteps.find((step) => step.nodeId === 'prepare');
    const restoredPrepare = restoredCheckpointSteps.find((step) => step.nodeId === 'prepare');
    check('检查点恢复复用成功节点输出且不重放', checkpointRun.errorCode === 'run_timeout'
      && restoredPrepare?.status === 'succeeded'
      && restoredPrepare?.output?.text === 'checkpoint-kept'
      && restoredPrepare?.startedAt === sourcePrepare?.startedAt
      && restoredPrepare?.endedAt === sourcePrepare?.endedAt);

    const budgetLoop = await api('/api/workflows', 'POST', admin, {
      name: `Temporal 运行树额度-${suffix}`,
      visibility: 'private',
      definition: {
        schemaVersion: 1,
        name: '两轮循环共享一次工具额度',
        limits: { maxToolCalls: 1 },
        nodes: [
          { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
          { id: 'batch', type: 'loop', implVersion: 1, config: {
            items: [0, 1], maxIterations: 2, concurrency: 2, continueOnError: true,
            body: {
              schemaVersion: 1, name: '一次只读工具调用',
              nodes: [
                { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
                { id: 'call', type: 'tool', implVersion: 1, config: {
                  serverId: 'business', tool: 'business.query_todo', args: { status: 'all' },
                } },
                { id: 'done', type: 'output', implVersion: 1, config: { fields: { text: { $ref: 'nodes.call.output.content' } } } },
              ],
              edges: [{ id: 'e1', source: 'start', target: 'call' }, { id: 'e2', source: 'call', target: 'done' }],
            },
          } },
          { id: 'done', type: 'output', implVersion: 1, config: { fields: { items: { $ref: 'nodes.batch.output.items' } } } },
        ],
        edges: [{ id: 'e1', source: 'start', target: 'batch' }, { id: 'e2', source: 'batch', target: 'done' }],
      },
    });
    created.push(budgetLoop.id);
    const budgetStarted = await api(`/api/workflows/${budgetLoop.id}/debug-runs`, 'POST', admin, { input: {} });
    await waitRun(budgetStarted.id, admin, ['succeeded'], 120000);
    const allRuns = await api('/api/workflow-runs?limit=200', 'GET', admin);
    const budgetChildren = allRuns.filter((run) => run.parentRunId === budgetStarted.id);
    check('运行树额度只放行一个工具子运行', budgetChildren.length === 2
      && budgetChildren.filter((run) => run.status === 'succeeded').length === 1
      && budgetChildren.filter((run) => run.status === 'failed' && run.errorCode === 'tool_call_limit_exceeded').length === 1);

    const targetDefinition = {
      schemaVersion: 1, name: '子流程授权目标',
      nodes: [
        { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
        { id: 'done', type: 'output', implVersion: 1, config: { fields: { text: 'target-ok' } } },
      ],
      edges: [{ id: 'e1', source: 'start', target: 'done' }],
    };
    const makeTarget = async (name, visibility) => {
      const target = await api('/api/workflows', 'POST', admin, {
        name: `${name}-${suffix}`, visibility, definition: targetDefinition,
      });
      created.push(target.id);
      await api(`/api/workflows/${target.id}/publish`, 'POST', admin, { version: 1 });
      return target;
    };
    const privateTarget = await makeTarget('Temporal 私有子流程', 'private');
    const tenantTarget = await makeTarget('Temporal 租户子流程', 'tenant');
    const makeParent = async (name, target) => {
      const parent = await api('/api/workflows', 'POST', demo, {
        name: `${name}-${suffix}`, visibility: 'private',
        definition: {
          schemaVersion: 1, name,
          nodes: [
            { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
            { id: 'child', type: 'subflow', implVersion: 1,
              outputSchema: { type: 'object', properties: { text: { type: 'string' } } },
              config: { workflowId: target.id, version: 1, input: {} } },
            { id: 'done', type: 'output', implVersion: 1, config: { fields: { text: { $ref: 'nodes.child.output.text' } } } },
          ],
          edges: [{ id: 'e1', source: 'start', target: 'child' }, { id: 'e2', source: 'child', target: 'done' }],
        },
      });
      created.push(parent.id);
      return parent;
    };
    const privateParent = await makeParent('Temporal 私有目标授权', privateTarget);
    const privateRun = await api(`/api/workflows/${privateParent.id}/debug-runs`, 'POST', demo, { input: {} });
    const privateFinished = await waitRun(privateRun.id, demo, ['failed']);
    check('子流程不能引用当前身份不可见的私有目标', privateFinished.errorCode === 'subflow_not_found');

    const tenantParent = await makeParent('Temporal 可见目标授权', tenantTarget);
    const tenantRun = await api(`/api/workflows/${tenantParent.id}/debug-runs`, 'POST', demo, { input: {} });
    await waitRun(tenantRun.id, demo, ['succeeded']);
    check('当前身份可见的固定版本子流程可正常执行', true, tenantRun.id);
    await api(`/api/workflows/${tenantTarget.id}/disable`, 'POST', admin);
    const disabledRun = await api(`/api/workflows/${tenantParent.id}/debug-runs`, 'POST', demo, { input: {} });
    const disabledFinished = await waitRun(disabledRun.id, demo, ['failed']);
    check('已停用目标不能作为子流程启动', disabledFinished.errorCode === 'workflow_disabled');

    const metrics = await api('/api/workflow-runs/metrics', 'GET', admin);
    check('运行概览返回成功率、耗时和成本窗口', metrics.window > 0 && metrics.successRate >= 0 && metrics.averageDurationMs >= 0);
  } finally {
    for (const id of created.reverse()) {
      const runs = await api(`/api/workflow-runs?workflowId=${encodeURIComponent(id)}&limit=200`, 'GET', admin)
        .catch(() => []);
      for (const run of runs.filter((item) => ['queued', 'running', 'waiting_approval'].includes(item.status))) {
        await api(`/api/workflow-runs/${run.id}/cancel`, 'POST', admin, {}).catch(() => undefined);
      }
      await api(`/api/workflows/${id}`, 'DELETE', admin).catch(() => undefined);
    }
  }
}

try {
  await main();
} catch (error) {
  check('Temporal 真实执行链完成', false, error instanceof Error ? error.message : String(error));
}
console.log(`\nTemporal 验收：通过 ${results.length - failures} 项，失败 ${failures} 项`);
process.exit(failures ? 1 : 0);
