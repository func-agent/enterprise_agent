/** 知识库上传/写操作滑动窗口限流结果。 */
export interface UploadRateLimitResult {
  allowed: boolean;
  retryAfterMs?: number;
}

/** 进程内限流器（单机 / Redis 降级路径）。 */
export class UploadRateLimiter {
  private readonly hits = new Map<string, number[]>();
  constructor(
    private readonly limit: number,
    private readonly windowMs = 60_000,
    private readonly now: () => number = () => Date.now(),
  ) {}

  check(key: string): UploadRateLimitResult {
    if (this.limit <= 0) return { allowed: true };
    const now = this.now();
    const cutoff = now - this.windowMs;
    const existing = (this.hits.get(key) ?? []).filter((t) => t > cutoff);
    if (existing.length >= this.limit) {
      this.hits.set(key, existing);
      return { allowed: false, retryAfterMs: Math.max(0, existing[0]! + this.windowMs - now) };
    }
    existing.push(now);
    this.hits.set(key, existing);
    if (this.hits.size > 5000) {
      const oldest = this.hits.keys().next().value;
      if (oldest !== undefined) this.hits.delete(oldest);
    }
    return { allowed: true };
  }
}

/** 限流器统一接口：进程内返回同步结果，Redis 版返回 Promise（调用方统一 await）。 */
export interface KnowledgeRateLimiter {
  check(key: string): UploadRateLimitResult | Promise<UploadRateLimitResult>;
}
