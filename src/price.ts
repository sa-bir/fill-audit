// Pure pricing logic: pick a market reference from minute candles and measure a fill against it.

/** One CoinGecko onchain OHLCV row: [unix seconds, open, high, low, close, volume USD]. */
export type Candle = [number, number, number, number, number, number];

export interface Reference {
  /** USD price used as "the market" for this swap. */
  price: number;
  /** How it was chosen. */
  basis: "prev-close" | "same-minute-open";
  /** Start (unix s) of the candle the price came from. */
  candleTime: number;
  /** Seconds between the reference candle's end and the trade. */
  ageSec: number;
  /** Low / high of the trade's own minute candle (if the pool traded that minute). */
  band: { low: number; high: number } | null;
}

/** A reference older than this is not used; the swap is reported as "not priced". */
export const MAX_REF_AGE_SEC = 15 * 60;

/**
 * Market price right before a trade ("arrival price"): the close of the last 1-minute candle that
 * ended before the trade's minute. The trade's own minute is not used for the price because the
 * candle may already contain this very trade (its open could even be the trade itself), which would
 * hide the cost we want to measure. If the pool had no trade in the last MAX_REF_AGE_SEC, we fall back
 * to the open of the trade's own minute, and mark it.
 */
export function referenceAt(candles: Candle[], tradeTime: number): Reference | null {
  const minute = Math.floor(tradeTime / 60) * 60;
  let prev: Candle | null = null;
  let same: Candle | null = null;
  for (const c of candles) {
    if (c[0] === minute) same = c;
    else if (c[0] < minute && (!prev || c[0] > prev[0])) prev = c;
  }
  const band = same ? { low: same[3], high: same[2] } : null;
  if (prev && valid(prev[4])) {
    const ageSec = tradeTime - (prev[0] + 60);
    if (ageSec <= MAX_REF_AGE_SEC) {
      return { price: prev[4], basis: "prev-close", candleTime: prev[0], ageSec: Math.max(0, ageSec), band };
    }
  }
  if (same && valid(same[1])) {
    return { price: same[1], basis: "same-minute-open", candleTime: same[0], ageSec: 0, band };
  }
  return null;
}

function valid(x: number): boolean {
  return Number.isFinite(x) && x > 0;
}

export interface FillMeasure {
  /** USD value at market of what the wallet gave. */
  gaveUsd: number;
  /** USD value at market of what the wallet got. */
  gotUsd: number;
  /** gaveUsd - gotUsd: value lost to execution (positive = cost, negative = better than market). */
  costUsd: number;
  /** Signed slippage in basis points; positive = worse than market. */
  bps: number;
  /** Token price the wallet effectively paid / received, in USD (buy/sell only). */
  fillPrice: number | null;
  /** Market price of the same token, in USD (buy/sell only). */
  marketPrice: number | null;
}

/**
 * Compare what was given and what was received, both valued at the market reference.
 * - buy  (quote -> token): fill = gaveUsd / tokens;  bps = (fill / market - 1) * 1e4
 * - sell (token -> quote): fill = gotUsd / tokens;   bps = (1 - fill / market) * 1e4
 * - swap (token -> token): bps = cost / gaveUsd * 1e4
 * In every case costUsd = gaveUsd - gotUsd.
 */
export function measureFill(
  side: "buy" | "sell" | "swap",
  gaveUnits: number,
  gavePrice: number,
  gotUnits: number,
  gotPrice: number,
): FillMeasure {
  const gaveUsd = gaveUnits * gavePrice;
  const gotUsd = gotUnits * gotPrice;
  const costUsd = gaveUsd - gotUsd;
  if (side === "buy") {
    const fill = gaveUsd / gotUnits;
    return { gaveUsd, gotUsd, costUsd, bps: (fill / gotPrice - 1) * 1e4, fillPrice: fill, marketPrice: gotPrice };
  }
  if (side === "sell") {
    const fill = gotUsd / gaveUnits;
    return { gaveUsd, gotUsd, costUsd, bps: (1 - fill / gavePrice) * 1e4, fillPrice: fill, marketPrice: gavePrice };
  }
  return { gaveUsd, gotUsd, costUsd, bps: gaveUsd > 0 ? (costUsd / gaveUsd) * 1e4 : 0, fillPrice: null, marketPrice: null };
}

/**
 * Group trade times so each group fits one OHLCV request (limit <= 1000 one-minute candles),
 * including a look-back for the reference candle. Returns [fromMinute, toMinute] pairs.
 */
export function timeWindows(times: number[], maxCandles = 1000, lookbackMin = 16): Array<[number, number]> {
  const minutes = [...new Set(times.map((t) => Math.floor(t / 60) * 60))].sort((a, b) => a - b);
  const out: Array<[number, number]> = [];
  for (const m of minutes) {
    const last = out[out.length - 1];
    if (last && (m - last[0]) / 60 + 1 + lookbackMin <= maxCandles) last[1] = m;
    else out.push([m, m]);
  }
  return out;
}
