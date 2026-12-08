import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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

/**
 * 读 `/proc/<pid>/stat` 的状态字母；进程已经不存在时返回 `'gone'`。
 *
 * 口径与 `scripts/start-all.sh` 的 `process_alive` 一致：
 * `stat` 的第二个字段是 `comm`，**里面可能有空格和括号**，
 * 所以状态位要取**最后一个 `) ` 之后**的那一格
 * （bash 里对应 `${stat##*) }`）。
 */
function processState(pid: string): string {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[0];
  } catch {
    return 'gone';
  }
}

/**
 * 等 pid 进入僵尸态（`'Z'` / `'X'`），超时或进程消失时返回当时的状态。
 *
 * **为什么不能靠固定 sleep**：子进程从「被创建」到「变成僵尸」要多久
 * 取决于机器有多快 —— 本机实测 84–215ms（Python 启动 + `import ctypes`
 * 占了绝大部分），CI runner 更慢、负载更高。
 * 写死「等 100ms 再断言」这种判据**只在够快的机器上成立**，
 * 在慢机器上会把「还活着」误判成「僵尸」——
 * 这正是 CI 上 `npm test` 变红的真因（见 `docs/known-red-items.md` R-10）。
 *
 * 所以这里改成**轮询到状态成立为止**，机器快慢都不影响结论。
 */
async function waitForZombie(pid: string, timeoutMs = 15_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = processState(pid);
    if (state === 'Z' || state === 'X' || state === 'gone') return state;
    if (Date.now() >= deadline) return state;
    await delay(10);
  }
}

/**
 * 造一个「comm 里带空格」的子进程，返回它的 pid 与父进程句柄。
 *
 * `comm` 通过 `prctl(PR_SET_NAME)` 设成 `npm exec tsx`（**带空格**），
 * 用来复现「进程名带空格时，`/proc/<pid>/stat` 的解析不能被误导」这个场景
 * —— 这正是 `process_alive` 里 `${stat##*) }` 要解决的问题。
 *
 * @param exitDelaySeconds 子进程退出前的额外延迟。
 *   用来模拟「比开发机慢的 CI runner」：机器越慢，子进程越晚变僵尸，
 *   写死等待时长的判据就越容易翻车。
 */
async function spawnNamedChild(exitDelaySeconds = 0): Promise<{ pid: string; parent: ChildProcess }> {
  const child = [
    'import ctypes,os',
    exitDelaySeconds > 0 ? ',time' : '',
    "; ctypes.CDLL(None).prctl(15, b'npm exec tsx', 0, 0, 0);",
    exitDelaySeconds > 0 ? ` time.sleep(${exitDelaySeconds});` : '',
    ' os._exit(0)',
  ].join('');
  const parent = spawn('python3', ['-c', [
    'import subprocess,time',
    `p=subprocess.Popen(["python3","-c",${JSON.stringify(child)}])`,
    'print(p.pid,flush=True)',
    'time.sleep(30)',
  ].join(';')], { stdio: ['ignore', 'pipe', 'ignore'] });
  const pid = await new Promise<string>((resolve, reject) => {
    let output = '';
    parent.stdout.on('data', (chunk) => {
      output += String(chunk);
      if (output.includes('\n')) resolve(output.trim().split('\n')[0]);
    });
    parent.once('error', reject);
    parent.once('exit', () => reject(new Error('僵尸测试父进程提前退出')));
  });
  return { pid, parent };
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
    const { pid, parent } = await spawnNamedChild();
    cleanups.push(() => parent.kill());
    // 等它**真的**变成僵尸 —— 不靠固定 sleep（见 waitForZombie 的说明）。
    const state = await waitForZombie(pid);
    expect(['Z', 'X']).toContain(state);
    const result = shell(dir, file, `process_alive ${pid}`);
    expect(result.status).toBe(1);
  });

  it('慢机器上子进程还没退出，僵尸判据也必须成立（CI 的真实情形）', async () => {
    // 子进程退出前多睡 1 秒 —— 模拟比开发机慢的 CI runner。
    // 旧写法「等 100ms 就断言」在这里必然把「还活着」误判成「不是僵尸」。
    const dir = mkdtempSync(join(tmpdir(), 'eap-start-zombie-slow-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'functions.sh');
    writeFileSync(file, functions);
    const { pid, parent } = await spawnNamedChild(1);
    cleanups.push(() => parent.kill());
    const state = await waitForZombie(pid);
    expect(['Z', 'X']).toContain(state);
    const result = shell(dir, file, `process_alive ${pid}`);
    expect(result.status).toBe(1);
  });

  it('真正活着的进程必须判为存活（僵尸判据的另一面）', async () => {
    // 没有这一条，「僵尸判为不存活」可能是因为**什么都判不存活**。
    const dir = mkdtempSync(join(tmpdir(), 'eap-start-alive-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'functions.sh');
    writeFileSync(file, functions);
    const alive = spawn('sleep', ['10']);
    cleanups.push(() => alive.kill());
    const result = shell(dir, file, `process_alive ${alive.pid}`);
    expect(result.status).toBe(0);
  });

  it('不存在的 pid 必须判为不存活', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eap-start-nopid-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'functions.sh');
    writeFileSync(file, functions);
    // 4294967295 远超 Linux 的 pid 上限，一定不存在。
    const result = shell(dir, file, 'process_alive 4294967295');
    expect(result.status).toBe(1);
  });

  it('MCP 三端口与回环桥均纳入预检和就绪检查', () => {
    expect(source.match(/require_port_free mcp-/g)).toHaveLength(3);
    expect(source.match(/wait_service mcp-hub/g)).toHaveLength(3);
    expect(source).toContain('require_port_free loopback-bridge');
    expect(source).toContain('wait_service loopback-bridge');
    expect(source).toContain('/healthz');
  });

  it('判据自检：少一个 MCP 端口预检时，计数判据必须变红', () => {
    // 上面的计数断言是正则计数，**匹配规则本身要有自检** ——
    // 否则脚本里少写一个端口预检时，判据可能仍然报绿。
    const stripped = source.replace(/^[ \t]*require_port_free mcp-[a-z-]+.*\n/m, '');
    expect(stripped).not.toBe(source); // 确实删掉了一行
    expect(stripped.match(/require_port_free mcp-/g)).toHaveLength(2);
    expect(source.match(/require_port_free mcp-/g)).toHaveLength(3);
  });
});
