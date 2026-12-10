/**
 * **外部 MCP 的重定向策略**（门控契约 §3 第 11 条）。
 *
 * ## 这条缺口是什么
 *
 * 外部 MCP 的目标地址要过白名单（`assertExternalMcpTargetAllowed`）——
 * 但那道白名单**只查了初始 URL**。
 * 如果外部 MCP 回一个 **307**，把客户端引到**白名单之外**的主机，
 * 白名单就**形同虚设** —— 平台会带着断言（**里面是真实身份**）连到那台主机上。
 *
 * MCP SDK 的默认行为**已经是**「只跟随同源重定向」（跨源不跟）——
 * 但**依赖默认值 = 依赖上游实现细节**：SDK 一改默认、或有人图省事传
 * `redirectPolicy: 'follow'`，这道门控就**静默失效**，而且**没有报错**。
 *
 * ## 现在的形态
 *
 * 平台**显式**声明 `redirectPolicy: 'same-origin'` → 这条门控由**本仓**负责。
 *
 * ## 判据（三条，缺一不可）
 *
 * 1. **行为判据**：白名单里的主机回 **307** → **未授权主机一个请求都收不到**；
 * 2. **反向对照**：**同源**的 307 → **照常跟随** —— 证明这条策略不是「一律不跟」
 *    （那会把合法的同源迁移也堵死）；
 * 3. **形态判据**：源码里**显式**写了 `redirectPolicy: 'same-origin'` ——
 *    因为**只靠行为判据会恒绿**（SDK 默认值就是同源），
 *    平台若哪天改成 `'follow'`，行为判据才会红 —— 但那时已经晚了一步。
 *    形态判据把「不依赖 SDK 默认值」这件事**变成可检查的**。
 *
 * ## 为什么用 **307** 而不是 302（这一点决定判据有没有意义）
 *
 * SDK 的 `followWithinOrigin` 只跟随**保留方法与请求体**的重定向：
 * **301 / 302 / 303 会把 POST 改成 GET** → 那种情况下 SDK **根本不会跟**，
 * 跟「同源还是跨源」**无关** → 用 302 写判据会得到一个
 * **因错得绿**的结果（测的是「302 不跟」，不是「跨源不跟」）。
 * **307 / 308 保留方法与请求体** → 此时唯一能阻止跟随的**只有 origin 判定**。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { McpClientManager } from '../packages/mcp-hub/src/client.js';

const SECRET = 'external-shared-secret-0123456789abcdef';

/** 调用者身份（外部 MCP 的断言里带的就是它）。 */
const IDENTITY = {
  tenantId: 't-1',
  userId: 'u-1',
  role: 'employee',
  deptId: 'dept-east',
  deptIds: ['dept-east'],
  sensitivity: 'internal' as const,
};

describe('外部 MCP 的重定向策略（§3 第 11 条）', () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await new Promise<void>((r) => s.close(() => r()));
    }
  });

  /** 起一个 HTTP server；handler 自己给。 */
  async function listen(handler: http.RequestListener): Promise<string> {
    const server = http.createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    return `http://127.0.0.1:${port}`;
  }

  it('白名单里的外部 MCP 回 **307 → 未授权主机**：**未授权主机一个请求都收不到**', async () => {
    // —— 「未授权主机」：记录自己收到过几个请求。
    let unauthorizedHits = 0;
    const unauthorizedUrl = await listen((_req, res) => {
      unauthorizedHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }));
    });

    // —— 「白名单里的外部 MCP」：**307**（保留方法与请求体）指向未授权主机。
    let sourceHits = 0;
    const sourceUrl = await listen((_req, res) => {
      sourceHits += 1;
      res.writeHead(307, { location: unauthorizedUrl });
      res.end();
    });

    const manager = new McpClientManager([
      {
        id: 'ext',
        url: sourceUrl,
        trust: 'external',
        audience: 'ext',
        assertionSecrets: [SECRET],
        allowedHosts: ['127.0.0.1'],
      },
    ]);

    // —— 调用**必须失败**（不是「悄悄连到未授权主机并成功」）。
    await expect(manager.callTool('ext', 'echo', { query: 'hi' }, IDENTITY)).rejects.toThrow();

    // —— **核心判据**：未授权主机**一个请求都没收到**。
    expect(unauthorizedHits).toBe(0);
    // —— 白名单里的那台**确实收到了**（证明不是「压根没连上」这种假绿）。
    expect(sourceHits).toBeGreaterThan(0);
  });

  it('**反向对照**：同源 307 **照常跟随**（这条策略不是「一律不跟」）', async () => {
    // —— **同一个 origin**（host + port 相同），只换路径。
    let followedHits = 0;
    const base = await listen((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(307, { location: '/mcp' });
        res.end();
        return;
      }
      followedHits += 1;
      // —— 故意回 **400**（不是合法的 MCP 响应）——
      //    这样握手**快速失败**，而不是让 SDK 干等协议响应。
      //    本用例要证的是「**跟到了**同源目标」，不是「跟到了之后能不能调通」。
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not an MCP endpoint' }));
    });

    const manager = new McpClientManager([
      {
        id: 'ext',
        url: `${base}/redirect`,
        trust: 'external',
        audience: 'ext',
        assertionSecrets: [SECRET],
        allowedHosts: ['127.0.0.1'],
      },
    ]);

    await expect(manager.callTool('ext', 'echo', { query: 'hi' }, IDENTITY)).rejects.toThrow();

    // —— 同源目标**被访问了** → 证明策略只挡**跨源**，不是「一律不跟」。
    expect(followedHits).toBeGreaterThan(0);
  });

  it('形态判据：平台**显式**声明 `redirectPolicy: \'same-origin\'`（不依赖 SDK 默认值）', () => {
    const src = readFileSync('packages/mcp-hub/src/client.ts', 'utf8');
    const at = src.indexOf('new StreamableHTTPClientTransport(');
    expect(at).toBeGreaterThan(-1);
    // —— 只看**构造点附近**的那一段，避免命中文件里别处的同名字符串。
    const window = src.slice(at, at + 1200);
    // —— 先去掉行注释 —— 否则**注释里**提到 `'follow'` 会被当成代码命中。
    const code = window.replace(/\/\/.*$/gm, '');
    expect(code).toMatch(/redirectPolicy:\s*'same-origin'/);
    // —— 且**不能**是 `'follow'`（那等于把白名单架空）。
    expect(code).not.toMatch(/redirectPolicy:\s*'follow'/);
  });
});
