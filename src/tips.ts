// "What drives this number": short findings computed from one audit. Facts about the wallet's own
// swaps only (where the cost went, which route and pools it came from); no recommendations to buy,
// sell or hold anything.

import type { Report, SwapRow } from "./audit";

export interface Tip {
  /** Stable id, for the page and tests. */
  kind: "outside-pool" | "thin-pools" | "route" | "token" | "range" | "beat-market" | "low-confidence";
  title: string;
  text: string;
}

const LOW_LIQ_USD = 50_000;
const usd = (n: number) => (n < 0 ? "-$" : "$") + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const bps = (n: number) => `${n > 0 ? "+" : ""}${(n / 100).toFixed(2)}%`;
const pct = (n: number) => `${Math.round(n * 100)}%`;
const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

export function buildTips(r: Pick<Report, "totals" | "byVenue" | "byToken" | "swaps">): Tip[] {
  const tips: Tip[] = [];
  const t = r.totals;
  const counted = r.swaps.filter((s) => s.priced && !s.outlier);
  if (counted.length === 0) return tips;

  // 1. Paid outside the pool: fees set by whoever built the transaction (bot, app, aggregator), not by the market.
  const s = t.split;
  if (s.swaps > 0 && s.outsidePoolUsd > 0 && s.costUsd > 0) {
    const share = s.outsidePoolUsd / s.costUsd;
    if (share >= 0.2) {
      tips.push({
        kind: "outside-pool",
        title: `${pct(Math.min(1, share))} of the measurable cost never reached the pool`,
        text:
          `On ${plural(s.swaps, "single-pool swap")}, ${usd(s.outsidePoolUsd)} of ${usd(s.costUsd)} went to protocol, creator or bot fees and tips ` +
          `rather than to price impact. That part depends on the app or bot that built the transactions and its fee settings, not on how the market moved.`,
      });
    }
  }

  // 2. In-pool loss on thin pools: price impact grows with trade size relative to the pool's depth.
  const thin = counted.filter(
    (x) => x.pool && x.pool.reserveUsd > 0 && x.pool.reserveUsd < LOW_LIQ_USD && (x.bps ?? 0) > 100,
  );
  if (thin.length > 0) {
    const notional = thin.reduce((a, x) => a + x.notionalUsd!, 0);
    const cost = thin.reduce((a, x) => a + x.costUsd!, 0);
    const split = thin.filter((x) => x.outsidePoolUsd != null);
    const inside = split.reduce((a, x) => a + inPool(x), 0);
    const maxShare = Math.max(...thin.map((x) => x.notionalUsd! / x.pool!.reserveUsd));
    tips.push({
      kind: "thin-pools",
      title: `${plural(thin.length, "swap")} cost more than 1% in pools under $50k liquidity`,
      text:
        `${thin.length === 1 ? "It" : "Together they"} moved ${usd(notional)} and cost ${usd(cost)} (${bps(notional > 0 ? (cost / notional) * 1e4 : 0)})` +
        (split.length ? `; ${usd(inside)} of it was lost inside the pool on ${split.length === 1 ? "the swap" : `the ${split.length} swaps`} where that can be split. ` : ". ") +
        `${thin.length === 1 ? "It was" : "The largest was"} ${(maxShare * 100).toFixed(maxShare < 0.1 ? 1 : 0)}% of its pool's liquidity as CoinGecko shows it now. ` +
        `Price impact grows with order size relative to pool depth: the same order in a deeper pool, or split into smaller orders, moves the price less.`,
    });
  }

  // 3. Route comparison (only with more than one route and a real gap).
  const venues = r.byVenue.filter((v) => v.swaps >= 2 && v.notionalUsd > 0);
  if (venues.length >= 2) {
    const sorted = [...venues].sort((a, b) => b.avgBps - a.avgBps);
    const worst = sorted[0];
    const best = sorted[sorted.length - 1];
    if (worst.avgBps - best.avgBps >= 50) {
      tips.push({
        kind: "route",
        title: `Costliest route: ${worst.venue} (${bps(worst.avgBps)})`,
        text:
          `${worst.venue} averaged ${bps(worst.avgBps)} over ${plural(worst.swaps, "swap")}; ${best.venue} averaged ${bps(best.avgBps)} over ${plural(best.swaps, "swap")}. ` +
          `Tokens and sizes differ between routes, so this compares the fills you got, not the routes in general.`,
      });
    }
  } else if (r.byVenue.length === 1 && r.byVenue[0].swaps >= 2) {
    const v = r.byVenue[0];
    tips.push({
      kind: "route",
      title: `Every priced swap went through ${v.venue}`,
      text: `${plural(v.swaps, "swap")} averaged ${bps(v.avgBps)} there. With a single route there is nothing in this audit to compare it with.`,
    });
  }

  // 4. Token that cost the most.
  const tok = r.byToken[0];
  if (tok && t.costUsd > 0 && tok.costUsd > 0 && r.byToken.length > 1) {
    tips.push({
      kind: "token",
      title: `${tok.symbol} accounts for ${pct(Math.min(1, tok.costUsd / t.costUsd))} of the cost`,
      text: `${plural(tok.swaps, "swap")} in ${tok.symbol}: ${usd(tok.costUsd)} on ${usd(tok.notionalUsd)} traded (${bps(tok.avgBps)}).`,
    });
  }

  // 5. Fills outside the trade minute's whole range.
  const ranged = counted.filter((x) => x.vsBand && x.vsBand !== "no-candle");
  const worse = ranged.filter((x) => x.vsBand === "worse-than-range");
  if (worse.length > 0) {
    tips.push({
      kind: "range",
      title: `${worse.length} of ${ranged.length} fills were worse than every trade that minute`,
      text:
        `Their price was outside the low–high range of the pool's own minute candle. Market moves inside the minute cannot explain that part; ` +
        `fees charged on top of the pool price can.`,
    });
  }

  // 6. Better than market overall.
  if (t.costUsd < 0) {
    tips.push({
      kind: "beat-market",
      title: `Fills beat the reference price by ${usd(-t.costUsd)} overall`,
      text: `Negative slippage happens when the price moved in your favour between the reference minute and the fill, or the route found a better price than the reference pool.`,
    });
  }

  // 7. How much of the total rests on low-confidence prices.
  const low = counted.filter((x) => x.confidence === "low");
  if (low.length > 0 && t.costUsd > 0) {
    const lowCost = low.reduce((a, x) => a + x.costUsd!, 0);
    if (lowCost / t.costUsd >= 0.25) {
      tips.push({
        kind: "low-confidence",
        title: `${pct(Math.min(1, lowCost / t.costUsd))} of the total rests on low-confidence prices`,
        text: `${plural(low.length, "swap")} were priced on thin pools or stale candles. The high/medium-confidence total is ${usd(t.costUsdHighMedium)}.`,
      });
    }
  }

  return tips;
}

/** Cost lost inside the pool: total cost minus what was paid outside it (when it could be split). */
function inPool(x: SwapRow): number {
  return x.costUsd! - (x.outsidePoolUsd ?? 0);
}
