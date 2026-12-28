/**
 * Agent 内核 —— ReAct 推理循环 + Toolkit + Middleware + HITL（对应 3.1 的 AgentScope Core 2.x：
 * ReAct + Toolkit + Middleware）。
 *
 * 循环：思考 → 工具调用 → 观察 → 再思考，直至得出结论或达到最大迭代数。
 */
import {
  config,
  type SkillCatalogEntry,
  matchSkillTriggers,
  createLogger,
  extractEvidenceCitations,
  uuid,
  type Identity,
  type MessageRecord,
  type MetadataStore,
  type ToolSpec,
} from '@eap/platform-core';
import type { GatewayClient } from './gateway-client.js';
import { Toolkit } from './toolkit.js';
import type { HitlManager } from './hitl.js';
import { restrictedWriteReason } from './hitl.js';
import { MiddlewareChain, metricsMiddleware, type AgentContext, type AgentResult } from './middleware.js';
import { appendVerificationBlock, verifyAnswerCitations } from './evidence.js';

const log = createLogger('agent:runtime');

/**
 * Agent 系统提示词 —— 固化 PDF 6.3 路由规则与 5.2 语义层治理要求。
 */
export const AGENT_SYSTEM_PROMPT = `你是企业 AI Agent 助手，服务于企业内部员工。请按以下规则工作：

## 能力路由
1. 制度、合同、手册等文档问题 → 调用 knowledge.search 检索知识库，回答时注明文档名与来源；命中结果带页码（第 N 页 / [文件名, p.N]）时必须按 [文件名, p.N] 形式标注引用，没有页码时只写文档标题。
2. 业务数据问题（销量、销售额、订单数、报表）→ 调用 chatbi.query。
3. 业务办理（查待办、查合同、提交报销、审批）→ 调用 business.* 工具。
4. 混合问题（如"查上月销售数据并结合合同条款分析风险"）→ 自主编排：先查数，再检索合同条款，最后综合分析。

## 口径治理（强制）
- 涉及金额、销量等指标时，若用户未指定口径，先调用 chatbi.list_metrics 确认口径并在回答中明确说明使用了哪种口径。
- 默认口径为「下单口径」。同名指标存在下单/开票/回款三种口径时，必须在结论中标明口径，避免同一问题三个答案。

## 工具使用规范
- 需要调用工具才能回答的问题不要凭空作答；工具返回为空时要如实说明"未检索到"，并给出可能原因。
- 涉及写操作（提交报销、审批、写入文档等）时，工具会进入人工确认流程，若被拒绝或超时，不要声称操作已完成。
- 工具调用失败时说明失败原因并尝试降级路径（例如换检索关键词），不要反复重试同一失败调用。

## 输出要求
- 先给结论，再给依据。
- 涉及数据的结论必须附上具体数值与口径；涉及文档的结论必须附上来源，并优先使用 [文件名, p.N] 形式（命中带第 N 页时），方便用户回看原件。
- 检索结果不足或未命中时明确说明「未检索到」，不要用通用常识补全制度/合同口径。
- 使用中文回答。`;

/**
 * 证据链开启时追加的系统提示（Batch 2 / C1）。
 *
 * **只在开关打开时拼进去** —— 默认关闭时不该让模型看到「必须标注 evidence ID」
 * 的要求（没有签发方，模型只能编）。
 */
/**
 * 拼装对话系统提示。
 *
 * 技能目录段（`<skills-system>`）接在基础提示之后 —— 目录里只有 name / description / location：
 * 模型知道有哪些技能；正文另走三条路：用户 @（`<skills-active>`）、关键词规则、模型按需 `skill.read`。
 */
export function buildAgentSystemContent(options: {
  evidenceEnabled?: boolean;
  skillPrompt?: string;
  /** 用户显式 @ 的技能正文段（`<skills-active>`）。 */
  activeSkillPrompt?: string;
  /** 规则命中、但只**推荐**给模型的技能段（`<skills-recommended>`）。 */
  recommendedSkillPrompt?: string;
}): string {
  const base = options.evidenceEnabled === false
    ? AGENT_SYSTEM_PROMPT
    : AGENT_SYSTEM_PROMPT + EVIDENCE_SYSTEM_PROMPT;
  const skillPrompt = (options.skillPrompt ?? '').trim();
  const activePrompt = (options.activeSkillPrompt ?? '').trim();
  const recommendedPrompt = (options.recommendedSkillPrompt ?? '').trim();
  const parts = [base];
  if (skillPrompt) parts.push(skillPrompt);
  if (activePrompt) parts.push(activePrompt);
  if (recommendedPrompt) parts.push(recommendedPrompt);
  return parts.join('\n\n');
}

/**
 * 拼「用户显式激活的技能」段（`<skills-active>`）。
 *
 * 官方 AgentScope 里，模型自己决定用哪个技能；这里多一条**用户点名**的路：
 * 用户在输入框 @ 了某个技能，它的正文直接进系统提示 —— 模型不用猜、不用取。
 */
/**
 * 拼「建议启用的技能」段（`<skills-recommended>`）。
 *
 * 与 `<skills-active>` 的区别：这里**只有 name + description**，没有正文 ——
 * 模型看到建议，要不要取正文由它自己决定（`skill.read`）。
 * 这样「规则误命中」最多浪费一次工具调用，**不会**把不可信正文塞进系统提示。
 */
export function renderRecommendedSkillsPrompt(
  skills: readonly { name: string; description: string }[],
): string {
  if (skills.length === 0) return '';
  return [
    '<skills-recommended>',
    '以下技能与当前问题可能相关；确实需要时再用 skill.read 取正文，不要凭空假设其内容。',
    ...skills.map((skill) => `- ${skill.name}：${skill.description}`),
    '</skills-recommended>',
  ].join('\n');
}

export function renderActiveSkillsPrompt(skills: readonly { name: string; description: string; bodyMd: string }[]): string {
  if (skills.length === 0) return '';
  const blocks = skills.map((skill) => [
    `<skill name="${skill.name}">`,
    skill.description ? `说明：${skill.description}` : '',
    '---',
    skill.bodyMd,
    '</skill>',
  ].filter(Boolean).join('\n'));
  return ['<skills-active>', '以下技能由用户在本轮显式指定，请严格按其口径作答。', ...blocks, '</skills-active>'].join('\n');
}

/** 直接带正文的技能上限（正文进上下文，不能无限加）。 */
const MAX_ACTIVE_SKILLS = 5;
/** 只推荐给模型的技能上限。 */
const MAX_RECOMMENDED_SKILLS = 3;

export const EVIDENCE_SYSTEM_PROMPT = `
## 来源标注（强制）
- 文档类结论的依据必须来自 knowledge.search 的返回内容，并按 evidence:<ID> 形式标注来源 ID。
- 只能引用工具结果【可引用来源】块里列出的 ID；不要自己编 ID，也不要给出没有 ID 的来源。
- 命中带页码时，在 evidence:<ID> 之外同时标出 [文件名, p.N]，方便用户回看原件。
- 未检索到或工具报错时，如实说明「未检索到」，不要给出任何来源标注。`;

export interface RunOptions {
  identity: Identity;
  token: string;
  sessionId: string;
  message: string;
  appId?: string;
  model?: string;
  tools?: ToolSpec[];
  maxIterations?: number;
  /** 客户端断开时中断本次运行（仅流式路径使用） */
  signal?: AbortSignal;
  /** 技能目录段（`<skills-system>`）—— 只列名称与描述，正文另走 skill.read / @。 */
  skillCatalogPrompt?: string;
  /**
   * 用户在输入框里**显式 @ 的技能 id**（会话里挑好的技能）。
   *
   * 与「只做显示」的目录段不同：这些技能的**正文会被直接拼进系统提示** ——
   * 用户点名了，就不用等模型自己去发现、自己去取。
   */
  activeSkillIds?: string[];
}

/**
 * Agent 运行过程事件 —— 流式路径（`/ag-ui`）逐个抛出。
 *
 * 与 AG-UI 协议一一对应（在 `agui.ts` 里做映射）：
 *   reasoning_delta  → REASONING_MESSAGE_START / CONTENT / END
 *   text_delta        → TEXT_MESSAGE_CONTENT
 *   tool_call_start  → TOOL_CALL_START
 *   tool_call_args   → TOOL_CALL_ARGS
 *   tool_call_end    → TOOL_CALL_END
 *   tool_result      → TOOL_CALL_RESULT
 *   token_usage      → CUSTOM eap.token_usage（并汇入 STATE_SNAPSHOT）
 *   approval_pending / approval_decided → 自定义事件（HITL 等待态）
 *   subagent_*       → CUSTOM eap.subagent（预留：当前运行时无子 Agent 编排）
 */
export type AgentRunEvent =
  | { type: 'reasoning_delta'; delta: string }
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_call_start'; toolCallId: string; name: string; args: unknown }
  | { type: 'tool_call_args'; toolCallId: string; delta: string }
  | { type: 'tool_call_end'; toolCallId: string }
  | { type: 'tool_result'; toolCallId: string; ok: boolean; output: string }
  | { type: 'token_usage'; iteration: number; model: string; promptTokens: number; completionTokens: number; durationMs: number; final?: boolean }
  | { type: 'approval_pending'; toolCallId: string; approvalId: string; tool: string; args: unknown }
  | { type: 'approval_decided'; toolCallId: string; decision: string }
  | { type: 'subagent_start'; subagentId: string; name: string; task?: string }
  | { type: 'subagent_delta'; subagentId: string; delta: string }
  | { type: 'subagent_end'; subagentId: string; status: 'succeeded' | 'failed'; summary?: string }
  | { type: 'iteration'; iteration: number }
  | { type: 'done'; result: AgentResult }
  | { type: 'error'; error: string };

/** 事件回调可以是异步的（SSE 写出要等背压排空）；同步回调的返回值一律忽略。 */
export type AgentEventEmitter = (event: AgentRunEvent) => unknown;

export function selectHistoryWindow(
  history: MessageRecord[],
  maxMessages: number,
  maxChars: number,
): MessageRecord[] {
  const candidates = history.filter((message) => message.role !== 'system');
  const selected: MessageRecord[] = [];
  let chars = 0;
  for (let i = candidates.length - 1; i >= 0 && selected.length < maxMessages; i--) {
    const message = candidates[i];
    const size = message.content.length + (message.toolCalls ? JSON.stringify(message.toolCalls).length : 0);
    if (selected.length > 0 && chars + size > maxChars) break;
    if (selected.length === 0 && size > maxChars) {
      selected.unshift({
        ...message,
        content: `…${message.content.slice(-maxChars)}`,
        toolCalls: undefined,
        toolCallId: undefined,
      });
      break;
    }
    selected.unshift(message);
    chars += size;
  }
  while (selected[0]?.role === 'tool') selected.shift();
  return selected;
}

export class AgentRuntime {
  readonly middleware: MiddlewareChain;

  constructor(
    private readonly gateway: GatewayClient,
    private readonly toolkit: Toolkit,
    private readonly hitl: HitlManager,
    private readonly store: MetadataStore,
    private readonly opts: {
      maxIterations: number;
      maxHistoryMessages?: number;
      maxHistoryChars?: number;
      maxToolResultChars?: number;
      approvalTimeoutMs: number;
      defaultModel: string;
    },
  ) {
    this.middleware = new MiddlewareChain();
    this.middleware.use(metricsMiddleware());
  }

  async loadTools(token: string): Promise<ToolSpec[]> {
    return this.gateway.listTools(token);
  }

  /**
   * 装载**技能目录**。
   *
   * 与官方 AgentScope 的 `Toolkit.getSkillsPrompt()` 同构：目录段里只有
   * name / description / location，模型**看得到**有哪些技能；
   * 正文不在目录里 —— 要由模型按需调 `skill.read`（`AGENT_SKILL_AUTO_INVOKE` 默认开），
   * 或由用户 @ / 关键词规则直接带上。
   *
   * 目录拉不到时**不影响对话**（降级为「没有技能」），不因技能功能拖垮对话。
   */
  async loadSkillCatalog(token: string, appId?: string): Promise<{ data: SkillCatalogEntry[]; prompt: string }> {
    if (!config.agent.skillCatalogEnabled) return { data: [], prompt: '' };
    try {
      return await this.gateway.listSkillCatalog(token, appId);
    } catch (err) {
      log.warn('技能目录读取失败，本次对话不带技能目录', { error: String(err) });
      return { data: [], prompt: '' };
    }
  }

  /**
   * 解析本轮「要带哪些技能」。
   *
   * 三个来源合并（去重）：
   *  · **用户显式 @ 的**（`opts.activeSkillIds`）—— 用户点名，最强；
   *  · **会话常驻的**（`sessions.skill_ids`）—— 用户在这个会话里钉住的；
   *  · **规则命中的 body 组**（关键词命中）—— 平台规则。
   *
   * 上限：`body` 最多 5 张（正文进上下文，不能无限加），
   * `recommend` 最多 3 张（只给 name/description，成本低）。
   */
  private async resolveSkills(opts: RunOptions): Promise<{ body: string[]; recommend: string[]; triggerIds: string[] }> {
    const body = new Set<string>();
    const recommend = new Set<string>();
    for (const id of opts.activeSkillIds ?? []) {
      const value = String(id ?? '').trim();
      if (value) body.add(value);
    }
    // —— 会话常驻
    try {
      const session = await this.store.getSession(opts.sessionId);
      for (const id of session?.skillIds ?? []) {
        const value = String(id ?? '').trim();
        if (value) body.add(value);
      }
    } catch (err) {
      log.warn('会话常驻技能读取失败', { sessionId: opts.sessionId, error: String(err) });
    }
    // —— 关键词规则
    const triggerIds: string[] = [];
    try {
      const triggers = await this.gateway.listSkillTriggers(opts.token, opts.appId);
      const matched = matchSkillTriggers(triggers, opts.message ?? '');
      for (const id of matched.body) body.add(id);
      for (const id of matched.recommend) recommend.add(id);
      triggerIds.push(...matched.triggerIds);
      if (matched.triggerIds.length > 0) {
        // 命中统计走旁路：失败不影响本轮对话。
        void this.gateway.recordSkillTriggerHits(opts.token, matched.triggerIds)
          .catch((err) => log.warn('触发规则命中上报失败', { error: String(err) }));
      }
    } catch (err) {
      log.warn('技能触发规则读取失败，本轮不带规则命中的技能', { error: String(err) });
    }
    return {
      body: [...body].slice(0, MAX_ACTIVE_SKILLS),
      recommend: [...recommend].slice(0, MAX_RECOMMENDED_SKILLS),
      triggerIds,
    };
  }

  /**
   * 装载**用户显式激活**的技能正文。
   *
   * 与目录段（只做显示）不同：这里取的是**正文** —— 用户在输入框 @ 了它，
   * 就等于点名要按这个技能的口径作答。
   *
   * 拉不到就跳过（技能是增强不是前提），不让整轮对话失败。
   */
  async loadActiveSkills(
    token: string,
    ids: readonly string[] | undefined,
    appId?: string,
  ): Promise<{ name: string; description: string; bodyMd: string }[]> {
    const wanted = (ids ?? []).map((id) => String(id ?? '').trim()).filter((id) => id.length > 0);
    if (wanted.length === 0) return [];
    const out: { name: string; description: string; bodyMd: string }[] = [];
    for (const id of wanted.slice(0, 5)) {
      try {
        const content = await this.gateway.getSkillContent(token, id, appId);
        if (content) out.push(content);
      } catch (err) {
        log.warn('技能正文读取失败，跳过该技能', { skillId: id, error: String(err) });
      }
    }
    return out;
  }

  /** 兼容工具管理接口；对话运行使用 loadTools 返回的独立快照。 */
  async refreshTools(token: string): Promise<number> {
    const specs = await this.loadTools(token);
    this.toolkit.replaceAll(specs);
    return specs.length;
  }

  /** 非流式运行（保持既有 `/api/chat` 行为不变） */
  async run(opts: RunOptions): Promise<AgentResult> {
    return this.execute(opts);
  }

  /**
   * 流式运行 —— 逐事件回调，供 `/ag-ui` 的 SSE 端点消费。
   *
   * 与 `run()` 共用同一套 ReAct 循环，区别只在模型调用走网关的流式端口。
   */
  async runStream(opts: RunOptions, emit: AgentEventEmitter): Promise<AgentResult> {
    return this.execute(opts, emit);
  }

  /**
   * 核验答案里的引用并附上核验块（Batch 2 / C1）。
   *
   * **开关关闭时原样返回** —— 证据链**默认开**（2026-12-10 用户拍板）。
   *
   * **核验失败不阻断回答** —— 首版只做提示、不硬阻断：
   * 拿不到核验结论时宁可原样返回，也不把用户的答案吞掉。
   */
  private async verifyCitations(
    answer: string,
    opts: RunOptions,
    allowedEvidenceIds?: ReadonlySet<string>,
  ): Promise<string> {
    if (!config.evidence.enabled) return answer;
    try {
      const verification = await verifyAnswerCitations({
        answer,
        store: this.store,
        identity: opts.identity,
        sessionId: opts.sessionId,
        allowedEvidenceIds,
      });
      return appendVerificationBlock(answer, verification.block);
    } catch (err) {
      log.warn('引用核验失败（不阻断回答）', {
        sessionId: opts.sessionId,
        error: String(err),
      });
      return answer;
    }
  }

  /**
   * 把「流结束后才追加的那一段」**补发**给客户端。
   *
   * ## 为什么必须补发
   *
   * 【来源核验】块是**流式增量发完之后**才算出来的（要读库复核记录与文档状态），
   * 算完只写库 + 作为返回值 —— 客户端手里只有模型的原始正文，
   * 于是**界面永远看不到那一块**（浏览器端到端实测过这个坑）。
   *
   * `agui.ts` 那边 `runStream()` 一返回就 `TEXT_MESSAGE_END` 收口消息，
   * 所以补发必须发生在**收口之前**（即本方法内部）。
   *
   * ## 只补「追加的那一段」
   *
   * 补发整段会导致正文重复；内容对不上（`final` 不是 `base` 的前缀）时
   * **宁可不发** —— 也不往客户端塞一段对不上的文字。
   */
  private async emitFinalSuffix(
    emit: AgentEventEmitter | undefined,
    base: string,
    final: string,
  ): Promise<void> {
    if (!emit) return;
    if (final === base) return;
    if (!final.startsWith(base)) return;
    const suffix = final.slice(base.length);
    if (!suffix) return;
    await emit({ type: 'text_delta', delta: suffix });
  }

  private async execute(opts: RunOptions, emit?: AgentEventEmitter): Promise<AgentResult> {
    const traceId = uuid().replace(/-/g, '');
    const maxIterations = opts.maxIterations ?? this.opts.maxIterations;
    // **本轮**签发的证据 ID 全集：只认它们，挡住「从历史消息里抄上一轮的 evidence:<id>」
    // （对话路径没有 workflow runId 可绑定，见 platform-core/evidence.ts 的本轮限定）。
    const turnEvidenceIds = new Set<string>();

    // —— 组装上下文
    const history = selectHistoryWindow(
      await this.store.listMessages(opts.sessionId),
      this.opts.maxHistoryMessages ?? 32,
      this.opts.maxHistoryChars ?? 32_000,
    );
    // 技能目录段（官方 AgentScope 同构）：只暴露 name/description/location。
    // 正文不在目录里 —— 用户 @ / 关键词规则直接带上，其余由模型按需 skill.read。
    const resolved = await this.resolveSkills(opts);
    const activeSkills = await this.loadActiveSkills(opts.token, resolved.body, opts.appId);
    // 推荐组只要 name/description —— 目录接口已经给全了，不用再拉一次正文。
    const recommended = (opts.skillCatalogPrompt ? await this.loadSkillCatalog(opts.token, opts.appId) : { data: [], prompt: '' })
      .data.filter((entry) => resolved.recommend.includes(entry.id) || resolved.recommend.includes(entry.skillId));
    const systemContent = buildAgentSystemContent({
      evidenceEnabled: config.evidence.enabled,
      skillPrompt: opts.skillCatalogPrompt,
      activeSkillPrompt: renderActiveSkillsPrompt(activeSkills),
      recommendedSkillPrompt: renderRecommendedSkillsPrompt(recommended),
    });
    const messages: any[] = [
      {
        role: 'system',
        content: systemContent,
      },
      ...history
        .filter((m) => m.role !== 'system')
        .map((m) => ({
          role: m.role,
          content: m.content,
          ...(m.toolCalls ? { tool_calls: m.toolCalls } : {}),
          ...(m.toolCallId ? { tool_call_id: m.toolCallId } : {}),
        })),
      { role: 'user', content: opts.message },
    ];

    await this.store.appendMessage({
      id: uuid(),
      sessionId: opts.sessionId,
      role: 'user',
      content: opts.message,
      createdAt: new Date().toISOString(),
      traceId,
    });

    const ctx: AgentContext = {
      identity: opts.identity,
      sessionId: opts.sessionId,
      traceId,
      appId: opts.appId,
      iteration: 0,
      messages,
    };

    const toolCallTrace: AgentResult['toolCalls'] = [];
    const runToolkit = new Toolkit();
    runToolkit.replaceAll(opts.tools ?? this.toolkit.specs());
    const toolSchemas = runToolkit.toFunctionSchemas();
    /** 流式路径的工具调用分片累积（按 index） */
    const toolCallAcc = new Map<number, { id: string; name: string; args: string; announced: boolean }>();

    try {
      for (let iteration = 1; iteration <= maxIterations; iteration++) {
        ctx.iteration = iteration;
        // 客户端断开时立刻停下，避免继续消耗模型额度
        if (opts.signal?.aborted) throw new Error('请求已取消（客户端已断开）');
        await emit?.({ type: 'iteration', iteration });
        await this.middleware.before(ctx);

        const chatArgs = {
          model: opts.model ?? this.opts.defaultModel,
          messages,
          tools: toolSchemas.length ? toolSchemas : undefined,
          sessionId: opts.sessionId,
          appId: opts.appId,
          signal: opts.signal,
        };
        const iterationStartedAt = Date.now();
        const resp = await (async () => {
          try {
            return emit
              ? await this.gateway.streamChat(opts.token, chatArgs, async (d) => {
              if (d.reasoningDelta) {
                await emit({ type: 'reasoning_delta', delta: d.reasoningDelta });
              }
              if (d.contentDelta) {
                await emit({ type: 'text_delta', delta: d.contentDelta });
              }
              if (d.toolCallDelta) {
                const t = d.toolCallDelta;
                const acc = toolCallAcc.get(t.index);
                if (!acc) {
                  toolCallAcc.set(t.index, {
                    id: t.id ?? `call_${t.index}`,
                    name: t.name ?? '',
                    args: '',
                    announced: false,
                  });
                } else {
                  if (t.name && !acc.name) acc.name = t.name;
                  if (t.argumentsDelta) acc.args += t.argumentsDelta;
                }
                const cur = toolCallAcc.get(t.index)!;
                if (t.name && !cur.announced) {
                  cur.announced = true;
                  await emit({
                    type: 'tool_call_start',
                    toolCallId: cur.id,
                    name: cur.name,
                    args: {},
                  });
                }
                if (t.argumentsDelta) {
                  await emit({ type: 'tool_call_args', toolCallId: cur.id, delta: t.argumentsDelta });
                }
              }
            })
              : await this.gateway.chat(opts.token, chatArgs);
          } catch (err) {
            // 流中途失败也要把已发出的工具调用收口 —— 否则前端永远停在「工具执行中」
            if (emit) {
              for (const acc of toolCallAcc.values()) {
                if (acc.announced) await emit({ type: 'tool_call_end', toolCallId: acc.id });
              }
              toolCallAcc.clear();
            }
            throw err;
          }
        })();

        // 工具调用分片收口：逐个发 TOOL_CALL_END
        if (emit) {
          for (const acc of toolCallAcc.values()) {
            if (acc.announced) await emit({ type: 'tool_call_end', toolCallId: acc.id });
          }
          toolCallAcc.clear();
          await emit({
            type: 'token_usage',
            iteration,
            model: chatArgs.model,
            promptTokens: resp.promptTokens ?? 0,
            completionTokens: resp.completionTokens ?? 0,
            durationMs: Date.now() - iterationStartedAt,
          });
        }

        // —— 无工具调用 → 最终答案
        if (!resp.toolCalls.length) {
          const raw = resp.content;
          const content = await this.verifyCitations(raw, opts, turnEvidenceIds);
          // 核验块是流结束后才算出来的 → **必须补发**，否则界面看不到【来源核验】。
          await this.emitFinalSuffix(emit, raw, content);
          const result: AgentResult = {
            content,
            iterations: iteration,
            toolCalls: toolCallTrace,
            traceId,
          };
          await this.store.appendMessage({
            id: uuid(),
            sessionId: opts.sessionId,
            role: 'assistant',
            content,
            createdAt: new Date().toISOString(),
            traceId,
          });
          await this.middleware.after(ctx, result);
          return result;
        }

        // —— 记录 assistant 的工具调用
        messages.push({
          role: 'assistant',
          content: resp.content ?? '',
          tool_calls: resp.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
          })),
        });

        for (const tc of resp.toolCalls) {
          const spec = runToolkit.get(tc.name)?.spec;
          let confirmationId: string | undefined;

          // —— HITL：需人工确认的工具
          if (spec?.requiresConfirmation) {
            // ⚠ Batch 2 / C6：受限身份（属性未确认）不得发起写操作 ——
            // 审批单一旦生成，管理员批准就等于替它完成了写入。
            const restricted = restrictedWriteReason(opts.identity, tc.name);
            if (restricted) throw new Error(restricted);
            const approval = await this.hitl.request({
              identity: opts.identity,
              sessionId: opts.sessionId,
              traceId,
              tool: tc.name,
              args: tc.arguments,
              reason: `工具 ${tc.name} 属于敏感写操作，按平台规则需人工确认后执行`,
            });
            await emit?.({
              type: 'approval_pending',
              toolCallId: tc.id,
              approvalId: approval.id,
              tool: tc.name,
              args: tc.arguments,
            });
            const decision = await this.hitl.wait(approval.id, this.opts.approvalTimeoutMs, opts.signal);
            await emit?.({ type: 'approval_decided', toolCallId: tc.id, decision });
            if (decision !== 'approved') {
              const msg =
                decision === 'rejected'
                  ? `工具 ${tc.name} 已被人工审批驳回，未执行。请根据该结果继续回答。`
                  : decision === 'cancelled'
                    ? `工具 ${tc.name} 所属运行已取消，未执行。请根据该结果继续回答。`
                    : `工具 ${tc.name} 的人工审批超时，未执行。请根据该结果继续回答。`;
              // 工具已被否决同样要回一个结果事件 —— 否则前端会一直挂在「等待工具返回」态
              await emit?.({ type: 'tool_result', toolCallId: tc.id, ok: false, output: msg });
              messages.push({ role: 'tool', tool_call_id: tc.id, content: msg });
              toolCallTrace.push({ name: tc.name, args: tc.arguments, ok: false, output: msg });
              continue;
            }
            confirmationId = approval.id;
          }

          // —— 经网关调用工具
          const outcome = await this.gateway.callTool(opts.token, {
            serverId: spec?.serverId ?? 'unknown',
            tool: tc.name,
            args: tc.arguments,
            traceId,
            approvalId: confirmationId,
            sessionId: opts.sessionId,
            appId: opts.appId,
            signal: opts.signal,
          });

          const rawToolMessage = outcome.ok
            ? outcome.content
            : `工具 ${tc.name} 调用失败：${outcome.content}`;
          const maxToolChars = this.opts.maxToolResultChars ?? 20_000;
          const toolMessage = rawToolMessage.length > maxToolChars
            ? `${rawToolMessage.slice(0, maxToolChars)}\n…（工具结果过长，已截断）`
            : rawToolMessage;
          for (const evidenceId of extractEvidenceCitations(rawToolMessage)) turnEvidenceIds.add(evidenceId);
          await emit?.({ type: 'tool_result', toolCallId: tc.id, ok: outcome.ok, output: toolMessage });
          messages.push({ role: 'tool', tool_call_id: tc.id, content: toolMessage });
          toolCallTrace.push({
            name: tc.name,
            args: tc.arguments,
            ok: outcome.ok,
            output: outcome.content.slice(0, 2000),
          });
        }
      }

      // —— 达到最大迭代：强制收尾
      const finalStartedAt = Date.now();
      const finalResp = await this.gateway.chat(opts.token, {
        model: opts.model ?? this.opts.defaultModel,
        messages: [
          ...messages,
          {
            role: 'user',
            content:
              '已达最大工具调用轮次，请立即基于目前已有信息给出最终结论。' +
              '要求：① 先给结论；② 列出已核实的数据与来源；③ 明确说明哪些部分未能完成及原因。' +
              '不要再调用任何工具，直接输出答案。',
          },
        ],
        maxTokens: 8192,
        sessionId: opts.sessionId,
        appId: opts.appId,
        signal: opts.signal,
      });
      if (emit) {
        await emit({
          type: 'token_usage',
          iteration: maxIterations,
          model: opts.model ?? this.opts.defaultModel,
          promptTokens: finalResp.promptTokens ?? 0,
          completionTokens: finalResp.completionTokens ?? 0,
          durationMs: Date.now() - finalStartedAt,
          final: true,
        });
      }

      const rawFinalContent =
        finalResp.content.trim() ||
        '已达到最大工具调用轮次，但模型未输出最终答案。已完成的工具调用结果：\n' +
          toolCallTrace
            .filter((t) => t.ok)
            .map((t, i) => `${i + 1}. ${t.name}：${(t.output ?? '').slice(0, 300)}`)
            .join('\n');
      const finalContent = await this.verifyCitations(rawFinalContent, opts, turnEvidenceIds);
      // 同上：达到最大轮次时算出来的核验块也要补发（否则最后一段正文缺核验块）。
      await this.emitFinalSuffix(emit, rawFinalContent, finalContent);

      await this.store.appendMessage({
        id: uuid(),
        sessionId: opts.sessionId,
        role: 'assistant',
        content: finalContent,
        createdAt: new Date().toISOString(),
        traceId,
      });

      const result: AgentResult = {
        content: finalContent,
        iterations: maxIterations,
        toolCalls: toolCallTrace,
        traceId,
      };
      await this.middleware.after(ctx, result);
      return result;
    } catch (err) {
      await this.middleware.onError(ctx, err);
      throw err;
    }
  }
}
