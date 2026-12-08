/**
 * readiness 事实采集 —— 把「真实的当前状态」探出来，交给 `evaluateReadiness` 判定。
 *
 * 判定与采集分开的原因：判定规则要能被单测穷举（构造 facts 即可），
 * 而采集要真的发网络请求（探 JWKS、探对象存储、查库）。
 * 混在一起就没法在不启动整套服务的情况下测判定逻辑。
 */
import { config } from '@eap/platform-core';
import type { AppContext } from '../context.js';
import { evaluateReadiness, resolvableProviders, type ReadinessFacts, type ReadinessReport } from './readiness.js';

/** 探测外部地址的默认超时（毫秒）。 */
const PROBE_TIMEOUT_MS = 3_000;

/**
 * 平台环境标识 —— 与 `assertEgressProxyConfigured` 取同一个环境变量，
 * 别处用一套口径、这里用另一套，报告就会和生产准入对不上。
 */
function platformEnvironment(): string {
  return process.env.EAP_ENVIRONMENT ?? 'local';
}

/**
 * 探一个 URL 是否可达。
 *
 * @returns 可达 true / 不可达 false / 无法判定 null
 */
async function probeUrl(url: string, init?: RequestInit): Promise<boolean> {
  if (!url) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    // JWKS 与对象存储的「可达」定义为「能拿到响应」——
    // 401/404 说明服务在，只是拒绝了这次匿名访问，这仍然算可达。
    return res.status < 500;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** 采集当前实例的 readiness 事实。 */
export async function collectReadinessFacts(ctx: AppContext): Promise<ReadinessFacts> {
  // —— 存储：用一个轻量读操作探测可达性（顺带证明 schema 在位）。
  let storeReachable = false;
  try {
    await ctx.store.listTenants();
    storeReachable = true;
  } catch {
    storeReachable = false;
  }

  // —— 缓存：Cache 自带 health()；「配置档位」来自 config，
  //    「实际在跑什么」来自 health().active —— 两者不一致就是降级。
  const cacheHealth = ctx.cache.health();

  // —— 对象存储：MinIO 才需要探测；本地文件系统不探。
  let objectStoreReachable: boolean | null = null;
  if (ctx.objects.kind === 'minio') {
    const endpoint = config.objectStore.minioEndPoint?.trim();
    const port = config.objectStore.minioPort;
    objectStoreReachable = endpoint
      ? await probeUrl(`http://${endpoint}:${port}/minio/health/live`)
      : false;
  }

  // —— 身份：生产口径才需要探 JWKS；非生产不探（免得每次报告都等一次网络）。
  const production = /^(prod|production|staging)$/i.test(platformEnvironment());
  let jwksReachable: boolean | null = null;
  const jwksUri =
    config.auth.jwksUri ||
    (config.auth.baseUrl
      ? `${config.auth.baseUrl}/realms/${config.auth.realm}/protocol/openid-connect/certs`
      : '');
  if (jwksUri && production) {
    jwksReachable = await probeUrl(jwksUri);
  }

  // —— 检索：本地 BM25 是默认降级实现，不算「配了外部检索服务」。
  const retrievalKind = process.env.RETRIEVAL_KIND ?? 'bm25';
  let retrievalReachable: boolean | null = null;
  if (retrievalKind === 'infinity') {
    retrievalReachable = await probeUrl(config.llm.infinityBaseUrl);
  } else if (retrievalKind === 'ragflow') {
    retrievalReachable = await probeUrl(process.env.RAGFLOW_BASE_URL ?? '');
  }

  // —— 模型：启用模型的 target 是否都指向已存在的 provider。
  let enabledModels: Array<{ name: string; danglingTargets: string[] }> = [];
  try {
    const models = await ctx.store.listVirtualModels();
    // **可解析的 provider 集合必须与路由器的解析口径一致**。
    // `providers.list()` 只含注册进 `adapters` 的 provider；
    // TEI 适配器是单独存的（`getTei()`），但路由器同样认它
    // （`target.provider === 'tei'` 走专门的嵌入分支，不走 adapters.get）。
    // 少算 'tei' 会把「嵌入模型指向 TEI」误报成悬空引用 —— 这正是
    // B7 明令禁止的「误报 blocker」。
    const providers = resolvableProviders(ctx.providers.list(), !!ctx.providers.getTei());
    enabledModels = models
      .filter((m) => m.enabled)
      .map((m) => ({
        name: m.name,
        danglingTargets: m.targets.map((t) => t.provider).filter((p) => !providers.has(p)),
      }));
  } catch {
    enabledModels = [];
  }

  return {
    environment: platformEnvironment(),
    devMode: config.auth.devMode,
    jwksUri,
    jwksReachable,
    storeConfigured: config.store.kind,
    storeBackend: ctx.store.kind,
    storeReachable,
    cacheConfigured: config.cache.kind,
    cacheActive: cacheHealth.active,
    cacheStatus: cacheHealth.status,
    objectStoreKind: ctx.objects.kind,
    objectStoreReachable,
    masterKeyConfigured: ctx.masterKey.status === 'ok',
    // 主密钥不合格时的**原因类别**（不含密钥本身）。
    masterKeyProblem: ctx.masterKey.status === 'ok' ? undefined : ctx.masterKey.problem,
    // 控制台写入能力：主密钥在位才算能加密保存。
    credentialWriteEnabled: ctx.masterKey.status === 'ok',
    egressProxyConfigured: !!config.gateway.egressProxyUrl?.trim(),
    enabledModels,
    retrievalKind,
    retrievalReachable,
    unhandledRejections: ctx.rejections.stats().total,
  };
}

/** 采集并判定，返回 readiness 报告。 */
export async function buildReadinessReport(ctx: AppContext): Promise<ReadinessReport> {
  return evaluateReadiness(await collectReadinessFacts(ctx));
}
