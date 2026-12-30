/**
 * devDependencies 漏洞巡检（只报告、不阻断）。
 *
 * CI 的 `npm audit --omit=dev` 仍然阻断生产依赖漏洞；本脚本额外用 `--include=dev`
 * 输出开发依赖审计摘要，但无论是否有漏洞 / audit 端点是否抖动都以 0 退出，
 * 避免 advisory 服务可用性问题把门禁弄红（G-8）。
 */
import { spawnSync } from 'node:child_process';

const result = spawnSync('npm', ['audit', '--include=dev', '--json'], {
  encoding: 'utf8',
  maxBuffer: 32 * 1024 * 1024,
});

let report;
try {
  report = JSON.parse(result.stdout || '{}');
} catch {
  console.log('[audit:dev] npm audit 输出无法解析，跳过本次 devDependencies 巡检（不阻断）');
  process.exit(0);
}

const vulnerabilities = report.metadata?.vulnerabilities ?? {};
const keys = ['info', 'low', 'moderate', 'high', 'critical'];
const summary = keys.map((key) => `${key}=${Number(vulnerabilities[key] ?? 0)}`).join(' ');
const total = keys.reduce((sum, key) => sum + Number(vulnerabilities[key] ?? 0), 0);
if (total === 0) {
  console.log(`[audit:dev] devDependencies 未发现已知漏洞（${summary}）`);
} else {
  console.log(`[audit:dev] 发现 ${total} 个 devDependencies 漏洞（${summary}），仅供巡检，不阻断构建`);
  for (const [name, item] of Object.entries(report.vulnerabilities ?? {})) {
    const severity = item?.severity ?? 'unknown';
    if (severity === 'high' || severity === 'critical') {
      console.log(`[audit:dev]   ${severity}: ${name}${item?.via ? `（${Array.isArray(item.via) ? item.via.map((v) => (typeof v === 'string' ? v : v?.title ?? '')).filter(Boolean).join('; ') : ''}）` : ''}`);
    }
  }
}
process.exit(0);
