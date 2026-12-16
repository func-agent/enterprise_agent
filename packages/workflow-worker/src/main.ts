import { fileURLToPath } from 'node:url';
import { cpus } from 'node:os';
import { NativeConnection, Worker } from '@temporalio/worker';
import {
  assertEgressProxyConfigured,
  config,
  createLogger,
  createMetadataStore,
} from '@eap/platform-core';
import {
  GatewayClient,
  HitlManager,
  RedisWorkflowConcurrencyPort,
} from '@eap/agent-core';
import { createWorkflowActivities } from './activities.js';
import { withWorkflowErrorCodes } from './temporal-errors.js';

const log = createLogger('workflow-worker:main');

/** 关停宽限下限（秒级节点也要留出跑完的时间）。 */
const SHUTDOWN_GRACE_MIN_MS = 30_000;
/** 关停宽限上限（超过这个量级 Pod 会退不掉）。 */
const SHUTDOWN_GRACE_MAX_MS = 120_000;

async function main() {
  // 出网唯一出口守卫：worker 里的 http 节点同样要经代理出网。
  assertEgressProxyConfigured();
  const store = createMetadataStore();
  await store.init();
  if (config.cache.kind !== 'redis') {
    throw new Error('Temporal 工作流要求 CACHE_KIND=redis，Worker 不能使用进程内租约');
  }
  const concurrency = await RedisWorkflowConcurrencyPort.connect(config.cache.redisUrl, {
    connectTimeoutMs: config.cache.redisConnectTimeoutMs,
    initTimeoutMs: config.cache.redisInitTimeoutMs,
    maxConnectRetries: config.cache.redisMaxConnectRetries,
  });
  const gateway = new GatewayClient(config.gateway.apiRoot);
  const connection = await NativeConnection.connect({
    address: config.temporal.address,
    apiKey: config.temporal.apiKey || undefined,
    tls: config.temporal.apiKey ? true : undefined,
  });
  const workflowsPath = fileURLToPath(new URL(
    import.meta.url.endsWith('.ts') ? './workflows.ts' : './workflows.js',
    import.meta.url,
  ));
  const workflowThreadPoolSize = config.workflow.workflowThreadPoolSize > 0
    ? config.workflow.workflowThreadPoolSize
    : Math.max(4, Math.ceil(cpus().length / 2));
  const shutdownGraceMs = Math.min(
    SHUTDOWN_GRACE_MAX_MS,
    Math.max(SHUTDOWN_GRACE_MIN_MS, config.workflow.nodeTimeoutMs),
  );
  const worker = await Worker.create({
    connection,
    namespace: config.temporal.namespace,
    taskQueue: config.temporal.taskQueue,
    workflowsPath,
    activities: withWorkflowErrorCodes(createWorkflowActivities({
      store,
      gateway,
      hitl: new HitlManager(store),
      concurrency,
      nodeTimeoutMs: config.workflow.nodeTimeoutMs,
      maxRepairs: config.workflow.maxRepairs,
    })),
    // 工作流线程池：SDK 默认只有 2 —— 有工作流卡住（任务反复失败、无限重试）时
    // 两个线程都被占住 ⇒ 其它工作流的 workflow task 排队 ⇒ 撞上服务端 10 秒的
    // workflow task 超时 ⇒ 新运行的启动被拖十几秒（实测）。
    // 默认按 CPU 给 max(4, cpu/2)，可用 WORKFLOW_THREAD_POOL_SIZE 覆盖。
    workflowThreadPoolSize,
    // 关停宽限：**不能是 0**（SDK 默认就是 0）。
    //
    // 收到 SIGTERM 时 SDK 会立刻 `activity.cancel('WORKER_SHUTDOWN')`，
    // 在途节点 Activity 被打断 ⇒ 写节点落成「结果不明」（sideEffectUnknown）
    // ⇒ 该运行**再也无法按检查点恢复**（恢复会被 side_effect_unknown 闸门拦住），
    // 而外部写可能已经落地 —— 每次发版都可能留下一批只能人工对账的运行。
    //
    // 取节点超时的量级（30s~2min）：够跑完一次普通节点调用，
    // 又不会让 Pod 迟迟不退出（K8s 侧 terminationGracePeriodSeconds 要同步调大）。
    shutdownGraceTime: shutdownGraceMs,
  });
  const shutdown = () => {
    log.info('Temporal Worker 收到停止信号');
    worker.shutdown();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  try {
    await worker.run();
  } finally {
    connection.close();
    if ('close' in concurrency && typeof concurrency.close === 'function') await concurrency.close();
    await store.close();
  }
}

main().catch((error) => {
  log.error('Temporal Worker 启动失败', { error: error instanceof Error ? error.stack : String(error) });
  process.exit(1);
});
