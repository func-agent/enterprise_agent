/**
 * Webhook 请求签名（Ed25519 非对称）。
 *
 * ## 为什么不是 HMAC
 *
 * 原来的口径是「服务端存 `sha256(secret)`，客户端用 secret 做 HMAC，服务端用存下来的
 * 摘要做 HMAC 验签」。这在密码学上是个**自欺欺人**的组合：
 * **只要服务端能用存下来的值验签，那个值就等价于密钥** ——
 * 数据库、备份或审计日志一旦泄露，攻击者拿到的摘要就能直接当 HMAC key 伪造请求。
 * （`sha256(secret)` 那个变量算完就丢，是死代码。）
 *
 * 非对称签名把这件事摆正：
 *
 * | 角色 | 持有什么 | 泄露后果 |
 * |---|---|---|
 * | 客户端 | **私钥**（用于签名） | 泄露 = 别人能冒充它发请求（本来就是它的凭证） |
 * | 服务端 | **公钥**（用于验签） | 泄露 = **仍然伪造不了**（公钥不能签名） |
 *
 * 服务端库里只有公钥 ⇒ **库泄露 ≠ 可伪造**。这才是「密钥不入库可验证」的正解。
 *
 * ## 兼容存量
 *
 * 存量触发器的库里存的是 HMAC 摘要（十六进制）。验签时按前缀区分：
 * `ed25519:` 开头走非对称；否则走旧的 HMAC 口径（用存量摘要当 key）。
 * 存量触发器可以在控制台轮换密钥 —— 轮换后就是新的非对称密钥。
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';

/** 新建公钥的前缀 —— 用来和存量的 HMAC 摘要区分。 */
export const ED25519_PREFIX = 'ed25519:';

export interface WebhookKeyPair {
  /** `ed25519:<base64 SPKI>`，**入库**。 */
  publicKey: string;
  /** `base64 PKCS#8`，**只发给客户端**，不入库。 */
  privateKey: string;
}

/** 为一个 Webhook 触发器生成一对签名密钥。 */
export function generateWebhookKeyPair(): WebhookKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKey: `${ED25519_PREFIX}${publicKey.export({ type: 'spki', format: 'der' }).toString('base64')}`,
    privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  };
}

/** 客户端侧：私钥签名（示例实现，服务端不调用）。 */
export function signWebhookPayload(privateKeyBase64: string, payload: string): string {
  const key = createPrivateKey({ key: Buffer.from(privateKeyBase64, 'base64'), format: 'der', type: 'pkcs8' });
  return sign(null, Buffer.from(payload, 'utf8'), key).toString('base64');
}

/** 服务端侧：公钥验签。签名不合法或密钥格式不对一律返回 false（不抛）。 */
export function verifyWebhookPayload(publicKeyWithPrefix: string, payload: string, signatureBase64: string): boolean {
  if (!publicKeyWithPrefix.startsWith(ED25519_PREFIX)) return false;
  try {
    const key = createPublicKey({
      key: Buffer.from(publicKeyWithPrefix.slice(ED25519_PREFIX.length), 'base64'),
      format: 'der',
      type: 'spki',
    });
    return verify(null, Buffer.from(payload, 'utf8'), key, Buffer.from(signatureBase64, 'base64'));
  } catch {
    return false;
  }
}

/** 判断入库的验证材料是不是非对称公钥（存量 HMAC 摘要走旧口径）。 */
export function isAsymmetricVerificationKey(verificationKey: string | undefined): boolean {
  return Boolean(verificationKey?.startsWith(ED25519_PREFIX));
}
