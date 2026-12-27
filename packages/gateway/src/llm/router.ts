/**
 * LLM 路由 —— 虚拟模型、多 Provider 接入、Failover 链（见 4.3 / 4.4）。
 *
 * AgentScope 侧只感知虚拟模型名（如 smart-model），不感知真实 Provider（见 4.1 关键配置）。
 */
import {
  config,
  createLogger,
  identityIsRestricted,
  identityRestrictionMessage,
  monthKey,
  uuid,
  type ChatMessage,
  type Identity,
  type MetadataStore,
  type ToolCall,
  type ToolSpec,
  type VirtualModel,
} from '@eap/platform-core';
import { computeCost, estimateCost } from './pricing.js';
import {
  ProviderError,
  ProviderRegistry,
  egressClassOf,
  strictEgressClassOf,
  type ProviderChatResult,
  type ProviderStreamDelta,
} from './providers.js';
import type { BudgetService } from './budget.js';
import type { PolicyEngine } from '../policy/engine.js';
import type { GuardrailService } from '../guardrails/index.js';
import type { AuditService, WorkflowAuditContext } from '../audit/service.js';
import { orderRouteTargets, parseVirtualModel } from './model-config.js';

const log = createLogger('gateway:router');

/** 默认虚拟模型 —— 对应 4.4 Failover 链表 */
export const DEFAULT_VIRTUAL_MODELS: VirtualModel[] = [
  {
    name: 'smart-model',
    description: '主力对话 / 工具调用。MiniMax-M3.1-Flash → MiniMax-M3 → DeepSeek-chat → GPT-4o 兜底',
    scenarios: ['日常对话', '工具调用', 'Agent 主推理'],
    enabled: true,
    targets: [
      { provider: 'minimax', model: 'MiniMax-M3.1-Flash', role: 'primary', weight: 100 },
      { provider: 'minimax', model: 'MiniMax-M3', role: 'fallback' },
      { provider: 'deepseek', model: 'DeepSeek-chat', role: 'fallback' },
      { provider: 'openai', model: 'gpt-4o', role: 'fallback' },
    ],
  },
  {
    name: 'reasoning-model',
    description: '复杂推理。MiniMax-M3 → DeepSeek-R1 → GPT-4o 兜底',
    scenarios: ['复杂推理', '多步规划'],
    enabled: true,
    targets: [
      { provider: 'minimax', model: 'MiniMax-M3', role: 'primary' },
      { provider: 'deepseek', model: 'DeepSeek-R1', role: 'fallback' },
      { provider: 'openai', model: 'gpt-4o', role: 'fallback' },
    ],
  },
  {
    name: 'long-doc-model',
    description: '长文档分析。MiniMax-M3 → 通义 qwen-long',
    scenarios: ['长文档分析', '合同审阅'],
    enabled: true,
    targets: [
      { provider: 'minimax', model: 'MiniMax-M3', role: 'primary' },
      { provider: 'qwen', model: 'qwen-long', role: 'fallback' },
    ],
  },
  {
    name: 'fast-model',
    description: '轻量高并发场景。MiniMax-M2.7-highspeed → MiniMax-M3.1-Flash',
    scenarios: ['意图分类', '标题生成', '简单改写'],
    enabled: true,
    targets: [
      { provider: 'minimax', model: 'MiniMax-M2.7-highspeed', role: 'primary' },
      { provider: 'minimax', model: 'MiniMax-M3.1-Flash', role: 'fallback' },
    ],
  },
  {
    name: 'minimax',
    description: 'MiniMax 专用模型名（只落 MiniMax，不跨厂商 failover）。M3.1-Flash → M3',
    scenarios: ['RAGFlow 等第三方组件', '指定厂商'],
    enabled: true,
    targets: [
      { provider: 'minimax', model: 'MiniMax-M3.1-Flash', role: 'primary', weight: 100 },
      { provider: 'minimax', model: 'MiniMax-M3', role: 'fallback' },
    ],
  },
  {
    name: 'minimax-public',
    description:
      'MiniMax 公有云（开放平台 api.minimax.cn，走网关与出网代理）。M3.1-Flash → M3，只在 MiniMax 内降级',
    scenarios: ['RAGFlow 等第三方组件', '指定厂商', '公有云账号'],
    enabled: true,
    targets: [
      { provider: 'minimax-public', model: 'MiniMax-M3.1-Flash', role: 'primary', weight: 100 },
      { provider: 'minimax-public', model: 'MiniMax-M3', role: 'fallback' },
    ],
  },
  {
    name: 'embedding-model',
    description: `本地 TEI 嵌入（${config.llm.teiModel}），数据不出域`,
    scenarios: ['向量化'],
    enabled: true,
    targets: [{ provider: 'tei', model: config.llm.teiModel, role: 'primary' }],
  },
];

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  temperature?: number;
  maxTokens?: number;
  sessionId?: string;
  appId?: string;
  traceId?: string;
  workflow?: WorkflowAuditContext;
  signal?: AbortSignal;
}

export interface ChatResult {
  id: string;
  model: string;
  content: string;
  toolCalls: ToolCall[];
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  provider: string;
  realModel: string;
  account?: string;
  /** 推理模型的思考内容（与正文分离；流式路径同时逐段回调 reasoningDelta） */
  thinking?: string;
  /** Failover 链上实际经历的跳转变量 */
  failover: { from: string; to: string; reason: string }[];
  traceId: string;
}

export interface EmbedRequest {
  model: string;
  /** OpenAI 兼容：字符串或字符串数组 */
  input: string | string[];
  sessionId?: string;
  appId?: string;
  traceId?: string;
  workflow?: WorkflowAuditContext;
}

export interface EmbedResult {
  id: string;
  model: string;
  embeddings: number[][];
  dimensions: number;
  provider: string;
  realModel: string;
  traceId: string;
}


/**
 * 策略拒绝 → 可公开的错误码。
 *
 * 为什么要有这个码：`ProviderError.message` 里写的是内部原因（策略名、配置口径），
 * 会原样进 HTTP 响应的 `error.message`；而 agent-core 出于净化要求会把 401/403
 * 一律折成「当前身份无权执行该操作」→ 终端用户看不出真实原因（例如涉密身份
 * 不能走商业模型）。带上稳定的公开码后，上层可以只按码映射**公开安全**的文案，
 * 不把内部 `message` 透给用户。
 */
function policyDenialCode(matched: readonly string[]): string {
  if (matched.includes('deny-confidential-egress')) return 'confidential_egress_denied';
  if (matched.includes('deny-unconfirmed-identity-egress')) return 'identity_restricted';
  return 'policy_denied';
}

export class LlmRouter {
  constructor(
    private readonly providers: ProviderRegistry,
    private readonly budget: BudgetService,
    private readonly policy: PolicyEngine,
    private readonly guardrails: GuardrailService,
    private readonly audit: AuditService,
    private readonly store: MetadataStore,
    private readonly random: () => number = Math.random,
  ) {}

  /** 初始化虚拟模型到存储 */
  async seedVirtualModels(): Promise<void> {
    const existing = await this.store.listVirtualModels();
    const have = new Map(existing.map((m) => [m.name, m]));
    for (const m of DEFAULT_VIRTUAL_MODELS) {
      const prev = have.get(m.name);
      if (!prev) {
        await this.store.upsertVirtualModel(m);
        continue;
      }
      // 配置驱动的字段（当前只有 TEI 模型名）跟随环境变量更新，
      // 其余字段以存储为准，避免覆盖管理面的人工调整
      const prevTei = prev.targets.find((t) => t.provider === 'tei');
      const nextTei = m.targets.find((t) => t.provider === 'tei');
      if (prevTei && nextTei && prevTei.model !== nextTei.model) {
        const merged: VirtualModel = {
          ...prev,
          targets: prev.targets.map((t) =>
            t.provider === 'tei' ? { ...t, model: nextTei.model } : t,
          ),
        };
        await this.store.upsertVirtualModel(merged);
        log.info('虚拟模型目标已随配置更新', { model: m.name, from: prevTei.model, to: nextTei.model });
      }
    }
    // 环境变量覆盖
    const raw = process.env.EAP_VIRTUAL_MODELS_JSON;
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as VirtualModel[];
        for (const value of parsed) {
          try {
            const model = parseVirtualModel(value);
            await this.store.upsertVirtualModel(model);
          } catch (err) {
            log.error('EAP_VIRTUAL_MODELS_JSON 中存在无效模型，已跳过', { error: String(err) });
          }
        }
        log.info('虚拟模型环境变量覆盖已处理', { count: parsed.length });
      } catch (err) {
        log.error('EAP_VIRTUAL_MODELS_JSON 解析失败', { error: String(err) });
      }
    }
  }

  async listVirtualModels(): Promise<VirtualModel[]> {
    return this.store.listVirtualModels();
  }

  /**
   * 主路由方法。顺序：
   *   1) 虚拟模型解析 + 租户模型白名单
   *   2) 策略评估（Cedar/CEL）
   *   3) 预算预检（三级）
   *   4) Guardrails（注入检测 / 数据分级 / 脱敏）
   *   5) Failover 链逐个尝试
   *   6) 记账 + 审计
   */
  async chat(
    req: ChatRequest,
    identity: Identity,
    /**
     * 可选的流式回调。
     *
     * 传入后：
     *   - 适配器实现了 `chatStream` → 走真实上游流式，逐块回调；
     *   - 适配器未实现 → 回退到一次性 `chat()`，把完整正文当成一个大增量回调。
     * 不传该参数时行为与改造前**完全一致**（既有调用方零影响）。
     */
    onContentDelta?: (delta: ProviderStreamDelta) => void,
  ): Promise<ChatResult> {
    const traceId = req.traceId ?? uuid().replace(/-/g, '');
    const requestId = `chatcmpl-${uuid().replace(/-/g, '')}`;

    // —— 1) 虚拟模型
    const vm = await this.store.getVirtualModel(req.model);
    if (!vm || !vm.enabled) {
      throw new ProviderError(`虚拟模型 '${req.model}' 不存在或已禁用`, 404, false, 'gateway');
    }

    const tenant = await this.store.getTenant(identity.tenantId);
    if (!tenant || !tenant.enabled) {
      throw new ProviderError(`租户 ${identity.tenantId} 不存在或已禁用`, 403, false, 'gateway');
    }
    if (tenant.models.length > 0 && !tenant.models.includes(vm.name)) {
      throw new ProviderError(
        `租户模型白名单拒绝：${vm.name} 不在租户 ${tenant.id} 的允许列表内`,
        403,
        false,
        'gateway',
      );
    }

    // —— 2) 策略
    // 出网级别决定涉密主体是否放行（见 8.1）：虚拟模型只要含本地目标，
    // 涉密请求即可走本地路径；纯商业目标则被 deny-confidential-egress 拒绝。
    const routedTargets = vm.targets.map((target) => ({
      target,
      egress: this.providers.egressOf(target.provider),
    }));
    const targetEgress = routedTargets.map((target) => target.egress);
    const egress = egressClassOf(targetEgress);
    const decision = this.policy.evaluate({
      identity,
      service: 'llm',
      operation: 'chat',
      model: vm.name,
      egress,
    });
    if (!decision.allowed) {
      await this.audit.record({
        workflow: req.workflow,
        kind: 'llm',
        identity,
        traceId,
        model: vm.name,
        status: 'blocked',
        reason: decision.reason,
        sessionId: req.sessionId,
        appId: req.appId,
        detail: { matchedPolicies: decision.matched },
      });
      throw new ProviderError(decision.reason, 403, false, 'gateway', policyDenialCode(decision.matched));
    }

    // —— 3) 预算预检
    const maxTokens = req.maxTokens ?? 4096;
    const estimatedPromptTokens = Math.ceil(
      req.messages.reduce((total, message) => total + message.content.length, 0) / 2,
    );
    const budgetDecision = await this.budget.check(
      identity,
      req.appId,
      maxTokens + estimatedPromptTokens,
      // 成本维度的预检用虚拟模型主目标的价目估算：
      // 金额上限不能只靠 token 判定 —— 少量 token 的贵模型一样会超支。
      Math.max(0, ...vm.targets.map((target) => estimateCost(target.model, maxTokens + estimatedPromptTokens))),
    );
    if (!budgetDecision.allowed) {
      await this.audit.record({
        workflow: req.workflow,
        kind: 'llm',
        identity,
        traceId,
        model: vm.name,
        status: 'blocked',
        reason: budgetDecision.reason,
        sessionId: req.sessionId,
        appId: req.appId,
        detail: { scope: budgetDecision.scope, action: budgetDecision.action },
      });
      throw new ProviderError(
        budgetDecision.reason ?? '预算超限',
        429,
        false,
        'gateway',
        budgetDecision.code ?? 'budget_exceeded',
      );
    }
    if (budgetDecision.action === 'alert') {
      log.warn('预算告警', { reason: budgetDecision.reason, tenant: identity.tenantId });
      await this.audit.record({
        workflow: req.workflow,
        kind: 'llm',
        identity,
        traceId,
        model: vm.name,
        status: 'ok',
        reason: `预算告警：${budgetDecision.reason}`,
        sessionId: req.sessionId,
        appId: req.appId,
      });
    }

    // —— 4) Guardrails
    const guardrailEgress = identity.sensitivity === 'confidential'
      ? egress
      : strictEgressClassOf(targetEgress);
    const guardedMessages: ChatMessage[] = [];
    const allPiiHits: Record<string, number> = {};
    // —— ⚠ Batch 2 / C2 第二十批 · 门控契约 §3 第 8 条：
    //    **文本级密级判定**的结果，**顺手**在这里收集起来
    //    （护栏服务本来就算这个 —— `effectiveSensitivity` 是它的输出之一）。
    //
    //    为什么路由层要它：护栏那层的「涉密禁止出网」**可以关掉**
    //    （`GUARDRAILS_BLOCK_CONFIDENTIAL_EGRESS`），
    //    而**路由层的本地目标过滤是不可关的** ——
    //    把文本级判定也用到那一层，「涉密文本不出网」就**不再依赖那个开关**。
    //
    //    ⚠ 这里**只读护栏的输出**，不另调 `classifyText` ——
    //    路由层不该新增对护栏内部方法的依赖（既有测试的桩护栏也没有那个方法）。
    let textConfidential = false;
    for (const m of req.messages) {
      const g = this.guardrails.apply({
        text: m.content,
        sensitivity: identity.sensitivity,
        egress: guardrailEgress,
      });
      if (g.effectiveSensitivity === 'confidential') textConfidential = true;
      if (g.blocked) {
        await this.audit.record({
          workflow: req.workflow,
          kind: 'llm',
          identity,
          traceId,
          model: vm.name,
          status: 'blocked',
          reason: g.reason,
          sessionId: req.sessionId,
          appId: req.appId,
          detail: { injectionSignals: g.injectionSignals },
        });
        throw new ProviderError(g.reason ?? '护栏拦截', 400, false, 'gateway');
      }
      for (const h of g.piiHits) {
        allPiiHits[h.rule] = (allPiiHits[h.rule] ?? 0) + h.count;
      }
      guardedMessages.push({ ...m, content: g.text });
    }
    if (Object.keys(allPiiHits).length > 0) {
      log.info('PII 脱敏完成', { hits: allPiiHits, traceId });
    }

    // —— 5) Failover 链
    const failover: { from: string; to: string; reason: string }[] = [];
    // 涉密主体只允许本地推理目标 —— Failover 链里的商业目标一律跳过（见 8.1 数据分级与路由）。
    // 策略层已保证：纯商业目标的虚拟模型对涉密主体是 deny，不会走到这里。
    const confidential = identity.sensitivity === 'confidential';
    // ⚠ Batch 2 / C6：**受限身份**（属性未确认）同样不能走商业模型。
    //
    // 它与涉密主体的区别在于**理由与提示**：
    // - 涉密：数据不能出网 → 只能走本地推理目标（没配本地目标就拒）；
    // - 受限：用户身份属性没配，**不知道**能不能出网 → 一律不准出网。
    //
    // 两者都不能「换个目标就算了」—— 但提示口径必须不一样，
    // 否则用户会以为是自己数据涉密，而真因是「属性没配，去找管理员」。
    const restricted = identityIsRestricted(identity);

    // —— ⚠ Batch 2 / C2 第二十批 · 门控契约 §3 第 8 条：
    //    **文本级密级判定**提升到**这一层**（路由层的本地目标过滤，**不可关**）。
    //
    //    护栏那层能通过 `GUARDRAILS_BLOCK_CONFIDENTIAL_EGRESS` 关掉 ——
    //    以前**只有**它拦「文本被判为涉密」，而路由层的兜底只按
    //    **`identity.sensitivity`** 判（**管不到文本**）
    //    → 关掉开关，**声明为 internal 但文本含机密标记**的请求就能出网。
    //
    //    现在：文本被判为涉密（`textConfidential`，上面护栏循环里收集的）
    //    → **同样只保留本地目标**。
    //    ⇒ 开关**不再是**「能不能保护」的开关，只是「护栏那层是**直接拦截**
    //    还是**改走本地目标**」的开关 —— **保护本身不可关**。
    const localOnly = confidential || restricted || textConfidential;
    const targets = orderRouteTargets(
      localOnly
        ? routedTargets.filter((target) => target.egress === 'local').map((target) => target.target)
        : vm.targets,
      this.random,
    );
    if (localOnly && targets.length === 0) {
      const reason = restricted
        ? identityRestrictionMessage(identity)
        : textConfidential && !confidential
          ? `请求文本含机密内容，而虚拟模型 '${vm.name}' 无本地推理目标，涉密内容禁止出网（见 8.1）`
          : `虚拟模型 '${vm.name}' 无本地推理目标，涉密数据禁止出网（见 8.1）`;
      await this.audit.record({
        workflow: req.workflow,
        kind: 'llm',
        identity,
        traceId,
        model: vm.name,
        status: 'blocked',
        reason,
        sessionId: req.sessionId,
        appId: req.appId,
      });
      throw new ProviderError(reason, 403, false, 'gateway', localOnly ? (restricted ? 'identity_restricted' : 'confidential_egress_denied') : undefined);
    }
    let lastError: ProviderError | undefined;
    /**
     * 本次业务请求在**所有**尝试上消耗的用量（按真实模型名分桶）。
     *
     * 厂商对每次请求都计费：被丢弃的重试、空回复重试、故障转移里的前一站，
     * 这些消耗都是真金白银。只记最后一次成功尝试，台账就会系统性少于厂商账单，
     * 而且差额恰好集中在故障时段 —— 那正是最需要看清成本的时候。
     */
    const attemptUsage = new Map<string, { promptTokens: number; completionTokens: number }>();
    const accumulateUsage = (model: string, promptTokens: number, completionTokens: number): void => {
      const bucket = attemptUsage.get(model) ?? { promptTokens: 0, completionTokens: 0 };
      bucket.promptTokens += promptTokens;
      bucket.completionTokens += completionTokens;
      attemptUsage.set(model, bucket);
    };
    /**
     * 失败出口补记已累计的用量（`requests: 0`）。
     *
     * 厂商对每次请求都计费：前面已成功的尝试、被丢弃的空回复重试，
     * 在这次请求整体失败时同样发生了费用 —— 不补记，台账就会在故障时段系统性少记。
     */
    const recordAttemptUsageOnFailure = async (): Promise<void> => {
      for (const [model, usage] of attemptUsage) {
        await this.budget.record(
          identity,
          req.appId,
          model,
          usage.promptTokens,
          usage.completionTokens,
          computeCost(model, usage.promptTokens, usage.completionTokens),
          { requests: 0 },
        );
      }
    };

    for (let i = 0; i < targets.length; i++) {
      const target = targets[i];
      if (target.provider === 'tei') {
        // 嵌入模型不支持对话接口 —— 引导走 /v1/embeddings
        lastError = new ProviderError(
          `嵌入模型 '${target.model}' 不支持对话接口，请调用 /v1/embeddings`,
          400,
          false,
          'tei',
        );
        failover.push({
          from: `${target.provider}/${target.model}`,
          to: targets[i + 1] ? `${targets[i + 1].provider}/${targets[i + 1].model}` : 'none',
          reason: lastError.message,
        });
        continue;
      }
      const adapter = this.providers.get(target.provider);
      if (!adapter) {
        lastError = new ProviderError(
          `provider '${target.provider}' 未配置或未连接`,
          503,
          true,
          target.provider,
        );
        failover.push({
          from: `${target.provider}/${target.model}`,
          to: targets[i + 1] ? `${targets[i + 1].provider}/${targets[i + 1].model}` : 'none',
          reason: lastError.message,
        });
        continue;
      }

      let attempt = 0;
      let result: ProviderChatResult | undefined;
      let emptyRetry = false;
      /**
       * 本次尝试是否已经向上层吐过增量。
       * 一旦吐过就不能再重试/故障转移 —— 客户端已经收到了半截内容，
       * 换模型重发会导致内容重复。只能在「还没吐出任何内容」时安全重试。
       */
      let emitted = false;
      while (attempt <= config.llm.maxRetries) {
        emitted = false;
        try {
          const input = {
            model: target.model,
            messages: guardedMessages,
            tools: req.tools,
            temperature: req.temperature,
            maxTokens: target.maxTokens ?? maxTokens,
            timeoutMs: config.llm.timeoutMs,
            account: target.account,
            signal: req.signal,
          };
          const call = async (maxTok: number): Promise<ProviderChatResult> => {
            const args = { ...input, maxTokens: maxTok };
            if (onContentDelta && adapter.chatStream) {
              const masker = this.guardrails.createStreamMasker((text) => {
                emitted = true;
                onContentDelta({ contentDelta: text });
              });
              const reasoningMasker = this.guardrails.createStreamMasker((text) => {
                emitted = true;
                onContentDelta({ reasoningDelta: text });
              });
              const r = await adapter.chatStream(args, (d) => {
                if (d.reasoningDelta) reasoningMasker.push(d.reasoningDelta);
                if (d.contentDelta) masker.push(d.contentDelta);
                if (d.toolCallDelta) {
                  masker.flush();
                  reasoningMasker.flush();
                  emitted = true;
                  onContentDelta({ toolCallDelta: d.toolCallDelta });
                }
              });
              masker.flush();
              reasoningMasker.flush();
              return r;
            }
            const r = await adapter.chat(args);
            if (onContentDelta && r.thinking) {
              const thinking = this.guardrails.maskOutput(r.thinking).text;
              emitted = true;
              onContentDelta({ reasoningDelta: thinking });
            }
            if (onContentDelta && r.content) {
              const text = this.guardrails.maskOutput(r.content).text;
              emitted = true;
              onContentDelta({ contentDelta: text });
            }
            return r;
          };

          result = await call(input.maxTokens);
          // 拿到响应就记账：这一步之后结果可能被丢弃（空回复重试），
          // 但厂商已经计费了。
          accumulateUsage(target.model, result.promptTokens, result.completionTokens);
          // 推理模型可能把输出预算全部消耗在 thinking 上，导致正文为空。
          // 无工具调用且正文为空时，用更大预算重试一次。
          if (
            result &&
            !result.toolCalls.length &&
            !result.content.trim() &&
            !emptyRetry
          ) {
            emptyRetry = true;
            log.warn('模型正文为空（可能输出预算被 thinking 占满），加大预算重试', {
              provider: target.provider,
              model: target.model,
            });
            result = await call((target.maxTokens ?? maxTokens) * 2);
            accumulateUsage(target.model, result.promptTokens, result.completionTokens);
          }
          break;
        } catch (err) {
          // 本次尝试失败就不能保留此前空响应等旧结果，否则错误会被误报成成功。
          result = undefined;
          if (emitted) {
            // 已经吐过增量，不能重试也不能故障转移 —— 直接上抛
            log.warn('流式已输出内容后失败，不重试', {
              provider: target.provider,
              error: String(err),
            });
            // 已吐过增量就意味着上游已开始计费：把此前累计的用量补记上再上抛
            await recordAttemptUsageOnFailure();
            throw err;
          }
          lastError = err instanceof ProviderError ? err : new ProviderError(String(err), 502, true, target.provider);
          attempt++;
          if (!lastError.retryable || attempt > config.llm.maxRetries) break;
          log.warn('provider 重试', { provider: target.provider, attempt, error: lastError.message });
        }
      }

      if (result) {
        // 正文仍为空时给出明确说明，避免静默返回空答案
        if (!result.content.trim() && !result.toolCalls.length) {
          result.content =
            '模型本次只产生了推理内容、未输出最终答案。' +
            '建议重试，或改用 reasoning-model 以外更适合直接作答的虚拟模型。';
        }
        const outputMask = this.guardrails.maskOutput(result.content);
        result.content = outputMask.text;

        // —— 6) 记账 + 审计
        // 按真实模型分桶入账：故障转移换了厂商，价格不同，必须分开计价。
        // 业务请求数只记一次（第一次桶），token 与成本全记。
        let firstBucket = true;
        let totalPromptTokens = 0;
        let totalCompletionTokens = 0;
        let totalCost = 0;
        for (const [model, usage] of attemptUsage) {
          const modelCost = computeCost(model, usage.promptTokens, usage.completionTokens);
          await this.budget.record(
            identity,
            req.appId,
            model,
            usage.promptTokens,
            usage.completionTokens,
            modelCost,
            { requests: firstBucket ? 1 : 0 },
          );
          totalPromptTokens += usage.promptTokens;
          totalCompletionTokens += usage.completionTokens;
          totalCost += modelCost;
          firstBucket = false;
        }
        await this.audit.record({
          workflow: req.workflow,
          kind: 'llm',
          identity,
          traceId,
          model: vm.name,
          provider: target.provider,
          promptTokens: totalPromptTokens,
          completionTokens: totalCompletionTokens,
          costUsd: totalCost,
          status: 'ok',
          sessionId: req.sessionId,
          appId: req.appId,
          detail: {
            realModel: target.model,
            account: target.account,
            failover,
            piiHits: allPiiHits,
            month: monthKey(),
          },
        });

        return {
          id: requestId,
          model: vm.name,
          content: result.content,
          toolCalls: result.toolCalls,
          // 用量与成本都是**本次请求全部尝试**的合计：
          // 返回值要能对得上厂商账单，而不是只反映最后一次成功。
          promptTokens: totalPromptTokens,
          completionTokens: totalCompletionTokens,
          costUsd: totalCost,
          provider: target.provider,
          realModel: target.model,
          account: target.account,
          ...(result.thinking ? { thinking: result.thinking } : {}),
          failover,
          traceId,
        };
      }

      const next = targets[i + 1];
      failover.push({
        from: `${target.provider}/${target.model}`,
        to: next ? `${next.provider}/${next.model}` : 'none',
        reason: lastError?.message ?? 'unknown',
      });
      log.warn('Failover 触发', {
        from: `${target.provider}/${target.model}`,
        to: next ? `${next.provider}/${next.model}` : 'none',
        reason: lastError?.message,
      });
    }

    await this.audit.record({
      workflow: req.workflow,
      kind: 'llm',
      identity,
      traceId,
      model: vm.name,
      status: 'error',
      reason: lastError?.message ?? '全部 Failover 目标失败',
      sessionId: req.sessionId,
      appId: req.appId,
      detail: { failover },
    });

    // 全部目标失败：此前已成功的尝试（空回复重试等）仍要记账
    await recordAttemptUsageOnFailure();

    throw new ProviderError(
      `所有 Failover 目标均失败：${lastError?.message ?? '未知错误'}`,
      lastError?.status ?? 502,
      false,
      'gateway',
    );
  }

  /**
   * 嵌入路由 —— 对应 4.2「本地 Embedding，数据不出域」。
   *
   * 与 chat 的差异：
   *   - 只允许 TEI（内网）Provider，禁止走商业 API
   *   - 不计费（本地推理），但仍受租户预算熔断与应用级 QPS 限流保护
   *   - 输入同样过护栏（PII 脱敏 + 注入检测）
   */
  async embed(req: EmbedRequest, identity: Identity): Promise<EmbedResult> {
    const traceId = req.traceId ?? uuid().replace(/-/g, '');
    const requestId = `embed-${uuid().replace(/-/g, '')}`;
    const inputs = Array.isArray(req.input) ? req.input : [req.input];
    if (!inputs.length || inputs.every((s) => !s || !s.trim())) {
      throw new ProviderError('input 不能为空', 400, false, 'gateway');
    }

    // —— 1) 虚拟模型（必须是嵌入型模型）
    const vm = await this.store.getVirtualModel(req.model);
    if (!vm || !vm.enabled) {
      throw new ProviderError(`虚拟模型 '${req.model}' 不存在或已禁用`, 404, false, 'gateway');
    }
    const target = vm.targets.find((t) => t.provider === 'tei');
    if (!target) {
      throw new ProviderError(
        `虚拟模型 '${req.model}' 未配置 TEI 嵌入目标，不能用于向量化`,
        400,
        false,
        'gateway',
      );
    }

    const tenant = await this.store.getTenant(identity.tenantId);
    if (!tenant || !tenant.enabled) {
      throw new ProviderError(`租户 ${identity.tenantId} 不存在或已禁用`, 403, false, 'gateway');
    }
    if (tenant.models.length > 0 && !tenant.models.includes(vm.name)) {
      throw new ProviderError(
        `租户模型白名单拒绝：${vm.name} 不在租户 ${tenant.id} 的允许列表内`,
        403,
        false,
        'gateway',
      );
    }

    // —— 2) 策略
    // TEI 是内网本地推理（数据不出域）—— 涉密主体同样允许走这条路径（见 8.1）
    const decision = this.policy.evaluate({
      identity,
      service: 'llm',
      operation: 'embed',
      model: vm.name,
      egress: 'local',
    });
    if (!decision.allowed) {
      await this.audit.record({
        workflow: req.workflow,
        kind: 'llm',
        identity,
        traceId,
        model: vm.name,
        status: 'blocked',
        reason: decision.reason,
        sessionId: req.sessionId,
        appId: req.appId,
        detail: { matchedPolicies: decision.matched, operation: 'embed' },
      });
      throw new ProviderError(decision.reason, 403, false, 'gateway', policyDenialCode(decision.matched));
    }

    // —— 3) 预算预检（本地推理不计费，但仍受熔断/QPS 保护）
    const estimatedTokens = Math.ceil(inputs.join('\n').length / 2);
    const budgetDecision = await this.budget.check(identity, req.appId, estimatedTokens);
    if (!budgetDecision.allowed) {
      await this.audit.record({
        workflow: req.workflow,
        kind: 'llm',
        identity,
        traceId,
        model: vm.name,
        status: 'blocked',
        reason: budgetDecision.reason,
        sessionId: req.sessionId,
        appId: req.appId,
        detail: { scope: budgetDecision.scope, action: budgetDecision.action, operation: 'embed' },
      });
      throw new ProviderError(
        budgetDecision.reason ?? '预算超限',
        429,
        false,
        'gateway',
        budgetDecision.code ?? 'budget_exceeded',
      );
    }

    // —— 4) 护栏
    const guarded: string[] = [];
    const allPiiHits: Record<string, number> = {};
    for (const text of inputs) {
      const g = this.guardrails.apply({
        text,
        sensitivity: identity.sensitivity,
        egress: 'local',
      });
      if (g.blocked) {
        await this.audit.record({
          workflow: req.workflow,
          kind: 'llm',
          identity,
          traceId,
          model: vm.name,
          status: 'blocked',
          reason: g.reason,
          sessionId: req.sessionId,
          appId: req.appId,
          detail: { injectionSignals: g.injectionSignals, operation: 'embed' },
        });
        throw new ProviderError(g.reason ?? '护栏拦截', 400, false, 'gateway');
      }
      for (const h of g.piiHits) {
        allPiiHits[h.rule] = (allPiiHits[h.rule] ?? 0) + h.count;
      }
      guarded.push(g.text);
    }

    // —— 5) 调用 TEI
    const tei = this.providers.getTei();
    if (!tei) {
      throw new ProviderError('TEI 嵌入服务未配置（TEI_BASE_URL 为空）', 503, false, 'tei');
    }
    const embeddings = await tei.embed(guarded);
    if (!embeddings.length) {
      throw new ProviderError('TEI 未返回向量结果', 502, true, 'tei');
    }

    // —— 6) 审计
    await this.audit.record({
      workflow: req.workflow,
      kind: 'llm',
      identity,
      traceId,
      model: vm.name,
      provider: 'tei',
      promptTokens: estimatedTokens,
      completionTokens: 0,
      costUsd: 0,
      status: 'ok',
      sessionId: req.sessionId,
      appId: req.appId,
      detail: {
        realModel: target.model,
        operation: 'embed',
        inputs: inputs.length,
        dimensions: embeddings[0]?.length ?? 0,
        piiHits: allPiiHits,
        month: monthKey(),
      },
    });

    return {
      id: requestId,
      model: vm.name,
      embeddings,
      dimensions: embeddings[0]?.length ?? 0,
      provider: 'tei',
      realModel: target.model,
      traceId,
    };
  }
}
