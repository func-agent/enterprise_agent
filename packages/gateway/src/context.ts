/**
 * 服务容器 —— 组装网关全部依赖（见 2.1 总体架构分层）。
 */
import {
  config,
  createLogger,
  createMetadataStore,
  epochSourceFromStore,
  FsObjectStore,
  MemoryCache,
  MinioObjectStore,
  RedisCache,
  type Cache,
  type MetadataStore,
  type ObjectStore,
} from '@eap/platform-core';
import { AuthService } from '@eap/auth-middleware';
import { McpClientManager } from '@eap/mcp-hub';
import { ProviderRegistry } from './llm/providers.js';
import { CredentialService } from './llm/credentials.js';
import { logMasterKeyState, resolveMasterKey, type MasterKeyState } from './llm/master-key.js';
import { BudgetService } from './llm/budget.js';
import { LlmRouter } from './llm/router.js';
import { pricingStatus } from './llm/pricing.js';
import { PolicyEngine } from './policy/engine.js';
import { GuardrailService } from './guardrails/index.js';
import { AuditService } from './audit/service.js';
import { McpRegistry } from './mcp/registry.js';
import { resolveExternalMcpServersFromConfig } from './mcp/external.js';
import { TracingService } from './observability/tracing.js';
import { KeycloakUserError, KeycloakUserService, revokeUserAuthorization } from './identity/user-admin.js';
import { EpochReconciler } from './identity/reconciliation.js';
import { UnhandledRejectionTracker } from './unhandled-rejections.js';

const log = createLogger('gateway');

export interface AppContext {
  store: MetadataStore;
  objects: ObjectStore;
  cache: Cache;
  providers: ProviderRegistry;
  /** 厂商凭证服务 —— 控制台写入的 key 在这里解密、缓存、审计 */
  credentials: CredentialService;
  /** 凭证主密钥状态（Batch 2 / C3）—— 就绪报告据此报「原因类别」。 */
  masterKey: MasterKeyState;
  budget: BudgetService;
  policy: PolicyEngine;
  guardrails: GuardrailService;
  audit: AuditService;
  router: LlmRouter;
  mcp: McpRegistry;
  clients: McpClientManager;
  auth: AuthService;
  tracing: TracingService;
  userAdmin: KeycloakUserService;
  /** 撤权对账任务 —— 覆盖「直接在 Keycloak 改了用户」（见 identity/reconciliation.ts）。 */
  epochReconciler: EpochReconciler;
  /** 未处理 rejection 的计数与限速日志（见 unhandled-rejections.ts）。 */
  rejections: UnhandledRejectionTracker;
}

export async function createContext(): Promise<AppContext> {
  // —— 存储（生产 PostgreSQL 16，开发 SQLite，接口一致）
  // 走平台统一的工厂：配了 PG 却没给连接串时**启动直接失败**，不静默回落 SQLite。
  const store: MetadataStore = createMetadataStore();
  await store.init();

  const objects: ObjectStore =
    config.objectStore.kind === 'minio'
      ? new MinioObjectStore(
          {
            endPoint: config.objectStore.minioEndPoint,
            port: config.objectStore.minioPort,
            accessKey: config.objectStore.minioAccessKey,
            secretKey: config.objectStore.minioSecretKey,
            bucket: config.objectStore.minioBucket,
          },
          config.security.auditRetentionDays,
        )
      : new FsObjectStore(config.objectStore.fsRoot, config.security.auditRetentionDays);
  await objects.init();

  // —— 缓存（生产 Redis 7，多副本共享；单机用进程内）
  let cache: Cache =
    config.cache.kind === 'redis'
      ? new RedisCache(config.cache.redisUrl)
      : new MemoryCache();
  try {
    await cache.init();
  } catch (err) {
    log.warn('缓存初始化失败，降级为进程内缓存', { error: String(err) });
    cache = new MemoryCache('Redis 初始化失败，当前使用进程内缓存');
    await cache.init();
  }

  // —— 治理组件
  // 凭证主密钥（Batch 2 / C3）：先解析出密钥环，再建凭证服务。
  // 密钥不可用**不阻断启动** —— 控制台写入禁用、已存凭证降级为不可用，
  // 平台回落到环境变量；打掉整个网关代价更大。
  const masterKey = resolveMasterKey();
  logMasterKeyState(masterKey);
  // 厂商凭证服务先于 provider 注册表启动：控制台写入的 key 要在注册时就可见，
  // 否则「启动后才配 key」的 provider 不会被注册（见 llm/credentials.ts）
  const credentials = new CredentialService(store, masterKey);
  await credentials.start();

  const providers = new ProviderRegistry(credentials, store);
  await providers.start();
  // 计价表自检：配置坏了要**启动就说**，而不是运行中某个请求 500 才发现。
  // 这里不阻断启动 —— 计价只影响成本归因，打掉整条推理链路代价更大。
  const pricing = pricingStatus();
  if (!pricing.ok) {
    log.error('计价表配置异常，成本归因可能不准（推理链路不受影响）', {
      reason: pricing.reason,
      invalid: pricing.invalid,
    });
  }
  const policy = new PolicyEngine();
  const guardrails = new GuardrailService();
  const budget = new BudgetService(store, cache);
  const audit = new AuditService(store, objects, guardrails);
  // 审计归档保留期清理：之前 retentionDays 只被存下来、没有任何地方读取，
  // 归档目录会一直涨。这里起一个低频任务把过期归档真正清掉。
  const archivePurgeTimer = setInterval(() => {
    void audit.purgeExpiredArchives().catch(() => undefined);
  }, 6 * 60 * 60 * 1000);
  archivePurgeTimer.unref?.();
  void audit.purgeExpiredArchives().catch(() => undefined);
  const tracing = new TracingService(store, {
    otlpEndpoint: config.observability.otlpEndpoint,
    publicKey: config.observability.langfusePublicKey,
    secretKey: config.observability.langfuseSecretKey,
    ingestionVersion: config.observability.langfuseIngestionVersion,
    environment: config.observability.environment,
    serviceName: config.observability.serviceName,
    timeoutMs: config.observability.exportTimeoutMs,
  });

  // —— MCP
  // 外部 MCP（Batch 2 / C4）：默认关；配置不合法时**拒绝启动**（不留半配置状态）。
  const internalMcpServers = McpClientManager.parseServers(config.mcp.servers);
  const externalMcp = resolveExternalMcpServersFromConfig(internalMcpServers.map((s) => s.id));
  if (!externalMcp.ok) {
    throw new Error(
      `外部 MCP 配置不合法（${externalMcp.problem ?? 'unknown'}）：${externalMcp.message ?? '未知原因'}` +
        '——外部 MCP 必须配断言密钥文件、必须 https、主机必须在白名单里；' +
        '配错了就启动失败，避免「以为有身份校验、其实没有」。',
    );
  }
  const clients = new McpClientManager(
    [...internalMcpServers, ...externalMcp.servers],
    cache,
  );
  const mcp = new McpRegistry(clients, store, policy, guardrails, audit, budget);

  // —— 路由
  const router = new LlmRouter(providers, budget, policy, guardrails, audit, store);
  await router.seedVirtualModels();

  // —— 鉴权
  // 撤权判定接上存储：权威源是平台库（见 platform-core/auth/epoch.ts）。
  const auth = new AuthService({ epochSource: epochSourceFromStore(store) });

  // —— 用户管理面（改权限后立刻撤权）
  const userAdmin = new KeycloakUserService({
    onAuthorizationChanged: async (user) => {
      await revokeUserAuthorization(store, auth, user);
    },
  });

  // —— 撤权对账（覆盖「直接在 Keycloak 改了用户」）
  const epochReconciler = new EpochReconciler({
    listEpochRows: async () =>
      (await store.listAuthEpochs()).map((row) => ({
        tenantId: row.tenantId,
        userId: row.userId,
        fingerprint: row.fingerprint,
      })),
    ensureEpoch: (tenantId, userId, fingerprint) => store.ensureAuthEpoch(tenantId, userId, fingerprint),
    bumpEpoch: (tenantId, userId) => store.bumpAuthEpoch(tenantId, userId),
    setFingerprint: (tenantId, userId, fingerprint) => store.setAuthEpochFingerprint(tenantId, userId, fingerprint),
    invalidate: (tenantId, userId) => auth.invalidateEpoch(tenantId, userId),
    fetchUser: async (userId) => {
      try {
        const user = await userAdmin.get(userId);
        return {
          enabled: user.enabled,
          role: user.role,
          tenantId: user.tenantId,
          deptId: user.deptId,
          sensitivity: user.sensitivity,
        };
      } catch (err) {
        // 404 = 不是 Keycloak 用户（开发令牌的 sub 是任意的）—— 不当成「状态变了」。
        if (err instanceof KeycloakUserError && err.status === 404) return undefined;
        throw err;
      }
    },
  });

  log.info('网关上下文就绪', {
    // 报**实际**引擎（store.kind），不是配置里的请求值 —— 两者不一致时日志不能骗人。
    store: store.kind,
    objectStore: objects.kind,
    cache: cache.kind,
    providers: providers.list(),
    mcpServers: clients.listServers().map((s) => s.id),
  });

  return {
    store, objects, cache, providers, credentials, masterKey, budget, policy, guardrails, audit,
    router, mcp, clients, auth, tracing, userAdmin, epochReconciler,
    // 计数器必须在上下文里就位 —— main.ts 的 process 级 handler 要能直接用它。
    rejections: new UnhandledRejectionTracker({ logger: log }),
  };
}
