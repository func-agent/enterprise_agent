/**
 * 未处理 Promise rejection 的**计数与限速日志**。
 *
 * ── 为什么需要它 ────────────────────────────────────────────────────────────────
 *
 * 网关的 `process.on('unhandledRejection', …)` 是「记日志后继续服务」——
 * 这是有意为之（Node ≥15 对未处理 rejection 默认 throw，
 * 一次偶发异常不该把整个平台的 LLM 网关带下线）。
 *
 * 但「只留在文本日志里」有两个问题：
 *
 * 1. **看不出来**：日志被轮转、被 grep 走、被淹没在业务日志里，
 *    没人知道这个进程已经漏了 500 次。排障时也无处可查。
 * 2. **会被刷爆**：同一个 rejection 反复触发时，每次都写一行完整堆栈，
 *    日志量能把磁盘写满，真正的错误反而被冲走。
 *
 * 所以这里做两件事：
 * - **计数**：一次不漏，精确累计（这是「不再只留在文本日志里」的关键）；
 * - **限速**：一个窗口内第一条记完整堆栈，其余只计数，
 *   窗口结束时补一条**汇总**（含准确的条数）。
 *
 * 汇总用 WARN 而不是 ERROR：完整堆栈已经记过了，
 * 汇总是「刚才还发生了 N 次」的补充说明，不该再刷一条 ERROR。
 *
 * ── 为什么不放在 platform-core ────────────────────────────────────────────────
 *
 * 这个网关行为是**网关**的（agent-core 没有这个 handler），
 * 放 platform-core 会让底座依赖一个只服务单一上层的概念。
 */

/** 日志器最小接口 —— 用结构而不是具体 Logger，测试才能注入假实现。 */
export interface RejectionLogger {
  error(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

/** 对外的统计口径。**刻意不含错误文本** —— 见下方「暴露到哪里」。 */
export interface UnhandledRejectionStats {
  /** 累计发生次数（精确，一次不漏） */
  total: number;
  /** 直接记了完整堆栈的次数 */
  logged: number;
  /** 被限速抑制、只进了计数的次数 */
  suppressed: number;
  /** 最近一次发生时刻（ISO 字符串），没有则 null */
  lastAt: string | null;
}

export interface UnhandledRejectionTrackerOptions {
  logger: RejectionLogger;
  /** 限速窗口（毫秒）。默认 60_000，可用 `UNHANDLED_REJECTION_LOG_WINDOW_MS` 覆盖。 */
  windowMs?: number;
  /** 时钟注入，测试用。默认 `Date.now`。 */
  now?: () => number;
  /** 计时器注入，测试用。默认 `setTimeout` / `clearTimeout`。 */
  setTimer?: (fn: () => void, ms: number) => NodeJS.Timeout;
  clearTimer?: (t: NodeJS.Timeout) => void;
}

/** 默认限速窗口。 */
const DEFAULT_WINDOW_MS = 60_000;

function resolveWindowMs(): number {
  const raw = process.env.UNHANDLED_REJECTION_LOG_WINDOW_MS;
  if (!raw) return DEFAULT_WINDOW_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_WINDOW_MS;
}

/**
 * 未处理 rejection 的追踪器。
 *
 * 用法：
 * ```ts
 * const tracker = new UnhandledRejectionTracker({ logger: log });
 * process.on('unhandledRejection', (reason) => tracker.record(reason));
 * ```
 */
export class UnhandledRejectionTracker {
  private readonly logger: RejectionLogger;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => NodeJS.Timeout;
  private readonly clearTimer: (t: NodeJS.Timeout) => void;

  private total = 0;
  private logged = 0;
  private suppressed = 0;
  private lastAt: string | null = null;
  /** 当前窗口起点（毫秒时间戳）。 */
  private windowStart = 0;
  /** 当前窗口是否已经记过完整堆栈 —— 一个窗口只记第一条。 */
  private loggedInWindow = false;
  /** 待触发的窗口结束刷新计时器。 */
  private flushTimer: NodeJS.Timeout | null = null;

  constructor(options: UnhandledRejectionTrackerOptions) {
    this.logger = options.logger;
    this.windowMs = options.windowMs ?? resolveWindowMs();
    this.now = options.now ?? Date.now;
    this.setTimer =
      options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((t) => clearTimeout(t));
    this.windowStart = this.now();
  }

  /** 记录一次未处理 rejection。 */
  record(reason: unknown): void {
    const at = this.now();
    this.total += 1;
    this.lastAt = new Date(at).toISOString();

    // 窗口切换：先把上一个窗口攒下的汇总补上，再重置「本窗口已记过」。
    if (at - this.windowStart >= this.windowMs) {
      this.flushSuppressed();
      this.windowStart = at;
      this.loggedInWindow = false;
    }

    // 一个窗口内**第一条**记完整堆栈 —— 排障要看到真正的错误现场。
    if (!this.loggedInWindow) {
      this.loggedInWindow = true;
      this.logged += 1;
      this.logger.error('未处理的 Promise rejection', {
        error: String((reason as Error)?.stack ?? reason),
        total: this.total,
      });
      return;
    }

    // 同一窗口内的后续：只计数，不写完整堆栈（防刷屏）。
    this.suppressed += 1;
    this.scheduleFlush();
  }

  /** 当前统计。 */
  stats(): UnhandledRejectionStats {
    return {
      total: this.total,
      logged: this.logged,
      suppressed: this.suppressed,
      lastAt: this.lastAt,
    };
  }

  /**
   * 立即把待处理的汇总刷出来（关停时调用，避免最后几条只有计数没有日志）。
   *
   * @returns 刷出的条数
   */
  flush(): number {
    const count = this.suppressed;
    this.flushSuppressed();
    this.cancelFlush();
    return count;
  }

  /** 释放计时器（关停时调用，避免定时器把进程吊住）。 */
  dispose(): void {
    this.cancelFlush();
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    const remaining = Math.max(0, this.windowMs - (this.now() - this.windowStart));
    this.flushTimer = this.setTimer(() => {
      this.flushTimer = null;
      this.flushSuppressed();
    }, remaining);
    // 计时器不能吊住进程退出。
    (this.flushTimer as { unref?: () => void }).unref?.();
  }

  private cancelFlush(): void {
    if (!this.flushTimer) return;
    this.clearTimer(this.flushTimer);
    this.flushTimer = null;
  }

  private flushSuppressed(): void {
    if (this.suppressed <= 0) return;
    const count = this.suppressed;
    this.suppressed = 0;
    this.logger.warn('未处理的 Promise rejection（限速汇总）', {
      suppressed: count,
      total: this.total,
    });
  }
}
