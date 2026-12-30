/** 从网关路由源码生成 docs/route-map.md（本地文档，不依赖运行中的网关）。 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dir = resolve(ROOT, 'packages/gateway/src/routes');
const routes = [];
for (const file of readdirSync(dir).filter((name) => name.endsWith('.ts')).sort()) {
  const source = readFileSync(resolve(dir, file), 'utf8');
  for (const match of source.matchAll(/router\.(get|post|put|patch|delete)\(\s*'(\/v1\/[^']+)'/g)) {
    routes.push({ method: match[1].toUpperCase(), path: match[2], file });
  }
  for (const match of source.matchAll(/router\.use\(\s*'(\/v1\/[^']+)'/g)) {
    routes.push({ method: 'USE', path: match[1], file });
  }
}
routes.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
const lines = [
  '# 网关路由地图（自动生成）',
  '',
  `> 由 \`node scripts/generate-route-map.mjs\` 从 \`packages/gateway/src/routes/*.ts\` 生成，共 ${routes.length} 条；请勿手工编辑。`,
  '',
  '| 方法 | 路径 | 路由文件 |',
  '| --- | --- | --- |',
  ...routes.map((r) => `| ${r.method} | \`${r.path}\` | \`packages/gateway/src/routes/${r.file}\` |`),
  '',
];
writeFileSync(resolve(ROOT, 'docs/route-map.md'), lines.join('\n'));
console.log(`已生成 docs/route-map.md：${routes.length} 条路由`);
