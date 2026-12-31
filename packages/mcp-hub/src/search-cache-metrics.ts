/**
 * 知识库 BM25 检索共享缓存的进程内指标（MCP Hub `/metrics` 暴露）。
 * 计数器为进程内累计值，重启归零；用于判断缓存命中、失效与降级（Redis 不可用）。
 */
const counters = {
  localHits: 0,
  sharedHits: 0,
  misses: 0,
  invalidations: 0,
  degraded: 0,
};

export function recordSearchCacheHit(layer: 'local' | 'shared'): void {
  if (layer === 'local') counters.localHits += 1;
  else counters.sharedHits += 1;
}

export function recordSearchCacheMiss(): void {
  counters.misses += 1;
}

export function recordSearchCacheInvalidation(): void {
  counters.invalidations += 1;
}

export function recordSearchCacheDegraded(): void {
  counters.degraded += 1;
}

export function resetSearchCacheMetrics(): void {
  counters.localHits = 0;
  counters.sharedHits = 0;
  counters.misses = 0;
  counters.invalidations = 0;
  counters.degraded = 0;
}

export function renderSearchCacheMetrics(): string[] {
  return [
    '# HELP eap_knowledge_search_cache_hits_total BM25 检索缓存命中次数（layer=local|shared）',
    '# TYPE eap_knowledge_search_cache_hits_total counter',
    `eap_knowledge_search_cache_hits_total{layer="local"} ${counters.localHits}`,
    `eap_knowledge_search_cache_hits_total{layer="shared"} ${counters.sharedHits}`,
    '# HELP eap_knowledge_search_cache_misses_total BM25 检索缓存未命中次数',
    '# TYPE eap_knowledge_search_cache_misses_total counter',
    `eap_knowledge_search_cache_misses_total ${counters.misses}`,
    '# HELP eap_knowledge_search_cache_invalidations_total BM25 检索缓存写操作失效次数',
    '# TYPE eap_knowledge_search_cache_invalidations_total counter',
    `eap_knowledge_search_cache_invalidations_total ${counters.invalidations}`,
    '# HELP eap_knowledge_search_cache_degraded_total BM25 共享缓存降级次数（Redis 读写失败）',
    '# TYPE eap_knowledge_search_cache_degraded_total counter',
    `eap_knowledge_search_cache_degraded_total ${counters.degraded}`,
  ];
}
