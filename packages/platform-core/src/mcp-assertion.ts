/**
 * **MCP 身份断言**（Batch 2 / C4）—— 外部 MCP 的可验证身份。
 *
 * ## 要解决什么
 *
 * 现状（2026-12-08 实测）：网关把调用者身份以**明文 `__ctx`** 放进工具参数，
 * 所有 MCP Server —— **包括外部 MCP** —— 都收得到。
 * `__ctx` 没有签名、没有校验，第三方可以直接连 MCP 端点伪造
 * `tenant_id / role / dept_ids / sensitivity`，冒充任意租户与部门。
 *
 * ## 为什么是「签名断言」而不是「加密」
 *
 * 路线图原文：「AES 只能加密保存密钥材料，不能代替签名算法。」
 * 断言要**被对方验证**，所以必须用**签名算法**（可公开验证），
 * 而不是加密（只有持解密密钥的人能读）。
 * 本仓只有 AES-GCM（对称加密），没有签名原语；
 * 因此这里用 **HS256**（`jose` 已在本包依赖里，且 `dev-token.ts` 有既有用法）。
 *
 * **HS256 是对称的**：签发方与验证方共享密钥。
 * 本方案里**每个外部 MCP 一把独立密钥**，且该密钥只用于「网关 ↔ 这一个外部 MCP」，
 * 所以第三方拿到也伪造不出给**别的**外部 MCP 用的断言 ——
 * 「外部 MCP 之间互相冒充」这条路被 audience + 独立密钥双重挡住。
 * 可选增强（C4#3）：外部 MCP 也可改用 **ES256**（P-256）—— 私钥只在网关、
 * 公钥分发给外部 MCP 验证，外部 MCP 自身**不再持有能签发断言的密钥**。
 * 默认仍是 HS256（配置不同即切换，禁止算法混淆：验证方按 token header 的 alg 选唯一匹配分支，
 * `HS256` 只接受共享密钥、`ES256` 只接受公钥，其它算法直接拒绝）。
 *
 * ## 断言里带什么
 *
 * 路线图要求校验 `iss / aud / sub / iat / exp / jti` —— 这正是 JWT 的标准 claim 集，
 * `jose` 的 `jwtVerify` 已经会校验 `exp / nbf / aud / iss`，本模块补上 `jti` 的一次性语义。
 *
 * | claim | 含义 |
 * | --- | --- |
 * | `iss` | 签发方（固定 `eap-gateway`） |
 * | `aud` | 受众 = **目标外部 MCP 的 audience**（每个外部 MCP 独立） |
 * | `sub` | 调用者 userId |
 * | `iat` / `exp` | 签发时刻 / 过期时刻（**短时效**，默认 60 秒） |
 * | `jti` | 一次性 ID —— 防重放的依据 |
 * | `tenant_id` / `role` / `dept_id` / `dept_ids` / `sensitivity` | 调用者身份（替代明文 `__ctx`） |
 *
 * ## 防重放
 *
 * `jti` 的占用由**验证方**维护（路线图：「防重放状态由验证方维护」）。
 * 本仓提供两种实现：
 * - `MetadataStore.claimMcpAssertionJti()` —— 落 metadata store（PG / SQLite 两端同构），
 *   `expires_at` + **惰性清理**（写入时顺手删过期行，不需要定时任务）；
 * - 外部 MCP 若是第三方部署，用它自己的存储接 `McpAssertionReplayGuard` 接口即可。
 *
 * **不保存用户 bearer token**（路线图要求）：这里只签发平台自己的短时效断言。
 */
import { SignJWT, jwtVerify, errors, decodeProtectedHeader, exportJWK, importJWK, importPKCS8, importSPKI, type JWK } from 'jose';
import { createPrivateKey, createPublicKey, randomUUID } from 'node:crypto';
import { readPermittedFile, validateMasterKey } from './keys.js';
import { config } from './config.js';
import type { MetadataStore } from './store/metadata.js';
import {
  normalizeIdentityClaim,
  parseSensitivityLevel,
  type SensitivityLevel,
} from './types.js';

// ── 约定常量 ────────────────────────────────────────────────

/** 断言的签发方（固定值 —— 平台只有一个签发者）。 */
export const MCP_ASSERTION_ISSUER = 'eap-gateway';

/** 断言的默认时效（秒）—— **短时效**：断言只在一次工具调用的往返内有效。 */
export const MCP_ASSERTION_DEFAULT_TTL_SECONDS = 60;

/** 断言算法（默认 HS256；外部 MCP 可选 ES256）。 */
export type McpAssertionAlgorithm = 'HS256' | 'ES256';

/** 白名单内的断言算法；**不接受算法协商/none**（防止 alg=none / 算法混淆）。 */
export const MCP_ASSERTION_ALGORITHMS: readonly McpAssertionAlgorithm[] = ['HS256', 'ES256'];

/** 默认算法（向后兼容常量）。 */
export const MCP_ASSERTION_ALG = 'HS256';
export const MCP_ASSERTION_ALG_ES256 = 'ES256';

/**
 * 允许的**时钟偏移**（秒）—— 校验 `iat` / `exp` 时给的容差。
 *
 * ⚠ **签发侧、校验侧、DB-GPT Python 侧必须用同一个值** ——
 * 各写各的就会出现「同一枚断言一边能过、另一边过不了」这种最难查的分叉
 * （第三十三批复核实测：Python 侧拒「未来生效」，TS 侧当时**不拒**）。
 *
 * 60 秒足够覆盖同一台机器上的 NTP 漂移与容器间几秒的时钟差。
 */
export const MCP_ASSERTION_CLOCK_SKEW_SECONDS = 60;

/** 工具参数里携带断言的键名。 */
export const MCP_ASSERTION_PARAM = '__assertion';

/**
 * **内部 MCP 信任域**的 audience（门控契约 §3 第 10 条）。
 *
 * 内部 MCP（网关自带的 knowledge / chatbi / business）**共用一把密钥、一个 audience** ——
 * 它们本来就是**同一个信任域**（同一个部署、同一批运维）。
 *
 * 外部 MCP 则是**每个一把独立密钥 + 独立 audience**（跨信任域）✓。
 */
export const MCP_INTERNAL_ASSERTION_AUDIENCE = 'eap-internal-mcp';

/**
 * 内部服务（mcp-hub）向网关转发**真实调用者身份**时用的断言 audience。
 *
 * 与内部 MCP 断言共用同一份内部密钥，但 audience 不同 ⇒ 断言不能跨用途重放
 * （发给 MCP Server 的断言不能拿来冒充网关 actor，反之亦然）。
 */
export const GATEWAY_ACTOR_ASSERTION_AUDIENCE = 'eap-gateway';

/**
 * **启动守卫**：生产环境必须给内部 MCP 配断言密钥，否则**拒绝启动**。
 *
 * ## 为什么内部 MCP 也要这道门（门控契约 §3 第 10 条）
 *
 * 内部 MCP Server 监听 `0.0.0.0`（容器内必须如此，同网络容器按服务名互访）→
 * **同网络其它容器**都能连上它 → 而它以前**直接信任明文 `__ctx`** →
 * 伪造方**只要不写 `missing_attributes`** 就能冒充「已确认身份」，
 * 把部门、密级、写入限制一起绕开。
 *
 * ## 为什么是 **fail-closed**
 *
 * 与 `assertEgressProxyConfigured` 同一口径：生产形态**漏配** = 所有入站
 * 的身份校验**形同虚设** —— 那属于**不可接受**的安全缺口 → **拒绝启动**，
 * 而不是「打个警告继续跑」。
 *
 * @param env 环境名（`prod` / `production` / `staging` 才要求）。
 * @param keysConfigured 是否已配置内部断言密钥文件。
 * @throws 缺少密钥文件时抛错。
 */
export function assertInternalMcpAssertionConfigured(
  env: string = process.env.EAP_ENVIRONMENT ?? 'local',
  keysConfigured: boolean = Boolean(config.mcp.internalAssertionKeysFile.trim()),
): void {
  const isProd = /^(prod|production|staging)$/i.test(env);
  if (!isProd) return;
  if (!keysConfigured) {
    throw new Error(
      `EAP_ENVIRONMENT=${env} 要求给内部 MCP 配身份断言密钥（` +
        'MCP_INTERNAL_ASSERTION_KEYS_FILE），否则**同网络其它容器可以伪造身份**。' +
        '按门控契约 §3 第 10 条，内部 MCP 与外部 MCP 用同一套签名断言机制；' +
        '拒绝启动，避免「以为有身份校验、其实明文 `__ctx` 谁都能伪造」。',
    );
  }
}

// ── 类型 ────────────────────────────────────────────────────

/** 断言里承载的调用者身份（与平台 `Identity` 的对应字段同义）。 */
export interface McpAssertionIdentity {
  tenantId: string;
  userId: string;
  role: string;
  deptId: string;
  /** 多部门用户的完整部门范围（主部门已在 deptId 中）。 */
  deptIds: string[];
  sensitivity: SensitivityLevel;
  /** 未确认的身份属性；非空时下游必须按受限身份执行。缺省仅用于兼容正常身份的旧调用方。 */
  missingAttributes?: string[];
}

/**
 * 断言被拒绝的**原因类别**。
 *
 * 只暴露类别，不暴露断言内容（断言里含身份信息，不能进日志）。
 */
export type McpAssertionProblem =
  /** 根本没带断言。 */
  | 'missing'
  /** 格式不对（不是 JWT / 段数不对）。 */
  | 'malformed'
  /** 验签失败（签名不匹配 —— 含被篡改）。 */
  | 'bad_signature'
  /** audience 不匹配 —— 断言是给别的 MCP 签的。 */
  | 'wrong_audience'
  /** issuer 不匹配 —— 不是本平台签的。 */
  | 'wrong_issuer'
  /** 已过期。 */
  | 'expired'
  /** 还没到生效时间（`nbf`）。 */
  | 'not_yet_valid'
  /** `jti` 已被用过 —— **重放**。 */
  | 'replayed'
  /** 缺少必要 claim。 */
  | 'claim_missing'
  /** 断言 header 的 alg 不在白名单（HS256 / ES256）内。 */
  | 'unsupported_algorithm';

/** 断言校验失败时抛出的错误 —— **只带类别，不带断言内容**。 */
export class McpAssertionError extends Error {
  constructor(
    public readonly problem: McpAssertionProblem,
    message: string,
  ) {
    super(message);
    this.name = 'McpAssertionError';
  }
}

/**
 * 防重放守卫 —— 由**验证方**实现。
 *
 * `claim()` 必须是**原子**的：并发到达的同一 `jti` 只能有一个返回 `true`。
 */
export interface McpAssertionReplayGuard {
  /**
   * 原子占用 `jti`。
   *
   * @returns `true` = 首次使用；`false` = **已被用过（重放）**，调用方必须拒绝。
   */
  claim(audience: string, jti: string, expiresAt: number): Promise<boolean>;
}

/**
 * 用 metadata store 做防重放守卫。
 *
 * 落 `mcp_assertion_jti` 表（PG / SQLite 两端同构），
 * `expires_at` + **惰性清理**（写入时顺手删过期行，不需要定时任务）。
 *
 * **为什么不用 Redis**：防重放是**安全状态**，不是缓存 ——
 * Redis 不可用时如果选择「降级放行」，等于把重放防护直接关掉。
 * 落 metadata store 则不引入新的依赖面，Redis 挂了也不影响这条防线。
 */
export function storeReplayGuard(store: MetadataStore): McpAssertionReplayGuard {
  return {
    claim: (audience, jti, expiresAt) => store.claimMcpAssertionJti(audience, jti, expiresAt),
  };
}

// ── 签发 ────────────────────────────────────────────────────

export interface SignMcpAssertionOptions {
  /** 受众 —— 目标外部 MCP 的 audience。每个外部 MCP 独立。 */
  audience: string;
  /** HS256 共享密钥（**原始字符串**，不做任何规范化）。与 `privateKey` 二选一。 */
  secret?: string;
  /** ES256 私钥（PKCS8 PEM，P-256）。与 `secret` 二选一。 */
  privateKey?: string;
  /** ES256 可选 `kid`（写进 JWT header，供验证方选钥/轮换）。 */
  kid?: string;
  /** 时效（秒）。 */
  ttlSeconds?: number;
  /** 签发方，默认 `eap-gateway`。 */
  issuer?: string;
  /** 当前时刻（毫秒）—— 可注入，便于测试过期。 */
  now?: number;
}

/**
 * 签发一条 MCP 身份断言。
 *
 * **每次调用产生一个全新的 `jti`** —— 这是防重放的前提，
 * 所以**不要**缓存签发结果复用。
 */
export async function signMcpAssertion(
  identity: McpAssertionIdentity,
  options: SignMcpAssertionOptions,
): Promise<string> {
  const hasSecret = typeof options.secret === 'string' && options.secret.length > 0;
  const hasPrivateKey = typeof options.privateKey === 'string' && options.privateKey.length > 0;
  if (hasSecret === hasPrivateKey) {
    throw new Error(
      hasSecret
        ? '签发 MCP 断言失败：secret 与 privateKey 只能二选一'
        : '签发 MCP 断言失败：缺少共享密钥或 ES256 私钥',
    );
  }
  if (!options.audience) throw new Error('签发 MCP 断言失败：缺少 audience');
  const now = options.now ?? Date.now();
  const ttl = options.ttlSeconds ?? MCP_ASSERTION_DEFAULT_TTL_SECONDS;

  const jwt = new SignJWT({
    tenant_id: identity.tenantId,
    role: identity.role,
    dept_id: identity.deptId,
    dept_ids: identity.deptIds,
    sensitivity: identity.sensitivity,
    missing_attributes: identity.missingAttributes ?? [],
  })
    .setSubject(identity.userId)
    .setIssuer(options.issuer ?? MCP_ASSERTION_ISSUER)
    .setAudience(options.audience)
    .setJti(randomUUID())
    .setIssuedAt(Math.floor(now / 1000))
    .setExpirationTime(Math.floor(now / 1000) + ttl);

  if (hasPrivateKey) {
    const privateKey = await importPKCS8(options.privateKey!, 'ES256');
    return jwt
      .setProtectedHeader({ alg: MCP_ASSERTION_ALG_ES256, typ: 'JWT', ...(options.kid ? { kid: options.kid } : {}) })
      .sign(privateKey);
  }
  return jwt
    .setProtectedHeader({ alg: MCP_ASSERTION_ALG, typ: 'JWT' })
    .sign(new TextEncoder().encode(options.secret!));
}

// ── 校验 ────────────────────────────────────────────────────

export interface VerifyMcpAssertionOptions {
  /** 期望的 audience —— **必须**与签发时一致。 */
  audience: string;
  /** HS256 共享密钥（单把的便捷写法）。 */
  secret?: string;
  /**
   * HS256 共享密钥（**多把**）—— **任一把**验过即可。
   *
   * ## 为什么需要多把
   *
   * 密钥**轮换窗口**内，旧的断言（TTL 未到）还要能验过 ⇒ 验证方得**同时**持有
   * 新旧两把。多网关副本共用同一把外部密钥时，**每个副本都得有两把** ——
   * 否则轮换的瞬间会出现「A 副本签的、B 副本验不过」的随机失败。
   *
   * ⚠ 与 `secret` **并存**时两把都有效（不是「哪个为准」）⇒ 不存在两套真相。
   */
  secrets?: string[];
  /** ES256 验证公钥（PEM SPKI，单把便捷写法）。 */
  publicKey?: string;
  /** ES256 验证公钥（**多把**）—— 轮换窗口内任一把验过即可。 */
  publicKeys?: string[];
  /** ES256 公钥集（JWKS，静态传入或由 `/.well-known/jwks.json` 拉取）；按 header `kid`/alg 匹配。 */
  jwks?: { keys?: unknown[] };
  /** 期望的签发方，默认 `eap-gateway`。 */
  issuer?: string;
  /** 当前时刻（毫秒）—— 可注入，便于测试过期。 */
  now?: number;
  /**
   * 防重放守卫 —— 给了就做 `jti` 一次性校验。
   * **不给就等于不防重放**，调用方必须自己知道这件事。
   */
  replayGuard?: McpAssertionReplayGuard;
}

/**
 * 校验一条 MCP 身份断言，**通过则返回其中的身份**。
 *
 * 失败一律抛 `McpAssertionError`（带原因类别）——
 * **绝不返回「部分可信」的结果**：身份断言要么整体成立，要么整体不成立。
 */
export async function verifyMcpAssertion(
  token: string | undefined | null,
  options: VerifyMcpAssertionOptions,
): Promise<McpAssertionIdentity> {
  if (!token || typeof token !== 'string') {
    throw new McpAssertionError('missing', '缺少 MCP 身份断言');
  }
  const secrets = [...(options.secrets ?? []), ...(options.secret ? [options.secret] : [])];
  const publicKeys = [...(options.publicKeys ?? []), ...(options.publicKey ? [options.publicKey] : [])];
  const hasJwksKeys = Array.isArray(options.jwks?.keys) && options.jwks!.keys.length > 0;
  if (secrets.length === 0 && publicKeys.length === 0 && !hasJwksKeys) {
    throw new McpAssertionError(
      'bad_signature',
      'MCP 断言校验失败：未配置共享密钥（HS256）或公钥（ES256）',
    );
  }
  if (!options.audience) {
    throw new McpAssertionError('wrong_audience', 'MCP 断言校验失败：未配置 audience');
  }
  if (token.split('.').length !== 3) {
    throw new McpAssertionError('malformed', 'MCP 断言格式不对');
  }

  const now = options.now ?? Date.now();
  let payload: Record<string, unknown> | undefined;
  let lastError: unknown;

  // —— 按 token header 的 alg 走唯一匹配分支（**不做算法协商/混淆**）：
  //    HS256 只能用共享密钥验、ES256 只能用公钥验，其它 alg 直接拒绝。
  let headerAlg: string;
  let headerKid: string | undefined;
  try {
    const header = decodeProtectedHeader(token);
    headerAlg = String(header.alg ?? '');
    headerKid = typeof header.kid === 'string' && header.kid.length > 0 ? header.kid : undefined;
  } catch {
    throw new McpAssertionError('malformed', 'MCP 断言格式不对');
  }
  if (headerAlg === MCP_ASSERTION_ALG) {
    if (secrets.length === 0) {
      throw new McpAssertionError('bad_signature', 'MCP 断言校验失败：未配置共享密钥');
    }
    // —— **逐把试**：任一把验过即可（密钥轮换窗口内，旧断言仍要能验过）。
    for (const secret of secrets) {
      try {
        const verified = await jwtVerify(token, new TextEncoder().encode(secret), {
          algorithms: [MCP_ASSERTION_ALG],
          issuer: options.issuer ?? MCP_ASSERTION_ISSUER,
          audience: options.audience,
          currentDate: new Date(now),
        });
        payload = verified.payload as Record<string, unknown>;
        lastError = undefined;
        break;
      } catch (err) {
        lastError = err;
      }
    }
  } else if (headerAlg === MCP_ASSERTION_ALG_ES256) {
    const jwksKeys = Array.isArray(options.jwks?.keys) ? options.jwks!.keys : [];
    if (publicKeys.length === 0 && jwksKeys.length === 0) {
      throw new McpAssertionError('bad_signature', 'MCP 断言校验失败：未配置 ES256 公钥');
    }
    for (const pem of publicKeys) {
      try {
        const key = await importSPKI(pem, MCP_ASSERTION_ALG_ES256);
        const verified = await jwtVerify(token, key, {
          algorithms: [MCP_ASSERTION_ALG_ES256],
          issuer: options.issuer ?? MCP_ASSERTION_ISSUER,
          audience: options.audience,
          currentDate: new Date(now),
        });
        payload = verified.payload as Record<string, unknown>;
        lastError = undefined;
        break;
      } catch (err) {
        lastError = err;
      }
    }
    if (!payload) {
      for (const raw of jwksKeys) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const jwk = raw as Record<string, unknown>;
        if (jwk.kty !== 'EC') continue;
        if (typeof jwk.alg === 'string' && jwk.alg !== MCP_ASSERTION_ALG_ES256) continue;
        if (headerKid && jwk.kid !== headerKid) continue;
        try {
          const key = await importJWK(jwk as unknown as JWK, MCP_ASSERTION_ALG_ES256);
          const verified = await jwtVerify(token, key, {
            algorithms: [MCP_ASSERTION_ALG_ES256],
            issuer: options.issuer ?? MCP_ASSERTION_ISSUER,
            audience: options.audience,
            currentDate: new Date(now),
          });
          payload = verified.payload as Record<string, unknown>;
          lastError = undefined;
          break;
        } catch (err) {
          lastError = err;
        }
      }
    }
    if (!payload && !lastError) {
      throw new McpAssertionError('bad_signature', 'MCP 断言校验失败：JWKS 未提供匹配的 ES256 公钥');
    }
  } else {
    throw new McpAssertionError(
      'unsupported_algorithm',
      `不支持的 MCP 断言算法：${headerAlg || '(空)'}（只允许 HS256 / ES256）`,
    );
  }
  // —— 一把都没验过（循环至少跑过一次）⇒ 报**最后一次**的错误。
  if (!payload) throw toAssertionError(lastError);

  // —— 必要的时间与一次性声明：jwtVerify 默认只在 claim 存在时校验，
  //    不能因为缺省就接受一条没有有效期或无法防重放的断言。
  const expiresAt = payload.exp;
  const issuedAt = payload.iat;
  if (
    typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) ||
    typeof issuedAt !== 'number' || !Number.isFinite(issuedAt) ||
    issuedAt > expiresAt
  ) {
    throw new McpAssertionError('claim_missing', 'MCP 断言缺少有效的 iat / exp claim');
  }

  // —— 「未来生效」也要拒：`iat` 明显晚于当前时间 ⇒ 这条断言还不该被接受。
  //    允许的时钟偏移与签发侧、DB-GPT Python 侧**同一个常量**
  //    （`MCP_ASSERTION_CLOCK_SKEW_SECONDS`）—— 各写各的就会出现两侧口径分叉。
  const nowSeconds = Math.floor(now / 1000);
  if (issuedAt > nowSeconds + MCP_ASSERTION_CLOCK_SKEW_SECONDS) {
    throw new McpAssertionError('not_yet_valid', 'MCP 断言尚未生效（iat 在未来）');
  }

  // ── jti 一次性语义 ──
  const jti = typeof payload.jti === 'string' ? payload.jti : '';
  if (!jti) {
    throw new McpAssertionError('claim_missing', 'MCP 断言缺少 jti');
  }
  if (options.replayGuard) {
    const claimed = await options.replayGuard.claim(options.audience, jti, expiresAt * 1000);
    if (!claimed) {
      throw new McpAssertionError('replayed', 'MCP 断言已被使用过（重放）');
    }
  }

  return identityFromAssertionPayload(payload);
}

/** 把 jose 的异常映射成**原因类别**（不暴露断言内容）。 */
function toAssertionError(err: unknown): McpAssertionError {
  if (err instanceof McpAssertionError) return err;
  if (err instanceof errors.JWTExpired) {
    return new McpAssertionError('expired', 'MCP 断言已过期');
  }
  if (err instanceof errors.JWTClaimValidationFailed) {
    if (err.claim === 'aud') {
      return new McpAssertionError('wrong_audience', 'MCP 断言的 audience 与本 MCP 不匹配');
    }
    if (err.claim === 'iss') {
      return new McpAssertionError('wrong_issuer', 'MCP 断言的签发方不匹配');
    }
    if (err.claim === 'nbf') {
      return new McpAssertionError('not_yet_valid', 'MCP 断言尚未生效');
    }
    return new McpAssertionError('claim_missing', `MCP 断言的 ${err.claim} claim 校验失败`);
  }
  if (err instanceof errors.JWSSignatureVerificationFailed) {
    return new McpAssertionError('bad_signature', 'MCP 断言验签失败');
  }
  if (err instanceof errors.JWTInvalid) {
    return new McpAssertionError('malformed', 'MCP 断言格式不对');
  }
  return new McpAssertionError('malformed', 'MCP 断言校验失败');
}

/**
 * 从已验签的 payload 还原身份。
 *
 * **缺字段一律失败**（`claim_missing`），不做「宽松兜底」——
 * 兜底成宽松身份等于让一个残缺断言获得合法身份。
 */
export function identityFromAssertionPayload(payload: Record<string, unknown>): McpAssertionIdentity {
  const tenantId = normalizeIdentityClaim(payload.tenant_id) ?? '';
  const sub = normalizeIdentityClaim(payload.sub);
  const role = normalizeIdentityClaim(payload.role);
  const rawDeptId = payload.dept_id;
  const sensitivity = parseSensitivityLevel(payload.sensitivity);
  if (!sub || !role || typeof rawDeptId !== 'string' || !sensitivity) {
    throw new McpAssertionError('claim_missing', 'MCP 断言缺少必要的身份 claim 或字段格式无效');
  }
  const rawDeptIds = payload.dept_ids;
  const deptIds = Array.isArray(rawDeptIds)
    ? rawDeptIds.map(normalizeIdentityClaim).filter((value): value is string => !!value)
    : [];
  const rawMissingAttributes = payload.missing_attributes;
  if (
    !Array.isArray(rawMissingAttributes) ||
    rawMissingAttributes.some((value) => typeof value !== 'string' || value.length === 0)
  ) {
    throw new McpAssertionError('claim_missing', 'MCP 断言缺少有效的 missing_attributes claim');
  }
  const missingAttributes = [...new Set(rawMissingAttributes as string[])];
  const deptId = normalizeIdentityClaim(rawDeptId) ?? '';
  if (!deptId && !missingAttributes.includes('dept_id')) {
    throw new McpAssertionError('claim_missing', 'MCP 断言的空部门没有对应的受限标记');
  }
  // ⚠ Batch 2 / C6：**空租户**与空部门同款处理 ——
  // 「没有租户归属」是一个**受限状态**，不是断言损坏。
  //
  // 原来这里把空租户一律当 `claim_missing` 拒掉 ⇒ 多租户模式下
  // 「租户未确认」的用户调 MCP 会收到一句「断言缺少必要的 claim」，
  // 真实原因（用户没归租户）被埋掉了。
  //
  // 现在：空租户**必须**带 `tenant_id` 受限标记才允许 ——
  // 带标记 ⇒ 服务端原样还原成受限身份（检索读不到任何租户的数据，写入被拦）；
  // 不带标记 ⇒ 仍然拒绝（那是伪造：声明空租户却不承认它未确认）。
  if (!tenantId && !missingAttributes.includes('tenant_id')) {
    throw new McpAssertionError('claim_missing', 'MCP 断言的空租户没有对应的受限标记');
  }
  return {
    tenantId,
    userId: sub,
    role,
    deptId,
    deptIds: [...new Set([...(deptId ? [deptId] : []), ...deptIds])],
    sensitivity,
    missingAttributes,
  };
}

/** 把身份还原成工具参数里 `__ctx` 的形态（供**已校验**后的服务端覆盖使用）。 */
export function ctxFromAssertionIdentity(identity: McpAssertionIdentity): {
  tenant_id: string;
  user_id: string;
  role: string;
  dept_id: string;
  dept_ids: string[];
  sensitivity: SensitivityLevel;
  missing_attributes: string[];
} {
  return {
    tenant_id: identity.tenantId,
    user_id: identity.userId,
    role: identity.role,
    dept_id: identity.deptId,
    dept_ids: identity.deptIds,
    sensitivity: identity.sensitivity,
    missing_attributes: identity.missingAttributes ?? [],
  };
}

// ── 外部 MCP 的信任分级与密钥装载 ────────────────────────────

/** MCP Server 的信任级别。 */
export type McpTrustLevel =
  /** 内部可信域 —— 明文 `__ctx`（保持现状，不回归）。 */
  | 'internal'
  /** 外部 —— **只收签名断言**，收不到明文 `__ctx`。 */
  | 'external';

/** 一个外部 MCP 的完整装配结果。 */
export interface ExternalMcpConfig {
  id: string;
  url: string;
  /** 受众 —— 每个外部 MCP 独立，必须与断言里的 `aud` 一致。 */
  audience: string;
  /** 断言算法：HS256（默认，共享密钥）或 ES256（私钥在网关、公钥给外部 MCP）。 */
  algorithm: McpAssertionAlgorithm;
  /**
   * HS256 共享密钥（**一把或多把**）。
   *
   * **第一把是当前签发用的**；其余是**密钥轮换窗口**内仍可验签的旧把 ——
   * 多网关副本共用同一把外部密钥时，轮换瞬间新旧副本各签各的，
   * 对方**必须**还能验过旧的那把。ES256 时为空数组。
   */
  secrets: string[];
  /** ES256 签发私钥（PKCS8 PEM）；HS256 时缺省。 */
  privateKey?: string;
  /** ES256 可选 `kid`（写进 JWT header）。 */
  kid?: string;
  /** 允许的主机白名单（连接前再查一次）。 */
  allowedHosts: string[];
}

/** 密钥文件里单个外部 MCP 的解析结果（HS256 共享密钥 或 ES256 私钥）。 */
export interface AssertionKeyEntry {
  algorithm: McpAssertionAlgorithm;
  /** HS256 共享密钥（第一把签发、全部验签）；ES256 时为空。 */
  secrets: string[];
  /** ES256 私钥（PKCS8 PEM）；HS256 时缺省。 */
  privateKey?: string;
  kid?: string;
}

/** 从 ES256 私钥派生公钥（SPKI PEM）—— 分发给外部 MCP 用于验签；不打印私钥。 */
export function publicKeyFromPrivateKey(privateKeyPem: string): string {
  const privateKey = createPrivateKey(privateKeyPem);
  if (privateKey.asymmetricKeyType !== 'ec') {
    throw new Error('ES256 私钥必须是 EC（P-256）密钥');
  }
  return createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString();
}

/**
 * 把若干 ES256 断言密钥条目构建成标准 JWKS（只导出公钥 JWK；HS256 条目跳过）。
 * 默认 `kid` 用条目 id；显式配置了 `kid` 则优先用它（与 JWT header 的 kid 对应）。
 */
export async function buildAssertionJwks(
  entries: ReadonlyArray<{ id: string; entry: AssertionKeyEntry }>,
): Promise<{ keys: Array<Record<string, unknown>> }> {
  const keys: Array<Record<string, unknown>> = [];
  for (const { id, entry } of entries) {
    if (entry.algorithm !== 'ES256' || !entry.privateKey) continue;
    const publicPem = publicKeyFromPrivateKey(entry.privateKey);
    const publicKey = await importSPKI(publicPem, MCP_ASSERTION_ALG_ES256);
    const jwk = await exportJWK(publicKey);
    keys.push({
      ...jwk,
      use: 'sig',
      alg: MCP_ASSERTION_ALG_ES256,
      kid: entry.kid ?? id,
    });
  }
  return { keys };
}

/** 外部 MCP 装配失败的原因类别。 */
export type ExternalMcpProblem =
  /** 主机不在白名单里。 */
  | 'host_not_allowed'
  /** 外部 MCP 必须用 https（环回地址除外 —— 本机实测用）。 */
  | 'insecure_scheme'
  /** URL 解析不了。 */
  | 'invalid_url'
  /** 没有配断言密钥。 */
  | 'missing_assertion_key'
  /** 断言密钥文件读不了 / 权限不对 / 内容不对。 */
  | 'assertion_keys_unreadable'
  /** 同一个 serverId 被配了两次。 */
  | 'duplicate_server_id'
  /** 外部与内部的 serverId 撞了。 */
  | 'conflicts_with_internal';

/** 外部 MCP 装配失败的结果。 */
export interface ExternalMcpFailure {
  ok: false;
  problem: ExternalMcpProblem;
  /** 面向人的说明（**不含密钥**）。 */
  message: string;
}

/**
 * 读外部 MCP 的断言密钥文件。
 *
 * 文件内容是 JSON：`{ "<serverId>": "<共享密钥>", ... }`。
 *
 * 三条纪律与凭证主密钥一致：
 * 1. 权限必须 **0600**；
 * 2. **一个字节都不改** —— 密钥值原样使用，不 trim；
 * 3. **只从文件读**，不接受环境变量明文。
 *
 * 每个密钥值都要过形态校验（长度 / 首尾空白 / 不可见字符）——
 * 复用 C3 的 `validateMasterKey`，不重复实现校验逻辑。
 */
export function readExternalAssertionKeys(path: string): {
  ok: true;
  keys: Map<string, string[]>;
  entries: Map<string, AssertionKeyEntry>;
} | ExternalMcpFailure {
  return readAssertionKeys(path, '外部 MCP');
}

/**
 * 读断言密钥文件（**外部 / 内部共用**）。
 *
 * @param label 出错信息里的域名字样（外部 / 内部）。
 */
export function readAssertionKeys(
  path: string,
  label: string,
): { ok: true; keys: Map<string, string[]>; entries: Map<string, AssertionKeyEntry> } | ExternalMcpFailure {
  const read = readPermittedFile(path);
  if (!read.ok) {
    return {
      ok: false,
      problem: 'assertion_keys_unreadable',
      message: `${label} 断言密钥文件不可用：${read.message}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.key);
  } catch {
    return {
      ok: false,
      problem: 'assertion_keys_unreadable',
      message: `${label} 断言密钥文件不是合法 JSON：${path}`,
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      problem: 'assertion_keys_unreadable',
      message: `${label} 断言密钥文件必须是 { serverId: 密钥 } 形式：${path}`,
    };
  }
  const keys = new Map<string, string[]>();
  const entries = new Map<string, AssertionKeyEntry>();
  for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
    // —— ES256 对象形式：`{ "alg": "ES256", "privateKey": "<PKCS8 PEM>", "kid"?: "..." }`；
    //    HS256 老格式（字符串 / 字符串数组）逐字兼容。
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const objectValue = value as Record<string, unknown>;
      if (objectValue.alg !== 'ES256') {
        return {
          ok: false,
          problem: 'assertion_keys_unreadable',
          message: `${label} 断言密钥 ${id} 的对象格式只支持 alg=ES256（HS256 请继续用字符串或字符串数组）`,
        };
      }
      const privateKey = objectValue.privateKey;
      if (typeof privateKey !== 'string' || privateKey.length === 0) {
        return {
          ok: false,
          problem: 'assertion_keys_unreadable',
          message: `${label} 断言密钥 ${id} 的 alg=ES256 需要非空 privateKey（PKCS8 PEM）`,
        };
      }
      if (
        objectValue.kid !== undefined &&
        (typeof objectValue.kid !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(objectValue.kid))
      ) {
        return {
          ok: false,
          problem: 'assertion_keys_unreadable',
          message: `${label} 断言密钥 ${id} 的 kid 必须是 1–64 位字母数字/._-`,
        };
      }
      try {
        const key = createPrivateKey(privateKey);
        if (key.asymmetricKeyType !== 'ec') {
          return {
            ok: false,
            problem: 'assertion_keys_unreadable',
            message: `${label} 断言密钥 ${id} 必须是 EC（P-256）私钥`,
          };
        }
        const curve = key.asymmetricKeyDetails?.namedCurve;
        if (curve && !['prime256v1', 'P-256', 'secp256r1'].includes(curve)) {
          return {
            ok: false,
            problem: 'assertion_keys_unreadable',
            message: `${label} 断言密钥 ${id} 的曲线必须是 P-256`,
          };
        }
      } catch {
        return {
          ok: false,
          problem: 'assertion_keys_unreadable',
          message: `${label} 断言密钥 ${id} 的 privateKey 不是合法的 PKCS8 PEM`,
        };
      }
      entries.set(id, {
        algorithm: 'ES256',
        secrets: [],
        privateKey,
        ...(typeof objectValue.kid === 'string' ? { kid: objectValue.kid } : {}),
      });
      continue;
    }
    // —— 值可以是**一把**（字符串）或**多把**（数组）。
    //
    //    多把的用途是**密钥轮换窗口**：多网关副本共用同一把外部密钥时，
    //    轮换瞬间会让**新旧两个副本各签各的** —— 若只有一把，
    //    另一个副本签的断言就**验不过**（随机失败）。
    //    ⇒ 数组**第一把是当前签发用的**，其余是**轮换窗口内仍可验签**的旧把。
    //
    //    ⚠ 向后兼容：老格式（字符串）**逐字不变**。
    const values: string[] = Array.isArray(value)
      ? (value as unknown[]).filter((v): v is string => typeof v === 'string')
      : typeof value === 'string'
        ? [value]
        : [];
    if (values.length === 0) {
      return {
        ok: false,
        problem: 'assertion_keys_unreadable',
        message: `${label} 断言密钥 ${id} 不是字符串、非空字符串数组或 { alg: "ES256", privateKey } 对象`,
      };
    }
    if (Array.isArray(value) && values.length !== (value as unknown[]).length) {
      return {
        ok: false,
        problem: 'assertion_keys_unreadable',
        message: `${label} 断言密钥 ${id} 的数组里有非字符串元素`,
      };
    }
    for (const one of values) {
      // 复用凭证主密钥的形态校验 —— 不重复实现「什么算合格密钥」。
      const validation = validateMasterKey(one);
      if (!validation.ok) {
        return {
          ok: false,
          problem: 'assertion_keys_unreadable',
          message: `${label} 断言密钥 ${id} 形态不合格：${validation.message}`,
        };
      }
    }
    keys.set(id, values);
    entries.set(id, { algorithm: 'HS256', secrets: values });
  }
  return { ok: true, keys, entries };
}

/**
 * 解析**内部 MCP 的断言密钥**（门控契约 §3 第 10 条）。
 *
 * ## 为什么是**单一实现**
 *
 * 网关（签发侧）与 MCP Hub（校验侧）都要读**同一把**密钥 ——
 * 两边各写一份判读逻辑，迟早会漂移（一边改了错误文案、另一边没改，
 * 或者更糟：一边放宽了形态校验、另一边还收紧着）。
 * 所以判读逻辑放在**平台层**，两边共用。
 *
 * ## 失败口径
 *
 * **配了却读不了 / 缺条目 → 明确失败**，绝不静默回落到明文 `__ctx` ——
 * 那正是这条缺口要堵的东西（静默回落 = 以为有身份校验、其实谁都能伪造）。
 *
 * @param path 密钥文件路径（JSON：`{ "<audience>": "<密钥>" }`，权限 0600）。
 */
export function resolveInternalAssertionSecret(
  path: string,
  audience: string = MCP_INTERNAL_ASSERTION_AUDIENCE,
):
  | {
    ok: true;
    secrets: string[];
    audience: string;
    algorithm: McpAssertionAlgorithm;
    privateKey?: string;
    kid?: string;
    publicKeys: string[];
  }
  | { ok: false; message: string } {
  const trimmed = path.trim();
  if (!trimmed) {
    return { ok: false, message: '未配置内部 MCP 断言密钥文件路径' };
  }
  const keys = readAssertionKeys(trimmed, '内部 MCP');
  if (!keys.ok) return { ok: false, message: keys.message };
  const entry = keys.entries.get(audience);
  if (!entry || (entry.secrets.length === 0 && !entry.privateKey)) {
    return {
      ok: false,
      message: `内部 MCP 断言密钥文件缺少条目「${audience}」：${trimmed}`,
    };
  }
  if (entry.algorithm === 'ES256') {
    let publicKey: string;
    try {
      publicKey = publicKeyFromPrivateKey(entry.privateKey!);
    } catch {
      return { ok: false, message: `内部 MCP 断言密钥条目「${audience}」的 ES256 私钥不可用` };
    }
    return {
      ok: true,
      secrets: [],
      audience,
      algorithm: 'ES256',
      privateKey: entry.privateKey,
      ...(entry.kid ? { kid: entry.kid } : {}),
      // 内部网关与 MCP Hub 共用同一份密钥文件（既有信任域）；验证侧由私钥派生公钥。
      publicKeys: [publicKey],
    };
  }
  return {
    ok: true,
    secrets: entry.secrets,
    audience,
    algorithm: 'HS256',
    publicKeys: [],
  };
}

/**
 * 主机是否在白名单里。
 *
 * 口径与出网白名单一致：**精确匹配或点分隔后缀**。
 * 故意不做「包含即匹配」—— 否则 `evil-mcp.example.com` 能靠后缀混过白名单。
 */
export function isExternalMcpHostAllowed(hostname: string, allowedHosts: readonly string[]): boolean {
  return allowedHosts.some((allowed) => hostname === allowed || hostname.endsWith('.' + allowed));
}

/**
 * 目标地址校验失败时抛出的错误 —— 带**原因类别**。
 */
export class ExternalMcpTargetError extends Error {
  constructor(
    public readonly problem: 'invalid_url' | 'insecure_scheme' | 'host_not_allowed',
    message: string,
  ) {
    super(message);
    this.name = 'ExternalMcpTargetError';
  }
}

/**
 * 校验「外部 MCP 的目标地址」—— **连接前**必须过这一关。
 *
 * 两条硬要求：
 * 1. **https**（环回地址例外 —— 只为本机实测）；
 * 2. 主机在白名单里（**精确匹配或点分隔后缀**）。
 *
 * 装配层与连接层各调一次 —— 只在启动时查的话，
 * 运行期被改掉配置的实例仍能连出去。
 */
export function assertExternalMcpTargetAllowed(
  url: string,
  allowedHosts: readonly string[],
  opts: { allowLoopbackHttp?: boolean; serverId?: string } = {},
): void {
  const label = opts.serverId ? `外部 MCP ${opts.serverId}` : '外部 MCP';
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ExternalMcpTargetError('invalid_url', `${label} 的地址无法解析：${url}`);
  }
  const isLoopback =
    parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1';
  if (
    parsed.protocol !== 'https:' &&
    !(opts.allowLoopbackHttp && isLoopback && parsed.protocol === 'http:')
  ) {
    throw new ExternalMcpTargetError('insecure_scheme', `${label} 必须使用 https（当前 ${parsed.protocol}）`);
  }
  if (!isExternalMcpHostAllowed(parsed.hostname, allowedHosts)) {
    throw new ExternalMcpTargetError(
      'host_not_allowed',
      `${label} 的主机不在白名单里：${parsed.hostname}`,
    );
  }
}

/**
 * 装配外部 MCP 列表。
 *
 * **任一项不合格就整体失败**（返回第一个问题）——
 * 半配置（有的配了密钥、有的没配）比全不配更危险：
 * 全不配时外部 MCP 根本不会被调用，半配置时会出现「有的走断言、有的走明文」。
 */export function resolveExternalMcpServers(input: {
  /** `serverId=url` 列表。 */
  specs: readonly string[];
  /** 内部 serverId 列表（用于查冲突）。 */
  internalIds: readonly string[];
  /** 断言密钥（HS256 兼容入参；每个 serverId 一组，第一把签发、其余验签）。 */
  keys: ReadonlyMap<string, string[]>;
  /** 解析后的密钥条目（可含 ES256 私钥）；给了优先于 `keys`。 */
  entries?: ReadonlyMap<string, AssertionKeyEntry>;
  /** 允许的主机白名单。 */
  allowedHosts: readonly string[];
  /** 是否允许环回地址用 http（本地实测用；生产不允许）。 */
  allowLoopbackHttp?: boolean;
}): { ok: true; servers: ExternalMcpConfig[] } | ExternalMcpFailure {
  const seen = new Set<string>();
  const servers: ExternalMcpConfig[] = [];

  for (const spec of input.specs) {
    const idx = spec.indexOf('=');
    if (idx <= 0) {
      return {
        ok: false,
        problem: 'invalid_url',
        message: `外部 MCP 配置格式不对（应为 serverId=url）：${spec}`,
      };
    }
    const id = spec.slice(0, idx).trim();
    const url = spec.slice(idx + 1).trim();
    if (!id || !url) {
      return {
        ok: false,
        problem: 'invalid_url',
        message: `外部 MCP 配置格式不对（应为 serverId=url）：${spec}`,
      };
    }
    if (seen.has(id)) {
      return { ok: false, problem: 'duplicate_server_id', message: `外部 MCP 重复配置：${id}` };
    }
    seen.add(id);
    if (input.internalIds.includes(id)) {
      return {
        ok: false,
        problem: 'conflicts_with_internal',
        message: `外部 MCP ${id} 与内部 MCP 同名 —— 身份契约会冲突`,
      };
    }

    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { ok: false, problem: 'invalid_url', message: `外部 MCP ${id} 的地址无法解析：${url}` };
    }

    try {
      assertExternalMcpTargetAllowed(url, input.allowedHosts, {
        allowLoopbackHttp: input.allowLoopbackHttp,
        serverId: id,
      });
    } catch (err) {
      if (err instanceof ExternalMcpTargetError) {
        return { ok: false, problem: err.problem, message: err.message };
      }
      throw err;
    }

    const entry: AssertionKeyEntry | undefined = input.entries?.get(id)
      ?? (() => {
        const secrets = input.keys.get(id);
        return secrets && secrets.length > 0
          ? { algorithm: 'HS256' as const, secrets: [...secrets] }
          : undefined;
      })();
    if (!entry || (entry.secrets.length === 0 && !entry.privateKey)) {
      return {
        ok: false,
        problem: 'missing_assertion_key',
        message: `外部 MCP ${id} 没有配断言密钥`,
      };
    }
    if (entry.algorithm === 'ES256' && !entry.privateKey) {
      return {
        ok: false,
        problem: 'missing_assertion_key',
        message: `外部 MCP ${id} 配了 ES256 但缺少 privateKey`,
      };
    }

    servers.push({
      id,
      url,
      audience: id,
      algorithm: entry.algorithm,
      secrets: [...entry.secrets],
      ...(entry.privateKey ? { privateKey: entry.privateKey } : {}),
      ...(entry.kid ? { kid: entry.kid } : {}),
      allowedHosts: [...input.allowedHosts],
    });
  }

  return { ok: true, servers };
}
