/**
 * 工具目录 —— 展示当前租户可用的 MCP 工具与治理属性。
 *
 * 样式口径与知识库 / 资料空间 / 工作流 / 技能**完全一致**：
 * `btn btn-ghost` 刷新按钮、**一个** Panel + `div.table-wrap` + `table.table`、行内 `Badge`、
 * 服务健康摘要放在 Panel 的 `extra`（与其它页「共 N 条」同一位置）。
 * 之前是「健康状态卡片行 + 每个 Server 一个 Panel」，与其它页结构不一致。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { LayoutGrid, RefreshCw } from 'lucide-react';
import { errorMessage, fetchMcpHealth, listMcpTools, ApiError } from '../api';
import type { GatewayTool, McpServerHealth } from '../types';
import { Badge, EmptyState, ErrorNotice, Loading, PageHead, PageShell, Panel } from '../components/ui';
import { sensitivityLabel, sensitivityTone } from '../format';

export function ToolsPage({ onUnauthorized }: { onUnauthorized: () => void }) {
  const [tools, setTools] = useState<GatewayTool[]>([]);
  const [health, setHealth] = useState<McpServerHealth[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const [catalog, servers] = await Promise.all([listMcpTools(), fetchMcpHealth()]);
      setTools(catalog);
      setHealth(servers);
    } catch (err) {
      const message = errorMessage(err);
      setError(message);
      if (err instanceof ApiError && err.status === 401) onUnauthorized();
    } finally {
      setLoading(false);
    }
  }, [onUnauthorized]);

  useEffect(() => {
    void load();
  }, [load]);

  /** 工具列表：按服务名排序，服务内按工具名排序（与服务分组时的顺序一致）。 */
  const ordered = useMemo(() => {
    return [...tools].sort((a, b) => (
      a.server_id === b.server_id
        ? a.name.localeCompare(b.name)
        : a.server_id.localeCompare(b.server_id)
    ));
  }, [tools]);

  /** 服务健康摘要（放在 Panel 的 extra，与其它页「共 N 条」同一位置）。 */
  const healthSummary = useMemo(() => {
    if (!health.length) return '共 0 个工具';
    const servers = health
      .map((item) => `${item.serverId} ${item.ok ? '正常' : '异常'}`)
      .join(' · ');
    return `${servers} · 共 ${tools.length} 个工具`;
  }, [health, tools.length]);

  return (
    <PageShell>
      <PageHead
        title="工具目录"
        subtitle="查看当前租户可用的 MCP 工具。"
        description="含服务健康、人工确认、数据范围与密级。"
        actions={
          <button type="button" className="btn btn-ghost" onClick={() => void load()}>
            <RefreshCw className="size-4" />刷新
          </button>
        }
      />

      {loading ? <Loading text="工具目录加载中…" /> : null}
      {error ? <ErrorNotice message={error} onRetry={() => void load()} /> : null}

      {!loading && !error ? (
        <Panel
          title={
            <span className="flex items-center gap-2">
              <LayoutGrid className="text-primary size-4" aria-hidden="true" />
              工具目录
            </span>
          }
          extra={<span className="text-muted-foreground text-xs whitespace-nowrap">{healthSummary}</span>}
        >
          {ordered.length === 0 ? (
            <EmptyState text="当前租户没有可用工具" hint="请检查租户工具白名单配置。" />
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>工具名</th>
                    <th>服务</th>
                    <th>描述</th>
                    <th>人工确认</th>
                    <th>数据范围</th>
                    <th>密级</th>
                  </tr>
                </thead>
                <tbody>
                  {ordered.map((tool) => (
                    <tr key={tool.name}>
                      <td>
                        <code className="code-name">{tool.name}</code>
                      </td>
                      <td className="td-nowrap">{tool.server_id}</td>
                      <td className="td-desc">{tool.description}</td>
                      <td>
                        {tool.requires_confirmation ? (
                          <Badge tone="warning">需确认</Badge>
                        ) : (
                          <Badge tone="neutral">自动执行</Badge>
                        )}
                      </td>
                      <td className="td-nowrap">{tool.data_scope ?? '—'}</td>
                      <td>
                        <Badge tone={sensitivityTone(tool.sensitivity)}>
                          {sensitivityLabel(tool.sensitivity)}
                        </Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      ) : null}
    </PageShell>
  );
}
