import { describe, expect, it } from "vitest";
import { runAudit } from "../src/audit";
import { configFrom } from "../src/sources";
import { buildTips } from "../src/tips";
import { fixtureHttp } from "./helpers";

const cfg = { ...configFrom({}), minIntervalMs: 0, perMinute: 1e9 };

describe("tips", () => {
  it("bot wallet: outside-pool share, thin pools, top token, out-of-range fills, numbers taken from the report", async () => {
    const r = await runAudit("41xqFcw6vXW4wfoFNVWASmAaYkHejyKfUPCyu2xAojXc", cfg, fixtureHttp("wallet-41xq.json"), { limit: 25 });
    expect(r.tips.map((t) => t.kind)).toEqual(["outside-pool", "thin-pools", "token", "range"]);
    const out = r.tips[0];
    expect(out.title).toBe("53% of the measurable cost never reached the pool");
    expect(out.text).toContain("$56.86 of $107.47");
    const range = r.tips.find((t) => t.kind === "range")!;
    const worse = r.swaps.filter((s) => s.vsBand === "worse-than-range").length;
    expect(range.title.startsWith(`${worse} of `)).toBe(true);
  });

  it("Jupiter wallet: names the costliest route against the cheapest", async () => {
    const r = await runAudit("53FuyLA1aMkQZwh6nZp45w9GE1qwaoS5XXnFfLdrYini", cfg, fixtureHttp("wallet-53fu.json"), { limit: 40 });
    const route = r.tips.find((t) => t.kind === "route")!;
    expect(route.title).toBe("Costliest route: Jupiter → PumpSwap (+171 bps)");
  });

  it("no priced swaps, no tips; no advice words in any tip", async () => {
    const empty = { totals: { costUsd: 0 } as any, byVenue: [], byToken: [], swaps: [] };
    expect(buildTips(empty)).toEqual([]);
    const r = await runAudit("41xqFcw6vXW4wfoFNVWASmAaYkHejyKfUPCyu2xAojXc", cfg, fixtureHttp("wallet-41xq.json"), { limit: 25 });
    for (const t of r.tips) expect(t.title + t.text).not.toMatch(/\b(should|must|buy now|sell now|recommend)\b/i);
  });
});
