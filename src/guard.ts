// Abuse and quota protection for /api/audit, with no storage binding: everything lives in the
// Worker isolate's memory. Cloudflare reuses an isolate for many requests, so this holds for a
// visitor hammering the page from one place; it is not a global guarantee across every data center.

/** Sliding-window counter per key (visitor IP, or "*" for the whole isolate). */
export class WindowLimiter {
  private hits = new Map<string, number[]>();
  constructor(
    private max: number,
    private windowMs: number,
  ) {}

  /** Records a hit if allowed. Returns 0 when allowed, else the ms until the next slot frees up. */
  take(key: string, now = Date.now()): number {
    const list = (this.hits.get(key) ?? []).filter((t) => t > now - this.windowMs);
    if (list.length >= this.max) {
      this.hits.set(key, list);
      return list[0] + this.windowMs - now;
    }
    list.push(now);
    this.hits.set(key, list);
    if (this.hits.size > 5000) this.prune(now);
    return 0;
  }

  /** Gives back the newest hit (the audit was answered without spending API quota after all). */
  refund(key: string): void {
    this.hits.get(key)?.pop();
  }

  private prune(now: number) {
    for (const [k, v] of this.hits) if (!v.some((t) => t > now - this.windowMs)) this.hits.delete(k);
  }
}

/** Small TTL cache of finished audits, plus the audits running right now (so a double click shares one run). */
export class ResultCache<T> {
  private done = new Map<string, { at: number; value: T }>();
  private running = new Map<string, Promise<T>>();
  constructor(
    private ttlMs: number,
    private maxEntries = 200,
  ) {}

  get(key: string, now = Date.now()): { value: T; ageMs: number } | null {
    const hit = this.done.get(key);
    if (!hit) return null;
    if (now - hit.at > this.ttlMs) {
      this.done.delete(key);
      return null;
    }
    return { value: hit.value, ageMs: now - hit.at };
  }

  inFlight(key: string): Promise<T> | undefined {
    return this.running.get(key);
  }

  /** Runs `work` once per key at a time and keeps its result for the TTL (failures are not kept). */
  run(key: string, work: () => Promise<T>): Promise<T> {
    const p = work().then(
      (value) => {
        this.running.delete(key);
        this.done.delete(key);
        this.done.set(key, { at: Date.now(), value });
        while (this.done.size > this.maxEntries) this.done.delete(this.done.keys().next().value!);
        return value;
      },
      (e) => {
        this.running.delete(key);
        throw e;
      },
    );
    this.running.set(key, p);
    return p;
  }
}
