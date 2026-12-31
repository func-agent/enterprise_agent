/**
 * AG-UI 协议端点 —— 控制台流式对话（标准事件流）。
 *
 * 为什么用 AG-UI 而不是私有协议：前端用 `@ag-ui/client` 的 HttpAgent 直接消费，
 * 前后端都遵循 ag-ui-protocol/ag-ui 规范，后续换任何 AG-UI 前端都能直接对接。
 *
 * 不引入第二套运行时：复用 AgentRuntime 的同一套 ReAct 循环，
 * 治理链（预算 / 护栏 / 脱敏 / 审计 / HITL）仍然在网关与中间件里生效，
 * 这里只做「运行时事件 → AG-UI 标准事件」的映射。
 *
 * 事件映射（字段对齐 @ag-ui/core 0.0.54）：
 *   iteration          → TEXT_MESSAGE_START（每轮 ReAct 迭代开一条 assistant 消息）
 *   reasoning_delta    → REASONING_MESSAGE_START / CONTENT / END
 *   text_delta         → TEXT_MESSAGE_CONTENT
 *   tool_call_start    → TOOL_CALL_START（parentMessageId 指向本轮 assistant 消息）
 *   tool_call_args     → TOOL_CALL_ARGS
 *   tool_call_end      → TOOL_CALL_END
 *   tool_result        → TOOL_CALL_RESULT（messageId = <父消息id>:<toolCallId>）
 *   token_usage        → CUSTOM eap.token_usage + STATE_SNAPSHOT
 *   approval_pending   → CUSTOM eap.approval_pending（等待人工审批）
 *   approval_decided   → CUSTOM eap.approval_decided（审批结论）
 *   subagent_*         → CUSTOM eap.subagent（预留协议；当前运行时暂无子 Agent 编排）
 *   正常结束           → RUN_FINISHED；异常 → RUN_ERROR
 *   状态变化           → STATE_SNAPSHOT（前端右侧「任务动态」读取）
 */
import type { Request, Response } from 'express';
import {
  createLogger,
  uuid,
  type Identity,
  type MetadataStore,
  type RunStatePhase,
  type RunStateSnapshot,
  type RunStateStep,
  type RunStateSubagent,
  type RunStateTokens,
  type RateLimiter,
} from '@eap/platform-core';
import { requireIdentity } from '@eap/auth-middleware';
import type { AgentRunEvent, AgentRuntime } from './runtime.js';
import { GatewayRequestError, publicErrorText } from './gateway-client.js';
import { hasSessionAccess } from './session-auth.js';
import { SessionConflictError, SessionLifecycle } from './session-lifecycle.js';

const log = createLogger('agent:agui');

/** 工具结果正文上限 —— 单帧过大会把浏览器撑爆，超出部分截断 */
const MAX_TOOL_RESULT_CHARS = 20000;

/** AG-UI 标准事件（字段与 @ag-ui/core 0.0.54 对齐） */
export type AguiEvent =
  | { type: 'RUN_STARTED'; threadId: string; runId: string }
  | { type: 'RUN_FINISHED'; threadId: string; runId: string; result?: unknown }
  | { type: 'RUN_ERROR'; message: string; code?: string }
  | { type: 'TEXT_MESSAGE_START'; messageId: string; role: 'assistant' }
  | { type: 'TEXT_MESSAGE_CONTENT'; messageId: string; delta: string }
  | { type: 'TEXT_MESSAGE_END'; messageId: string }
  | { type: 'REASONING_MESSAGE_START'; messageId: string; role: 'reasoning' }
  | { type: 'REASONING_MESSAGE_CONTENT'; messageId: string; delta: string }
  | { type: 'REASONING_MESSAGE_END'; messageId: string }
  | { type: 'TOOL_CALL_START'; toolCallId: string; toolCallName: string; parentMessageId?: string }
  | { type: 'TOOL_CALL_ARGS'; toolCallId: string; delta: string }
  | { type: 'TOOL_CALL_END'; toolCallId: string }
  | { type: 'TOOL_CALL_RESULT'; messageId: string; toolCallId: string; content: string; role?: 'tool' }
  | { type: 'STATE_SNAPSHOT'; snapshot: RunStateSnapshot }
  | { type: 'CUSTOM'; name: string; value: unknown };

/** AG-UI 运行输入（RunAgentInput）—— 只保留本平台用得到的字段 */
export interface AguiRunInput {
  threadId: string;
  runId: string;
  messages: { id?: string; role?: string; content?: string }[];
  forwardedProps: Record<string, unknown>;
}

/** 解析 RunAgentInput（容忍缺字段 / 多余字段） */
export function parseRunInput(body: unknown): AguiRunInput {
  const b = (body ?? {}) as Record<string, any>;
  return {
    threadId: typeof b.threadId === 'string' ? b.threadId : '',
    runId: typeof b.runId === 'string' ? b.runId : '',
    messages: Array.isArray(b.messages) ? b.messages : [],
    forwardedProps:
      b.forwardedProps && typeof b.forwardedProps === 'object'
        ? (b.forwardedProps as Record<string, unknown>)
        : {},
  };
}

/** 取最后一条 user 消息的正文作为本轮输入 */
export function pickUserMessage(input: AguiRunInput): string {
  for (let i = input.messages.length - 1; i >= 0; i--) {
    const m = input.messages[i];
    if (m?.role === 'user' && typeof m.content === 'string' && m.content.trim()) {
      return m.content.trim();
    }
  }
  return '';
}

/**
 * SSE 帧写出器 —— 客户端断开后自动停写。
 *
 * AG-UI 的 SSE 帧格式为 `data: {json}\n\n`（`@ag-ui/client` 的 parseSSEStream 按此解析）。
 */
export class AguiSseWriter {
  private closed = false;

  constructor(private readonly res: Response) {
    res.on('close', () => {
      // 正常收尾也会触发 close，只有「没写完就关闭」才算客户端断开
      if (!res.writableFinished) this.closed = true;
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  write(ev: AguiEvent): boolean {
    if (this.closed || this.res.writableEnded) {
      this.closed = true;
      return false;
    }
    try {
      this.res.write(`data: ${JSON.stringify(ev)}\n\n`);
      return true;
    } catch {
      this.closed = true;
      return false;
    }
  }

  /**
   * 带背压的写出：`res.write()` 返回 false 时等缓冲区排空（或连接关闭）再继续。
   *
   * 不处理背压时，慢客户端 + 高速产出会把帧无上限堆在 Node 侧缓冲里。
   */
  async writeAsync(ev: AguiEvent): Promise<boolean> {
    if (this.closed || this.res.writableEnded) {
      this.closed = true;
      return false;
    }
    let ok = true;
    try {
      ok = this.res.write(`data: ${JSON.stringify(ev)}\n\n`);
    } catch {
      this.closed = true;
      return false;
    }
    if (ok) return true;
    await new Promise<void>((resolve) => {
      const done = () => {
        this.res.off('drain', done);
        this.res.off('close', done);
        resolve();
      };
      this.res.once('drain', done);
      this.res.once('close', done);
    });
    return !this.closed;
  }

  ping(): boolean {
    if (this.closed || this.res.writableEnded) return false;
    try {
      this.res.write(': keepalive\n\n');
      return true;
    } catch {
      this.closed = true;
      return false;
    }
  }

  end(): void {
    if (this.res.writableEnded) return;
    try {
      this.res.end();
    } catch {
      /* 客户端已断开，忽略 */
    }
  }
}

/**
 * 运行时事件 → AG-UI 事件 映射器。
 *
 * 维护「当前 assistant 消息」：每轮 ReAct 迭代开一条新消息，
 * 本轮的工具调用挂在同一条消息下（与官方 AgentScope 转换器的 reply_id 语义一致）。
 */
export interface AguiMapperOptions {
  /** 是否在映射过程中发出 STATE_SNAPSHOT（默认关闭，保持既有单测事件序列不变） */
  emitState?: boolean;
  /** 可注入时钟，便于状态快照测试 */
  now?: () => number;
}

export class AguiEventMapper {
  private seq = 0;
  private messageId: string | null = null;
  private messageOpen = false;
  private reasoningSeq = 0;
  private reasoningId: string | null = null;
  private reasoningStepId: string | null = null;
  private phase: RunStatePhase = 'starting';
  private iteration = 0;
  private readonly startedAt: number;
  private readonly steps: RunStateStep[] = [];
  private readonly toolArgs = new Map<string, string>();
  private readonly approvalByToolCall = new Map<string, string>();
  private readonly tokens: RunStateTokens = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  private model: string | undefined;
  private readonly subagents: RunStateSubagent[] = [];

  constructor(
    private readonly runId: string,
    private readonly options: AguiMapperOptions = {},
  ) {
    this.startedAt = this.now();
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  /** 当前 assistant 消息 id（工具调用的父消息） */
  currentMessageId(): string {
    return this.messageId ?? `${this.runId}-msg0`;
  }

  /** 运行开始时写入的初始 STATE_SNAPSHOT（仅在 emitState 开启时返回） */
  initialEvents(): AguiEvent[] {
    if (!this.options.emitState) return [];
    return [{ type: 'STATE_SNAPSHOT', snapshot: this.snapshot('starting', this.startedAt) }];
  }

  map(ev: AgentRunEvent): AguiEvent[] {
    switch (ev.type) {
      case 'iteration': {
        const out: AguiEvent[] = [];
        const at = this.now();
        this.closeReasoning(out, at);
        const closed = this.closeMessage();
        if (closed) out.push(closed);
        this.messageId = `${this.runId}-msg${++this.seq}`;
        this.messageOpen = true;
        out.push({ type: 'TEXT_MESSAGE_START', messageId: this.messageId, role: 'assistant' });
        this.iteration = ev.iteration;
        this.phase = 'thinking';
        if (this.options.emitState) out.push(...this.stateEvents('thinking', at));
        return out;
      }
      case 'reasoning_delta': {
        if (!ev.delta) return [];
        const out: AguiEvent[] = [];
        const opened = this.ensureMessage();
        if (opened) out.push(opened);
        let changed = false;
        if (!this.reasoningId) {
          const at = this.now();
          const messageId = `${this.runId}-reason${++this.reasoningSeq}`;
          this.reasoningId = messageId;
          const stepId = `reasoning-${this.iteration}-${this.reasoningSeq}`;
          this.steps.push({
            id: stepId,
            kind: 'reasoning',
            name: '思考过程',
            status: 'running',
            startedAt: at,
            iteration: this.iteration,
          });
          this.reasoningStepId = stepId;
          out.push({ type: 'REASONING_MESSAGE_START', messageId, role: 'reasoning' });
          changed = true;
        }
        out.push({ type: 'REASONING_MESSAGE_CONTENT', messageId: this.reasoningId, delta: ev.delta });
        if (this.setPhase('reasoning')) changed = true;
        if (changed) out.push(...this.stateEvents());
        return out;
      }
      case 'text_delta': {
        if (!ev.delta) return [];
        const out: AguiEvent[] = [];
        const reasoned = this.closeReasoning(out, this.now());
        const opened = this.ensureMessage();
        if (opened) out.push(opened);
        out.push({ type: 'TEXT_MESSAGE_CONTENT', messageId: this.currentMessageId(), delta: ev.delta });
        const phaseChanged = this.setPhase('streaming');
        if (reasoned || phaseChanged) out.push(...this.stateEvents());
        return out;
      }
      case 'tool_call_start': {
        const out: AguiEvent[] = [];
        const at = this.now();
        this.closeReasoning(out, at);
        const opened = this.ensureMessage();
        if (opened) out.push(opened);
        out.push({
          type: 'TOOL_CALL_START',
          toolCallId: ev.toolCallId,
          toolCallName: ev.name || 'tool',
          parentMessageId: this.currentMessageId(),
        });
        const rawArgs = ev.args && typeof ev.args === 'object' && Object.keys(ev.args as object).length > 0
          ? safeJson(ev.args)
          : undefined;
        this.steps.push({
          id: ev.toolCallId,
          kind: 'tool',
          name: ev.name || 'tool',
          status: 'running',
          startedAt: at,
          iteration: this.iteration,
          ...(rawArgs ? { detail: clip(rawArgs, 160) } : {}),
        });
        this.phase = 'tool';
        out.push(...this.stateEvents('tool', at));
        return out;
      }
      case 'tool_call_args': {
        this.toolArgs.set(ev.toolCallId, (this.toolArgs.get(ev.toolCallId) ?? '') + ev.delta);
        const detail = clip(this.toolArgs.get(ev.toolCallId) ?? '', 160);
        const step = this.steps.find((item) => item.id === ev.toolCallId);
        if (step && detail) step.detail = detail;
        return [{ type: 'TOOL_CALL_ARGS', toolCallId: ev.toolCallId, delta: ev.delta }];
      }
      case 'tool_call_end':
        return [{ type: 'TOOL_CALL_END', toolCallId: ev.toolCallId }];
      case 'tool_result': {
        const at = this.now();
        this.setStepStatus(ev.toolCallId, ev.ok ? 'succeeded' : 'failed', at);
        const phase: RunStatePhase = this.steps.some((step) => step.kind === 'tool' && step.status === 'running')
          ? 'tool'
          : 'thinking';
        this.phase = phase;
        return [
          {
            type: 'TOOL_CALL_RESULT',
            messageId: `${this.currentMessageId()}:${ev.toolCallId}`,
            toolCallId: ev.toolCallId,
            content: truncate(ev.output, MAX_TOOL_RESULT_CHARS),
            role: 'tool',
          },
          ...this.stateEvents(phase, at),
        ];
      }
      case 'token_usage': {
        const at = this.now();
        this.model = ev.model || this.model;
        const turnTotal = (ev.promptTokens ?? 0) + (ev.completionTokens ?? 0);
        this.tokens.promptTokens += ev.promptTokens ?? 0;
        this.tokens.completionTokens += ev.completionTokens ?? 0;
        this.tokens.totalTokens += turnTotal;
        return [
          {
            type: 'CUSTOM',
            name: 'eap.token_usage',
            value: {
              iteration: ev.iteration,
              final: ev.final === true,
              model: ev.model,
              promptTokens: ev.promptTokens ?? 0,
              completionTokens: ev.completionTokens ?? 0,
              totalTokens: turnTotal,
              durationMs: ev.durationMs,
              cumulative: { ...this.tokens },
            },
          },
          ...this.stateEvents(this.phase, at),
        ];
      }
      case 'approval_pending': {
        const at = this.now();
        const out: AguiEvent[] = [];
        this.closeReasoning(out, at);
        const step: RunStateStep = {
          id: ev.approvalId,
          kind: 'approval',
          name: ev.tool,
          status: 'pending',
          startedAt: at,
          iteration: this.iteration,
          detail: clip(safeJson(ev.args ?? {}), 160),
        };
        this.steps.push(step);
        this.approvalByToolCall.set(ev.toolCallId, ev.approvalId);
        this.phase = 'approval';
        out.push({
          type: 'CUSTOM',
          name: 'eap.approval_pending',
          value: {
            approvalId: ev.approvalId,
            toolCallId: ev.toolCallId,
            tool: ev.tool,
            args: ev.args,
          },
        });
        out.push(...this.stateEvents('approval', at));
        return out;
      }
      case 'approval_decided': {
        const at = this.now();
        const approvalId = this.approvalByToolCall.get(ev.toolCallId);
        if (approvalId) {
          this.setStepStatus(
            approvalId,
            ev.decision === 'approved' ? 'approved' : ev.decision === 'rejected' ? 'rejected' : 'failed',
            at,
          );
          this.approvalByToolCall.delete(ev.toolCallId);
        }
        this.phase = 'thinking';
        return [
          {
            type: 'CUSTOM',
            name: 'eap.approval_decided',
            value: { toolCallId: ev.toolCallId, decision: ev.decision },
          },
          ...this.stateEvents('thinking', at),
        ];
      }
      case 'subagent_start': {
        const at = this.now();
        this.subagents.push({
          id: ev.subagentId,
          name: ev.name || '子任务',
          ...(ev.task ? { task: clip(ev.task, 200) } : {}),
          status: 'running',
          startedAt: at,
        });
        return [
          {
            type: 'CUSTOM',
            name: 'eap.subagent',
            value: {
              kind: 'start',
              subagentId: ev.subagentId,
              name: ev.name,
              ...(ev.task ? { task: clip(ev.task, 200) } : {}),
            },
          },
          ...this.stateEvents(this.phase, at),
        ];
      }
      case 'subagent_delta':
        if (!ev.delta) return [];
        return [
          {
            type: 'CUSTOM',
            name: 'eap.subagent',
            value: { kind: 'delta', subagentId: ev.subagentId, delta: ev.delta },
          },
        ];
      case 'subagent_end': {
        const at = this.now();
        const sub = this.subagents.find((item) => item.id === ev.subagentId);
        if (sub) {
          sub.status = ev.status === 'succeeded' ? 'succeeded' : 'failed';
          sub.endedAt = at;
          if (ev.summary) sub.summary = clip(ev.summary, 200);
        }
        return [
          {
            type: 'CUSTOM',
            name: 'eap.subagent',
            value: {
              kind: 'end',
              subagentId: ev.subagentId,
              status: ev.status,
              ...(ev.summary ? { summary: clip(ev.summary, 200) } : {}),
            },
          },
          ...this.stateEvents(this.phase, at),
        ];
      }
      case 'error': {
        this.phase = 'error';
        const snapshot = this.stateEvents('error');
        return [...snapshot, { type: 'RUN_ERROR', message: ev.error, code: 'agent_error' }];
      }
      case 'done':
      default:
        return [];
    }
  }

  /**
   * 收尾：关闭思考流与当前 assistant 消息，并把未闭环步骤标为失败。
   * 传入 `'error'` 时最终快照的 phase 记为 error。
   */
  finish(phase: 'done' | 'error' = 'done'): AguiEvent[] {
    const at = this.now();
    const out: AguiEvent[] = [];
    this.closeReasoning(out, at);
    const closed = this.closeMessage();
    if (closed) out.push(closed);
    for (const step of this.steps) {
      if (step.status === 'running' || step.status === 'pending') {
        step.status = 'failed';
        step.endedAt = at;
      }
    }
    for (const sub of this.subagents) {
      if (sub.status === 'running') {
        sub.status = 'failed';
        sub.endedAt = at;
      }
    }
    this.phase = phase;
    if (this.options.emitState) out.push(...this.stateEvents(phase, at));
    return out;
  }

  private snapshot(phase: RunStatePhase = this.phase, at = this.now()): RunStateSnapshot {
    const toolSteps = this.steps.filter((step) => step.kind === 'tool');
    return {
      runId: this.runId,
      phase,
      iteration: this.iteration,
      startedAt: this.startedAt,
      updatedAt: at,
      elapsedMs: Math.max(0, at - this.startedAt),
      steps: this.steps.map((step) => ({ ...step })),
      tools: {
        total: toolSteps.length,
        running: toolSteps.filter((step) => step.status === 'running').length,
        succeeded: toolSteps.filter((step) => step.status === 'succeeded').length,
        failed: toolSteps.filter((step) => step.status === 'failed').length,
      },
      tokens: { ...this.tokens },
      ...(this.model ? { model: this.model } : {}),
      subagents: this.subagents.map((sub) => ({ ...sub })),
    };
  }

  private stateEvents(phase: RunStatePhase = this.phase, at = this.now()): AguiEvent[] {
    if (!this.options.emitState) return [];
    return [{ type: 'STATE_SNAPSHOT', snapshot: this.snapshot(phase, at) }];
  }

  private setPhase(phase: RunStatePhase): boolean {
    if (this.phase === phase) return false;
    this.phase = phase;
    return true;
  }

  private setStepStatus(id: string, status: RunStateStep['status'], at = this.now()): void {
    const step = this.steps.find((item) => item.id === id);
    if (!step) return;
    step.status = status;
    step.endedAt = at;
  }

  private closeReasoning(out: AguiEvent[], endedAt = this.now()): boolean {
    if (!this.reasoningId) return false;
    out.push({ type: 'REASONING_MESSAGE_END', messageId: this.reasoningId });
    this.reasoningId = null;
    if (this.reasoningStepId) {
      this.setStepStatus(this.reasoningStepId, 'succeeded', endedAt);
      this.reasoningStepId = null;
    }
    return true;
  }

  private closeMessage(): AguiEvent | null {
    if (!this.messageOpen || !this.messageId) return null;
    this.messageOpen = false;
    return { type: 'TEXT_MESSAGE_END', messageId: this.messageId };
  }

  /** 兜底：万一没收到 iteration 事件，先开一条消息再挂内容 */
  private ensureMessage(): AguiEvent | null {
    if (this.messageOpen) return null;
    this.messageId = `${this.runId}-msg${++this.seq}`;
    this.messageOpen = true;
    return { type: 'TEXT_MESSAGE_START', messageId: this.messageId, role: 'assistant' };
  }
}

/** 输入校验失败 —— 在 SSE 头发出前返回 4xx */
class AguiInputError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/**
 * 解析会话。
 *
 * 会话 id 由**客户端生成**（AG-UI 的 threadId 即平台 sessionId），
 * 服务端按需创建：
 *   - `forwardedProps.sessionId` 命中已有会话 → 沿用（跨租户则拒绝）
 *   - 未命中 → 以该 id 新建会话（客户端生成 uuid 的约定）
 *   - 未传 sessionId → 先拿 threadId 试一次，再退回服务端新建
 */
async function resolveSession(
  store: MetadataStore,
  identity: Identity,
  params: { sessionId?: string; threadId?: string; message: string; appId?: string },
): Promise<string> {
  const create = async (id: string): Promise<string> => {
    const now = new Date().toISOString();
    await store.createSession({
      id,
      tenantId: identity.tenantId,
      userId: identity.userId,
      title: params.message.slice(0, 40),
      createdAt: now,
      updatedAt: now,
      appId: params.appId,
    });
    return id;
  };

  if (params.sessionId) {
    const session = await store.getSession(params.sessionId);
    if (session) {
      if (!hasSessionAccess(session, identity)) throw new AguiInputError('无权访问该会话', 403);
      return session.id;
    }
    return create(params.sessionId);
  }

  if (params.threadId) {
    const session = await store.getSession(params.threadId);
    if (session) {
      if (!hasSessionAccess(session, identity)) throw new AguiInputError('无权访问该会话', 403);
      return session.id;
    }
    return create(params.threadId);
  }

  return create(uuid());
}

export interface AguiDeps {
  runtime: AgentRuntime;
  store: MetadataStore;
  /**
   * 会话运行与删除的互斥状态。**必填** —— 漏传会造出与对话路由互不相连的
   * 实例，互斥形同虚设（运行中的会话可能被删掉）。
   */
  lifecycle: SessionLifecycle;
  /** 可选的对话发送限流器（main.ts 注入；测试/脚本不传则不限流）。 */
  rateLimiter?: RateLimiter;
}

/**
 * 生成 `POST /ag-ui` 处理器。
 *
 * 鉴权沿用 `/api/chat` 的同款链路：`authMiddleware` 解析 Bearer 令牌，
 * 这里取 `requireIdentity(req)` 与 `req.rawToken`。
 */
export function createAguiHandler(deps: AguiDeps) {
  const lifecycle = deps.lifecycle;
  return async function handleAgui(req: Request, res: Response): Promise<void> {
    let identity: Identity;
    try {
      identity = requireIdentity(req);
    } catch {
      res.status(401).json({ error: 'unauthenticated', message: '缺少有效身份' });
      return;
    }

    const token = req.rawToken;
    if (!token) {
      res.status(401).json({ error: 'missing_token', message: '缺少 Authorization: Bearer <token>' });
      return;
    }
    if (deps.rateLimiter) {
      const rate = await deps.rateLimiter.check(`${identity.tenantId}:${identity.userId}`);
      if (!rate.allowed) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil((rate.retryAfterMs ?? 1000) / 1000))));
        res.status(429).json({ error: 'chat_rate_limited', message: '对话请求过于频繁，请稍后重试' });
        return;
      }
    }
    const input = parseRunInput(req.body);
    const message = pickUserMessage(input);
    if (!message) {
      res.status(400).json({
        error: 'missing_user_message',
        message: 'RunAgentInput.messages 中需包含至少一条 role=user 的消息',
      });
      return;
    }

    const forwarded = input.forwardedProps;
    const requestedSessionId = typeof forwarded.sessionId === 'string' ? forwarded.sessionId : undefined;
    const appId = typeof forwarded.appId === 'string' ? forwarded.appId : undefined;
    const model = typeof forwarded.model === 'string' ? forwarded.model : undefined;
    // 用户在输入框里显式 @ 的技能 id（数组）—— 这些技能的正文直接进本轮系统提示。
    const activeSkillIds = Array.isArray(forwarded.skills)
      ? forwarded.skills.map((item) => String(item ?? '').trim()).filter((item) => item.length > 0).slice(0, 5)
      : [];

    let sessionId: string;
    try {
      sessionId = await resolveSession(deps.store, identity, {
        sessionId: requestedSessionId,
        threadId: input.threadId,
        message,
        appId,
      });
    } catch (err: any) {
      const status = err instanceof AguiInputError ? err.status : 500;
      res.status(status).json({ error: err?.message ?? '会话解析失败' });
      return;
    }

    let releaseRun: () => void;
    try {
      releaseRun = await lifecycle.acquireRunAsync(sessionId);
    } catch (err) {
      if (err instanceof SessionConflictError) {
        res.status(409).json({ error: err.message });
        return;
      }
      throw err;
    }

    // 运行占用必须**一定**被归还：SSE 头写出、首帧写入等准备动作若抛错，
    // 会话会被永久标记为「运行中」，之后既不能删除也不能再运行。
    // 因此从占用的那一刻起就用 try/finally 兜住整段处理。
    try {
      const threadId = input.threadId || sessionId;
      const runId = input.runId || uuid();

      // —— SSE 头：先落 header 再 flush，保证首帧尽快到达
      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();
      res.setTimeout?.(0);

      const writer = new AguiSseWriter(res);
      const mapper = new AguiEventMapper(runId, { emitState: true });
      const controller = new AbortController();
      // 客户端中途断开 → 中断运行，避免继续消耗模型额度
      res.on('close', () => {
        if (!res.writableFinished) controller.abort();
      });

      writer.write({ type: 'RUN_STARTED', threadId, runId });
      // 把平台会话号回传前端，前端据此后续沿用同一会话
      writer.write({ type: 'CUSTOM', name: 'eap.session', value: { sessionId, threadId, runId } });
      for (const initial of mapper.initialEvents()) writer.write(initial);
      const heartbeat = setInterval(() => writer.ping(), 15_000);
      heartbeat.unref();

      const emit = async (ev: AgentRunEvent) => {
        if (writer.isClosed) return;
        for (const out of mapper.map(ev)) {
          if (!(await writer.writeAsync(out))) return;
        }
      };

      try {
        // 每次对话加载本次运行专属的工具快照，避免并发会话互相覆盖。
        const tools = await deps.runtime.loadTools(token);
        // 技能目录：只列名称与描述；正文由模型按需 skill.read 或用户 @ 带上。
        // ⚠ 这里以前**漏了** —— 非流式 `/api/chat` 路径有加载，控制台实际走的流式路径没有，
        //   结果是「目录段从未进入模型请求」，技能对模型等于不存在。
        const skills = await deps.runtime.loadSkillCatalog(token, appId);
        const result = await deps.runtime.runStream(
          {
            identity,
            token,
            sessionId,
            message,
            appId,
            model,
            tools,
            signal: controller.signal,
            skillCatalogPrompt: skills.prompt,
            activeSkillIds,
          },
          emit,
        );
        for (const ev of mapper.finish()) writer.write(ev);
        await deps.store.updateSession(sessionId, { updatedAt: new Date().toISOString() });
        writer.write({
          type: 'RUN_FINISHED',
          threadId,
          runId,
          result: {
            sessionId,
            content: result.content,
            iterations: result.iterations,
            toolCalls: result.toolCalls,
            traceId: result.traceId,
          },
        });
      } catch (err: any) {
        for (const ev of mapper.finish('error')) writer.write(ev);
        const msg = err?.message ?? String(err);
        if (controller.signal.aborted) {
          log.info('AG-UI 运行被客户端中断', { sessionId, runId });
        } else {
          log.error('AG-UI 运行失败', {
            sessionId,
            runId,
            error: msg,
            ...(err instanceof GatewayRequestError ? { responseBody: err.responseBody } : {}),
          });
          // 网关错误只回固定文案 —— 响应体里的内部拓扑/凭据状态不回给终端用户
          const safe = err instanceof GatewayRequestError ? publicErrorText(err) : msg;
          writer.write({ type: 'RUN_ERROR', message: safe, code: 'agent_error' });
        }
      } finally {
        clearInterval(heartbeat);
        writer.end();
      }
    } finally {
      // 无论 SSE 准备阶段还是运行阶段出错，都必须归还运行占用
      releaseRun();
    }
  };
}

function truncate(text: string | undefined, max: number): string {
  const s = typeof text === 'string' ? text : '';
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n…（内容过长，已截断，共 ${s.length} 字符）`;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return '';
  }
}
