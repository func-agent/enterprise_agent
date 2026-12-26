/**
 * 服务容器 —— 组装网关全部依赖（见 2.1 总体架构分层）。
 */
import {
  assertInternalMcpAssertionConfigured,
  config,
  createLogger,
  createMetadataStore,
  epochSourceFromStore,
  FsObjectStore,
  MCP_INTERNAL_ASSERTION_AUDIENCE,
  MemoryCache,
  MinioObjectStore,
  RedisCache,
  resolveInternalAssertionSecret,
  type Cache,
  type MetadataStore,
  type ObjectStore,
} from '@eap/platform-core';
import { AuthService } from '@eap/auth-middleware';
import { McpClientManager } from '@eap/mcp-hub';
import { ProviderRegistry } from './llm/providers.js';
import { CredentialService } from './llm/credentials.js';
import { logMasterKeyState, resolveMasterKeyAsync, type MasterKeyState } from './llm/master-key.js';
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
import { purgeExpiredLibraryTrash } from './library/maintenance.js';
import { runOrphanGcOnce } from './routes/storage.js';
import { loadMaintenanceOverrides } from './maintenance-status.js';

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

/**
 * 读内部 MCP 的断言密钥（门控契约 §3 第 10 条）。
 *
 * 与外部 MCP 的差别：**一把密钥、一个 audience**（内部是同一个信任域）。
 *
 * 判读逻辑在**平台层**（`resolveInternalAssertionSecret`）——
 * 网关与 MCP Hub 共用一份，不各写一套。
 *
 * @returns 密钥；没配则返回 `undefined`（= 保持明文 `__ctx` 的现状）。
 * @throws 配了却读不了 / 缺条目时抛错 —— **不静默回落到明文**。
 */
function readInternalAssertionSecret():
  | Extract<ReturnType<typeof resolveInternalAssertionSecret>, { ok: true }>
  | undefined {
  const path = config.mcp.internalAssertionKeysFile.trim();
  if (!path) return undefined;
  const resolved = resolveInternalAssertionSecret(path);
  if (!resolved.ok) throw new Error(resolved.message);
  return resolved;
}

export async function createContext(): Promise<AppContext> {
  // —— 存储（生产 PostgreSQL 16，开发 SQLite，接口一致）
  // 走平台统一的工厂：配了 PG 却没给连接串时**启动直接失败**，不静默回落 SQLite。
  const store: MetadataStore = createMetadataStore();
  await store.init();
  // 控制台维护开关（回收站保留期 / 孤儿 GC 模式）持久化在 runtime_settings：
  // 启动装载失败不阻断服务，回落环境变量配置并打 WARN。
  try {
    await loadMaintenanceOverrides(store);
  } catch (err) {
    log.warn('加载运行时维护开关失败，使用环境变量配置', { error: String(err) });
  }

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
  // —— 异步版：支持 **Kubernetes Secret** 来源（要走 API）⇒ 密钥不进 Pod 文件系统。
  const masterKey = await resolveMasterKeyAsync();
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
  // 策略落对象存储（跨副本共享、重启不丢）：启动时加载 + 周期同步其它副本的修改
  await policy.loadFromStore(objects);
  const policySyncTimer = setInterval(() => {
    void policy.syncFromStore(objects);
  }, Math.max(500, config.policy.syncIntervalMs));
  policySyncTimer.unref?.();
  const guardrails = new GuardrailService();
  const budget = new BudgetService(store, cache);
  const audit = new AuditService(store, objects, guardrails);
  // 审计归档保留期清理：之前 retentionDays 只被存下来、没有任何地方读取，
  // 归档目录会一直涨。这里起一个低频任务把过期归档真正清掉。
  const archivePurgeTimer = setInterval(() => {
    void audit.purgeExpiredArchives().catch((err) => {
      log.warn('审计归档保留期清理失败（本轮跳过，下轮重试）', { error: String(err) });
    });
  }, 6 * 60 * 60 * 1000);
  archivePurgeTimer.unref?.();
  void audit.purgeExpiredArchives().catch((err) => {
    log.warn('审计归档保留期清理失败（启动时）', { error: String(err) });
  });
  // —— 库内留存清理：审计 / Trace / 用量此前**只增不减**（对象存储归档有保留期，
  //    库里没有）⇒ 主库随时间单调膨胀，且「审计留存 N 天」只在归档层成立。
  //    这里按天清理一次，口径与归档一致（同一份 AUDIT_RETENTION_DAYS 等配置）。
  const retentionPurgeTimer = setInterval(() => {
    void (async () => {
      const now = Date.now();
      const [audit, traces, usage] = await Promise.all([
        store.purgeExpiredAuditEvents(now),
        store.purgeExpiredTraces(now),
        store.purgeExpiredUsage(now),
      ]);
      if (audit || traces || usage) {
        log.info('已清理超过保留期的审计/Trace/用量记录', { audit, traces, usage });
      }
    })().catch((err) => {
      log.warn('留存期清理失败（本轮跳过，下轮重试）', { error: String(err) });
    });
  }, 24 * 60 * 60 * 1000);
  retentionPurgeTimer.unref?.();

  // 回收站保留期清理：任务**始终注册**，每次运行读取生效的保留期（控制台开关可覆盖 env）；
  // 生效值为 0（关闭）时函数直接返回，不查库不删对象。
  const trashRetentionTimer = setInterval(() => {
    void purgeExpiredLibraryTrash({ store, objects, audit }).catch((err) => {
      log.warn('回收站保留期清理失败（本轮跳过，下轮重试）', { error: String(err) });
    });
  }, 24 * 60 * 60 * 1000);
  trashRetentionTimer.unref?.();
  void purgeExpiredLibraryTrash({ store, objects, audit }).catch((err) => {
    log.warn('回收站保留期清理失败（启动时）', { error: String(err) });
  });

  // 对象存储孤儿自动 GC：同样始终注册，每次运行读取生效模式（off 直接返回；
  // observe 只记录不删除；apply 按白名单+最小年龄+单轮上限删除）。
  const orphanGcTimer = setInterval(() => {
    void runOrphanGcOnce({ store, objects }).catch((err) => {
      log.warn('对象存储孤儿 GC 巡检失败（本轮跳过，下轮重试）', { error: String(err) });
    });
  }, config.objectStore.orphanGcIntervalMs);
  orphanGcTimer.unref?.();
  void runOrphanGcOnce({ store, objects }).catch((err) => {
    log.warn('对象存储孤儿 GC 巡检失败（启动时）', { error: String(err) });
  });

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

  // —— **内部 MCP 的身份断言**（门控契约 §3 第 10 条）。
  //
  //    内部 MCP Server 监听 `0.0.0.0` → **同网络其它容器**都能连上它 →
  //    以前它**直接信任明文 `__ctx`** → 伪造方只要不写 `missing_attributes`
  //    就能冒充「已确认身份」，把部门、密级、写入限制一起绕开。
  //
  //    配了密钥文件 → 网关调内部 MCP 时**带上签名断言**，
  //    内部 MCP 收不到就**拒绝**（401）。
  //    没配 → 保持现状（明文），但**生产环境拒绝启动**（fail closed）。
  assertInternalMcpAssertionConfigured();
  const internalAssertionSecret = readInternalAssertionSecret();
  const externalMcp = resolveExternalMcpServersFromConfig(internalMcpServers.map((s) => s.id));
  if (!externalMcp.ok) {
    throw new Error(
      `外部 MCP 配置不合法（${externalMcp.problem ?? 'unknown'}）：${externalMcp.message ?? '未知原因'}` +
        '——外部 MCP 必须配断言密钥文件、必须 https、主机必须在白名单里；' +
        '配错了就启动失败，避免「以为有身份校验、其实没有」。',
    );
  }
  const clients = new McpClientManager(
    [
      ...internalMcpServers.map((server) => ({
        ...server,
        ...(internalAssertionSecret
          ? {
              assertionSecrets: internalAssertionSecret.secrets,
              assertionAlgorithm: internalAssertionSecret.algorithm,
              ...(internalAssertionSecret.privateKey ? { assertionPrivateKey: internalAssertionSecret.privateKey } : {}),
              ...(internalAssertionSecret.kid ? { assertionKid: internalAssertionSecret.kid } : {}),
              audience: MCP_INTERNAL_ASSERTION_AUDIENCE,
            }
          : {}),
      })),
      ...externalMcp.servers,
    ],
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
    onAuthorizationChanged: async (change) => {
      await revokeUserAuthorization(store, auth, change);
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
          deptIds: user.deptIds,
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
