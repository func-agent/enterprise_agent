import { useCallback, useEffect, useMemo, useState } from 'react';
import { BookOpenCheck, Download, Pencil, Plus, Power, Trash2, Upload } from 'lucide-react';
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
  ForbiddenNotice,
  Loading,
  PageHead,
  PageShell,
  Panel,
} from '../components/ui';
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

/**
 * **技能**页 —— 平台管理员维护「做法卡」。
 *
 * 正文用 **SKILL.md 格式**（frontmatter + Markdown），与官方 AgentScope 的 Skills
 * 契约一致（见 `docs/agentscope-comparison.md`）：将来导出成目录即可直接喂给官方实现。
 * 运行期只做**显示**：技能目录会进对话的系统提示（模型看得到名称与描述），
 * 但正文取不到（自动加载本期不开）。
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
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [q, setQ] = useState('');
  const [editor, setEditor] = useState<{ id: string | null; detail: SkillDetail | null } | null>(null);
  const [viewer, setViewer] = useState<SkillDetail | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<SkillSummary | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      setSkills(await listSkills({ q: q.trim() || undefined }));
      setForbidden(false);
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) {
        setForbidden(true);
      } else {
        setError(errorMessage(err));
      }
      if (err instanceof ApiError && err.status === 401) onUnauthorized();
    } finally {
      setLoading(false);
    }
  }, [onUnauthorized, q]);

  useEffect(() => {
    void load();
  }, [load]);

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

  if (forbidden) {
    return (
      <PageShell>
        <PageHead title="技能" description="做法卡：给 Agent 的领域操作指引" />
        <ForbiddenNotice message="技能管理仅平台管理员可用" />
      </PageShell>
    );
  }

  return (
    <PageShell>
      <PageHead
        title="技能"
        description="做法卡：给 Agent 的领域操作指引（正文用 SKILL.md 格式，对齐官方 AgentScope）"
        actions={canManage ? (
          <button
            type="button"
            className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-accent"
            onClick={() => void openEditor(null)}
          >
            <Plus className="h-4 w-4" />
            新建技能
          </button>
        ) : undefined}
      />

      {error ? <ErrorNotice message={error} /> : null}

      <Panel
        title="技能列表"
        bodyClassName="p-0"
        extra={(
          <input
            className="h-8 rounded-md border border-border bg-background px-2 text-sm"
            placeholder="按名称/描述搜索"
            value={q}
            onChange={(event) => setQ(event.target.value)}
          />
        )}
      >
        {loading ? <Loading /> : null}
        {!loading && skills.length === 0 ? (
          <EmptyState
            text="还没有技能"
            hint="技能是给 Agent 的「做法卡」：一段领域指引 + 可选的工具白名单。发布后即出现在对话的技能目录里。"
          />
        ) : null}
        {!loading && skills.length > 0 ? (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted-foreground">
                <th className="px-3 py-2 font-medium">名称</th>
                <th className="px-3 py-2 font-medium">作用域</th>
                <th className="px-3 py-2 font-medium">版本</th>
                <th className="px-3 py-2 font-medium">描述</th>
                <th className="px-3 py-2 font-medium">操作</th>
              </tr>
            </thead>
            <tbody>
              {skills.map((skill) => (
                <tr key={skill.id} className="border-b border-border/60 last:border-0">
                  <td className="px-3 py-2">
                    <div className="flex items-center gap-2">
                      <BookOpenCheck className="h-4 w-4 text-muted-foreground" />
                      <span className="font-medium">{skill.name}</span>
                    </div>
                  </td>
                  <td className="px-3 py-2">
                    <Badge tone={skill.scope === 'platform' ? 'primary' : 'neutral'}>
                      {skill.scope === 'platform' ? '平台级' : '租户级'}
                    </Badge>
                  </td>
                  <td className="px-3 py-2">v{skill.version}</td>
                  <td className="max-w-md truncate px-3 py-2 text-muted-foreground">{skill.description}</td>
                  <td className="px-3 py-2">
                    {canManage ? (
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs hover:bg-accent"
                          onClick={() => void openEditor(skill.id)}
                        >
                          <Pencil className="h-3 w-3" />
                          编辑
                        </button>
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs hover:bg-accent disabled:opacity-50"
                          disabled={busy === skill.id}
                          onClick={() => void act(skill.id, () => publishSkill(skill.id), '技能已发布')}
                        >
                          <Power className="h-3 w-3" />
                          发布
                        </button>
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs hover:bg-accent disabled:opacity-50"
                          disabled={busy === skill.id}
                          onClick={() => void act(skill.id, () => archiveSkill(skill.id), '技能已下线')}
                        >
                          下线
                        </button>
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-destructive hover:bg-accent"
                          onClick={() => setDeleting(skill)}
                        >
                          <Trash2 className="h-3 w-3" />
                          删除
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs hover:bg-accent"
                        onClick={() => void view(skill.id)}
                      >
                        <BookOpenCheck className="h-3 w-3" />
                        查看
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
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
                className="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-accent"
                onClick={() => setDeleting(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="rounded-md bg-destructive px-3 py-1.5 text-sm text-destructive-foreground"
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
          {detail.allowedTools.length ? (
            <div className="text-xs text-muted-foreground">
              可用工具：{detail.allowedTools.join('、')}
            </div>
          ) : null}
          <pre className="max-h-96 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-muted/30 p-3 text-xs">
            {detail.bodyMd.trim()}
          </pre>
        </div>

        <DialogFooter>
          <button
            type="button"
            className="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-accent"
            onClick={onClose}
          >
            关闭
          </button>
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
      const input: SkillInput = { name: name.trim(), description: description.trim(), bodyMd };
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
  }, [bodyMd, description, detail, name, onSaved, onUnauthorized, toast]);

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
            <input
              className="h-9 rounded-md border border-border bg-background px-2 text-sm"
              value={name}
              maxLength={64}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted-foreground">描述（决定模型会不会用到它，≤200 字）</span>
            <textarea
              className="min-h-16 rounded-md border border-border bg-background px-2 py-1 text-sm"
              value={description}
              maxLength={200}
              onChange={(event) => setDescription(event.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted-foreground">正文（Markdown）</span>
            <textarea
              className="min-h-64 rounded-md border border-border bg-background px-2 py-1 font-mono text-xs"
              value={bodyMd}
              onChange={(event) => setBodyMd(event.target.value)}
            />
          </label>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <button
              type="button"
              className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 hover:bg-accent"
              onClick={() => {
                const raw = window.prompt('粘贴 SKILL.md 原文（frontmatter + 正文）');
                if (raw) importDocument(raw);
              }}
            >
              <Upload className="h-3 w-3" />
              导入 SKILL.md
            </button>
            <button
              type="button"
              className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 hover:bg-accent"
              onClick={exportDocument}
            >
              <Download className="h-3 w-3" />
              导出 SKILL.md
            </button>
            {detail ? (
              <span>当前版本 v{detail.version}（{detail.versions.length} 个版本）</span>
            ) : null}
          </div>
        </div>

        <DialogFooter>
          <button
            type="button"
            className="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-accent"
            onClick={onClose}
          >
            取消
          </button>
          <button
            type="button"
            className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-50"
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
