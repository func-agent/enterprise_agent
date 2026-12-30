/**
 * 对话工作台 —— assistant-ui 消息界面 + AG-UI 标准事件流。
 * 会话导航由工作台外壳统一管理，这里只维护当前线程和待审批操作。
 */
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ShieldCheck, Plus, PanelRightClose, PanelRightOpen, Download } from 'lucide-react';
import { useAuiState, useComposerRuntime } from '@assistant-ui/react';

import {
  ApiError,
  decideApproval,
  errorMessage,
  listApprovals,
  listApps,
  listMessages,
  listModelConfigs,
  listModels,
  listSessions,
  listSkillCatalog,
  getSessionSkillIds,
  setSessionSkillIds,
} from '../api';
import type { AppOption } from '../api';
import type { Approval, Identity, SkillSummary, TaskContextRequest, VirtualModel } from '../types';
import { canViewAdminPages } from '../permissions';
import { useToast } from '../components/Toast';
import { AppSelector } from '../components/AppSelector';
import { ChatModelSelector } from '../components/ChatModelSelector';
import { SkillPicker } from '../components/SkillPicker';
import { PendingApprovals } from '../components/chat/PendingApprovals';
import { ArtifactDrawer } from '../components/chat/ArtifactDrawer';
// 右侧任务动态面板按需加载：默认折叠时不把审批/活动明细组件打进聊天首屏。
const RunActivityPanel = lazy(() => import('../components/chat/RunActivityPanel').then((m) => ({ default: m.RunActivityPanel })));
import { PageHead } from '../components/ui';
import { buildSessionJson, buildSessionMarkdown, sessionExportFilename } from '../chat-export';
const Thread = lazy(() => import('../components/assistant-ui/thread').then((m) => ({ default: m.Thread })));
import {
  AgentRuntimeProvider,
  useAgentThreadRegistry,
  type ThreadMessageLike,
} from '../runtime/AgentRuntimeProvider';

function SessionActivity({ onSettled }: { onSettled: (sessionId: string) => void }) {
  const running = useAuiState((state) => state.thread.isRunning);
  const { sessionId } = useAgentThreadRegistry();
  const wasRunning = useRef(running);
  const onSettledRef = useRef(onSettled);
  useEffect(() => {
    onSettledRef.current = onSettled;
  }, [onSettled]);
  useEffect(() => {
    if (wasRunning.current && !running) onSettledRef.current(sessionId);
    wasRunning.current = running;
  }, [running, sessionId]);
  return null;
}

function TaskContextBridge({
  request,
  onConsumed,
}: {
  request: TaskContextRequest;
  onConsumed: () => void;
}) {
  const composer = useComposerRuntime();
  const consumedId = useRef<number | null>(null);
  useEffect(() => {
    if (consumedId.current === request.id) return;
    consumedId.current = request.id;
    const existing = composer.getState().text.trimEnd();
    composer.setText(`${request.text}${existing ? `\n我的具体需求：\n${existing}\n` : ''}`);
    onConsumed();
  }, [request, composer, onConsumed]);
  return null;
}

export function ChatPage({
  identity,
  activeId,
  isActive,
  onSessionChange,
  onSessionSettled,
  isDraftSession,
  onUnauthorized,
  onNewSession,
  taskContextRequest,
  onConsumeTaskContext,
}: {
  identity: Identity;
  activeId: string;
  isActive: boolean;
  onSessionChange: (sessionId: string) => void;
  onSessionSettled: (sessionId: string) => void;
  isDraftSession: (sessionId: string) => boolean;
  onUnauthorized: () => void;
  onNewSession: () => void;
  taskContextRequest?: TaskContextRequest | null;
  onConsumeTaskContext?: () => void;
}) {
  const toast = useToast();
  const [exporting, setExporting] = useState<'markdown' | 'json' | null>(null);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [deciding, setDeciding] = useState<string | null>(null);
  const canSelectModel = canViewAdminPages(identity);
  const [modelOptions, setModelOptions] = useState<VirtualModel[]>([]);
  const [defaultModel, setDefaultModel] = useState('');
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelSelections, setModelSelections] = useState<Map<string, string>>(() => new Map());
  // 技能：目录（登录即可读）+ 用户本轮显式选中的技能 id。
  const [skillCatalog, setSkillCatalog] = useState<SkillSummary[]>([]);
  const [selectedSkillIds, setSelectedSkillIds] = useState<string[]>([]);
  // 当前应用上下文（空 = 不指定）：决定技能目录/触发规则里哪些应用级绑定技能可见。
  const [appId, setAppId] = useState<string>(() => {
    try {
      return window.localStorage.getItem('eap-chat-app-id') ?? '';
    } catch {
      return '';
    }
  });
  const [appOptions, setAppOptions] = useState<AppOption[]>([]);
  const [appsLoading, setAppsLoading] = useState(false);
  // 本会话**常驻**的技能 —— 服务端记在会话上，每轮自动带正文。
  const [pinnedSkillIds, setPinnedSkillIds] = useState<string[]>([]);
  const [artifactOpen, setArtifactOpen] = useState(false);
  const [runPanelOpen, setRunPanelOpen] = useState(true);
  const selectedModel = modelSelections.get(activeId) ?? '';

  const loadApprovals = useCallback(async (): Promise<void> => {
    if (!isActive) return; // 后台标签页不轮询
    try {
      setApprovals(await listApprovals('pending'));
    } catch (err) {
      // 401 要及时回到登录；其余错误静默（轮询失败不打扰）
      if (err instanceof ApiError && err.status === 401) onUnauthorized();
    }
  }, [isActive, onUnauthorized]);

  useEffect(() => {
    void loadApprovals();
    const timer = window.setInterval(() => void loadApprovals(), 4000);
    return () => window.clearInterval(timer);
  }, [loadApprovals]);

  // 应用列表（只读）—— 拉不到就只剩「不指定应用」，不影响对话。
  useEffect(() => {
    let cancelled = false;
    setAppsLoading(true);
    void listApps()
      .then((apps) => {
        if (!cancelled) setAppOptions(apps);
      })
      .catch(() => {
        /* 应用列表拉不到不阻塞 —— 只是没有应用上下文可选。 */
      })
      .finally(() => {
        if (!cancelled) setAppsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const selectApp = useCallback((nextAppId: string): void => {
    setAppId(nextAppId);
    // 换应用后，之前显式 @ 的技能可能对新应用不可见：清空选择，避免发出必然 404 的请求。
    setSelectedSkillIds([]);
    try {
      if (nextAppId) window.localStorage.setItem('eap-chat-app-id', nextAppId);
      else window.localStorage.removeItem('eap-chat-app-id');
    } catch {
      /* 存不了就只在内存里生效。 */
    }
  }, []);

  // 技能目录（登录即可读）—— 跟着应用上下文刷新；拉不到就不显示选择器，不影响对话。
  useEffect(() => {
    let cancelled = false;
    void listSkillCatalog(appId || undefined)
      .then((catalog) => {
        if (!cancelled) setSkillCatalog(catalog.data);
      })
      .catch(() => {
        /* 目录拉不到就当没有技能 —— 技能是增强，不是前提。 */
      });
    return () => {
      cancelled = true;
    };
  }, [appId]);

  // 会话常驻技能：跟着会话走（会话切换即重载）。
  useEffect(() => {
    let cancelled = false;
    if (!activeId) {
      setPinnedSkillIds([]);
      return;
    }
    void getSessionSkillIds(activeId)
      .then((ids) => {
        if (!cancelled) setPinnedSkillIds(ids);
      })
      .catch(() => {
        /* 读不到就当没有常驻 —— 不影响对话。 */
      });
    return () => {
      cancelled = true;
    };
  }, [activeId]);

  const togglePinnedSkill = useCallback(
    (id: string) => {
      if (!activeId) return;
      const next = pinnedSkillIds.includes(id)
        ? pinnedSkillIds.filter((item) => item !== id)
        : [...pinnedSkillIds, id];
      setPinnedSkillIds(next);
      void setSessionSkillIds(activeId, next).catch(() => {
        setPinnedSkillIds(pinnedSkillIds);
      });
    },
    [activeId, pinnedSkillIds],
  );

  useEffect(() => {
    if (!canSelectModel) {
      setModelOptions([]);
      setDefaultModel('');
      setModelSelections(new Map());
      return;
    }
    if (!isActive) return;

    const controller = new AbortController();
    setModelsLoading(true);
    void Promise.all([listModels(controller.signal), listModelConfigs(controller.signal)])
      .then(([visible, configuration]) => {
        const available = visible.filter((model) => model.targets.some((target) => target.provider !== 'tei'));
        setModelOptions(available);
        setDefaultModel(configuration.defaultModel);
        const allowed = new Set(available.map((model) => model.id));
        setModelSelections((previous) => {
          const next = new Map([...previous].filter(([, model]) => allowed.has(model)));
          return next.size === previous.size ? previous : next;
        });
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        if (err instanceof ApiError && err.status === 401) onUnauthorized();
        else toast.push(`模型列表加载失败：${errorMessage(err)}`, 'error');
      })
      .finally(() => {
        if (!controller.signal.aborted) setModelsLoading(false);
      });
    return () => controller.abort();
  }, [canSelectModel, isActive, onUnauthorized, toast]);

  const exportSession = useCallback(async (format: 'markdown' | 'json'): Promise<void> => {
    if (!activeId || isDraftSession(activeId) || exporting) return;
    setExporting(format);
    try {
      const [messages, sessions] = await Promise.all([
        listMessages(activeId),
        listSessions().catch(() => []),
      ]);
      const summary = sessions.find((item) => item.id === activeId);
      const meta = {
        id: activeId,
        title: summary?.title,
        createdAt: summary?.createdAt,
        updatedAt: summary?.updatedAt,
        exportedAt: new Date().toISOString(),
      };
      const text = format === 'markdown'
        ? buildSessionMarkdown(meta, messages)
        : buildSessionJson(meta, messages);
      const blob = new Blob([text], {
        type: format === 'markdown' ? 'text/markdown;charset=utf-8' : 'application/json;charset=utf-8',
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = sessionExportFilename(meta, format === 'markdown' ? 'md' : 'json');
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onUnauthorized();
      else toast.push(`导出失败：${errorMessage(err)}`, 'error');
    } finally {
      setExporting(null);
    }
  }, [activeId, exporting, isDraftSession, onUnauthorized, toast]);

  const loadHistory = useCallback(async (sessionId: string): Promise<readonly ThreadMessageLike[]> => {
    if (isDraftSession(sessionId)) return [];
    const raw = await listMessages(sessionId);
    return raw
      .filter((message) => message.role === 'user' || message.role === 'assistant')
      .map((message) => ({
        id: message.id,
        role: message.role as 'user' | 'assistant',
        content: message.content,
        createdAt: new Date(message.createdAt),
      }));
  }, [isDraftSession]);

  const decide = useCallback(async (id: string, decision: 'approved' | 'rejected'): Promise<void> => {
    setDeciding(id);
    try {
      await decideApproval(id, decision);
      toast.push(decision === 'approved' ? '已批准，工具将继续执行' : '已驳回该工具调用', 'success');
      await loadApprovals();
    } catch (err) {
      toast.push(errorMessage(err), 'error');
    } finally {
      setDeciding(null);
    }
  }, [loadApprovals, toast]);

  const selectModel = useCallback((model: string): void => {
    setModelSelections((previous) => {
      const next = new Map(previous);
      if (model) next.set(activeId, model);
      else next.delete(activeId);
      return next;
    });
  }, [activeId]);

  // 只显示**当前会话**的待审批 —— 此前没有本会话待审批时会回退显示其它会话的单子，
  // 用户在 A 会话里点「批准」实际批的是 B 会话里的一次工具调用。
  const visibleApprovals = useMemo(
    () => approvals.filter((approval) => approval.sessionId === activeId),
    [approvals, activeId],
  );

  return (
    <AgentRuntimeProvider
      sessionId={activeId}
      appId={appId || undefined}
      agents={appOptions}
      model={selectedModel || undefined}
      skills={selectedSkillIds}
      onSessionChange={onSessionChange}
      loadHistory={loadHistory}
    >
      {taskContextRequest && onConsumeTaskContext ? <TaskContextBridge request={taskContextRequest} onConsumed={onConsumeTaskContext} /> : null}
      <SessionActivity onSettled={onSessionSettled} />
      <ArtifactDrawer open={artifactOpen} onOpenChange={setArtifactOpen} />
      <div className="chat-shell flex h-full min-h-0 w-full">
        <section className="chat-main flex min-w-0 flex-1 flex-col">
          {/* 页头直接复用 PageHead —— 与各管理页同一个组件，标题、说明文字、
              操作区样式完全一致。这里只把 PageShell 的内边距搬过来：
              对话页主体是全高铺满的（输入区要贴底），不能整个包进 PageShell。 */}
          <div className="mx-auto hidden w-full max-w-[90rem] shrink-0 px-4 pt-5 sm:px-6 md:block lg:px-8">
            <PageHead
              title="工作任务"
              subtitle="与智能助手协作，结合企业知识与业务工具推进工作。"
              description="工作任务记录保存在侧边栏「最近工作任务」，可随时回看。"
              actions={
                <>
                  <button type="button" className="btn btn-ghost" onClick={onNewSession}>
                    <Plus className="size-4" aria-hidden="true" />
                    新建工作任务
                  </button>
                  <button type="button" className="btn btn-ghost" onClick={() => setArtifactOpen(true)}>
                    产物与引用
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={exporting !== null || isDraftSession(activeId)}
                    onClick={() => void exportSession('markdown')}
                    title="导出当前会话为 Markdown"
                  >
                    <Download className="size-4" aria-hidden="true" />
                    {exporting === 'markdown' ? '导出中…' : '导出 Markdown'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={exporting !== null || isDraftSession(activeId)}
                    onClick={() => void exportSession('json')}
                    title="导出当前会话为 JSON"
                  >
                    <Download className="size-4" aria-hidden="true" />
                    {exporting === 'json' ? '导出中…' : '导出 JSON'}
                  </button>
                  {runPanelOpen ? (
                    <button
                      type="button"
                      className="btn btn-ghost hidden min-[1120px]:inline-flex"
                      aria-label="收起任务动态"
                      title="收起任务动态"
                      onClick={() => setRunPanelOpen(false)}
                    >
                      <PanelRightClose className="size-4" aria-hidden="true" />
                      任务动态
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-ghost hidden min-[1120px]:inline-flex"
                      aria-label="展开任务动态"
                      title="展开任务动态"
                      onClick={() => setRunPanelOpen(true)}
                    >
                      <PanelRightOpen className="size-4" aria-hidden="true" />
                      任务动态
                    </button>
                  )}
                </>
              }
            />
          </div>
          {visibleApprovals.length > 0 ? (
            <div className="border-border bg-muted/30 max-h-60 overflow-y-auto border-b p-3 min-[1120px]:hidden">
              <div className="mb-2 flex items-center gap-2 text-sm font-medium">
                <ShieldCheck className="text-primary size-4" aria-hidden="true" />
                {visibleApprovals.length} 项操作等待确认
              </div>
              <PendingApprovals
                approvals={visibleApprovals}
                identity={identity}
                deciding={deciding}
                onDecide={(id, decision) => void decide(id, decision)}
              />
            </div>
          ) : null}
          <div className="min-h-0 flex-1">
            <Suspense fallback={<div className="text-muted-foreground flex h-full items-center justify-center p-6 text-sm">对话界面加载中…</div>}>
            <Thread
              appSelector={(
                <AppSelector
                  apps={appOptions}
                  value={appId}
                  loading={appsLoading}
                  onChange={selectApp}
                  ariaLabel="选择应用"
                />
              )}
              modelSelector={canSelectModel ? (
                <ChatModelSelector
                  models={modelOptions}
                  value={selectedModel}
                  defaultModel={defaultModel}
                  loading={modelsLoading}
                  onChange={selectModel}
                />
              ) : undefined}
              skillSelector={(
                <SkillPicker
                  skills={skillCatalog}
                  selectedIds={selectedSkillIds}
                  onChange={setSelectedSkillIds}
                  pinnedIds={pinnedSkillIds}
                  onTogglePin={activeId ? togglePinnedSkill : undefined}
                />
              )}
            />
            </Suspense>
          </div>
        </section>

        {runPanelOpen ? (
          <Suspense fallback={<div className="text-muted-foreground p-3 text-xs">任务动态加载中…</div>}>
            <RunActivityPanel
              approvals={visibleApprovals}
              identity={identity}
              deciding={deciding}
              onDecide={(id, decision) => void decide(id, decision)}
              modelLabel={selectedModel || defaultModel || undefined}
            />
          </Suspense>
        ) : null}
      </div>
    </AgentRuntimeProvider>
  );
}
