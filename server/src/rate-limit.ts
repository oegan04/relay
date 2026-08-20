/**
 * Minimal in-memory sliding-window limiter.
 *
 * Used to slow down guessing of the admin password and of share-link tokens,
 * which are the only two credentials in the system.
 */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  /** Returns milliseconds to wait, or 0 when the caller may proceed. */
  check(key: string, now = Date.now()): number {
    const cutoff = now - this.windowMs;
    const recent = (this.hits.get(key) ?? []).filter((at) => at > cutoff);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return Math.max(1, (recent[0] ?? now) + this.windowMs - now);
    }
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 10_000) this.prune(cutoff);
    return 0;
  }

  reset(key: string): void {
    this.hits.delete(key);
  }

  private prune(cutoff: number): void {
    for (const [key, times] of this.hits) {
      const kept = times.filter((at) => at > cutoff);
      if (kept.length === 0) this.hits.delete(key);
      else this.hits.set(key, kept);
    }
  }
}
