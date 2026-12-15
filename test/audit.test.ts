import { describe, expect, it, vi } from "vitest";
import { choosePool, runAudit } from "../src/audit";
import { configFrom, RateGate, type Http } from "../src/sources";
import { fixtureHttp } from "./helpers";

const cfg = { ...configFrom({}), minIntervalMs: 0, perMinute: 1e9 };

/** Wraps a fixture transport and lists the CoinGecko paths it was asked for. */
function counting(h: Http) {
  const gets: string[] = [];
  return { gets, http: { post: h.post, get: (u: string, hd: Record<string, string>, t?: number) => (gets.push(u), h.get(u, hd, t)) } as Http };
}

describe("runAudit on recorded wallet data", () => {
  it("wallet 41xq (bot user, PumpSwap): every number traces back to the fixture", async () => {
    const r = await runAudit("41xqFcw6vXW4wfoFNVWASmAaYkHejyKfUPCyu2xAojXc", cfg, fixtureHttp("wallet-41xq.json"), { limit: 25 });
    expect(r.scanned).toBe(25);
    expect(r.totals.swaps).toBe(15);
    expect(r.totals.priced).toBe(15);
    expect(r.totals.outliers).toBe(0);
    expect(r.totals.costUsd).toBeCloseTo(114.6, 1);

    // Hand check 1 (README): buy Punch 2cTpVApe... 9.1925 SOL -> 353,168.49409 Punch.
    // SOL ref 55.21401757 (SOL/USDC close 04:42), Punch ref 0.00139855027 (close 04:42).
    // fill = 9.1925 * 55.21401757 / 353168.49409 = 0.00143715; bps = (fill/ref - 1) * 1e4 = 275.9; cost = $13.63
    const buy = r.swaps.find((s) => s.signature.startsWith("2cTpVApe"))!;
    expect(buy.side).toBe("buy");
    expect(buy.marketPrice).toBeCloseTo(0.0013985502718316372, 15);
    expect(buy.solUsd).toBeCloseTo(55.21401756979022, 10);
    expect(buy.bps).toBeCloseTo(275.9, 0);
    expect(buy.costUsd).toBeCloseTo(13.63, 2);
    expect(buy.vsBand).toBe("worse-than-range");
    // The pool itself filled inside the minute's range; the rest was paid outside the pool.
    expect(buy.poolFillPrice!).toBeLessThanOrEqual(buy.band!.high);
    expect(buy.outsidePoolUsd!).toBeGreaterThan(0);

    // Hand check 2 (README): sell Punch 5dthiZ8L... 347,037.732833 Punch -> 9.527783747 SOL.
    // SOL ref 55.30729728, Punch ref 0.00156305811; fill 0.00151844; bps 285.5; cost $15.48
    const sell = r.swaps.find((s) => s.signature.startsWith("5dthiZ8L"))!;
    expect(sell.side).toBe("sell");
    expect(sell.bps).toBeCloseTo(285.45, 1);
    expect(sell.costUsd).toBeCloseTo(15.48, 2);
  });

  it("wallet 53fu (Jupiter user): mostly cheaper fills, totals add up per token and venue", async () => {
    const r = await runAudit("53FuyLA1aMkQZwh6nZp45w9GE1qwaoS5XXnFfLdrYini", cfg, fixtureHttp("wallet-53fu.json"), { limit: 40 });
    expect(r.totals.swaps).toBe(22);
    expect(r.totals.priced).toBe(22);
    const byToken = r.byToken.reduce((a, t) => a + t.costUsd, 0);
    const byVenue = r.byVenue.reduce((a, t) => a + t.costUsd, 0);
    expect(byToken).toBeCloseTo(r.totals.costUsd, 6);
    expect(byVenue).toBeCloseTo(r.totals.costUsd, 6);
    expect(r.totals.avgBps).toBeGreaterThan(0);
    expect(r.totals.avgBps).toBeLessThan(200);
  });
});

describe("CoinGecko request plan", () => {
  it("looks up traded pools in one /pools/multi call and skips /tokens/{mint}/pools when they are listed", async () => {
    const c = counting(fixtureHttp("wallet-41xq.json"));
    const r = await runAudit("41xqFcw6vXW4wfoFNVWASmAaYkHejyKfUPCyu2xAojXc", cfg, c.http, { limit: 25 });
    expect(r.totals.costUsd).toBeCloseTo(114.6, 1);
    expect(c.gets.filter((u) => u.includes("/pools/multi/"))).toHaveLength(1);
    expect(c.gets.filter((u) => /\/tokens\/[^/]+\/pools/.test(u))).toHaveLength(0);
    expect(c.gets).toHaveLength(7); // was 11: 1 multi + 1 SOL/USD window + 5 token windows
  });
  it("falls back to /tokens/{mint}/pools for a token whose traded pool CoinGecko does not list", async () => {
    const c = counting(fixtureHttp("wallet-53fu.json"));
    const r = await runAudit("53FuyLA1aMkQZwh6nZp45w9GE1qwaoS5XXnFfLdrYini", cfg, c.http, { limit: 40 });
    expect(r.totals.priced).toBe(22);
    expect(c.gets).toHaveLength(12); // was 14; inside the Worker's plan of 14 CoinGecko calls per audit
    expect(c.gets.filter((u) => /\/tokens\/[^/]+\/pools/.test(u)).map((u) => u.split("/tokens/")[1].slice(0, 4))).toEqual(["Dfh5"]);
  });
  it("reports progress up to done", async () => {
    const seen: string[] = [];
    await runAudit("41xqFcw6vXW4wfoFNVWASmAaYkHejyKfUPCyu2xAojXc", cfg, fixtureHttp("wallet-41xq.json"), { limit: 25, onProgress: (p) => seen.push(p.stage) });
    expect(seen[0]).toBe("signatures");
    expect(seen).toContain("transactions");
    expect(seen).toContain("candles");
    expect(seen[seen.length - 1]).toBe("done");
  });
});

describe("RateGate", () => {
  it("lets requests through up to the per-minute budget, then waits for the window; refunds free a slot", async () => {
    vi.useFakeTimers();
    try {
      const g = new RateGate(3, 100);
      const times: number[] = [];
      const t0 = Date.now();
      const all = Promise.all([0, 1, 2, 3].map(() => g.take().then(() => times.push(Date.now() - t0))));
      await vi.advanceTimersByTimeAsync(61_000);
      await all;
      expect(times.slice(0, 3)).toEqual([0, 100, 200]);
      expect(times[3]).toBeGreaterThanOrEqual(60_000);
      const g2 = new RateGate(1, 0);
      g2.refund(await g2.take());
      let done = false;
      g2.take().then(() => (done = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("choosePool", () => {
  const p = (address: string, reserveUsd: number, base: string, quote: string) => ({ address, name: "", dex: "", reserveUsd, baseMint: base, quoteMint: quote });
  const SOL = "So11111111111111111111111111111111111111112";
  it("prefers the pool the swap used, if CoinGecko lists it with some liquidity", () => {
    const r = choosePool([p("big", 1e6, "T", SOL), p("used", 2e4, "T", SOL)], "T", new Set(["used"]));
    expect(r).toEqual({ pool: expect.objectContaining({ address: "used" }), tradedHere: true });
  });
  it("otherwise takes the deepest SOL/stable pool, ignoring pools that do not hold the token", () => {
    const r = choosePool([p("other", 9e9, "X", SOL), p("a", 1e5, "T", "WBTC"), p("b", 5e4, SOL, "T")], "T", new Set(["tiny"]));
    expect(r.pool?.address).toBe("b");
    expect(r.tradedHere).toBe(false);
  });
});
