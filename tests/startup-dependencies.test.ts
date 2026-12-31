import net, { type AddressInfo, type Server, type Socket } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from 'pg';
import { describe, expect, it } from 'vitest';
import { MemoryCache, RedisCache } from '../packages/platform-core/src/cache.js';
import { PgMetadataStore } from '../packages/platform-core/src/store/pg.js';
import { RedisWorkflowConcurrencyPort } from '../packages/agent-core/src/workflow/redis-concurrency.js';
import { createServer } from '../packages/gateway/src/server.js';
import type { AppContext } from '../packages/gateway/src/context.js';

async function listen(server: Server, port = 0): Promise<number> {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function closeServer(server: Server, sockets: Set<Socket>): Promise<void> {
  for (const socket of sockets) socket.destroy();
  if (server.listening) {
    server.close();
    await once(server, 'close');
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('等待条件超时');
    await delay(25);
  }
}

function silentServer() {
  const sockets = new Set<Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    socket.on('data', () => undefined);
  });
  return { server, sockets };
}

function postgresStallServer() {
  const sockets = new Set<Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    let input = Buffer.alloc(0);
    let ready = false;
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    socket.on('data', (chunk) => {
      if (ready) return;
      input = Buffer.concat([input, chunk]);
      while (input.length >= 4 && input.length >= input.readUInt32BE(0)) {
        const length = input.readUInt32BE(0);
        const packet = input.subarray(0, length);
        input = input.subarray(length);
        if (length === 8 && packet.readUInt32BE(4) === 80877103) {
          socket.write('N');
          continue;
        }
        const authOk = Buffer.alloc(9);
        authOk.write('R', 0);
        authOk.writeUInt32BE(8, 1);
        authOk.writeUInt32BE(0, 5);
        const readyForQuery = Buffer.alloc(6);
        readyForQuery.write('Z', 0);
        readyForQuery.writeUInt32BE(5, 1);
        readyForQuery.write('I', 5);
        socket.write(Buffer.concat([authOk, readyForQuery]));
        ready = true;
      }
    });
  });
  return { server, sockets };
}

function redisHandshakeServer() {
  const sockets = new Set<Socket>();
  const hello = [
    '%7\r\n',
    '$6\r\nserver\r\n$5\r\nredis\r\n',
    '$7\r\nversion\r\n$5\r\n7.0.0\r\n',
    '$5\r\nproto\r\n:3\r\n',
    '$2\r\nid\r\n:1\r\n',
    '$4\r\nmode\r\n$10\r\nstandalone\r\n',
    '$4\r\nrole\r\n$6\r\nmaster\r\n',
    '$7\r\nmodules\r\n*0\r\n',
  ].join('');
  const server = net.createServer((socket) => {
    sockets.add(socket);
    let handshaken = false;
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    socket.on('data', () => {
      if (handshaken) return;
      handshaken = true;
      socket.write(`${hello}+OK\r\n+OK\r\n+OK\r\n`);
    });
  });
  return { server, sockets };
}

describe('启动依赖时间预算与缓存降级', () => {
  it('Redis 接受 TCP 但不回握手时在总预算内失败并释放连接', async () => {
    const { server, sockets } = silentServer();
    const port = await listen(server);
    const cache = new RedisCache(`redis://127.0.0.1:${port}`, {
      connectTimeoutMs: 50,
      initTimeoutMs: 150,
      maxConnectRetries: 3,
    });
    try {
      await expect(cache.init()).rejects.toThrow('Redis 初始化总超时（150ms）');
      await waitFor(() => sockets.size === 0);
    } finally {
      await cache.close();
      await closeServer(server, sockets);
    }
  });

  it('工作流 Redis 握手不回包也不能挂住 Agent 启动', async () => {
    const { server, sockets } = silentServer();
    const port = await listen(server);
    try {
      await expect(RedisWorkflowConcurrencyPort.connect(`redis://127.0.0.1:${port}`, {
        connectTimeoutMs: 50,
        initTimeoutMs: 150,
        maxConnectRetries: 3,
      })).rejects.toThrow('工作流 Redis 初始化总超时（150ms）');
      await waitFor(() => sockets.size === 0);
    } finally {
      await closeServer(server, sockets);
    }
  });

  it('Redis 首次连接仍按配置次数重试，不会无限等待', async () => {
    const { server, sockets } = silentServer();
    const port = await listen(server);
    await closeServer(server, sockets);
    const cache = new RedisCache(`redis://127.0.0.1:${port}`, {
      connectTimeoutMs: 100,
      initTimeoutMs: 1_500,
      maxConnectRetries: 2,
    });
    await expect(cache.init()).rejects.toThrow('Redis 连接失败，已重试 2 次');
    await cache.close();
  });

  it('Redis 运行期断线使用内存缓存，服务恢复后自动切回 Redis', async () => {
    const { server, sockets } = redisHandshakeServer();
    const port = await listen(server);
    const cache = new RedisCache(`redis://127.0.0.1:${port}`, {
      connectTimeoutMs: 100,
      initTimeoutMs: 1_000,
      maxConnectRetries: 1,
    });
    try {
      await cache.init();
      expect(cache.health()).toEqual({ active: 'redis', status: 'ok' });
      await closeServer(server, sockets);
      await waitFor(() => cache.health().status === 'degraded');
      await cache.set('review-cache', { source: 'memory' });
      expect(await cache.get('review-cache')).toEqual({ source: 'memory' });
      expect(await cache.incr('review-qps', 60)).toBe(1);
      await delay(800);
      server.listen(port, '127.0.0.1');
      await once(server, 'listening');
      await waitFor(() => cache.health().status === 'ok', 6_000);
      expect(cache.health()).toEqual({ active: 'redis', status: 'ok' });
    } finally {
      await cache.close();
      await closeServer(server, sockets);
    }
  });

  it('健康接口明确暴露缓存降级，不再只返回固定 ok', async () => {
    const app = createServer({
      cache: new MemoryCache('测试降级'),
      store: { kind: 'sqlite' },
    } as unknown as AppContext);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${address.port}/healthz`);
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.eap.cache).toMatchObject({ active: 'memory', status: 'degraded', reason: '测试降级' });
      // 存储同样报「配置的档位 + 实际引擎」，两个字段必须都在。
      expect(body.eap.store).toMatchObject({ configured: 'metadata', backend: 'sqlite' });
      // 未处理 rejection 的计数也在健康面里（只有数字，没有错误文本）。
      expect(body.eap.unhandledRejections).toMatchObject({ total: 0 });
      expect(JSON.stringify(body.eap.unhandledRejections)).not.toContain('error');
    } finally {
      server.close();
      await once(server, 'close');
    }
  });

  it('网关统一安全响应头齐全（nosniff / Referrer-Policy / Permissions-Policy / CSP / 去 x-powered-by）', async () => {
    const app = createServer({
      cache: new MemoryCache('测试降级'),
      store: { kind: 'sqlite' },
    } as unknown as AppContext);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${address.port}/healthz`);
      expect(response.status).toBe(200);
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
      expect(response.headers.get('permissions-policy')).toBe('camera=(), microphone=(), geolocation=()');
      expect(response.headers.get('x-frame-options')).toBe('DENY');
      expect(response.headers.get('content-security-policy')).toBe("default-src 'none'; frame-ancestors 'none'");
      expect(response.headers.get('x-powered-by')).toBeNull();
      // 错误路径（鉴权拦截/404 兜底）同样带安全头
      const missing = await fetch(`http://127.0.0.1:${address.port}/definitely-not-here`);
      expect([401, 404]).toContain(missing.status);
      expect(missing.headers.get('x-content-type-options')).toBe('nosniff');
      expect(missing.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    } finally {
      server.close();
      await once(server, 'close');
    }
  });

  it('存活探针不能因为可选观测字段缺失就 500', async () => {
    // /healthz 是编排系统的存活探针：它 500 会被判定成「进程已死」并重启，
    // 比它本来要报的问题严重得多。所以任何可选字段缺失都必须降级而不是抛错。
    const app = createServer({
      cache: new MemoryCache('测试降级'),
      store: { kind: 'sqlite' },
      // 刻意**不给** rejections
    } as unknown as AppContext);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${address.port}/healthz`);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.ok).toBe(true);
      expect(body.eap.unhandledRejections).toMatchObject({ total: 0 });
    } finally {
      server.close();
      await once(server, 'close');
    }
  });

  it('PostgreSQL 查询不回包时客户端查询超时并销毁初始化连接', async () => {
    const { server, sockets } = postgresStallServer();
    const port = await listen(server);
    const store = new PgMetadataStore(`postgres://review@127.0.0.1:${port}/review?sslmode=disable`, {
      connectTimeoutMs: 100,
      statementTimeoutMs: 50,
      initQueryTimeoutMs: 100,
      initTimeoutMs: 1_000,
    });
    try {
      await expect(store.init()).rejects.toThrow(/阶段 BEGIN.*Query read timeout/);
      await waitFor(() => sockets.size === 0);
    } finally {
      await store.close();
      await closeServer(server, sockets);
    }
  });

  it('PostgreSQL 整体初始化超时会终止连接，不留后台初始化', async () => {
    const { server, sockets } = postgresStallServer();
    const port = await listen(server);
    const store = new PgMetadataStore(`postgres://review@127.0.0.1:${port}/review?sslmode=disable`, {
      connectTimeoutMs: 100,
      statementTimeoutMs: 50,
      initQueryTimeoutMs: 1_000,
      initTimeoutMs: 150,
    });
    try {
      await expect(store.init()).rejects.toThrow('PostgreSQL 初始化总超时（150ms，阶段 BEGIN）');
      await waitFor(() => sockets.size === 0);
    } finally {
      await store.close();
      await closeServer(server, sockets);
    }
  });
});

const postgresUrl = process.env.WORKFLOW_TEST_POSTGRES_URL;
const postgresSuite = postgresUrl ? describe : describe.skip;

postgresSuite('PostgreSQL 服务端语句时间预算（真实 PG）', () => {
  it('等待初始化锁超过 statement_timeout 时明确失败并可回滚释放', async () => {
    const locker = new Client({ connectionString: postgresUrl });
    await locker.connect();
    const store = new PgMetadataStore(postgresUrl!, {
      statementTimeoutMs: 100,
      initQueryTimeoutMs: 1_000,
      initTimeoutMs: 2_000,
    });
    try {
      await locker.query('BEGIN');
      await locker.query('SELECT pg_advisory_xact_lock(1163155543)');
      await expect(store.init()).rejects.toThrow(/advisory_lock.*statement timeout/);
    } finally {
      await store.close();
      await locker.query('ROLLBACK').catch(() => undefined);
      await locker.end();
    }
  });
});
