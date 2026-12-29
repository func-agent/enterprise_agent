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

export function resetKnowledgeParseMetrics(): void {
  counts.clear();
  queueWaitMsTotal = 0;
  queueWaitSamples = 0;
  queueWaitMsMax = 0;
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
  );
  return lines;
}
