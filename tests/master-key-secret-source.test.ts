/**
 * **主密钥的第三个来源：Kubernetes Secret**（C3 台账待办「Secret 管理器取钥未实现」）。
 *
 * ## 这条待办是什么
 *
 * 主密钥此前只有**两个**来源：环境变量、文件（权限 0600）。
 * 文件来源读的是**运维自己放的文件** —— 挂进 Pod 的文件系统，
 * 同容器里的任何东西都读得到。
 *
 * ## 现在的形态
 *
 * 第三个来源：**Kubernetes Secret**（通过 **API** 读）⇒
 * 密钥**不进** Pod 的文件系统，只在**内存里**经过一次 API 调用。
 *
 * 三个来源**互斥** —— 配了不止一处 ⇒ **来源歧义 → 拒绝**（与两处时的口径一致）。
 *
 * ## 判据
 *
 * - **引用解析**：`<ns>/<name>/<key>` 解析；格式不对**拒绝**；
 * - **读取**：请求路径 / 认证头 / base64 解码 / **一个字节都不改**；
 * - **失败一律失败关闭**：token 读不到 · 404 · 403（提示 RBAC）· 非 200 · 键不存在
 *   → **明确失败**，绝不回落到「没有密钥」；
 * - **来源互斥**：三个来源配两处 ⇒ 拒绝；
 * - **形态校验**：从 Secret 读到的密钥**形态不合格** ⇒ 拒绝（不「修正后继续用」）。
 *
 * ## 盲区
 *
 * - **不连真实 Kubernetes** —— IO 全部**注入**（假 fetch / 假文件）；
 *   ⇒ **不覆盖** ServiceAccount token 的真实格式、集群 CA 的真实 PEM、
 *   `undici.Agent` 的真实 TLS 校验；
 * - **不覆盖** Secret 的**多键**与 `stringData` vs `data` 的差异
 *   （只读 `data[key]` 的 base64）；
 * - **不覆盖** helm chart 的 RBAC **实际生效**（只验证**渲染结果**）；
 * - **不覆盖** Secret 内容被**轮转**时的行为（网关在启动时取一次）。
 */
import { describe, expect, it } from 'vitest';
import { config } from '@eap/platform-core';
import { mutableConfig } from './helpers/mutable-config.js';
import {
  parseKubernetesSecretRef,
  readKubernetesSecret,
  type KubernetesSecretOptions,
} from '../packages/gateway/src/llm/kubernetes-secret.js';
import { resolveMasterKeyAsync } from '../packages/gateway/src/llm/master-key.js';

/** 改的是**被测模块用的那一份** config（包入口那份 —— 见 helpers/mutable-config.ts）。 */
const cfg = mutableConfig(config);

/** 一个形态合格的密钥（长度 ≥ 32，且没有首尾空白）。 */
const GOOD_KEY = 'a'.repeat(48);
/** 一个形态**不合格**的密钥（太短）。 */
const SHORT_KEY = 'too-short';

/** 造一个注入式 IO：记录请求，返回给定的响应。 */
function fakeIo(
  response: { status: number; body: string },
  captured: { url?: string; token?: string; ca?: string } = {},
): { io: NonNullable<KubernetesSecretOptions['io']>; captured: typeof captured } {
  return {
    io: {
      readFile: async (path: string) => {
        if (path.includes('token')) return 'fake-service-account-token';
        if (path.includes('ca.crt')) return '-----BEGIN CERTIFICATE-----fake-----END CERTIFICATE-----';
        throw new Error(`未预期的文件读取：${path}`);
      },
      request: async (url, options) => {
        captured.url = url;
        captured.token = options.token;
        captured.ca = options.ca;
        return response;
      },
    },
    captured,
  };
}

/** 一个 Secret 响应体。 */
function secretBody(data: Record<string, string>): string {
  return JSON.stringify({ data });
}

describe('Kubernetes Secret 引用的解析', () => {
  it('`<ns>/<name>/<key>` → 解析成功', () => {
    expect(parseKubernetesSecretRef('eap-app/eap-master/credential-master-key')).toEqual({
      namespace: 'eap-app',
      name: 'eap-master',
      key: 'credential-master-key',
    });
  });

  it('格式不对 → 拒绝（**不猜**）', () => {
    for (const bad of ['', 'only-one', 'ns/name', 'ns/name/key/extra', 'NS/Name/key', 'ns//key']) {
      expect(parseKubernetesSecretRef(bad)).toBeUndefined();
    }
  });
});

describe('从 Kubernetes Secret 读取', () => {
  it('成功：请求路径 / 认证头 / base64 解码都对，且**一个字节都不改**', async () => {
    const captured: { url?: string; token?: string; ca?: string } = {};
    const { io } = fakeIo(
      { status: 200, body: secretBody({ 'credential-master-key': Buffer.from(GOOD_KEY).toString('base64') }) },
      captured,
    );

    const result = await readKubernetesSecret(
      { namespace: 'eap-app', name: 'eap-master', key: 'credential-master-key' },
      { io },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('应当成功');
    // —— **一个字节都不改**（不 trim、不去 BOM）。
    expect(result.key).toBe(GOOD_KEY);
    expect(captured.url).toBe(
      'https://kubernetes.default.svc/api/v1/namespaces/eap-app/secrets/eap-master',
    );
    expect(captured.token).toBe('fake-service-account-token');
    // —— 用了**集群 CA** 校验服务端证书（容器里通常没有集群 CA 的根证书）。
    expect(captured.ca).toContain('BEGIN CERTIFICATE');
  });

  it('Secret 不存在（404）→ 明确失败', async () => {
    const { io } = fakeIo({ status: 404, body: '{"kind":"Status"}' });
    const result = await readKubernetesSecret(
      { namespace: 'eap-app', name: 'eap-master', key: 'k' },
      { io },
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('应当失败');
    expect(result.message).toMatch(/不存在/);
  });

  it('**无权**（403）→ 明确失败，且提示 RBAC', async () => {
    const { io } = fakeIo({ status: 403, body: '{"kind":"Status"}' });
    const result = await readKubernetesSecret(
      { namespace: 'eap-app', name: 'eap-master', key: 'k' },
      { io },
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('应当失败');
    expect(result.message).toMatch(/无权/);
    expect(result.message).toMatch(/Role/);
  });

  it('键不存在 → 明确失败（**不说**「读到了空」）', async () => {
    const { io } = fakeIo({ status: 200, body: secretBody({ other: 'eA==' }) });
    const result = await readKubernetesSecret(
      { namespace: 'eap-app', name: 'eap-master', key: 'missing' },
      { io },
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('应当失败');
    expect(result.message).toMatch(/没有键/);
  });

  it('ServiceAccount token 读不到 → 明确失败（**不回落到**「没有密钥」）', async () => {
    const io = {
      readFile: async () => {
        throw new Error('文件不存在');
      },
      request: async () => {
        throw new Error('不应发出请求');
      },
    };
    const result = await readKubernetesSecret(
      { namespace: 'eap-app', name: 'eap-master', key: 'k' },
      { io },
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('应当失败');
    expect(result.message).toMatch(/token/);
  });

  it('响应不是合法 JSON → 明确失败', async () => {
    const { io } = fakeIo({ status: 200, body: 'not json' });
    const result = await readKubernetesSecret(
      { namespace: 'eap-app', name: 'eap-master', key: 'k' },
      { io },
    );
    expect(result.ok).toBe(false);
  });
});

describe('主密钥解析：三个来源互斥', () => {
  const saved = {
    env: cfg.gateway.credentialMasterKey,
    file: cfg.gateway.credentialMasterKeyFile,
    secret: cfg.gateway.credentialMasterKeySecret,
  };

  function restore(): void {
    cfg.gateway.credentialMasterKey = saved.env;
    cfg.gateway.credentialMasterKeyFile = saved.file;
    cfg.gateway.credentialMasterKeySecret = saved.secret;
  }

  it('只配 Kubernetes Secret → 成功，且密钥**原样**取回', async () => {
    restore();
    try {
      cfg.gateway.credentialMasterKey = '';
      cfg.gateway.credentialMasterKeyFile = '';
      cfg.gateway.credentialMasterKeySecret = 'eap-app/eap-master/credential-master-key';

      const state = await resolveMasterKeyAsync({
        secretReader: async (ref) => {
          expect(ref).toEqual({
            namespace: 'eap-app',
            name: 'eap-master',
            key: 'credential-master-key',
          });
          return { ok: true, key: GOOD_KEY };
        },
      });

      expect(state.status).toBe('ok');
      expect(state.ring?.current.key).toBe(GOOD_KEY);
    } finally {
      restore();
    }
  });

  it('配**两处** → 来源歧义 → **拒绝**', async () => {
    restore();
    try {
      cfg.gateway.credentialMasterKey = GOOD_KEY;
      cfg.gateway.credentialMasterKeyFile = '';
      cfg.gateway.credentialMasterKeySecret = 'eap-app/eap-master/credential-master-key';

      const state = await resolveMasterKeyAsync();
      expect(state.status).toBe('invalid');
      expect(state.problem).toBe('ambiguous_source');
    } finally {
      restore();
    }
  });

  it('从 Secret 读到的密钥**形态不合格** → 拒绝（不「修正后继续用」）', async () => {
    restore();
    try {
      cfg.gateway.credentialMasterKey = '';
      cfg.gateway.credentialMasterKeyFile = '';
      cfg.gateway.credentialMasterKeySecret = 'eap-app/eap-master/credential-master-key';

      const state = await resolveMasterKeyAsync({
        secretReader: async () => ({ ok: true, key: SHORT_KEY }),
      });

      expect(state.status).toBe('invalid');
      expect(state.problem).toBe('too_short');
    } finally {
      restore();
    }
  });

  it('同步版遇到 Kubernetes Secret 来源 → **明确报 invalid**（不静默忽略）', async () => {
    restore();
    try {
      cfg.gateway.credentialMasterKey = '';
      cfg.gateway.credentialMasterKeyFile = '';
      cfg.gateway.credentialMasterKeySecret = 'eap-app/eap-master/credential-master-key';

      const { resolveMasterKey } = await import('../packages/gateway/src/llm/master-key.js');
      const state = resolveMasterKey();
      expect(state.status).toBe('invalid');
      expect(state.message).toMatch(/异步/);
    } finally {
      restore();
    }
  });
});
