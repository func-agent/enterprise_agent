/**
 * 工作台外壳 —— 负责身份态、鉴权模式探测、OIDC 回调处理与工作区导航。
 *
 * 登录流程：
 *   1. 挂载时向网关读取 `GET /v1/auth/config`，得到鉴权模式（oidc / dev）。
 *   2. 若 URL 带授权码（Keycloak 回调），走「换令牌 → 解析身份 → 建立会话」。
 *   3. 否则渲染登录页：OIDC 模式给统一登录入口，开发态模式给身份选择。
 */
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Plus } from 'lucide-react';
import {
  ApiError,
  clearAuth,
  deleteSession,
  errorMessage,
  getAuthConfig,
  getIdToken,
  getRefreshToken,
  getStoredIdentity,
  getToken,
  getTokenExpiresAt,
  isTokenExpired,
  listSessions,
  persistAuth,
  persistIdToken,
  persistRefreshToken,
} from './api';
import type { AuthConfig, Identity, SessionSummary, TaskContextRequest } from './types';
import { ToastProvider, useToast } from './components/Toast';
import { AppSidebar, canAccessTab, type TabKey } from './components/AppSidebar';
import { CommandPalette } from './components/CommandPalette';
import { SidebarInset, SidebarProvider, SidebarTrigger } from './components/ui/sidebar';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './components/ui/dialog';
import { Loading } from './components/ui';
import { LoginPage } from './pages/LoginPage';
import { newSessionId } from './lib/session';
import { endOidcSession, finishOidcLogin, isOidcCallback, refreshOidcToken, type OidcLoginResult } from './oidc';

const ChatPage = lazy(() => import('./pages/ChatPage').then((m) => ({ default: m.ChatPage })));
const ApprovalsPage = lazy(() => import('./pages/ApprovalsPage').then((m) => ({ default: m.ApprovalsPage })));
const WorkflowsPage = lazy(() => import('./pages/WorkflowsPage').then((m) => ({ default: m.WorkflowsPage })));
const SkillsPage = lazy(() => import('./pages/SkillsPage').then((m) => ({ default: m.SkillsPage })));
const KnowledgePage = lazy(() => import('./pages/KnowledgePage').then((m) => ({ default: m.KnowledgePage })));
const LibraryPage = lazy(() => import('./pages/LibraryPage').then((m) => ({ default: m.LibraryPage })));
const ToolsPage = lazy(() => import('./pages/ToolsPage').then((m) => ({ default: m.ToolsPage })));
const UsersPage = lazy(() => import('./pages/UsersPage').then((m) => ({ default: m.UsersPage })));
const ProvidersPage = lazy(() => import('./pages/ProvidersPage').then((m) => ({ default: m.ProvidersPage })));
const ModelsPage = lazy(() => import('./pages/ModelsPage').then((m) => ({ default: m.ModelsPage })));
const BudgetPage = lazy(() => import('./pages/BudgetPage').then((m) => ({ default: m.BudgetPage })));
const AuditPage = lazy(() => import('./pages/AuditPage').then((m) => ({ default: m.AuditPage })));

interface AuthState {
  token: string;
  identity: Identity;
}

/** 从 localStorage 恢复登录态；令牌过期或数据损坏时视为未登录 */
function restoreAuth(): AuthState | null {
  const token = getToken();
  if (!token) return null;
  if (isTokenExpired()) {
    // 过期就把残留的令牌/身份键一并清掉（以前只返回 null，旧令牌与身份一直留在 localStorage）
    clearAuth();
    return null;
  }
  const raw = getStoredIdentity();
  if (!raw) {
    clearAuth();
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') throw new Error('identity 格式错误');
    return { token, identity: parsed as Identity };
  } catch {
    clearAuth();
    return null;
  }
}

/** 去掉地址栏里的授权码，避免刷新时重复提交 */
function stripCallbackParams(): void {
  try {
    const url = new URL(window.location.href);
    ['code', 'state', 'session_state', 'iss', 'error', 'error_description'].forEach((k) =>
      url.searchParams.delete(k),
    );
    window.history.replaceState({}, '', url.pathname + url.search);
  } catch {
    /* ignore */
  }
}

/**
 * 从 hash 推断初始页签。
 *
 * 工作流用 hash 路由承载「列表 / 编辑器 / 运行详情」三个视图，
 * 因此深链（复制链接、刷新、后退）必须能把人带回**工作流页签**，
 * 否则刷新后地址还停在工作流上，界面却停在工作台 —— 链接等于失效。
 */
function tabFromHash(): TabKey {
  return window.location.hash.startsWith('#/workflows') ? 'workflows' : 'chat';
}

function Console() {
  const toast = useToast();
  const [auth, setAuth] = useState<AuthState | null>(restoreAuth);
  const [config, setConfig] = useState<AuthConfig | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [configNonce, setConfigNonce] = useState(0);
  const [tab, setTab] = useState<TabKey>(tabFromHash);
  const [activeSessionId, setActiveSessionId] = useState(newSessionId);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [sessionPendingDeletion, setSessionPendingDeletion] = useState<SessionSummary | null>(null);
  const [deletingSessionId, setDeletingSessionId] = useState<string | null>(null);
  const [taskContextRequest, setTaskContextRequest] = useState<TaskContextRequest | null>(null);
  const [citationRequest, setCitationRequest] = useState<{ title: string; pageNo: number; nonce: number } | null>(null);
  const [commandOpen, setCommandOpen] = useState(false);
  /** 已访问过的标签页（懒挂载，但保持挂载以保留页面状态） */
  const [visited, setVisited] = useState<Set<TabKey>>(() => new Set<TabKey>([tabFromHash()]));
  const draftSessionIdsRef = useRef(new Set<string>([activeSessionId]));
  /** OIDC 回调处理中 —— 避免重复提交授权码 */
  const handlingCallback = useRef(false);
  const refreshInFlight = useRef<Promise<boolean> | null>(null);

  const changeTab = useCallback((next: TabKey): void => {
    if (!auth || !canAccessTab(auth.identity, next)) return;
    setTab(next);
    setVisited((prev) => {
      if (prev.has(next)) return prev;
      const nextSet = new Set(prev);
      nextSet.add(next);
      return nextSet;
    });
  }, [auth]);

  useEffect(() => {
    const onCitation = (event: Event): void => {
      const detail = (event as CustomEvent<{ title?: string; pageNo?: number }>).detail;
      if (!detail?.title || !detail.pageNo) return;
      setCitationRequest({ title: detail.title, pageNo: detail.pageNo, nonce: Date.now() });
      changeTab('knowledge');
    };
    window.addEventListener('eap:open-knowledge-citation', onCitation);
    return () => window.removeEventListener('eap:open-knowledge-citation', onCitation);
  }, [changeTab]);

  const addTaskContext = useCallback((request: TaskContextRequest): void => {
    setTaskContextRequest(request);
    changeTab('chat');
  }, [changeTab]);

  /**
   * hash 变化时把页签带过去。
   *
   * 工作流的列表 / 编辑器 / 运行详情都在同一个页签内用 hash 区分，
   * 所以地址一变就必须确保该页签已挂载 —— 否则从别处点链接进来会看到空白。
   */
  useEffect(() => {
    const onHashChange = (): void => {
      // 未登录时不切页签 —— 否则登录后会落到一个没有身份的工作流页上。
      if (!auth) return;
      if (!window.location.hash.startsWith('#/workflows')) return;
      setTab('workflows');
      setVisited((prev) => (prev.has('workflows') ? prev : new Set([...prev, 'workflows'])));
    };
    onHashChange();
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, [auth]);

  const resetWorkspace = useCallback((): void => {
    const sessionId = newSessionId();
    draftSessionIdsRef.current = new Set([sessionId]);
    setActiveSessionId(sessionId);
    setSessions([]);
    setSessionPendingDeletion(null);
    setDeletingSessionId(null);
    setTaskContextRequest(null);
    setTab('chat');
    setVisited(new Set<TabKey>(['chat']));
  }, []);

  const createSession = useCallback((): void => {
    const sessionId = newSessionId();
    draftSessionIdsRef.current.add(sessionId);
    setActiveSessionId(sessionId);
    setTab('chat');
  }, []);

  const login = useCallback(
    (token: string, identity: Identity, expiresIn: number, preserveWorkspace = false): void => {
      persistAuth(token, JSON.stringify(identity), expiresIn);
      if (!preserveWorkspace) resetWorkspace();
      setAuth({ token, identity });
      toast.push(`已以 ${identity.username ?? identity.user_id} 身份登录`, 'success');
    },
    [resetWorkspace, toast],
  );

  const applyOidcResult = useCallback((result: OidcLoginResult, preserveWorkspace = false): void => {
    if (result.refreshToken) persistRefreshToken(result.refreshToken);
    if (result.idToken) persistIdToken(result.idToken);
    login(result.token, result.identity, result.expiresIn, preserveWorkspace);
  }, [login]);

  const logout = useCallback((): void => {
    // 先取 id_token —— RP-initiated 登出需要它作 id_token_hint
    const idToken = getIdToken();
    clearAuth();
    resetWorkspace();
    setAuth(null);
    toast.push('已退出登录', 'info');
    // 单点登出：清理 Keycloak 侧会话（失败不阻断本地登出）
    if (config) void endOidcSession(config, window.location.origin, idToken ?? undefined);
  }, [toast, config, resetWorkspace]);

  const refreshSession = useCallback((): Promise<boolean> => {
    if (refreshInFlight.current) return refreshInFlight.current;
    const promise = (async () => {
      if (!config) return false;
      const refreshToken = getRefreshToken();
      if (!refreshToken) return false;
      const result = await refreshOidcToken(config, refreshToken);
      if (!result) {
        clearAuth();
        setAuth(null);
        return false;
      }
      applyOidcResult(result, true);
      return true;
    })().finally(() => {
      refreshInFlight.current = null;
    });
    refreshInFlight.current = promise;
    return promise;
  }, [config, applyOidcResult]);

  const onUnauthorized = useCallback((): void => {
    void refreshSession().then((refreshed) => {
      if (refreshed) {
        toast.push('登录状态已续期，请重试刚才的操作', 'success');
        return;
      }
      clearAuth();
      setAuth(null);
      toast.push('登录状态已失效，请重新登录', 'warning');
    });
  }, [refreshSession, toast]);

  const loadSessions = useCallback(async (signal?: AbortSignal): Promise<void> => {
    setSessionsLoading(true);
    try {
      setSessions(await listSessions(signal));
    } catch (err) {
      if (signal?.aborted) return;
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      toast.push(errorMessage(err), 'error');
    } finally {
      if (!signal?.aborted) setSessionsLoading(false);
    }
  }, [toast, onUnauthorized]);

  const settleSession = useCallback((sessionId: string): void => {
    draftSessionIdsRef.current.delete(sessionId);
    void loadSessions();
  }, [loadSessions]);

  const isDraftSession = useCallback((sessionId: string): boolean => {
    return draftSessionIdsRef.current.has(sessionId);
  }, []);

  const requestSessionRemoval = useCallback((sessionId: string): void => {
    if (deletingSessionId) return;
    const session = sessions.find((item) => item.id === sessionId);
    if (session) setSessionPendingDeletion(session);
  }, [deletingSessionId, sessions]);

  const removeSession = useCallback(async (): Promise<void> => {
    const target = sessionPendingDeletion;
    if (!target || deletingSessionId) return;
    setDeletingSessionId(target.id);
    try {
      await deleteSession(target.id);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 404)) {
        if (err instanceof ApiError && err.status === 401) onUnauthorized();
        toast.push(`删除失败：${errorMessage(err)}`, 'error');
        setDeletingSessionId(null);
        return;
      }
    }
    draftSessionIdsRef.current.delete(target.id);
    setSessions((previous) => previous.filter((session) => session.id !== target.id));
    if (activeSessionId === target.id) createSession();
    setSessionPendingDeletion(null);
    setDeletingSessionId(null);
    toast.push('会话及其消息已删除', 'success');
  }, [activeSessionId, createSession, deletingSessionId, onUnauthorized, sessionPendingDeletion, toast]);

  useEffect(() => {
    if (!auth) return;
    const controller = new AbortController();
    void loadSessions(controller.signal);
    return () => controller.abort();
  }, [auth?.identity.tenant_id, auth?.identity.user_id, loadSessions]);

  /* ---------------- 读取鉴权配置 ---------------- */
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    getAuthConfig(controller.signal)
      .then((cfg) => {
        if (cancelled) return;
        setConfig(cfg);
        setConfigError(null);
      })
      .catch((err) => {
        if (cancelled) return;
        setConfigError(err instanceof Error ? err.message : '无法获取鉴权配置');
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [configNonce]);

  /* ---------------- 处理 OIDC 回调 ---------------- */
  useEffect(() => {
    if (!config || handlingCallback.current) return;
    if (!isOidcCallback()) return;
    handlingCallback.current = true;
    let cancelled = false;
    finishOidcLogin(config)
      .then((result) => {
        if (cancelled) return;
        stripCallbackParams();
        applyOidcResult(result);
      })
      .catch((err) => {
        if (cancelled) return;
        stripCallbackParams();
        const message = err instanceof Error ? err.message : '统一登录失败';
        setConfigError(message);
        toast.push(message, 'warning');
      });
    return () => {
      cancelled = true;
    };
  }, [config, applyOidcResult, toast]);

  useEffect(() => {
    if (config && !auth && getRefreshToken()) void refreshSession();
  }, [config, auth, refreshSession]);

  useEffect(() => {
    if (!auth || !config || !getRefreshToken()) return;
    const expiresAt = getTokenExpiresAt();
    if (!expiresAt) return;
    const delay = Math.max(0, expiresAt - Date.now() - 60_000);
    const timer = window.setTimeout(() => void refreshSession(), delay);
    return () => window.clearTimeout(timer);
  }, [auth, config, refreshSession]);

  // 全局命令面板快捷键：Ctrl/⌘ K 快速跳页或新建工作任务
  useEffect(() => {
    if (!auth) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setCommandOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [auth]);

  if (!auth) {
    return (
      <LoginPage
        onLogin={login}
        config={config}
        configError={configError}
        onRetryConfig={() => setConfigNonce((n) => n + 1)}
      />
    );
  }

  const activeTab = canAccessTab(auth.identity, tab) ? tab : 'chat';

  // 对话页自带滚动视口（assistant-ui Thread），外层不滚动；其余页签由外层滚动
  const pane = (key: TabKey, node: ReactNode, scroll = true): ReactNode => (
    <div
      className={
        activeTab === key
          ? `h-full min-h-0 flex-1 scroll-pane ${scroll ? 'overflow-y-auto' : 'overflow-hidden'}`
          : 'hidden'
      }
    >
      {node}
    </div>
  );

  // 顶栏隐藏后，会话标题在对话页标题行展示，窄屏则展示在内容区顶条。
  const activeTitle = sessions.find((session) => session.id === activeSessionId)?.title || '新工作任务';

  return (
    <SidebarProvider
      className="app-shell text-foreground h-svh min-h-0 overflow-hidden"
      style={{ '--sidebar-width': '15rem', '--sidebar-width-icon': '3.5rem' } as CSSProperties}
    >
      <AppSidebar
        active={activeTab}
        onChange={changeTab}
        identity={auth.identity}
        onLogout={logout}
        sessions={sessions}
        sessionsLoading={sessionsLoading}
        activeSessionId={activeSessionId}
        onSelectSession={setActiveSessionId}
        onRemoveSession={requestSessionRemoval}
        onRefreshSessions={() => void loadSessions()}
        deletingSessionId={deletingSessionId}
        onOpenCommand={() => setCommandOpen(true)}
      />
      <SidebarInset className="min-h-0 overflow-hidden bg-transparent">
        {/* 顶栏整条隐藏：管理页的页签名在页内 H1 已有一份，聊天页不再设页头。
            侧边栏折叠开关移到各页面标题左侧。
            移动端侧边栏是抽屉，桌面端的开关在抽屉内部点不到，
            所以内容区顶部保留一条窄条：抽屉开关 + 会话标题（仅窄屏可见）。
            管理页页内已有 H1，窄条不再重复页名。 */}
        {/* 全站统一的极光 + 网格环境层：所有登录后页面与登录页/聊天页共享同一套视觉氛围 */}
        <div className="app-ambient" aria-hidden="true">
          <div className="login-grid pointer-events-none absolute inset-0" />
          <div className="login-orb login-orb-a -start-40 -top-40 size-[31rem]" />
          <div className="login-orb login-orb-b -bottom-48 -end-32 size-[30rem]" />
          <div className="login-orb login-orb-c start-[42%] top-[48%] size-[20rem]" />
        </div>
        <div className="border-border/70 relative z-10 flex h-11 shrink-0 items-center gap-2 border-b px-3 md:hidden">
          <SidebarTrigger aria-label="打开导航" title="打开导航" className="size-7" />
          {activeTab === 'chat' ? <span className="truncate text-sm font-medium">{activeTitle}</span> : null}
          {activeTab === 'chat' ? (
            <button type="button" className="btn btn-ghost btn-sm ml-auto shrink-0" onClick={createSession}>
              <Plus className="size-4" aria-hidden="true" />
              新建工作任务
            </button>
          ) : null}
        </div>
        <Suspense
          fallback={(
            <div className="relative z-10 flex flex-1 items-center justify-center">
              <Loading text="页面加载中…" />
            </div>
          )}
        >
          <div className="relative z-10 flex min-h-0 flex-1 flex-col">
            {pane(
              'chat',
              <ChatPage
                identity={auth.identity}
                activeId={activeSessionId}
                isActive={activeTab === 'chat'}
                onSessionChange={setActiveSessionId}
                onSessionSettled={settleSession}
                isDraftSession={isDraftSession}
                onUnauthorized={onUnauthorized}
                onNewSession={createSession}
                taskContextRequest={taskContextRequest}
                onConsumeTaskContext={() => setTaskContextRequest(null)}
              />,
              false,
            )}
            {visited.has('approvals') ? (
              pane('approvals', <ApprovalsPage identity={auth.identity} onUnauthorized={onUnauthorized} />)
            ) : null}
            {visited.has('workflows') ? (
              /* 工作流页内部自行管理滚动（编辑器画布需要占满高度），外层不滚动。 */
              pane('workflows', <WorkflowsPage identity={auth.identity} onUnauthorized={onUnauthorized} />, false)
            ) : null}
            {visited.has('skills') ? (
              pane('skills', <SkillsPage identity={auth.identity} onUnauthorized={onUnauthorized} />)
            ) : null}
            {visited.has('knowledge') ? (
              pane('knowledge', <KnowledgePage identity={auth.identity} onUnauthorized={onUnauthorized} citationRequest={citationRequest} onCitationConsumed={() => setCitationRequest(null)} />)
            ) : null}
            {visited.has('library') ? (
              pane('library', <LibraryPage identity={auth.identity} onUnauthorized={onUnauthorized} onAddToTask={addTaskContext} />)
            ) : null}
            {visited.has('tools') ? pane('tools', <ToolsPage onUnauthorized={onUnauthorized} />) : null}
            {visited.has('users') ? pane('users', <UsersPage identity={auth.identity} onUnauthorized={onUnauthorized} />) : null}
            {visited.has('providers') ? pane('providers', <ProvidersPage identity={auth.identity} onUnauthorized={onUnauthorized} onOpenModels={() => changeTab('models')} />) : null}
            {visited.has('models') ? pane('models', <ModelsPage identity={auth.identity} onUnauthorized={onUnauthorized} onOpenProviders={() => changeTab('providers')} />) : null}
            {visited.has('budget') ? pane('budget', <BudgetPage identity={auth.identity} onUnauthorized={onUnauthorized} />) : null}
            {visited.has('audit') ? pane('audit', <AuditPage identity={auth.identity} onUnauthorized={onUnauthorized} />) : null}
          </div>
        </Suspense>
      </SidebarInset>
      <Dialog open={sessionPendingDeletion !== null} onOpenChange={(open) => { if (!open && !deletingSessionId) setSessionPendingDeletion(null); }}>
        <DialogContent showCloseButton={!deletingSessionId}>
          <DialogHeader>
            <DialogTitle>删除最近工作任务</DialogTitle>
            <DialogDescription>
              确定删除“{sessionPendingDeletion?.title || '新工作任务'}”吗？会话及其消息将永久删除，无法恢复；关联审批、审计和 Trace 保留。正在生成中的回复需先停止生成。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <button type="button" className="btn btn-ghost" disabled={deletingSessionId !== null} onClick={() => setSessionPendingDeletion(null)}>取消</button>
            <button type="button" className="btn btn-danger" disabled={deletingSessionId !== null} onClick={() => void removeSession()}>{deletingSessionId ? '删除中…' : '确认删除'}</button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <CommandPalette
        open={commandOpen}
        onOpenChange={setCommandOpen}
        identity={auth.identity}
        activeTab={activeTab}
        onSelectTab={changeTab}
        onNewTask={createSession}
      />
    </SidebarProvider>
  );
}

export default function App() {
  // 多标签页：另一标签页登录/登出会写同一份 localStorage ——
  // 令牌或身份被换掉后，本页若继续用旧身份操作就会串号；直接重载按新身份重渲染。
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === 'eap.token' || e.key === 'eap.identity') window.location.reload();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);
  return (
    <ToastProvider>
      <Console />
    </ToastProvider>
  );
}
