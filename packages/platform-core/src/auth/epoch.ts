/**
 * **撤权 epoch 的判定逻辑**（Batch 2 / C5 阶段一）。
 *
 * ## 要解决什么
 *
 * `docs/security.md` 的已知缺口：
 * > 「编辑、停用和重置密码会尝试注销目标用户的现有会话，
 * > **已签发 access token 仍可能在剩余有效期内使用**。」
 *
 * 服务端只验签、不看「用户当前状态」，
 * 所以被停用 / 改密 / 降权的用户，手里的令牌在有效期内照样能用。
 *
 * ## 权威源与判定口径
 *
 * **权威源 = 平台库**（`auth_epochs` 表）。理由（都有据可查）：
 *
 * | 候选 | 为什么不选 |
 * | --- | --- |
 * | Redis | 缓存层按 `AGENTS.md` §1.3 属「**可降级**」级 —— 可降级的依赖不能当权威源 |
 * | Keycloak 用户自定义属性 | 人工在后台可随手改，**不保证原子单调递增**；且令牌要带上它就得让 Keycloak 知道平台的值，每次递增都要跨系统写 |
 * | 平台库 | 支持原子递增；是「必须成功」级依赖；不依赖任何外部系统 |
 *
 * **判定用标准 `iat`，不用自定义 claim**：
 * 令牌里带 `iat`（签发时间，秒）与权威源里的 `revoked_at`（最后一次撤权时间，毫秒）比对，
 * 「签发时间不晚于撤权时间」即判为已撤权。
 *
 * 为什么不额外要求令牌带 `epoch` 字段：
 * 那样做需要 Keycloak 把平台的值写进用户属性、再映射进令牌 ——
 * **每撤权一次就要跨系统写一次**，且 Keycloak 侧的值仍可被人工绕过。
 * `iat` 是所有 OIDC 令牌都有的标准字段，**零 issuer 耦合**。
 * `epoch` 仍然保留在权威源里：它是**单调计数器**，
 * 用于「同一用户多次撤权」的顺序保证与审计，不参与判定。
 *
 * ## 保守性
 *
 * 判定一律取**保守侧**：
 * - `iat` 缺失 → **拒绝**（不知道令牌有多老，不能放行）；
 * - `iat` 的秒级精度 → `iat * 1000 <= revoked_at` 即拒绝，
 *   也就是**与撤权发生在同一秒签发的令牌也会被拒**（宁可多拒一次，不要放过）；
 * - 权威源里**没有该用户的行** → 放行（从未撤权过，没有可撤销的东西）；
 * - 权威源读取失败 → 由调用方 **fail-closed**（见 `AuthService.verify`）。
 */

/** 权威源里一个用户的撤权状态。 */
export interface AuthEpochState {
  /** 单调递增的撤权版本号；每次撤权 +1。 */
  epoch: number;
  /** 最后一次撤权的时间（毫秒时间戳）；0 表示从未撤权。 */
  revokedAt: number;
}

/** 令牌里与「有多老」有关的事实。 */
export interface TokenEpochFacts {
  /** 令牌的 `iat`（秒）。缺失表示令牌没有签发时间。 */
  issuedAt?: number;
  /** 令牌里自带的 `epoch` 声明（平台自签令牌可用；Keycloak 令牌通常没有）。 */
  tokenEpoch?: number;
}

/** 拒绝原因 —— 每一种都要能说清「凭什么拒」。 */
export type EpochRejectionReason =
  /** 令牌自带的 epoch 低于权威源的当前 epoch。 */
  | 'stale_epoch'
  /** 令牌的签发时间不晚于最后一次撤权时间。 */
  | 'issued_before_revocation'
  /** 令牌没有签发时间 —— 无法判断新旧，按 fail-closed 拒绝。 */
  | 'missing_issued_at';

/** 判定结果。 */
export interface EpochDecision {
  ok: boolean;
  /** 拒绝原因；`ok` 为 true 时没有。 */
  reason?: EpochRejectionReason;
  /** 人类可读的一句话（给日志用，不给用户看细节）。 */
  detail?: string;
}

/**
 * 判断一个令牌是否已被撤权。
 *
 * @param facts 令牌事实
 * @param state 权威源里的撤权状态；`undefined` = 该用户从未被撤权
 */
export function evaluateEpoch(facts: TokenEpochFacts, state: AuthEpochState | undefined): EpochDecision {
  // 从未撤过权 → 没有任何可撤销的东西，放行。
  if (!state) return { ok: true };
  // 权威源里没有 epoch（老数据 / 未启用）→ 不阻断。
  if (!Number.isFinite(state.epoch) || state.epoch <= 0) return { ok: true };

  // 令牌自带 epoch 且低于当前版本 → 明确过期。
  if (typeof facts.tokenEpoch === 'number' && Number.isFinite(facts.tokenEpoch)) {
    if (facts.tokenEpoch < state.epoch) {
      return {
        ok: false,
        reason: 'stale_epoch',
        detail: `令牌 epoch ${facts.tokenEpoch} < 当前 epoch ${state.epoch}`,
      };
    }
  }

  // 没有签发时间 → 无法判断新旧，fail-closed。
  if (typeof facts.issuedAt !== 'number' || !Number.isFinite(facts.issuedAt)) {
    return { ok: false, reason: 'missing_issued_at', detail: '令牌没有签发时间，无法判断是否已撤权' };
  }

  // 从未撤权（revoked_at = 0）→ 放行。
  if (!state.revokedAt || state.revokedAt <= 0) return { ok: true };

  // 签发时间不晚于撤权时间 → 已撤权。
  // 秒级精度 → 乘 1000 比毫秒；同一秒签发的也判为已撤权（保守侧）。
  if (facts.issuedAt * 1000 <= state.revokedAt) {
    return {
      ok: false,
      reason: 'issued_before_revocation',
      detail: `令牌签发于 ${facts.issuedAt}，最后一次撤权在 ${state.revokedAt}`,
    };
  }

  return { ok: true };
}

/**
 * 撤权状态的取数口（Batch 2 / C5）。
 *
 * 定义在 platform-core 而不是 auth-middleware ——
 * 这样**存储层与调用方都能引用同一份契约**，不会出现两份形状不同的接口。
 * 依赖方向仍是单向的：auth-middleware → platform-core。
 *
 * 契约：
 * - 返回 `undefined` = 该用户**从未被撤权**，放行；
 * - 返回状态 = 按 `evaluateEpoch` 判定；
 * - **取不到必须抛错** —— 调用方据此 fail-closed，不能当成「没撤过权」放行。
 */
export interface AuthEpochSource {
  current(tenantId: string, userId: string): Promise<AuthEpochState | undefined>;
}

/**
 * 数据源的最小形状 —— 只要能读出 epoch 与撤权时间即可。
 *
 * 用结构化类型而不是直接依赖 `MetadataStore`：
 * 这样这个文件不必 import 存储实现，也就不引入 `better-sqlite3` / `pg` 的依赖。
 */
export interface AuthEpochStore {
  getAuthEpoch(tenantId: string, userId: string): Promise<{ epoch: number; revokedAt: number } | undefined>;
}

/** 把存储适配成撤权数据源。 */
export function epochSourceFromStore(store: AuthEpochStore): AuthEpochSource {
  return {
    async current(tenantId: string, userId: string): Promise<AuthEpochState | undefined> {
      const row = await store.getAuthEpoch(tenantId, userId);
      if (!row) return undefined;
      return { epoch: row.epoch, revokedAt: row.revokedAt };
    },
  };
}

/**
 * 记录审批创建时的撤权状态。没有历史记录用 0/0 表示，便于与后来新建的基线区分。
 */
export async function snapshotApprovalAuthorizationEpoch(
  store: AuthEpochStore,
  tenantId: string,
  userId: string,
): Promise<AuthEpochState> {
  const current = await store.getAuthEpoch(tenantId, userId);
  return current ? { epoch: current.epoch, revokedAt: current.revokedAt } : { epoch: 0, revokedAt: 0 };
}

/**
 * 审批执行前比对撤权状态。
 *
 * 老审批没有快照时，仅在权威源仍未发生撤权时兼容；一旦 revokedAt 非零就拒绝。
 * 新审批严格要求状态不变，但允许创建后才补建“从未撤权”的基线（0/0 → epoch/0）。
 */
export function approvalAuthorizationEpochMatches(
  snapshot: AuthEpochState | undefined,
  current: AuthEpochState | undefined,
): boolean {
  if (!snapshot) return !current || current.revokedAt <= 0;
  if (
    !Number.isInteger(snapshot.epoch) || snapshot.epoch < 0 ||
    !Number.isFinite(snapshot.revokedAt) || snapshot.revokedAt < 0
  ) {
    return false;
  }
  if (!current) return snapshot.epoch === 0 && snapshot.revokedAt === 0;
  if (current.epoch === snapshot.epoch && current.revokedAt === snapshot.revokedAt) return true;
  return snapshot.epoch === 0 && snapshot.revokedAt === 0 && current.revokedAt === 0;
}

/** 已删除用户的对账基线；正常指纹固定含 `|`，不会与该标记冲突。 */
export const AUTHORIZATION_DELETED_FINGERPRINT = '!deleted';

/**
 * 用户授权状态指纹 —— 用于「直接在 Keycloak 改了用户」的对账。
 *
 * 纳入启用状态、角色、租户、主部门、兼任部门和密级。兼任部门去空白、去重并排序，
 * 只调整 IdP 返回顺序不会触发撤权。空兼任部门保留旧版五段格式，避免无多部门的
 * 存量用户升级后被全部误撤权；已有多部门的旧基线会保守撤权一次并补全新基线。
 */
export function authorizationFingerprint(input: {
  enabled?: boolean;
  role?: string;
  tenantId?: string;
  deptId?: string;
  deptIds?: readonly string[];
  sensitivity?: string;
}): string {
  const parts = [
    input.enabled === false ? '0' : '1',
    input.role ?? '',
    input.tenantId ?? '',
    input.deptId ?? '',
    input.sensitivity ?? '',
  ];
  const deptIds = [...new Set((input.deptIds ?? []).map((id) => id.trim()).filter(Boolean))].sort();
  return deptIds.length > 0 ? `${parts.join('|')}|${JSON.stringify(deptIds)}` : parts.join('|');
}
