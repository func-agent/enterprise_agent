import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BookOpenCheck,
  Download,
  Pencil,
  Plus,
  Power,
  PowerOff,
  RefreshCw,
  Trash2,
  Upload,
  Wand2,
} from 'lucide-react';
import {
  ApiError,
  archiveSkill,
  createSkill,
  deleteSkill,
  errorMessage,
  getSkill,
  listSkills,
  publishSkill,
  updateSkill,
  type SkillInput,
} from '../api';
import type { Identity, SkillDetail, SkillSummary } from '../types';
import {
  Badge,
  EmptyState,
  ErrorNotice,
  Loading,
  PageHead,
  PageShell,
  Pagination,
  Panel,
} from '../components/ui';
import { Input, Textarea } from '../components/ui/input';
import { SearchInput } from '../components/ui/search-input';
import { Select } from '../components/ui/select';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../components/ui/dialog';
import { useToast } from '../components/Toast';
import { canManageSkills } from '../permissions';
import {
  createSkillTrigger,
  deleteSkillTrigger,
  listSkillTriggers,
  type SkillTriggerView,
} from '../api';

/** 技能状态文案（缺省按草稿显示，兼容老后端响应）。 */
function skillStatusLabel(status: SkillSummary['status']): string {
  if (status === 'published') return '已发布';
  if (status === 'archived') return '已归档';
  return '草稿';
}

function skillStatusTone(status: SkillSummary['status']): 'success' | 'neutral' | 'warning' {
  if (status === 'published') return 'success';
  if (status === 'archived') return 'warning';
  return 'neutral';
}

/** 应用绑定输入 → 数组（逗号/中文逗号/空白分隔，去重）。 */
function parseAppIdInput(value: string): string[] {
  const out: string[] = [];
  for (const item of value.split(/[,，\s]+/)) {
    const id = item.trim();
    if (!id || out.includes(id)) continue;
    out.push(id);
    if (out.length >= 20) break;
  }
  return out;
}

/**
 * **技能**页 —— 平台管理员维护技能。
 *
 * 正文用 **SKILL.md 格式**（frontmatter + Markdown），与官方 AgentScope 的 Skills
 * 契约一致（见 `docs/agentscope-comparison.md`）：将来导出成目录即可直接喂给官方实现。
 * 运行期只做**显示**：技能目录会进对话的系统提示（模型看得到名称与描述），
 * 但正文取不到（自动加载本期不开）。
 *
 * 样式口径与知识库 / 资料空间 / 工作流页**完全一致**：
 * `btn btn-ghost` / `btn btn-primary` / `btn btn-sm` 按钮类、`.table` + `.table-wrap` 表格、
 * `Input` / `Select` 组件、`Panel extra` 放计数与筛选、`Pagination` 分页。
 */
export function SkillsPage({
  identity,
  onUnauthorized,
}: {
  identity: Identity;
  onUnauthorized: () => void;
}) {
  const toast = useToast();
  const canManage = useMemo(() => canManageSkills(identity), [identity]);
  // —— 触发规则（关键词 ⇒ 技能）：只有平台管理员能管
  const [triggers, setTriggers] = useState<SkillTriggerView[]>([]);
  const [triggerSkillId, setTriggerSkillId] = useState('');
  const [triggerKeywords, setTriggerKeywords] = useState('');
  const [triggerMode, setTriggerMode] = useState<'body' | 'recommend'>('recommend');
  const [triggerBusy, setTriggerBusy] = useState(false);
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [pagination, setPagination] = useState({ page: 1, pageSize: 20, total: 0 });
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [q, setQ] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editor, setEditor] = useState<{ id: string | null; detail: SkillDetail | null } | null>(null);
  const [viewer, setViewer] = useState<SkillDetail | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<SkillSummary | null>(null);

  const hasFilters = Boolean(q.trim() || statusFilter);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const result = await listSkills({
        q: q.trim() || undefined,
        status: statusFilter || undefined,
        page,
        pageSize,
      });
      setSkills(result.data);
      setPagination(result.pagination);
    } catch (err) {
      setError(errorMessage(err));
      if (err instanceof ApiError && err.status === 401) onUnauthorized();
    } finally {
      setLoading(false);
    }
  }, [onUnauthorized, page, pageSize, q, statusFilter]);

  useEffect(() => {
    void load();
  }, [load]);

  // —— 触发规则（关键词 ⇒ 技能）：只有平台管理员能管
  const loadTriggers = useCallback(async (): Promise<void> => {
    if (!canManage) return;
    try {
      setTriggers(await listSkillTriggers());
    } catch {
      setTriggers([]);
    }
  }, [canManage]);
  useEffect(() => { void loadTriggers(); }, [loadTriggers]);

  const addTrigger = useCallback(async (): Promise<void> => {
    if (!triggerSkillId || triggerKeywords.trim().length === 0) return;
    setTriggerBusy(true);
    try {
      await createSkillTrigger({
        skillId: triggerSkillId,
        keywords: triggerKeywords.split(/[,，\s]+/).map((item) => item.trim()).filter(Boolean),
        mode: triggerMode,
      });
      setTriggerSkillId('');
      setTriggerKeywords('');
      await loadTriggers();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setTriggerBusy(false);
    }
  }, [triggerSkillId, triggerKeywords, triggerMode, loadTriggers]);

  const removeTrigger = useCallback(async (id: string): Promise<void> => {
    setTriggerBusy(true);
    try {
      await deleteSkillTrigger(id);
      await loadTriggers();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setTriggerBusy(false);
    }
  }, [loadTriggers]);

  const act = useCallback(async (id: string, run: () => Promise<unknown>, ok: string): Promise<void> => {
    setBusy(id);
    try {
      await run();
      toast.push(ok, 'success');
      await load();
    } catch (err) {
      toast.push(errorMessage(err), 'error');
      if (err instanceof ApiError && err.status === 401) onUnauthorized();
    } finally {
      setBusy(null);
    }
  }, [load, onUnauthorized, toast]);

  /** 只读查看（普通用户）：打开已发布且可见的技能详情。 */
  const view = useCallback(async (id: string): Promise<void> => {
    try {
      setViewer(await getSkill(id));
    } catch (err) {
      toast.push(errorMessage(err), 'error');
      if (err instanceof ApiError && err.status === 401) onUnauthorized();
    }
  }, [onUnauthorized, toast]);

  const openEditor = useCallback(async (id: string | null): Promise<void> => {
    try {
      const detail = id ? await getSkill(id) : null;
      setEditor({ id, detail });
    } catch (err) {
      toast.push(errorMessage(err), 'error');
      if (err instanceof ApiError && err.status === 401) onUnauthorized();
    }
  }, [onUnauthorized, toast]);

  const resetFilters = useCallback((): void => {
    setQ('');
    setStatusFilter('');
    setPage(1);
  }, []);

  return (
    <PageShell>
      <PageHead
        title="技能"
        subtitle="给 Agent 的领域操作指引。"
        description="正文用 SKILL.md 格式，对齐官方 AgentScope。"
        actions={
          <>
            <button type="button" className="btn btn-ghost" onClick={() => void load()} disabled={loading}>
              <RefreshCw className={loading ? 'size-4 animate-spin' : 'size-4'} aria-hidden="true" />
              刷新
            </button>
            {canManage ? (
              <button type="button" className="btn btn-primary" onClick={() => void openEditor(null)}>
                <Plus className="size-4" aria-hidden="true" />
                新建技能
              </button>
            ) : null}
          </>
        }
      />

      {error ? <div className="mb-4"><ErrorNotice message={error} onRetry={() => void load()} /></div> : null}

      {canManage ? (
        <Panel
          className="mb-5"
          title={
            <span className="flex items-center gap-2">
              <Wand2 className="text-primary size-4" aria-hidden="true" />
              触发规则
            </span>
          }
          extra={<span className="text-muted-foreground text-xs whitespace-nowrap">共 {triggers.length} 条</span>}
        >
          <p className="text-muted-foreground mb-3 text-xs">
            用户消息里命中关键词 ⇒ 自动启用对应技能。
            <strong className="text-foreground">「带正文」</strong>直接把技能正文拼进系统提示（确定性强，但要防误命中）；
            <strong className="text-foreground">「只推荐」</strong>只把技能名与用途推荐给模型，由它自己决定要不要取正文（更安全）。
          </p>
          <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-end">
            <div className="field mb-0 sm:w-64">
              <label className="field-label" htmlFor="trigger-skill">技能</label>
              <Select
                id="trigger-skill"
                value={triggerSkillId}
                onChange={(event) => setTriggerSkillId(event.target.value)}
                aria-label="触发规则的技能"
              >
                <option value="">选择技能</option>
                {skills.map((skill) => (
                  <option key={skill.id} value={skill.id}>{skill.name}</option>
                ))}
              </Select>
            </div>
            <div className="field mb-0 sm:flex-1">
              <label className="field-label" htmlFor="trigger-keywords">关键词（逗号分隔）</label>
              <Input
                id="trigger-keywords"
                value={triggerKeywords}
                onChange={(event) => setTriggerKeywords(event.target.value)}
                placeholder="年假, 休假"
                aria-label="触发规则的关键词"
              />
            </div>
            <div className="field mb-0 sm:w-40">
              <label className="field-label" htmlFor="trigger-mode">启用方式</label>
              <Select
                id="trigger-mode"
                value={triggerMode}
                onChange={(event) => setTriggerMode(event.target.value as 'body' | 'recommend')}
                aria-label="触发规则的启用方式"
              >
                <option value="recommend">只推荐</option>
                <option value="body">带正文</option>
              </Select>
            </div>
            <button type="button" className="btn btn-primary" disabled={triggerBusy || !triggerSkillId || triggerKeywords.trim().length === 0} onClick={() => void addTrigger()}>
              添加规则
            </button>
          </div>
          {triggers.length === 0 ? (
            <EmptyState text="还没有触发规则" hint="不配规则时，模型仍可自行用 skill.read 取技能正文。" />
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th>技能</th><th>关键词</th><th>启用方式</th><th>命中</th><th className="text-end">操作</th></tr></thead>
                <tbody>
                  {triggers.map((rule) => (
                    <tr key={rule.id}>
                      <td className="font-medium">{skills.find((item) => item.id === rule.skillId)?.name ?? rule.skillId}</td>
                      <td className="td-desc">{rule.keywords.join('、')}</td>
                      <td>
                        <Badge tone={rule.mode === 'body' ? 'warning' : 'neutral'}>
                          {rule.mode === 'body' ? '带正文' : '只推荐'}
                        </Badge>
                      </td>
                      <td className="td-nowrap">
                        {rule.hitCount > 0 ? (
                          <span className="text-xs">
                            {rule.hitCount} 次
                            {rule.lastHitAt ? (
                              <span className="text-muted-foreground"> · 最近 {rule.lastHitAt.slice(0, 10)}</span>
                            ) : null}
                          </span>
                        ) : (
                          <span className="text-muted-foreground text-xs">未命中</span>
                        )}
                      </td>
                      <td className="text-end">
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm min-h-6 text-destructive hover:text-destructive"
                          title="删除规则"
                          aria-label={`删除规则 ${rule.id}`}
                          disabled={triggerBusy}
                          onClick={() => void removeTrigger(rule.id)}
                        >
                          <Trash2 className="size-3.5" aria-hidden="true" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      ) : null}

      <Panel
        title={
          <span className="flex items-center gap-2">
            <BookOpenCheck className="text-primary size-4" aria-hidden="true" />
            技能列表
          </span>
        }
        extra={<span className="text-muted-foreground text-xs whitespace-nowrap">共 {pagination.total} 个</span>}
      >
        <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
          <SearchInput
            containerClassName="flex-1 sm:min-w-52"
            value={q}
            onChange={(event) => { setQ(event.target.value); setPage(1); }}
            placeholder="搜索名称或描述"
            aria-label="技能关键字过滤"
          />
          {canManage ? (
            <Select
              className="sm:w-32"
              value={statusFilter}
              onChange={(event) => { setStatusFilter(event.target.value); setPage(1); }}
              aria-label="按状态过滤"
            >
              <option value="">全部状态</option>
              <option value="published">已发布</option>
              <option value="draft">草稿</option>
              <option value="archived">已归档</option>
            </Select>
          ) : null}
          {hasFilters ? (
            <button type="button" className="btn btn-ghost" onClick={resetFilters}>重置</button>
          ) : null}
        </div>

        {loading ? <Loading text="技能列表加载中…" /> : null}

        {!loading && !error ? (
          skills.length === 0 ? (
            <EmptyState
              text={hasFilters ? '没有符合筛选条件的技能' : '还没有技能'}
              hint={hasFilters
                ? '尝试重置筛选条件。'
                : '技能是给 Agent 的领域操作指引：一段指引 + 可选的工具白名单。发布后即出现在对话的技能目录里。'}
            />
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>名称</th>
                    <th>状态</th>
                    <th>作用域</th>
                    <th>版本</th>
                    <th>描述</th>
                    <th className="text-end">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {skills.map((skill) => (
                    <tr key={skill.id}>
                      <td>
                        <span className="inline-flex min-h-6 items-center truncate text-sm font-medium">
                          {skill.name}
                        </span>
                        <span className="text-muted-foreground block text-xs">
                          {skill.appIds && skill.appIds.length > 0
                            ? `应用：${skill.appIds.join('、')}`
                            : '应用：全局可见'}
                        </span>
                      </td>
                      <td>
                        <Badge tone={skillStatusTone(skill.status)}>
                          {skillStatusLabel(skill.status)}
                        </Badge>
                      </td>
                      <td>
                        <Badge tone={skill.scope === 'platform' ? 'primary' : 'neutral'}>
                          {skill.scope === 'platform' ? '平台级' : '租户级'}
                        </Badge>
                      </td>
                      <td className="td-nowrap">v{skill.version}</td>
                      <td className="text-muted-foreground max-w-md truncate">{skill.description}</td>
                      <td>
                        {/* 行内是**纯图标**按钮：图标 14px + py-1 8px = 22px，差 2px 到不了触控下限，
                            补 `min-h-6`（24px）—— 与资料空间 / 用户 / 模型 / 知识库页同一口径。
                            可访问名放在 `aria-label` 上（脚本按角色+名字定位，不要改回可见文字）。 */}
                        <div className="flex flex-wrap items-center justify-end gap-1">
                          {canManage ? (
                            <>
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm min-h-6"
                                title="编辑技能"
                                aria-label="编辑"
                                onClick={() => void openEditor(skill.id)}
                              >
                                <Pencil className="size-3.5" aria-hidden="true" />
                              </button>
                              {/* 按状态只摆**可用**的操作：已发布的只能下线，草稿/已归档的只能发布 ——
                                  两个按钮同时摆出来，等于让用户点一个必然报错的按钮。 */}
                              {skill.status !== 'published' ? (
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-sm min-h-6"
                                  title="发布技能"
                                  aria-label="发布"
                                  disabled={busy === skill.id}
                                  onClick={() => void act(skill.id, () => publishSkill(skill.id), '技能已发布')}
                                >
                                  <Power className="size-3.5" aria-hidden="true" />
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-sm min-h-6"
                                  title="下线技能"
                                  aria-label="下线"
                                  disabled={busy === skill.id}
                                  onClick={() => void act(skill.id, () => archiveSkill(skill.id), '技能已下线')}
                                >
                                  <PowerOff className="size-3.5" aria-hidden="true" />
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm min-h-6 text-destructive hover:text-destructive"
                                title="删除技能"
                                aria-label="删除"
                                disabled={busy === skill.id}
                                onClick={() => setDeleting(skill)}
                              >
                                <Trash2 className="size-3.5" aria-hidden="true" />
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm min-h-6"
                              title="查看技能"
                              aria-label="查看"
                              onClick={() => void view(skill.id)}
                            >
                              <BookOpenCheck className="size-3.5" aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : null}

        <Pagination
          page={page}
          pageSize={pageSize}
          total={pagination.total}
          onPageChange={setPage}
          onPageSizeChange={(value) => { setPageSize(value); setPage(1); }}
          disabled={busy !== null}
          label="技能列表分页"
        />
      </Panel>

      {viewer ? (
        <SkillViewer detail={viewer} onClose={() => setViewer(null)} />
      ) : null}

      {editor ? (
        <SkillEditor
          detail={editor.detail}
          onClose={() => setEditor(null)}
          onSaved={async () => {
            setEditor(null);
            await load();
          }}
          onUnauthorized={onUnauthorized}
        />
      ) : null}

      {deleting ? (
        <Dialog open onOpenChange={(open) => { if (!open) setDeleting(null); }}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>删除技能</DialogTitle>
              <DialogDescription>
                确认删除「{deleting.name}」？该动作会记入审计，且不可撤销。
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setDeleting(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => void act(deleting.id, () => deleteSkill(deleting.id), '技能已删除').then(() => setDeleting(null))}
              >
                确认删除
              </button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </PageShell>
  );
}

/** 只读技能详情（普通用户用）：看得到名称、描述、正文与工具白名单，但改不了。 */
function SkillViewer({ detail, onClose }: { detail: SkillDetail; onClose: () => void }) {
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>{detail.name}</DialogTitle>
          <DialogDescription>
            {detail.description}（v{detail.version} · {detail.scope === 'platform' ? '平台级' : '租户级'}
            {detail.publishedAt ? ` · 发布于 ${detail.publishedAt.slice(0, 10)}` : ''}）
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3">
          <div className="text-muted-foreground text-xs">
            应用绑定：{detail.appIds && detail.appIds.length > 0 ? detail.appIds.join('、') : '全局可见（不限应用）'}
          </div>
          {detail.allowedTools.length ? (
            <div className="text-muted-foreground text-xs">
              可用工具：{detail.allowedTools.join('、')}
            </div>
          ) : null}
          <pre className="bg-muted/30 max-h-96 overflow-auto whitespace-pre-wrap rounded-md border border-border p-3 text-xs">
            {detail.bodyMd.trim()}
          </pre>
        </div>

        <DialogFooter>
          <button type="button" className="btn btn-ghost" onClick={onClose}>关闭</button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** 技能编辑器：名称 / 描述 / 正文（SKILL.md 原文可粘贴导入）。 */
function SkillEditor({
  detail,
  onClose,
  onSaved,
  onUnauthorized,
}: {
  detail: SkillDetail | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
  onUnauthorized: () => void;
}) {
  const toast = useToast();
  const [name, setName] = useState(detail?.name ?? '');
  const [description, setDescription] = useState(detail?.description ?? '');
  const [bodyMd, setBodyMd] = useState(detail?.bodyMd ?? '');
  const [appIdsText, setAppIdsText] = useState((detail?.appIds ?? []).join('、'));
  const [saving, setSaving] = useState(false);

  /** 粘贴 SKILL.md 原文 → 解析 frontmatter（与官方格式一致）。 */
  const importDocument = useCallback((raw: string): void => {
    const text = raw.replace(/^\s+/, '');
    if (!/^---\r?\n/.test(text)) {
      setBodyMd(raw);
      toast.push('未识别到 frontmatter，正文已按原文导入', 'info');
      return;
    }
    const end = text.indexOf('\n---', 3);
    if (end < 0) {
      setBodyMd(raw);
      return;
    }
    const head = text.slice(text.indexOf('\n') + 1, end);
    const body = text.slice(end + 4).replace(/^\r?\n/, '');
    for (const line of head.split(/\r?\n/)) {
      const match = /^\s*([A-Za-z0-9_\-]+)\s*:\s*(.*)$/.exec(line);
      if (!match) continue;
      const key = match[1]!;
      const value = match[2]!.trim().replace(/^["']|["']$/g, '');
      if (key === 'name') setName(value);
      else if (key === 'description') setDescription(value);
    }
    setBodyMd(body);
    toast.push('已从 SKILL.md 导入名称、描述与正文', 'success');
  }, [toast]);

  const exportDocument = useCallback((): void => {
    const doc = ['---', `name: ${name}`, `description: ${description}`, '---', '', bodyMd.trim(), ''].join('\n');
    void navigator.clipboard?.writeText(doc);
    toast.push('SKILL.md 原文已复制到剪贴板', 'success');
  }, [bodyMd, description, name, toast]);

  const save = useCallback(async (): Promise<void> => {
    setSaving(true);
    try {
      const input: SkillInput = {
        name: name.trim(),
        description: description.trim(),
        bodyMd,
        appIds: parseAppIdInput(appIdsText),
      };
      if (detail) await updateSkill(detail.id, input);
      else await createSkill(input);
      toast.push(detail ? '技能已保存（已发布版本会生成新草稿）' : '技能已创建', 'success');
      await onSaved();
    } catch (err) {
      toast.push(errorMessage(err), 'error');
      if (err instanceof ApiError && err.status === 401) onUnauthorized();
    } finally {
      setSaving(false);
    }
  }, [appIdsText, bodyMd, description, detail, name, onSaved, onUnauthorized, toast]);

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>{detail ? '编辑技能' : '新建技能'}</DialogTitle>
          <DialogDescription>
            技能正文用 SKILL.md 格式（frontmatter + Markdown）。发布后才会进入对话的技能目录。
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted-foreground">名称（模型看到的技能名）</span>
            <Input value={name} maxLength={64} onChange={(event) => setName(event.target.value)} />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted-foreground">描述（决定模型会不会用到它，≤200 字）</span>
            <Textarea rows={3} value={description} maxLength={200} onChange={(event) => setDescription(event.target.value)} />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted-foreground">应用绑定（可选；逗号分隔应用 ID，留空 = 所有应用可见）</span>
            <Input
              value={appIdsText}
              onChange={(event) => setAppIdsText(event.target.value)}
              placeholder="例如 app-finance、app-hr"
              aria-label="技能的应用绑定"
            />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted-foreground">正文（Markdown）</span>
            <Textarea rows={12} className="font-mono text-xs" value={bodyMd} onChange={(event) => setBodyMd(event.target.value)} />
          </label>
          <div className="text-muted-foreground flex items-center gap-2 text-xs">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                const raw = window.prompt('粘贴 SKILL.md 原文（frontmatter + 正文）');
                if (raw) importDocument(raw);
              }}
            >
              <Upload className="size-3.5" aria-hidden="true" />
              导入 SKILL.md
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={exportDocument}>
              <Download className="size-3.5" aria-hidden="true" />
              导出 SKILL.md
            </button>
            {detail ? <span>当前版本 v{detail.version}（{detail.versions.length} 个版本）</span> : null}
          </div>
        </div>

        <DialogFooter>
          <button type="button" className="btn btn-ghost" onClick={onClose}>取消</button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={saving || !name.trim() || !description.trim()}
            onClick={() => void save()}
          >
            {saving ? '保存中…' : '保存草稿'}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
