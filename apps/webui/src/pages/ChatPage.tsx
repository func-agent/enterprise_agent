/**
 * 对话工作台 —— assistant-ui 消息界面 + AG-UI 标准事件流。
 * 会话导航由工作台外壳统一管理，这里只维护当前线程和待审批操作。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ShieldCheck, Plus } from 'lucide-react';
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
  listSkillCatalog,
  getSessionSkillIds,
  setSessionSkillIds,
} from '../api';
import type { AppOption } from '../api';
import type { Approval, Identity, SkillSummary, TaskContextRequest, VirtualModel } from '../types';
import { canDecideApproval, canViewAdminPages } from '../permissions';
import { useToast } from '../components/Toast';
import { AppSelector } from '../components/AppSelector';
import { ChatModelSelector } from '../components/ChatModelSelector';
import { SkillPicker } from '../components/SkillPicker';
import { PageHead } from '../components/ui';
import { Thread } from '../components/assistant-ui/thread';
import {
  AgentRuntimeProvider,
  useAgentThreadRegistry,
  type ThreadMessageLike,
} from '../runtime/AgentRuntimeProvider';

interface PendingApprovalsProps {
  approvals: Approval[];
  identity: Identity;
  deciding: string | null;
  onDecide: (id: string, decision: 'approved' | 'rejected') => void;
}

function PendingApprovals({ approvals, identity, deciding, onDecide }: PendingApprovalsProps) {
  return (
    <ul className="flex flex-col gap-2">
      {approvals.map((approval) => (
        <li key={approval.id} className="bg-background border-border rounded-lg border p-3 shadow-sm">
          <p className="break-words text-sm font-medium">{approval.tool}</p>
          <p className="text-muted-foreground mt-1 text-xs leading-5">
            {approval.reason || '该操作需要人工确认后继续。'}
          </p>
          <div className="mt-3">
            {canDecideApproval(identity, approval) ? (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={deciding === approval.id}
                  onClick={() => onDecide(approval.id, 'approved')}
                  className="bg-primary text-primary-foreground hover:bg-primary/90 rounded-md px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50"
                >
                  批准
                </button>
                <button
                  type="button"
                  disabled={deciding === approval.id}
                  onClick={() => onDecide(approval.id, 'rejected')}
                  className="border-border hover:bg-accent rounded-md border px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50"
                >
                  驳回
                </button>
              </div>
            ) : (
              <span className="text-muted-foreground text-xs">等待其他审批人处理</span>
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}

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
      <div className="flex h-full min-h-0 w-full">
        <section className="flex min-w-0 flex-1 flex-col">
          {/* 页头直接复用 PageHead —— 与各管理页同一个组件，标题、说明文字、
              操作区样式完全一致。这里只把 PageShell 的内边距搬过来：
              对话页主体是全高铺满的（输入区要贴底），不能整个包进 PageShell。 */}
          <div className="mx-auto hidden w-full max-w-[90rem] shrink-0 px-4 pt-5 sm:px-6 md:block lg:px-8">
            <PageHead
              title="工作任务"
              subtitle="与智能助手协作，结合企业知识与业务工具推进工作。"
              description="工作任务记录保存在侧边栏「最近工作任务」，可随时回看。"
              actions={
                <button type="button" className="btn btn-ghost" onClick={onNewSession}>
                  <Plus className="size-4" aria-hidden="true" />
                  新建工作任务
                </button>
              }
            />
          </div>
          {visibleApprovals.length > 0 ? (
            <div className="border-border bg-muted/30 max-h-60 overflow-y-auto border-b p-3 xl:hidden">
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
          </div>
        </section>

        {visibleApprovals.length > 0 ? (
          <aside className="border-border bg-muted/20 hidden w-80 shrink-0 flex-col border-l xl:flex" aria-label="待审批操作">
            <div className="border-border flex h-12 shrink-0 items-center gap-2 border-b px-4">
              <ShieldCheck className="text-primary size-4" aria-hidden="true" />
              <h2 className="text-sm font-medium">待审批</h2>
              <span className="bg-primary/10 text-primary rounded-full px-2 py-0.5 text-xs">
                {visibleApprovals.length}
              </span>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-3">
              <PendingApprovals
                approvals={visibleApprovals}
                identity={identity}
                deciding={deciding}
                onDecide={(id, decision) => void decide(id, decision)}
              />
            </div>
          </aside>
        ) : null}
      </div>
    </AgentRuntimeProvider>
  );
}
