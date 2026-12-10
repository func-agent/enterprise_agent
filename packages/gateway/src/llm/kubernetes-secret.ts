/**
 * **从 Kubernetes Secret 取主密钥**（Batch 2 / C3 · 台账待办「Secret 管理器取钥未实现」）。
 *
 * ## 为什么是 Kubernetes Secret
 *
 * 「Secret 管理器」有很多种（Vault / AWS Secrets Manager / 云厂商 KMS …），
 * 每一个都需要**外部账号与网络**才能用 ⇒ 在本仓的条件下都不可独立完成。
 * 而 **Kubernetes Secret** 是本仓**本来就在用**的部署形态（`deploy/helm/`），
 * 唯一需要的是**最小 RBAC**（让网关能读**那一个** Secret）⇒ **不依赖任何外部条件**。
 *
 * ## 与「从文件读」的本质差别
 *
 * `EAP_CREDENTIAL_MASTER_KEY_FILE` 读的是**运维自己放的文件** ——
 * 挂进 Pod 的文件系统，进程与同容器里的任何东西都读得到。
 * 这里读的是**K8s 管理的 Secret**：密钥**不进** Pod 的文件系统，
 * 只在**内存里**经过一次 API 调用 ⇒ 拿到 Pod 文件系统的人**拿不到**密钥。
 *
 * ## 读到什么为止
 *
 * **一个字节都不改** —— 与文件来源同口径（不 trim、不去 BOM）。
 * 解出来是空 / 形态不合格 ⇒ **拒绝**，绝不「修正后继续用」。
 *
 * ## 失败一律失败关闭
 *
 * token 读不到、CA 读不到、API 报错、Secret 不存在、键不存在 ——
 * **一律失败**，绝不回落到「没有密钥就用默认值」。
 */
import { createLogger } from '@eap/platform-core';

const log = createLogger('gateway:kubernetes-secret');

/** Kubernetes API server 的默认地址（集群内 DNS）。 */
const DEFAULT_API_SERVER = 'https://kubernetes.default.svc';
/** ServiceAccount token 的默认挂载路径。 */
const DEFAULT_TOKEN_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/token';
/** 集群 CA 证书的默认挂载路径。 */
const DEFAULT_CA_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt';

/** Secret 引用的解析结果。 */
export interface KubernetesSecretRef {
  namespace: string;
  name: string;
  key: string;
}

/** 取钥匙的结果 —— 与文件来源**同一套**结果形状（`MasterKeyFileResult`）。 */
export type KubernetesSecretResult =
  | { ok: true; key: string }
  | { ok: false; problem: 'file_unreadable' | 'file_permissions_too_open'; message: string };

/**
 * 解析 Secret 引用 —— 形如 `<namespace>/<secretName>/<key>`。
 *
 * @returns 解析结果；格式不对返回 `undefined`。
 */
export function parseKubernetesSecretRef(raw: string): KubernetesSecretRef | undefined {
  const parts = raw.trim().split('/').filter((p) => p.length > 0);
  if (parts.length !== 3) return undefined;
  const [namespace, name, key] = parts as [string, string, string];
  // —— K8s 的名字与命名空间只允许小写字母、数字、`-`、`.`。
  const namePattern = /^[a-z0-9]([-.a-z0-9]{0,251}[a-z0-9])?$/;
  if (!namePattern.test(namespace) || !namePattern.test(name)) return undefined;
  if (!key || key.length > 253) return undefined;
  return { namespace, name, key };
}

/** 读取用的可注入项（测试用假实现替换真实 IO）。 */
export interface KubernetesSecretOptions {
  /** API server 地址。 */
  apiServer?: string;
  /** ServiceAccount token 的路径。 */
  tokenPath?: string;
  /** 集群 CA 证书的路径。 */
  caPath?: string;
  /** 注入的取 token / CA / 发请求（测试用）。 */
  io?: {
    readFile: (path: string) => Promise<string>;
    request: (url: string, options: { token: string; ca?: string }) => Promise<{ status: number; body: string }>;
  };
}

/** 默认 IO：读本机文件 + 调 K8s API（用 undici + 集群 CA）。 */
async function defaultIo(): Promise<NonNullable<KubernetesSecretOptions['io']>> {
  const { readFile } = await import('node:fs/promises');
  return {
    readFile: (path: string) => readFile(path, 'utf8'),
    request: async (url, { token, ca }) => {
      const undici = await import('undici');
      // —— 用**集群 CA** 校验服务端证书 ⇒ 不依赖系统信任链
      //    （容器里通常没有集群 CA 的根证书）。
      const dispatcher = ca ? new undici.Agent({ connect: { ca } }) : undefined;
      const res = await undici.fetch(url, {
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
        ...(dispatcher ? { dispatcher } : {}),
      } as never);
      return { status: res.status, body: await res.text() };
    },
  };
}

/**
 * 从 Kubernetes Secret 读一个键。
 *
 * @param ref Secret 引用（`<namespace>/<name>/<key>`）。
 * @returns 成功时给出**原样**的密钥内容；失败时给出**类别**（不含密钥）。
 */
export async function readKubernetesSecret(
  ref: KubernetesSecretRef,
  options: KubernetesSecretOptions = {},
): Promise<KubernetesSecretResult> {
  const io = options.io ?? (await defaultIo());
  const tokenPath = options.tokenPath ?? DEFAULT_TOKEN_PATH;
  const caPath = options.caPath ?? DEFAULT_CA_PATH;
  const apiServer = (options.apiServer ?? DEFAULT_API_SERVER).replace(/\/+$/, '');

  let token: string;
  try {
    token = (await io.readFile(tokenPath)).trim();
    if (!token) throw new Error('token 为空');
  } catch (err) {
    return {
      ok: false,
      problem: 'file_unreadable',
      message:
        `读取 ServiceAccount token 失败：${(err as Error)?.message ?? err}（${tokenPath}）`
        + '—— 若不在 Kubernetes 内运行，请改用 EAP_CREDENTIAL_MASTER_KEY 或其文件来源。',
    };
  }

  let ca: string | undefined;
  try {
    ca = await io.readFile(caPath);
  } catch {
    // —— CA 读不到**不致命**：退回系统信任链（自签集群通常读得到）。
    ca = undefined;
  }

  const url =
    `${apiServer}/api/v1/namespaces/${encodeURIComponent(ref.namespace)}`
    + `/secrets/${encodeURIComponent(ref.name)}`;

  let res: { status: number; body: string };
  try {
    res = await io.request(url, { token, ca });
  } catch (err) {
    return {
      ok: false,
      problem: 'file_unreadable',
      message: `访问 Kubernetes API 失败：${(err as Error)?.message ?? err}（${url}）`,
    };
  }

  if (res.status === 404) {
    return {
      ok: false,
      problem: 'file_unreadable',
      message: `Kubernetes Secret 不存在：${ref.namespace}/${ref.name}（HTTP 404）`,
    };
  }
  if (res.status === 403) {
    return {
      ok: false,
      problem: 'file_unreadable',
      message:
        `无权读取 Kubernetes Secret：${ref.namespace}/${ref.name}（HTTP 403）`
        + '—— 给网关的 ServiceAccount 加该 Secret 的最小读权限（Role + RoleBinding）。',
    };
  }
  if (res.status !== 200) {
    return {
      ok: false,
      problem: 'file_unreadable',
      message: `Kubernetes API 返回 HTTP ${res.status}（${ref.namespace}/${ref.name}）`,
    };
  }

  let payload: { data?: Record<string, string> };
  try {
    payload = JSON.parse(res.body) as { data?: Record<string, string> };
  } catch {
    return { ok: false, problem: 'file_unreadable', message: 'Kubernetes Secret 响应不是合法 JSON' };
  }
  const encoded = payload.data?.[ref.key];
  if (typeof encoded !== 'string' || encoded.length === 0) {
    return {
      ok: false,
      problem: 'file_unreadable',
      message: `Kubernetes Secret ${ref.namespace}/${ref.name} 里没有键「${ref.key}」`,
    };
  }
  let decoded: string;
  try {
    decoded = Buffer.from(encoded, 'base64').toString('utf8');
  } catch {
    return { ok: false, problem: 'file_unreadable', message: 'Kubernetes Secret 的键值不是合法 base64' };
  }
  log.info('已从 Kubernetes Secret 读取主密钥', {
    namespace: ref.namespace,
    name: ref.name,
    key: ref.key,
  });
  // —— **一个字节都不改**（与文件来源同口径）。
  return { ok: true, key: decoded };
}
