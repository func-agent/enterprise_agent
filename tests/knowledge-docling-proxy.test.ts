/**
 * Docling 代理脚本契约测试（假 Docling Serve 服务）：
 *   - POST /parse 把 PDF 二进制转成 Docling /v1/convert/source 请求；
 *   - 把 docling 的 md_content + json_content 归一化为 ParsedDocument，保留 prov.page_no 页码；
 *   - Docling 报错时返回 502。
 */
import { describe, expect, it, afterEach } from 'vitest';
import express from 'express';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';

let servers: Array<ReturnType<express.Express['listen']>> = [];
let children: ChildProcess[] = [];
afterEach(async () => {
  for (const child of children) child.kill('SIGTERM');
  children = [];
  for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
  servers = [];
});

async function freePort(): Promise<number> {
  return await new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as AddressInfo).port;
      srv.close(() => resolvePort(port));
    });
  });
}

async function startFakeDocling(handler: (body: any, res: express.Response) => void): Promise<string> {
  const app = express();
  app.use(express.json({ limit: '20mb' }));
  app.post('/v1/convert/source', (req, res) => handler(req.body, res));
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise<void>((r) => server.once('listening', () => r()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function startProxy(doclingUrl: string): Promise<{ url: string; child: ChildProcess }> {
  const port = await freePort();
  const child = spawn(process.execPath, [resolve(process.cwd(), 'scripts/knowledge-docling-proxy.mjs')], {
    env: { ...process.env, DOCLING_URL: doclingUrl, DOCLING_PROXY_PORT: String(port), DOCLING_PROXY_HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  await new Promise<void>((resolveReady, reject) => {
    const timer = setTimeout(() => reject(new Error('代理启动超时')), 8000);
    child.stdout?.on('data', (chunk) => {
      if (String(chunk).includes('已启动')) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    child.once('exit', (code) => reject(new Error(`代理提前退出：${code}`)));
  });
  return { url: `http://127.0.0.1:${port}`, child };
}

describe('Docling 解析代理', () => {
  it('把 /parse 转为 Docling /v1/convert/source，并保留每段页码与标题级别', async () => {
    let received: any;
    const doclingUrl = await startFakeDocling((body, res) => {
      received = body;
      res.json({
        status: 'success',
        document: {
          md_content: '# 员工年假制度\n\n入职满一年享受五天带薪年假。',
          json_content: {
            pages: { '1': { page_no: 1 }, '2': { page_no: 2 } },
            texts: [
              { text: '员工年假制度', label: 'section_header', level: 1, prov: [{ page_no: 1 }] },
              { text: '一二、年假天数：入职满一年享受五天带薪年假。', label: 'text', prov: [{ page_no: 2 }] },
              { text: '司龄\t年假天数\n1年\t5天', label: 'table', prov: [{ page_no: 2 }] },
            ],
          },
        },
      });
    });
    const proxy = await startProxy(doclingUrl);
    const res = await fetch(`${proxy.url}/parse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf' },
      body: Buffer.from('%PDF-1.4 fake'),
    });
    expect(res.status).toBe(200);
    const parsed = (await res.json()) as Record<string, unknown>;
    expect(parsed.pageCount).toBe(2);
    expect(String(parsed.markdown)).toContain('员工年假制度');
    const elements = parsed.elements as Array<Record<string, unknown>>;
    expect(elements).toHaveLength(3);
    expect(elements[0]).toMatchObject({ type: 'heading', page: 1, level: 1 });
    expect(elements[1]).toMatchObject({ type: 'paragraph', page: 2 });
    expect(elements[2]).toMatchObject({ type: 'table', page: 2 });
    expect(received?.sources?.[0]?.kind).toBe('file');
    expect(Buffer.from(received.sources[0].base64_string, 'base64').subarray(0, 4).toString()).toBe('%PDF');
    expect(received?.options?.to_formats).toContain('md');
  });

  it('Docling 返回错误时映射为 502 pdf_parse_failed；非 /parse 请求 404', async () => {
    const doclingUrl = await startFakeDocling((_body, res) => res.status(500).json({ error: 'boom' }));
    const proxy = await startProxy(doclingUrl);
    const bad = await fetch(`${proxy.url}/parse`, { method: 'POST', body: Buffer.from('%PDF-1.4') });
    expect(bad.status).toBe(502);
    expect((await bad.json()).error).toBe('pdf_parse_failed');
    const wrong = await fetch(`${proxy.url}/unknown`);
    expect(wrong.status).toBe(404);
    const health = await fetch(`${proxy.url}/healthz`);
    expect(health.status).toBe(200);
  });
});
