/**
 * 知识库解析并发闸门（PDF / Office 共用）。
 *
 * 为什么需要：上传解析是 CPU / 外部解析器密集型操作，多个大文件同时进入会把
 * 事件循环与外部 Docling/MinerU 服务打满。这里把「同时在解析的数量」限制在可配置
 * 上限内，超出的请求排队（有队列长度与排队超时上限），排不上/排队超时返回
 * `parse_busy`（503），由路由映射到中文错误响应与审计。
 *
 * 说明：闸门只保护解析阶段；staging 写入、审批与检索不受影响。
 * 排队等待时间会回传给调用方写入审计（queuedMs），便于定位解析排队问题。
 */
export class ParseBusyError extends Error {
  readonly status = 503;
  readonly code = 'parse_busy';
  constructor(message = '知识库解析任务繁忙，请稍后重试') {
    super(message);
    this.name = 'ParseBusyError';
  }
}

export interface ParseGateOptions {
  /** 同时进行的解析数量上限（默认 2） */
  maxConcurrent: number;
  /** 等待队列长度上限（默认 8） */
  maxQueue: number;
  /** 排队超时毫秒（默认 15000） */
  queueTimeoutMs: number;
  /** 可注入时钟（测试用） */
  now?: () => number;
  onChange?: (snapshot: ParseGateSnapshot) => void;
}

export interface ParseGateSnapshot {
  active: number;
  queued: number;
  maxConcurrent: number;
  maxQueue: number;
}

interface Waiter {
  resolve: (queuedMs: number) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  queuedAt: number;
}

export class ParseGate {
  private active = 0;
  private readonly queue: Waiter[] = [];
  private readonly maxConcurrent: number;
  private readonly maxQueue: number;
  private readonly queueTimeoutMs: number;
  private readonly now: () => number;
  private readonly onChange?: (snapshot: ParseGateSnapshot) => void;

  constructor(options: ParseGateOptions) {
    this.maxConcurrent = Math.max(1, Math.trunc(options.maxConcurrent));
    this.maxQueue = Math.max(0, Math.trunc(options.maxQueue));
    this.queueTimeoutMs = Math.max(1, Math.trunc(options.queueTimeoutMs));
    this.now = options.now ?? (() => Date.now());
    this.onChange = options.onChange;
  }

  snapshot(): ParseGateSnapshot {
    return {
      active: this.active,
      queued: this.queue.length,
      maxConcurrent: this.maxConcurrent,
      maxQueue: this.maxQueue,
    };
  }

  /**
   * 在闸门内执行解析任务。
   * @param task 实际解析任务（可同步可异步，例如 Office 解析是同步的）
   * @param onStarted 任务开始执行时回调（拿到排队等待毫秒数，供审计）
   */
  async run<T>(task: () => T | Promise<T>, onStarted?: (queuedMs: number) => void, _onDegraded?: (reason: string) => void): Promise<T> {
    const queuedMs = await this.acquire();
    this.onChange?.(this.snapshot());
    onStarted?.(queuedMs);
    try {
      return await task();
    } finally {
      this.release();
      this.onChange?.(this.snapshot());
    }
  }

  private async acquire(): Promise<number> {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return 0;
    }
    if (this.queue.length >= this.maxQueue) {
      throw new ParseBusyError();
    }
    const queuedAt = this.now();
    return await new Promise<number>((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        reject,
        queuedAt,
        timer: setTimeout(() => {
          const index = this.queue.indexOf(waiter);
          if (index >= 0) this.queue.splice(index, 1);
          reject(new ParseBusyError('知识库解析排队超时，请稍后重试'));
        }, this.queueTimeoutMs),
      };
      this.queue.push(waiter);
      this.onChange?.(this.snapshot());
    });
  }

  private release(): void {
    const next = this.queue.shift();
    if (next) {
      clearTimeout(next.timer);
      // 名额直接移交给下一个等待者（active 不变），避免释放与重新获取之间的竞态。
      next.resolve(Math.max(0, this.now() - next.queuedAt));
      return;
    }
    this.active = Math.max(0, this.active - 1);
  }
}
