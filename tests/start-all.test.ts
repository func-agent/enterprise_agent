import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

const source = readFileSync('scripts/start-all.sh', 'utf8');
const functions = source.slice(source.indexOf('# 端口是否可连接'), source.indexOf('\ncase '));
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function shell(cwd: string, file: string, command: string) {
  return spawnSync('bash', ['-c', `source "$1"\n${command}`, 'bash', file], {
    cwd, encoding: 'utf8',
  });
}

describe('start-all 启动就绪契约', () => {
  it('外部占用端口会在启动前失败，非健康响应不能冒充就绪', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eap-start-all-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'functions.sh');
    writeFileSync(file, functions);
    mkdirSync(join(dir, 'data/logs'), { recursive: true });
    const server = createServer((_req, res) => {
      res.writeHead(503).end('not ready');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const starter = spawn('sleep', ['10']);
    writeFileSync(join(dir, 'data/logs/gateway.pid'), String(starter.pid));
    cleanups.push(() => {
      starter.kill();
      server.close();
    });

    const occupied = shell(dir, file, `require_port_free agentgateway ${port}`);
    expect(occupied.status).toBe(1);
    expect(occupied.stderr).toContain('已被占用');
    // 失败时必须说清当前状态：旧实例已停、新实例没起，
    // 否则调用方会以为「栈还跑着」，把环境问题误判成代码问题。
    expect(occupied.stderr).toContain('本机旧实例已停止');
    expect(occupied.stderr).toContain('新实例未启动');
    const readiness = shell(
      dir,
      file,
      `wait_service gateway ${port} 1 "http://127.0.0.1:${port}/healthz"`,
    );
    expect(readiness.status).toBe(1);
  });

  it('带空格的进程名也不能掩盖僵尸状态', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eap-start-zombie-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'functions.sh');
    writeFileSync(file, functions);
    const parent = spawn('python3', ['-c', [
      'import subprocess,time',
      'p=subprocess.Popen(["python3","-c","import ctypes,os; ctypes.CDLL(None).prctl(15, b\'npm exec tsx\', 0, 0, 0); os._exit(0)"])',
      'print(p.pid,flush=True)',
      'time.sleep(10)',
    ].join(';')], { stdio: ['ignore', 'pipe', 'ignore'] });
    cleanups.push(() => parent.kill());
    const pid = await new Promise<string>((resolve, reject) => {
      let output = '';
      parent.stdout.on('data', (chunk) => {
        output += String(chunk);
        if (output.includes('\n')) resolve(output.trim().split('\n')[0]);
      });
      parent.once('error', reject);
      parent.once('exit', () => reject(new Error('僵尸测试父进程提前退出')));
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const result = shell(dir, file, `process_alive ${pid}`);
    expect(result.status).toBe(1);
  });

  it('MCP 三端口与回环桥均纳入预检和就绪检查', () => {
    expect(source.match(/require_port_free mcp-/g)).toHaveLength(3);
    expect(source.match(/wait_service mcp-hub/g)).toHaveLength(3);
    expect(source).toContain('require_port_free loopback-bridge');
    expect(source).toContain('wait_service loopback-bridge');
    expect(source).toContain('/healthz');
  });
});
