import { fileURLToPath } from 'node:url';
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
import { InMemoryWorkflowConcurrencyPort } from '@eap/workflow-core';
import { createWorkflowActivities } from './activities.js';

const log = createLogger('workflow-worker:main');

async function main() {
  // 出网唯一出口守卫：worker 里的 http 节点同样要经代理出网。
  assertEgressProxyConfigured();
  const store = createMetadataStore();
  await store.init();
  const concurrency = config.cache.kind === 'redis'
    ? await RedisWorkflowConcurrencyPort.connect(config.cache.redisUrl, {
        connectTimeoutMs: config.cache.redisConnectTimeoutMs,
        initTimeoutMs: config.cache.redisInitTimeoutMs,
        maxConnectRetries: config.cache.redisMaxConnectRetries,
      })
    : new InMemoryWorkflowConcurrencyPort();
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
  const worker = await Worker.create({
    connection,
    namespace: config.temporal.namespace,
    taskQueue: config.temporal.taskQueue,
    workflowsPath,
    activities: createWorkflowActivities({
      store,
      gateway,
      hitl: new HitlManager(store),
      concurrency,
      nodeTimeoutMs: config.workflow.nodeTimeoutMs,
      maxRepairs: config.workflow.maxRepairs,
    }),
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
