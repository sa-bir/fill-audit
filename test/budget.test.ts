// The request budget of one audit: it must fit the 50 outbound requests of a Cloudflare Workers Free
// invocation, and running out of requests must never be reported as missing market data.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NOT_PRICED_BUDGET, NOT_READ_BUDGET, priceSwaps, runAudit } from "../src/audit";
import { RequestBudget } from "../src/guard";
import { WSOL_MINT, type ParsedSwap } from "../src/parse";
import { AuditFailure, CoinGecko, configFrom, RequestBudgetError, Solana, type Http, type Usage } from "../src/sources";
import {
  AUDIT_COINGECKO_CALLS,
  AUDIT_COINGECKO_CALLS_MIN,
  AUDIT_COINGECKO_SPARE,
  AUDIT_REQUESTS,
  AUDIT_RPC_REQUESTS,
  auditBudget,
  clearMemo,
  coingeckoPlan,
  MAX_AUDIT_LIMIT,
  PLATFORM_SUBREQUEST_LIMIT,
  SUBREQUEST_FAILURE,
  workerHttp,
} from "../src/worker-http";
import { fixtureHttp } from "./helpers";

const cfg = { ...configFrom({}), minIntervalMs: 0, perMinute: 1e9 };
const T = 1_797_310_000; // a swap time, unix seconds
const MINUTE = Math.floor(T / 60) * 60;

/** A made-up base58 mint / pool address per index (never sent anywhere: the transport below is a stub). */
const addr = (prefix: string, i: number) => prefix + String.fromCharCode(65 + i).repeat(40 - prefix.length);

/** `n` tokens, one SOL buy each, except the last token, which has three: it must be served first. */
function manyTokenSwaps(n: number): ParsedSwap[] {
  const swaps: ParsedSwap[] = [];
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < (i === n - 1 ? 3 : 1); k++) {
      swaps.push({
        signature: `sig-${i}-${k}`,
        blockTime: T + k,
        slot: 1,
        side: "buy",
        gave: { mint: WSOL_MINT, raw: 1_000_000_000n, decimals: 9 },
        got: { mint: addr("Mint", i), raw: 1_000_000n, decimals: 6 },
        feeLamports: 5000,
        venues: ["PumpSwap"],
        poolCandidates: [addr("Pool", i)],
        poolSolRaw: null,
      });
    }
  }
  return swaps;
}

/** A CoinGecko that lists every pool asked for and has a candle for the minute before the swaps. */
function fakeCoinGecko(n: number) {
  const gets: string[] = [];
  const http: Http = {
    async post() {
      throw new Error("no RPC in this test");
    },
    async get(url) {
      gets.push(url);
      if (url.includes("/pools/multi/")) {
        const asked = url.split("/pools/multi/")[1].split(",");
        const data = asked.map((a) => {
          const i = Array.from({ length: n }, (_, j) => j).find((j) => addr("Pool", j) === a)!;
          return {
            attributes: { address: a, name: `T${i} / SOL`, reserve_in_usd: "100000" },
            relationships: { base_token: { data: { id: `solana_${addr("Mint", i)}` } }, quote_token: { data: { id: `solana_${WSOL_MINT}` } }, dex: { data: { id: "pumpswap" } } },
          };
        });
        return { status: 200, body: { data } };
      }
      if (url.includes("/ohlcv/minute")) {
        return { status: 200, body: { data: { attributes: { ohlcv_list: [[MINUTE - 60, 1, 1, 1, 1, 10]] } }, meta: {} } };
      }
      throw new Error(`unexpected ${url}`);
    },
  };
  return { gets, http };
}

/** One SOL buy a day for `days` days, spread over `tokens` tokens: every swap needs its own SOL/USD window. */
function dailySwaps(days: number, tokens: number): ParsedSwap[] {
  return Array.from({ length: days }, (_, d) => ({
    signature: `day-${d}`,
    blockTime: T + d * 86400,
    slot: 1,
    side: "buy" as const,
    gave: { mint: WSOL_MINT, raw: 1_000_000_000n, decimals: 9 },
    got: { mint: addr("Mint", d % tokens), raw: 1_000_000n, decimals: 6 },
    feeLamports: 5000,
    venues: ["PumpSwap"],
    poolCandidates: [addr("Pool", d % tokens)],
    poolSolRaw: null,
  }));
}

/** Like fakeCoinGecko, with a candle right before whatever time is asked for. */
function fakeCoinGeckoAnyTime(n: number) {
  const base = fakeCoinGecko(n);
  const http: Http = {
    post: base.http.post,
    async get(url, h, t) {
      if (!url.includes("/ohlcv/minute")) return base.http.get(url, h, t);
      base.gets.push(url);
      const before = Number(/before_timestamp=(\d+)/.exec(url)![1]);
      return { status: 200, body: { data: { attributes: { ohlcv_list: [[Math.floor(before / 60) * 60 - 120, 1, 1, 1, 1, 10]] } }, meta: {} } };
    },
  };
  return { gets: base.gets, http };
}

describe("request arithmetic of one Worker audit", () => {
  it("stays under the platform limit by construction", () => {
    expect(MAX_AUDIT_LIMIT).toBe(25);
    expect(AUDIT_REQUESTS).toBe(48);
    expect(AUDIT_REQUESTS).toBeLessThan(PLATFORM_SUBREQUEST_LIMIT);
    expect(AUDIT_RPC_REQUESTS).toBe(1 + MAX_AUDIT_LIMIT + 8);
    expect(AUDIT_COINGECKO_CALLS).toBe(18);
    expect(AUDIT_COINGECKO_CALLS_MIN).toBe(10);
    expect(AUDIT_COINGECKO_SPARE).toBe(4);
  });

  it("gives CoinGecko what the RPC phase left: 18 planned after 26 RPC requests, 10 after 34", () => {
    const take = (n: number) => {
      const b = auditBudget();
      for (let i = 0; i < n; i++) expect(b.take("rpc")).toBe(true);
      return b;
    };
    expect(coingeckoPlan(take(1 + MAX_AUDIT_LIMIT))).toBe(AUDIT_COINGECKO_CALLS);
    expect(coingeckoPlan(take(AUDIT_RPC_REQUESTS))).toBe(AUDIT_COINGECKO_CALLS_MIN);
    expect(coingeckoPlan(take(5))).toBe(48 - 5 - 4);
  });
});

describe("workerHttp", () => {
  beforeEach(() => clearMemo());

  it("makes no request past the budget: at most 34 RPC requests, 48 requests in all", async () => {
    let fetches = 0;
    const http = workerHttp(auditBudget(), async () => (fetches++, new Response(JSON.stringify({ result: 1 }), { status: 200 })));
    for (let i = 0; i < AUDIT_RPC_REQUESTS; i++) await http.post("https://rpc.test", { i });
    await expect(http.post("https://rpc.test", {})).rejects.toBeInstanceOf(RequestBudgetError);
    for (let i = 0; i < AUDIT_REQUESTS - AUDIT_RPC_REQUESTS; i++) await http.get(`https://cg.test/${i}`, {});
    await expect(http.get("https://cg.test/one-more", {})).rejects.toBeInstanceOf(RequestBudgetError);
    expect(fetches).toBe(48);
  });

  it("lets CoinGecko use the RPC retries that were not needed, and still stops at 48", async () => {
    let fetches = 0;
    const http = workerHttp(auditBudget(), async () => (fetches++, new Response(JSON.stringify({ result: 1 }), { status: 200 })));
    for (let i = 0; i < 1 + MAX_AUDIT_LIMIT; i++) await http.post("https://rpc.test", { i });
    for (let i = 0; i < 22; i++) await http.get(`https://cg.test/${i}`, {});
    await expect(http.get("https://cg.test/one-more", {})).rejects.toBeInstanceOf(RequestBudgetError);
    await expect(http.post("https://rpc.test", {})).rejects.toBeInstanceOf(RequestBudgetError);
    expect(fetches).toBe(48);
  });

  it("answers a repeated CoinGecko read from memory without spending budget, and never uses the Cache API", async () => {
    let fetches = 0;
    const budget = new RequestBudget({ total: 1, rpc: 0 });
    const http = workerHttp(budget, async () => (fetches++, new Response(JSON.stringify({ data: [] }), { status: 200 })));
    expect((await http.get("https://cg.test/a", {})).cached).toBeUndefined();
    expect((await http.get("https://cg.test/a", {})).cached).toBe(true);
    expect(fetches).toBe(1);
    expect(budget.total).toBe(1);
    // `caches` is not defined in this test at all: any use of it would have thrown.
    expect((globalThis as any).caches).toBeUndefined();
  });

  it("turns Cloudflare's 'Too many subrequests' into a failure of the whole audit", async () => {
    const http = workerHttp(auditBudget(), async () => {
      throw new Error("Too many subrequests by single Worker invocation.");
    });
    await expect(http.post("https://rpc.test", {})).rejects.toThrow(AuditFailure);
    await expect(http.get("https://cg.test/x", {})).rejects.toThrow(SUBREQUEST_FAILURE);
  });
});

describe("an audit that runs out of requests", () => {
  it("plans at most maxCoingeckoCalls requests; the tokens left over say 'request budget', most-traded tokens first", async () => {
    const n = 20;
    const { gets, http } = fakeCoinGecko(n);
    const usage: Usage = { rpcCalls: 0, coingeckoCalls: 0 };
    const swaps = manyTokenSwaps(n);
    const r = await priceSwaps("wallet", swaps, [], swaps.length, new CoinGecko(http, cfg, usage), cfg, usage, () => {}, AUDIT_COINGECKO_CALLS);

    // 1 /pools/multi + 1 SOL/USD window + 16 token windows = 18; the other 4 tokens get no request.
    expect(gets).toHaveLength(AUDIT_COINGECKO_CALLS);
    expect(gets.filter((u) => u.includes("/pools/multi/"))).toHaveLength(1);
    expect(r.totals.swaps).toBe(22);
    expect(r.totals.priced).toBe(18); // 16 tokens, one of them with 3 swaps
    const unpriced = r.swaps.filter((s) => !s.priced);
    expect(unpriced).toHaveLength(4);
    for (const s of unpriced) expect(s.reason).toBe(NOT_PRICED_BUDGET);
    // The token with three swaps came last in the wallet's history and is priced all the same.
    expect(r.swaps.filter((s) => s.token.mint === addr("Mint", n - 1)).every((s) => s.priced)).toBe(true);
    expect(JSON.stringify(r.swaps)).not.toMatch(/candle within|lists no pool/);
  });

  const spread = async (days: number, tokens: number, cap: number) => {
    const { gets, http } = fakeCoinGeckoAnyTime(tokens);
    const usage: Usage = { rpcCalls: 0, coingeckoCalls: 0 };
    const r = await priceSwaps("wallet", dailySwaps(days, tokens), [], days, new CoinGecko(http, cfg, usage), cfg, usage, () => {}, cap);
    const candles = gets.filter((u) => u.includes("/ohlcv/minute"));
    return {
      r,
      requests: gets.length,
      solCalls: candles.filter((u) => u.includes(cfg.solUsdPool)).length,
      tokenCalls: candles.filter((u) => !u.includes(cfg.solUsdPool)).length,
    };
  };

  it("prices a wallet that trades once a day for 8 days in full: 1 pool lookup + 8 SOL/USD + 8 token windows", async () => {
    const { r, requests } = await spread(8, 3, AUDIT_COINGECKO_CALLS);
    expect(requests).toBe(17);
    expect(r.totals.priced).toBe(8);
  });

  it("reserves SOL/USD window by window, newest trades first, and spends no token request on a swap whose SOL window did not fit", async () => {
    // 15 trading days: 15 SOL/USD windows + 15 token windows + 1 lookup = 31 requests wanted, 18 allowed.
    const { r, requests, solCalls, tokenCalls } = await spread(15, 3, AUDIT_COINGECKO_CALLS);
    expect(requests).toBe(17); // 1 + 8 pairs; the 18th request could not price a swap alone and is not made
    expect(solCalls).toBe(8);
    expect(tokenCalls).toBe(8);
    expect(r.totals.priced).toBe(8);
    const unpriced = r.swaps.filter((s) => !s.priced);
    expect(unpriced).toHaveLength(7);
    for (const s of unpriced) expect(s.reason).toBe(NOT_PRICED_BUDGET);
    // The most-traded token is served in full (its 5 days), newest day first for the next one.
    const first = r.swaps.filter((s) => s.token.mint === addr("Mint", 0));
    expect(first.every((s) => s.priced)).toBe(true);
    const second = r.swaps.filter((s) => s.token.mint === addr("Mint", 1)).sort((a, b) => b.time - a.time);
    expect(second.map((s) => s.priced)).toEqual([true, true, true, false, false]);
    expect(r.swaps.filter((s) => s.token.mint === addr("Mint", 2)).some((s) => s.priced)).toBe(false);
  });

  it("prices the newest days of one token traded on 14 days, also with the smallest plan (10 requests)", async () => {
    const full = await spread(14, 1, AUDIT_COINGECKO_CALLS);
    expect(full.requests).toBe(17);
    expect(full.r.totals.priced).toBe(8);
    const byTime = [...full.r.swaps].sort((a, b) => b.time - a.time);
    expect(byTime.map((s) => s.priced)).toEqual([...Array(8).fill(true), ...Array(6).fill(false)]);
    const least = await spread(14, 1, AUDIT_COINGECKO_CALLS_MIN);
    expect(least.requests).toBe(9);
    expect(least.r.totals.priced).toBe(4);
    expect(least.r.swaps.filter((s) => !s.priced).every((s) => s.reason === NOT_PRICED_BUDGET)).toBe(true);
  });

  it("asks for the CoinGecko plan only after the RPC phase, so it can be what that phase left", async () => {
    const base = fixtureHttp("wallet-41xq.json");
    let posts = 0;
    let postsWhenAsked = -1;
    const http: Http = { get: base.get, post: (url, body) => (posts++, base.post(url, body)) };
    const r = await runAudit("41xqFcw6vXW4wfoFNVWASmAaYkHejyKfUPCyu2xAojXc", cfg, http, {
      limit: 25,
      maxCoingeckoCalls: () => ((postsWhenAsked = posts), 0),
    });
    expect(postsWhenAsked).toBe(posts);
    expect(posts).toBeGreaterThan(20);
    expect(r.totals.priced).toBe(0);
    expect(r.swaps.every((s) => s.reason === NOT_PRICED_BUDGET)).toBe(true);
  });

  it("with no cap (command line) prices everything", async () => {
    const { gets, http } = fakeCoinGecko(20);
    const usage: Usage = { rpcCalls: 0, coingeckoCalls: 0 };
    const swaps = manyTokenSwaps(20);
    const r = await priceSwaps("wallet", swaps, [], swaps.length, new CoinGecko(http, cfg, usage), cfg, usage);
    expect(r.totals.priced).toBe(22);
    expect(gets).toHaveLength(22);
  });

  it("records a transaction the budget did not allow as 'not read (request budget)'", async () => {
    const base = fixtureHttp("wallet-41xq.json");
    let posts = 0;
    const http: Http = {
      get: base.get,
      async post(url, body) {
        if (++posts > 21) throw new RequestBudgetError();
        return base.post(url, body);
      },
    };
    const r = await runAudit("41xqFcw6vXW4wfoFNVWASmAaYkHejyKfUPCyu2xAojXc", cfg, http, { limit: 25 });
    const budget = r.skipped.filter((s) => s.reason === NOT_READ_BUDGET);
    expect(budget).toHaveLength(5); // 1 signatures call + 20 transactions fit, 5 did not
    expect(r.scanned).toBe(25);
    expect(r.totals.swaps).toBeGreaterThan(0);
    expect(r.swaps.some((s) => s.reason === NOT_PRICED_BUDGET)).toBe(false);
  });

  it("fails as a whole on the platform's own refusal: no report, nothing to cache", async () => {
    const base = fixtureHttp("wallet-41xq.json");
    const failing = (at: "rpc" | "coingecko"): Http => ({
      async get(url, h, t) {
        if (at === "coingecko") throw new AuditFailure(SUBREQUEST_FAILURE);
        return base.get(url, h, t);
      },
      async post(url, body: any) {
        if (at === "rpc" && body.method === "getTransaction") throw new AuditFailure(SUBREQUEST_FAILURE);
        return base.post(url, body);
      },
    });
    const wallet = "41xqFcw6vXW4wfoFNVWASmAaYkHejyKfUPCyu2xAojXc";
    await expect(runAudit(wallet, cfg, failing("rpc"), { limit: 25 })).rejects.toThrow(SUBREQUEST_FAILURE);
    await expect(runAudit(wallet, cfg, failing("coingecko"), { limit: 25 })).rejects.toThrow(SUBREQUEST_FAILURE);
  });
});

describe("Solana RPC retries inside the Worker's budget", () => {
  beforeEach(() => {
    clearMemo();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  /** A full audit of 25 good signatures on a private RPC (5 transactions at a time) through the Worker's transport. */
  async function audit(opts: { rateLimited?: number; refuseV1?: boolean }) {
    let posts = 0;
    let rateLimited = opts.rateLimited ?? 0;
    const fetchFn = async (_url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return new Response(JSON.stringify({ data: [] }));
      posts++;
      const body = JSON.parse(String(init.body));
      if (body.method === "getSignaturesForAddress") {
        return new Response(JSON.stringify({ result: Array.from({ length: 25 }, (_, i) => ({ signature: `s${i}`, err: null, blockTime: 1 })) }));
      }
      // The first transaction is read alone; the rate limit answers come once five are asked for at a time.
      if (posts > 2 && rateLimited > 0) return rateLimited--, new Response("{}", { status: 429 });
      // Answer a little later, so the five workers really overlap.
      await new Promise((r) => setTimeout(r, 5));
      if (opts.refuseV1 && body.params[1].maxSupportedTransactionVersion === 1) {
        return new Response(JSON.stringify({ error: { code: -32602, message: "invalid param: maxSupportedTransactionVersion" } }));
      }
      return new Response(JSON.stringify({ result: null }));
    };
    const budget = auditBudget();
    let plan = -1;
    let done = false;
    const run = runAudit("41xqFcw6vXW4wfoFNVWASmAaYkHejyKfUPCyu2xAojXc", { ...cfg, rpcUrl: "https://rpc.private.test" }, workerHttp(budget, fetchFn), {
      limit: 25,
      maxCoingeckoCalls: () => (plan = coingeckoPlan(budget)),
    }).finally(() => (done = true));
    while (!done) await vi.advanceTimersByTimeAsync(1000);
    const r = await run;
    return { posts, plan, notRead: r.skipped.filter((s) => s.reason === NOT_READ_BUDGET).length, skipped: r.skipped.length };
  }

  it("reads all 25 transactions after 5 rate-limit answers, and after 8", async () => {
    expect(await audit({ rateLimited: 5 })).toEqual({ posts: 31, plan: 13, notRead: 0, skipped: 25 });
    expect(await audit({ rateLimited: 8 })).toEqual({ posts: 34, plan: AUDIT_COINGECKO_CALLS_MIN, notRead: 0, skipped: 25 });
  });

  it("past 8 retries records the transactions it could not read, and keeps 14 requests for CoinGecko", async () => {
    const r = await audit({ rateLimited: 10 });
    expect(r.posts).toBe(AUDIT_RPC_REQUESTS);
    expect(r.notRead).toBeGreaterThan(0);
    expect(r.plan).toBe(AUDIT_COINGECKO_CALLS_MIN);
  });

  it("spends one extra request, not five, on an RPC that refuses transaction version 1", async () => {
    expect(await audit({ refuseV1: true })).toEqual({ posts: 27, plan: 17, notRead: 0, skipped: 25 });
  });
});

describe("Solana RPC client", () => {
  it("remembers that the RPC refuses transaction version 1, so the fallback costs one extra request, not one per transaction", async () => {
    const versions: number[] = [];
    const http: Http = {
      async get() {
        throw new Error("no GET");
      },
      async post(_url, body: any) {
        const v = body.params[1].maxSupportedTransactionVersion;
        versions.push(v);
        if (v === 1) return { status: 200, body: { error: { code: -32602, message: "invalid param: maxSupportedTransactionVersion" } } };
        return { status: 200, body: { result: { slot: 1 } } };
      },
    };
    const usage: Usage = { rpcCalls: 0, coingeckoCalls: 0 };
    const sol = new Solana(http, "https://rpc.test", usage);
    for (const s of ["a", "b", "c"]) expect(await sol.transaction(s)).toEqual({ slot: 1 });
    expect(versions).toEqual([1, 0, 0, 0]);
    expect(usage.rpcCalls).toBe(4);
  });

  it("settles the version with the first transaction before the others go out, also when they are read in parallel", async () => {
    const versions: number[] = [];
    const http: Http = {
      async get() {
        throw new Error("no GET");
      },
      async post(_url, body: any) {
        const v = body.params[1].maxSupportedTransactionVersion;
        versions.push(v);
        await new Promise((r) => setTimeout(r, 2));
        if (v === 1) return { status: 200, body: { error: { code: -32602, message: "invalid param: maxSupportedTransactionVersion" } } };
        return { status: 200, body: { result: { slot: 1 } } };
      },
    };
    const usage: Usage = { rpcCalls: 0, coingeckoCalls: 0 };
    const sol = new Solana(http, "https://rpc.test", usage);
    const out = await Promise.all(["a", "b", "c", "d", "e"].map((s) => sol.transaction(s)));
    expect(out).toEqual(Array(5).fill({ slot: 1 }));
    expect(versions).toEqual([1, 0, 0, 0, 0, 0]);
  });

  it("goes on reading when the first transaction fails for another reason", async () => {
    let n = 0;
    const http: Http = {
      async get() {
        throw new Error("no GET");
      },
      async post() {
        return ++n === 1 ? { status: 500, body: null } : { status: 200, body: { result: { slot: 2 } } };
      },
    };
    const sol = new Solana(http, "https://rpc.test", { rpcCalls: 0, coingeckoCalls: 0 });
    const out = await Promise.allSettled(["a", "b", "c"].map((s) => sol.transaction(s)));
    expect(out.map((o) => o.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
  });
});
