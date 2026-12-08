/**
 * **异步路由不许挂起**（Batch 2 / C3 顺带修掉的既有缺陷的形态守卫）。
 *
 * ## 原来的缺陷（2026-12-08 实测）
 *
 * Express 4 **不会接管 async handler 抛出的 rejected promise**。
 * 网关的 34 条管理路由里只有 6 条包了 `asyncHandler` ——
 * 剩下 28 条一旦在 async 体内抛错，请求会**永久挂起**：
 * 浏览器一直转圈到超时，后端连接被占住，错误只落在日志里。
 *
 * 实测症状：`GET /v1/admin/providers` 在处理过程中抛错时，
 * 请求 20 秒超时而不是返回 500 —— 浏览器一直转圈，后端连接被占住，
 * 错误只落在日志里。
 *
 * ⚠ **归因要准确**：最初的用例是靠「ctx 缺 `masterKey`」触发 TypeError 的，
 * 但复核时发现**真正先抛的是 `requireIdentity`（请求没带身份）**——
 * 也就是说那条用例当时测到的其实是「未认证被拒」，
 * 而**不是**「业务依赖在异步体内抛错」。现已补上身份中间件与策略桩，
 * 让请求**真的走到业务依赖**上再抛错。
 *
 * ## 为什么要有这道守卫
 *
 * 逐条 call site 包 `asyncHandler` 很容易漏 —— 漏一处的代价是「请求永久挂起」，
 * 而且**没有任何测试会红**（挂起不是失败，是「没响应」）。
 * 所以这里用**形态**来守：扫全部路由注册，找出「async handler 但没包 asyncHandler」的。
 *
 * 判据自检：**正反成对** —— 既扫真实源码，又用构造源码证明「漏包会被抓住」。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { adminRoutes } from '../packages/gateway/src/routes/admin.js';

const repo = (rel: string) => fileURLToPath(new URL(`../${rel}`, import.meta.url));

/** 一条路由注册。 */
interface RouteRegistration {
  /** 源码里的行号（1 起）。 */
  line: number;
  method: string;
  /** 路径字面量。 */
  path: string;
  /** handler 参数原文。 */
  handler: string;
}

/**
 * 找到与 `openIndex` 处左括号配对的右括号。
 *
 * 跳过字符串字面量（单引号 / 双引号 / 模板串）与转义，
 * 否则路径里的括号会让配对错位。
 */
function findMatchingParen(source: string, openIndex: number): number {
  let depth = 0;
  let i = openIndex;
  let quote: string | null = null;
  while (i < source.length) {
    const ch = source[i]!;
    if (quote) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

/** 按顶层逗号切分参数（括号 / 字符串内部���逗号不算）。 */
function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      current += ch;
      if (ch === '\\') {
        current += text[i + 1] ?? '';
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

/** 扫出一份源码里的所有路由注册。 */
export function scanRouteRegistrations(source: string): RouteRegistration[] {
  const found: RouteRegistration[] = [];
  const re = /router\.(get|post|put|delete|patch)\(/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    const openIndex = match.index + match[0].length - 1;
    const closeIndex = findMatchingParen(source, openIndex);
    if (closeIndex < 0) continue;
    const call = source.slice(openIndex + 1, closeIndex);
    const parts = splitTopLevel(call);
    const handler = (parts[parts.length - 1] ?? '').trim();
    const path = (parts[0] ?? '').trim().replace(/^['"`]|['"`]$/g, '');
    found.push({
      line: source.slice(0, match.index).split('\n').length,
      method: match[1]!,
      path,
      handler,
    });
  }
  return found;
}

/**
 * 找出「async handler 但没包 `asyncHandler`」的路由。
 *
 * **盲区**：handler 是**具名函数引用**时判不出来
 * （源码里没有 `async` 关键字，也看不出它是不是异步的）。
 * 本仓目前没有这种写法，但将来有人写 `router.get('/x', handleX)` 就可能漏。
 */
export function findUnwrappedAsyncRoutes(source: string): string[] {
  const problems: string[] = [];
  for (const route of scanRouteRegistrations(source)) {
    const isAsync = /\basync\b/.test(route.handler);
    if (!isAsync) continue;
    if (route.handler.includes('asyncHandler(')) continue;
    problems.push(`第 ${route.line} 行 ${route.method.toUpperCase()} ${route.path}`);
  }
  return problems;
}

/** 递归列出目录下的 .ts 文件。 */
function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listTsFiles(full));
    else if (full.endsWith('.ts')) out.push(full);
  }
  return out;
}

describe('异步路由守卫（不许挂起）', () => {
  const targets = [
    ...listTsFiles(repo('packages/gateway/src/routes')),
    ...listTsFiles(repo('packages/agent-core/src')),
  ].filter((f) => !f.endsWith('async-handler.ts'));

  it('所有 async 路由都包了 asyncHandler', () => {
    const problems: string[] = [];
    for (const file of targets) {
      const source = readFileSync(file, 'utf8');
      for (const problem of findUnwrappedAsyncRoutes(source)) {
        problems.push(`${file.replace(`${repo('.')}/`, '')} ${problem}`);
      }
    }
    expect(problems, `未包 asyncHandler 的路由（会永久挂起）：\n${problems.join('\n')}`).toEqual([]);
  });

  it('扫出来的路由数量不为零（守卫本身没扫空）', () => {
    let total = 0;
    for (const file of targets) {
      total += scanRouteRegistrations(readFileSync(file, 'utf8')).length;
    }
    expect(total).toBeGreaterThan(30);
  });

  it('反向对照：漏包 asyncHandler 必须被抓到', () => {
    const broken = [
      "router.get('/v1/a', async (req: Request, res: Response) => {",
      '  res.json({});',
      '});',
      "router.post('/v1/b', asyncHandler(async (req: Request, res: Response) => {",
      '  res.json({});',
      '}));',
    ].join('\n');
    expect(findUnwrappedAsyncRoutes(broken)).toEqual(['第 1 行 GET /v1/a']);
  });

  it('反向对照：同步路由不误报', () => {
    const sync = ["router.get('/v1/a', (req: Request, res: Response) => {", '  res.json({});', '});'].join('\n');
    expect(findUnwrappedAsyncRoutes(sync)).toEqual([]);
  });

  it('反向对照：路径里有括号时配对不错位', () => {
    const tricky = [
      "router.get('/v1/a/:id(备注)', async (req: Request, res: Response) => {",
      '  res.json({});',
      '});',
    ].join('\n');
    expect(findUnwrappedAsyncRoutes(tricky)).toEqual(['第 1 行 GET /v1/a/:id(备注)']);
  });
});

describe('管理接口的异步失败返回 500 而不是挂起', () => {
  it('依赖抛错时返回 500（原来会一直挂起）', async () => {
    const app = express();
    app.use(express.json());
    // 装一个最小可用的身份中间件：**必须先过认证与策略**，
    // 才能让请求真的走到业务依赖上 —— 否则测到的是「未认证被拒」，
    // 而不是「异步体内的失败有没有变成 500」。
    app.use((req, _res, next) => {
      req.identity = { userId: 'u-1', role: 'admin' } as never;
      next();
    });
    // ctx 里让**凭证清单**在读取时抛错 ——
    // 这条用例刻意**不依赖 C3 的主密钥**：它要证明的是
    // 「任何异步体内的失败都会变成 500，而不是让请求永久挂着」，
    // 而不是「主密钥这个特定依赖怎么表现」。
    const ctx = {
      policy: { evaluate: () => ({ allowed: true, matched: [], reason: 'default' }) },
      credentials: {
        list: () => {
          throw new Error('凭证服务不可用');
        },
      },
    };
    app.use(adminRoutes(ctx as never));
    // 兜底错误中间件：模拟网关 server.ts 的挂载
    app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(500).json({ error: 'internal_error' });
    });

    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(`http://127.0.0.1:${port}/v1/admin/providers`, {
        headers: { 'x-test-user': 'admin' },
        signal: controller.signal,
      });
      clearTimeout(timer);
      expect(res.status).toBe(500);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
