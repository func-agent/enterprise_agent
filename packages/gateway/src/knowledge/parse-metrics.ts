/**
 * 知识库解析闸门 Prometheus 指标（由 /metrics 聚合输出）。
 *
 * 只做进程内计数：多副本抓取时每个副本各自暴露，符合现有未处理 rejection /
 * 回收站运行计数的口径（不做跨副本聚合）。
 */
export type ParseMetricKind = 'pdf' | 'office';
export type ParseMetricResult = 'ok' | 'failed' | 'busy';

const counts = new Map<string, number>();
let queueWaitMsTotal = 0;
let queueWaitSamples = 0;
let queueWaitMsMax = 0;
let activeCount = 0;
let queuedCount = 0;
let degradedTotal = 0;
let rateLimitDegradedTotal = 0;
const durationBuckets = [100, 500, 1000, 2500, 5000, 15000, 30000, 60000, 120000];
const durationData = new Map<string, { buckets: number[]; sum: number; count: number }>();

function keyOf(kind: ParseMetricKind, result: ParseMetricResult): string {
  return `${kind}\u0000${result}`;
}

export function recordKnowledgeParse(
  kind: ParseMetricKind,
  result: ParseMetricResult,
  queuedMs = 0,
): void {
  const key = keyOf(kind, result);
  counts.set(key, (counts.get(key) ?? 0) + 1);
  if (queuedMs > 0) {
    queueWaitMsTotal += queuedMs;
    queueWaitSamples += 1;
    if (queuedMs > queueWaitMsMax) queueWaitMsMax = queuedMs;
  }
}

export function setKnowledgeParseQueue(active: number, queued: number): void {
  activeCount = Math.max(0, active);
  queuedCount = Math.max(0, queued);
}

export function recordKnowledgeParseGateDegraded(): void {
  degradedTotal += 1;
}

export function recordKnowledgeRateLimitDegraded(): void {
  rateLimitDegradedTotal += 1;
}

export function recordKnowledgeParseDuration(
  kind: ParseMetricKind,
  result: ParseMetricResult,
  durationMs: number,
): void {
  const key = keyOf(kind, result);
  const entry = durationData.get(key) ?? { buckets: durationBuckets.map(() => 0), sum: 0, count: 0 };
  const value = Math.max(0, durationMs);
  entry.sum += value;
  entry.count += 1;
  for (let i = 0; i < durationBuckets.length; i += 1) {
    if (value <= durationBuckets[i]!) entry.buckets[i]! += 1;
  }
  durationData.set(key, entry);
}

export function resetKnowledgeParseMetrics(): void {
  counts.clear();
  queueWaitMsTotal = 0;
  queueWaitSamples = 0;
  queueWaitMsMax = 0;
  activeCount = 0;
  queuedCount = 0;
  degradedTotal = 0;
  rateLimitDegradedTotal = 0;
  durationData.clear();
}

export function renderKnowledgeParseMetrics(): string[] {
  const lines = [
    '# HELP eap_knowledge_parse_total 知识库上传解析累计次数（按来源类型与结果）',
    '# TYPE eap_knowledge_parse_total counter',
  ];
  for (const kind of ['pdf', 'office'] as const) {
    for (const result of ['ok', 'failed', 'busy'] as const) {
      lines.push(`eap_knowledge_parse_total{kind="${kind}",result="${result}"} ${counts.get(keyOf(kind, result)) ?? 0}`);
    }
  }
  lines.push(
    '# HELP eap_knowledge_parse_queue_wait_ms_sum 解析排队等待时间累计（毫秒，仅记录实际排队过的请求）',
    '# TYPE eap_knowledge_parse_queue_wait_ms_sum counter',
    `eap_knowledge_parse_queue_wait_ms_sum ${queueWaitMsTotal}`,
    '# HELP eap_knowledge_parse_queue_wait_ms_count 发生过排队的解析请求数',
    '# TYPE eap_knowledge_parse_queue_wait_ms_count counter',
    `eap_knowledge_parse_queue_wait_ms_count ${queueWaitSamples}`,
    '# HELP eap_knowledge_parse_queue_wait_ms_max 本进程观测到的最大单次排队等待（毫秒）',
    '# TYPE eap_knowledge_parse_queue_wait_ms_max gauge',
    `eap_knowledge_parse_queue_wait_ms_max ${queueWaitMsMax}`,
    '# HELP eap_knowledge_parse_active 当前进程内正在解析的请求数',
    '# TYPE eap_knowledge_parse_active gauge',
    `eap_knowledge_parse_active ${activeCount}`,
    '# HELP eap_knowledge_parse_queued 当前进程内排队等待解析的请求数',
    '# TYPE eap_knowledge_parse_queued gauge',
    `eap_knowledge_parse_queued ${queuedCount}`,
    '# HELP eap_knowledge_parse_gate_degraded_total Redis 解析闸门降级到进程内闸门的次数',
    '# TYPE eap_knowledge_parse_gate_degraded_total counter',
    `eap_knowledge_parse_gate_degraded_total ${degradedTotal}`,
    '# HELP eap_knowledge_rate_limit_degraded_total Redis 上传/写限流降级到进程内限流的次数',
    '# TYPE eap_knowledge_rate_limit_degraded_total counter',
    `eap_knowledge_rate_limit_degraded_total ${rateLimitDegradedTotal}`,
    '# HELP eap_knowledge_parse_duration_ms 解析耗时直方图（毫秒）',
    '# TYPE eap_knowledge_parse_duration_ms histogram',
  );
  for (const kind of ['pdf', 'office'] as const) {
    for (const result of ['ok', 'failed', 'busy'] as const) {
      const key = keyOf(kind, result);
      const entry = durationData.get(key) ?? { buckets: durationBuckets.map(() => 0), sum: 0, count: 0 };
      for (let i = 0; i < durationBuckets.length; i += 1) {
        lines.push(`eap_knowledge_parse_duration_ms_bucket{kind="${kind}",result="${result}",le="${durationBuckets[i]}"} ${entry.buckets[i]}`);
      }
      lines.push(`eap_knowledge_parse_duration_ms_bucket{kind="${kind}",result="${result}",le="+Inf"} ${entry.count}`);
      lines.push(`eap_knowledge_parse_duration_ms_sum{kind="${kind}",result="${result}"} ${entry.sum}`);
      lines.push(`eap_knowledge_parse_duration_ms_count{kind="${kind}",result="${result}"} ${entry.count}`);
    }
  }
  return lines;
}
