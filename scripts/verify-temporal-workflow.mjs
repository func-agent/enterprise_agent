#!/usr/bin/env node
import { createPrivateKey, sign } from 'node:crypto';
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

async function waitRun(id, accessToken, expected, timeoutMs = 30000) {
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

async function main() {
  const admin = await token('eap-admin');
  const ops = await token('eap-ops');
  const manager = await token('eap-manager');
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
    const firstVote = await api(`/v1/admin/approvals/${approval.id}/decide`, 'POST', ops, { decision: 'approved', comment: '第一位同意' }, GATEWAY);
    check('会签第一人处理后仍保持 pending', firstVote.status === 'pending');
    await waitRun(started.id, admin, ['waiting_approval']);
    await new Promise((resolve) => setTimeout(resolve, 2500));
    await api(`/v1/admin/approvals/${approval.id}/decide`, 'POST', manager, { decision: 'approved', comment: '第二位同意' }, GATEWAY);
    const finished = await waitRun(started.id, admin, ['succeeded']);
    check('审批后无需手动 resume，Temporal 自动续跑成功', finished.status === 'succeeded');
    const steps = await api(`/api/workflow-runs/${started.id}/steps`, 'GET', admin);
    const output = steps.find((step) => step.nodeId === 'done')?.output;
    check('转换节点与审批分支输出正确', output?.approved === true && output?.text === '真实 Temporal 审批');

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
    const metrics = await api('/api/workflow-runs/metrics', 'GET', admin);
    check('运行概览返回成功率、耗时和成本窗口', metrics.window > 0 && metrics.successRate >= 0 && metrics.averageDurationMs >= 0);
  } finally {
    for (const id of created.reverse()) {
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
