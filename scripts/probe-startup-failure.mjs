#!/usr/bin/env node
/**
 * 启动期故障注入探针 —— 把「必须失败即退出」与「可降级继续」两类语义**固化成可复用资产**。
 *
 * 背景：仓库里最危险的一类缺陷是**静默**。
 *   · PG 配好了但连接串缺失 → 曾经静默回落 SQLite，服务照常起、健康检查照常 ok，
 *     多副本各写各的本地文件（见 `docs/known-red-items.md` R-08）。
 *   · Redis 连不上 → 网关缓存**应该**降级为进程内并继续（这是「可降级」语义），
 *     而 Agent 的 Redis 工作流并发端口**应该**失败退出（这是「必须成功」语义）。
 * 这两类语义混在一起时，靠人眼看日志是看不出来的，所以必须用探针钉住。
 *
 * 本探针覆盖 3 组：
 *   P1 错配必须失败：STORE_KIND=postgres 且 POSTGRES_URL 为空 → 三个服务都须非零退出并报明确原因。
 *   P2 建连必须超时：PG 指向黑洞地址 → 须在 connect 预算内失败，而不是无限挂住。
 *   P3 降级必须继续：Redis 不可达 → 网关须降级为进程内缓存并**继续启动**（不失败退出）。
 *
 * 前置条件：已执行 `npm run build`（探针跑的是各包的 `dist` 产物）。
 * 用法：node scripts/probe-startup-failure.mjs
 * 退出码：0 = 全部符合预期；1 = 有探针不符合预期。
 */
import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const ROOT = new URL('..', import.meta.url);
const repo = (rel) => fileURLToPath(new URL(rel, ROOT));

/** 黑洞地址：RFC 5737 保留段，路由上不可达 —— 建连会挂住而不是被拒。 */
const BLACKHOLE_PG = 'postgres://eap:eap@10.255.255.1:5432/eap';
/** 同样不可达的 Redis（黑洞地址 + 一个必然没人监听的端口）。 */
const UNREACHABLE_REDIS = 'redis://10.255.255.1:6399';

const results = [];

function ok(name, detail = '') {
  results.push({ name, pass: true, detail });
  console.log(`  ✅ ${name}${detail ? ` —— ${detail}` : ''}`);
}

function bad(name, detail = '') {
  results.push({ name, pass: false, detail });
  console.log(`  ❌ ${name}${detail ? ` —— ${detail}` : ''}`);
}

/**
 * 跑一个服务进程，返回 { code, output, ms }。
 * timeoutMs 到点还没退出就杀掉（挂死本身就是失败）。
 */
function runService(entry, env, timeoutMs = 30_000) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [entry], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ code: null, output, ms: Date.now() - started, timedOut: true });
    }, timeoutMs);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, output, ms: Date.now() - started, timedOut: false });
    });
  });
}

/** 服务入口 → dist 路径。 */
const SERVICES = [
  ['网关', 'packages/gateway/dist/main.js'],
  ['Agent Core', 'packages/agent-core/dist/main.js'],
  ['MCP Hub', 'packages/mcp-hub/dist/main.js'],
];

async function main() {
  console.log('════════════════════════════════════════════════════');
  console.log(' 启动期故障注入探针（错配必失败 / 建连必超时 / 降级必继续）');
  console.log('════════════════════════════════════════════════════');

  // —— 前置：产物必须存在 ——
  for (const [, rel] of SERVICES) {
    try {
      await stat(repo(rel));
    } catch {
      console.error(`❌ 缺少构建产物 ${rel} —— 先执行 npm run build`);
      process.exit(1);
    }
  }

  // —— P1：错配必须失败即退出 ——
  console.log('\n▸ P1 错配必须失败：STORE_KIND=postgres 且 POSTGRES_URL 为空');
  for (const [label, rel] of SERVICES) {
    const r = await runService(rel, { STORE_KIND: 'postgres', POSTGRES_URL: '' }, 30_000);
    if (r.timedOut) {
      bad(`${label} 必须非零退出`, `挂死 ${r.ms}ms 未退出`);
    } else if (r.code === 0) {
      bad(`${label} 必须非零退出`, '退出码 0 —— 说明静默回落了');
    } else if (!r.output.includes('POSTGRES_URL')) {
      bad(`${label} 必须报明确原因`, `退出码 ${r.code}，但输出里没有 POSTGRES_URL`);
    } else {
      ok(`${label} 非零退出并说明原因`, `exit=${r.code} / ${r.ms}ms`);
    }
  }

  // —— P2：建连必须超时而不是挂死 ——
  console.log('\n▸ P2 建连必须超时：PG 指向不可达黑洞地址');
  {
    const budgetMs = 2_000;
    const r = await runService(
      'packages/gateway/dist/main.js',
      { STORE_KIND: 'postgres', POSTGRES_URL: BLACKHOLE_PG, PG_CONNECT_TIMEOUT_MS: String(budgetMs) },
      25_000,
    );
    if (r.timedOut) {
      bad('网关必须在建连预算内失败', `挂死 ${r.ms}ms 未退出`);
    } else if (r.code === 0) {
      bad('网关必须非零退出', '退出码 0 —— 说明连不上也照样起来了');
    } else if (r.ms > budgetMs * 8) {
      bad('网关必须在建连预算内失败', `用了 ${r.ms}ms，远超 ${budgetMs}ms 预算`);
    } else {
      ok('网关在预算内失败退出', `exit=${r.code} / ${r.ms}ms（预算 ${budgetMs}ms）`);
    }
    // 局限说明：黑洞地址在**有默认路由**的环境里可能立刻返回「无路由到主机」，
    // 那时 P2 证明力下降（只证明「连不上会失败」，不证明「会超时」）。
    // 因此这里不把 P2 单独作为发布门禁的充分条件 —— 它是红-绿复验工具。
    console.log('    （局限：若环境对黑洞地址立即返回无路由，P2 只证明「连不上会失败」，不证明「会超时」）');
  }

  // —— P3：降级必须继续（网关缓存可降级，不能失败退出）——
  console.log('\n▸ P3 降级必须继续：Redis 不可达时网关应降级为进程内缓存');
  {
    const port = 18080;
    const child = spawn(process.execPath, ['packages/gateway/dist/main.js'], {
      env: {
        ...process.env,
        GATEWAY_PORT: String(port),
        CACHE_KIND: 'redis',
        REDIS_URL: UNREACHABLE_REDIS,
        REDIS_CONNECT_TIMEOUT_MS: '2000',
        REDIS_MAX_CONNECT_RETRIES: '1',
        STORE_KIND: 'metadata',
        POSTGRES_URL: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });

    let exited = null;
    child.on('exit', (code) => { exited = code; });

    // 轮询 /healthz：降级成功的标志是**服务起来且报告缓存已降级**。
    const deadline = Date.now() + 20_000;
    let health = null;
    while (Date.now() < deadline && exited === null && health === null) {
      await new Promise((r) => setTimeout(r, 500));
      try {
        const res = await fetch(`http://127.0.0.1:${port}/healthz`);
        if (res.ok) health = await res.json();
      } catch {
        // 还没起来，继续等。
      }
    }
    child.kill('SIGKILL');
    await new Promise((r) => child.on('exit', r));

    if (exited !== null) {
      bad('网关应降级并继续启动', `提前退出，退出码 ${exited}`);
    } else if (!health) {
      bad('网关应降级并继续启动', '20 秒内 /healthz 未就绪');
    } else {
      const cache = health?.eap?.cache ?? {};
      if (cache.configured !== 'redis' || cache.active !== 'memory' || cache.status !== 'degraded') {
        bad(
          '网关应降级并继续启动',
          `/healthz 报告的缓存状态不对：${JSON.stringify(cache)}`,
        );
      } else {
        ok('网关降级为进程内缓存并继续运行', `cache=${cache.active}/${cache.status}`);
      }
    }
  }

  // —— 汇总 ——
  const failed = results.filter((r) => !r.pass);
  console.log('\n════════════════════════════════════════════════════');
  if (failed.length === 0) {
    console.log(` ✅ 全部 ${results.length} 项符合预期`);
    console.log('════════════════════════════════════════════════════');
    process.exit(0);
  }
  console.log(` ❌ ${failed.length} 项不符合预期（共 ${results.length} 项）`);
  console.log('════════════════════════════════════════════════════');
  process.exit(1);
}

main().catch((err) => {
  console.error('探针自身异常：', err);
  process.exit(1);
});
