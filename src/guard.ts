// Abuse and quota protection for /api/audit and /api/exit, with no storage binding: everything lives in
// the memory of one Worker isolate. Cloudflare runs several isolates at once and spreads requests over
// them, so every limit and cache here is best effort: it holds for the requests that reach the same
// isolate and starts from zero in every other one. It is not a global guarantee.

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

  /**
   * Runs `work` once per key at a time and keeps its result for the TTL. Failures are not kept, and
   * neither is a result that `keep` turns down (an answer built from partly failed reads).
   */
  run(key: string, work: () => Promise<T>, keep: (value: T) => boolean = () => true): Promise<T> {
    const p = work().then(
      (value) => {
        this.running.delete(key);
        this.done.delete(key);
        if (keep(value)) {
          this.done.set(key, { at: Date.now(), value });
          while (this.done.size > this.maxEntries) this.done.delete(this.done.keys().next().value!);
        }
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

/**
 * Outbound-request budget of one Worker invocation. Cloudflare Workers Free allows 50 subrequests per
 * invocation (fetch and Cache API calls share the count); one more makes fetch throw "Too many
 * subrequests". Every outbound request of an audit takes from this budget first and is not made when
 * it is used up, so the platform limit cannot be reached.
 *
 * The budget is one pool (`total`). The Solana RPC phase runs first and may use at most `rpc` of it,
 * which leaves at least `total - rpc` for CoinGecko; whatever the RPC phase did not need (its retries)
 * goes to CoinGecko as well.
 */
export class RequestBudget {
  private used = { rpc: 0, coingecko: 0 };
  constructor(private readonly max: { total: number; rpc: number }) {}

  /** Records one request of this kind if the budget allows it; false means: do not make the request. */
  take(kind: "rpc" | "coingecko"): boolean {
    if (this.total >= this.max.total) return false;
    if (kind === "rpc" && this.used.rpc >= this.max.rpc) return false;
    this.used[kind]++;
    return true;
  }

  /** Requests made so far, of both kinds. */
  get total(): number {
    return this.used.rpc + this.used.coingecko;
  }

  /** Requests still allowed, of any kind. */
  get left(): number {
    return Math.max(0, this.max.total - this.total);
  }
}
