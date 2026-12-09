/**
 * **凭证主密钥的形态校验与密钥环**（Batch 2 / C3）。
 *
 * ## 要解决什么
 *
 * 原来只有一把主密钥（`EAP_CREDENTIAL_MASTER_KEY`），
 * 换掉它 = **所有控制台凭证立刻不可解** —— 没有迁移路径。
 *
 * 本模块提供三件东西：
 *
 * 1. **启动期校验** —— 形态不对的密钥**启动就报**，而不是等到某次解密失败才暴露。
 * 2. **密钥环** —— 一把「当前密钥」+ 若干把「历史密钥」，
 *    读取时逐把试，写入时只用当前密钥。
 * 3. **密钥 ID（kid）** —— 由密钥本身派生，写进密文里，
 *    解密时按 kid 选钥匙，不必盲试。
 *
 * ## 校验的铁律：**不许改密钥**
 *
 * 密钥派生出对称密钥用的就是**原始字符串**。
 * 所以「把首尾空白 trim 掉再继续」是**错的** ——
 * trim 之后派生出的密钥变了，**存量 v1 密文就再也解不开了**。
 *
 * 因此校验只做两件事：**判断合不合格**、**给出不合格的原因类别**；
 * 合格的密钥**一个字节都不改**。
 * 不合格的直接拒绝，让运维改配置，而不是让平台替它猜。
 */
import { readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';

/**
 * 主密钥的最小长度（字符）。
 *
 * 32 字符起步不是「好看」——派生用的 SHA-256 对短输入仍然有熵，
 * 但**短密钥本身可猜**（`password123...` 这类），长度门槛挡掉的是这类。
 */
export const MASTER_KEY_MIN_LENGTH = 32;

/**
 * 主密钥不合格的**原因类别**。
 *
 * 只暴露类别、**不暴露密钥本身**（也不暴露密钥的长度/前缀）。
 * 运维能据此定位问题，但不能从健康检查里反推密钥。
 */
export type MasterKeyProblem =
  /** 根本没配。 */
  | 'missing'
  /** 配了两处（环境变量 + 文件），不知道该用哪把。 */
  | 'ambiguous_source'
  /** 密钥文件读不了。 */
  | 'file_unreadable'
  /** 密钥文件权限太宽（组 / 其它用户可读）。 */
  | 'file_permissions_too_open'
  /** 长度不足。 */
  | 'too_short'
  /** 首尾有空白。 */
  | 'leading_or_trailing_whitespace'
  /** 含不可见字符（控制字符、零宽、格式字符）。 */
  | 'invisible_characters'
  /** 含非 ASCII 空白（例如不换行空格 —— 复制粘贴最常踩的坑）。 */
  | 'non_ascii_space';

/** 校验结论。 */
export interface MasterKeyValidation {
  ok: boolean;
  /** 不合格时的原因类别。 */
  problem?: MasterKeyProblem;
  /** 面向人的说明（**不含密钥，也不含密钥的任何片段**）。 */
  message?: string;
}

/** 原因类别 → 面向人的说明。 */
export const MASTER_KEY_PROBLEM_TEXT: Record<MasterKeyProblem, string> = {
  missing: '未配置凭证主密钥',
  ambiguous_source: 'EAP_CREDENTIAL_MASTER_KEY 与 EAP_CREDENTIAL_MASTER_KEY_FILE 同时配置，无法判断该用哪一把',
  file_unreadable: '凭证主密钥文件不可读',
  file_permissions_too_open: '凭证主密钥文件权限过宽（应为 0600，组 / 其它用户不可读）',
  too_short: `凭证主密钥长度不足（至少 ${MASTER_KEY_MIN_LENGTH} 个字符）`,
  leading_or_trailing_whitespace: '凭证主密钥首尾有空白字符',
  invisible_characters: '凭证主密钥含不可见字符（控制字符 / 零宽字符 / 格式字符）',
  non_ascii_space: '凭证主密钥含非 ASCII 空白字符（例如不换行空格）',
};

/** 控制字符与格式字符（零宽、BOM、方向控制符……）—— 复制粘贴最常带进来的东西。 */
const INVISIBLE_RE = /[\p{Cc}\p{Cf}]/u;

/** Unicode 空白分隔符（含不换行空格 U+00A0）。普通 ASCII 空格不在此列 —— 它是可见的。 */
const NON_ASCII_SPACE_RE = /\p{Zs}/u;

/**
 * **ASCII** 空白（不含 Unicode 的 NBSP / BOM）。
 *
 * 为什么只取 ASCII：NBSP 与 BOM 虽然也算「空白」，但它们同时是不可见字符，
 * 报「含不可见字符」比报「首尾有空白」更准 ——
 * 运维看到「首尾有空白」可能去 trim，而 `trim()` **会**把 BOM 一起吃掉，
 * 于是派生出的密钥就变了 —— 那正是要防的事。
 */
const ASCII_WHITESPACE_RE = /[ \t\n\r\f\v]/;

/** 是否含非 ASCII 空白（ASCII 空格本身可见，不算）。 */
function hasNonAsciiSpace(value: string): boolean {
  for (const ch of value) {
    if (ch === ' ') continue;
    if (NON_ASCII_SPACE_RE.test(ch)) return true;
  }
  return false;
}

/**
 * 校验主密钥。
 *
 * **只判断，不修改** —— 返回的密钥永远与传进来的一模一样。
 */
export function validateMasterKey(raw: string | undefined | null): MasterKeyValidation {
  if (raw === undefined || raw === null || raw.length === 0) {
    return { ok: false, problem: 'missing', message: MASTER_KEY_PROBLEM_TEXT.missing };
  }
  if (raw.length < MASTER_KEY_MIN_LENGTH) {
    return { ok: false, problem: 'too_short', message: MASTER_KEY_PROBLEM_TEXT.too_short };
  }
  // ① 边界上的 ASCII 空白 —— 最常见：密钥文件末尾多了一个换行。
  if (ASCII_WHITESPACE_RE.test(raw[0]!) || ASCII_WHITESPACE_RE.test(raw[raw.length - 1]!)) {
    return {
      ok: false,
      problem: 'leading_or_trailing_whitespace',
      message: MASTER_KEY_PROBLEM_TEXT.leading_or_trailing_whitespace,
    };
  }
  // ② 不可见字符（控制字符、零宽、BOM、方向控制符）。
  if (INVISIBLE_RE.test(raw)) {
    return {
      ok: false,
      problem: 'invisible_characters',
      message: MASTER_KEY_PROBLEM_TEXT.invisible_characters,
    };
  }
  // ③ 非 ASCII 空白（NBSP、各种 em/en space）—— ASCII 空格本身是可见的，不算。
  if (hasNonAsciiSpace(raw)) {
    return { ok: false, problem: 'non_ascii_space', message: MASTER_KEY_PROBLEM_TEXT.non_ascii_space };
  }
  return { ok: true };
}

/**
 * 密钥 ID（kid）—— 由密钥本身派生。
 *
 * 取 SHA-256 的前 16 个十六进制字符（64 bit）：
 * - **确定性** —— 同一把密钥永远得到同一个 kid，不需要额外维护「kid ↔ 密钥」的映射；
 * - **不可逆** —— 从 kid 反推不出密钥（SHA-256 的原像 resistant）；
 * - **够用** —— 64 bit 的截断让「拿 kid 暴力猜密钥」的成本高到不划算。
 *
 * kid 会明文写进密文（`v2:<kid>:…`），所以它**必须不是密钥本身**。
 */
export function deriveKeyId(masterKey: string): string {
  return createHash('sha256').update(masterKey, 'utf8').digest('hex').slice(0, 16);
}

/** 密钥环里的一把密钥。 */
export interface KeyEntry {
  /** 密钥 ID —— 写进密文里。 */
  kid: string;
  /** 密钥材料（原始字符串，**不做任何规范化**）。 */
  key: string;
}

/**
 * 密钥环 —— 一把当前密钥 + 若干把历史密钥。
 *
 * 读：按 kid 选钥匙（v1 没有 kid，逐把试）。
 * 写：只用当前密钥。
 */
export interface Keyring {
  /** 当前密钥（写入用）。 */
  readonly current: KeyEntry;
  /** 历史密钥（只读用）。 */
  readonly previous: readonly KeyEntry[];
  /** 按 kid 查密钥；查不到返回 undefined（**不盲试**）。 */
  byKid(kid: string): KeyEntry | undefined;
  /** 全部密钥，当前在前。 */
  entries(): KeyEntry[];
}

/**
 * 组装密钥环。
 *
 * **重复的 kid 会被去重**（保留第一个）——
 * 同一把密钥配两次不会造成问题，但两份不同的密钥撞 kid 概率虽低，
 * 也不能让「后来的那把」悄悄顶掉「先前的那把」。
 */
export function buildKeyring(currentKey: string, previousKeys: readonly string[] = []): Keyring {
  const current: KeyEntry = { kid: deriveKeyId(currentKey), key: currentKey };
  const seen = new Set<string>([current.kid]);
  const previous: KeyEntry[] = [];
  for (const key of previousKeys) {
    if (!key) continue;
    const kid = deriveKeyId(key);
    if (seen.has(kid)) continue;
    seen.add(kid);
    previous.push({ kid, key });
  }
  const byKid = (kid: string) => {
    if (current.kid === kid) return current;
    return previous.find((entry) => entry.kid === kid);
  };
  return {
    current,
    previous,
    byKid,
    entries: () => [current, ...previous],
  };
}

/** 读密钥文件的结果。 */
export type MasterKeyFileResult =
  | { ok: true; key: string }
  | { ok: false; problem: MasterKeyProblem; message: string };

/**
 * 从**权限受限的本机文件**读内容 —— 只做「权限检查 + 读取」，**不做任何规范化**。
 *
 * 抽出来是为了让「凭证主密钥文件」（本模块）与「外部 MCP 断言密钥文件」
 * （`mcp-assertion.ts`）**共用同一条权限纪律**，而不是各写一套。
 */
export function readPermittedFile(path: string): MasterKeyFileResult {
  try {
    const stat = statSync(path);
    const mode = stat.mode & 0o777;
    if ((mode & 0o077) !== 0) {
      return {
        ok: false,
        problem: 'file_permissions_too_open',
        message: `${MASTER_KEY_PROBLEM_TEXT.file_permissions_too_open}：${path}（当前 ${mode.toString(8).padStart(4, '0')}）`,
      };
    }
    return { ok: true, key: readFileSync(path, 'utf8') };
  } catch (err) {
    return {
      ok: false,
      problem: 'file_unreadable',
      message: `${MASTER_KEY_PROBLEM_TEXT.file_unreadable}：${path}`,
    };
  }
}

/**
 * 从**权限受限的本机文件**读主密钥。
 *
 * 三条纪律：
 *
 * 1. **一个字节都不改** —— 不 trim、不去 BOM。改了派生出的密钥就变了，
 *    存量密文全部报废。所以文件末尾多一个换行会被**拒绝**，
 *    而不是被悄悄 trim 掉（运维用 `printf '%s'` 写文件即可）。
 * 2. **权限必须是 0600** —— 组 / 其它用户可读等于把密钥公开。
 * 3. **只从文件读，不接受命令行明文** —— 命令行参数会进 shell 历史与进程列表。
 */
export function readMasterKeyFile(path: string): MasterKeyFileResult {
  const read = readPermittedFile(path);
  if (!read.ok) return read;
  const raw = read.key;
  const validation = validateMasterKey(raw);
  if (!validation.ok) {
    return {
      ok: false,
      problem: validation.problem!,
      message: `${validation.message}（文件 ${path}）`,
    };
  }
  return { ok: true, key: raw };
}
