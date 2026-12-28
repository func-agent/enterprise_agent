import { useState } from 'react';
import {
  Activity,
  BookOpen,
  BookOpenCheck,
  Bot,
  ChevronUp,
  Files,
  GaugeCircle,
  LayoutGrid,
  LogOut,
  MessageSquareText,
  MessagesSquare,
  PlugZap,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  UsersRound,
  Workflow,
} from 'lucide-react';
import type { Identity, SessionSummary } from '../types';
import { formatDateTime, roleLabel, sensitivityLabel } from '../format';
import { cn } from '../lib/utils';
import { ThemeToggle } from './ThemeToggle';
import { canManageUsers, canViewAdminPages, identityMissingAttributes } from '../permissions';
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupAction,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
  useSidebar,
} from './ui/sidebar';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import { EmptyState, Loading } from './ui';

export const TABS = [
  { key: 'chat', label: '工作任务', icon: MessagesSquare },
  { key: 'approvals', label: '审批中心', icon: ShieldCheck },
  { key: 'workflows', label: '工作流', icon: Workflow },
  { key: 'skills', label: '技能', icon: BookOpenCheck },
  { key: 'knowledge', label: '知识库', icon: BookOpen },
  { key: 'library', label: '资料空间', icon: Files },
  { key: 'tools', label: '工具目录', icon: LayoutGrid },
  { key: 'users', label: '用户与权限', icon: UsersRound },
  { key: 'providers', label: '厂商接入与凭证', icon: PlugZap },
  { key: 'models', label: '模型与路由', icon: Bot },
  { key: 'budget', label: '预算看板', icon: GaugeCircle },
  { key: 'audit', label: '审计与 Trace', icon: Activity },
] as const;

export type TabKey = (typeof TABS)[number]['key'];

const ADMIN_TAB_KEYS = new Set<TabKey>(['providers', 'models', 'budget', 'audit']);
const PLATFORM_ADMIN_TAB_KEYS = new Set<TabKey>(['users']);
// 「技能」放在**工作空间**组：技能人人可读（只看已发布），只是**管理**仅平台管理员 ——
// 放在「管理与运维」组会被 canViewAdminPages 整组隐藏，普通员工根本看不到技能。
const WORKSPACE_KEYS = new Set<TabKey>(['chat', 'knowledge', 'library', 'approvals', 'tools', 'workflows', 'skills']);

export function canAccessTab(identity: Identity, tab: TabKey): boolean {
  if (PLATFORM_ADMIN_TAB_KEYS.has(tab)) return canManageUsers(identity);
  return !ADMIN_TAB_KEYS.has(tab) || canViewAdminPages(identity);
}

interface AppSidebarProps {
  active: TabKey;
  onChange: (tab: TabKey) => void;
  identity: Identity;
  onLogout: () => void;
  sessions: SessionSummary[];
  sessionsLoading: boolean;
  activeSessionId: string;
  onSelectSession: (id: string) => void;
  onRemoveSession: (id: string) => void;
  onRefreshSessions: () => void;
  deletingSessionId: string | null;
  onOpenCommand: () => void;
}

export function AppSidebar({
  active,
  onChange,
  identity,
  onLogout,
  sessions,
  sessionsLoading,
  activeSessionId,
  onSelectSession,
  onRemoveSession,
  onRefreshSessions,
  deletingSessionId,
  onOpenCommand,
}: AppSidebarProps) {
  const { isMobile, setOpenMobile } = useSidebar();
  /** 折叠态「最近工作任务」浮层的开关 —— 选中一条后要主动收起 */
  const [recentOpen, setRecentOpen] = useState(false);
  /** 身份浮层的开关 —— 点「退出登录」要主动收起 */
  const [accountOpen, setAccountOpen] = useState(false);
  const username = identity.username ?? identity.user_id;
  const missingAttributes = identityMissingAttributes(identity);
  const currentIsStored = sessions.some((session) => session.id === activeSessionId);
  const recentSessions = currentIsStored
    ? sessions
    : [
        {
          id: activeSessionId,
          tenantId: identity.tenant_id,
          userId: identity.user_id,
          title: '新工作任务',
          createdAt: '',
          updatedAt: '',
        },
        ...sessions,
      ];

  const closeMobile = (): void => {
    if (isMobile) setOpenMobile(false);
  };
  const selectTab = (tab: TabKey): void => {
    onChange(tab);
    closeMobile();
  };

  const renderNavigation = (management: boolean) => (
    <SidebarMenu>
      {TABS.filter((tab) => WORKSPACE_KEYS.has(tab.key) !== management)
        .filter((tab) => canAccessTab(identity, tab.key))
        .map((tab) => {
          const Icon = tab.icon;
          return (
            <SidebarMenuItem key={tab.key}>
              <SidebarMenuButton
                type="button"
                isActive={active === tab.key}
                tooltip={tab.label}
                onClick={() => selectTab(tab.key)}
                aria-current={active === tab.key ? 'page' : undefined}
                className="group-data-[collapsible=icon]:justify-center"
              >
                <Icon aria-hidden="true" />
                <span className="group-data-[collapsible=icon]:sr-only">{tab.label}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          );
        })}
    </SidebarMenu>
  );

  return (
    <Sidebar collapsible="icon" aria-label="主导航">
      <SidebarHeader className="h-16 justify-center px-3">
        {/* 开合入口已移到各页面标题左侧（见 components/ui.tsx 的 NavToggle），
            侧边栏头部只留品牌标识；折叠态下品牌图标保留在导轨顶部。 */}
        <div className="group-data-[collapsible=icon]:justify-center flex min-w-0 items-center gap-2.5">
          <span className="brand-orb flex size-8 shrink-0 items-center justify-center rounded-lg">
            <Sparkles className="size-4" aria-hidden="true" />
          </span>
          <div className="min-w-0 group-data-[collapsible=icon]:sr-only">
            <p className="truncate text-sm font-semibold tracking-tight">企业级 AI Agent 平台</p>
            <p className="text-muted-foreground mt-0.5 text-xs">智能工作台</p>
          </div>
        </div>
      </SidebarHeader>

      {/* 侧边栏内容列自己可滚：视口矮时（截图脚本用的 1138×711 就是）导航 + 最近任务
          会超过可用高度。以前是 overflow-hidden —— 多出来的部分被裁掉，还会盖到页脚底下，
          表现为「按钮看得见却点不到」（Playwright 报 pointer events 被页脚拦截）。 */}
      <SidebarContent className="overflow-y-auto px-1">
        <SidebarGroup className="shrink-0 py-1">
          <SidebarGroupLabel>工作空间</SidebarGroupLabel>
          <SidebarGroupContent>{renderNavigation(false)}</SidebarGroupContent>
        </SidebarGroup>

        {canViewAdminPages(identity) ? (
          <SidebarGroup className="shrink-0 py-1">
            <SidebarGroupLabel>管理与运维</SidebarGroupLabel>
            <SidebarGroupContent>{renderNavigation(true)}</SidebarGroupContent>
          </SidebarGroup>
        ) : null}

        {/* 固定高度上限 + 自身滚动：列表再长也不会把导航挤掉，也不会溢出到页脚下面。 */}
        <SidebarGroup className="shrink-0 py-1">
          <SidebarGroupLabel className="group-data-[collapsible=icon]:hidden">最近工作任务</SidebarGroupLabel>
          <SidebarGroupAction
            type="button"
            title="刷新最近工作任务"
            aria-label="刷新最近工作任务"
            onClick={onRefreshSessions}
            className="group-data-[collapsible=icon]:hidden"
          >
            <RefreshCw className={cn('size-4', sessionsLoading && 'animate-spin')} aria-hidden="true" />
          </SidebarGroupAction>
          <SidebarGroupContent className="max-h-72 overflow-y-auto group-data-[collapsible=icon]:hidden">
            {sessionsLoading && sessions.length === 0 ? (
              <Loading text="正在加载对话…" compact />
            ) : (
              <SidebarMenu>
                {recentSessions.map((session) => {
                  const isActive = active === 'chat' && activeSessionId === session.id;
                  const title = session.title || '新工作任务';
                  const time = session.updatedAt ? formatDateTime(session.updatedAt) : '当前工作任务';
                  return (
                    <SidebarMenuItem key={session.id}>
                      <SidebarMenuButton
                        type="button"
                        size="sm"
                        data-session-id={session.id}
                        isActive={isActive}
                        onClick={() => {
                          onSelectSession(session.id);
                          selectTab('chat');
                        }}
                        title={`${title} · ${time}`}
                        className="h-8"
                      >
                        <MessageSquareText className="text-muted-foreground size-4" aria-hidden="true" />
                        <span>{title}</span>
                      </SidebarMenuButton>
                      {session.updatedAt ? (
                        <SidebarMenuAction
                          type="button"
                          showOnHover
                          title="删除会话（审批、审计与 Trace 保留）"
                          aria-label={`删除会话：${title}`}
                          disabled={deletingSessionId !== null}
                          onClick={() => onRemoveSession(session.id)}
                        >
                          {deletingSessionId === session.id ? <RefreshCw className="size-4 animate-spin" aria-hidden="true" /> : <Trash2 className="size-4" aria-hidden="true" />}
                        </SidebarMenuAction>
                      ) : null}
                    </SidebarMenuItem>
                  );
                })}
              </SidebarMenu>
            )}
          </SidebarGroupContent>
          {/* 折叠态：导轨只有 55px 宽，放不下列表 —— 只留一个入口图标，
              点开在右侧浮层里挑最近工作任务（浮层走 Portal，不会被内容区裁掉）。 */}
          <Popover open={recentOpen} onOpenChange={setRecentOpen}>
            <PopoverTrigger asChild>
              <button
                type="button"
                className="hover:bg-sidebar-accent focus-visible:ring-ring/50 focus-visible:ring-[3px] mt-1 hidden size-8 shrink-0 items-center justify-center rounded-md outline-none group-data-[collapsible=icon]:flex"
                title="最近工作任务"
                aria-label="最近工作任务"
              >
                <MessageSquareText className="text-muted-foreground size-4" aria-hidden="true" />
              </button>
            </PopoverTrigger>
            <PopoverContent side="right" align="start" className="w-72">
              <div className="text-muted-foreground flex items-center justify-between px-2 py-1 text-xs">
                <span>最近工作任务</span>
                <button
                  type="button"
                  className="hover:text-foreground flex items-center gap-1 rounded px-1 py-0.5"
                  title="刷新最近工作任务"
                  aria-label="刷新最近工作任务"
                  onClick={onRefreshSessions}
                >
                  <RefreshCw className={cn('size-3', sessionsLoading && 'animate-spin')} aria-hidden="true" />
                  刷新
                </button>
              </div>
              <div className="max-h-80 overflow-y-auto">
                {recentSessions.length === 0 ? (
                  <EmptyState text="还没有对话记录" compact />
                ) : (
                  recentSessions.map((session) => {
                    const isActive = active === 'chat' && activeSessionId === session.id;
                    const title = session.title || '新工作任务';
                    const time = session.updatedAt ? formatDateTime(session.updatedAt) : '当前工作任务';
                    return (
                      <button
                        key={session.id}
                        type="button"
                        data-session-id={session.id}
                        aria-current={isActive ? 'true' : undefined}
                        onClick={() => {
                          onSelectSession(session.id);
                          selectTab('chat');
                          setRecentOpen(false);
                        }}
                        className={cn(
                          'hover:bg-accent flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm',
                          isActive && 'bg-accent',
                        )}
                      >
                        <MessageSquareText className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
                        <span className="min-w-0 flex-1 truncate">{title}</span>
                        <span className="text-muted-foreground shrink-0 text-xs">{time}</span>
                      </button>
                    );
                  })
                )}
              </div>
            </PopoverContent>
          </Popover>
        </SidebarGroup>
      </SidebarContent>

      {/* 底部间距要和「工作空间」组一致：SidebarFooter 基类是 gap-2，
          而组内标签是紧贴下一项的（gap-0），这里收紧一档，
          「外观」与头像的间距才不会比工作空间那组松。 */}
      <SidebarFooter className="border-sidebar-border gap-1 border-t p-2">
        <button
          type="button"
          onClick={onOpenCommand}
          aria-label="打开命令面板"
          title="快速跳转（Ctrl / ⌘ K）"
          className="sidebar-command group-data-[collapsible=icon]:mx-auto group-data-[collapsible=icon]:w-8 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0 flex h-8 w-full items-center gap-2 rounded-md px-2 text-xs outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          <Search className="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
          <span className="text-muted-foreground group-data-[collapsible=icon]:sr-only">快速跳转</span>
          <span className="kbd-hint group-data-[collapsible=icon]:hidden ms-auto">Ctrl K</span>
        </button>
        <div className="flex h-8 items-center justify-between px-2 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0">
          <span className="text-muted-foreground text-xs group-data-[collapsible=icon]:sr-only">外观</span>
          <ThemeToggle />
        </div>
        {/* 身份浮层用 Radix Popover，与上面「最近工作任务」同一套实现。
            早先是原生 <details>：实测外部点击、点侧边栏、跨导航切换都不关闭，
            只有手写 onKeyDown 的 Escape 生效 —— 与同文件的 Popover 行为不一致。
            Popover 走 Portal，不会被侧边栏的 overflow-hidden 裁掉。 */}
        <Popover open={accountOpen} onOpenChange={setAccountOpen}>
          {/* 头像要和导航图标同轴：导航列起点是 content(px-1)+menu(p-2)=12px，
              16px 图标落在 20~36；这里 footer(p-2) 内只用 px-1，把 32px 头像圆摆到
              12~44，圆心正好等于图标列圆心 28。折叠态用 justify-center 让圆心落在
              侧边栏中线（27.5），并把头像缩到 24px，避免比 16px 图标大一圈。
              w-full：button 默认按内容收缩，原来的 <summary> 是块级、占满整行，
              不补 w-full 会让 flex-1 的用户名失去宽度、truncate 失效。 */}
          <PopoverTrigger asChild>
            <button
              type="button"
              className="hover:bg-sidebar-accent focus-visible:ring-ring/50 focus-visible:ring-[3px] group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0 flex h-10 w-full cursor-pointer items-center gap-2 rounded-lg px-1 outline-none transition-colors"
              aria-label="查看当前登录身份"
              title={username}
            >
              <span className="brand-avatar group-data-[collapsible=icon]:size-6 flex size-8 shrink-0 items-center justify-center rounded-full text-xs font-semibold">
                {username.slice(0, 1).toUpperCase()}
              </span>
              <span className="min-w-0 flex-1 group-data-[collapsible=icon]:sr-only">
                <span className="block truncate text-xs font-medium">{username}</span>
                <span className="text-muted-foreground mt-0.5 block truncate text-xs">{roleLabel(identity.role)}</span>
              </span>
              <ChevronUp className="text-muted-foreground size-3.5 group-data-[collapsible=icon]:hidden" aria-hidden="true" />
            </button>
          </PopoverTrigger>
          {/* side=top + sideOffset=12：与原先 absolute bottom-13（距 details 底 52px，
              即触发器顶上方 12px）的位置一致。 */}
          <PopoverContent side="top" align="start" sideOffset={12} className="w-64 p-3">
            <p className="text-sm font-medium">{username}</p>
            <p className="text-muted-foreground mt-0.5 text-xs">当前登录身份</p>
            <dl className="border-border mt-3 grid grid-cols-[3.5rem_minmax(0,1fr)] gap-y-2 border-t pt-3 text-xs">
              <dt className="text-muted-foreground">角色</dt>
              <dd>{roleLabel(identity.role)}</dd>
              <dt className="text-muted-foreground">租户</dt>
              <dd className="break-all font-mono">{identity.tenant_id || '未配置'}</dd>
              <dt className="text-muted-foreground">部门</dt>
              {/* 受限身份没有有效部门 —— 显示「未配置」而不是空串或假的 dept-general。 */}
              <dd className="break-all font-mono">{identity.dept_id || '未配置'}</dd>
              <dt className="text-muted-foreground">密级</dt>
              <dd>{sensitivityLabel(identity.sensitivity)}</dd>
            </dl>
            {/* 受限状态必须**可见**（Batch 2 / C6）——
                否则用户只看到「知识库写不了」「模型不可用」这类结果，
                不知道真因是自己有属性没配。 */}
            {missingAttributes.length > 0 ? (
              <p className="border-border bg-muted/40 mt-3 rounded-md border-t px-2 pt-3 text-xs">
                <span className="text-destructive font-medium">受限状态</span>
                <span className="text-muted-foreground mt-1 block">
                  身份属性未确认（缺失或无效：
                  {missingAttributes.join('、')}）。
                  当前禁止业务写入、管理操作与出域调用，只能读取全员可见的非涉密资源。
                  请联系管理员补齐或修正属性后重新登录。
                </span>
              </p>
            ) : null}
            <button
              type="button"
              onClick={() => {
                setAccountOpen(false);
                onLogout();
              }}
              /* 字号与面板内其余文字一致（12px）；全局层叠已修正，
                 Tailwind 的 text-xs 在按钮上可正常生效。
                 焦点环补上：浮层打开时焦点会移进来，这个按钮原先没有焦点指示。 */
              className="text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring/50 border-border mt-3 flex w-full cursor-pointer items-center gap-2 rounded-md border-t px-2 pt-3 text-xs font-medium transition-colors outline-none focus-visible:ring-[3px]"
            >
              <LogOut className="size-4" aria-hidden="true" />
              退出登录
            </button>
          </PopoverContent>
        </Popover>
      </SidebarFooter>
      <SidebarRail aria-label="收起或展开导航" title="收起或展开导航" />
    </Sidebar>
  );
}
