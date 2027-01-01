/**
 * 工作流列表页 —— 工作流与运行记录的总入口。
 *
 * 子视图（列表 / 编辑器 / 运行详情）由 hash 路由决定，见 workflow/router.ts。
 * 本组件同时是三个视图的容器，因此放在 pages/ 下由 App.tsx 懒加载一次。
 */
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Inbox, LayoutTemplate, Plus, RefreshCw, Trash2, Upload, Workflow as WorkflowIcon } from 'lucide-react';
import { ApiError, errorMessage, listApps, type AppOption } from '../api';
import type { Identity } from '../types';
import { canViewAdminPages, isIdentityRestricted } from '../permissions';
import { useUserNames } from '../useUserNames';
import { formatDateTime } from '../format';
import { identityDepartmentIds } from '../workflow/departments';
import { Badge, CursorPagination, EmptyState, ErrorNotice, Loading, PageHead, PageShell, Panel, Segmented } from '../components/ui';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../components/ui/dialog';
import { Input, Textarea } from '../components/ui/input';
import { AppSelector } from '../components/AppSelector';
import { Select } from '../components/ui/select';
import {
  createWorkflow,
  deleteWorkflow,
  getWorkflow,
  getRunMetrics,
  importWorkflowDefinition,
  listReviewQueue,
  listRuns,
  listWorkflows,
  startPublishedRun,
} from '../workflow/api';
import { navigateWorkflow, useWorkflowRoute } from '../workflow/router';
import type {
  WorkflowReviewQueueItem,
  WorkflowRun,
  WorkflowRunMetrics,
  WorkflowSummary,
  WorkflowVisibility,
} from '../workflow/types';
// 子视图按需加载：列表页首屏不需要把 ReactFlow 画布与运行详情一起打进来。
const WorkflowEditorPage = lazy(() => import('./WorkflowEditorPage').then((m) => ({ default: m.WorkflowEditorPage })));
const WorkflowRunPage = lazy(() => import('./WorkflowRunPage').then((m) => ({ default: m.WorkflowRunPage })));
const WorkflowTemplatesPage = lazy(() => import('./WorkflowTemplatesPage').then((m) => ({ default: m.WorkflowTemplatesPage })));

/**
 * 待审收件箱的页大小。
 *
 * 服务端按（送审时间, 工作流 id）倒序给游标，没有页码，所以界面用「加载更多」
 * 追加而不是翻页。10 条一屏够管理员扫一遍，又不至于让首屏塞满。
 */
const QUEUE_PAGE_SIZE = 10;

/** 可见范围 → 中文标签。 */
const VISIBILITY_LABEL: Record<WorkflowVisibility, string> = {
  private: '仅自己',
  department: '本部门',
  tenant: '全租户',
};
const VISIBILITY_OPTIONS = Object.entries(VISIBILITY_LABEL) as [WorkflowVisibility, string][];

/** 运行状态 → 徽标色调。 */
const RUN_TONE: Record<string, 'neutral' | 'primary' | 'success' | 'warning' | 'error'> = {
  queued: 'neutral',
  running: 'primary',
  waiting_approval: 'warning',
  succeeded: 'success',
  failed: 'error',
  cancelled: 'neutral',
  interrupted: 'warning',
};

const RUN_LABEL: Record<string, string> = {
  queued: '排队中',
  running: '执行中',
  waiting_approval: '待审批',
  succeeded: '成功',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '已中断',
};

export interface WorkflowsPageProps {
  identity: Identity;
  onUnauthorized: () => void;
}

export function WorkflowsPage({ identity, onUnauthorized }: WorkflowsPageProps) {
  const route = useWorkflowRoute();

  if (route.kind === 'templates') {
    return (
      <Suspense fallback={<Loading text="模板库加载中…" />}>
        <WorkflowTemplatesPage identity={identity} onUnauthorized={onUnauthorized} />
      </Suspense>
    );
  }
  if (route.kind === 'editor') {
    return (
      <Suspense fallback={<Loading text="工作流编辑器加载中…" />}>
        <WorkflowEditorPage workflowId={route.workflowId} identity={identity} onUnauthorized={onUnauthorized} />
      </Suspense>
    );
  }
  if (route.kind === 'run') {
    return (
      <Suspense fallback={<Loading text="运行详情加载中…" />}>
        <WorkflowRunPage
          key={route.runId}
          workflowId={route.workflowId}
          runId={route.runId}
          identity={identity}
          onUnauthorized={onUnauthorized}
        />
      </Suspense>
    );
  }
  return <WorkflowList onUnauthorized={onUnauthorized} identity={identity} />;
}

/* ------------------------------------------------------------------ *
 * 列表视图
 * ------------------------------------------------------------------ */

function WorkflowList({ onUnauthorized, identity }: { onUnauthorized: () => void; identity: Identity }) {
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
  const [workflowNames, setWorkflowNames] = useState<Map<string, string>>(new Map());
  const workflowNamesRef = useRef<Map<string, string>>(new Map());
  const [unavailableWorkflowIds, setUnavailableWorkflowIds] = useState<Set<string>>(new Set());
  const [runs, setRuns] = useState<WorkflowRun[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [mineOnly, setMineOnly] = useState(false);
  const [activeTab, setActiveTab] = useState<'workflows' | 'runs'>('workflows');
  // 列表页快捷发起运行：选中的工作流 + JSON 输入文本 + 错误 / 进行中状态
  const [launchTarget, setLaunchTarget] = useState<WorkflowSummary | null>(null);
  const [launchInput, setLaunchInput] = useState('{}');
  const [launchAppId, setLaunchAppId] = useState('');
  const [launchApps, setLaunchApps] = useState<AppOption[]>([]);
  const [launchAppsLoading, setLaunchAppsLoading] = useState(false);
  const [launchError, setLaunchError] = useState<string | null>(null);
  const [launching, setLaunching] = useState(false);
  const [runAvailability, setRunAvailability] = useState<'active' | 'unavailable' | 'all'>('active');
  const [runStatus, setRunStatus] = useState('');
  const [runFilters, setRunFilters] = useState({ initiatorId: '', errorCode: '', from: '', to: '' });
  const [appliedRunFilters, setAppliedRunFilters] = useState(runFilters);
  const [metrics, setMetrics] = useState<WorkflowRunMetrics | null>(null);
  const [workflowPage, setWorkflowPage] = useState(1);
  const [workflowPageSize, setWorkflowPageSize] = useState(10);
  const [workflowCursors, setWorkflowCursors] = useState<(string | undefined)[]>([undefined]);
  const [workflowNextCursor, setWorkflowNextCursor] = useState<string | undefined>(undefined);
  const [runPage, setRunPage] = useState(1);
  const [runPageSize, setRunPageSize] = useState(10);
  const [runCursors, setRunCursors] = useState<(string | undefined)[]>([undefined]);
  const [runNextCursor, setRunNextCursor] = useState<string | undefined>(undefined);
  const [creating, setCreating] = useState(false);
  const importInputRef = useRef<HTMLInputElement>(null);
  /** 待审队列 —— 只对管理员有意义（非管理员连接口都是 403）。 */
  const [queue, setQueue] = useState<WorkflowReviewQueueItem[]>([]);
  /** 下一页游标 —— 服务端按（送审时间, 工作流 id）倒序给游标，没有页码。 */
  const [queueCursor, setQueueCursor] = useState<string | undefined>(undefined);
  const [queueLoadingMore, setQueueLoadingMore] = useState(false);
  const [queueError, setQueueError] = useState<string | null>(null);
  /** 「加载更多」失败 —— 与首屏加载失败分开，避免一次翻页失败把已加载的列表整个顶掉。 */
  const [queueMoreError, setQueueMoreError] = useState<string | null>(null);
  const userNames = useUserNames(queue.map((item) => item.createdBy));
  const isAdmin = canViewAdminPages(identity);
  const restricted = isIdentityRestricted(identity);
  const canManage = useCallback(
    (workflow: WorkflowSummary) => !restricted && (isAdmin || workflow.ownerId === identity.user_id),
    [isAdmin, identity.user_id, restricted],
  );

  const workflowCursor = workflowCursors[workflowPage - 1];
  const runCursor = runCursors[runPage - 1];

  const load = useCallback(async (signal?: AbortSignal): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const [workflowResult, runResult, metricsResult] = await Promise.all([
        listWorkflows({
          limit: workflowPageSize,
          cursor: workflowCursor,
          ...(mineOnly ? { mine: true } : {}),
        }, signal),
        listRuns({
          limit: runPageSize,
          cursor: runCursor,
          ...(runAvailability === 'all' ? {} : { workflowAvailability: runAvailability }),
          ...(runStatus ? { status: runStatus as never } : {}),
          ...Object.fromEntries(Object.entries(appliedRunFilters).filter(([, value]) => value)),
        }, signal),
        getRunMetrics(),
      ]);
      setMetrics(metricsResult);
      setWorkflows(workflowResult.items);
      setWorkflowNextCursor(workflowResult.nextCursor);
      setWorkflowCursors((previous) => [
        ...previous.slice(0, workflowPage),
        ...(workflowResult.nextCursor ? [workflowResult.nextCursor] : []),
      ]);
      setRuns(runResult.items);
      setRunNextCursor(runResult.nextCursor);
      setRunCursors((previous) => [
        ...previous.slice(0, runPage),
        ...(runResult.nextCursor ? [runResult.nextCursor] : []),
      ]);

      const names = new Map(workflowNamesRef.current);
      for (const workflow of workflowResult.items) names.set(workflow.id, workflow.name);
      const missingIds = [...new Set(runResult.items.map((run) => run.workflowId))]
        .filter((id) => !names.has(id));
      const resolved = await Promise.all(missingIds.map(async (id) => {
        try {
          const workflow = await getWorkflow(id, signal);
          return { id, workflow, unavailable: false };
        } catch (err) {
          if (signal?.aborted || (err instanceof ApiError && err.status === 401)) throw err;
          return { id, workflow: null, unavailable: err instanceof ApiError && err.status === 404 };
        }
      }));
      for (const item of resolved) {
        if (item.workflow) names.set(item.id, item.workflow.name);
      }
      setUnavailableWorkflowIds((previous) => {
        const next = new Set(previous);
        for (const item of resolved) {
          if (item.unavailable) next.add(item.id);
          else if (item.workflow) next.delete(item.id);
        }
        return next;
      });
      workflowNamesRef.current = names;
      setWorkflowNames(names);

      // 待审队列是管理员专属接口：非管理员根本不调（403 也拿不到东西）。
      if (isAdmin) {
        try {
          const page = await listReviewQueue({ limit: QUEUE_PAGE_SIZE }, signal);
          setQueue(page.items);
          setQueueCursor(page.nextCursor);
          setQueueError(null);
          setQueueMoreError(null);
        } catch (err) {
          if (signal?.aborted) return;
          if (err instanceof ApiError && err.status === 401) {
            onUnauthorized();
            return;
          }
          setQueue([]);
          setQueueCursor(undefined);
          setQueueMoreError(null);
          setQueueError(errorMessage(err));
        }
      } else {
        setQueue([]);
        setQueueCursor(undefined);
        setQueueMoreError(null);
        setQueueError(null);
      }
    } catch (err) {
      if (signal?.aborted) return;
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setError(errorMessage(err));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [
    mineOnly,
    workflowPage,
    workflowPageSize,
    workflowCursor,
    runPage,
    runPageSize,
    runCursor,
    runAvailability,
    runStatus,
    appliedRunFilters,
    isAdmin,
    onUnauthorized,
  ]);


  useEffect(() => {
    let cancelled = false;
    setLaunchAppsLoading(true);
    void listApps()
      .then((items) => {
        if (!cancelled) setLaunchApps(items);
      })
      .catch(() => {
        /* 应用列表拉不到不阻塞发起运行 —— 不传 appId 即只看全局技能。 */
      })
      .finally(() => {
        if (!cancelled) setLaunchAppsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  /**
   * 加载待审队列的下一页 —— 追加而不是替换。
   *
   * 游标翻页期间队列本身会变（有人被审掉了、有人新送审了），
   * 所以按（工作流, 版本）去重后再追加，避免同一个条目出现两次。
   */
  const loadMoreQueue = useCallback(async (): Promise<void> => {
    if (!queueCursor || queueLoadingMore) return;
    setQueueLoadingMore(true);
    try {
      const page = await listReviewQueue({ limit: QUEUE_PAGE_SIZE, cursor: queueCursor });
      setQueue((prev) => {
        const seen = new Set(prev.map((item) => `${item.workflowId}:${item.version}`));
        const merged = [...prev];
        for (const item of page.items) {
          const key = `${item.workflowId}:${item.version}`;
          if (seen.has(key)) continue;
          seen.add(key);
          merged.push(item);
        }
        return merged;
      });
      setQueueCursor(page.nextCursor);
      setQueueMoreError(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      // 翻页失败只提示，不清空已加载的列表：用户已经看到的条目不该凭空消失。
      setQueueMoreError(errorMessage(err));
    } finally {
      setQueueLoadingMore(false);
    }
  }, [queueCursor, queueLoadingMore, onUnauthorized]);

  /** 从列表页直接发起已发布版本的正式运行（JSON 输入可留空）。 */
  const launchRun = useCallback(async (): Promise<void> => {
    const target = launchTarget;
    if (!target) return;
    let parsed: unknown;
    try {
      parsed = launchInput.trim() ? JSON.parse(launchInput) : {};
    } catch {
      setLaunchError('输入必须是合法 JSON 对象，例如 {"topic":"周报"}，或留空 {}');
      return;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setLaunchError('输入必须是 JSON 对象（不能是数组或基本类型）');
      return;
    }
    setLaunching(true);
    setLaunchError(null);
    try {
      const run = await startPublishedRun(target.id, {
        input: parsed as Record<string, unknown>,
        ...(launchAppId ? { appId: launchAppId } : {}),
      });
      setLaunchTarget(null);
      navigateWorkflow({ kind: 'run', workflowId: target.id, runId: run.id });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setLaunchError(errorMessage(err));
    } finally {
      setLaunching(false);
    }
  }, [launchTarget, launchInput, launchAppId, onUnauthorized]);

  const remove = useCallback(
    async (workflow: WorkflowSummary): Promise<void> => {
      if (!window.confirm(`确定删除工作流「${workflow.name}」吗？该操作不可撤销。`)) return;
      try {
        await deleteWorkflow(workflow.id);
        if (workflows.length === 1 && workflowPage > 1) {
          setWorkflowPage((value) => value - 1);
        } else {
          await load();
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          onUnauthorized();
          return;
        }
        setError(errorMessage(err));
      }
    },
    [onUnauthorized, workflows.length, workflowPage, load],
  );

  return (
    <PageShell className="workflow-list-shell flex h-full min-h-0 flex-col overflow-hidden">
      <PageHead
        title="工作流"
        subtitle="把企业流程编排成可发布、可审计的 AI 工作流。"
        description="节点可绑定工具、知识与审批，发布后由平台调度执行。"
        actions={
          <>
            <button type="button" className="btn btn-ghost" onClick={() => void load()} disabled={loading}>
              <RefreshCw className={loading ? 'size-4 animate-spin' : 'size-4'} aria-hidden="true" />
              刷新
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => navigateWorkflow({ kind: 'templates' })}
            >
              <LayoutTemplate className="size-4" aria-hidden="true" />
              模板市场
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => importInputRef.current?.click()}
              disabled={restricted}
            >
              <Upload className="size-4" aria-hidden="true" />导入
            </button>
            <input
              ref={importInputRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (!file) return;
                void file.text().then(async (content) => {
                  const definition = JSON.parse(content);
                  await importWorkflowDefinition({ definition, visibility: 'private' });
                  await load();
                }).catch((err) => setError(errorMessage(err)));
              }}
            />
            <button type="button" className="btn btn-primary" onClick={() => setCreating(true)} disabled={restricted}>
              <Plus className="size-4" aria-hidden="true" />
              新建工作流
            </button>
          </>
        }
      />

      {error ? <div className="mb-4"><ErrorNotice title="加载失败" message={error} onRetry={() => void load()} /></div> : null}

      <div
        className="bg-muted inline-flex shrink-0 self-start rounded-lg p-0.5"
        role="tablist"
        aria-label="工作流内容"
        onKeyDown={(event) => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          const next = event.key === 'Home'
            ? 'workflows'
            : event.key === 'End'
              ? 'runs'
              : activeTab === 'workflows' ? 'runs' : 'workflows';
          setActiveTab(next);
          event.currentTarget.querySelector<HTMLButtonElement>(`#workflow-tab-${next}`)?.focus();
        }}
      >
        {([
          { key: 'workflows', label: '工作流' },
          { key: 'runs', label: '最近运行' },
        ] as const).map((tab) => (
          <button
            key={tab.key}
            id={`workflow-tab-${tab.key}`}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.key}
            aria-controls={`workflow-panel-${tab.key}`}
            tabIndex={activeTab === tab.key ? 0 : -1}
            className={`rounded-md px-4 py-1.5 text-xs font-medium transition-colors ${activeTab === tab.key ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}
            onClick={() => setActiveTab(tab.key)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <div
        className="workflow-list-scroll mt-4 min-h-0 flex-1 space-y-5 overflow-y-auto"
        role="tabpanel"
        id={`workflow-panel-${activeTab}`}
        aria-labelledby={`workflow-tab-${activeTab}`}
      >
        {/* ---------- 待审收件箱（仅管理员） ---------- */}
        {activeTab === 'workflows' && isAdmin ? (
          <Panel
            title="待我审核"
            extra={
              <span className="text-muted-foreground text-xs">
                审核是管理员专属动作，且不能审核自己创建或修改的版本。
              </span>
            }
          >
            {queueError ? (
              <ErrorNotice title="待审队列加载失败" message={queueError} />
            ) : queue.length === 0 ? (
              <p className="text-muted-foreground text-xs">当前没有等待审核的草稿。</p>
            ) : (
              <>
                <ul className="divide-border divide-y">
                  {queue.map((item) => (
                    <li
                      key={`${item.workflowId}:${item.version}`}
                      className="flex items-start gap-3 py-3 first:pt-0 last:pb-0"
                    >
                      <span className="bg-warning-surface text-warning mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg">
                        <Inbox className="size-4" aria-hidden="true" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-medium">{item.name}</span>
                          <Badge tone="warning">草稿 v{item.version}</Badge>
                          {!item.canDecide ? <Badge tone="neutral">待他人审核</Badge> : null}
                        </div>
                        <p className="text-muted-foreground mt-0.5 text-xs">
                          版本作者 {userNames.get(item.createdBy) ?? item.createdBy}
                          {' · '}
                          {formatDateTime(item.submittedAt)}
                        </p>
                        {!item.canDecide ? (
                          <p className="text-warning mt-1 text-xs">
                            这是你提交或改动过的版本，服务端禁止自审，需要另一位管理员处理。
                          </p>
                        ) : null}
                      </div>
                      {item.canDecide ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm shrink-0"
                          onClick={() => navigateWorkflow({ kind: 'editor', workflowId: item.workflowId })}
                        >
                          审核
                        </button>
                      ) : null}
                    </li>
                  ))}
                </ul>
                {/* 游标翻页：没有总条数，只能报「已加载 N 条」，不谎报总数。 */}
                <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                  <span className="text-muted-foreground text-xs">
                    已加载 {queue.length} 条
                    {queueMoreError ? ` · ${queueMoreError}` : ''}
                  </span>
                  {queueCursor ? (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => void loadMoreQueue()}
                      disabled={queueLoadingMore}
                    >
                      {queueLoadingMore ? '加载中…' : '加载更多'}
                    </button>
                  ) : null}
                </div>
              </>
            )}
          </Panel>
        ) : null}

        {activeTab === 'workflows' ? (
        <Panel
          title="工作流列表"
          extra={
            <Segmented
              items={[
                { key: 'all', label: '全部' },
                { key: 'mine', label: '我创建的' },
              ]}
              value={mineOnly ? 'mine' : 'all'}
              onChange={(key) => {
                setMineOnly(key === 'mine');
                setWorkflowPage(1);
                setWorkflowCursors([undefined]);
              }}
            />
          }
        >
          {loading && workflows.length === 0 ? (
            <Loading text="正在加载工作流…" />
          ) : workflows.length === 0 ? (
            <EmptyState
              text={mineOnly ? '还没有你创建的工作流' : '还没有工作流'}
              hint={restricted ? '身份属性未确认时不能新建工作流，请联系管理员补齐属性。' : '点击右上角「新建工作流」开始编排。流程以画布方式编辑，保存为草稿后可送审发布。'}
            />
          ) : (
            <ul className="divide-border divide-y">
              {workflows.map((workflow) => (
                <li key={workflow.id} className="flex items-start gap-3 py-3 first:pt-0 last:pb-0">
                  <span className="bg-primary/10 text-primary mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg">
                    <WorkflowIcon className="size-4" aria-hidden="true" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        /* min-h-6：纯 line-height 只有 20px 高，抬到 24px 触控下限。
                           inline-flex + items-center 让文字在加高后仍然垂直居中。 */
                        className="inline-flex min-h-6 min-w-6 items-center truncate text-sm font-medium hover:underline"
                        onClick={() => navigateWorkflow({ kind: 'editor', workflowId: workflow.id })}
                      >
                        {workflow.name}
                      </button>
                      <Badge>{VISIBILITY_LABEL[workflow.visibility] ?? workflow.visibility}</Badge>
                      {workflow.currentDraftVersion ? (
                        <Badge tone="primary">草稿 v{workflow.currentDraftVersion}</Badge>
                      ) : null}
                      {workflow.latestPublishedVersion ? (
                        <Badge tone="success">已发布 v{workflow.latestPublishedVersion}</Badge>
                      ) : null}
                      {workflow.sourceTemplateId ? (
                        <Badge tone="primary">来自模板 v{workflow.sourceTemplateVersion}</Badge>
                      ) : null}
                    </div>
                    {workflow.description ? (
                      <p className="text-muted-foreground mt-1 line-clamp-2 text-xs">{workflow.description}</p>
                    ) : null}
                    <p className="text-muted-foreground mt-1 text-xs">
                      更新于 {formatDateTime(workflow.updatedAt)}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {workflow.latestPublishedVersion ? (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={restricted}
                        title={restricted
                          ? '身份属性未确认，暂不能发起运行'
                          : `发起已发布版本 v${workflow.latestPublishedVersion} 的运行`}
                        onClick={() => {
                          setLaunchInput('{}');
                          setLaunchAppId('');
                          setLaunchError(null);
                          setLaunchTarget(workflow);
                        }}
                      >
                        发起运行
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => navigateWorkflow({ kind: 'editor', workflowId: workflow.id })}
                    >
                      {canManage(workflow) ? '编辑' : '查看'}
                    </button>
                    {canManage(workflow) ? (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        title="删除工作流"
                        aria-label={`删除工作流：${workflow.name}`}
                        onClick={() => void remove(workflow)}
                      >
                        <Trash2 className="size-4" aria-hidden="true" />
                      </button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          )}
          <CursorPagination
            page={workflowPage}
            pageSize={workflowPageSize}
            itemCount={workflows.length}
            hasNext={Boolean(workflowNextCursor)}
            onPageChange={setWorkflowPage}
            onPageSizeChange={(value) => {
              setWorkflowPageSize(value);
              setWorkflowPage(1);
              setWorkflowCursors([undefined]);
            }}
            disabled={loading}
            label="工作流列表分页"
          />
        </Panel>
        ) : (
        <Panel
          title="最近运行"
          extra={
            <div className="flex flex-wrap items-center gap-2">
              <Select
                aria-label="运行状态"
                className="w-36"
                value={runStatus}
                onChange={(event) => {
                  setRunStatus(event.target.value);
                  setRunPage(1);
                  setRunCursors([undefined]);
                }}
              >
                <option value="">全部状态</option>
                <option value="queued">排队中</option>
                <option value="running">运行中</option>
                <option value="waiting_approval">等待审批</option>
                <option value="succeeded">成功</option>
                <option value="failed">失败</option>
                <option value="cancelled">已取消</option>
                <option value="interrupted">已中断</option>
              </Select>
              <Segmented
                items={[
                  { key: 'active', label: '现存工作流' },
                  { key: 'unavailable', label: '历史运行' },
                  { key: 'all', label: '全部' },
                ]}
                value={runAvailability}
                onChange={(key) => {
                  setRunAvailability(key);
                  setRuns([]);
                  setRunPage(1);
                  setRunCursors([undefined]);
                  setRunNextCursor(undefined);
                }}
              />
            </div>
          }
        >
          {metrics ? (
            <div className="text-muted-foreground mb-3 flex flex-wrap gap-x-4 gap-y-1 text-xs">
              <span>最近 {metrics.window} 条</span>
              <span>成功率 {(metrics.successRate * 100).toFixed(1)}%</span>
              <span>平均耗时 {(metrics.averageDurationMs / 1000).toFixed(1)} 秒</span>
              <span>等待审批 {metrics.waitingApprovals}</span>
              <span>成本 ${metrics.costUsd.toFixed(6)}</span>
            </div>
          ) : null}
          <details className="mb-3 text-xs">
            <summary className="text-muted-foreground cursor-pointer">更多筛选（发起人、错误码、时间）</summary>
            <form
              className="mt-2 flex flex-wrap items-end gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                setAppliedRunFilters(runFilters);
                setRunPage(1);
                setRunCursors([undefined]);
              }}
            >
              <Input aria-label="发起人 ID" className="w-44" placeholder="发起人 ID" value={runFilters.initiatorId} onChange={(event) => setRunFilters({ ...runFilters, initiatorId: event.target.value })} />
              <Input aria-label="错误码" className="w-44" placeholder="错误码" value={runFilters.errorCode} onChange={(event) => setRunFilters({ ...runFilters, errorCode: event.target.value })} />
              <Input aria-label="开始时间" className="w-56" placeholder="开始时间（ISO）" value={runFilters.from} onChange={(event) => setRunFilters({ ...runFilters, from: event.target.value })} />
              <Input aria-label="结束时间" className="w-56" placeholder="结束时间（ISO）" value={runFilters.to} onChange={(event) => setRunFilters({ ...runFilters, to: event.target.value })} />
              <button type="submit" className="btn btn-ghost btn-sm">应用</button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => {
                const empty = { initiatorId: '', errorCode: '', from: '', to: '' };
                setRunFilters(empty);
                setAppliedRunFilters(empty);
                setRunPage(1);
                setRunCursors([undefined]);
              }}>重置</button>
            </form>
          </details>
          {loading && runs.length === 0 ? (
            <Loading text="正在加载运行记录…" />
          ) : runs.length === 0 ? (
            <EmptyState
              text={runAvailability === 'active' ? '现存工作流还没有运行记录' : runAvailability === 'unavailable' ? '还没有历史运行' : '还没有运行记录'}
              hint={runAvailability === 'active'
                ? '可切换到「历史运行」查看已删除或不可访问工作流的执行记录。'
                : runAvailability === 'unavailable'
                  ? '已删除或不可访问工作流的运行会保留在这里，便于追溯。'
                  : '在工作流编辑器里发起一次调试运行即可看到执行轨迹。'}
            />
          ) : (
            <ul className="divide-border divide-y">
              {runs.map((run) => (
                <li key={run.id} className="flex flex-wrap items-center gap-2 py-2.5 first:pt-0 last:pb-0 sm:flex-nowrap sm:gap-3">
                  <Badge tone={RUN_TONE[run.status] ?? 'neutral'}>{RUN_LABEL[run.status] ?? run.status}</Badge>
                  <button
                    type="button"
                    className="min-w-32 flex-1 truncate text-start text-sm hover:underline"
                    onClick={() =>
                      navigateWorkflow({ kind: 'run', workflowId: run.workflowId, runId: run.id })
                    }
                  >
                    {/* 显示工作流名而不是 run id —— 一串 id 用户看不出是哪个流程 */}
                    {workflowNames.get(run.workflowId) ?? run.definitionSnapshot?.name ?? `运行 ${run.id.slice(0, 8)}`}
                  </button>
                  {runAvailability === 'unavailable' || unavailableWorkflowIds.has(run.workflowId) ? (
                    <Badge>原工作流不可用</Badge>
                  ) : null}
                  <span className="text-muted-foreground w-full text-xs sm:ml-auto sm:w-auto sm:shrink-0">
                    {run.mode === 'debug' ? '调试' : '正式'} · {formatDateTime(run.createdAt)}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <CursorPagination
            page={runPage}
            pageSize={runPageSize}
            itemCount={runs.length}
            hasNext={Boolean(runNextCursor)}
            onPageChange={setRunPage}
            onPageSizeChange={(value) => {
              setRunPageSize(value);
              setRunPage(1);
              setRunCursors([undefined]);
            }}
            disabled={loading}
            label="运行记录分页"
          />
        </Panel>
        )}
      </div>

      <Dialog open={launchTarget !== null} onOpenChange={(open) => { if (!open && !launching) setLaunchTarget(null); }}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>发起运行 · {launchTarget?.name ?? ''}</DialogTitle>
            <DialogDescription>
              将使用已发布版本 v{launchTarget?.latestPublishedVersion ?? '?'} 启动一次正式运行。
              输入参数是 JSON 对象，可留空 {'{}'}；运行开始后跳到运行详情页查看进度。
            </DialogDescription>
          </DialogHeader>
          {launchError ? <ErrorNotice message={launchError} /> : null}
          <div className="field mb-0">
            <span className="field-label">应用上下文（可选）</span>
            <AppSelector
              apps={launchApps}
              value={launchAppId}
              loading={launchAppsLoading}
              onChange={setLaunchAppId}
              ariaLabel="运行应用上下文"
              title="应用上下文：节点技能按该应用过滤，并随本次运行下发 appId"
            />
          </div>
          <label className="flex flex-col gap-1.5 text-xs font-medium" htmlFor="workflow-launch-input">
            运行输入（JSON）
            <Textarea
              id="workflow-launch-input"
              rows={6}
              className="font-mono text-xs"
              aria-label="运行输入（JSON）"
              value={launchInput}
              onChange={(event) => setLaunchInput(event.target.value)}
            />
          </label>
          <DialogFooter>
            <button type="button" className="btn btn-ghost" disabled={launching} onClick={() => setLaunchTarget(null)}>
              取消
            </button>
            <button type="button" className="btn btn-primary" disabled={launching} onClick={() => void launchRun()}>
              {launching ? '发起中…' : '发起运行'}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <CreateWorkflowDialog
        open={creating && !restricted}
        onClose={() => setCreating(false)}
        onUnauthorized={onUnauthorized}
        identity={identity}
        onCreated={(workflow) => {
          setCreating(false);
          navigateWorkflow({ kind: 'editor', workflowId: workflow.id });
        }}
      />
    </PageShell>
  );
}

/* ------------------------------------------------------------------ *
 * 新建工作流
 * ------------------------------------------------------------------ */

function CreateWorkflowDialog({
  open,
  onClose,
  onCreated,
  onUnauthorized,
  identity,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (workflow: WorkflowSummary) => void;
  onUnauthorized: () => void;
  identity: Identity;
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [visibility, setVisibility] = useState<WorkflowVisibility>('private');
  const [visibilityText, setVisibilityText] = useState(VISIBILITY_LABEL.private);
  const [deptId, setDeptId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const departmentOptions = identityDepartmentIds(identity);

  const submit = async (): Promise<void> => {
    if (!name.trim() || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const workflow = await createWorkflow({
        name: name.trim(),
        description: description.trim() || undefined,
        visibility,
        // 省略 deptId = 不指定部门；多部门身份选择「部门可见」时必须显式指定，
        // 否则服务端会以 workflow_department_invalid 拒掉 —— 那时连创建都做不到。
        ...(deptId ? { deptId } : {}),
      });
      onCreated(workflow);
      setName('');
      setDescription('');
      setVisibility('private');
      setVisibilityText(VISIBILITY_LABEL.private);
      setDeptId('');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !submitting) onClose(); }}>
      <DialogContent showCloseButton={!submitting}>
        <DialogHeader>
          <DialogTitle>新建工作流</DialogTitle>
          <DialogDescription>
            先起个名字，创建后会进入可视化编辑器。初始定义含「开始 / 结束」两个节点，可自由增删。
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          {error ? <ErrorNotice title="创建失败" message={error} /> : null}
          <label className="flex flex-col gap-1.5">
            <span className="text-muted-foreground text-xs font-medium">名称</span>
            <Input
              value={name}
              placeholder="例如：合同初审流程"
              maxLength={200}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-muted-foreground text-xs font-medium">描述（可选）</span>
            <Input
              value={description}
              placeholder="这个流程解决什么问题"
              maxLength={2000}
              onChange={(event) => setDescription(event.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1.5" htmlFor="workflow-create-visibility">
            <span className="text-muted-foreground text-xs font-medium">可见范围</span>
            <Input
              id="workflow-create-visibility"
              list="workflow-create-visibilities"
              value={visibilityText}
              autoComplete="off"
              onChange={(event) => {
                const value = event.target.value;
                setVisibilityText(value);
                const next = VISIBILITY_OPTIONS.find(([, label]) => label === value)?.[0];
                if (next) setVisibility(next);
              }}
              onBlur={() => setVisibilityText(VISIBILITY_LABEL[visibility])}
            />
            <datalist id="workflow-create-visibilities">
              {VISIBILITY_OPTIONS.map(([value, label]) => <option key={value} value={label} />)}
            </datalist>
            <span className="text-muted-foreground text-xs">
              部门可见需要绑定部门；多部门身份需在下方显式选择所属部门。
            </span>
          </label>
          <label className="flex flex-col gap-1.5" htmlFor="workflow-create-department">
            <span className="text-muted-foreground text-xs font-medium">归属部门（部门可见时必填）</span>
            <Input
              id="workflow-create-department"
              list="workflow-create-departments"
              value={deptId}
              placeholder={identity.dept_id || '例如：dept-general'}
              maxLength={128}
              onChange={(event) => setDeptId(event.target.value.trim())}
            />
            <datalist id="workflow-create-departments">
              {departmentOptions.map((item) => <option key={item} value={item} />)}
            </datalist>
            <span className="text-muted-foreground text-xs">
              默认留空表示不指定。多部门身份选择「本部门」时必须显式填写，否则服务端会拒绝创建。
            </span>
          </label>
        </div>
        <DialogFooter>
          <button type="button" className="btn btn-ghost" disabled={submitting} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={submitting || !name.trim()}
            onClick={() => void submit()}
          >
            {submitting ? '创建中…' : '创建并编辑'}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
