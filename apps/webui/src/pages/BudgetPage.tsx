/**
 * 预算看板 —— 平台用量与租户预算水位。
 */
import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { Pencil, Plus, RefreshCw } from 'lucide-react';
import {
  ApiError,
  createManagedApp,
  deleteManagedApp,
  errorMessage,
  fetchBudget,
  fetchManagedApps,
  updateManagedApp,
  type ManagedApp,
} from '../api';
import type { BudgetSummary, Identity } from '../types';
import { formatNumber, formatTokens, formatUsd } from '../format';
import { Badge, EmptyState, ErrorNotice, Loading, PageHead, PageShell, PageTabPanel, PageTabs, Panel, UsageBar } from '../components/ui';
import { Input } from '../components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../components/ui/dialog';

interface AppFormState {
  id: string;
  name: string;
  qpsLimit: string;
  perRequestTokenLimit: string;
  monthlyBudgetUsd: string;
  enabled: boolean;
}

const EMPTY_APP_FORM: AppFormState = {
  id: '',
  name: '',
  qpsLimit: '20',
  perRequestTokenLimit: '32000',
  monthlyBudgetUsd: '50',
  enabled: true,
};

export function BudgetPage({ identity, onUnauthorized }: { identity: Identity; onUnauthorized: () => void }) {
  const [data, setData] = useState<BudgetSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [apps, setApps] = useState<ManagedApp[]>([]);
  const [appsError, setAppsError] = useState<string | null>(null);
  const [appDialogOpen, setAppDialogOpen] = useState(false);
  const [editingAppId, setEditingAppId] = useState<string | null>(null);
  const [appForm, setAppForm] = useState<AppFormState>(EMPTY_APP_FORM);
  const [appFormError, setAppFormError] = useState<string | null>(null);
  const [appSaving, setAppSaving] = useState(false);
  const [appDeleting, setAppDeleting] = useState(false);
  const [confirmDeleteApp, setConfirmDeleteApp] = useState(false);
  const [activeTab, setActiveTab] = useState<'tenants' | 'apps'>('tenants');
  const canManageApps = identity.role === 'platform-admin';

  const loadApps = useCallback(async (): Promise<void> => {
    setAppsError(null);
    try {
      setApps(await fetchManagedApps());
    } catch (err) {
      setAppsError(errorMessage(err));
      if (err instanceof ApiError && err.status === 401) onUnauthorized();
    }
  }, [onUnauthorized]);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      setData(await fetchBudget());
    } catch (err) {
      const message = errorMessage(err);
      setError(message);
      if (err instanceof ApiError && err.status === 401) onUnauthorized();
    } finally {
      setLoading(false);
    }
    await loadApps();
  }, [onUnauthorized, loadApps]);

  useEffect(() => {
    void load();
  }, [load]);

  const openCreateApp = (): void => {
    setEditingAppId(null);
    setAppForm({ ...EMPTY_APP_FORM, id: '' });
    setAppFormError(null);
    setConfirmDeleteApp(false);
    setAppDialogOpen(true);
  };

  const openEditApp = (app: ManagedApp): void => {
    setEditingAppId(app.id);
    setAppForm({
      id: app.id,
      name: app.name,
      qpsLimit: String(app.qpsLimit),
      perRequestTokenLimit: String(app.perRequestTokenLimit),
      monthlyBudgetUsd: String(app.monthlyBudgetUsd),
      enabled: app.enabled,
    });
    setAppFormError(null);
    setConfirmDeleteApp(false);
    setAppDialogOpen(true);
  };

  const removeApp = async (): Promise<void> => {
    if (!editingAppId) return;
    setAppDeleting(true);
    setAppFormError(null);
    try {
      await deleteManagedApp(editingAppId);
      setAppDialogOpen(false);
      setConfirmDeleteApp(false);
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onUnauthorized();
      setAppFormError(errorMessage(err));
      setConfirmDeleteApp(false);
    } finally {
      setAppDeleting(false);
    }
  };

  const saveApp = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const name = appForm.name.trim();
    if (!name) {
      setAppFormError('应用名称不能为空');
      return;
    }
    const qpsLimit = Number(appForm.qpsLimit);
    const perRequestTokenLimit = Number(appForm.perRequestTokenLimit);
    const monthlyBudgetUsd = Number(appForm.monthlyBudgetUsd);
    if (!Number.isInteger(qpsLimit) || qpsLimit < 0) {
      setAppFormError('QPS 上限必须是非负整数');
      return;
    }
    if (!Number.isInteger(perRequestTokenLimit) || perRequestTokenLimit < 0) {
      setAppFormError('单请求 Token 上限必须是非负整数');
      return;
    }
    if (!Number.isFinite(monthlyBudgetUsd) || monthlyBudgetUsd < 0) {
      setAppFormError('月度预算必须是非负数字');
      return;
    }
    setAppSaving(true);
    setAppFormError(null);
    try {
      const payload = { name, qpsLimit, perRequestTokenLimit, monthlyBudgetUsd, enabled: appForm.enabled };
      if (editingAppId) {
        await updateManagedApp(editingAppId, payload);
      } else {
        const id = appForm.id.trim();
        await createManagedApp({ ...payload, ...(id ? { id } : {}) });
      }
      setAppDialogOpen(false);
      await loadApps();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onUnauthorized();
      setAppFormError(errorMessage(err));
    } finally {
      setAppSaving(false);
    }
  };

  return (
    <PageShell>
      <PageHead
        title="预算看板"
        subtitle={data ? `${data.month} 月度用量与租户预算水位` : '月度用量与租户预算水位'}
        description="跟踪请求、Token、费用与预算水位。"
        actions={
          <button type="button" className="btn btn-ghost" onClick={() => void load()}>
            <RefreshCw className="size-4" />刷新
          </button>
        }
      />

      {loading ? <Loading text="预算数据加载中…" /> : null}
      {error ? <ErrorNotice message={error} onRetry={() => void load()} /> : null}

      {!loading && !error && data ? (
        <>
          <div className="stat-row mb">
            <div className="stat-card">
              <span className="stat-label">本月请求数</span>
              <span className="stat-value">{formatNumber(data.platform.requests)}</span>
            </div>
            <div className="stat-card">
              <span className="stat-label">输入 Token</span>
              <span className="stat-value">{formatTokens(data.platform.promptTokens)}</span>
            </div>
            <div className="stat-card">
              <span className="stat-label">输出 Token</span>
              <span className="stat-value">{formatTokens(data.platform.completionTokens)}</span>
            </div>
            <div className="stat-card">
              <span className="stat-label">预估成本</span>
              <span className="stat-value">{formatUsd(data.platform.costUsd)}</span>
            </div>
          </div>

          <PageTabs
            idPrefix="budget"
            ariaLabel="预算看板内容"
            items={[
              { key: 'tenants', label: '租户预算' },
              { key: 'apps', label: '应用与配额' },
            ]}
            value={activeTab}
            onChange={setActiveTab}
          />

          <PageTabPanel idPrefix="budget" tabKey="tenants" active={activeTab === 'tenants'}>
          <Panel title="租户预算">
            {data.tenants.length === 0 ? (
              <EmptyState text="暂无租户预算数据" />
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>租户</th>
                      <th>名称</th>
                      <th>月度预算</th>
                      <th>已用成本</th>
                      <th>已用 Token</th>
                      <th>请求数</th>
                      <th>使用率</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.tenants.map((tenant) => (
                      <tr key={tenant.tenantId}>
                        <td>
                          <code className="code-name">{tenant.tenantId}</code>
                        </td>
                        <td>{tenant.name}</td>
                        <td>{formatUsd(tenant.budgetUsd)}</td>
                        <td>{formatUsd(tenant.usedUsd)}</td>
                        <td>
                          {formatTokens(tenant.usedTokens)}
                          <span className="td-sub"> / {formatTokens(tenant.tokenBudget)}</span>
                        </td>
                        <td>{formatNumber(tenant.requests)}</td>
                        <td className="td-usage">
                          <UsageBar ratio={tenant.ratio} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
          </PageTabPanel>

          <PageTabPanel idPrefix="budget" tabKey="apps" active={activeTab === 'apps'}>
          <Panel
            title="应用与配额"
            extra={canManageApps ? (
              <button type="button" className="btn btn-ghost btn-sm" onClick={openCreateApp}>
                <Plus className="size-3.5" aria-hidden="true" />新建应用
              </button>
            ) : <span className="text-muted-foreground text-xs">仅平台管理员可编辑</span>}
          >
            {appsError ? <ErrorNotice message={appsError} onRetry={() => void loadApps()} /> : null}
            {apps.length === 0 ? (
              <EmptyState text="暂无应用配置" />
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>应用 ID</th>
                      <th>名称</th>
                      <th>状态</th>
                      <th>QPS 上限</th>
                      <th>单请求 Token 上限</th>
                      <th>月度预算</th>
                      <th>已用成本</th>
                      <th>已用 Token</th>
                      <th>请求数</th>
                      <th>使用率</th>
                      {canManageApps ? <th className="text-end">操作</th> : null}
                    </tr>
                  </thead>
                  <tbody>
                    {apps.map((app) => {
                      const appUsage = data.apps?.find((row) => row.appId === app.id && row.tenantId === app.tenantId);
                      return (
                      <tr key={app.id}>
                        <td><code className="code-name">{app.id}</code></td>
                        <td>{app.name}</td>
                        <td>
                          <Badge tone={app.enabled ? 'success' : 'neutral'}>{app.enabled ? '启用' : '停用'}</Badge>
                        </td>
                        <td>{formatNumber(app.qpsLimit)}</td>
                        <td>{formatNumber(app.perRequestTokenLimit)}</td>
                        <td>{formatUsd(app.monthlyBudgetUsd)}</td>
                        <td>{appUsage ? formatUsd(appUsage.usedUsd) : '—'}</td>
                        <td>{appUsage ? formatTokens(appUsage.usedTokens) : '—'}</td>
                        <td>{appUsage ? formatNumber(appUsage.requests) : '—'}</td>
                        <td className="td-usage">
                          <UsageBar ratio={appUsage?.ratio ?? 0} />
                        </td>
                        {canManageApps ? (
                          <td className="text-end">
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm min-h-6"
                              aria-label={`编辑应用 ${app.name}`}
                              title="编辑应用"
                              onClick={() => openEditApp(app)}
                            >
                              <Pencil className="size-3.5" aria-hidden="true" />
                            </button>
                          </td>
                        ) : null}
                      </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
          </PageTabPanel>
        </>
      ) : null}

      <Dialog open={appDialogOpen} onOpenChange={(open) => { if (!appSaving) setAppDialogOpen(open); }}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{editingAppId ? `编辑应用 · ${editingAppId}` : '新建应用'}</DialogTitle>
            <DialogDescription>
              应用承载预算 / 限流与技能应用级绑定（appIds）。停用后不再出现在应用选择器中；已绑定的技能仍保留引用。
              未被引用的应用可删除；被技能 / 触发器 / 工作流运行 / 会话引用的应用不能删除，请改为停用（归档）。
            </DialogDescription>
          </DialogHeader>
          {appFormError ? <ErrorNotice message={appFormError} /> : null}
          <form className="grid gap-3 sm:grid-cols-2" onSubmit={(event) => void saveApp(event)}>
            <label className="flex flex-col gap-1.5 text-xs font-medium" htmlFor="app-form-id">
              应用 ID（新建可选，留空自动生成）
              <Input
                id="app-form-id"
                value={appForm.id}
                disabled={editingAppId !== null}
                aria-describedby={editingAppId !== null ? 'app-form-id-hint' : undefined}
                title={editingAppId !== null ? '应用 ID 创建后不可修改' : undefined}
                onChange={(event) => setAppForm((prev) => ({ ...prev, id: event.target.value }))}
                placeholder="app-finance"
              />
              {editingAppId !== null ? (
                <span id="app-form-id-hint" className="text-muted-foreground text-xs leading-4 font-normal">
                  应用 ID 创建后不可修改（技能 / 触发器 / 工作流 / 会话 / 预算均按 ID 关联）
                </span>
              ) : null}
            </label>
            <label className="flex flex-col gap-1.5 text-xs font-medium" htmlFor="app-form-name">
              名称
              <Input
                id="app-form-name"
                value={appForm.name}
                onChange={(event) => setAppForm((prev) => ({ ...prev, name: event.target.value }))}
                placeholder="财务应用"
              />
            </label>
            <label className="flex flex-col gap-1.5 text-xs font-medium" htmlFor="app-form-qps">
              QPS 上限
              <Input
                id="app-form-qps"
                type="number"
                min={0}
                value={appForm.qpsLimit}
                onChange={(event) => setAppForm((prev) => ({ ...prev, qpsLimit: event.target.value }))}
              />
            </label>
            <label className="flex flex-col gap-1.5 text-xs font-medium" htmlFor="app-form-tokens">
              单请求 Token 上限
              <Input
                id="app-form-tokens"
                type="number"
                min={0}
                value={appForm.perRequestTokenLimit}
                onChange={(event) => setAppForm((prev) => ({ ...prev, perRequestTokenLimit: event.target.value }))}
              />
            </label>
            <label className="flex flex-col gap-1.5 text-xs font-medium" htmlFor="app-form-budget">
              月度预算（USD）
              <Input
                id="app-form-budget"
                type="number"
                min={0}
                step="0.01"
                value={appForm.monthlyBudgetUsd}
                onChange={(event) => setAppForm((prev) => ({ ...prev, monthlyBudgetUsd: event.target.value }))}
              />
            </label>
            <label className="flex min-h-8 items-end gap-1.5 text-xs font-medium">
              <input
                type="checkbox"
                className="accent-primary"
                checked={appForm.enabled}
                onChange={(event) => setAppForm((prev) => ({ ...prev, enabled: event.target.checked }))}
              />
              启用
            </label>
            <DialogFooter className="sm:col-span-2">
              {editingAppId ? (
                <button
                  type="button"
                  className="btn btn-danger me-auto"
                  disabled={appSaving || appDeleting}
                  onClick={() => {
                    if (confirmDeleteApp) void removeApp();
                    else setConfirmDeleteApp(true);
                  }}
                >
                  {appDeleting ? '删除中…' : confirmDeleteApp ? '确认删除（不可恢复）' : '删除应用'}
                </button>
              ) : null}
              <button type="button" className="btn btn-ghost" disabled={appSaving || appDeleting} onClick={() => setAppDialogOpen(false)}>
                取消
              </button>
              <button type="submit" className="btn btn-primary" disabled={appSaving || appDeleting}>
                {appSaving ? '保存中…' : '保存应用'}
              </button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </PageShell>
  );
}
