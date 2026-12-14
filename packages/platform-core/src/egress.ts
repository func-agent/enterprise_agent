import { config } from './config.js';
import { createLogger } from './logger.js';

const log = createLogger('platform:egress');
let agentPromise: Promise<unknown> | null = null;
let agentForUrl = '';

async function proxyAgent(proxyUrl: string): Promise<unknown> {
  if (!agentPromise || agentForUrl !== proxyUrl) {
    agentForUrl = proxyUrl;
    agentPromise = (async () => {
      const undici = await import('undici');
      const agent = new undici.ProxyAgent(proxyUrl);
      log.info('出网代理已启用', { proxyUrl });
      return agent;
    })().catch((error) => {
      agentPromise = null;
      agentForUrl = '';
      throw new Error(`出网代理客户端加载失败，已拒绝直连：${error instanceof Error ? error.message : String(error)}`);
    });
  }
  return agentPromise;
}

/**
 * 经部署侧正向代理访问外部 HTTP；代理加载失败时 fail closed。
 *
 * ## 重定向一律**不跟随**
 *
 * `redirect: 'manual'` 是**强制**的（不是默认值）：跟随重定向等于让对端
 * 把我们送到任意主机 —— 主机白名单（工作流 http 节点）会在第一跳生效，
 * 第二跳就绕过去了。要跟就得由调用方**逐跳复检**后再自己发。
 */
export async function egressFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const proxyUrl = config.gateway.egressProxyUrl?.trim();
  const safeInit: RequestInit = { ...init, redirect: 'manual' };
  if (!proxyUrl) return fetch(url, safeInit);
  const [agent, undici] = await Promise.all([proxyAgent(proxyUrl), import('undici')]);
  return undici.fetch(url, { ...safeInit, dispatcher: agent } as never) as unknown as Promise<Response>;
}

/**
 * 启动守卫：生产形态必须配置出网代理，否则拒绝启动。
 *
 * 与网关的口径一致（见 `gateway/llm/egress.ts` 的同名守卫）：漏配代理 =
 * 所有出网流量绕过唯一出口。工作流的 http 节点也要出网，所以 agent-core 与
 * workflow-worker 同样要过这道闸。
 */
export function assertEgressProxyConfigured(env: string = process.env.EAP_ENVIRONMENT ?? 'local'): void {
  const isProd = /^(prod|production|staging)$/i.test(env);
  if (!isProd) return;
  const proxyUrl = config.gateway.egressProxyUrl?.trim();
  if (!proxyUrl) {
    throw new Error(
      `EAP_ENVIRONMENT=${env} 要求配置出网代理，但 EGRESS_PROXY_URL 为空。` +
        '按 9.3 网络要求，出网必须经唯一出口，拒绝启动。',
    );
  }
  log.info('出网代理配置校验通过', { proxyUrl, env });
}
