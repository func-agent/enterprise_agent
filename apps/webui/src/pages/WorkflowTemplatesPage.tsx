/**
 * 模板市场 —— 平台 / 租户模板的浏览、发布与安装。
 *
 * 口径见设计文档第 12 章：
 * - 模板只含结构与资源槽位，**不含租户物理资源**（12.1）；
 * - 安装即复制：装到调用者租户内的一份**草稿**，绑定本地资源后才算可用（12.2）；
 * - 升级只生成新草稿，已发布版本与正在运行的流程一律不动（12.3）；
 * - V1 只开放平台模板 + 租户模板，不开放第三方市场（12.4）。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Download, LayoutTemplate, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { ApiError, errorMessage } from '../api';
import type { Identity } from '../types';
import { canManageWorkflowTemplate, canViewAdminPages, isIdentityRestricted } from '../permissions';
import { formatDateTime } from '../format';
import { cn } from '../lib/utils';
import { Badge, CursorPagination, EmptyState, ErrorNotice, Loading, PageHead, PageShell, Panel } from '../components/ui';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../components/ui/dialog';
import { Input } from '../components/ui/input';
import { SearchInput } from '../components/ui/search-input';
import { Select } from '../components/ui/select';
import {
  createWorkflowTemplate,
  deleteWorkflowTemplate,
  getWorkflowTemplate,
  installWorkflowTemplate,
  listWorkflowTemplates,
  listWorkflows,
  publishWorkflowTemplate,
  updateWorkflowTemplateDraft,
} from '../workflow/api';
import { navigateWorkflow } from '../workflow/router';
import { useWorkflowResources } from '../workflow/resources';
import { displayUserName, useUserNames } from '../useUserNames';
import type {
  WorkflowSummary,
  WorkflowTemplateBinding,
  WorkflowTemplateDetail,
  WorkflowTemplateScope,
  WorkflowTemplateSlot,
  WorkflowTemplateSummary,
} from '../workflow/types';

/** 槽位类别 → 界面标签。 */
const SLOT_KIND_LABEL: Record<WorkflowTemplateSlot['kind'], string> = {
  model: '对话模型',
  knowledge: '知识范围',
  tool: '逻辑工具',
};

/**
 * 模板有没有**待发布的草稿版本**。
 *
 * `currentDraftVersion` 是草稿版本号，`latestPublishedVersion` 是已发布版本号；
 * 两者相等（或没有已发布版本但也没有草稿）说明没有独立草稿。
 */
function hasDraftVersion(template: WorkflowTemplateSummary): boolean {
  const draft = template.currentDraftVersion;
  if (draft === undefined) return false;
  const published = template.latestPublishedVersion;
  return published === undefined || draft > published;
}

/**
 * 取模板当前可安装版本的资源槽位。
 *
 * 优先取已发布版本；模板还没发布时退回最后一个版本（仅用于展示绑定表单）。
 */
function slotsOf(detail: WorkflowTemplateDetail | null): WorkflowTemplateSlot[] {
  if (!detail || detail.versions.length === 0) return [];
  const published = detail.latestPublishedVersion === undefined
    ? undefined
    : detail.versions.find((item) => item.version === detail.latestPublishedVersion);
  const fallback = detail.versions[detail.versions.length - 1];
  return (published ?? fallback)?.resourceSlots ?? [];
}

export interface WorkflowTemplatesPageProps {
  identity: Identity;
  onUnauthorized: () => void;
}

export function WorkflowTemplatesPage({ identity, onUnauthorized }: WorkflowTemplatesPageProps) {
  const [templates, setTemplates] = useState<WorkflowTemplateSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [installTarget, setInstallTarget] = useState<WorkflowTemplateSummary | null>(null);
  const [creating, setCreating] = useState(false);
  const [publishing, setPublishing] = useState<string | null>(null);
  const [draftTarget, setDraftTarget] = useState<WorkflowTemplateSummary | null>(null);
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
  // —— 分页与查询 ——
  // 模板目录按 updatedAt 排序，条目会随发布/下架变动 ⇒ 用**游标**分页（服务端已支持），
  // 不能用 offset：翻页途中有人改了模板，offset 会漏条/重条。
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const [hasNext, setHasNext] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | undefined>();
  const [query, setQuery] = useState('');
  const [keyword, setKeyword] = useState('');
  const cursor = cursors[page - 1];
  const userNames = useUserNames(templates.map((template) => template.createdBy));
  const isAdmin = canViewAdminPages(identity);
  const restricted = isIdentityRestricted(identity);

  const load = useCallback(async (signal?: AbortSignal): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const [page, workflowPage] = await Promise.all([
        listWorkflowTemplates({ limit: pageSize, cursor, q: keyword || undefined }, signal),
        // 已安装副本用来提示「模板出了新版本」（见 12.3）——
        // 模板升级只生成新草稿，系统不自动同步，这里只做提示。
        listWorkflows({ limit: 100 }, signal),
      ]);
      setTemplates(page.items);
      setHasNext(Boolean(page.nextCursor));
      setNextCursor(page.nextCursor);
      setWorkflows(workflowPage.items);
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
  }, [onUnauthorized, pageSize, cursor, keyword]);

  /** 换查询词 / 每页条数 ⇒ 回到第一页（游标栈重置）。 */
  const resetPages = useCallback(() => {
    setPage(1);
    setCursors([undefined]);
    setHasNext(false);
    setNextCursor(undefined);
  }, []);

  const goToPage = useCallback((target: number) => {
    if (target > page) {
      if (!nextCursor) return;
      setCursors((current) => [...current.slice(0, page), nextCursor]);
    } else {
      setCursors((current) => current.slice(0, target));
    }
    setPage(target);
  }, [page, nextCursor]);

  /**
   * 每个模板的已安装副本，以及其中有没有还停在旧版本的。
   *
   * 副本只统计调用者**看得见**的工作流 —— 别人装的私有副本不在此列，
   * 但那也不该由模板市场替别人数。
   */
  const installed = useMemo(() => {
    const map = new Map<string, { count: number; outdated: number }>();
    for (const workflow of workflows) {
      if (!workflow.sourceTemplateId) continue;
      const entry = map.get(workflow.sourceTemplateId) ?? { count: 0, outdated: 0 };
      entry.count += 1;
      const template = templates.find((item) => item.id === workflow.sourceTemplateId);
      const latest = template?.latestPublishedVersion ?? 0;
      // 副本停在旧版本 = 模板出了新版本。系统不自动同步，只提示（见 12.3）。
      if (latest > 0 && (workflow.sourceTemplateVersion ?? 0) < latest) entry.outdated += 1;
      map.set(workflow.sourceTemplateId, entry);
    }
    return map;
  }, [workflows, templates]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  /**
   * 发布模板版本 —— 发布后不可变，其他成员才能安装。
   *
   * 平台模板只有平台管理员能发，租户模板要本租户管理员；
   * 服务端会按作用域再判一次，这里只是不让无权的人看到按钮。
   */
  const publish = useCallback(async (template: WorkflowTemplateSummary): Promise<void> => {
    const version = template.currentDraftVersion ?? 1;
    setPublishing(template.id);
    setError(null);
    try {
      await publishWorkflowTemplate(template.id, version);
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setError(errorMessage(err));
    } finally {
      setPublishing(null);
    }
  }, [load, onUnauthorized]);

  /** 下架模板 —— 软删除目录条目，别人已装走的流程不受影响。 */
  const remove = useCallback(async (template: WorkflowTemplateSummary): Promise<void> => {
    if (!window.confirm(`确定下架模板「${template.name}」吗？已安装的流程与历史审计不受影响。`)) return;
    setError(null);
    try {
      await deleteWorkflowTemplate(template.id);
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setError(errorMessage(err));
    }
  }, [load, onUnauthorized]);

  return (
    <PageShell className="workflow-list-shell flex h-full min-h-0 flex-col overflow-hidden">
      <PageHead
        title="模板市场"
        subtitle="把已发布的工作流装成自己的草稿。"
        description="模板只含流程结构，资源由你自己绑定。"
        actions={
          <>
            <button type="button" className="btn btn-ghost" onClick={() => void load()} disabled={loading}>
              <RefreshCw className={cn('size-4', loading && 'animate-spin')} aria-hidden="true" />
              刷新
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => navigateWorkflow({ kind: 'list' })}>
              返回工作流
            </button>
            {isAdmin ? (
              <button type="button" className="btn btn-primary" onClick={() => setCreating(true)}>
                <Plus className="size-4" aria-hidden="true" />
                创建模板
              </button>
            ) : null}
          </>
        }
      />

      {error ? <div className="mb-4"><ErrorNotice title="模板加载失败" message={error} onRetry={() => void load()} /></div> : null}

      {/*
        查询与分页控件固定在顶部，**只有列表区滚动**：
        workflows 这个 pane 是 overflow-hidden（外层不让滚），
        列表不给自己的滚动容器的话，长列表会被裁掉且没有滚动条。
      */}
      <form
        className="flex shrink-0 flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          setKeyword(query.trim());
          resetPages();
        }}
      >
        <SearchInput
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="按模板名称或描述搜索"
          aria-label="搜索模板"
          containerClassName="w-full sm:w-72"
        />
        <button type="submit" className="btn btn-primary btn-sm" disabled={loading}>搜索</button>
        {keyword ? (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              setQuery('');
              setKeyword('');
              resetPages();
            }}
          >
            清除
          </button>
        ) : null}
      </form>

      <div className="mt-4 flex min-h-0 flex-1 flex-col">
        <Panel
          title="模板目录"
          className="flex min-h-0 flex-1 flex-col"
          bodyClassName="min-h-0 flex-1 overflow-y-auto"
          extra={
            <span className="text-muted-foreground text-xs">
              平台模板对所有租户可见；租户模板只在本租户可见。V1 不开放第三方市场。
            </span>
          }
        >
          {loading && templates.length === 0 ? (
            <Loading text="正在加载模板…" />
          ) : templates.length === 0 ? (
            <EmptyState
              text={keyword ? `没有匹配「${keyword}」的模板` : '还没有可安装的模板'}
              hint={keyword
                ? '换个关键词，或清除搜索看全部模板。'
                : '管理员可以把已发布的工作流发布为模板，其他成员就能从这里安装成自己的草稿。'}
            />
          ) : (
            <ul className="divide-border divide-y">
              {templates.map((template) => (
                <li key={template.id} className="flex items-start gap-3 py-3 first:pt-0 last:pb-0">
                  <span className="bg-primary/10 text-primary mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg">
                    <LayoutTemplate className="size-4" aria-hidden="true" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium">{template.name}</span>
                      <Badge tone={template.scope === 'platform' ? 'primary' : 'neutral'}>
                        {template.scope === 'platform' ? '平台模板' : '租户模板'}
                      </Badge>
                      {template.latestPublishedVersion ? (
                        <Badge tone="success">已发布 v{template.latestPublishedVersion}</Badge>
                      ) : (
                        <Badge tone="warning">草稿</Badge>
                      )}
                      {installed.get(template.id)?.outdated ? (
                        <Badge tone="warning">
                          有 {installed.get(template.id)!.outdated} 个副本待升级
                        </Badge>
                      ) : null}
                    </div>
                    {template.description ? (
                      <p className="text-muted-foreground mt-1 line-clamp-2 text-xs">{template.description}</p>
                    ) : null}
                    <p className="text-muted-foreground mt-1 text-xs">
                      更新于 {formatDateTime(template.updatedAt)}
                      {template.createdBy ? ` · 创建者 ${displayUserName(userNames, template.createdBy)}` : ''}
                      {installed.get(template.id)?.count
                        ? ` · 已安装 ${installed.get(template.id)!.count} 份`
                        : ''}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {canManageWorkflowTemplate(identity, template.scope) && hasDraftVersion(template) ? (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={publishing === template.id}
                        title="发布模板版本，发布后不可变"
                        onClick={() => void publish(template)}
                      >
                        {publishing === template.id ? '发布中…' : '发布'}
                      </button>
                    ) : null}
                    {canManageWorkflowTemplate(identity, template.scope) ? (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        title="基于一个已发布的工作流版本准备新的模板草稿"
                        onClick={() => setDraftTarget(template)}
                      >
                        <Plus className="size-3.5" aria-hidden="true" />
                        新建版本
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={restricted || !template.latestPublishedVersion}
                      title={
                        restricted
                          ? '身份属性未确认，不能安装模板'
                          : template.latestPublishedVersion
                            ? '安装为草稿'
                            : '模板尚未发布，暂不能安装'
                      }
                      onClick={() => setInstallTarget(template)}
                    >
                      <Download className="size-3.5" aria-hidden="true" />
                      安装
                    </button>
                    {canManageWorkflowTemplate(identity, template.scope) ? (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        title="下架模板"
                        aria-label={`下架模板：${template.name}`}
                        onClick={() => void remove(template)}
                      >
                        <Trash2 className="size-3.5" aria-hidden="true" />
                      </button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <div className="shrink-0">
          <CursorPagination
            page={page}
            pageSize={pageSize}
            itemCount={templates.length}
            hasNext={hasNext}
            onPageChange={goToPage}
            onPageSizeChange={(value) => { setPageSize(value); resetPages(); }}
            disabled={loading}
            label="模板目录分页"
          />
        </div>
      </div>

      {installTarget && !restricted ? (
        <InstallTemplateDialog
          template={installTarget}
          identity={identity}
          onClose={() => setInstallTarget(null)}
          onUnauthorized={onUnauthorized}
          onInstalled={(workflowId) => {
            setInstallTarget(null);
            navigateWorkflow({ kind: 'editor', workflowId });
          }}
        />
      ) : null}

      {draftTarget ? (
        <CreateTemplateDialog
          template={draftTarget}
          identity={identity}
          onClose={() => setDraftTarget(null)}
          onUnauthorized={onUnauthorized}
          onCreated={() => {
            setDraftTarget(null);
            void load();
          }}
        />
      ) : null}

      {creating ? (
        <CreateTemplateDialog
          identity={identity}
          onClose={() => setCreating(false)}
          onUnauthorized={onUnauthorized}
          onCreated={() => {
            setCreating(false);
            void load();
          }}
        />
      ) : null}
    </PageShell>
  );
}

/* ------------------------------------------------------------------ *
 * 安装模板
 * ------------------------------------------------------------------ */

function InstallTemplateDialog({
  template,
  identity,
  onClose,
  onUnauthorized,
  onInstalled,
}: {
  template: WorkflowTemplateSummary;
  identity: Identity;
  onClose: () => void;
  onUnauthorized: () => void;
  onInstalled: (workflowId: string) => void;
}) {
  const [detail, setDetail] = useState<WorkflowTemplateDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [values, setValues] = useState<Record<string, string>>({});
  const [target, setTarget] = useState<'' | 'new' | string>('');
  const [name, setName] = useState(`${template.name} 副本`);
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
  const { models, tools } = useWorkflowResources(onUnauthorized);

  const version = template.latestPublishedVersion;
  /** 新建模式：此时才需要填名称，名称校验也只在这一分支生效。 */
  const isNewInstall = target === '' || target === 'new';
  /** 管理员能升级租户内任意工作流（与后端模板安装接口的权限一致）。 */
  const isAdmin = canViewAdminPages(identity);

  useEffect(() => {
    const controller = new AbortController();
    void getWorkflowTemplate(template.id, controller.signal)
      .then((data) => {
        setDetail(data);
        setValues((prev) => {
          const next = { ...prev };
          for (const slot of slotsOf(data)) {
            if (next[slot.name] === undefined) next[slot.name] = '';
          }
          return next;
        });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        if (err instanceof ApiError && err.status === 401) {
          onUnauthorized();
          return;
        }
        setError(errorMessage(err));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [template.id, onUnauthorized]);

  useEffect(() => {
    const controller = new AbortController();
    void listWorkflows({ limit: 100 }, controller.signal)
      .then((page) => {
        // 升级目标与后端一致：管理员可维护租户内工作流，普通成员仅自己的。
        setWorkflows(page.items.filter((item) => isAdmin || item.ownerId === identity.user_id));
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        if (err instanceof ApiError && err.status === 401) onUnauthorized();
      });
    return () => controller.abort();
  }, [identity.user_id, isAdmin, onUnauthorized]);

  const slots = useMemo(() => slotsOf(detail), [detail]);

  const missing = slots.filter((slot) => !values[slot.name]?.trim());

  const submit = useCallback(async (): Promise<void> => {
    if (!version || missing.length > 0) return;
    setSubmitting(true);
    setError(null);
    try {
      const bindings: WorkflowTemplateBinding[] = slots.map((slot) => ({
        slot: slot.name,
        value: values[slot.name].trim(),
      }));
      const result = await installWorkflowTemplate(template.id, {
        bindings,
        ...(version === undefined ? {} : { version }),
        ...(isNewInstall ? { name: name.trim() } : { workflowId: target }),
      });
      onInstalled(result.workflow.id);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }, [version, missing.length, slots, values, template.id, target, name, isNewInstall, onInstalled, onUnauthorized]);

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !submitting) onClose(); }}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>安装模板：{template.name}</DialogTitle>
          <DialogDescription>
            模板里没有租户资源，需要先绑定本租户可用的资源。安装后得到一份草稿，可继续编辑后送审发布。
          </DialogDescription>
        </DialogHeader>

        {loading ? <Loading text="正在读取模板…" /> : null}
        {error ? <ErrorNotice title="操作失败" message={error} /> : null}

        {!loading && slots.length === 0 ? (
          <p className="text-muted-foreground text-sm">该模板没有需要绑定的资源槽位，可直接安装。</p>
        ) : null}

        {slots.length > 0 ? (
          <ul className="space-y-3">
            {slots.map((slot) => (
              <li key={slot.name}>
                <label className="mb-1 block text-muted-foreground text-xs font-medium" htmlFor={`slot-${slot.name}`}>
                  {slot.label}
                  <span className="text-muted-foreground ml-2 text-xs">
                    {SLOT_KIND_LABEL[slot.kind]} · {slot.name}
                  </span>
                </label>
                {slot.kind === 'model' ? (
                  <Select
                    id={`slot-${slot.name}`}
                    aria-label={slot.label}


                    value={values[slot.name] ?? ''}
                    onChange={(event) => setValues((prev) => ({ ...prev, [slot.name]: event.target.value }))}
                  >
                    <option value="">请选择对话模型</option>
                    {models.map((item) => (
                      <option key={item} value={item}>{item}</option>
                    ))}
                  </Select>
                ) : slot.kind === 'tool' ? (
                  <Select
                    id={`slot-${slot.name}`}
                    aria-label={slot.label}


                    value={values[slot.name] ?? ''}
                    onChange={(event) => setValues((prev) => ({ ...prev, [slot.name]: event.target.value }))}
                  >
                    <option value="">请选择逻辑工具</option>
                    {tools.map((item) => (
                      <option key={`${item.serverId}/${item.name}`} value={`${item.serverId}/${item.name}`}>
                        {item.serverId}/{item.name}
                      </option>
                    ))}
                  </Select>
                ) : (
                  <Input
                    id={`slot-${slot.name}`}
                    value={values[slot.name] ?? ''}
                    placeholder="填写知识范围标识（如部门或知识库标识）"
                    onChange={(event) => setValues((prev) => ({ ...prev, [slot.name]: event.target.value }))}
                  />
                )}
                <p className="text-muted-foreground mt-1 text-xs">
                  作用于节点：{slot.nodeIds.join('、') || '—'}
                </p>
              </li>
            ))}
          </ul>
        ) : null}

        <div className="space-y-2">
          <label className="block text-muted-foreground text-xs font-medium" htmlFor="install-target">安装到</label>
          <Select
            id="install-target"
            aria-label="安装到"


            value={target}
            onChange={(event) => setTarget(event.target.value)}
          >
            <option value="">新建一个工作流</option>
            {workflows.map((item) => (
              <option key={item.id} value={item.id}>升级到：{item.name}</option>
            ))}
          </Select>
          <p className="text-muted-foreground text-xs">
            升级只会在目标工作流下生成一份新的草稿，已发布版本与正在运行的流程不受影响。
          </p>
        </div>

        {isNewInstall ? (
          <div className="space-y-2">
            <label className="block text-muted-foreground text-xs font-medium" htmlFor="install-name">新工作流名称</label>
            <Input
              id="install-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="给装出来的流程起个名字"
            />
          </div>
        ) : null}

        <DialogFooter>
          <button type="button" className="btn btn-ghost" disabled={submitting} onClick={onClose}>取消</button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={submitting || loading || !detail || !version || missing.length > 0 || (isNewInstall && !name.trim())}
            onClick={() => void submit()}
          >
            {submitting ? '安装中…' : '安装为草稿'}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ *
 * 创建模板
 * ------------------------------------------------------------------ */

function CreateTemplateDialog({
  template,
  identity,
  onClose,
  onUnauthorized,
  onCreated,
}: {
  /** 传入模板即为「为该模板新建版本」模式；不传则是「创建模板」。 */
  template?: WorkflowTemplateSummary;
  identity: Identity;
  onClose: () => void;
  onUnauthorized: () => void;
  onCreated: () => void;
}) {
  /** 新建版本模式 —— 模板版本已发布即不可变，改模板等于生成新草稿（见 12.3）。 */
  const isNewVersion = template !== undefined;
  const templateName = template?.name ?? '';
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [sourceId, setSourceId] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [scope, setScope] = useState<WorkflowTemplateScope>(
    identity.role === 'platform-admin' ? 'platform' : 'tenant',
  );

  useEffect(() => {
    const controller = new AbortController();
    void listWorkflows({ limit: 100 }, controller.signal)
      .then((page) => {
        // 已发布版本才可选；他人的私有流程不能借模板扩张可见范围。
        const published = page.items.filter((item) => (
          Boolean(item.latestPublishedVersion)
          && (item.visibility !== 'private' || item.ownerId === identity.user_id)
        ));
        setWorkflows(published);
        setSourceId(published[0]?.id ?? '');
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        if (err instanceof ApiError && err.status === 401) {
          onUnauthorized();
          return;
        }
        setError(errorMessage(err));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [identity.user_id, onUnauthorized]);

  const submit = useCallback(async (): Promise<void> => {
    if (!sourceId) return;
    // 新建版本模式下名称与作用域沿用模板本身，只有「创建模板」才需要填名称。
    if (!isNewVersion && !name.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      if (isNewVersion && template) {
        await updateWorkflowTemplateDraft({ id: template.id, workflowId: sourceId });
      } else {
        await createWorkflowTemplate({
          name: name.trim(),
          ...(description.trim() ? { description: description.trim() } : {}),
          scope,
          workflowId: sourceId,
        });
      }
      onCreated();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }, [sourceId, name, description, scope, isNewVersion, template, onCreated, onUnauthorized]);

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !submitting) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{isNewVersion ? `为模板「${templateName}」新建版本` : '从已发布工作流创建模板'}</DialogTitle>
          <DialogDescription>
            {isNewVersion
              ? '已发布版本不可变。这里会基于所选工作流生成一份新的草稿版本，发布之后它才成为新的可安装版本。'
              : '模板只保留流程结构，模型、知识范围与工具会变成资源槽位，由安装者自行绑定。'}
          </DialogDescription>
        </DialogHeader>

        {loading ? <Loading text="正在加载工作流…" /> : null}
        {error ? <ErrorNotice title="操作失败" message={error} /> : null}

        {!loading && workflows.length === 0 ? (
          <EmptyState text="没有可作为来源的工作流" hint="只有已发布过版本的工作流才能发布为模板。" />
        ) : null}

        {workflows.length > 0 ? (
          <>
            <div className="space-y-2">
              <label className="block text-muted-foreground text-xs font-medium" htmlFor="tpl-source">来源工作流</label>
              <Select
                id="tpl-source"
                aria-label="来源工作流"


                value={sourceId}
                onChange={(event) => setSourceId(event.target.value)}
              >
                {workflows.map((item) => (
                  <option key={item.id} value={item.id}>{item.name}（已发布 v{item.latestPublishedVersion}）</option>
                ))}
              </Select>
              <p className="text-muted-foreground text-xs">
                来源必须是已发布版本 —— 模板是给别人用的，未审草稿不该外流。
              </p>
            </div>
            {!isNewVersion ? (
              <>
                <div className="space-y-2">
                  <label className="block text-muted-foreground text-xs font-medium" htmlFor="tpl-name">模板名称</label>
                  <Input
                    id="tpl-name"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    placeholder="例如：制度问答模板"
                  />
                </div>
                <div className="space-y-2">
                  <label className="block text-muted-foreground text-xs font-medium" htmlFor="tpl-desc">说明（可选）</label>
                  <Input
                    id="tpl-desc"
                    value={description}
                    onChange={(event) => setDescription(event.target.value)}
                    placeholder="这个模板适合什么场景"
                  />
                </div>
                <div className="space-y-2">
                  <label className="block text-muted-foreground text-xs font-medium" htmlFor="tpl-scope">作用域</label>
                  <Select
                    id="tpl-scope"
                    aria-label="作用域"


                    value={scope}
                    onChange={(event) => setScope(event.target.value as WorkflowTemplateScope)}
                  >
                    <option value="tenant">租户模板（仅本租户可见）</option>
                    {identity.role === 'platform-admin' ? (
                      <option value="platform">平台模板（所有租户可见）</option>
                    ) : null}
                  </Select>
                  <p className="text-muted-foreground text-xs">
                    平台模板是 V1 唯一的跨租户载体；里面不含任何租户物理资源。
                  </p>
                </div>
              </>
            ) : null}
          </>
        ) : null}

        <DialogFooter>
          <button type="button" className="btn btn-ghost" disabled={submitting} onClick={onClose}>取消</button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={submitting || !sourceId || (!isNewVersion && !name.trim())}
            onClick={() => void submit()}
          >
            {submitting ? '处理中…' : isNewVersion ? '生成草稿版本' : '创建模板'}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
