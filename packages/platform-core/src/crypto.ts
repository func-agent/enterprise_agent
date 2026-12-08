/**
 * 凭证加解密 —— 控制台写入的 provider 凭证落库前加密（见 8.5 凭证安全）。
 *
 * 为什么必须加密而不是明文存库：
 *   · 厂商 key 是**平台级**资产，泄一次就是全部厂商同时沦陷；
 *   · 方案 8.5 要求「凭证仅网关进程可见，业务组件不可见」——
 *     明文入库等于把凭证交给所有能读库的人（运维、备份、误开的只读副本）；
 *   · 加密后，**只有网关进程**（持有主密钥）能还原出可用的 key。
 *
 * 算法：AES-256-GCM（带认证标签，密文被篡改会解密失败而不是给出垃圾明文）。
 *
 * 密文格式：
 *   · `v1:<iv>:<tag>:<cipher>` —— 旧格式，**没有 key id**；
 *   · `v2:<kid>:<iv>:<tag>:<cipher>` —— 新格式，**带 key id**（Batch 2 / C3）。
 *
 * 为什么加 key id：换主密钥时，平台要能同时认新旧两把钥匙。
 * v1 没有 kid，只能**逐把试**；v2 直接按 kid 选钥匙 —— 一次定位，
 * 也让「这把 kid 在环里吗」变成一个能明确回答「不在 → fail closed」的问题。
 *
 * **双读是硬要求**：v1 密文在轮换期间必须照样能解开，
 * 否则「换密钥」就等于「所有凭证报废」。
 *
 * 主密钥来自环境变量 `EAP_CREDENTIAL_MASTER_KEY` 或权限受限的密钥文件
 * `EAP_CREDENTIAL_MASTER_KEY_FILE`：
 *   · **不入库**（仓库 public，凭证绝不能进版本库）；
 *   · 没配主密钥时禁止写入凭证（fail closed），已存的凭证则降级为不可用，
 *     平台自动回落到环境变量 / 本地凭证文件，不会因为缺主密钥就起不来。
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { buildKeyring, deriveKeyId, type Keyring } from './keys.js';

const VERSION_V1 = 'v1';
const VERSION_V2 = 'v2';
const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;

/** 标准 base64 字符集（带 padding） */
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * 严格 base64 解码。
 *
 * 为什么不能用 `Buffer.from(x, 'base64')` 直接解：
 * Node 的 base64 解码器**很宽松** —— 尾部多一个字符会被静默丢弃
 * （例如 "YWJjZA" 解出来是 "abcd"，末尾的 A 被吞掉）。
 * 这会让「密文被篡改」看起来没被发现：GCM 标签校验的是**实际解出的字节**，
 * 而被吞掉的那截根本没进密文。
 * 所以这里额外做「解码后再编码必须与原文逐字节相同」的回环校验，
 * 任何多余/缺失/非法字符都会直接判定为格式错误。
 */
function decodeBase64Strict(value: string): Buffer | undefined {
  if (!value || !B64_RE.test(value)) return undefined;
  const buf = Buffer.from(value, 'base64');
  if (buf.toString('base64') !== value) return undefined;
  return buf;
}

/** 由主密钥派生 32 字节对称密钥 */
export function deriveKey(masterKey: string): Buffer {
  return createHash('sha256').update(masterKey, 'utf8').digest();
}

/**
 * 加密明文凭证（单密钥用法）—— 产出 **v2** 密文。
 *
 * ⚠ 版本从 v1 变成 v2 是**有意的**：新写入必须带 key id，
 * 否则换密钥时又得盲试。旧的 v1 密文照常能读（见 `decryptSecret`）。
 */
export function encryptSecret(plain: string, masterKey: string): string {
  return encryptSecretWithRing(plain, buildKeyring(masterKey));
}

/** 用密钥环加密 —— 写入永远用**当前**密钥。 */
export function encryptSecretWithRing(plain: string, ring: Keyring): string {
  if (!ring.current.key) throw new Error('缺少凭证主密钥，无法加密');
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, deriveKey(ring.current.key), iv);
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    VERSION_V2,
    ring.current.kid,
    iv.toString('base64'),
    tag.toString('base64'),
    ciphertext.toString('base64'),
  ].join(':');
}

/**
 * 解密；主密钥不对 / 数据被篡改 / 格式不对时返回 undefined。
 *
 * 刻意**不抛异常**：凭证不可用时应降级（回落到环境变量），而不是让整个请求 500。
 *
 * 单密钥用法：v1 与 v2 都支持。
 */
export function decryptSecret(payload: string, masterKey: string): string | undefined {
  return decryptSecretWithRing(payload, buildKeyring(masterKey));
}

/**
 * 用密钥环解密 —— **v1 / v2 双读**。
 *
 * - **v1**（无 kid）：环里的钥匙**逐把试** —— 这是兼容存量密文的唯一办法。
 * - **v2**（有 kid）：按 kid **直接选**钥匙；kid 不在环里 → **fail closed**
 *   （不盲试：盲试等于把「key id」这个机制架空）。
 */
export function decryptSecretWithRing(payload: string, ring: Keyring): string | undefined {
  if (!payload) return undefined;
  const parts = payload.split(':');
  if (parts[0] === VERSION_V1 && parts.length === 4) {
    for (const entry of ring.entries()) {
      const plain = decryptWithKey(parts[1]!, parts[2]!, parts[3]!, entry.key);
      if (plain !== undefined) return plain;
    }
    return undefined;
  }
  if (parts[0] === VERSION_V2 && parts.length === 5) {
    const entry = ring.byKid(parts[1]!);
    if (!entry) return undefined;
    return decryptWithKey(parts[2]!, parts[3]!, parts[4]!, entry.key);
  }
  return undefined;
}

/** 用一把具体密钥解密 v1/v2 的三段（iv / tag / ciphertext）。 */
function decryptWithKey(
  ivB64: string,
  tagB64: string,
  ciphertextB64: string,
  masterKey: string,
): string | undefined {
  if (!masterKey) return undefined;
  const iv = decodeBase64Strict(ivB64);
  const tag = decodeBase64Strict(tagB64);
  const ciphertext = decodeBase64Strict(ciphertextB64);
  if (!iv || !tag || !ciphertext) return undefined;
  if (iv.length !== IV_BYTES) return undefined;
  try {
    const decipher = createDecipheriv(ALGORITHM, deriveKey(masterKey), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    return undefined;
  }
}

/**
 * 密文的版本号 —— 迁移工具据此判断「这行要不要重加密」。
 *
 * 认不出来的格式返回 undefined（**不猜**）。
 */
export function ciphertextVersion(payload: string): 'v1' | 'v2' | undefined {
  const parts = payload.split(':');
  if (parts[0] === VERSION_V1 && parts.length === 4) return 'v1';
  if (parts[0] === VERSION_V2 && parts.length === 5) return 'v2';
  return undefined;
}

/**
 * 密文里记的 key id —— v1 没有，返回 undefined。
 */
export function ciphertextKeyId(payload: string): string | undefined {
  const parts = payload.split(':');
  if (parts[0] === VERSION_V2 && parts.length === 5) return parts[1]!;
  return undefined;
}

export { deriveKeyId };

/**
 * 掩码 —— 只保留后 4 位。
 *
 * 后 4 位足以让管理员确认「换没换成那把 key」，又不至于让 key 从截图里被抄走。
 */
export function maskSecret(secret: string): string {
  if (!secret) return '';
  if (secret.length <= 8) return '***';
  return `***${secret.slice(-4)}`;
}
