/** 网关通用写/对话/认证限流降级指标（`/metrics` 暴露，scope=library|chat|auth）。 */
export type RateLimitScope = 'library' | 'chat' | 'auth' | 'export' | 'search';

const counters: Record<RateLimitScope, number> = {
  library: 0,
  chat: 0,
  auth: 0,
  export: 0,
  search: 0,
};

export function recordRateLimitDegraded(scope: RateLimitScope): void {
  counters[scope] += 1;
}

export function resetRateLimitMetrics(): void {
  counters.library = 0;
  counters.chat = 0;
  counters.auth = 0;
  counters.export = 0;
  counters.search = 0;
}

export function renderRateLimitMetrics(): string[] {
  return [
    '# HELP eap_rate_limit_degraded_total Redis 限流降级到进程内限流的次数（scope=library|chat|auth）',
    '# TYPE eap_rate_limit_degraded_total counter',
    `eap_rate_limit_degraded_total{scope="library"} ${counters.library}`,
    `eap_rate_limit_degraded_total{scope="chat"} ${counters.chat}`,
    `eap_rate_limit_degraded_total{scope="auth"} ${counters.auth}`,
    `eap_rate_limit_degraded_total{scope="export"} ${counters.export}`,
    `eap_rate_limit_degraded_total{scope="search"} ${counters.search}`,
  ];
}
