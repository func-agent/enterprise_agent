import { useCallback, useEffect, useMemo, useState } from 'react';
import { KeyRound, Pencil, Plus, Power, RefreshCw, Trash2 } from 'lucide-react';
import {
  ApiError,
  createManagedUser,
  deleteManagedUser,
  errorMessage,
  getExternalIdpSettings,
  listManagedTenants,
  listManagedUsers,
  resetExternalIdpSettings,
  resetManagedUserPassword,
  saveExternalIdpSettings,
  setManagedUserEnabled,
  updateManagedUser,
} from '../api';
import type { ExternalIdpEntry, ExternalIdpSettings, Identity, ManagedTenant, ManagedUser, ManagedUserInput } from '../types';
import { Badge, EmptyState, ErrorNotice, Loading, PageHead, PageShell, PageTabPanel, PageTabs, Pagination, Panel } from '../components/ui';
import { Input } from '../components/ui/input';
import { SearchInput } from '../components/ui/search-input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../components/ui/dialog';
import { UserEditor } from '../components/UserEditor';
import { useToast } from '../components/Toast';
import { roleLabel, sensitivityLabel, sensitivityTone } from '../format';

export function UsersPage({ identity, onUnauthorized }: { identity: Identity; onUnauthorized: () => void }) {
  const toast = useToast();
  const [users, setUsers] = useState<ManagedUser[]>([]);
  const [tenants, setTenants] = useState<ManagedTenant[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [editor, setEditor] = useState<{ user: ManagedUser | null } | null>(null);
  const [confirming, setConfirming] = useState<{ action: 'reset' | 'delete'; user: ManagedUser } | null>(null);
  const [password, setPassword] = useState<{ username: string; value: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [requestedPage, setRequestedPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [idpSettings, setIdpSettings] = useState<ExternalIdpSettings | null>(null);
  const [idpRows, setIdpRows] = useState<ExternalIdpEntry[]>([]);
  const [idpBusy, setIdpBusy] = useState(false);
  const [activeTab, setActiveTab] = useState<'users' | 'idp'>('users');

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const [userList, tenantList, externalIdps] = await Promise.all([
        listManagedUsers(),
        listManagedTenants(),
        getExternalIdpSettings(),
      ]);
      setUsers(userList);
      setTenants(tenantList);
      setIdpSettings(externalIdps);
      setIdpRows(externalIdps.effective);
    } catch (err) {
      setError(errorMessage(err));
      if (err instanceof ApiError && err.status === 401) onUnauthorized();
    } finally {
      setLoading(false);
    }
  }, [onUnauthorized]);

  useEffect(() => { void load(); }, [load]);

  const handleActionError = useCallback((err: unknown): void => {
    setActionError(errorMessage(err));
    if (err instanceof ApiError && err.status === 401) onUnauthorized();
  }, [onUnauthorized]);

  const saveUser = async (input: ManagedUserInput): Promise<void> => {
    if (!editor) return;
    setBusy('save');
    setActionError(null);
    try {
      const target = editor.user;
      const creating = target === null;
      const result = creating
        ? await createManagedUser(input)
        : await updateManagedUser(target.id, {
            email: input.email,
            firstName: input.firstName,
            lastName: input.lastName,
            role: input.role,
            tenantId: input.tenantId,
            deptId: input.deptId,
            sensitivity: input.sensitivity,
          });
      if (result.password) setPassword({ username: result.user.username, value: result.password });
      setEditor(null);
      toast.push(creating ? `用户 ${result.user.username} 已创建` : `用户 ${result.user.username} 已更新${result.sessionRevoked ? '，现有会话已注销' : '，请重新登录后生效'}`, 'success');
      await load();
    } catch (err) {
      handleActionError(err);
      throw err;
    } finally {
      setBusy(null);
    }
  };

  const toggleEnabled = async (user: ManagedUser): Promise<void> => {
    setBusy(user.id);
    setActionError(null);
    try {
      const result = await setManagedUserEnabled(user.id, !user.enabled);
      toast.push(`用户 ${user.username} 已${user.enabled ? '停用' : '启用'}${result.sessionRevoked ? '，现有会话已注销' : ''}`, 'success');
      await load();
    } catch (err) {
      handleActionError(err);
    } finally {
      setBusy(null);
    }
  };

  const runConfirmedAction = async (): Promise<void> => {
    if (!confirming) return;
    const { action, user } = confirming;
    setBusy(user.id);
    setActionError(null);
    try {
      if (action === 'reset') {
        const result = await resetManagedUserPassword(user.id);
        setPassword({ username: user.username, value: result.password });
        toast.push(`用户 ${user.username} 的密码已重置`, 'success');
      } else {
        await deleteManagedUser(user.id);
        toast.push(`用户 ${user.username} 已删除`, 'success');
      }
      setConfirming(null);
      await load();
    } catch (err) {
      handleActionError(err);
    } finally {
      setBusy(null);
    }
  };

  const copyPassword = async (): Promise<void> => {
    if (!password) return;
    try {
      if (!navigator.clipboard) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(password.value);
      toast.push('密码已复制', 'success');
    } catch {
      toast.push('浏览器未允许剪贴板访问，请选中密码手动复制', 'warning');
    }
  };

  const saveExternalIdps = async (): Promise<void> => {
    const cleaned = idpRows.map((row) => ({ alias: row.alias.trim(), label: row.label.trim() }));
    if (cleaned.some((row) => !row.alias || !row.label)) {
      setActionError('请填写完整的外部身份源别名与显示名');
      return;
    }
    setIdpBusy(true);
    setActionError(null);
    try {
      const next = await saveExternalIdpSettings(cleaned);
      setIdpSettings(next);
      setIdpRows(next.effective);
      toast.push(`已保存 ${next.effective.length} 个外部身份源，刷新登录页后生效`, 'success');
    } catch (err) {
      handleActionError(err);
    } finally {
      setIdpBusy(false);
    }
  };

  const resetExternalIdps = async (): Promise<void> => {
    setIdpBusy(true);
    setActionError(null);
    try {
      const next = await resetExternalIdpSettings();
      setIdpSettings(next);
      setIdpRows(next.effective);
      toast.push('已恢复环境变量配置（AUTH_EXTERNAL_IDPS）', 'success');
    } catch (err) {
      handleActionError(err);
    } finally {
      setIdpBusy(false);
    }
  };

  const filteredUsers = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return users;
    return users.filter((user) => [
      user.username, user.email, user.firstName, user.lastName,
      user.role, user.tenantId, user.deptId,
    ].some((value) => value.toLowerCase().includes(keyword)));
  }, [query, users]);
  const totalPages = Math.max(1, Math.ceil(filteredUsers.length / pageSize));
  const page = Math.min(requestedPage, totalPages);
  const pageUsers = useMemo(
    () => filteredUsers.slice((page - 1) * pageSize, page * pageSize),
    [filteredUsers, page, pageSize],
  );
  const summary = useMemo(() => ({
    total: users.length,
    enabled: users.filter((user) => user.enabled).length,
    admins: users.filter((user) => user.enabled && user.role === 'platform-admin').length,
    disabled: users.filter((user) => !user.enabled).length,
  }), [users]);

  return (
    <PageShell>
      <PageHead
        title="用户与权限"
        subtitle="管理 enterprise realm 的人员账号。"
        description="属性保存到 Keycloak，修改后用户需重新登录。"
        actions={
          <>
            <button type="button" className="btn btn-ghost" disabled={loading || busy !== null} onClick={() => void load()}><RefreshCw className={`size-4 ${loading ? 'animate-spin' : ''}`} />刷新</button>
            <button type="button" className="btn btn-primary" disabled={loading || busy !== null} onClick={() => { setActionError(null); setEditor({ user: null }); }}><Plus className="size-4" />新增用户</button>
          </>
        }
      />

      {loading ? <Loading text="用户列表加载中…" /> : null}
      {error ? <ErrorNotice message={error} onRetry={() => void load()} /> : null}
      {actionError ? <div className="mb-4"><ErrorNotice title="操作失败" message={actionError} /></div> : null}

      {!loading && !error ? (
        <>
          <div className="stat-row mb">
            <div className="stat-card"><span className="stat-label">人员账号</span><span className="stat-value">{summary.total}</span></div>
            <div className="stat-card"><span className="stat-label">已启用</span><span className="stat-value">{summary.enabled}</span></div>
            <div className="stat-card"><span className="stat-label">平台管理员</span><span className="stat-value">{summary.admins}</span></div>
            <div className="stat-card"><span className="stat-label">已停用</span><span className="stat-value">{summary.disabled}</span></div>
          </div>

          <PageTabs
            idPrefix="users"
            ariaLabel="用户与权限内容"
            items={[
              { key: 'users', label: '人员账号' },
              { key: 'idp', label: '外部身份接入' },
            ]}
            value={activeTab}
            onChange={setActiveTab}
          />

          <PageTabPanel idPrefix="users" tabKey="users" active={activeTab === 'users'}>
          <Panel title={`人员账号（${filteredUsers.length}）`}>
            {/* 搜索框用共享的 SearchInput —— 图标绝对定位 + ps-9 + 可访问名一次锁死，
                不再靠外层容器的 focus-within 兜底：input 是 outline-none，
                焦点指示必须来自输入框自身，否则键盘聚焦没有可见反馈。 */}
            <div className="mb-3">
              <SearchInput
                containerClassName="flex-1"
                value={query}
                onChange={(event) => { setQuery(event.target.value); setRequestedPage(1); }}
                placeholder="搜索用户名、邮箱、角色、租户或部门"
                aria-label="搜索用户"
              />
            </div>
            {filteredUsers.length === 0 ? (
              <EmptyState text={query ? '没有匹配的用户' : '暂无人员账号'} hint={query ? '请调整搜索条件。' : '点击右上角「新增用户」创建账号。'} />
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead><tr><th>用户</th><th>角色</th><th>租户 / 部门</th><th>密级</th><th>状态</th><th className="min-w-64">操作</th></tr></thead>
                  <tbody>
                    {pageUsers.map((user) => {
                      const self = user.id === identity.user_id;
                      const lastAdmin = summary.admins <= 1 && user.enabled && user.role === 'platform-admin';
                      return (
                        <tr key={user.id} data-user-id={user.id}>
                          <td>
                            <div className="flex items-center gap-2"><span className="font-medium">{user.username}</span>{self ? <Badge tone="primary">当前账号</Badge> : null}</div>
                            <div className="text-muted-foreground mt-1 text-xs">{user.lastName}{user.firstName} · {user.email}</div>
                          </td>
                          <td><Badge tone={user.role === 'platform-admin' ? 'primary' : 'neutral'}>{roleLabel(user.role)}</Badge></td>
                          <td><code className="text-xs">{user.tenantId}</code><div className="text-muted-foreground mt-1 text-xs">{user.deptId}</div></td>
                          <td><Badge tone={sensitivityTone(user.sensitivity)}>{sensitivityLabel(user.sensitivity)}</Badge></td>
                          <td><Badge tone={user.enabled ? 'success' : 'warning'}>{user.enabled ? '已启用' : '已停用'}</Badge></td>
                          <td>
                            <div className="flex flex-wrap items-center gap-1">
                              {/* 行内是**纯图标**按钮：图标 14px + py-1 8px = 22px，差 2px 到不了触控下限，
                                  补 `min-h-6`（24px）—— 与资料空间 / 技能 / 模型 / 知识库页同一口径。
                                  可访问名放在 aria-label 上（脚本按角色+名字定位，不要改回可见文字）。 */}
                              <button type="button" className="btn btn-ghost btn-sm min-h-6" title="编辑用户" aria-label="编辑" disabled={busy !== null} onClick={() => { setActionError(null); setEditor({ user }); }}><Pencil aria-hidden="true" className="size-3.5" /></button>
                              <button type="button" className="btn btn-ghost btn-sm min-h-6" title="重置密码" aria-label="重置密码" disabled={busy !== null} onClick={() => { setActionError(null); setConfirming({ action: 'reset', user }); }}><KeyRound aria-hidden="true" className="size-3.5" /></button>
                              <button type="button" className="btn btn-ghost btn-sm min-h-6" title={self && user.enabled ? '不能停用当前登录账号' : lastAdmin ? '不能停用最后一个平台管理员' : user.enabled ? '停用用户' : '启用用户'} aria-label={user.enabled ? '停用' : '启用'} disabled={busy !== null || (self && user.enabled) || lastAdmin} onClick={() => void toggleEnabled(user)}><Power aria-hidden="true" className="size-3.5" /></button>
                              <button type="button" className="btn btn-ghost btn-sm min-h-6 text-destructive hover:text-destructive" title={self ? '不能删除当前登录账号' : lastAdmin ? '不能删除最后一个平台管理员' : '删除用户'} aria-label={`删除用户 ${user.username}`} disabled={busy !== null || self || lastAdmin} onClick={() => { setActionError(null); setConfirming({ action: 'delete', user }); }}><Trash2 aria-hidden="true" className="size-3.5" /></button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            <Pagination
              page={page}
              pageSize={pageSize}
              total={filteredUsers.length}
              onPageChange={setRequestedPage}
              onPageSizeChange={(value) => { setPageSize(value); setRequestedPage(1); }}
              disabled={loading || busy !== null}
              label="用户列表分页"
            />
          </Panel>
          </PageTabPanel>

          <PageTabPanel idPrefix="users" tabKey="idp" active={activeTab === 'idp'}>
          <Panel
            title="外部身份接入（OIDC / 企业 IdP）"
            extra={
              <Badge tone={idpSettings?.source === 'managed' ? 'primary' : 'neutral'}>
                {idpSettings?.source === 'managed'
                  ? '控制台配置'
                  : idpSettings?.env.length
                    ? '环境变量配置'
                    : '未配置'}
              </Badge>
            }
          >
            <p className="text-muted-foreground mb-3 text-xs leading-5">
              管理登录页上的外部身份快捷入口（经 Keycloak Identity Broker）。别名必须与 Keycloak realm 中
              identityProvider 的 alias 一致；客户端凭据与 Mapper 请用
              <code className="mx-1 font-mono">scripts/keycloak-admin.py configure-idp</code>
              与模板配置（见 <code className="font-mono">docs/external-idp-integration.md</code>）。保存后刷新登录页即可出现对应按钮。
            </p>
            {idpRows.length === 0 ? (
              <p className="text-muted-foreground border-border/80 rounded-lg border border-dashed px-3 py-4 text-xs">
                尚未配置外部身份源；登录页只显示 Keycloak 统一登录。点击下方「添加身份源」开始配置。
              </p>
            ) : (
              <div className="flex flex-col gap-2">
                {idpRows.map((row, index) => (
                  <div key={index} className="grid gap-2 sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)_auto]">
                    <Input
                      aria-label={`外部 IdP 别名 ${index + 1}`}
                      placeholder="别名（如 feishu）"
                      className="h-8 text-xs"
                      value={row.alias}
                      onChange={(event) => {
                        const value = event.target.value;
                        setIdpRows((rows) => rows.map((item, i) => (i === index ? { ...item, alias: value } : item)));
                      }}
                    />
                    <Input
                      aria-label={`外部 IdP 显示名 ${index + 1}`}
                      placeholder="显示名（如 飞书）"
                      className="h-8 text-xs"
                      value={row.label}
                      onChange={(event) => {
                        const value = event.target.value;
                        setIdpRows((rows) => rows.map((item, i) => (i === index ? { ...item, label: value } : item)));
                      }}
                    />
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm min-h-8"
                      aria-label={`移除外部身份源 ${index + 1}`}
                      title="移除该外部身份源"
                      disabled={idpBusy}
                      onClick={() => setIdpRows((rows) => rows.filter((_, i) => i !== index))}
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </div>
            )}
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="btn btn-ghost btn-sm min-h-8"
                disabled={idpBusy || idpRows.length >= 8}
                onClick={() => setIdpRows((rows) => [...rows, { alias: '', label: '' }])}
              >
                <Plus className="size-3.5" aria-hidden="true" />
                添加身份源
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm min-h-8"
                disabled={idpBusy}
                onClick={() => void saveExternalIdps()}
              >
                保存身份源
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm min-h-8"
                disabled={idpBusy || !idpSettings?.managed}
                onClick={() => void resetExternalIdps()}
              >
                恢复环境配置
              </button>
              <span className="text-muted-foreground text-xs">
                当前生效：
                {idpSettings && idpSettings.effective.length > 0
                  ? idpSettings.effective.map((item) => `${item.label}（${item.alias}）`).join('、')
                  : '无'}
              </span>
            </div>
          </Panel>
          </PageTabPanel>
        </>
      ) : null}

      {editor ? <UserEditor key={editor.user?.id ?? 'new'} initial={editor.user} currentUserId={identity.user_id} tenants={tenants} saving={busy === 'save'} onCancel={() => setEditor(null)} onSave={saveUser} /> : null}

      <Dialog open={confirming !== null} onOpenChange={(open) => { if (!open && busy === null) setConfirming(null); }}>
        <DialogContent showCloseButton={busy === null}>
          <DialogHeader>
            <DialogTitle>{confirming?.action === 'delete' ? '删除用户' : '重置用户密码'}</DialogTitle>
            <DialogDescription>
              {confirming?.action === 'delete'
                ? `确定删除 ${confirming.user.username} 吗？删除后无法恢复；历史会话与审计保留原 sub，重新创建同名用户也会成为新的身份主体。`
                : `确定重置 ${confirming?.user.username} 的密码吗？将生成一次性随机密码，并注销该用户的现有会话。`}
            </DialogDescription>
          </DialogHeader>
          {actionError ? <div className="inline-error mb-0" role="alert">{actionError}</div> : null}
          <DialogFooter>
            <button type="button" className="btn btn-ghost" disabled={busy !== null} onClick={() => setConfirming(null)}>取消</button>
            <button type="button" className={confirming?.action === 'delete' ? 'btn btn-danger' : 'btn btn-primary'} disabled={busy !== null} onClick={() => void runConfirmedAction()}>{busy ? '处理中…' : confirming?.action === 'delete' ? '确认删除' : '确认重置'}</button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={password !== null} onOpenChange={(open) => { if (!open) setPassword(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>请立即保存新密码</DialogTitle>
            <DialogDescription>用户 {password?.username} 的新密码只显示这一次，关闭后无法从平台再次查看。</DialogDescription>
          </DialogHeader>
          <input className="border-border bg-muted rounded-md border px-3 py-2 font-mono text-sm" value={password?.value ?? ''} readOnly aria-label="一次性新密码" onFocus={(event) => event.target.select()} />
          <DialogFooter>
            <button type="button" className="btn btn-ghost" onClick={() => setPassword(null)}>关闭</button>
            <button type="button" className="btn btn-primary" onClick={() => void copyPassword()}>复制密码</button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </PageShell>
  );
}
