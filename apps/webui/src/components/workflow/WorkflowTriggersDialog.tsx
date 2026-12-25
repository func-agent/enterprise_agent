/**
 * 工作流触发器管理对话框（定时 cron / Webhook）。
 *
 * 权限口径与服务端一致：只有工作流属主或管理员能管理（后端 `workflowForTrigger` 校验），
 * 这里由父组件决定是否显示入口。
 * Webhook 私钥**只在创建 / 轮换时返回一次**（服务端只存公钥），所以必须在界面上
 * 明确提示「仅显示一次」并给出可复制的值，关掉对话框后无处再查。
 */
import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { CalendarClock, Plus, RefreshCw, Trash2, Webhook } from 'lucide-react';
import { ApiError, errorMessage } from '../../api';
import { useToast } from '../Toast';
import { AppSelector } from '../AppSelector';
import { listApps } from '../../api';
import { navigateWorkflow } from '../../workflow/router';
import { Badge, ErrorNotice, WarningNotice } from '../ui';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog';
import { Input } from '../ui/input';
import { Select } from '../ui/select';
import {
  createWorkflowTrigger,
  deleteWorkflowTrigger,
  fireWorkflowTrigger,
  listWorkflowTriggers,
  rotateWorkflowTriggerSecret,
  setWorkflowTriggerEnabled,
  type WorkflowTrigger,
  type WorkflowTriggerKind,
} from '../../workflow/api';

export function WorkflowTriggersDialog({
  open,
  workflowId,
  workflowName,
  onOpenChange,
  onUnauthorized,
}: {
  open: boolean;
  workflowId: string;
  workflowName: string;
  onOpenChange: (open: boolean) => void;
  onUnauthorized?: () => void;
}) {
  const toast = useToast();
  const [triggers, setTriggers] = useState<WorkflowTrigger[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [kind, setKind] = useState<WorkflowTriggerKind>('schedule');
  const [appOptions, setAppOptions] = useState<Array<{ id: string; name: string }>>([]);
  const [appId, setAppId] = useState('');
  const [cron, setCron] = useState('0 9 * * 1-5');
  const [timezone, setTimezone] = useState('UTC');
  const [enabled, setEnabled] = useState(true);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  /** Webhook 私钥只在创建/轮换时出现一次：关对话框即清空（不再展示） */
  const [revealed, setRevealed] = useState<{ triggerId: string; secret: string; webhookPath?: string } | null>(null);

  const handleError = useCallback((err: unknown): void => {
    if (err instanceof ApiError && err.status === 401) onUnauthorized?.();
    setError(errorMessage(err));
  }, [onUnauthorized]);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      setTriggers(await listWorkflowTriggers(workflowId));
    } catch (err) {
      handleError(err);
    } finally {
      setLoading(false);
    }
  }, [workflowId, handleError]);

  useEffect(() => {
    if (!open) {
      setRevealed(null);
      setPendingDeleteId(null);
      return;
    }
    void load();
    void listApps()
      .then((apps) => setAppOptions(apps))
      .catch(() => setAppOptions([]));
  }, [open, load]);

  const add = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (kind === 'schedule' && cron.trim().split(/\s+/).length < 5) {
      setError('cron 表达式不完整（至少 5 段：分 时 日 月 周）');
      return;
    }
    setBusy('create');
    setError(null);
    try {
      const created = await createWorkflowTrigger({
        workflowId,
        kind,
        enabled,
        config: {
          ...(kind === 'schedule' ? { cron: cron.trim(), timezone: timezone.trim() || 'UTC' } : {}),
          ...(appId ? { appId } : {}),
        },
      });
      if (created.secret) {
        setRevealed({ triggerId: created.id, secret: created.secret, webhookPath: created.webhookPath });
      }
      toast.push(kind === 'schedule' ? '定时触发器已创建' : 'Webhook 触发器已创建', 'success');
      await load();
    } catch (err) {
      handleError(err);
    } finally {
      setBusy(null);
    }
  };

  const toggle = async (trigger: WorkflowTrigger): Promise<void> => {
    setBusy(trigger.id);
    setError(null);
    try {
      await setWorkflowTriggerEnabled(trigger.id, !trigger.enabled);
      await load();
    } catch (err) {
      handleError(err);
    } finally {
      setBusy(null);
    }
  };

  const fire = async (trigger: WorkflowTrigger): Promise<void> => {
    setBusy(trigger.id);
    setError(null);
    try {
      const result = await fireWorkflowTrigger(trigger.id);
      toast.push('已发起手动触发', 'success');
      if (result.runId) {
        onOpenChange(false);
        navigateWorkflow({ kind: 'run', workflowId: trigger.workflowId, runId: result.runId });
        return;
      }
      // worker 晚几秒才落 run：继续轮询列表里的 lastRunId（最多 ~20s）再跳详情
      for (let attempt = 0; attempt < 40; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        const rows = await listWorkflowTriggers(trigger.workflowId).catch(() => []);
        const latestRunId = rows.find((item) => item.id === trigger.id)?.lastRunId;
        if (latestRunId) {
          onOpenChange(false);
          navigateWorkflow({ kind: 'run', workflowId: trigger.workflowId, runId: latestRunId });
          return;
        }
      }
      await load();
    } catch (err) {
      handleError(err);
    } finally {
      setBusy(null);
    }
  };

  const rotate = async (trigger: WorkflowTrigger): Promise<void> => {
    setBusy(trigger.id);
    setError(null);
    try {
      const next = await rotateWorkflowTriggerSecret(trigger.id);
      if (next.secret) setRevealed({ triggerId: trigger.id, secret: next.secret });
      toast.push('Webhook 密钥已轮换（旧密钥立刻失效）', 'success');
      await load();
    } catch (err) {
      handleError(err);
    } finally {
      setBusy(null);
    }
  };

  const remove = async (trigger: WorkflowTrigger): Promise<void> => {
    setBusy(trigger.id);
    setError(null);
    try {
      await deleteWorkflowTrigger(trigger.id);
      if (revealed?.triggerId === trigger.id) setRevealed(null);
      setPendingDeleteId(null);
      toast.push('触发器已删除', 'success');
      await load();
    } catch (err) {
      handleError(err);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>触发器 · {workflowName}</DialogTitle>
          <DialogDescription>
            定时（cron）与 Webhook 触发：到点或收到签名回调时启动已发布版本。启用/停用与删除即时生效。
          </DialogDescription>
        </DialogHeader>

        {error ? <ErrorNotice message={error} /> : null}
        {revealed ? (
          <WarningNotice
            title="Webhook 私钥仅显示这一次"
            message="请立即复制保存：服务端只存公钥，关闭本对话框后无法再查看私钥。"
          >
            <p className="break-all font-mono text-xs">私钥：{revealed.secret}</p>
            {revealed.webhookPath ? (
              <p className="break-all font-mono text-xs">回调路径：{revealed.webhookPath}</p>
            ) : null}
          </WarningNotice>
        ) : null}

        <form className="flex flex-wrap items-end gap-3" onSubmit={(event) => void add(event)}>
          <div className="field mb-0 w-36">
            <label className="field-label" htmlFor="trigger-kind">类型</label>
            <Select
              id="trigger-kind"
              value={kind}
              onChange={(event) => setKind(event.target.value as WorkflowTriggerKind)}
              aria-label="触发器类型"
            >
              <option value="schedule">定时（cron）</option>
              <option value="webhook">Webhook</option>
            </Select>
          </div>
          {kind === 'schedule' ? (
            <>
              <div className="field mb-0 min-w-48 flex-1">
                <label className="field-label" htmlFor="trigger-cron">cron（分 时 日 月 周）</label>
                <Input
                  id="trigger-cron"
                  value={cron}
                  onChange={(event) => setCron(event.target.value)}
                  aria-label="cron 表达式"
                  placeholder="0 9 * * 1-5"
                />
              </div>
              <div className="field mb-0 w-32">
                <label className="field-label" htmlFor="trigger-tz">时区</label>
                <Input
                  id="trigger-tz"
                  value={timezone}
                  onChange={(event) => setTimezone(event.target.value)}
                  aria-label="时区"
                  placeholder="UTC"
                />
              </div>
            </>
          ) : (
            <p className="text-muted-foreground mb-2 flex-1 text-xs">
              创建后会返回一次性私钥与回调路径，调用方用私钥对请求签名。
            </p>
          )}
          <div className="field mb-0">
            <span className="field-label">应用上下文（可选）</span>
            <AppSelector
              apps={appOptions}
              value={appId}
              loading={false}
              onChange={setAppId}
              ariaLabel="触发器应用上下文"
              title="触发器拉起的运行按该 appId 过滤节点技能"
            />
          </div>
          <label className="flex min-h-8 items-center gap-1.5 text-xs">
            <input type="checkbox" className="accent-primary" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
            创建后启用
          </label>
          <button type="submit" className="btn btn-primary" disabled={busy !== null}>
            <Plus className="size-4" aria-hidden="true" />
            {busy === 'create' ? '创建中…' : '添加触发器'}
          </button>
        </form>

        <div className="border-border max-h-72 overflow-y-auto rounded-lg border">
          {loading && triggers.length === 0 ? (
            <p className="text-muted-foreground p-3 text-xs">正在加载触发器…</p>
          ) : triggers.length === 0 ? (
            <p className="text-muted-foreground p-3 text-xs">还没有触发器：工作流只能手动发起。</p>
          ) : (
            <ul className="divide-border divide-y">
              {triggers.map((trigger) => {
                const cronText = trigger.kind === 'schedule'
                  ? `${String(trigger.config.cron ?? '')} · ${String(trigger.config.timezone ?? 'UTC')}`
                  : `/api/workflow-hooks/${trigger.id}`;
                const scheduleInfo = trigger.kind === 'schedule' && (trigger.nextRunAt || trigger.lastTriggeredAt)
                  ? [
                    trigger.nextRunAt ? `下次触发：${new Date(trigger.nextRunAt).toLocaleString('zh-CN', { hour12: false })}` : '',
                    trigger.lastTriggeredAt ? `最近触发：${new Date(trigger.lastTriggeredAt).toLocaleString('zh-CN', { hour12: false })}` : '',
                  ].filter(Boolean).join(' · ')
                  : '';
                const lastRunInfo = trigger.lastRunId
                  ? `最近运行：${trigger.lastRunStatus ?? 'unknown'}${trigger.lastRunAt ? `（${new Date(trigger.lastRunAt).toLocaleString('zh-CN', { hour12: false })}）` : ''}`
                  : '';
                return (
                  <li key={trigger.id} className="flex flex-wrap items-start gap-3 p-3">
                    <span className="bg-primary/10 text-primary mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md">
                      {trigger.kind === 'schedule'
                        ? <CalendarClock className="size-3.5" aria-hidden="true" />
                        : <Webhook className="size-3.5" aria-hidden="true" />}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium">{trigger.kind === 'schedule' ? '定时' : 'Webhook'}</span>
                        <Badge tone={trigger.enabled ? 'success' : 'neutral'}>{trigger.enabled ? '已启用' : '已停用'}</Badge>
                      </div>
                      <p className="text-muted-foreground mt-0.5 break-all text-xs">{cronText}</p>
                      {scheduleInfo ? (
                        <p className="text-muted-foreground mt-0.5 break-all text-xs">{scheduleInfo}</p>
                      ) : null}
                      {lastRunInfo ? (
                        <p className="text-muted-foreground mt-0.5 flex flex-wrap items-center gap-1.5 text-xs">
                          <span>{lastRunInfo}</span>
                          <button
                            type="button"
                            className="text-primary underline-offset-2 hover:underline"
                            onClick={() => {
                              onOpenChange(false);
                              navigateWorkflow({ kind: 'run', workflowId: trigger.workflowId, runId: trigger.lastRunId! });
                            }}
                          >
                            查看运行
                          </button>
                        </p>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm min-h-6"
                        title={trigger.enabled ? '立即触发一次' : '停用中，先启用再触发'}
                        disabled={busy === trigger.id || !trigger.enabled}
                        onClick={() => void fire(trigger)}
                      >
                        立即触发
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm min-h-6"
                        disabled={busy === trigger.id}
                        onClick={() => void toggle(trigger)}
                      >
                        {trigger.enabled ? '停用' : '启用'}
                      </button>
                      {trigger.kind === 'webhook' ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm min-h-6"
                          title="轮换密钥（旧私钥立刻失效）"
                          aria-label={`轮换密钥：${trigger.id}`}
                          disabled={busy === trigger.id}
                          onClick={() => void rotate(trigger)}
                        >
                          <RefreshCw className="size-3.5" aria-hidden="true" />
                        </button>
                      ) : null}
                      {pendingDeleteId === trigger.id ? (
                        <>
                          <button
                            type="button"
                            className="btn btn-danger btn-sm min-h-6"
                            disabled={busy === trigger.id}
                            onClick={() => void remove(trigger)}
                          >
                            确认删除
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm min-h-6"
                            onClick={() => setPendingDeleteId(null)}
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm min-h-6 text-destructive"
                          title="删除触发器"
                          aria-label={`删除触发器：${trigger.id}`}
                          disabled={busy === trigger.id}
                          onClick={() => setPendingDeleteId(trigger.id)}
                        >
                          <Trash2 className="size-3.5" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <DialogFooter>
          <button type="button" className="btn btn-ghost" onClick={() => onOpenChange(false)}>关闭</button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
