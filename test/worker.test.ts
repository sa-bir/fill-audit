import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ResultCache, WindowLimiter } from "../src/guard";
import worker from "../src/index";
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
});

describe("Worker /api/audit (fixture-backed fetch)", () => {
  let fetches = 0;
  beforeAll(() => {
    const h41 = fixtureHttp("wallet-41xq.json");
    const h53 = fixtureHttp("wallet-53fu.json");
    vi.stubGlobal("caches", { default: { match: async () => undefined, put: async () => {} } });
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

    const before = fetches;
    const again: any = await (await call(`wallet=${W41}&limit=25`)).json();
    expect(fetches).toBe(before);
    expect(again.cache.hit).toBe(true);
    expect(again.totals.costUsd).toBeCloseTo(114.6, 1);
  });

  it("limits new audits per visitor with a clear message; cached repeats stay free", async () => {
    const ip = "9.9.9.9";
    // 41xq is cached from the previous test: never limited.
    for (let i = 0; i < 8; i++) expect((await call(`wallet=${W41}&limit=25`, ip)).status).toBe(200);
    // New audits (different limits -> different cache keys; most are not in the fixture and fail with 502,
    // which still spends a slot, as it would have spent API calls): 6 allowed, the 7th refused.
    const statuses: number[] = [];
    for (const limit of [40, 39, 38, 37, 36, 35, 34]) statuses.push((await call(`wallet=${W53}&limit=${limit}`, ip)).status);
    expect(statuses.slice(0, 6).every((s) => s !== 429)).toBe(true);
    const r = await call(`wallet=${W53}&limit=33`, ip);
    expect(r.status).toBe(429);
    expect(r.headers.get("retry-after")).toMatch(/^\d+$/);
    const body: any = await r.json();
    expect(body.error).toMatch(/6 new audits per 10 minutes/);
  });
});
