/** 知识库上传每用户滑动窗口限流（进程内；多副本各自计数）。 */
export class UploadRateLimiter {
  private readonly hits = new Map<string, number[]>();
  constructor(
    private readonly limit: number,
    private readonly windowMs = 60_000,
    private readonly now: () => number = () => Date.now(),
  ) {}

  check(key: string): { allowed: boolean; retryAfterMs?: number } {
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
