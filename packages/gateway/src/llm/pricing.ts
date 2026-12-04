/**
 * 模型计价表 —— 用于成本归因（见 11.2 成本管理：按租户/部门/应用/模型出 Token 与金额报表）。
 * 可通过 PRICING_JSON 环境变量覆盖，格式：{ "<model>": { "input": <每千 token 美元>, "output": <...> } }
 */
import { config, createLogger } from '@eap/platform-core';

const log = createLogger('gateway:pricing');

export interface ModelPrice {
  /** 每千输入 token 价格（USD） */
  input: number;
  /** 每千输出 token 价格（USD） */
  output: number;
}

const DEFAULT_PRICING: Record<string, ModelPrice> = {
  // MiniMax —— 默认值需按实际合同调整
  'MiniMax-M3': { input: 0.001, output: 0.003 },
  'MiniMax-M3.1-Flash': { input: 0.0005, output: 0.0015 },
  'MiniMax-M2.7': { input: 0.001, output: 0.003 },
  // fast-model 的主目标（见 router.ts 的虚拟模型定义）。
  // 之前漏了这一条：该模型的所有调用成本都被记成 $0，预算对它完全失效。
  'MiniMax-M2.7-highspeed': { input: 0.001, output: 0.003 },
  // 通义
  'qwen-max': { input: 0.0024, output: 0.0096 },
  'qwen-long': { input: 0.0005, output: 0.0005 },
  'qwen-plus': { input: 0.0008, output: 0.0032 },
  // DeepSeek
  'DeepSeek-chat': { input: 0.00027, output: 0.0011 },
  'DeepSeek-R1': { input: 0.00055, output: 0.00219 },
  // 智谱 / OpenAI 高端兜底
  'glm-4-plus': { input: 0.005, output: 0.005 },
  'claude-3-5-sonnet': { input: 0.003, output: 0.015 },
  'gpt-4o': { input: 0.0025, output: 0.01 },
};

/**
 * 未知模型的兜底价格 —— 按表内最高档计费。
 *
 * 记 $0 比记错更危险：成本记 0 意味着这次调用对预算是完全隐形的，
 * 租户超支了也看不出来，账单对账时更是一笔糊涂账。
 * 按最高档保守高估，宁可高估成本，也不要让成本凭空消失。
 */
const FALLBACK_PRICE: ModelPrice = { input: 0.005, output: 0.015 };

/**
 * 计价表解析结果。
 *
 * - `ok: false` —— 整体不可用（不是合法 JSON / 不是对象映射）：沿用**上一次有效表**；
 * - `ok: true`  —— 可用，其中非法条目已被剔除（该模型退回内置默认价，内置也没有则按兜底价计费），其余条目照常生效。
 */
type PricingParseResult =
  | { ok: true; table: Record<string, ModelPrice>; invalid: Record<string, string> }
  | { ok: false; reason: string };

/**
 * 解析计价表 —— **不抛异常**。
 *
 * 计价表是成本归因的依据，但**不能让一个计价配置的笔误打掉整条推理链路**：
 * `estimateCost` 在预算预检里调用（模型还没开始调），一旦在这里抛错，
 * 一条 `PRICING_JSON` 写错就会让 100% 的 LLM 请求返回 500。
 * 因此这里只做「剔除 + 记错」，绝不把异常抛到请求路径上。
 */
function parsePricing(raw: string | undefined): PricingParseResult {
  if (!raw) return { ok: true, table: DEFAULT_PRICING, invalid: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { ok: false, reason: `不是合法 JSON：${String(err)}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: '必须是模型到价格的对象映射' };
  }
  const valid: Record<string, ModelPrice> = {};
  const invalid: Record<string, string> = {};
  for (const [model, price] of Object.entries(parsed as Record<string, unknown>)) {
    if (!model || !price || typeof price !== 'object' || Array.isArray(price)
      || !Number.isFinite((price as ModelPrice).input) || !Number.isFinite((price as ModelPrice).output)
      || (price as ModelPrice).input < 0 || (price as ModelPrice).output < 0) {
      invalid[model] = 'input/output 必须是非负有限数值';
      continue;
    }
    valid[model] = { input: (price as ModelPrice).input, output: (price as ModelPrice).output };
  }
  return { ok: true, table: { ...DEFAULT_PRICING, ...valid }, invalid };
}

/** 计价表缓存；`PRICING_JSON` 的原始串变了就重新解析。 */
let cachedRaw: string | undefined;
let cachedTable: Record<string, ModelPrice> = DEFAULT_PRICING;
/** 上一次解析失败的原因；用于启动自检与排查（null 表示当前表可用）。 */
let cachedFailure: string | null = null;

/**
 * 取当前计价表 —— `PRICING_JSON` 改动后立即生效。
 *
 * 之前只在模块加载时读一次：改了环境变量不热生效，
 * 运维改完发现「没效果」，只能重启网关。
 *
 * 解析失败时**沿用上一次有效表**并记错误日志：计价配置坏了不该让推理链路一起停摆。
 */
function pricingTable(): Record<string, ModelPrice> {
  const raw = process.env.PRICING_JSON;
  if (raw !== cachedRaw) {
    cachedRaw = raw;
    const parsed = parsePricing(raw);
    if (!parsed.ok) {
      cachedFailure = parsed.reason;
      log.error('PRICING_JSON 解析失败，沿用上一次有效计价表', { reason: parsed.reason });
    } else {
      cachedFailure = Object.keys(parsed.invalid).length > 0
        ? `存在非法条目：${Object.keys(parsed.invalid).join('、')}`
        : null;
      if (cachedFailure) {
        log.error('PRICING_JSON 存在非法条目，已剔除（该模型改用内置默认价；内置也没有则按兜底价计费）', {
          invalid: parsed.invalid,
        });
      }
      cachedTable = parsed.table;
    }
  }
  return cachedTable;
}

/**
 * 计价表健康状态 —— 启动时打一条，别等到运行中才发现配置是坏的。
 *
 * `ok: false` 表示当前 `PRICING_JSON` 整体不可用（正在沿用上一次有效表）；
 * `invalid` 非空表示部分条目被剔除（这些模型按兜底价计费）。
 */
export function pricingStatus(): { ok: boolean; reason: string | null; invalid: string[] } {
  const raw = process.env.PRICING_JSON;
  if (!raw) return { ok: true, reason: null, invalid: [] };
  const parsed = parsePricing(raw);
  if (!parsed.ok) return { ok: false, reason: parsed.reason, invalid: [] };
  // 这里自己算 reason，不读 cachedFailure：
  // cachedFailure 要等请求路径跑过一次才有值，而启动自检恰恰发生在第一次请求之前，
  // 读它会得到 null —— 启动日志就会变成「配置异常，但不知道为什么异常」。
  const invalid = Object.keys(parsed.invalid);
  return {
    ok: invalid.length === 0,
    reason: invalid.length > 0 ? `存在非法条目：${invalid.join('、')}` : null,
    invalid,
  };
}

/** 该模型是否有明确计价；没有则按兜底价格保守计费。 */
export function isPriced(model: string): boolean {
  return Object.prototype.hasOwnProperty.call(pricingTable(), model);
}

export function priceOf(model: string): ModelPrice {
  const table = pricingTable();
  return Object.prototype.hasOwnProperty.call(table, model) ? table[model] : FALLBACK_PRICE;
}

/** 计算一次调用的成本（USD） */
export function computeCost(model: string, promptTokens: number, completionTokens: number): number {
  const p = priceOf(model);
  return (
    (promptTokens / 1000) * p.input +
    (completionTokens / 1000) * p.output
  );
}

/** 单次请求的最大预估成本，用于应用级预算预检 */
export function estimateCost(model: string, maxTokens: number): number {
  const p = priceOf(model);
  return ((maxTokens / 1000) * p.input * 3 + (maxTokens / 1000) * p.output) || 0;
}

export { DEFAULT_PRICING, config };
