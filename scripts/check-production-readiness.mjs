#!/usr/bin/env node
/**
 * 生产准入检查（Batch 1 / B7）—— 拉网关的 readiness 报告，有 blocker 就非 0 退出。
 *
 * **为什么要有这个**：`/healthz` 只回答「进程活着吗」，恒定返回 ok。
 * 但「进程活着」不等于「这台机器能上生产」—— 开发登录还开着、
 * 出网代理没配、模型指向不存在的 provider，端口照样能监听、healthz 照样绿。
 * 这个脚本回答的是后一个问题。
 *
 * **用法**：
 * ```bash
 * # 方式一：用现成的令牌（生产形态：AUTH_DEV_MODE=false 时必须用这个）
 * EAP_ADMIN_TOKEN=xxx node scripts/check-production-readiness.mjs
 *
 * # 方式二：开发形态，自动签一个开发令牌
 * node scripts/check-production-readiness.mjs
 *
 * # 指定网关地址（默认 http://127.0.0.1:8080）
 * EAP_GATEWAY_URL=http://gw:8080 node scripts/check-production-readiness.mjs
 * ```
 *
 * **退出码**：0 = 无 blocker；1 = 有 blocker（不可进生产）；2 = 调用本身失败
 * （拿不到报告 ≠ 通过 —— 这一点很重要，不能把「查不到」当成「没问题」）。
 */
import { devTokenFor } from '@eap/platform-core';
import { parseEnvFile } from './demo-credentials.mjs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const GATEWAY_URL = (process.env.EAP_GATEWAY_URL ?? 'http://127.0.0.1:8080').replace(/\/$/, '');

/**
 * 载入 .env —— 与 `scripts/start-all.sh` 同一口径。
 *
 * **不载入就会签出「对不上」的令牌**：平台配置只读 `process.env`，
 * `.env` 是由 start-all.sh 用 `set -a; . ./.env` 注入的。
 * 本脚本若不载入，`devTokenFor` 用的就是另一个 devSecret，
 * 网关验签必然失败，报「令牌无效或已过期」——
 * 看起来像鉴权坏了，其实只是两边读的不是同一份配置。
 *
 * 取值优先级：进程环境 > deploy/compose/.env > 根 .env（与平台一致）。
 */
function loadEnvFiles() {
  const candidates = [resolve(ROOT, 'deploy/compose/.env'), resolve(ROOT, '.env')];
  for (const file of candidates) {
    for (const [key, value] of Object.entries(parseEnvFile(file))) {
      if (value && process.env[key] === undefined) process.env[key] = value;
    }
  }
}

/**
 * 取一个管理员令牌。
 *
 * 生产形态（AUTH_DEV_MODE=false）下开发令牌签发会被拒绝，
 * 这时必须显式给 `EAP_ADMIN_TOKEN` —— 脚本不会去猜别的路子。
 */
async function resolveToken() {
  if (process.env.EAP_ADMIN_TOKEN) return process.env.EAP_ADMIN_TOKEN;
  loadEnvFiles();
  const token = await devTokenFor('dev-admin', {
    tenantId: 't-default',
    role: 'admin',
    deptId: 'dept-general',
    sensitivity: 'internal',
  });
  return token;
}

const token = await resolveToken();

const res = await fetch(`${GATEWAY_URL}/v1/admin/readiness`, {
  headers: { authorization: `Bearer ${token}` },
});

if (!res.ok && res.status !== 503) {
  console.error(`❌ 取 readiness 报告失败：HTTP ${res.status}`);
  const body = await res.text().catch(() => '');
  if (body) console.error(body.slice(0, 500));
  process.exit(2);
}

const report = await res.json();

// —— 打印成一张可审计的表。
const STATUS_MARK = { ok: '✅', blocker: '⛔', warning: '⚠️ ', not_applicable: '—' };
console.log('');
console.log('════════════════════════════════════════════════════════════');
console.log(` 生产准入 / readiness 报告`);
console.log(` 环境：${report.environment}（${report.production ? '生产口径' : '非生产口径'}）`);
console.log('════════════════════════════════════════════════════════════');
for (const item of report.items ?? []) {
  console.log(`${STATUS_MARK[item.status] ?? '?'} [${item.category}] ${item.title}`);
  console.log(`    ${item.reason}`);
}
console.log('════════════════════════════════════════════════════════════');
console.log(
  ` 结论：${report.ready ? '✅ 无 blocker，可进生产' : '⛔ 有 blocker，不可进生产'}` +
    `（blocker ${report.blockers} 项 / warning ${report.warnings} 项）`,
);
console.log('════════════════════════════════════════════════════════════');
console.log('');

// —— 退出码：blocker → 1；拿不到报告 → 2（见文件头说明）。
process.exit(report.ready ? 0 : 1);
