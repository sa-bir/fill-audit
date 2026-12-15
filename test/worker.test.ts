import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ResultCache, WindowLimiter } from "../src/guard";
import worker from "../src/index";
import { PLATFORM_SUBREQUEST_LIMIT, SUBREQUEST_FAILURE } from "../src/worker-http";
import { fixtureHttp } from "./helpers";

const W41 = "41xqFcw6vXW4wfoFNVWASmAaYkHejyKfUPCyu2xAojXc";
const W53 = "53FuyLA1aMkQZwh6nZp45w9GE1qwaoS5XXnFfLdrYini";

describe("WindowLimiter / ResultCache", () => {
  it("allows max hits per window per key, then says how long to wait", () => {
    const l = new WindowLimiter(2, 1000);
    expect(l.take("a", 0)).toBe(0);
    expect(l.take("a", 100)).toBe(0);
    expect(l.take("a", 200)).toBe(800);
    expect(l.take("b", 200)).toBe(0);
    expect(l.take("a", 1001)).toBe(0);
  });
  it("shares one run per key and keeps the result for the TTL; failures are not kept", async () => {
    const c = new ResultCache<number>(1000);
    let runs = 0;
    const work = async () => ++runs;
    const [a, b] = [c.run("k", work), c.inFlight("k")!];
    expect(await a).toBe(1);
    expect(await b).toBe(1);
    expect(c.get("k")?.value).toBe(1);
    await expect(c.run("bad", async () => Promise.reject(new Error("x")))).rejects.toThrow("x");
    expect(c.get("bad")).toBeNull();
  });
  it("answers but does not keep a result the caller turns down", async () => {
    const c = new ResultCache<{ incomplete: boolean }>(1000);
    expect(await c.run("k", async () => ({ incomplete: true }), (v) => !v.incomplete)).toEqual({ incomplete: true });
    expect(c.get("k")).toBeNull();
    expect(c.inFlight("k")).toBeUndefined();
    await c.run("k", async () => ({ incomplete: false }), (v) => !v.incomplete);
    expect(c.get("k")?.value).toEqual({ incomplete: false });
  });
});

describe("Worker /api/audit (fixture-backed fetch)", () => {
  let fetches = 0;
  beforeAll(() => {
    const h41 = fixtureHttp("wallet-41xq.json");
    const h53 = fixtureHttp("wallet-53fu.json");
    // No `caches` global: the Worker must not use the Cache API (its calls would count as subrequests).
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      fetches++;
      let r;
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        try {
          r = await h41.post(url, body);
        } catch {
          r = await h53.post(url, body);
        }
      } else {
        try {
          r = await h41.get(url, {});
        } catch {
          r = await h53.get(url, {});
        }
      }
      return new Response(JSON.stringify(r.body), { status: r.status });
    });
  });
  afterAll(() => vi.unstubAllGlobals());

  const env = { COINGECKO_PRO_API_KEY: "test", SOLANA_RPC_URL: "https://rpc.test", ASSETS: { fetch: async () => new Response("asset") } } as any;
  const ctx = { waitUntil: (_p: Promise<unknown>) => {}, passThroughOnException: () => {} } as any;
  const call = (q: string, ip = "1.1.1.1") =>
    worker.fetch(new Request(`https://x.test/api/audit?${q}`, { headers: { "cf-connecting-ip": ip } }), env, ctx);

  it("rejects a bad wallet", async () => {
    const r = await call("wallet=nope");
    expect(r.status).toBe(400);
  });

  it("streams progress then the report; a repeat within 5 minutes is served from memory", async () => {
    const r = await call(`wallet=${W41}&limit=25&stream=1`);
    const lines = (await r.text()).trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0].type).toBe("progress");
    expect(lines.some((l) => l.stage === "candles")).toBe(true);
    const last = lines[lines.length - 1];
    expect(last.type).toBe("report");
    expect(last.report.totals.costUsd).toBeCloseTo(114.6, 1);

    // 1 + 25 Solana RPC requests and 7 CoinGecko requests: well inside one invocation's limit.
    expect(fetches).toBe(33);
    expect(fetches).toBeLessThan(PLATFORM_SUBREQUEST_LIMIT);

    const before = fetches;
    const again: any = await (await call(`wallet=${W41}&limit=25`)).json();
    expect(fetches).toBe(before);
    expect(again.cache.hit).toBe(true);
    expect(again.totals.costUsd).toBeCloseTo(114.6, 1);
  });

  it("clamps limit to 25: limit=50 is the same audit as limit=25", async () => {
    const before = fetches;
    const r: any = await (await call(`wallet=${W41}&limit=50`)).json();
    expect(fetches).toBe(before);
    expect(r.cache.hit).toBe(true);
    expect(r.scanned).toBe(25);
  });

  it("limits new audits per visitor with a clear message; cached repeats stay free", async () => {
    const ip = "9.9.9.9";
    // 41xq is cached from the previous test: never limited.
    for (let i = 0; i < 8; i++) expect((await call(`wallet=${W41}&limit=25`, ip)).status).toBe(200);
    // A wallet that fails validation is charged to no limit.
    for (let i = 0; i < 20; i++) expect((await call("wallet=nope", ip)).status).toBe(400);
    // New audits (different limits -> different cache keys; they are not in the fixture and fail with 502,
    // which still spends a slot, as it would have spent API calls): 6 allowed, the 7th refused.
    const statuses: number[] = [];
    for (const limit of [24, 23, 22, 21, 20, 19]) statuses.push((await call(`wallet=${W53}&limit=${limit}`, ip)).status);
    expect(statuses).toEqual([502, 502, 502, 502, 502, 502]);
    const r = await call(`wallet=${W53}&limit=18`, ip);
    expect(r.status).toBe(429);
    expect(r.headers.get("retry-after")).toMatch(/^\d+$/);
    const body: any = await r.json();
    expect(body.error).toMatch(/6 new audits per 10 minutes/);
  });
});

describe("Worker /api/audit when the platform refuses a request", () => {
  afterEach(() => vi.unstubAllGlobals());
  const env = { COINGECKO_PRO_API_KEY: "test", SOLANA_RPC_URL: "https://rpc.test", ASSETS: { fetch: async () => new Response("asset") } } as any;
  const ctx = { waitUntil: (_p: Promise<unknown>) => {}, passThroughOnException: () => {} } as any;
  const W = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";

  it("reports 'Too many subrequests' as a failed audit (never a report, never cached)", async () => {
    vi.resetModules();
    const fresh = (await import("../src/index")).default;
    let fetches = 0;
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      fetches++;
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.method === "getSignaturesForAddress") return new Response(JSON.stringify({ result: [{ signature: "s1", err: null, blockTime: 1 }] }));
      throw new Error("Too many subrequests by single Worker invocation. To configure this limit, refer to the docs.");
    });
    const call = (q: string) => fresh.fetch(new Request(`https://x.test/api/audit?${q}`, { headers: { "cf-connecting-ip": "4.4.4.4" } }), env, ctx);

    const plain = await call(`wallet=${W}`);
    expect(plain.status).toBe(502);
    expect(((await plain.json()) as any).error).toBe(SUBREQUEST_FAILURE);

    const before = fetches;
    const lines = (await (await call(`wallet=${W}&stream=1`)).text()).trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[lines.length - 1]).toEqual({ type: "error", error: SUBREQUEST_FAILURE });
    expect(lines.some((l) => l.type === "report")).toBe(false);
    // The failure was not kept: the second call went to the network again.
    expect(fetches).toBeGreaterThan(before);
  });
});

describe("Worker /api/exit (recorded CoinGecko and Jupiter answers)", () => {
  const raw = (name: string): string => readFileSync(new URL(`./fixtures/radar/${name}.json`, import.meta.url), "utf8");
  const MID = "7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump"; // TWO
  const POOL = "cC5kYKLWpD1nmCwvb8YGtZjqNuyAbe58b8HeuZiAuJV";
  const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const ctx = { waitUntil: (_p: Promise<unknown>) => {}, passThroughOnException: () => {} } as any;
  const baseEnv = { COINGECKO_API_KEY: "test-key-not-a-real-one", SOLANA_RPC_URL: "https://rpc.test", ASSETS: { fetch: async () => new Response("asset") } };

  let coingecko = 0;
  let other = 0;
  /** What CoinGecko answers for a path; a test may override one path. */
  let override: (path: string) => [number, string] | null = () => null;
  let fresh: typeof worker;

  beforeEach(async () => {
    coingecko = 0;
    other = 0;
    override = () => null;
    vi.resetModules();
    fresh = (await import("../src/index")).default;
    vi.stubGlobal("fetch", async (url: string) => {
      let route: [number, string] | undefined;
      if (url.startsWith("https://api.coingecko.com/api/v3")) {
        coingecko++;
        const path = url.replace("https://api.coingecko.com/api/v3", "");
        route = override(path) ?? {
          [`/onchain/networks/solana/tokens/${MID}/info`]: [200, raw("mid-info")] as [number, string],
          [`/onchain/networks/solana/tokens/${MID}?include=top_pools`]: [200, raw("mid-token")] as [number, string],
          [`/onchain/simple/networks/solana/token_price/${MID}`]: [200, raw("mid-price")] as [number, string],
          [`/onchain/networks/solana/pools/${POOL}/ohlcv/hour?limit=24`]: [200, raw("mid-ohlcv")] as [number, string],
          [`/onchain/networks/solana/pools/${POOL}/trades`]: [200, raw("mid-trades")] as [number, string],
        }[path];
      } else {
        other++;
        if (url.includes(`inputMint=${USDC}`) && url.includes("amount=200000000&")) route = [200, raw("jupiter-quote-buy")];
        else if (url.includes(`inputMint=${MID}`) && url.includes("amount=64554533003&")) route = [200, raw("jupiter-quote-sell")];
        else route = [400, raw("jupiter-error-not-tradable")];
      }
      if (!route) throw new Error(`unexpected request ${url}`);
      return new Response(route[1], { status: route[0] });
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  const call = (q: string, ip = "2.2.2.2", env: Record<string, unknown> = baseEnv) =>
    fresh.fetch(new Request(`https://x.test/api/exit?${q}`, { headers: { "cf-connecting-ip": ip } }), env as any, ctx);

  it("answers the sheet, then the same check from memory for 60 s; one check stays far below 50 requests", async () => {
    const first: any = await (await call(`mint=${MID}&usd=200`)).json();
    expect(first.verdict.rating).toBe("Tradable");
    expect(first.incomplete).toBeUndefined();
    expect(coingecko).toBe(5);
    expect(coingecko + other).toBeLessThan(PLATFORM_SUBREQUEST_LIMIT);
    const before = coingecko + other;
    const again: any = await (await call(`mint=${MID}&usd=200`)).json();
    expect(again.cache.hit).toBe(true);
    expect(coingecko + other).toBe(before);
  });

  it("refuses a size that is not a plain number, a bad address and a base asset with 400, at no cost and charged to no limit", async () => {
    const env = { ...baseEnv, EXIT_PER_IP_10MIN: "1", EXIT_PER_HOUR: "1" };
    for (const q of [`mint=${MID}&usd=0x64`, `mint=${MID}&usd=2e2`, `mint=${MID}&usd=%20200`, `mint=${MID}&usd=0`, `mint=${MID}&usd=25001`, "mint=nope&usd=200", "mint=So11111111111111111111111111111111111111112&usd=200"]) {
      expect((await call(q, "3.3.3.3", env)).status, q).toBe(400);
    }
    expect(coingecko + other).toBe(0);
    // The one check this visitor and this isolate are allowed is still there.
    expect((await call(`mint=${MID}&usd=200`, "3.3.3.3", env)).status).toBe(200);
    const refused = await call(`mint=${MID}&usd=50`, "3.3.3.3", env);
    expect(refused.status).toBe(429);
    expect(((await refused.json()) as any).error).toMatch(/1 new exit checks per 10 minutes/);
  });

  it("has its own hourly budget: using it up refuses exit checks and leaves audits alone", async () => {
    const env = { ...baseEnv, EXIT_PER_HOUR: "2", AUDIT_PER_HOUR: "1" };
    expect((await call(`mint=${MID}&usd=200`, "5.5.5.1", env)).status).toBe(200);
    expect((await call(`mint=${MID}&usd=50`, "5.5.5.2", env)).status).toBe(200);
    const third = await call(`mint=${MID}&usd=1000`, "5.5.5.3", env);
    expect(third.status).toBe(429);
    expect(((await third.json()) as any).error).toMatch(/hourly budget for new exit checks/);
    // The refused visitor keeps their own slot, and the audits' budget (1 per hour here) is untouched.
    const audit = await fresh.fetch(new Request("https://x.test/api/audit?wallet=41xqFcw6vXW4wfoFNVWASmAaYkHejyKfUPCyu2xAojXc", { headers: { "cf-connecting-ip": "5.5.5.3" } }), env as any, ctx);
    expect(audit.status).not.toBe(429);
    // And the reverse: with the audits' budget now used up, a cached exit check and a 400 still answer.
    const audit2 = await fresh.fetch(new Request("https://x.test/api/audit?wallet=53FuyLA1aMkQZwh6nZp45w9GE1qwaoS5XXnFfLdrYini", { headers: { "cf-connecting-ip": "5.5.5.4" } }), env as any, ctx);
    expect(audit2.status).toBe(429);
    expect((await call(`mint=${MID}&usd=200`, "5.5.5.4", env)).status).toBe(200);
  });

  it("answers 503 when CoinGecko rate-limits, 502 when it is down, 400 when it does not know the token", async () => {
    override = () => [429, "{}"];
    const limited = await call(`mint=${MID}&usd=200`, "6.6.6.1");
    expect(limited.status).toBe(503);
    expect(((await limited.json()) as any).error).toMatch(/rate limit/);
    override = () => [500, "{}"];
    expect((await call(`mint=${MID}&usd=200`, "6.6.6.2")).status).toBe(502);
    override = () => [404, raw("error-404")];
    expect((await call(`mint=${MID}&usd=200`, "6.6.6.3")).status).toBe(400);
  });

  it("says so when no CoinGecko key is set (503, no request made)", async () => {
    const r = await call(`mint=${MID}&usd=200`, "7.7.7.7", { ...baseEnv, COINGECKO_API_KEY: "" });
    expect(r.status).toBe(503);
    expect(((await r.json()) as any).error).toMatch(/needs a CoinGecko API key/);
    expect(coingecko).toBe(0);
  });

  it("does not keep a sheet with a failed CoinGecko read behind it", async () => {
    override = (path) => (path.endsWith("/trades") ? [500, "{}"] : null);
    const partial: any = await (await call(`mint=${MID}&usd=200`, "8.8.8.8")).json();
    expect(partial.incomplete).toBe(true);
    override = () => null;
    const before = coingecko;
    const full: any = await (await call(`mint=${MID}&usd=200`, "8.8.8.8")).json();
    expect(full.cache).toBeUndefined();
    expect(full.incomplete).toBeUndefined();
    expect(coingecko).toBeGreaterThan(before);
  });
});
