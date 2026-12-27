/**
 * 资料 PDF 任务文本抽取服务：LRU 缓存、TTL、字符上限、并发闸门与「失败不缓存」。
 */
import { describe, expect, it } from 'vitest';
import {
  PdfTaskBusyError,
  PdfTaskTextError,
  PdfTaskTextService,
} from '../packages/gateway/src/library/pdf-task-text.js';

describe('资料 PDF 任务文本服务', () => {
  it('同一对象 key 命中缓存；超过 maxEntries 时淘汰最旧；返回受 maxChars 限制', async () => {
    let calls = 0;
    const service = new PdfTaskTextService({
      maxEntries: 2,
      ttlMs: 60_000,
      maxChars: 6,
      parse: async (buf) => {
        calls += 1;
        return `text-${buf.toString()}`;
      },
    });
    expect(await service.extract('k-a', Buffer.from('A'))).toBe('text-A');
    expect(await service.extract('k-a', Buffer.from('A'))).toBe('text-A');
    expect(calls).toBe(1);
    await service.extract('k-b', Buffer.from('B'));
    await service.extract('k-c', Buffer.from('C'));
    // a 最旧被淘汰 → 重新解析；b/c 仍命中
    await service.extract('k-a', Buffer.from('A'));
    expect(calls).toBe(4);
    expect(await service.extract('k-a', Buffer.from('LONG-CONTENT'))).toBe('text-A');
  });

  it('TTL 过期后重新解析；解析抛错不会写入缓存', async () => {
    let now = 1_000;
    let calls = 0;
    const service = new PdfTaskTextService({
      ttlMs: 100,
      now: () => now,
      parse: async () => {
        calls += 1;
        return `v${calls}`;
      },
    });
    expect(await service.extract('k', Buffer.from('x'))).toBe('v1');
    now += 50;
    expect(await service.extract('k', Buffer.from('x'))).toBe('v1');
    now += 60;
    expect(await service.extract('k', Buffer.from('x'))).toBe('v2');

    let failingCalls = 0;
    const failing = new PdfTaskTextService({
      parse: async () => {
        failingCalls += 1;
        throw new PdfTaskTextError('pdf_no_text_layer', '没有文本层');
      },
    });
    await expect(failing.extract('k', Buffer.from('x'))).rejects.toMatchObject({ code: 'pdf_no_text_layer' });
    await expect(failing.extract('k', Buffer.from('x'))).rejects.toBeInstanceOf(PdfTaskTextError);
    expect(failingCalls).toBe(2);
  });

  it('并发解析不超过 maxConcurrent，超出的排队；排队满抛 PdfTaskBusyError', async () => {
    let active = 0;
    let maxActive = 0;
    const releases: Array<() => void> = [];
    const service = new PdfTaskTextService({
      maxConcurrent: 2,
      maxQueue: 1,
      parse: (buf) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        return new Promise<string>((resolve) => {
          releases.push(() => {
            active -= 1;
            resolve(`done-${buf.toString()}`);
          });
        });
      },
    });
    const p1 = service.extract('k1', Buffer.from('1'));
    const p2 = service.extract('k2', Buffer.from('2'));
    const p3 = service.extract('k3', Buffer.from('3'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(maxActive).toBe(2);
    await expect(service.extract('k4', Buffer.from('4'))).rejects.toBeInstanceOf(PdfTaskBusyError);
    releases.shift()!(); // 释放一个槽位 → k3 进入解析
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(maxActive).toBe(2);
    while (releases.length > 0) {
      releases.shift()!();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await expect(Promise.all([p1, p2, p3])).resolves.toEqual(['done-1', 'done-2', 'done-3']);
  });

  it('等待并发槽位期间前一个请求已填充缓存时，不重复解析', async () => {
    let calls = 0;
    let release: (() => void) | undefined;
    const service = new PdfTaskTextService({
      maxConcurrent: 1,
      parse: async () => {
        calls += 1;
        await new Promise<void>((resolve) => { release = resolve; });
        return '共享结果';
      },
    });
    const first = service.extract('same-key', Buffer.from('x'));
    const second = service.extract('same-key', Buffer.from('x'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBe(1);
    release?.();
    await expect(first).resolves.toBe('共享结果');
    await expect(second).resolves.toBe('共享结果');
    expect(calls).toBe(1);
  });
});
