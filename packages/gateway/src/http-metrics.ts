/**
 * 网关 HTTP 请求级指标（进程内累计，由 /metrics 输出）。
 * 只记录已匹配路由的模板路径（req.route.path），避免把 URL 路径参数当标签导致高基数。
 */
const buckets = [50, 100, 250, 500, 1000, 2500, 5000, 15000];
const counts = new Map<string, number>();
const durations = new Map<string, { buckets: number[]; sum: number; count: number }>();

export function recordHttpRequest(method: string, route: string, status: number, durationMs: number): void {
  const m = method.toUpperCase();
  const routeLabel = route || 'unmatched';
  const statusLabel = `${Math.floor(status / 100)}xx`;
  const key = `${m}\u0000${routeLabel}\u0000${statusLabel}`;
  counts.set(key, (counts.get(key) ?? 0) + 1);
  const dKey = `${m}\u0000${routeLabel}`;
  const entry = durations.get(dKey) ?? { buckets: buckets.map(() => 0), sum: 0, count: 0 };
  const value = Math.max(0, durationMs);
  entry.sum += value;
  entry.count += 1;
  for (let i = 0; i < buckets.length; i += 1) if (value <= buckets[i]!) entry.buckets[i]! += 1;
  durations.set(dKey, entry);
}

export function resetHttpMetrics(): void {
  counts.clear();
  durations.clear();
}

export function renderHttpMetrics(): string[] {
  const lines = [
    '# HELP eap_http_requests_total 网关 HTTP 请求总数（按方法/路由模板/状态类）',
    '# TYPE eap_http_requests_total counter',
  ];
  for (const [key, value] of counts) {
    const [method, route, status] = key.split('\u0000');
    lines.push(`eap_http_requests_total{method="${method}",route="${route}",status="${status}"} ${value}`);
  }
  lines.push(
    '# HELP eap_http_request_duration_ms 网关 HTTP 请求耗时直方图（毫秒）',
    '# TYPE eap_http_request_duration_ms histogram',
  );
  for (const [dKey, entry] of durations) {
    const [method, route] = dKey.split('\u0000');
    for (let i = 0; i < buckets.length; i += 1) {
      lines.push(`eap_http_request_duration_ms_bucket{method="${method}",route="${route}",le="${buckets[i]}"} ${entry.buckets[i]}`);
    }
    lines.push(`eap_http_request_duration_ms_bucket{method="${method}",route="${route}",le="+Inf"} ${entry.count}`);
    lines.push(`eap_http_request_duration_ms_sum{method="${method}",route="${route}"} ${entry.sum}`);
    lines.push(`eap_http_request_duration_ms_count{method="${method}",route="${route}"} ${entry.count}`);
  }
  return lines;
}
