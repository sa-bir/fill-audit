// The request budget of one audit: it must fit the 50 outbound requests of a Cloudflare Workers Free
// invocation, and running out of requests must never be reported as missing market data.
import { beforeEach, describe, expect, it } from "vitest";
import { NOT_PRICED_BUDGET, NOT_READ_BUDGET, priceSwaps, runAudit } from "../src/audit";
import { RequestBudget } from "../src/guard";
import { WSOL_MINT, type ParsedSwap } from "../src/parse";
import { AuditFailure, CoinGecko, configFrom, RequestBudgetError, Solana, type Http, type Usage } from "../src/sources";
import {
  AUDIT_COINGECKO_CALLS,
  AUDIT_COINGECKO_REQUESTS,
  AUDIT_RPC_REQUESTS,
  auditBudget,
  clearMemo,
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

describe("request arithmetic of one Worker audit", () => {
  it("stays under the platform limit by construction", () => {
    expect(MAX_AUDIT_LIMIT).toBe(25);
    expect(AUDIT_RPC_REQUESTS).toBe(1 + MAX_AUDIT_LIMIT + 4);
    expect(AUDIT_COINGECKO_REQUESTS).toBeGreaterThanOrEqual(AUDIT_COINGECKO_CALLS);
    expect(AUDIT_RPC_REQUESTS + AUDIT_COINGECKO_REQUESTS).toBe(48);
    expect(AUDIT_RPC_REQUESTS + AUDIT_COINGECKO_REQUESTS).toBeLessThan(PLATFORM_SUBREQUEST_LIMIT);
  });
});

describe("workerHttp", () => {
  beforeEach(() => clearMemo());

  it("makes no request past the budget: at most 30 RPC and 18 CoinGecko requests, 48 in all", async () => {
    let fetches = 0;
    const http = workerHttp(auditBudget(), async () => (fetches++, new Response(JSON.stringify({ result: 1 }), { status: 200 })));
    for (let i = 0; i < AUDIT_RPC_REQUESTS; i++) await http.post("https://rpc.test", { i });
    await expect(http.post("https://rpc.test", {})).rejects.toBeInstanceOf(RequestBudgetError);
    for (let i = 0; i < AUDIT_COINGECKO_REQUESTS; i++) await http.get(`https://cg.test/${i}`, {});
    await expect(http.get("https://cg.test/one-more", {})).rejects.toBeInstanceOf(RequestBudgetError);
    expect(fetches).toBe(48);
  });

  it("answers a repeated CoinGecko read from memory without spending budget, and never uses the Cache API", async () => {
    let fetches = 0;
    const budget = new RequestBudget({ rpc: 0, coingecko: 1 });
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

    // 1 SOL/USD window + 1 /pools/multi + 12 token windows = 14; the other 8 tokens get no request.
    expect(gets).toHaveLength(AUDIT_COINGECKO_CALLS);
    expect(gets.filter((u) => u.includes("/pools/multi/"))).toHaveLength(1);
    expect(r.totals.swaps).toBe(22);
    expect(r.totals.priced).toBe(14); // 12 tokens, one of them with 3 swaps
    const unpriced = r.swaps.filter((s) => !s.priced);
    expect(unpriced).toHaveLength(8);
    for (const s of unpriced) expect(s.reason).toBe(NOT_PRICED_BUDGET);
    // The token with three swaps came last in the wallet's history and is priced all the same.
    expect(r.swaps.filter((s) => s.token.mint === addr("Mint", n - 1)).every((s) => s.priced)).toBe(true);
    expect(JSON.stringify(r.swaps)).not.toMatch(/candle within|lists no pool/);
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
});
