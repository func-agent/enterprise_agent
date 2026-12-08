/**
 * **凭证主密钥轮换**（Batch 2 / C3）—— 重加密的核心判定。
 *
 * ## 三态判定（路线图原文）
 *
 * | 情况 | 结论 |
 * |---|---|
 * | 旧钥能解 | 换新锁（用新密钥重新加密） |
 * | 新钥能解 | 已迁过，跳过（**幂等**：再跑一次不会重复处理） |
 * | **两边都解不开** | **不猜、不写，留给人看**（逐行报告） |
 *
 * ## 为什么「解不开就跳过」而不是「覆盖掉」
 *
 * 覆盖 = 把一份可能还带着正确信息的凭证**换成一份解不开的垃圾**，
 * 而且**不可逆**。跳过 = 那一行继续报错，但**内容还在**，
 * 人还能从备份里恢复。宁可少迁一行，不可毁一行。
 *
 * ## 明文有效性校验
 *
 * GCM 标签能保证「解开了就是原文」，但**不保证原文是一份有效的凭证**
 * （旧版本或人工改库可能写进过垃圾）。所以重加密**之前**先验明文 ——
 * 对应 SmartDock 的 `isValid(plain, ValueKind)`。
 * 验不过的**同样不写**，一起报告。
 */
import { decryptSecretWithRing, encryptSecretWithRing } from './crypto.js';
import type { Keyring } from './keys.js';
import type { MetadataStore } from './store/metadata.js';
import type { ProviderCredential } from './types.js';

/** 一行凭证的轮换结论。 */
export type RotationOutcome =
  /** 已用新密钥重加密并写回。 */
  | 'migrated'
  /** 已经用新密钥加密过 —— 幂等，再跑一次不重复处理。 */
  | 'already_migrated'
  /** 新旧密钥都解不开 —— 不猜、不写，留给人看。 */
  | 'undecryptable'
  /** 解开了但明文不合格 —— 不写回去，留给人看。 */
  | 'invalid_plaintext';

export interface RotationRowResult {
  provider: string;
  outcome: RotationOutcome;
  /** 失败原因（面向人，**不含密钥，也不含明文**）。 */
  reason?: string;
  /** 重加密后的密文（仅迁移成功时有，供写回用）。 */
  cipher?: string;
}

export interface RotationReport {
  results: RotationRowResult[];
  migrated: number;
  alreadyMigrated: number;
  /** 没迁成的行数（解不开 + 明文不合格）。 */
  failed: number;
  dryRun: boolean;
}

/** 明文的最小长度 —— 短于此不像是一份 API 凭证。 */
const PLAINTEXT_MIN_LENGTH = 8;
/** 明文的最大长度 —— 超于此多半是垃圾数据。 */
const PLAINTEXT_MAX_LENGTH = 4096;

/**
 * 校验一份解密出来的明文**是不是一份像样的凭证**。
 *
 * 判的是**形态**，不是内容：既不联网校验，也不猜厂商规则。
 * 这一层是安全网 —— GCM 已经保证了「解开了就是原文」，
 * 这里拦的是「原文本身就是垃圾」。
 */
export function validateCredentialPlaintext(plain: string): { ok: boolean; reason?: string } {
  if (!plain) return { ok: false, reason: '明文为空' };
  if (plain.length < PLAINTEXT_MIN_LENGTH) {
    return { ok: false, reason: `明文过短（少于 ${PLAINTEXT_MIN_LENGTH} 个字符），不像是一份凭证` };
  }
  if (plain.length > PLAINTEXT_MAX_LENGTH) {
    return { ok: false, reason: `明文过长（超过 ${PLAINTEXT_MAX_LENGTH} 个字符），像是一份垃圾数据` };
  }
  // 控制字符与格式字符不该出现在凭证里（换行、控制符、零宽…）。
  if (/[\p{Cc}\p{Cf}]/u.test(plain)) {
    return { ok: false, reason: '明文含控制字符或不可见格式字符' };
  }
  return { ok: true };
}

/**
 * 轮换 provider 凭证的主密钥。
 *
 * **只有 `migrated` 的行会被写回**；其余一律原样保留。
 */
export async function rotateProviderCredentials(input: {
  store: MetadataStore;
  /** 能解开存量密文的密钥环（一般是「旧钥 + 更老的钥」）。 */
  fromRing: Keyring;
  /** 目标密钥环 —— 写入只用它的 `current`。 */
  toRing: Keyring;
  /** 只算方案、不写库。 */
  dryRun?: boolean;
}): Promise<RotationReport> {
  const rows = await input.store.listProviderCredentials();
  const results: RotationRowResult[] = [];

  for (const row of rows) {
    // ① 新钥能解 → 已经迁过（幂等）
    const withNew = decryptSecretWithRing(row.secretCipher, input.toRing);
    if (withNew !== undefined) {
      results.push({ provider: row.provider, outcome: 'already_migrated' });
      continue;
    }
    // ② 旧钥能解 → 换新锁；但**先验明文**
    const withOld = decryptSecretWithRing(row.secretCipher, input.fromRing);
    if (withOld === undefined) {
      results.push({
        provider: row.provider,
        outcome: 'undecryptable',
        reason: '新旧密钥都无法解密该行',
      });
      continue;
    }
    const validity = validateCredentialPlaintext(withOld);
    if (!validity.ok) {
      results.push({ provider: row.provider, outcome: 'invalid_plaintext', reason: validity.reason });
      continue;
    }
    results.push({
      provider: row.provider,
      outcome: 'migrated',
      cipher: encryptSecretWithRing(withOld, input.toRing),
    });
  }

  if (!input.dryRun) {
    for (const result of results) {
      if (result.outcome !== 'migrated' || !result.cipher) continue;
      const row = rows.find((r) => r.provider === result.provider);
      if (!row) continue;
      // 只换**编码**，不改凭证本身：
      // `updated_at` / `updated_by` 记的是「谁最后一次改了这把凭证」，
      // 重加密没有改凭证，不该冒名顶替。
      const next: ProviderCredential = { ...row, secretCipher: result.cipher };
      await input.store.upsertProviderCredential(next);
    }
  }

  return {
    results,
    migrated: results.filter((r) => r.outcome === 'migrated').length,
    alreadyMigrated: results.filter((r) => r.outcome === 'already_migrated').length,
    failed: results.filter((r) => r.outcome === 'undecryptable' || r.outcome === 'invalid_plaintext')
      .length,
    dryRun: input.dryRun === true,
  };
}

/** 把轮换报告渲染成人能读的文本（**不含密钥，也不含明文**）。 */
export function renderRotationReport(report: RotationReport): string {
  const lines: string[] = [];
  for (const result of report.results) {
    switch (result.outcome) {
      case 'migrated':
        lines.push(`  ✓ ${result.provider} 已用新密钥重加密`);
        break;
      case 'already_migrated':
        lines.push(`  = ${result.provider} 已经是新密钥，保持不变`);
        break;
      case 'undecryptable':
        lines.push(`  ✗ ${result.provider} 新旧密钥都解不开 —— **已跳过，未改动**（${result.reason ?? ''}）`);
        break;
      case 'invalid_plaintext':
        lines.push(`  ✗ ${result.provider} 明文不合格 —— **已跳过，未改动**（${result.reason ?? ''}）`);
        break;
    }
  }
  lines.push(
    `合计：迁移 ${report.migrated} · 已迁过 ${report.alreadyMigrated} · 失败 ${report.failed}` +
      (report.dryRun ? '（**试运行，未写库**）' : ''),
  );
  return lines.join('\n');
}
