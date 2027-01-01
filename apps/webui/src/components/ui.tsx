/**
 * 轻量 UI 原子组件 —— Tailwind 4 + 设计令牌（浅色 / 深色主题，企业深蓝主色）。
 *
 * 组件 API 保持不变（与改版前一致），只把样式换成新设计系统的工具类，
 * 这样页面层无需改动结构即可继承新皮肤。
 */
import type { KeyboardEvent, ReactNode } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';

import { cn } from '../lib/utils';
import { SidebarTrigger } from './ui/sidebar';
import { Select } from './ui/select';

/**
 * 徽标色调 → 语义位。
 *
 * 沿用 shadcn 的语义分层：neutral 走「次级面 + 次级字」（中性位），
 * primary 走实心主色（强调位），success / warning / error 是状态位。
 * 颜色一律由令牌驱动，组件不写死颜色值。
 *
 * neutral 之所以不是灰：令牌里的 --secondary / --secondary-foreground 已调成蓝调，
 * 因此它显示为浅蓝底 + 深蓝字，与整套蓝调一致。
 *
 * 状态位只用三个角色令牌（主文字色 / 块底色 / 描边色），
 * 浅色与暗色的切换全部发生在 styles.css 的令牌里 ——
 * 此前这里是「浅底硬编码 + 几处不完整的 dark: 补丁」，
 * 结果同一语义在暗色下有两种表现（画布徽标浅底 vs Badge 半透明深底）。
 */
const BADGE_TONE: Record<string, string> = {
  neutral: 'border-border bg-secondary text-secondary-foreground',
  primary: 'border-transparent bg-primary text-primary-foreground',
  success: 'border-success-border bg-success-surface text-success',
  warning: 'border-warning-border bg-warning-surface text-warning',
  error: 'border-destructive-border bg-destructive-surface text-destructive',
};

/** 状态徽标 */
export function Badge({
  tone = 'neutral',
  children,
  className,
}: {
  tone?: 'neutral' | 'primary' | 'success' | 'warning' | 'error';
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cn(
        'inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium whitespace-nowrap',
        BADGE_TONE[tone] ?? BADGE_TONE.neutral,
        className,
      )}
    >
      {children}
    </span>
  );
}

/** 成功 / 失败徽标 */
export function StatusBadge({
  ok,
  okText = '成功',
  failText = '失败',
}: {
  ok: boolean;
  okText?: string;
  failText?: string;
}) {
  return (
    <Badge tone={ok ? 'success' : 'error'}>{ok ? okText : failText}</Badge>
  );
}

/**
 * 加载态
 *
 * compact 用于侧边栏、弹层这类窄容器 —— 那里放不下 py-10 的块级留白，
 * 但转圈的指示器与文案仍然要和页面的加载态完全一致。
 */
export function Loading({ text = '加载中…', compact = false }: { text?: string; compact?: boolean }) {
  return (
    <div
      className={cn(
        'text-muted-foreground flex items-center justify-center gap-2 text-sm',
        compact ? 'px-2 py-2 text-xs' : 'py-10',
      )}
    >
      <span
        className="border-primary/25 border-t-primary size-4 animate-spin rounded-full border-2"
        aria-hidden="true"
      />
      <span>{text}</span>
    </div>
  );
}

/**
 * 空状态
 *
 * compact 用于表单里的空列表、窄侧边栏里的空记录 —— 同一套虚线框语言，
 * 只是留白小一号。
 */
export function EmptyState({
  text,
  hint,
  compact = false,
}: {
  text: string;
  hint?: string;
  compact?: boolean;
}) {
  return (
    <div
      className={cn(
        'border-border/70 bg-muted/30 flex flex-col items-center gap-1 rounded-lg border border-dashed text-center',
        compact ? 'px-3 py-4' : 'px-6 py-12',
      )}
    >
      <p className={cn('font-medium', compact ? 'text-xs' : 'text-sm')}>{text}</p>
      {hint ? <p className="text-muted-foreground max-w-md text-xs">{hint}</p> : null}
    </div>
  );
}

/** 错误提示块（区别于 toast，用于页面主体） */
export function ErrorNotice({
  title = '加载失败',
  message,
  onRetry,
}: {
  title?: string;
  message: string;
  onRetry?: () => void;
}) {
  return (
    <div
      role="alert"
      className="border-destructive/30 bg-destructive/5 text-destructive flex items-center justify-between gap-4 rounded-lg border px-4 py-3 text-sm"
    >
      <div className="flex flex-col gap-0.5">
        <strong className="font-medium">{title}</strong>
        {/* 校验错误会一次列出多个问题（每行一条）—— 必须保留换行 */}
        <span className="text-destructive/90 whitespace-pre-line">{message}</span>
      </div>
      {onRetry ? (
        <button
          type="button"
          onClick={onRetry}
          className="border-destructive/40 hover:bg-destructive/10 shrink-0 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors"
        >
          重试
        </button>
      ) : null}
    </div>
  );
}

/** 权限不足提示（非管理员访问管理接口时） */
export function ForbiddenNotice({ message = '需要管理员权限' }: { message?: string }) {
  return (
    <div
      role="alert"
      className="border-warning-border bg-warning-surface text-warning flex flex-col gap-0.5 rounded-lg border px-4 py-3 text-sm"
    >
      <strong className="font-medium">权限不足</strong>
      <span>{message}。请使用 admin 或 platform-admin 角色登录后查看。</span>
    </div>
  );
}

/**
 * 警告级提示（受限只读、待人工留意等）。
 *
 * 与 `ErrorNotice` 同一套提示语义位，区别只是配色：失败用 destructive，
 * 「能看但不能改」这类状态用 warning。之前各页手搓 `border-warning-border
 * bg-warning-surface …` 的写法散在多处，这里收敛成一个组件。
 */
export function WarningNotice({
  title = '请注意',
  message,
  children,
  compact = false,
  className = '',
}: {
  title?: string;
  message?: string;
  /** 附加内容（例如明细列表）—— 放在提示正文下方。 */
  children?: ReactNode;
  /** 行内/详情里的紧凑形态（`p-3 text-xs`），页级提示用默认形态。 */
  compact?: boolean;
  className?: string;
}) {
  return (
    <div
      role="alert"
      className={cn(
        'border-warning-border bg-warning-surface text-warning flex flex-col gap-0.5 rounded-lg border',
        compact ? 'p-3 text-xs' : 'px-4 py-3 text-sm',
        className,
      )}
    >
      <strong className="font-medium">{title}</strong>
      {message ? <span>{message}</span> : null}
      {children}
    </div>
  );
}

/** 卡片容器 */
export function Panel({
  title,
  extra,
  children,
  className = '',
  bodyClassName = '',
}: {
  title?: ReactNode;
  extra?: ReactNode;
  children: ReactNode;
  className?: string;
  /** 面板正文的额外类名 —— 长列表页用它把正文变成可滚动区域。 */
  bodyClassName?: string;
}) {
  return (
    <section className={cn('glass-panel rounded-lg border', className)}>
      {title || extra ? (
        <header className="border-border flex items-center justify-between gap-3 border-b px-4 py-3">
          <h2 className="text-sm font-semibold">{title}</h2>
          {extra ? <div className="flex items-center gap-2">{extra}</div> : null}
        </header>
      ) : null}
      <div className={cn('p-4', bodyClassName)}>{children}</div>
    </section>
  );
}

/** 预算使用率进度条 */
export function UsageBar({ ratio }: { ratio: number }) {
  const safe = Number.isFinite(ratio) ? Math.max(0, Math.min(ratio, 1)) : 0;
  const tone =
    ratio >= 1
      ? 'bg-destructive'
      : ratio >= 0.8
        ? 'bg-warning'
        : 'bg-primary';
  return (
    <div className="flex items-center gap-2">
      <div className="bg-muted h-2 flex-1 overflow-hidden rounded-full">
        <div className={cn('h-full rounded-full transition-all', tone)} style={{ width: `${safe * 100}%` }} />
      </div>
      <span
        className={cn(
          'w-14 text-end text-xs tabular-nums',
          ratio >= 1
            ? 'text-destructive'
            : ratio >= 0.8
              ? 'text-warning'
              : 'text-muted-foreground',
        )}
      >
        {(ratio * 100).toFixed(1)}%
      </span>
    </div>
  );
}

const PAGE_SIZE_OPTIONS = [10, 20, 50];

function PageSizeSelect({
  pageSize,
  onChange,
  disabled,
}: {
  pageSize: number;
  onChange: (pageSize: number) => void;
  disabled?: boolean;
}) {
  return (
    <label className="text-muted-foreground flex items-center gap-1.5 whitespace-nowrap">
      <span>每页</span>
      <Select
        className="h-7 px-1.5 text-xs"
        value={pageSize}
        disabled={disabled}
        onChange={(event) => onChange(Number(event.target.value))}
        aria-label="每页条数"
      >
        {PAGE_SIZE_OPTIONS.map((size) => <option key={size} value={size}>{size} 条</option>)}
      </Select>
    </label>
  );
}

export function Pagination({
  page,
  pageSize,
  total,
  onPageChange,
  onPageSizeChange,
  disabled = false,
  label = '列表分页',
}: {
  page: number;
  pageSize: number;
  total: number;
  onPageChange: (page: number) => void;
  onPageSizeChange: (pageSize: number) => void;
  disabled?: boolean;
  label?: string;
}) {
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const currentPage = Math.min(Math.max(1, page), totalPages);
  return (
    <nav className="mt-4 flex flex-wrap items-center justify-between gap-3 text-xs" aria-label={label}>
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-muted-foreground">共 {total} 条</span>
        <PageSizeSelect pageSize={pageSize} onChange={onPageSizeChange} disabled={disabled} />
      </div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={disabled || currentPage <= 1}
          onClick={() => onPageChange(currentPage - 1)}
          aria-label="上一页"
        >
          <ChevronLeft className="size-3.5" aria-hidden="true" />上一页
        </button>
        <span className="text-muted-foreground px-1 whitespace-nowrap tabular-nums">第 {currentPage} / {totalPages} 页</span>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={disabled || currentPage >= totalPages}
          onClick={() => onPageChange(currentPage + 1)}
          aria-label="下一页"
        >
          下一页<ChevronRight className="size-3.5" aria-hidden="true" />
        </button>
      </div>
    </nav>
  );
}

export function CursorPagination({
  page,
  pageSize,
  itemCount,
  hasNext,
  onPageChange,
  onPageSizeChange,
  disabled = false,
  label = '列表分页',
}: {
  page: number;
  pageSize: number;
  itemCount: number;
  hasNext: boolean;
  onPageChange: (page: number) => void;
  onPageSizeChange: (pageSize: number) => void;
  disabled?: boolean;
  label?: string;
}) {
  return (
    <nav className="mt-4 flex flex-wrap items-center justify-between gap-3 text-xs" aria-label={label}>
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-muted-foreground">本页 {itemCount} 条</span>
        <PageSizeSelect pageSize={pageSize} onChange={onPageSizeChange} disabled={disabled} />
      </div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={disabled || page <= 1}
          onClick={() => onPageChange(page - 1)}
          aria-label="上一页"
        >
          <ChevronLeft className="size-3.5" aria-hidden="true" />上一页
        </button>
        <span className="text-muted-foreground px-1 whitespace-nowrap tabular-nums">第 {page} 页</span>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={disabled || !hasNext}
          onClick={() => onPageChange(page + 1)}
          aria-label="下一页"
        >
          下一页<ChevronRight className="size-3.5" aria-hidden="true" />
        </button>
      </div>
    </nav>
  );
}

/** 页面级容器 —— 统一内边距与最大宽度 */
export function PageShell({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return <div className={cn('mx-auto w-full max-w-[90rem] px-4 py-5 sm:px-6 lg:px-8', className)}>{children}</div>;
}

/**
 * 导航开合按钮 —— 放在每个页面标题左侧。
 *
 * 顶栏整条隐藏后，页面内标题行成了唯一稳定的顶部锚点，开合入口放在这里，
 * 折叠后也从内容区就能把导航拉回来，不用去窄条栏里找。
 * 窄屏侧边栏是抽屉，内容区顶条已经有开合入口，这里窄屏不重复出现。
 */
export function NavToggle({ className }: { className?: string }) {
  return (
    <SidebarTrigger
      aria-label="收起或展开导航"
      title="收起或展开导航"
      className={cn('hidden size-7 shrink-0 md:inline-flex', className)}
    />
  );
}

export interface PageTabItem<T extends string> {
  key: T;
  label: string;
}

/** 页内 Tab 切换（与工作流页一致：role=tablist/tab、aria-selected/controls、方向键/Home/End）。 */
export function PageTabs<T extends string>({
  idPrefix,
  ariaLabel,
  items,
  value,
  onChange,
}: {
  idPrefix: string;
  ariaLabel: string;
  items: ReadonlyArray<PageTabItem<T>>;
  value: T;
  onChange: (key: T) => void;
}) {
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const index = Math.max(0, items.findIndex((item) => item.key === value));
    const nextIndex = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? items.length - 1
        : event.key === 'ArrowLeft'
          ? (index - 1 + items.length) % items.length
          : (index + 1) % items.length;
    const next = items[nextIndex]!.key;
    onChange(next);
    event.currentTarget.querySelector<HTMLButtonElement>(`#${idPrefix}-tab-${next}`)?.focus();
  };
  return (
    <div
      className="bg-muted inline-flex shrink-0 self-start rounded-lg p-0.5"
      role="tablist"
      aria-label={ariaLabel}
      onKeyDown={handleKeyDown}
    >
      {items.map((tab) => (
        <button
          key={tab.key}
          id={`${idPrefix}-tab-${tab.key}`}
          type="button"
          role="tab"
          aria-selected={value === tab.key}
          aria-controls={`${idPrefix}-panel-${tab.key}`}
          tabIndex={value === tab.key ? 0 : -1}
          className={`rounded-md px-4 py-1.5 text-xs font-medium transition-colors ${value === tab.key ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}
          onClick={() => onChange(tab.key)}
        >
          {tab.label}
        </button>
      ))}
    </div>
  );
}

/** Tab 内容面板容器：仅激活时挂载，保持 aria 关联。 */
export function PageTabPanel({
  idPrefix,
  tabKey,
  active,
  className = 'mt-4',
  children,
}: {
  idPrefix: string;
  tabKey: string;
  active: boolean;
  className?: string;
  children: ReactNode;
}) {
  if (!active) return null;
  return (
    <div
      className={className}
      role="tabpanel"
      id={`${idPrefix}-panel-${tabKey}`}
      aria-labelledby={`${idPrefix}-tab-${tabKey}`}
    >
      {children}
    </div>
  );
}

/** 页面标题区 */
export function PageHead({
  title,
  subtitle,
  description,
  actions,
}: {
  title: string;
  subtitle?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="page-head sm:grid sm:grid-cols-[max-content_minmax(0,1fr)] sm:gap-x-4 sm:gap-y-0">
      {/* 导航开关放在原标题的位置（内容区左缘），标题与下方说明行整体右移一个开关位
          （size-7 + gap-2 = 36px）；内容卡片保持原左右对称边距，不再整页右移。
          首列用 minmax(max-content,1fr)：操作按钮再多也不能把标题列压到逐字换行。 */}
      <div className="flex min-w-0 items-center gap-2">
        <NavToggle />
        <h1 className="page-title">{title}</h1>
      </div>
      {actions ? <div className="page-actions ml-auto min-w-0 shrink-0 justify-end max-sm:ml-0 max-sm:w-full max-sm:justify-start">{actions}</div> : null}
      {subtitle || description ? (
        <div className="min-w-0 basis-full sm:col-span-full md:ps-9">
          {subtitle ? <p className="page-subtitle whitespace-nowrap">{subtitle}</p> : null}
          {description ? <p className="text-muted-foreground mt-2 whitespace-nowrap text-xs">{description}</p> : null}
        </div>
      ) : null}
    </header>
  );
}

/** 分段切换控件 */
export function Segmented<T extends string>({
  items,
  value,
  onChange,
}: {
  items: { key: T; label: string }[];
  value: T;
  onChange: (key: T) => void;
}) {
  return (
    <div className="bg-muted inline-flex max-w-full overflow-x-auto rounded-lg p-0.5">
      {items.map((item) => (
        <button
          key={item.key}
          type="button"
          onClick={() => onChange(item.key)}
          aria-pressed={value === item.key}
          className={cn(
            'shrink-0 rounded-md px-3 py-1.5 text-xs font-medium transition-colors',
            value === item.key
              ? 'bg-background text-foreground shadow-sm'
              : 'text-muted-foreground hover:text-foreground',
          )}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

/** 键值详情网格 */
export function DetailGrid({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('grid gap-x-6 gap-y-2 sm:grid-cols-2', className)}>{children}</div>;
}

/** 详情网格中的一项 */
export function DetailItem({
  label,
  children,
  mono = false,
}: {
  label: string;
  children: ReactNode;
  mono?: boolean;
}) {
  return (
    <div className="flex items-start justify-between gap-3 border-b border-dashed py-1.5 last:border-0">
      <span className="text-muted-foreground shrink-0 text-xs">{label}</span>
      <span className={cn('text-end text-xs', mono && 'font-mono break-all')}>{children}</span>
    </div>
  );
}

/**
 * JSON 代码块。
 *
 * className 用于按需覆盖默认高度限制（如 `max-h-none` 保留「完整展开、不截断」
 * 的旧行为）；其余情况不要传，交给默认的 max-h-72 / max-h-32。
 */
export function JsonBlock({
  value,
  compact = false,
  className,
}: {
  value: string;
  compact?: boolean;
  className?: string;
}) {
  return (
    <pre
      className={cn(
        'bg-muted/60 text-foreground overflow-x-auto rounded-lg border p-3 font-mono text-xs leading-relaxed',
        compact ? 'max-h-32' : 'max-h-72',
        className,
      )}
    >
      {value}
    </pre>
  );
}
