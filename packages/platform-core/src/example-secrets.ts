/**
 * **示例密钥（占位符）的识别**（Batch 1 / B7 遗留项）。
 *
 * ## 要解决什么
 *
 * B7 的生产准入清单里有一条「**示例密钥不得使用**」，
 * 但这条此前**没有判据**：
 * 主密钥只判「是否配置」，**不判「配的是不是示例值」** ——
 * 于是运维把 `.env.example` 里的占位符原样复制到生产配置里，
 * 平台**毫无反应**：就绪报告全绿，密钥却是公开的。
 *
 * 这在 C3 之后尤其危险：主密钥是**加密控制台凭证**的那把钥匙，
 * 拿公开值当主密钥 = 凭证密文等于明文。
 *
 * ## 口径：只判「是不是占位符」，不判「强不强」
 *
 * 「强不强」（熵、字符集、重复度）是**另一条**判据的事。
 * 这里只回答一个问题：**这个值是不是一个根本不是秘密的占位符**。
 *
 * 判定只有两种命中方式：
 *
 * 1. 整串**等于**某个已知示例值（仓里真实出现过的那些 + 常见占位符）；
 * 2. 整串**包含**占位符标记词（`change-me` / `placeholder` / `your-secret` …）。
 *
 * ## 铁律：**不泄露密钥的任何片段**
 *
 * 本模块只返回**布尔值**。
 * 调用方能拿到的只有「这把密钥是不是示例值」，
 * 拿不到密钥本身、长度、前缀 —— 就绪报告不能成为密钥的侧信道
 * （与 `keys.ts` 的主密钥判据同一条纪律）。
 *
 * ## 为什么放在 `platform-core`
 *
 * 判据要能被**各处**用同一套口径引用：
 * 网关的 readiness、平台自己的启动自检、将来的控制台准入页。
 * 放在包里，避免每处各写一份「看起来差不多」的占位符正则。
 */

/**
 * 整串相等的示例值（**小写比较**）。
 *
 * 前两条是**本仓真实出现过的**：
 * - `dev-only-insecure-secret-change-me` —— `AUTH_DEV_SECRET` 的**默认值**；
 * - `eap-gateway-local-secret-2026` —— `KEYCLOAK_USER_ADMIN_CLIENT_SECRET` 的**默认值**。
 *
 * 它们是本仓的**开发演示值**，但代码把它们做成了**默认配置**，
 * 于是「忘了改」就会变成「生产在用公开值」—— 这正是这条判据要拦的。
 */
export const EXAMPLE_SECRET_VALUES: readonly string[] = [
  // —— 本仓自己的默认值（改配置时最容易漏的那两个）
  'dev-only-insecure-secret-change-me',
  'eap-gateway-local-secret-2026',
  // —— 通用占位符
  'change-me',
  'change-me-in-production',
  'change-me-component',
  'changeme',
  'change_me',
  'replace-me',
  'replace_me',
  'placeholder',
  'your-secret',
  'your_secret',
  'your-secret-here',
  'example',
  'example-secret',
  'example_secret',
  'secret',
  'password',
  'admin',
  'default',
  'demo',
  'test',
  'dummy',
  'insecure',
  'minioadmin',
  'qwerty',
  '123456',
  'xxxxxxxx',
  'xxxxxxxxxxxxxxxx',
  'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
];

/**
 * 「包含即命中」的标记词（**小写比较**）。
 *
 * 这些都是**多字符短语**，随机密钥里出现的概率极低
 * （64 字母表的 43 字符串里出现某个 7 字符序列的概率约 1e-11），
 * 因此**不会造成有意义的误报** ——
 * B7 明令禁止「误报 blocker」，所以这里宁可少列也不乱列。
 */
export const EXAMPLE_SECRET_MARKERS: readonly string[] = [
  'change-me',
  'change_me',
  'changeme',
  'replace-me',
  'replace_me',
  'placeholder',
  'your-secret',
  'your_secret',
  'example-secret',
  'example_secret',
  'insecure',
  'dummy',
];

/**
 * 判定一个值是不是**示例密钥 / 占位符**。
 *
 * @param value 待判定的密钥值。**空串不算示例值** ——
 *   「没配」是另一条判据（`missing`）的事，不能混成一条。
 * @returns 是示例值返回 `true`。
 *
 * @example
 * isExampleSecret('change-me-in-production');       // true
 * isExampleSecret('dev-only-insecure-secret-change-me'); // true
 * isExampleSecret('kR7xQ2mVp9LdZ4sT');               // false
 */
export function isExampleSecret(value: string): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return false;

  // 1) 整串等于已知示例值
  if (EXAMPLE_SECRET_VALUES.includes(normalized)) return true;

  // 2) 整串包含占位符标记词
  if (EXAMPLE_SECRET_MARKERS.some((marker) => normalized.includes(marker))) return true;

  // 3) 整串是同一个字符的重复（`xxxxxxxx`、`00000000`…）——
  //    这类值一眼就知道不是人设的，但不在上面的字面表里。
  if (normalized.length >= 4 && /^([a-z0-9])\1+$/.test(normalized)) return true;

  return false;
}

/**
 * 从连接串（URL）里取出**密码**部分，取不到返回空串。
 *
 * 只给密码，**不给整条 URL** ——
 * 调用方拿到的应当只是「密码是不是示例值」。
 *
 * 支持 `scheme://user:password@host` 形态；
 * 解析不了返回空串（判定为「没配」，交给别的判据管）。
 */
export function urlPassword(url: string): string {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    return decodeURIComponent(parsed.password ?? '');
  } catch {
    return '';
  }
}

/**
 * 「示例密钥」检查覆盖的**配置项名**（判定层与采集层的共同词汇表）。
 *
 * ## 为什么要有这张表
 *
 * 就绪报告要告诉运维「**哪几项**要改」，所以报告里必然出现这些项名。
 * 但「报告里出现一个来自 facts 的字符串」就是一条**回显通道** ——
 * 万一采集层误把密钥**值**塞进来，报告就会把它打印出来、
 * 贴进工单、存进 CI 日志。
 *
 * 于是定死：**报告只允许出现这张表里的项名**。
 * 判定层会把 facts 里的项名**过一遍这张表**，不在表内的一律**不回显**。
 *
 * ## 采集层与判定层必须用同一张表
 *
 * 采集层负责把「哪些项是示例值」报上来，判定层负责按表解释。
 * 两边不同源就会出现「采集层报了、判定层不认」的情况 ——
 * 所以这张表是**单一来源**，两边都从这里取。
 */
export const EXAMPLE_SECRET_ITEM_IDS = [
  /** 凭证主密钥（`EAP_CREDENTIAL_MASTER_KEY` / `..._FILE`）。 */
  'credentials.master-key',
  /** 开发模式 JWT 签名密钥（`AUTH_DEV_SECRET`）。 */
  'identity.dev-secret',
  /** Keycloak 服务账号客户端密钥（`KEYCLOAK_SERVICE_CLIENT_SECRET`）。 */
  'identity.keycloak-service-secret',
  /** Keycloak 用户管理面客户端密钥（`KEYCLOAK_USER_ADMIN_CLIENT_SECRET`）。 */
  'identity.keycloak-user-admin-secret',
  /** 服务间静态凭证（`AUTH_SERVICE_TOKENS`）。 */
  'identity.service-tokens',
  /** Redis 连接串里的密码（`REDIS_URL`）。 */
  'cache.redis-password',
  /** 对象存储密钥（`MINIO_SECRET_KEY`）。 */
  'object-store.minio-secret',
  /** 可观测后端密钥（`LANGFUSE_SECRET_KEY`）。 */
  'observability.langfuse-secret',
] as const;

/** 「示例密钥」项名的类型 —— 只允许词表里的值。 */
export type ExampleSecretItemId = (typeof EXAMPLE_SECRET_ITEM_IDS)[number];

/**
 * 把项名列表**过一遍词表**，分成「认识的」与「不认识的」。
 *
 * 认识的可以安全回显；不认识的**一个字符都不回显**（只给个数）——
 * 采集层与判定层口径不一致时，那也是**要报出来**的事，
 * 但不能拿一个不受控的字符串去拼报告。
 */
export function partitionExampleSecretItems(
  items: readonly string[],
): { known: ExampleSecretItemId[]; unknownCount: number } {
  const vocabulary: readonly string[] = EXAMPLE_SECRET_ITEM_IDS;
  const known: ExampleSecretItemId[] = [];
  let unknownCount = 0;
  for (const item of items) {
    if (vocabulary.includes(item)) known.push(item as ExampleSecretItemId);
    else unknownCount += 1;
  }
  return { known, unknownCount };
}
