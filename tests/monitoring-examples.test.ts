/**
 * 监控示例与网关 /metrics 实现的一致性守卫：
 *   - 抓取示例必须命中 /metrics 且声明鉴权方式（/metrics 需要 platform-admin Bearer）；
 *   - 告警规则引用的每个 `eap_*` 指标名都必须在网关 admin 路由里真实存在（防止文档漂移）；
 *   - Helm ServiceMonitor 默认关闭且带授权 Secret 占位。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(__dirname, '..');
const scrape = readFileSync(resolve(ROOT, 'docs/examples/prometheus-eap.yml'), 'utf8');
const rules = readFileSync(resolve(ROOT, 'docs/examples/prometheus-eap-rules.yml'), 'utf8');
const adminSource = readFileSync(resolve(ROOT, 'packages/gateway/src/routes/admin.ts'), 'utf8');
const parseMetricsSource = readFileSync(resolve(ROOT, 'packages/gateway/src/knowledge/parse-metrics.ts'), 'utf8');
const httpMetricsSource = readFileSync(resolve(ROOT, 'packages/gateway/src/http-metrics.ts'), 'utf8');
const approvalMetricsSource = readFileSync(resolve(ROOT, 'packages/gateway/src/approval-metrics.ts'), 'utf8');
const searchCacheMetricsSource = readFileSync(resolve(ROOT, 'packages/mcp-hub/src/search-cache-metrics.ts'), 'utf8');
const rateLimitMetricsSource = readFileSync(resolve(ROOT, 'packages/gateway/src/rate-limit-metrics.ts'), 'utf8');
const metricsSource = `${adminSource}\n${parseMetricsSource}\n${httpMetricsSource}\n${approvalMetricsSource}\n${searchCacheMetricsSource}\n${rateLimitMetricsSource}`;

describe('Prometheus 示例与 /metrics 契约', () => {
  it('抓取配置指向 /metrics 并声明 Bearer 令牌文件，告警规则含关键告警', () => {
    expect(scrape).toContain('metrics_path: /metrics');
    expect(scrape).toContain('authorization:');
    expect(scrape).toContain('credentials_file:');
    expect(scrape).toContain('agentgateway.eap-app.svc:8080');
    // MCP Hub 搜索缓存指标抓取（内部端口无鉴权，只抓 knowledge 端口避免三端口重复计数）
    expect(scrape).toContain('job_name: eap-mcphub');
    expect(scrape).toContain('mcp-hub.eap-app.svc:8091');
    for (const alert of [
      'EapOrphanGcAlert',
      'EapOrphanGcOrphanCountHigh',
      'EapOrphanGcApplyModeEnabled',
      'EapStorageOrphanGcNeverRan',
      'EapStorageOrphanGcStale',
      'EapOrphanGcDeleteSpike',
      'EapUnhandledRejections',
      'EapKnowledgeParseBusy',
      'EapKnowledgeParseQueueWaitHigh',
      'EapKnowledgeParseFailuresHigh',
      'EapKnowledgeParseQueueActiveHigh',
      'EapHttp5xxRateHigh',
      'EapApprovalsPendingHigh',
      'EapApprovalsPendingOldestHigh',
      'EapKnowledgeSearchCacheDegradedHigh',
      'EapKnowledgeRateLimitDegradedHigh',
      'EapKnowledgeSearchCacheMissRateHigh',
      'EapWriteRateLimitDegradedHigh',
    ]) {
      expect(rules).toContain(`alert: ${alert}`);
    }
  });

  it('告警引用的 eap_* 指标名全部存在于网关 /metrics 实现中', () => {
    const referenced = new Set<string>();
    for (const match of rules.matchAll(/\beap_[a-z0-9_]+/g)) referenced.add(match[0]);
    expect(referenced.size).toBeGreaterThan(3);
    for (const metric of referenced) {
      expect(metricsSource, `告警引用的 ${metric} 在 /metrics 实现（admin.ts 或 parse-metrics.ts）中不存在`).toContain(metric);
    }
    // 阈值/边界类 gauge 也要真实暴露，运维才能核对告警阈值与配置漂移
    for (const metric of [
      'eap_storage_orphan_gc_alert_threshold',
      'eap_storage_orphan_gc_min_age_seconds',
      'eap_storage_orphan_gc_interval_seconds',
      'eap_storage_orphan_gc_max_delete_per_run',
      'eap_storage_orphan_gc_max_delete_per_tenant',
    ]) {
      expect(adminSource, `缺少配置 gauge ${metric}`).toContain(metric);
    }
  });

  it('每条告警规则结构完整（alert/expr/for/labels/annotations）', () => {
    const blocks = rules.split(/\n\s*-\s+alert:/).slice(1);
    expect(blocks.length).toBeGreaterThanOrEqual(7);
    for (const block of blocks) {
      expect(block).toMatch(/\n\s+expr:/);
      expect(block).toMatch(/\n\s+for:/);
      expect(block).toMatch(/\n\s+labels:/);
      expect(block).toMatch(/\n\s+annotations:/);
      expect(block).toMatch(/\n\s+severity:/);
    }
  });

  it('Helm ServiceMonitor 默认关闭且支持令牌 Secret 授权', () => {
    const values = readFileSync(resolve(ROOT, 'deploy/helm/values.yaml'), 'utf8');
    const template = readFileSync(resolve(ROOT, 'deploy/helm/templates/servicemonitor.yaml'), 'utf8');
    expect(values).toMatch(/serviceMonitor:[\s\S]*?enabled: false/);
    expect(template).toContain('monitoring.coreos.com/v1');
    expect(template).toContain('authorizationSecret');
    expect(template).toContain('path: /metrics');
    expect(template).toContain('eap.fullname" . }}-mcp-hub');
    expect(template).toContain('app.kubernetes.io/component: mcp-hub');
    expect(template).toContain('port: knowledge');
  });
});

describe('Grafana 看板示例', () => {
  it('看板 JSON 结构合法且面板查询引用真实解析指标', () => {
    const dashboard = JSON.parse(readFileSync(resolve(ROOT, 'docs/examples/grafana-eap-knowledge-parse-dashboard.json'), 'utf8')) as {
      uid?: string; panels?: Array<{ targets?: Array<{ expr?: string }> }>;
    };
    expect(dashboard.uid).toBe('eap-knowledge-parse');
    expect((dashboard.panels ?? []).length).toBeGreaterThanOrEqual(3);
    const exprs = (dashboard.panels ?? []).flatMap((panel) => (panel.targets ?? []).map((t) => t.expr ?? ''));
    expect(exprs.join('\n')).toContain('eap_knowledge_parse_total');
    expect(exprs.join('\n')).toContain('eap_knowledge_parse_queue_wait_ms_max');
    expect(exprs.join('\n')).toContain('eap_knowledge_parse_active');
    expect(exprs.join('\n')).toContain('eap_knowledge_parse_duration_ms_bucket');
    expect(exprs.join('\n')).toContain('eap_http_requests_total');
    expect(exprs.join('\n')).toContain('eap_http_request_duration_ms_bucket');
    expect(exprs.join('\n')).toContain('eap_approvals_pending');
    expect(exprs.join('\n')).toContain('eap_approvals_pending_oldest_age_seconds');
    expect(exprs.join('\n')).toContain('eap_knowledge_search_cache_hits_total');
    expect(exprs.join('\n')).toContain('eap_knowledge_search_cache_misses_total');
    expect(exprs.join('\n')).toContain('eap_knowledge_search_cache_invalidations_total');
    expect(exprs.join('\n')).toContain('eap_knowledge_search_cache_degraded_total');
    expect(exprs.join('\n')).toContain('eap_knowledge_rate_limit_degraded_total');
    expect(exprs.join('\n')).toContain('eap_rate_limit_degraded_total');
  });
});

describe('HTTP 请求指标', () => {
  it('按方法/路由/状态类累计并输出耗时直方图', async () => {
    const { renderHttpMetrics, recordHttpRequest, resetHttpMetrics } = await import('../packages/gateway/src/http-metrics.js');
    resetHttpMetrics();
    recordHttpRequest('GET', '/v1/knowledge/docs', 200, 30);
    recordHttpRequest('POST', '/v1/knowledge/docs', 201, 600);
    recordHttpRequest('GET', '/v1/knowledge/docs', 503, 200);
    const text = renderHttpMetrics().join('\n');
    expect(text).toContain('eap_http_requests_total{method="GET",route="/v1/knowledge/docs",status="2xx"} 1');
    expect(text).toContain('eap_http_requests_total{method="GET",route="/v1/knowledge/docs",status="5xx"} 1');
    expect(text).toContain('eap_http_request_duration_ms_count{method="POST",route="/v1/knowledge/docs"} 1');
    expect(text).toContain('eap_http_request_duration_ms_sum{method="POST",route="/v1/knowledge/docs"} 600');
    resetHttpMetrics();
  });
});

describe('审批积压指标', () => {
  it('渲染待审批数量与最老等待秒数，并经 SQLite/PostgreSQL 存储统计一致', async () => {
    const { renderApprovalMetrics, oldestPendingAgeSeconds } = await import('../packages/gateway/src/approval-metrics.js');
    const now = Date.parse('2026-12-30T12:00:00.000Z');
    expect(oldestPendingAgeSeconds(undefined, now)).toBe(0);
    expect(oldestPendingAgeSeconds('2026-12-30T10:00:00.000Z', now)).toBe(7200);
    const text = renderApprovalMetrics({ pending: 2, oldestCreatedAt: '2026-12-30T11:59:00.000Z' }, now).join('\n');
    expect(text).toContain('eap_approvals_pending 2');
    expect(text).toContain('eap_approvals_pending_oldest_age_seconds 60');
    expect(text).toContain('# TYPE eap_approvals_pending gauge');

    const { SqliteMetadataStore } = await import('@eap/platform-core');
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    const base = {
      tenantId: 't-metrics', userId: 'u1', sessionId: 's1', traceId: 'tr-1', tool: 'knowledge.upsert_document',
      args: { id: 'd1' }, reason: 'test', status: 'pending' as const,
      createdAt: '2026-12-30T10:00:00.000Z',
    };
    await store.createApproval({ ...base, id: 'apr-1' });
    await store.createApproval({ ...base, id: 'apr-2', status: 'approved', createdAt: '2026-12-30T09:00:00.000Z' });
    await store.createApproval({ ...base, id: 'apr-3', createdAt: '2026-12-30T11:00:00.000Z' });
    const stats = await store.pendingApprovalStats();
    expect(stats.pending).toBe(2);
    expect(stats.oldestCreatedAt).toBe('2026-12-30T10:00:00.000Z');
    await store.close();
  });
});
