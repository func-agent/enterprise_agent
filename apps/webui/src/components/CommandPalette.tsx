import { useEffect, useMemo, useRef, useState, type ComponentType } from 'react';
import { CornerDownLeft, Search, Sparkles } from 'lucide-react';
import { TABS, canAccessTab, type TabKey } from './AppSidebar';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog';
import type { Identity } from '../types';
import { cn } from '../lib/utils';

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  identity: Identity;
  activeTab: TabKey;
  onSelectTab: (tab: TabKey) => void;
  onNewTask: () => void;
}

interface PaletteItem {
  id: string;
  label: string;
  description: string;
  group: string;
  icon: ComponentType<{ className?: string; 'aria-hidden'?: boolean | 'true' | 'false' }>;
  run: () => void;
}

/** 全局命令面板（Ctrl/⌘ K）：快速跳页、新建工作任务。 */
export function CommandPalette({
  open,
  onOpenChange,
  identity,
  activeTab,
  onSelectTab,
  onNewTask,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const items = useMemo<PaletteItem[]>(() => {
    const navItems = TABS.filter((tab) => canAccessTab(identity, tab.key)).map((tab) => ({
      id: `tab:${tab.key}`,
      label: tab.label,
      description: tab.key === activeTab ? '当前页面' : '打开页面',
      group: ['users', 'providers', 'models', 'budget', 'audit'].includes(tab.key) ? '管理与运维' : '工作空间',
      icon: tab.icon,
      run: () => {
        onSelectTab(tab.key);
        onOpenChange(false);
      },
    }));
    return [
      {
        id: 'action:new-task',
        label: '新建工作任务',
        description: '开启一段新的 Agent 会话',
        group: '快捷操作',
        icon: Sparkles,
        run: () => {
          onNewTask();
          onOpenChange(false);
        },
      },
      ...navItems,
    ];
  }, [activeTab, identity, onNewTask, onOpenChange, onSelectTab]);

  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return items;
    return items.filter((item) =>
      `${item.label} ${item.description} ${item.group}`.toLowerCase().includes(keyword),
    );
  }, [items, query]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIndex(0);
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    setActiveIndex((index) => Math.min(index, Math.max(filtered.length - 1, 0)));
  }, [filtered.length]);

  const grouped = useMemo(() => {
    const groups = new Map<string, PaletteItem[]>();
    for (const item of filtered) {
      const list = groups.get(item.group) ?? [];
      list.push(item);
      groups.set(item.group, list);
    }
    return [...groups.entries()];
  }, [filtered]);

  const runActive = (): void => {
    const item = filtered[activeIndex];
    if (item) item.run();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="gap-0 overflow-hidden p-0 sm:max-w-xl"
        aria-label="命令面板"
      >
        <DialogTitle className="sr-only">命令面板</DialogTitle>
        <DialogDescription className="sr-only">搜索并快速打开页面，或新建工作任务</DialogDescription>
        <div className="border-border flex items-center gap-2 border-b px-4 py-3">
          <Search className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown') {
                event.preventDefault();
                setActiveIndex((index) => (filtered.length ? (index + 1) % filtered.length : 0));
              } else if (event.key === 'ArrowUp') {
                event.preventDefault();
                setActiveIndex((index) => (filtered.length ? (index - 1 + filtered.length) % filtered.length : 0));
              } else if (event.key === 'Enter') {
                event.preventDefault();
                runActive();
              }
            }}
            placeholder="搜索页面或操作…"
            aria-label="搜索命令"
            className="text-foreground placeholder:text-muted-foreground h-8 w-full min-w-0 bg-transparent text-sm outline-none"
          />
          <span className="kbd-hint shrink-0">Esc</span>
        </div>

        <div className="max-h-[min(420px,60vh)] overflow-y-auto p-2" role="listbox" aria-label="命令列表">
          {grouped.length === 0 ? (
            <p className="text-muted-foreground px-3 py-8 text-center text-sm">没有匹配的页面或操作</p>
          ) : (
            grouped.map(([group, groupItems]) => (
              <div key={group} className="mb-2 last:mb-0">
                <p className="text-muted-foreground px-2 py-1.5 text-xs font-medium">{group}</p>
                <div className="flex flex-col gap-1">
                  {groupItems.map((item) => {
                    const index = filtered.indexOf(item);
                    const Icon = item.icon;
                    const active = index === activeIndex;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="option"
                        aria-selected={active}
                        data-active={active ? 'true' : undefined}
                        onMouseEnter={() => setActiveIndex(index)}
                        onClick={item.run}
                        className={cn(
                          'command-item border-border/60 flex min-h-10 w-full items-center gap-3 rounded-lg border border-transparent px-2.5 py-2 text-left',
                          active && 'text-foreground',
                        )}
                      >
                        <span className="bg-secondary text-secondary-foreground flex size-7 shrink-0 items-center justify-center rounded-md">
                          <Icon className="size-4" aria-hidden="true" />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium">{item.label}</span>
                          <span className="text-muted-foreground block truncate text-xs">{item.description}</span>
                        </span>
                        {active ? <CornerDownLeft className="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" /> : null}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>
        <div className="border-border text-muted-foreground flex items-center justify-between border-t px-4 py-2 text-xs">
          <span>↑↓ 选择 · Enter 打开 · Esc 关闭</span>
          <span className="kbd-hint">Ctrl / ⌘ K</span>
        </div>
      </DialogContent>
    </Dialog>
  );
}
