/**
 * 本地微基准：SQLite 列表查询 / 限流滑窗 / BM25 检索缓存（不依赖网络与外部服务）。
 * 用法：npm run bench:local
 * 输出 JSON 指标；阈值故意留得很宽（防机器负载抖动误报），用于观察趋势。
 */
import { performance } from 'node:perf_hooks';
import { SqliteMetadataStore, MemoryCache, SlidingWindowRateLimiter } from '../packages/platform-core/dist/index.js';
import { createKnowledgeTools } from '../packages/mcp-hub/dist/servers/knowledge.js';

const result = {};
function timed(label, fn) {
  const started = performance.now();
  const value = fn();
  result[label] = Number((performance.now() - started).toFixed(2));
  return value;
}
async function timedAsync(label, fn) {
  const started = performance.now();
  const value = await fn();
  result[label] = Number((performance.now() - started).toFixed(2));
  return value;
}

const store = new SqliteMetadataStore(':memory:');
await store.init();
const now = Date.now();
for (let i = 0; i < 500; i += 1) {
  await store.createApproval({
    id: `bench-apr-${i}`,
    tenantId: 't-bench',
    userId: 'u-bench',
    sessionId: 's-bench',
    traceId: `tr-${i}`,
    tool: 'knowledge.upsert_document',
    args: { id: `doc-${i}` },
    reason: 'bench',
    status: i % 2 === 0 ? 'pending' : 'approved',
    createdAt: new Date(now - i * 1000).toISOString(),
  });
}
await timedAsync('sqlite_list_approvals_50_ms', () => store.listApprovals({ tenantId: 't-bench', limit: 50 }));
await timedAsync('sqlite_pending_approval_stats_ms', () => store.pendingApprovalStats());

await store.upsertKnowledgeDoc({
  id: 'bench-doc',
  tenantId: 't-bench',
  deptId: 'dept-general',
  sensitivity: 'internal',
  title: '员工年假管理制度',
  content: '入职满 1 年可享受 5 天带薪年假，满 3 年 10 天，满 5 年 15 天。',
  ownerId: 'u-bench',
  updatedAt: new Date().toISOString(),
});
const cache = new MemoryCache();
await cache.init();
const tools = createKnowledgeTools(store, { cache });
const search = tools.find((tool) => tool.name === 'knowledge.search');
const ctx = { tenant_id: 't-bench', user_id: 'u-bench', role: 'employee', dept_id: 'dept-general', sensitivity: 'internal' };
await timedAsync('bm25_search_first_ms', () => search.handler({ __ctx: ctx, query: '年假', topK: 5 }));
await timedAsync('bm25_search_cached_ms', () => search.handler({ __ctx: ctx, query: '年假', topK: 5 }));

const limiter = new SlidingWindowRateLimiter(10000, 60_000);
timed('rate_limit_10k_checks_ms', () => {
  for (let i = 0; i < 10_000; i += 1) limiter.check(`key-${i % 100}`);
});

await cache.close();
await store.close();

result.ok = true;
console.log(JSON.stringify(result, null, 2));
if (result.sqlite_list_approvals_50_ms > 5000 || result.rate_limit_10k_checks_ms > 5000) {
  console.error('基准超出宽松阈值（5000ms），请检查环境负载或实现退化');
  process.exit(1);
}
