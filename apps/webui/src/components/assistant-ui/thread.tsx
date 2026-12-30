import { useEffect, useState } from "react";
import {
  UserMessageAttachments,
} from "./attachment";
import { MarkdownText } from "./markdown-text";
import {
  Reasoning,
  ReasoningContent,
  ReasoningRoot,
  ReasoningText,
  ReasoningTrigger,
} from "./reasoning";
import {
  ToolGroupContent,
  ToolGroupRoot,
  ToolGroupTrigger,
} from "./tool-group";
import { getToolRenderer } from "../tools/tool-ui-registry";
import { PendingInterruptCard } from "../tools/PendingInterruptCard";
import { TooltipIconButton } from "./tooltip-icon-button";
import { Button } from "../ui/button";
import { cn } from "../../lib/utils";
import { buildFollowUpPrompts, collectChatText } from "../../citation";
import {
  ActionBarMorePrimitive,
  ActionBarPrimitive,
  AuiIf,
  BranchPickerPrimitive,
  ComposerPrimitive,
  ErrorPrimitive,
  groupPartByType,
  MessagePrimitive,
  ThreadPrimitive,
  useAuiState, useComposerRuntime } from "@assistant-ui/react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  BookOpen,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  FileText,
  MoreHorizontalIcon,
  PencilIcon,
  RefreshCwIcon,
  Sparkles,
  SquareIcon,
  Wrench,
} from "lucide-react";
import type { FC, ReactNode } from "react";
import type { AgUiInterrupt } from "@assistant-ui/react-ag-ui";

/** 工具组：运行中自动展开，结束后自动收起为摘要（用户可手动切换）。 */
function ToolGroupBlock({
  count,
  running,
  children,
}: {
  count: number;
  running: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(running);
  useEffect(() => {
    setOpen(running);
  }, [running]);
  return (
    <ToolGroupRoot open={open} onOpenChange={setOpen}>
      <ToolGroupTrigger count={count} active={running} />
      <ToolGroupContent>{children}</ToolGroupContent>
    </ToolGroupRoot>
  );
}

export const Thread: FC<{ modelSelector?: ReactNode; skillSelector?: ReactNode; appSelector?: ReactNode }> = ({ modelSelector, skillSelector, appSelector }) => {
  const isEmpty = useAuiState((s) => s.thread.isEmpty);
  return (
    <ThreadPrimitive.Root
      className="aui-root aui-thread-root @container relative flex h-full flex-col bg-transparent"
      style={{
        ["--thread-max-width" as string]: "52rem",
        ["--composer-radius" as string]: "18px",
        ["--composer-padding" as string]: "12px",
      }}
    >
      <ThreadPrimitive.Viewport
        turnAnchor="top"
        data-slot="aui_thread-viewport"
        className="relative flex flex-1 flex-col overflow-x-auto overflow-y-scroll scroll-smooth"
      >
        <div className="mx-auto flex w-full max-w-(--thread-max-width) flex-1 flex-col px-4 pt-4">
          {!isEmpty ? (
            <div
              data-slot="aui_message-group"
              className="mb-10 flex flex-col gap-y-8 empty:hidden"
            >
              <ThreadPrimitive.Messages>
                {() => <ThreadMessage />}
              </ThreadPrimitive.Messages>
            </div>
          ) : null}

          <ThreadPrimitive.ViewportFooter
            className={cn(
              'aui-thread-viewport-footer flex w-full flex-col overflow-visible rounded-t-(--composer-radius)',
              isEmpty
                ? 'my-auto gap-5 py-4'
                : 'bg-background/70 sticky bottom-0 mt-auto gap-4 pb-4 backdrop-blur-xl md:pb-6',
            )}
          >
            <ThreadScrollToBottom />
            {/* 空会话：欢迎区与示例卡和输入框作为同一组整体居中，缩放/矮屏下一起滚动不分离 */}
            {isEmpty ? <ThreadWelcome /> : null}
            {!isEmpty ? <ThreadFollowUps /> : null}
            <Composer modelSelector={modelSelector} skillSelector={skillSelector} appSelector={appSelector} />
          </ThreadPrimitive.ViewportFooter>
        </div>
      </ThreadPrimitive.Viewport>
    </ThreadPrimitive.Root>
  );
};

const ThreadMessage: FC = () => {
  const role = useAuiState((s) => s.message.role);
  const isEditing = useAuiState((s) => s.message.composer.isEditing);

  if (isEditing) return <EditComposer />;
  if (role === "user") return <UserMessage />;
  return <AssistantMessage />;
};

const ThreadScrollToBottom: FC = () => {
  return (
    <ThreadPrimitive.ScrollToBottom asChild>
      <TooltipIconButton
        tooltip="滚动到底部"
        variant="outline"
        className="aui-thread-scroll-to-bottom dark:border-border dark:bg-background dark:hover:bg-accent absolute -top-12 z-10 self-center rounded-full p-4 disabled:invisible"
      >
        <ArrowDownIcon />
      </TooltipIconButton>
    </ThreadPrimitive.ScrollToBottom>
  );
};

const TASK_STARTERS = [
  {
    title: '查找企业知识',
    description: '检索制度文档并归纳重点',
    // 不能把题目写死成某一篇文档：可见范围按**部门 + 密级**过滤
    // （见 platform-core 的 knowledgeDocScope），同一句话在不同身份下
    // 命中的东西完全不同 —— 写死《员工年假管理制度》时，普通员工检索不到，
    // 助手只能空转或改口，示例引导反而变成死路。
    //
    // 现在的写法让助手**先列出自己看得到的文档**，再从中挑选并总结：
    // 命中哪几篇由当前身份的知识库决定，题目本身与具体文档无关。
    prompt:
      '请先列出我在当前权限下能检索到的知识库文档，再选出与企业制度、业务规定最相关的几篇，检索原文并总结每篇的核心要点，逐篇标注来源文档标题。若确实没有相关文档，请如实说明并列出你检索过的关键词，不要凭印象作答。',
    icon: BookOpen,
  },
  {
    title: '了解业务工具',
    description: '查看当前可调用的工具能力',
    prompt: '请列出当前可用的业务工具及其用途，不要执行任何写操作。',
    icon: Wrench,
  },
  {
    title: '起草工作内容',
    description: '生成总结、说明或分析初稿',
    // 卡面承诺的是「总结、说明或分析」三种，提示词却只干一件事（写周报）——
    // 交付物被写死成单一场景，点一次就只能拿到周报，用户想写说明或分析还得重打一遍。
    // 这里让助手**按内容选体裁**并说明理由，体裁与结构都留给它判断，
    // 但提纲 + 可直接改的初稿这两样必须给出来。
    prompt:
      '请起草一份工作文稿：先列出三级提纲，再写成可直接修改的初稿。体裁不限 —— 总结、说明、分析都可以，按这份内容本身最合适的写法来，并在开头一句话说明你选了哪种体裁、为什么。',
    icon: FileText,
  },
];


const ThreadFollowUps: FC = () => {
  const running = useAuiState((s) => s.thread.isRunning);
  const messages = useAuiState((s) => s.thread.messages);
  const composer = useComposerRuntime();
  if (running) return null;
  const prompts = buildFollowUpPrompts(collectChatText(messages).slice(-2000));
  return (
    <div className="aui-thread-followups flex flex-wrap gap-2 px-1" aria-label="追问建议">
      {prompts.map((item) => (
        <button
          key={item.label}
          type="button"
          className="btn btn-ghost btn-sm min-h-6 text-xs"
          title="填入输入框，可编辑后发送"
          onClick={() => composer.setText(item.prompt)}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
};

const ThreadWelcome: FC = () => {
  return (
    <div className="aui-thread-welcome-root flex flex-col px-2 sm:px-6">
      <div className="flex flex-col items-center text-center">
        <span className="chat-assistant-mark mb-4 flex size-11 items-center justify-center rounded-full text-white">
          <Sparkles className="size-5" aria-hidden="true" />
        </span>
        <span className="login-hero-badge mb-3 inline-flex rounded-full px-3 py-1 text-xs font-medium">
          AI 智能工作台
        </span>
        <h2 className="page-title text-2xl font-semibold tracking-tight">今天能帮你完成什么工作？</h2>
        <p className="text-muted-foreground mt-3 max-w-lg text-sm leading-6">
          描述你的需求，智能助手将结合企业知识与业务工具协助完成。
        </p>
      </div>
      <div className="mt-6 grid w-full gap-2.5 sm:grid-cols-3">
        {TASK_STARTERS.map((starter) => {
          const Icon = starter.icon;
          return (
            <ThreadPrimitive.Suggestion key={starter.title} prompt={starter.prompt} send asChild>
              <button
                type="button"
                className="group chat-welcome-card flex items-start gap-3 rounded-lg p-3.5 text-left sm:flex-col"
              >
                <span className="bg-primary/10 text-primary ring-primary/15 flex size-8 shrink-0 items-center justify-center rounded-lg ring-1 transition-colors group-hover:scale-105">
                  <Icon className="size-4" aria-hidden="true" />
                </span>
                <span className="min-w-0">
                  <span className="block text-sm font-medium">{starter.title}</span>
                  <span className="text-muted-foreground mt-1 block text-xs leading-5">{starter.description}</span>
                </span>
              </button>
            </ThreadPrimitive.Suggestion>
          );
        })}
      </div>
    </div>
  );
};

const Composer: FC<{ modelSelector?: ReactNode; skillSelector?: ReactNode; appSelector?: ReactNode }> = ({ modelSelector, skillSelector, appSelector }) => {
  return (
    <ComposerPrimitive.Root className="aui-composer-root relative flex w-full flex-col">
      {/* 附件能力尚未接入（无 AttachmentAdapter，后端也只接受字符串 content）——
          这里不放 AttachmentDropzone / ComposerAttachments / 附件按钮：
          否则「+」或拖拽文件会静默失败。 */}
      <div
        data-slot="aui_composer-shell"
        className="composer-glow data-[dragging=true]:border-primary data-[dragging=true]:border-dashed flex w-full flex-col gap-2 rounded-(--composer-radius) p-(--composer-padding)"
      >
        <ComposerPrimitive.Input
            placeholder="描述你的问题或需求…"
            className="aui-composer-input placeholder:text-muted-foreground/80 max-h-40 min-h-14 w-full resize-none bg-transparent px-1.75 py-1 text-sm leading-6 outline-none"
            rows={1}
            submitMode="ctrlEnter"
            autoFocus
            aria-label="消息输入框"
          />
        <ComposerAction modelSelector={modelSelector} skillSelector={skillSelector} appSelector={appSelector} />
      </div>
      <p className="text-muted-foreground mt-2 px-1 text-center text-xs leading-5">AI 生成内容仅供参考，请核对重要信息</p>
    </ComposerPrimitive.Root>
  );
};

const ComposerAction: FC<{ modelSelector?: ReactNode; skillSelector?: ReactNode; appSelector?: ReactNode }> = ({ modelSelector, skillSelector, appSelector }) => {
  return (
    <div className="aui-composer-action-wrapper relative flex items-center justify-between gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {appSelector}
        {modelSelector}
        {skillSelector}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <span className="text-muted-foreground hidden text-xs whitespace-nowrap lg:inline">Enter 换行 · Ctrl + Enter 发送</span>
        <AuiIf condition={(s) => !s.thread.isRunning}>
          <ComposerPrimitive.Send asChild>
            <TooltipIconButton
              tooltip="发送消息"
              side="bottom"
              type="button"
              variant="default"
              size="icon"
              className="aui-composer-send size-8 rounded-full"
              aria-label="发送消息"
            >
              <ArrowUpIcon className="aui-composer-send-icon size-4" />
            </TooltipIconButton>
          </ComposerPrimitive.Send>
        </AuiIf>
        <AuiIf condition={(s) => s.thread.isRunning}>
          <ComposerPrimitive.Cancel asChild>
            <Button
              type="button"
              variant="default"
              size="icon"
              className="aui-composer-cancel size-8 rounded-full"
              aria-label="停止生成"
            >
              <SquareIcon className="aui-composer-cancel-icon size-3 fill-current" />
            </Button>
          </ComposerPrimitive.Cancel>
        </AuiIf>
      </div>
    </div>
  );
};

function runErrorCopy(raw: string): { title: string; message: string } {
  // agent-core 会把网关错误映射成公开文案（`publicErrorText`）——
  // 既认新的公开文案，也保留旧的原始策略名匹配（兼容旧后端直接回传的响应体）。
  if (raw.includes('deny-confidential-egress') || raw.includes('机密数据不能发送至商业模型')) {
    return {
      title: '机密内容已停止发送',
      message: '机密数据不能发送至商业模型，请改用本地推理服务。普通演示请使用内部密级账号与模拟数据。',
    };
  }
  if (raw.includes('身份属性未确认') || raw.includes('deny-unconfirmed-identity-egress')) {
    return {
      title: '身份属性未确认',
      message: '当前账号缺少必要的身份属性（部门或密级），请联系管理员补齐后重试。',
    };
  }
  if (raw.includes('预算配额已触达')) {
    return {
      title: '预算配额已触达',
      message: '当前应用或租户的月度预算已用尽，请联系管理员调整预算，或等待下月额度恢复。',
    };
  }
  if (raw.includes('请求配额已触达')) {
    return {
      title: '请求配额已触达',
      message: '当前应用的 QPS 或单请求 Token 超出上限，请稍后重试或联系管理员调整配额。',
    };
  }
  if (raw.includes('应用不存在或已停用')) {
    return {
      title: '应用不可用',
      message: '当前选择的应用不存在或已停用，请切换应用后重试。',
    };
  }
  if (/HTTP 503|所有 Failover|未配置|未连接/.test(raw)) {
    return {
      title: '模型服务暂不可用',
      message: '当前没有可用的模型 Provider，请联系管理员检查凭证、网络连接与 Failover 配置。',
    };
  }
  if (/HTTP 401|HTTP 403/.test(raw)) {
    return {
      title: '当前请求未获授权',
      message: '请重新登录，或联系管理员检查账号权限与访问策略。',
    };
  }
  return {
    title: '本次请求未完成',
    message: '模型或工具调用失败，请稍后重试。如问题持续，请联系管理员。',
  };
}

const MessageError: FC = () => {
  const error = useAuiState((s) =>
    s.message.status?.type === 'incomplete' && s.message.status.reason === 'error'
      ? String(s.message.status.error ?? '未知错误')
      : undefined,
  );
  const copy = runErrorCopy(error ?? '');

  return (
    <MessagePrimitive.Error>
      <ErrorPrimitive.Root className="aui-message-error-root border-destructive-border bg-destructive-surface text-destructive mt-2 rounded-lg border p-3 text-sm">
        <strong className="block font-medium">{copy.title}</strong>
        <p className="mt-1 text-xs leading-relaxed">{copy.message}</p>
        <details className="mt-2">
          <summary className="cursor-pointer text-xs opacity-80">技术详情</summary>
          <pre className="bg-background/40 mt-2 max-h-40 overflow-auto rounded-md p-2 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words">{error}</pre>
        </details>
      </ErrorPrimitive.Root>
    </MessagePrimitive.Error>
  );
};

const AssistantMessage: FC = () => {
  // reserves space for action bar and compensates with `-mb` for consistent msg spacing
  // keeps hovered action bar from shifting layout (autohide doesn't support absolute positioning well)
  // for pt-[n] use -mb-[n + 6] & min-h-[n + 6] to preserve compensation
  const ACTION_BAR_PT = "pt-1.5";
  const ACTION_BAR_HEIGHT = `-mb-7.5 min-h-7.5 ${ACTION_BAR_PT}`;

  return (
    <MessagePrimitive.Root
      data-slot="aui_assistant-message-root"
      data-role="assistant"
      className="fade-in slide-in-from-bottom-1 animate-in relative duration-150"
    >
      <div
        data-slot="aui_assistant-message-content"
        // [contain-intrinsic-size:auto_24px] fixes issue #4104, don't change without checking for regressions
        className="text-foreground px-2 leading-relaxed wrap-break-word [contain-intrinsic-size:auto_24px] [content-visibility:auto]"
      >
        <MessagePrimitive.GroupedParts
          groupBy={groupPartByType({
            reasoning: ["group-chainOfThought", "group-reasoning"],
            "tool-call": ["group-chainOfThought", "group-tool"],
            "standalone-tool-call": [],
          })}
        >
          {({ part, children }) => {
            switch (part.type) {
              case "group-chainOfThought":
                return <div data-slot="aui_chain-of-thought" className="flex flex-col gap-2">{children}</div>;
              case "group-reasoning": {
                const running = part.status.type === "running";
                return (
                  <ReasoningRoot defaultOpen={running} className="reasoning-card">
                    <ReasoningTrigger active={running} />
                    <ReasoningContent aria-busy={running}>
                      <ReasoningText>{children}</ReasoningText>
                    </ReasoningContent>
                  </ReasoningRoot>
                );
              }
              case "group-tool":
                return (
                  <ToolGroupBlock
                    count={part.indices.length}
                    running={part.status.type === "running"}
                  >
                    {children}
                  </ToolGroupBlock>
                );
              case "text":
                return <MarkdownText />;
              case "reasoning":
                return <Reasoning {...part} />;
              case "tool-call": {
                if (part.toolUI) return part.toolUI;
                const ToolRenderer = getToolRenderer(part.toolName);
                return <ToolRenderer {...part} />;
              }
              case "indicator":
                return (
                  <span
                    data-slot="aui_assistant-message-indicator"
                    className="aui-stream-indicator inline-flex items-center gap-1 py-1.5"
                    aria-label="助手正在工作"
                  >
                    <span className="aui-stream-dot" />
                    <span className="aui-stream-dot" />
                    <span className="aui-stream-dot" />
                  </span>
                );
              default:
                return null;
            }
          }}
        </MessagePrimitive.GroupedParts>
        <PendingInterrupts />
        <MessageError />
      </div>

      <div
        data-slot="aui_assistant-message-footer"
        className={cn("ms-2 flex items-center", ACTION_BAR_HEIGHT)}
      >
        {/*
          Assistant branch picker intentionally omitted. The experimental
          @assistant-ui/react-ag-ui@0.0.34 runtime creates an optimistic
          placeholder assistant message at RUN_STARTED and reassigns its id when
          the first TEXT_MESSAGE_START arrives. Under real first-token latency
          that id swap is observed across renders, so the ExternalStore reconciler
          registers a phantom sibling → a confusing "2/2". The reply itself is
          correct (one POST /ag-ui, one assistant message on the backend). The
          user-message branch picker (for editing your own message) is kept.
          Proper fix: upgrade the AG-UI runtime once a version without the
          optimistic-reassign branch artifact is available.
        */}
        <AssistantActionBar />
      </div>
    </MessagePrimitive.Root>
  );
};

const PendingInterrupts: FC = () => {
  const message = useAuiState((s) => s.message);
  const status = message.status;
  const interrupts = getAguiInterrupts(message.metadata?.custom);
  if (
    status?.type !== "requires-action" ||
    status.reason !== "interrupt" ||
    interrupts.length === 0
  ) {
    return null;
  }

  return <PendingInterruptCard interrupts={interrupts} className="mt-3" />;
};

function getAguiInterrupts(custom: unknown): AgUiInterrupt[] {
  if (!isRecord(custom) || !isRecord(custom.agui)) return [];
  const interrupts = custom.agui.interrupts;
  return Array.isArray(interrupts) ? interrupts.filter(isAguiInterrupt) : [];
}

function isAguiInterrupt(value: unknown): value is AgUiInterrupt {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.reason === "string"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

const AssistantActionBar: FC = () => {
  return (
    <ActionBarPrimitive.Root
      hideWhenRunning
      autohide="not-last"
      className="aui-assistant-action-bar-root text-muted-foreground col-start-3 row-start-2 -ms-1 flex gap-1"
    >
      <ActionBarPrimitive.Copy asChild>
        <TooltipIconButton tooltip="复制">
          <AuiIf condition={(s) => s.message.isCopied}>
            <CheckIcon />
          </AuiIf>
          <AuiIf condition={(s) => !s.message.isCopied}>
            <CopyIcon />
          </AuiIf>
        </TooltipIconButton>
      </ActionBarPrimitive.Copy>
      <ActionBarPrimitive.Reload asChild>
        <TooltipIconButton tooltip="重新生成">
          <RefreshCwIcon />
        </TooltipIconButton>
      </ActionBarPrimitive.Reload>
      <ActionBarMorePrimitive.Root>
        <ActionBarMorePrimitive.Trigger asChild>
          <TooltipIconButton
            tooltip="更多"
            className="data-[state=open]:bg-accent"
          >
            <MoreHorizontalIcon />
          </TooltipIconButton>
        </ActionBarMorePrimitive.Trigger>
        <ActionBarMorePrimitive.Content
          side="bottom"
          align="start"
          className="aui-action-bar-more-content bg-popover text-popover-foreground z-50 min-w-32 overflow-hidden rounded-lg border p-1 shadow-lg"
        >
          <ActionBarPrimitive.ExportMarkdown asChild>
            <ActionBarMorePrimitive.Item className="aui-action-bar-more-item hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-none select-none">
              <DownloadIcon className="size-4" />
              导出为 Markdown
            </ActionBarMorePrimitive.Item>
          </ActionBarPrimitive.ExportMarkdown>
        </ActionBarMorePrimitive.Content>
      </ActionBarMorePrimitive.Root>
    </ActionBarPrimitive.Root>
  );
};

const UserMessage: FC = () => {
  return (
    <MessagePrimitive.Root
      data-slot="aui_user-message-root"
      className="fade-in slide-in-from-bottom-1 animate-in grid auto-rows-auto grid-cols-[minmax(72px,1fr)_auto] content-start gap-y-2 px-2 duration-150 [contain-intrinsic-size:auto_60px] [content-visibility:auto] [&:where(>*)]:col-start-2"
      data-role="user"
    >
      <UserMessageAttachments />

      <div className="aui-user-message-content-wrapper relative col-start-2 min-w-0">
        <div className="aui-user-message-content chat-user-bubble peer text-foreground rounded-2xl border px-4 py-2.5 wrap-break-word empty:hidden">
          <MessagePrimitive.Parts />
        </div>
        <div className="aui-user-action-bar-wrapper absolute start-0 top-1/2 -translate-x-full -translate-y-1/2 pe-2 peer-empty:hidden rtl:translate-x-full">
          <UserActionBar />
        </div>
      </div>

      <BranchPicker
        data-slot="aui_user-branch-picker"
        className="col-span-full col-start-1 row-start-3 -me-1 justify-end"
      />
    </MessagePrimitive.Root>
  );
};

const UserActionBar: FC = () => {
  return (
    <ActionBarPrimitive.Root
      hideWhenRunning
      autohide="not-last"
      className="aui-user-action-bar-root flex flex-col items-end"
    >
      <ActionBarPrimitive.Edit asChild>
        <TooltipIconButton tooltip="编辑" className="aui-user-action-edit p-4">
          <PencilIcon />
        </TooltipIconButton>
      </ActionBarPrimitive.Edit>
    </ActionBarPrimitive.Root>
  );
};

const EditComposer: FC = () => {
  return (
    <MessagePrimitive.Root
      data-slot="aui_edit-composer-wrapper"
      className="flex flex-col px-2"
    >
      <ComposerPrimitive.Root className="aui-edit-composer-root bg-muted ms-auto flex w-full max-w-[85%] flex-col rounded-2xl">
        <ComposerPrimitive.Input
          className="aui-edit-composer-input text-foreground min-h-14 w-full resize-none bg-transparent p-4 text-sm outline-none"
          submitMode="ctrlEnter"
          autoFocus
        />
        <div className="aui-edit-composer-footer mx-3 mb-3 flex items-center gap-2 self-end">
          <ComposerPrimitive.Cancel asChild>
            <Button variant="ghost" size="sm">
              取消
            </Button>
          </ComposerPrimitive.Cancel>
          <ComposerPrimitive.Send asChild>
            <Button size="sm">更新</Button>
          </ComposerPrimitive.Send>
        </div>
      </ComposerPrimitive.Root>
    </MessagePrimitive.Root>
  );
};

const BranchPicker: FC<BranchPickerPrimitive.Root.Props> = ({
  className,
  ...rest
}) => {
  return (
    <BranchPickerPrimitive.Root
      hideWhenSingleBranch
      className={cn(
        "aui-branch-picker-root text-muted-foreground -ms-2 me-2 inline-flex items-center text-xs",
        className,
      )}
      {...rest}
    >
      <BranchPickerPrimitive.Previous asChild>
        <TooltipIconButton tooltip="上一条">
          <ChevronLeftIcon />
        </TooltipIconButton>
      </BranchPickerPrimitive.Previous>
      <span className="aui-branch-picker-state font-medium">
        <BranchPickerPrimitive.Number /> / <BranchPickerPrimitive.Count />
      </span>
      <BranchPickerPrimitive.Next asChild>
        <TooltipIconButton tooltip="下一条">
          <ChevronRightIcon />
        </TooltipIconButton>
      </BranchPickerPrimitive.Next>
    </BranchPickerPrimitive.Root>
  );
};
