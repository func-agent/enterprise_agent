/**
 * 未处理 rejection 限速计数的判据自检（Batch 1 / B4）。
 *
 * 这个模块改的是**网关的进程级兜底行为**（原来每次都写一行完整堆栈），
 * 改坏了有两个方向的后果：
 * - 限速过头 → 错误被吞掉，排障时什么都看不到（比原来更糟）；
 * - 限速不够 → 日志被刷爆，真正的错误被冲走。
 *
 * 所以判据必须**正反成对**：
 * 一次 rejection 要记完整堆栈；同一窗口内连续多次**不能**每次都记；
 * 但**计数一次都不能少**；窗口结束要补一条汇总。
 */
import { describe, expect, it } from 'vitest';
import { UnhandledRejectionTracker } from '../packages/gateway/src/unhandled-rejections.js';

/** 收集日志调用的假日志器。 */
function fakeLogger() {
  const errors: Array<{ message: string; meta?: Record<string, unknown> }> = [];
  const warns: Array<{ message: string; meta?: Record<string, unknown> }> = [];
  return {
    errors,
    warns,
    error(message: string, meta?: Record<string, unknown>) {
      errors.push({ message, meta });
    },
    warn(message: string, meta?: Record<string, unknown>) {
      warns.push({ message, meta });
    },
  };
}

/** 可控时钟 + 可控计时器。 */
function fakeClock() {
  let now = 1_000_000;
  const timers = new Map<number, { fn: () => void; at: number }>();
  let nextId = 1;
  return {
    now: () => now,
    advance(ms: number) {
      now += ms;
      // 到点的计时器按时间顺序触发
      for (const [id, t] of [...timers.entries()]) {
        if (t.at <= now) {
          timers.delete(id);
          t.fn();
        }
      }
    },
    setTimer(fn: () => void, ms: number) {
      const id = nextId++;
      timers.set(id, { fn, at: now + ms });
      return id as unknown as NodeJS.Timeout;
    },
    clearTimer(t: NodeJS.Timeout) {
      timers.delete(t as unknown as number);
    },
    pending: () => timers.size,
  };
}

describe('未处理 rejection 的限速计数（B4）', () => {
  it('第一次 rejection 记完整堆栈', () => {
    const logger = fakeLogger();
    const clock = fakeClock();
    const tracker = new UnhandledRejectionTracker({
      logger,
      now: clock.now,
      windowMs: 60_000,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    tracker.record(new Error('boom'));
    expect(logger.errors).toHaveLength(1);
    expect(logger.errors[0].message).toContain('未处理的 Promise rejection');
    expect(String(logger.errors[0].meta?.error)).toContain('boom');
  });

  it('同一窗口内连续 rejection 只记一次完整堆栈，但计数一条不少', () => {
    const logger = fakeLogger();
    const clock = fakeClock();
    const tracker = new UnhandledRejectionTracker({
      logger,
      now: clock.now,
      windowMs: 60_000,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    for (let i = 0; i < 50; i += 1) tracker.record(new Error(`boom-${i}`));
    // 完整堆栈只记 1 次 —— 这正是限速的意义
    expect(logger.errors).toHaveLength(1);
    // 但计数必须精确：50 次就是 50
    expect(tracker.stats().total).toBe(50);
    expect(tracker.stats().suppressed).toBe(49);
  });

  it('窗口结束补一条汇总，含准确的条数', () => {
    const logger = fakeLogger();
    const clock = fakeClock();
    const tracker = new UnhandledRejectionTracker({
      logger,
      now: clock.now,
      windowMs: 60_000,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    tracker.record(new Error('a'));
    tracker.record(new Error('b'));
    tracker.record(new Error('c'));
    expect(logger.warns).toHaveLength(0);
    // 窗口走完
    clock.advance(60_000);
    expect(logger.warns).toHaveLength(1);
    expect(logger.warns[0].meta?.suppressed).toBe(2);
    expect(logger.warns[0].meta?.total).toBe(3);
    // 汇总发出后抑制计数归零，避免重复汇总
    expect(tracker.stats().suppressed).toBe(0);
  });

  it('新的窗口第一条再次记完整堆栈（限速不是永久静音）', () => {
    const logger = fakeLogger();
    const clock = fakeClock();
    const tracker = new UnhandledRejectionTracker({
      logger,
      now: clock.now,
      windowMs: 60_000,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    tracker.record(new Error('a'));
    clock.advance(60_001);
    tracker.record(new Error('b'));
    // 两个窗口各记一次
    expect(logger.errors).toHaveLength(2);
    expect(tracker.stats().total).toBe(2);
  });

  it('关停时 flush 会把待汇总的条数刷出来并归零', () => {
    const logger = fakeLogger();
    const clock = fakeClock();
    const tracker = new UnhandledRejectionTracker({
      logger,
      now: clock.now,
      windowMs: 60_000,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    tracker.record(new Error('a'));
    tracker.record(new Error('b'));
    expect(logger.warns).toHaveLength(0);
    expect(tracker.flush()).toBe(1);
    expect(logger.warns).toHaveLength(1);
    expect(logger.warns[0].meta?.suppressed).toBe(1);
    expect(tracker.stats().suppressed).toBe(0);
  });

  it('统计里只有数字与时刻，没有错误文本（免鉴权探针不能漏堆栈）', () => {
    const logger = fakeLogger();
    const clock = fakeClock();
    const tracker = new UnhandledRejectionTracker({
      logger,
      now: clock.now,
      windowMs: 60_000,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    tracker.record(new Error('secret-ish-detail'));
    const stats = tracker.stats();
    expect(Object.keys(stats).sort()).toEqual(['lastAt', 'logged', 'suppressed', 'total']);
    expect(JSON.stringify(stats)).not.toContain('secret-ish-detail');
    expect(stats.lastAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('反向对照：不限速的话每次都会记完整堆栈（这正是要避免的刷屏）', () => {
    const logger = fakeLogger();
    // 模拟「没有限速」的老行为
    for (let i = 0; i < 50; i += 1) {
      logger.error('未处理的 Promise rejection', { error: `boom-${i}` });
    }
    expect(logger.errors).toHaveLength(50);
  });

  it('反向对照：吞掉错误（不计数）比刷屏更糟 —— 计数必须一条不少', () => {
    const logger = fakeLogger();
    const clock = fakeClock();
    const tracker = new UnhandledRejectionTracker({
      logger,
      now: clock.now,
      windowMs: 60_000,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    for (let i = 0; i < 1000; i += 1) tracker.record(new Error(`boom-${i}`));
    // 只记 1 次堆栈，但 1000 次全部计数
    expect(logger.errors.length + tracker.stats().suppressed).toBe(1000);
    expect(tracker.stats().total).toBe(1000);
  });

  it('dispose 会清掉待触发的计时器，不吊住进程', () => {
    const logger = fakeLogger();
    const clock = fakeClock();
    const tracker = new UnhandledRejectionTracker({
      logger,
      now: clock.now,
      windowMs: 60_000,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    tracker.record(new Error('a'));
    tracker.record(new Error('b'));
    expect(clock.pending()).toBe(1);
    tracker.dispose();
    expect(clock.pending()).toBe(0);
  });
});
