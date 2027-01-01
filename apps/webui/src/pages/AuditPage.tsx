/**
 * 审计与 Trace —— 审计事件明细（可展开 detail）与调用链摘要。
 *
 * 列表走游标分页（后端 keyset，见 GET /v1/admin/audit）：过滤条件全部下推到服务端，
 * 翻页只带游标 —— 事件再多也能翻到底，不会像固定条数那样「第 201 条以后永远看不到」。
 */
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { Download, RefreshCw } from 'lucide-react';
import {
  ApiError,
  downloadAuditCsv,
  downloadTracesCsv,
  errorMessage,
  fetchAuditPage,
  fetchStorageMaintenance,
  fetchStorageOrphans,
  fetchTracePage,
  purgeStorageOrphans,
  resetStorageMaintenanceSettings,
  runStorageOrphanGc,
  updateStorageMaintenanceSettings,
  type AuditQuery,
  type MaintenanceStatusSnapshot,
  type OrphanGcMode,
  type OrphanGcRunResult,
  type StorageOrphanPurgeResult,
  type StorageOrphanScan,
} from '../api';
import type { AuditEvent, Identity, TraceRecord } from '../types';
import { auditStatusLabel, formatDateTime, formatTokens, formatUsd, localDateTimeToIso, prettyJson } from '../format';
import {
  Badge,
  CursorPagination,
  DetailGrid,
  EmptyState,
  ErrorNotice,
  JsonBlock,
  Loading,
  PageHead,
  PageShell,
  PageTabPanel,
  PageTabs,
  Panel,
  Segmented,
  WarningNotice,
} from '../components/ui';
import { TraceChainDialog } from '../components/ApprovalCard';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../components/ui/dialog';
import { useToast } from '../components/Toast';
import { displayUserName, useUserNames } from '../useUserNames';
import { Input } from '../components/ui/input';
import { Select } from '../components/ui/select';

type KindFilter = 'all' | 'llm' | 'tool' | 'admin' | 'library';
type StatusFilter = 'all' | 'ok' | 'error' | 'blocked';

const KINDS: { key: KindFilter; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'llm', label: '模型调用' },
  { key: 'tool', label: '工具调用' },
  { key: 'admin', label: '管理操作' },
  { key: 'library', label: '资料空间' },
];

/** 审计事件类型的中文标签 —— 新增 kind 时别忘了在这里登记。 */
const AUDIT_KIND_LABEL: Record<string, string> = {
  llm: '模型调用',
  tool: '工具调用',
  admin: '管理操作',
  auth: '身份',
  library: '资料空间',
};

const STATUSES: { key: StatusFilter; label: string }[] = [
  { key: 'all', label: '全部状态' },
  { key: 'ok', label: '成功' },
  { key: 'error', label: '失败' },
  { key: 'blocked', label: '已拦截' },
];

const STATUS_TONE: Record<string, 'success' | 'error' | 'warning'> = {
  ok: 'success',
  error: 'error',
  blocked: 'warning',
};

/** 默认单页条数（可在共享分页控件中切换 10 / 20 / 50） */
const DEFAULT_PAGE_SIZE = 10;

/** 预算 scope → 中文（见 4.3 预算与配额三级体系） */
const SCOPE_LABEL: Record<string, string> = {
  platform: '平台级',
  tenant: '租户级',
  app: '应用级',
};

/** 预算 action → 中文 */
const ACTION_LABEL: Record<string, string> = {
  alert: '仅告警',
  throttle: '限流',
  circuit_break: '熔断',
  none: '不处置',
};

/**
 * 时间框文本 → ISO（UTC）。
 *
 * 解析规则收在 `format.ts` 的 `localDateTimeToIso`（与时间框声明的 pattern 一致）。
 * 空值 / 非法值都返回 undefined（= 没有这个条件）—— 所以调用方必须把
 * 「非法」这件事显式告诉用户，不能让它悄悄变成「不过滤」。
 */
const toIso = localDateTimeToIso;

/**
 * 把后端写进审计 detail 的结构化原因翻译成人话。
 *
 * 后端已经把「为什么失败」结构化了：
 *   - 策略拒绝 → detail.matchedPolicies（命中了哪几条策略）
 *   - 预算拒绝 → detail.scope + detail.action（哪个范围触发了什么处置）
 *   - 护栏拦截 → event.reason（拦截原因）+ detail.injectionSignals（注入特征）
 * 之前这里只展开原始 JSON，运维看不懂，这里补成人话说明。
 */
function explainEvent(event: AuditEvent): { title: string; lines: string[] } | null {
  const detail = event.detail ?? {};
  const lines: string[] = [];
  let title = '';

  const matched = detail.matchedPolicies;
  if (Array.isArray(matched) && matched.length > 0) {
    title = '策略拒绝';
    lines.push(`命中策略：${matched.map((item) => String(item)).join('、')}`);
  }

  const scope = detail.scope;
  const action = detail.action;
  if (typeof scope === 'string' && typeof action === 'string') {
    title = title || '预算 / 配额拦截';
    lines.push(`触发范围：${SCOPE_LABEL[scope] ?? scope}（${scope}）`);
    lines.push(`处置动作：${ACTION_LABEL[action] ?? action}（${action}）`);
  }

  const signals = detail.injectionSignals;
  if (signals !== undefined && signals !== null) {
    title = title || '护栏拦截';
    if (Array.isArray(signals)) {
      const items = signals.map((item) => {
        if (!item || typeof item !== 'object') return String(item);
        const record = item as Record<string, unknown>;
        const rule = typeof record.rule === 'string' ? record.rule : '';
        const matched = typeof record.matched === 'string' ? record.matched : '';
        return rule && matched ? `${rule}（命中「${matched}」）` : rule || matched || JSON.stringify(record);
      });
      lines.push(`注入特征：${items.join('、')}`);
    } else {
      lines.push(`注入特征：${String(signals)}`);
    }
  }

  if (event.reason) lines.push(`原因：${event.reason}`);
  if (lines.length === 0) return null;

  if (!title) {
    // 兜底：护栏类拦截的原因文本里带「出网 / 注入 / 闭环 / 护栏」字样
    title =
      event.status === 'error'
        ? '调用失败'
        : /护栏|注入|出网|闭环/.test(event.reason ?? '')
          ? '护栏拦截'
          : '被拦截';
  }
  return { title, lines };
}

export function AuditPage({ identity, onUnauthorized }: { identity: Identity; onUnauthorized: () => void }) {
  const [activeTab, setActiveTab] = useState<'events' | 'traces' | 'orphans'>('events');
  const [kind, setKind] = useState<KindFilter>('all');
  const [status, setStatus] = useState<StatusFilter>('all');
  const [userId, setUserId] = useState('');
  const [tool, setTool] = useState('');
  const [model, setModel] = useState('');
  const [appId, setAppId] = useState('');
  const [reason, setReason] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');

  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [eventsPageSize, setEventsPageSize] = useState(DEFAULT_PAGE_SIZE);
  const [eventsNextCursor, setEventsNextCursor] = useState<string | null>(null);
  /** 游标栈：eventCursors[i] 是第 i 页使用的游标（首页为 null），用于「上一页」回退 */
  const [eventCursors, setEventCursors] = useState<(string | null)[]>([null]);
  const [eventsPageIndex, setEventsPageIndex] = useState(0);

  const [traces, setTraces] = useState<TraceRecord[]>([]);
  const [tracePageSize, setTracePageSize] = useState(DEFAULT_PAGE_SIZE);
  const [tracesNextCursor, setTracesNextCursor] = useState<string | null>(null);
  /** Trace 游标栈：traceCursors[i] 是第 i 页使用的游标（首页为 null） */
  const [traceCursors, setTraceCursors] = useState<(string | null)[]>([null]);
  const [tracesPageIndex, setTracesPageIndex] = useState(0);
  const [loading, setLoading] = useState(true);
  const [tracesLoading, setTracesLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tracesError, setTracesError] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [traceId, setTraceId] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [traceExporting, setTraceExporting] = useState(false);
  const [traceExportError, setTraceExportError] = useState<string | null>(null);

  // —— 对象存储孤儿巡检（仅平台管理员）——
  const [orphanScan, setOrphanScan] = useState<StorageOrphanScan | null>(null);
  const [orphanPreview, setOrphanPreview] = useState<StorageOrphanPurgeResult | null>(null);
  const [orphanResult, setOrphanResult] = useState<StorageOrphanPurgeResult | null>(null);
  const [orphanError, setOrphanError] = useState<string | null>(null);
  const [orphanBusy, setOrphanBusy] = useState<'scan' | 'preview' | 'purge' | null>(null);
  const [maintenance, setMaintenance] = useState<MaintenanceStatusSnapshot | null>(null);
  const [settingsMode, setSettingsMode] = useState<OrphanGcMode>('off');
  const [settingsDays, setSettingsDays] = useState('0');
  const [settingsBusy, setSettingsBusy] = useState<'save' | 'reset' | 'run' | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [settingsConfirm, setSettingsConfirm] = useState<null | { kind: 'save'; mode: OrphanGcMode; days: number } | { kind: 'reset' } | { kind: 'run'; mode: OrphanGcMode }>(null);
  const [gcRunResult, setGcRunResult] = useState<OrphanGcRunResult | null>(null);
  const toast = useToast();
  const userNames = useUserNames([
    ...events.map((event) => event.userId),
    ...traces.map((trace) => trace.userId),
  ]);

  const cursor = eventCursors[eventsPageIndex] ?? null;
  const traceCursor = traceCursors[tracesPageIndex] ?? null;

  useEffect(() => {
    if (identity.role !== 'platform-admin') return;
    let cancelled = false;
    void fetchStorageMaintenance()
      .then((result) => { if (!cancelled) setMaintenance(result); })
      .catch(() => { /* 维护状态是可选观测，不阻塞审计主流程 */ });
    return () => { cancelled = true; };
  }, [identity.role]);

  useEffect(() => {
    setExportError(null);
  }, [from, to]);

  useEffect(() => {
    if (!maintenance) return;
    setSettingsMode(maintenance.orphanGc.mode);
    setSettingsDays(String(maintenance.trash.retentionDays));
  }, [maintenance]);

  /** 校验保留期输入并打开保存确认对话框。 */
  const openSettingsSave = (): void => {
    setSettingsError(null);
    const trimmed = settingsDays.trim();
    if (!/^\d+$/.test(trimmed)) {
      setSettingsError('回收站保留期必须是非负整数（0–3650 天）');
      return;
    }
    const days = Number(trimmed);
    if (!Number.isInteger(days) || days < 0 || days > 3650) {
      setSettingsError('回收站保留期必须在 0–3650 天之间');
      return;
    }
    setSettingsConfirm({ kind: 'save', mode: settingsMode, days });
  };

  const openGcRunConfirm = (): void => {
    if (!maintenance) return;
    setSettingsError(null);
    setSettingsConfirm({ kind: 'run', mode: maintenance.orphanGc.mode });
  };

  const openResetConfirm = (): void => {
    setSettingsError(null);
    setSettingsConfirm({ kind: 'reset' });
  };

  const confirmSettingsAction = async (): Promise<void> => {
    const action = settingsConfirm;
    if (!action) return;
    setSettingsBusy(action.kind);
    setSettingsError(null);
    try {
      if (action.kind === 'save') {
        const result = await updateStorageMaintenanceSettings({
          orphanGcMode: action.mode,
          trashRetentionDays: action.days,
        });
        setMaintenance(result);
        toast.push('存储维护开关已保存', 'success');
      } else if (action.kind === 'reset') {
        const result = await resetStorageMaintenanceSettings();
        setMaintenance(result);
        toast.push('已恢复配置默认', 'success');
      } else {
        const result = await runStorageOrphanGc(true);
        setGcRunResult(result);
        toast.push(`孤儿 GC 已运行（${result.mode}）：孤儿 ${result.orphanCount} 个，删除 ${result.deletedCount} 个`, 'success');
        setMaintenance(await fetchStorageMaintenance());
      }
      setSettingsConfirm(null);
    } catch (err) {
      setSettingsError(errorMessage(err));
    } finally {
      setSettingsBusy(null);
    }
  };

  /** 当前过滤条件 —— 列表与导出共用同一份，保证「看到的」与「导出的」一致 */
  const filters = useMemo<Omit<AuditQuery, 'cursor' | 'limit'>>(
    () => ({
      kind,
      status,
      userId: userId.trim() || undefined,
      tool: tool.trim() || undefined,
      model: model.trim() || undefined,
      appId: appId.trim() || undefined,
      reason: reason.trim() || undefined,
      from: toIso(from),
      to: toIso(to),
    }),
    [kind, status, userId, tool, model, appId, reason, from, to],
  );

  /**
   * 筛选防抖：文本输入每键都会改 `filters`，直接触发请求等于每键打一次后端；
   * 300ms 内的连续输入只发最后一次。翻页（cursor）不等防抖。
   */
  const [debouncedFilters, setDebouncedFilters] = useState(filters);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedFilters(filters), 300);
    return () => window.clearTimeout(timer);
  }, [filters]);

  /**
   * 时间输入的合法性提示。
   *
   * 时间框是自由文本（原来的 `datetime-local` 在部分浏览器里排版不可控），
   * 非法文本解析不出来就被**当成没有这个条件** —— 不提示的话用户会以为
   * 自己按时间筛过了，实际看到的是全量。
   */
  const dateFilterError =
    from.trim() !== '' && toIso(from) === undefined
      ? '起始时间格式应为 YYYY-MM-DD HH:mm；当前输入未生效，仍按全量查询'
      : to.trim() !== '' && toIso(to) === undefined
        ? '截止时间格式应为 YYYY-MM-DD HH:mm；当前输入未生效，仍按全量查询'
        : null;

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const result = await fetchAuditPage({
        ...debouncedFilters,
        limit: eventsPageSize,
        cursor: cursor ?? undefined,
      });
      setEvents(result.data);
      setEventsNextCursor(result.nextCursor);
    } catch (err) {
      const message = errorMessage(err);
      setError(message);
      if (err instanceof ApiError && err.status === 401) onUnauthorized();
    } finally {
      setLoading(false);
    }
  }, [debouncedFilters, cursor, eventsPageSize, onUnauthorized]);

  useEffect(() => {
    void load();
  }, [load]);

  const loadTraces = useCallback(async (): Promise<void> => {
    setTracesLoading(true);
    setTracesError(null);
    try {
      const result = await fetchTracePage({
        limit: tracePageSize,
        cursor: traceCursor ?? undefined,
      });
      setTraces(result.data);
      setTracesNextCursor(result.nextCursor);
    } catch (err) {
      // 加载失败不能当成「暂无记录」—— 那会把故障伪装成空数据
      const message = errorMessage(err);
      setTracesError(message);
      setTraces([]);
      setTracesNextCursor(null);
      if (err instanceof ApiError && err.status === 401) onUnauthorized();
    } finally {
      setTracesLoading(false);
    }
  }, [onUnauthorized, traceCursor, tracePageSize]);

  useEffect(() => {
    void loadTraces();
  }, [loadTraces]);

  /** 过滤条件变化 → 回到第一页（游标栈清空） */
  const resetPage = useCallback((): void => {
    setEventCursors([null]);
    setEventsPageIndex(0);
  }, []);

  const goNext = useCallback((): void => {
    if (!eventsNextCursor) return;
    setEventCursors((prev) => [...prev.slice(0, eventsPageIndex + 1), eventsNextCursor]);
    setEventsPageIndex((value) => value + 1);
  }, [eventsNextCursor, eventsPageIndex]);

  const goPrev = useCallback((): void => {
    if (eventsPageIndex <= 0) return;
    setEventsPageIndex((value) => value - 1);
  }, [eventsPageIndex]);

  const resetTracePage = useCallback((): void => {
    setTraceCursors([null]);
    setTracesPageIndex(0);
  }, []);

  const goNextTraces = useCallback((): void => {
    if (!tracesNextCursor) return;
    setTraceCursors((prev) => [...prev.slice(0, tracesPageIndex + 1), tracesNextCursor]);
    setTracesPageIndex((value) => value + 1);
  }, [tracesNextCursor, tracesPageIndex]);

  const goPrevTraces = useCallback((): void => {
    if (tracesPageIndex <= 0) return;
    setTracesPageIndex((value) => value - 1);
  }, [tracesPageIndex]);

  const resetFilters = useCallback((): void => {
    setKind('all');
    setStatus('all');
    setUserId('');
    setTool('');
    setModel('');
    setAppId('');
    setReason('');
    setFrom('');
    setTo('');
    resetPage();
  }, [resetPage]);

  const exportCsv = useCallback(async (): Promise<void> => {
    // 时间文本非法时导出会**静默丢掉**这个条件，导出的 CSV 与用户以为的不一致 ——
    // 与其导出一份错的，不如直接报错让用户先把时间改对。
    if (dateFilterError) {
      setExportError(dateFilterError);
      return;
    }
    setExporting(true);
    setExportError(null);
    try {
      await downloadAuditCsv(filters);
    } catch (err) {
      setExportError(errorMessage(err));
    } finally {
      setExporting(false);
    }
  }, [dateFilterError, filters]);

  const exportTraceCsv = useCallback(async (): Promise<void> => {
    setTraceExporting(true);
    setTraceExportError(null);
    try {
      await downloadTracesCsv();
    } catch (err) {
      setTraceExportError(errorMessage(err));
      if (err instanceof ApiError && err.status === 401) onUnauthorized();
    } finally {
      setTraceExporting(false);
    }
  }, [onUnauthorized]);

  /**
   * 是否显示「重置」—— 按**输入框里的原文**算，不用解析后的值：
   * 时间写错了也得能一键清掉，否则这个条件既没生效、又没法重置。
   */
  const hasFilters =
    kind !== 'all' ||
    status !== 'all' ||
    userId.trim() !== '' ||
    tool.trim() !== '' ||
    model.trim() !== '' ||
    appId.trim() !== '' ||
    reason.trim() !== '' ||
    from !== '' ||
    to !== '';

  const scanOrphanPanel = useCallback(async (): Promise<void> => {
    setOrphanBusy('scan');
    setOrphanError(null);
    try {
      setOrphanScan(await fetchStorageOrphans());
      setOrphanPreview(null);
      setOrphanResult(null);
    } catch (err) {
      setOrphanError(errorMessage(err));
      if (err instanceof ApiError && err.status === 401) onUnauthorized();
    } finally {
      setOrphanBusy(null);
    }
  }, [onUnauthorized]);

  const previewOrphanPurge = useCallback(async (): Promise<void> => {
    setOrphanBusy('preview');
    setOrphanError(null);
    try {
      setOrphanPreview(await purgeStorageOrphans({}));
      setOrphanResult(null);
    } catch (err) {
      setOrphanError(errorMessage(err));
      if (err instanceof ApiError && err.status === 401) onUnauthorized();
    } finally {
      setOrphanBusy(null);
    }
  }, [onUnauthorized]);

  const confirmOrphanPurge = useCallback(async (): Promise<void> => {
    setOrphanBusy('purge');
    setOrphanError(null);
    try {
      setOrphanResult(await purgeStorageOrphans({ confirm: true }));
      setOrphanPreview(null);
      // 清理后重扫一次，让计数反映剩余孤儿
      setOrphanScan(await fetchStorageOrphans());
    } catch (err) {
      setOrphanError(errorMessage(err));
      if (err instanceof ApiError && err.status === 401) onUnauthorized();
    } finally {
      setOrphanBusy(null);
    }
  }, [onUnauthorized]);

  return (
    <PageShell>
      <PageHead
        title="审计与 Trace"
        subtitle="追溯模型、工具与管理操作。"
        description="筛选事件，展开查看审计详情与 Trace。"
        actions={
          <>
            <Segmented
              items={KINDS}
              value={kind}
              onChange={(key) => {
                setKind(key);
                resetPage();
              }}
            />
            <button type="button" className="btn btn-ghost" onClick={() => void load()}>
              <RefreshCw className="size-4" />刷新
            </button>
          </>
        }
      />

      {error ? <div className="mb-4"><ErrorNotice message={error} onRetry={() => void load()} /></div> : null}

      <PageTabs
        idPrefix="audit"
        ariaLabel="审计与 Trace 内容"
        items={[
          { key: 'events', label: '审计事件' },
          { key: 'traces', label: 'Trace 列表' },
          ...(identity.role === 'platform-admin'
            ? [{ key: 'orphans' as const, label: '对象存储孤儿巡检' }]
            : []),
        ]}
        value={activeTab}
        onChange={setActiveTab}
      />

      <PageTabPanel idPrefix="audit" tabKey="events" active={activeTab === 'events'}>
      {loading ? <Loading text="审计日志加载中…" /> : null}
      {!loading && !error ? (
        <Panel title={`审计事件（第 ${eventsPageIndex + 1} 页 · ${events.length} 条）`}>
          {/* 过滤条件全部下推服务端（与知识库页同款做法） */}
          <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
            <Select
              className="sm:w-32"
              value={status}
              onChange={(e) => {
                setStatus(e.target.value as StatusFilter);
                resetPage();
              }}
              aria-label="按状态过滤"
            >
              {STATUSES.map((item) => (
                <option key={item.key} value={item.key}>
                  {item.label}
                </option>
              ))}
            </Select>
            <Input
              className="sm:w-44"
              value={userId}
              onChange={(e) => {
                setUserId(e.target.value);
                resetPage();
              }}
              placeholder="按用户 ID 过滤"
              aria-label="按用户过滤"
            />
            <Input
              className="sm:w-40"
              value={tool}
              onChange={(e) => {
                setTool(e.target.value);
                resetPage();
              }}
              placeholder="按工具过滤"
              aria-label="按工具过滤"
            />
            <Input
              className="sm:w-44"
              value={model}
              onChange={(e) => {
                setModel(e.target.value);
                resetPage();
              }}
              placeholder="按模型过滤"
              aria-label="按模型过滤"
            />
            <Input
              className="sm:w-40"
              value={appId}
              onChange={(e) => {
                setAppId(e.target.value);
                resetPage();
              }}
              placeholder="按应用 ID 过滤"
              aria-label="按应用过滤"
            />
            <Input
              className="sm:w-48"
              value={reason}
              onChange={(e) => {
                setReason(e.target.value);
                resetPage();
              }}
              placeholder="按原因 / 动作过滤（如 library.item_member.upsert）"
              aria-label="按原因过滤"
            />
            <Input
              type="text"
              inputMode="numeric"
              placeholder="YYYY-MM-DD HH:mm"
              pattern="\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}"
              title="格式：YYYY-MM-DD HH:mm，例如 2026-12-12 09:30"
              className="sm:w-52"
              value={from}
              onChange={(e) => {
                setFrom(e.target.value);
                resetPage();
              }}
              aria-label="起始时间"
              aria-invalid={from.trim() !== '' && toIso(from) === undefined}
            />
            <Input
              type="text"
              inputMode="numeric"
              placeholder="YYYY-MM-DD HH:mm"
              pattern="\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}"
              title="格式：YYYY-MM-DD HH:mm，例如 2026-12-12 09:30"
              className="sm:w-52"
              value={to}
              onChange={(e) => {
                setTo(e.target.value);
                resetPage();
              }}
              aria-label="截止时间"
              aria-invalid={to.trim() !== '' && toIso(to) === undefined}
            />
            {dateFilterError ? (
              <p role="alert" className="text-destructive w-full text-xs sm:w-full">
                {dateFilterError}
              </p>
            ) : null}
            {hasFilters ? (
              <button type="button" className="btn btn-ghost" onClick={resetFilters}>
                重置
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn-ghost"
              disabled={exporting}
              onClick={() => void exportCsv()}
              title="按当前筛选条件导出 CSV"
            >
              <Download className="size-4" />
              {exporting ? '导出中…' : '导出 CSV'}
            </button>
          </div>

          {exportError ? <div className="mb-3"><ErrorNotice title="导出失败" message={exportError} /></div> : null}

          {events.length === 0 ? (
            <EmptyState
              text={hasFilters ? '没有符合筛选条件的审计事件' : '暂无审计事件'}
              hint={hasFilters ? '尝试重置筛选条件或放宽时间区间。' : undefined}
            />
          ) : (
            <div className="table-wrap">
              <table className="table table-audit">
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>类型</th>
                    <th className="min-w-72">主体</th>
                    <th>模型 / 工具</th>
                    <th>Token</th>
                    <th>成本</th>
                    <th>状态</th>
                    <th>原因</th>
                  </tr>
                </thead>
                <tbody>
                  {events.map((event) => {
                    const expanded = expandedId === event.id;
                    const explanation = expanded ? explainEvent(event) : null;
                    return (
                      <Fragment key={event.id}>
                        <tr
                          className={`row-clickable ${expanded ? 'row-expanded' : ''}`}
                          onClick={() => setExpandedId(expanded ? null : event.id)}
                        >
                          <td className="td-nowrap">{formatDateTime(event.ts)}</td>
                          <td>
                            <Badge tone="neutral">{AUDIT_KIND_LABEL[event.kind] ?? event.kind}</Badge>
                          </td>
                          <td className="min-w-72 whitespace-nowrap">
                            <div className="td-subject">
                              <span>{displayUserName(userNames, event.userId)}</span>
                              <span className="td-sub">
                                {event.role ?? '—'} · {event.tenantId}
                              </span>
                            </div>
                          </td>
                          <td>
                            <div className="td-subject">
                              <code className="code-name">{event.model ?? event.tool ?? '—'}</code>
                              {event.serverId ? <span className="td-sub">server {event.serverId}</span> : null}
                            </div>
                          </td>
                          <td className="td-nowrap">
                            {formatTokens((event.promptTokens ?? 0) + (event.completionTokens ?? 0))}
                          </td>
                          <td className="td-nowrap">{formatUsd(event.costUsd ?? 0)}</td>
                          <td>
                            <Badge tone={STATUS_TONE[event.status] ?? 'neutral'}>{auditStatusLabel(event.status)}</Badge>
                          </td>
                          <td className="td-reason">{event.reason ?? '—'}</td>
                        </tr>
                        {expanded ? (
                          <tr className="row-detail">
                            <td colSpan={8}>
                              <DetailGrid>
                                <div>
                                  <span className="detail-label">Trace</span>
                                  <button
                                    type="button"
                                    className="code-name hover:text-primary inline-flex min-h-6 items-center cursor-pointer underline-offset-2 hover:underline"
                                    title="查看该 Trace 的完整调用链"
                                    onClick={(e) => {
                                      // 行本身可点击展开，这里要阻止冒泡把详情收起
                                      e.stopPropagation();
                                      setTraceId(event.traceId);
                                    }}
                                  >
                                    {event.traceId}
                                  </button>
                                </div>
                                {event.sessionId ? (
                                  <div>
                                    <span className="detail-label">会话</span>
                                    <code className="code-name">{event.sessionId}</code>
                                  </div>
                                ) : null}
                                {event.deptId ? (
                                  <div>
                                    <span className="detail-label">部门</span>
                                    <span>{event.deptId}</span>
                                  </div>
                                ) : null}
                                {event.provider ? (
                                  <div>
                                    <span className="detail-label">Provider</span>
                                    <span>{event.provider}</span>
                                  </div>
                                ) : null}
                              </DetailGrid>
                              {explanation ? (
                                <WarningNotice compact title={explanation.title} className="mt-3">
                                  <ul className="list-disc ps-4">
                                    {explanation.lines.map((line) => (
                                      <li key={line}>{line}</li>
                                    ))}
                                  </ul>
                                </WarningNotice>
                              ) : null}
                              <JsonBlock value={prettyJson(event.detail ?? {})} className="max-h-none" />
                            </td>
                          </tr>
                        ) : null}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* 游标翻页 —— 复用共享 CursorPagination（含每页条数切换） */}
          <CursorPagination
            page={eventsPageIndex + 1}
            pageSize={eventsPageSize}
            itemCount={events.length}
            hasNext={Boolean(eventsNextCursor)}
            onPageChange={(target) => {
              if (target > eventsPageIndex + 1) goNext();
              else if (target < eventsPageIndex + 1) goPrev();
            }}
            onPageSizeChange={(value) => {
              setEventsPageSize(value);
              resetPage();
            }}
            disabled={loading}
            label="审计事件分页"
          />
        </Panel>
      ) : null}
      </PageTabPanel>

      <PageTabPanel idPrefix="audit" tabKey="traces" active={activeTab === 'traces'}>
      <Panel
        title={`Trace 列表（第 ${tracesPageIndex + 1} 页 · ${traces.length} 条）`}
        extra={(
          <button
            type="button"
            className="btn btn-ghost btn-sm min-h-6"
            disabled={traceExporting}
            onClick={() => void exportTraceCsv()}
            title="导出 Trace 列表 CSV（最近 1000 条）"
          >
            <Download className="size-3.5" />
            {traceExporting ? '导出中…' : '导出 Trace CSV'}
          </button>
        )}
      >
        {traceExportError ? <div className="mb-3"><ErrorNotice title="Trace 导出失败" message={traceExportError} /></div> : null}
        {tracesLoading ? (
          <Loading text="Trace 加载中…" />
        ) : tracesError ? (
          <ErrorNotice message={tracesError} onRetry={() => void loadTraces()} />
        ) : traces.length === 0 ? (
          <EmptyState text="暂无 Trace 记录" />
        ) : (
          <div className="trace-list">
            {traces.map((trace) => (
              <article key={trace.traceId} className="trace-card">
                <header className="trace-head">
                  <span className="trace-name">{trace.name}</span>
                  <button
                    type="button"
                    className="code-name hover:text-primary inline-flex min-h-6 items-center cursor-pointer underline-offset-2 hover:underline"
                    title="查看该 Trace 的完整调用链"
                    onClick={() => setTraceId(trace.traceId)}
                  >
                    {trace.traceId.slice(0, 16)}
                  </button>
                  <span className="trace-time">{formatDateTime(trace.ts)}</span>
                </header>
                <div className="trace-meta">
                  <span>用户 {displayUserName(userNames, trace.userId)}</span>
                  <span>租户 {trace.tenantId}</span>
                  {trace.model ? <span>模型 {trace.model}</span> : null}
                  <span>Token {formatTokens(trace.promptTokens + trace.completionTokens)}</span>
                  <span>成本 {formatUsd(trace.costUsd)}</span>
                </div>
                {trace.input !== undefined ? (
                  <details className="trace-detail">
                    <summary>输入摘要</summary>
                    <JsonBlock value={prettyJson(trace.input)} className="max-h-none" />
                  </details>
                ) : null}
                {trace.output !== undefined ? (
                  <details className="trace-detail">
                    <summary>输出摘要</summary>
                    <JsonBlock value={prettyJson(trace.output)} className="max-h-none" />
                  </details>
                ) : null}
              </article>
            ))}
          </div>
        )}
        {!tracesLoading && !tracesError ? (
          <CursorPagination
            page={tracesPageIndex + 1}
            pageSize={tracePageSize}
            itemCount={traces.length}
            hasNext={Boolean(tracesNextCursor)}
            onPageChange={(target) => {
              if (target > tracesPageIndex + 1) goNextTraces();
              else if (target < tracesPageIndex + 1) goPrevTraces();
            }}
            onPageSizeChange={(value) => {
              setTracePageSize(value);
              resetTracePage();
            }}
            disabled={tracesLoading}
            label="Trace 列表分页"
          />
        ) : null}
      </Panel>
      </PageTabPanel>

      {identity.role === 'platform-admin' ? (
        <PageTabPanel idPrefix="audit" tabKey="orphans" active={activeTab === 'orphans'}>
        <Panel title="对象存储孤儿巡检">
          <p className="text-muted-foreground mb-3 text-xs">
            找出「数据库无引用、对象存储还在」的孤儿对象。清理默认只预演不删除；确认清理每次最多 200 个，
            删除前重新核对引用；<code>audit/</code> 归档对象由审计保留期管理，不在范围内。
            自动 GC：<code>STORAGE_ORPHAN_GC_MODE=observe</code> 只记录日志；<code>apply</code> 按白名单（默认 <code>library/,knowledge/</code>）+ 最小年龄（默认 24h，缺失修改时间的对象跳过）+ 单轮上限（默认 50）自动清理，删除前重新核对引用。
          </p>
          {maintenance ? (
            <>
              <div className="border-border bg-muted/20 mb-3 grid gap-1 rounded-md border p-2 text-xs sm:grid-cols-2" aria-label="后台维护状态">
                <div>
                  回收站保留期：<strong>{maintenance.trash.retentionDays > 0 ? `${maintenance.trash.retentionDays} 天` : '未开启（0）'}</strong>
                  {maintenance.trash.overrideRetentionDays !== undefined
                    ? `（控制台覆盖；环境配置 ${maintenance.trash.configRetentionDays} 天）`
                    : `（来自环境配置 ${maintenance.trash.configRetentionDays} 天）`}
                  {maintenance.trash.lastRun
                    ? `｜最近清理 ${formatDateTime(maintenance.trash.lastRun.at)}：清理 ${maintenance.trash.lastRun.purged} 条，删对象 ${maintenance.trash.lastRun.objectsDeleted} 个`
                    : '｜暂无清理记录'}
                </div>
                <div>
                  孤儿 GC 模式：<strong>{maintenance.orphanGc.mode}</strong>
                  {maintenance.orphanGc.overrideMode !== undefined
                    ? `（控制台覆盖；环境配置 ${maintenance.orphanGc.configMode}）`
                    : `（来自环境配置 ${maintenance.orphanGc.configMode}）`}
                  {maintenance.orphanGc.lastRun
                    ? `｜最近运行 ${formatDateTime(maintenance.orphanGc.lastRun.at)}：孤儿 ${maintenance.orphanGc.lastRun.orphanCount}，删除 ${maintenance.orphanGc.lastRun.deletedCount}${maintenance.orphanGc.lastRun.alert ? '（已告警）' : ''}`
                    : '｜尚未运行'}
                </div>
                <div className="text-muted-foreground sm:col-span-2">
                  白名单 {maintenance.orphanGc.allowPrefixes.join(', ') || '（空）'} · 最小年龄 {Math.round(maintenance.orphanGc.minAgeMs / 3_600_000)}h · 单轮上限 {maintenance.orphanGc.maxDeletePerRun} · 每租户上限 {maintenance.orphanGc.maxDeletePerTenant} · 租户白名单 {maintenance.orphanGc.tenantAllowlist.length > 0 ? maintenance.orphanGc.tenantAllowlist.join(', ') : '不限'} · 告警阈值 {maintenance.orphanGc.alertThreshold}
                </div>
              </div>
              <div className="border-border mb-3 grid gap-2 rounded-md border p-2 text-xs sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]" aria-label="存储维护开关">
                <label className="flex flex-col gap-1">
                  <span className="text-muted-foreground">孤儿 GC 模式（控制台覆盖）</span>
                  <Select
                    aria-label="孤儿 GC 模式"
                    value={settingsMode}
                    disabled={settingsBusy !== null}
                    onChange={(event) => setSettingsMode(event.target.value as OrphanGcMode)}
                  >
                    <option value="off">off（关闭）</option>
                    <option value="observe">observe（只扫描记录，不删除）</option>
                    <option value="apply">apply（按策略真实删除）</option>
                  </Select>
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-muted-foreground">回收站保留期（天，0 = 关闭，上限 3650）</span>
                  <Input
                    aria-label="回收站保留期天数"
                    type="number"
                    min={0}
                    max={3650}
                    step={1}
                    value={settingsDays}
                    disabled={settingsBusy !== null}
                    onChange={(event) => setSettingsDays(event.target.value)}
                  />
                </label>
                <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
                  <button type="button" className="btn btn-primary btn-sm" disabled={settingsBusy !== null} onClick={openSettingsSave}>
                    {settingsBusy === 'save' ? '保存中…' : '保存维护开关'}
                  </button>
                  <button type="button" className="btn btn-ghost btn-sm" disabled={settingsBusy !== null || !maintenance} onClick={openGcRunConfirm}>
                    {settingsBusy === 'run' ? '运行中…' : '立即运行孤儿 GC'}
                  </button>
                  {maintenance.orphanGc.overrideMode !== undefined || maintenance.trash.overrideRetentionDays !== undefined ? (
                    <button type="button" className="btn btn-ghost btn-sm" disabled={settingsBusy !== null} onClick={openResetConfirm}>
                      {settingsBusy === 'reset' ? '恢复中…' : '恢复配置默认'}
                    </button>
                  ) : null}
                </div>
              </div>
              {settingsError ? <WarningNotice message={settingsError} /> : null}
              {gcRunResult ? (
                <p className="text-muted-foreground mb-2 text-xs" role="status">
                  最近手动运行（{gcRunResult.mode}）：对象 {gcRunResult.objectTotal} / 孤儿 {gcRunResult.orphanCount} / 合格 {gcRunResult.eligibleCount} / 已删除 {gcRunResult.deletedCount}{gcRunResult.alert ? '（已告警）' : ''}
                </p>
              ) : null}
            </>
          ) : null}
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={orphanBusy !== null}
              onClick={() => void scanOrphanPanel()}
            >
              {orphanBusy === 'scan' ? '扫描中…' : '扫描孤儿'}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={orphanBusy !== null || !orphanScan}
              onClick={() => void previewOrphanPurge()}
            >
              {orphanBusy === 'preview' ? '预演中…' : '清理预演'}
            </button>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={orphanBusy !== null || !orphanPreview || orphanPreview.matchedCount === 0}
              onClick={() => void confirmOrphanPurge()}
            >
              {orphanBusy === 'purge'
                ? '清理中…'
                : orphanPreview?.matchedCount
                  ? `确认清理（${Math.min(orphanPreview.matchedCount, 200)}）`
                  : '确认清理'}
            </button>
          </div>
          {orphanError ? <WarningNotice message={orphanError} /> : null}
          {orphanScan ? (
            <div className="text-muted-foreground mb-2 text-xs">
              对象 {orphanScan.objectTotal} 个 / DB 引用 {orphanScan.referencedObjectCount} 个 / 孤儿{' '}
              <strong className="text-foreground">{orphanScan.orphanCount}</strong> 个
              {orphanScan.truncated ? '（列表只展示前 500 个）' : ''}
            </div>
          ) : null}
          {orphanScan && orphanScan.orphanCount > 0 ? (
            <pre className="border-border bg-muted/40 mb-3 max-h-48 overflow-auto rounded-md border p-2 text-xs whitespace-pre-wrap">
              {orphanScan.orphans.join('\n')}
            </pre>
          ) : null}
          {orphanScan && orphanScan.orphanCount === 0 ? (
            <p className="text-muted-foreground text-xs">未发现孤儿对象。</p>
          ) : null}
          {orphanPreview ? (
            <p className="text-muted-foreground text-xs">
              预演结果：匹配 {orphanPreview.matchedCount} 个孤儿，尚未删除（点「确认清理」才会真正删除）。
            </p>
          ) : null}
          {orphanResult ? (
            <p className="text-xs">
              已清理 <strong>{orphanResult.deleted}</strong> 个
              {typeof orphanResult.remaining === 'number' && orphanResult.remaining > 0
                ? `；本次上限 200 个，仍有 ${orphanResult.remaining} 个待下一批`
                : ''}
              。
            </p>
          ) : null}
        </Panel>
        </PageTabPanel>
      ) : null}

      <Dialog open={settingsConfirm !== null} onOpenChange={(open) => { if (!open && settingsBusy === null) setSettingsConfirm(null); }}>
        <DialogContent className="sm:max-w-md" showCloseButton={settingsBusy === null}>
          <DialogHeader>
            <DialogTitle>
              {settingsConfirm?.kind === 'save'
                ? '确认保存存储维护开关'
                : settingsConfirm?.kind === 'reset'
                  ? '确认恢复配置默认'
                  : '确认立即运行孤儿 GC'}
            </DialogTitle>
            <DialogDescription>
              {settingsConfirm?.kind === 'save'
                ? `将把孤儿 GC 模式设为 ${settingsConfirm.mode}，回收站保留期设为 ${settingsConfirm.days > 0 ? `${settingsConfirm.days} 天` : '关闭（0）'}。${settingsConfirm.mode === 'apply' ? ' apply 模式会在后续自动任务或手动运行时真实删除符合条件的孤儿对象。' : ''}${settingsConfirm.days > 0 ? ' 后台任务会按天清理超过保留期的回收站条目。' : ''}`
                : settingsConfirm?.kind === 'reset'
                  ? '将清除控制台覆盖值，孤儿 GC 模式与回收站保留期回落到环境变量/默认配置。'
                  : settingsConfirm?.mode === 'apply'
                    ? '当前为 apply 模式：运行会真实删除符合条件的孤儿对象（白名单 + 最小年龄 + 单轮/单租户上限），删除前重新核对引用。'
                    : '当前为 observe 模式：只扫描并记录数量与样例，不会删除任何对象。'}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={settingsBusy !== null}
              onClick={() => setSettingsConfirm(null)}
            >
              取消
            </button>
            <button
              type="button"
              className={`btn ${settingsConfirm?.kind === 'run' && settingsConfirm.mode === 'apply' ? 'btn-danger' : 'btn-primary'}`}
              disabled={settingsBusy !== null}
              onClick={() => void confirmSettingsAction()}
            >
              {settingsBusy !== null ? '处理中…' : '确认'}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <TraceChainDialog
        traceId={traceId}
        open={traceId !== null}
        onOpenChange={(open) => {
          if (!open) setTraceId(null);
        }}
      />
    </PageShell>
  );
}
