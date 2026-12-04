/**
 * 模型计价契约。
 *
 * 计价表此前有两个硬伤：
 *   · 漏了 `MiniMax-M2.7-highspeed` —— 它是 `fast-model` 的主目标，
 *     于是这个虚拟模型的全部调用成本都被记成 $0，预算对它完全失效；
 *   · 未知模型静默按 $0 计费 —— 成本一旦消失，超支就再也看不出来。
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeCost,
  estimateCost,
  isPriced,
  priceOf,
  pricingStatus,
} from '../packages/gateway/src/llm/pricing.js';

const originalPricingJson = process.env.PRICING_JSON;

afterEach(() => {
  if (originalPricingJson === undefined) delete process.env.PRICING_JSON;
  else process.env.PRICING_JSON = originalPricingJson;
});

describe('模型计价表', () => {
  it('fast-model 的主目标有明确计价，不再记 $0', () => {
    expect(isPriced('MiniMax-M2.7-highspeed')).toBe(true);
    const price = priceOf('MiniMax-M2.7-highspeed');
    expect(price.input).toBeGreaterThan(0);
    expect(price.output).toBeGreaterThan(0);
    expect(computeCost('MiniMax-M2.7-highspeed', 1000, 1000)).toBeGreaterThan(0);
  });

  it('内置虚拟模型用到的模型全部有价目', () => {
    const models = [
      'MiniMax-M3', 'MiniMax-M3.1-Flash', 'MiniMax-M2.7', 'MiniMax-M2.7-highspeed',
      'DeepSeek-chat', 'DeepSeek-R1', 'gpt-4o', 'qwen-long',
    ];
    for (const model of models) {
      expect(isPriced(model), `${model} 缺价目`).toBe(true);
    }
  });

  it('未知模型按最高档保守计费，而不是记 $0', () => {
    expect(isPriced('某个没配价目的模型')).toBe(false);
    const price = priceOf('某个没配价目的模型');
    expect(price.input).toBeGreaterThan(0);
    expect(price.output).toBeGreaterThan(0);
    expect(computeCost('某个没配价目的模型', 1000, 1000)).toBeGreaterThan(0);
  });

  it('PRICING_JSON 改动后立即生效，不需要重启网关', () => {
    const before = priceOf('MiniMax-M3.1-Flash').input;
    process.env.PRICING_JSON = JSON.stringify({ 'MiniMax-M3.1-Flash': { input: 0.009, output: 0.019 } });
    expect(priceOf('MiniMax-M3.1-Flash').input).toBe(0.009);
    expect(priceOf('MiniMax-M3.1-Flash').input).not.toBe(before);
  });

  it('PRICING_JSON 整体不可解析时沿用上一次有效表，且不抛错', () => {
    // 先放一张合法表
    process.env.PRICING_JSON = JSON.stringify({ 'MiniMax-M3.1-Flash': { input: 0.009, output: 0.019 } });
    expect(priceOf('MiniMax-M3.1-Flash').input).toBe(0.009);
    // 再写成坏 JSON：不能抛错，也不能把计价表清空
    process.env.PRICING_JSON = '{ 这不是合法 JSON';
    expect(() => priceOf('MiniMax-M3.1-Flash')).not.toThrow();
    expect(priceOf('MiniMax-M3.1-Flash').input).toBe(0.009);
    expect(pricingStatus().ok).toBe(false);
  });

  it('非法价格条目被剔除并按兜底价计费，不让请求路径抛错', () => {
    process.env.PRICING_JSON = JSON.stringify({
      evil: { input: -1, output: 0 },
      'MiniMax-M3.1-Flash': { input: 0.009, output: 0.019 },
    });
    // 非法条目：按兜底价计费（保守高估），不是 $0，也不抛错
    expect(() => priceOf('evil')).not.toThrow();
    expect(priceOf('evil').input).toBeGreaterThan(0);
    expect(isPriced('evil')).toBe(false);
    // 其余条目照常生效
    expect(priceOf('MiniMax-M3.1-Flash').input).toBe(0.009);
    expect(pricingStatus().ok).toBe(false);
    expect(pricingStatus().invalid).toContain('evil');
  });

  it('内置表里有的模型被写坏时，退回内置默认价（而不是 $0，也不是坏值）', () => {
    const defaultPrice = priceOf('MiniMax-M3.1-Flash').input;
    // 覆盖值非法：条目被剔除，该模型退回内置默认价
    process.env.PRICING_JSON = JSON.stringify({ 'MiniMax-M3.1-Flash': { input: 'bad', output: 0 } });
    expect(priceOf('MiniMax-M3.1-Flash').input).toBe(defaultPrice);
    expect(priceOf('MiniMax-M3.1-Flash').input).toBeGreaterThan(0);
    expect(pricingStatus().invalid).toContain('MiniMax-M3.1-Flash');
  });

  it('NaN / 字符串价格同样被剔除', () => {
    process.env.PRICING_JSON = JSON.stringify({ evil: { input: 'not-a-number', output: 0 } });
    expect(() => priceOf('evil')).not.toThrow();
    expect(priceOf('evil').output).toBeGreaterThan(0);
  });

  it('非法计价配置不会让请求路径抛错：预估成本始终可用', () => {
    process.env.PRICING_JSON = JSON.stringify({ evil: { input: -1, output: 0 } });
    expect(() => estimateCost('evil', 4096)).not.toThrow();
    expect(estimateCost('evil', 4096)).toBeGreaterThan(0);
  });

  it('原型链属性名也按未知模型兜底，不产生 NaN', () => {
    delete process.env.PRICING_JSON;
    for (const model of ['__proto__', 'constructor', 'prototype']) {
      expect(Number.isFinite(computeCost(model, 1000, 1000))).toBe(true);
      expect(computeCost(model, 1000, 1000)).toBeGreaterThan(0);
    }
  });

  it('预估成本可用于应用级预算预检', () => {
    expect(estimateCost('MiniMax-M3.1-Flash', 10_000)).toBeGreaterThan(0);
    // 未知模型同样给出非零预估，不能让成本维度预检形同虚设
    expect(estimateCost('没配价目的模型', 10_000)).toBeGreaterThan(0);
  });
});
