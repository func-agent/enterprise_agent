/**
 * **出网旁路的守卫**（Batch 2 / C2 门控契约 §3 第 5 / 6 / 7 条）。
 *
 * ## 这三条以前是**旁路**
 *
 * | # | 出网面 | 以前 | 后果 |
 * |---|---|---|---|
 * | 5 | 检索后端（Infinity / RAGFlow） | `node:http` **直连** | 既不过应用层白名单，**也根本不经 Envoy** → 网络层白名单也兜不住 |
 * | 6 | OTLP / Langfuse 导出 | 裸 `fetch` | 同上（可配的外部地址 = 一条不经唯一出口的路） |
 * | 7 | 自定义 Provider 的 `dynamicHost` | 判「hostname **等于**它」 | 那**恒真**（主机名就来自同一个 `baseUrl`）→ 应用层白名单**形同虚设** |
 *
 * ## 现在
 *
 * 判定收敛到**一处**：`platform-core` 的 `egress-policy.ts`
 * （`platform-core` 是 `gateway` 与 `mcp-hub` **都能**依赖的底座）。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  egressRejectionReason,
  isCommercialEgressHost,
  isEgressTargetAllowed,
  isInternalEgressHost,
} from '@eap/platform-core';
import { assertEgressAllowed } from '../packages/gateway/src/llm/providers.js';
import { jsonRequest } from '../packages/mcp-hub/src/retrieval/http-json.js';
import { TracingService } from '../packages/gateway/src/observability/tracing.js';

describe('出网主机判定（platform-core 的统一口径）', () => {
  it('商业 API：只认 `EGRESS_ALLOWED_HOSTS`', () => {
    expect(isCommercialEgressHost('api.openai.com')).toBe(true);
    // —— 子域也算。
    expect(isCommercialEgressHost('vpc.api.openai.com')).toBe(true);
    expect(isCommercialEgressHost('evil.com')).toBe(false);
    expect(isCommercialEgressHost('openai.com.attacker.net')).toBe(false);
  });

  it('内网 / 集群服务名：环回、私有网段、裸主机名', () => {
    expect(isInternalEgressHost('127.0.0.1')).toBe(true);
    expect(isInternalEgressHost('localhost')).toBe(true);
    expect(isInternalEgressHost('10.1.2.3')).toBe(true);
    expect(isInternalEgressHost('192.168.1.10')).toBe(true);
    expect(isInternalEgressHost('172.16.0.5')).toBe(true);
    // —— **裸主机名** = 集群内的 docker 服务名。
    expect(isInternalEgressHost('infinity-ragflow')).toBe(true);
    // —— 带点的**不是**集群服务名。
    expect(isInternalEgressHost('evil.com')).toBe(false);
    expect(isInternalEgressHost('8.8.8.8')).toBe(false);
  });

  it('商业 API 类目标：**不**放行内网（两套规则互斥）', () => {
    // —— 内网地址在商业 API 这条路上**不算**合法目标：
    //    否则嵌入请求会把业务数据发到外部（门控契约 §2「出站调用 × 出站策略」）。
    expect(isEgressTargetAllowed('10.1.2.3', false)).toBe(false);
    expect(isEgressTargetAllowed('api.openai.com', false)).toBe(true);
  });

  it('自建服务类目标：白名单 **或** 内网都放行', () => {
    expect(isEgressTargetAllowed('10.1.2.3', true)).toBe(true);
    expect(isEgressTargetAllowed('infinity-ragflow', true)).toBe(true);
    expect(isEgressTargetAllowed('api.openai.com', true)).toBe(true);
    expect(isEgressTargetAllowed('evil.com', true)).toBe(false);
  });

  it('拒绝文案要说清**是哪条路**被拦、**怎么**修', () => {
    const reason = egressRejectionReason('evil.com', '检索后端', true);
    expect(reason).toContain('检索后端');
    expect(reason).toContain('evil.com');
    expect(reason).toContain('EGRESS_ALLOWED_HOSTS');
  });
});

describe('缺口 #7：自定义 Provider 的 dynamicHost 不再是恒真', () => {
  it('公网主机**既不在白名单里、也不是内网** → 拒绝', () => {
    // —— 以前这个判断是「hostname === dynamicHost」→ **恒真** → 形同虚设。
    expect(() => assertEgressAllowed('http://evil.example.com/v1', 'evil.example.com')).toThrowError(
      /出网守卫拒绝/,
    );
  });

  it('内网 / 集群服务名 → 放行（自建 Provider 的正常形态）', () => {
    expect(() => assertEgressAllowed('http://tei:8000/v1', 'tei')).not.toThrow();
    expect(() => assertEgressAllowed('http://10.1.2.3:8000/v1', '10.1.2.3')).not.toThrow();
  });

  it('白名单里的商业 API → 放行', () => {
    expect(() => assertEgressAllowed('https://api.openai.com/v1', 'api.openai.com')).not.toThrow();
  });

  it('内置商业 Provider（**无** dynamicHost）仍然**只认白名单**', () => {
    expect(() => assertEgressAllowed('https://evil.example.com/v1')).toThrowError(/出网守卫拒绝/);
    // —— 内网地址在商业 API 这条路上也不放行。
    expect(() => assertEgressAllowed('http://10.1.2.3:8000/v1')).toThrowError(/出网守卫拒绝/);
  });
});

describe('缺口 #5：检索后端必须过出网守卫', () => {
  it('公网主机 → **在发请求之前**就拒绝', async () => {
    // —— 断言的是「抛的是出网守卫的错」，不是「连不上」。
    //    连不上会是 ECONNREFUSED —— 两者可区分 ✓。
    await expect(
      jsonRequest({ method: 'POST', url: 'http://evil.example.com/search', body: { q: 'x' } }),
    ).rejects.toThrowError(/出网守卫拒绝/);
  });

  it('内网 / 集群服务名 → 放行（会真的去连 → 连不上是**另一种**错）', async () => {
    // —— 证明它**过了守卫**（否则报的是「出网守卫拒绝」）。
    await expect(
      jsonRequest({ method: 'POST', url: 'http://127.0.0.1:1/search', body: { q: 'x' } }),
    ).rejects.not.toThrowError(/出网守卫拒绝/);
  });
});

describe('缺口 #6：OTLP / Langfuse 导出必须过出网守卫', () => {
  it('公网主机 → **一个请求都不发**', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    try {
      const service = new TracingService({} as never, {
        otlpEndpoint: 'http://evil.example.com',
        timeoutMs: 1_000,
      } as never);
      await service.exportSpan({ traceId: 't1', name: 'n', spanId: 's1', attributes: {} } as never);
      expect(spy, '被出网守卫拒绝时**不得**发出任何请求').not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('内网地址 → 放行（会真的去发请求）', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    try {
      const service = new TracingService({} as never, {
        otlpEndpoint: 'http://127.0.0.1:9',
        timeoutMs: 1_000,
      } as never);
      await service.exportSpan({ traceId: 't2', name: 'n', spanId: 's2', attributes: {} } as never);
      expect(spy, '内网目标应当**真的**发出去').toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});


describe('OTLP 在代理开启时的内网 / 外网分流', () => {
  async function listen(server: import('node:http').Server): Promise<number> {
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    return (server.address() as import('node:net').AddressInfo).port;
  }

  async function close(server: import('node:http').Server): Promise<void> {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  it('内网 Langfuse 直连，外部白名单目标仍走代理', async () => {
    const { default: http } = await import('node:http');
    const { config } = await import('@eap/platform-core');
    const { mutableConfig } = await import('./helpers/mutable-config.js');
    const cfg = mutableConfig(config);
    let internalTargetRequests = 0;
    let externalTargetRequests = 0;
    let proxyRequests = 0;
    const internalTarget = http.createServer((_req, res) => { internalTargetRequests++; res.end('{}'); });
    const externalTarget = http.createServer((_req, res) => { externalTargetRequests++; res.end('{}'); });
    const proxy = http.createServer((_req, res) => { proxyRequests++; res.end('{}'); });
    const internalPort = await listen(internalTarget);
    const externalPort = await listen(externalTarget);
    const proxyPort = await listen(proxy);
    const original = cfg.gateway.egressProxyUrl;
    cfg.gateway.egressProxyUrl = `http://127.0.0.1:${proxyPort}`;
    try {
      // 5s：全量并行跑时本机负载可能让环回请求排队超过 1s；超时被 catch 后
      // 断言看到 proxyRequests=0 会随机变红（2026-12-26 全量跑实测踩到）。
      const internal = new TracingService({} as never, {
        otlpEndpoint: `http://127.0.0.1:${internalPort}`, timeoutMs: 5_000,
      } as never);
      await internal.exportSpan({ traceId: 'internal', name: 'n', spanId: 's1', attributes: {} } as never);
      expect({ internalTargetRequests, proxyRequests }).toEqual({ internalTargetRequests: 1, proxyRequests: 0 });

      const external = new TracingService({} as never, {
        otlpEndpoint: `http://api.openai.com:${externalPort}`, timeoutMs: 5_000,
      } as never);
      await external.exportSpan({ traceId: 'external', name: 'n', spanId: 's2', attributes: {} } as never);
      expect({ externalTargetRequests, proxyRequests }).toEqual({ externalTargetRequests: 0, proxyRequests: 1 });
    } finally {
      cfg.gateway.egressProxyUrl = original;
      await Promise.all([close(internalTarget), close(externalTarget), close(proxy)]);
    }
  });
});
