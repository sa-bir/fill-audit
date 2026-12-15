// Exit check: before you buy, what does getting back out cost at your size?
// CoinGecko onchain data supplies the token, its pools and the risk inputs; Jupiter's keyless quote API
// supplies an executable buy-then-sell round trip. The engine is in src/radar (Akratos Exit Radar).

import { CoinGeckoClient, CoinGeckoError, settle } from "./radar/coingecko.js";
import { quoteExitCost } from "./radar/exit-cost.js";
import { buildRiskSheet, deepestPool, fmtMetric } from "./radar/risk.js";
import {
  BASE_ASSETS,
  DEFAULT_THRESHOLDS,
  type Candle,
  type FetchLike,
  type PoolSummary,
  type RiskSheet,
  type Sourced,
  type Trade,
} from "./radar/types.js";

export const MIN_SIZE_USD = 1;
export const MAX_SIZE_USD = 25_000;

export function isMint(s: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
}

export class ExitInputError extends Error {}

export interface ExitOptions {
  apiKey?: string;
  pro?: boolean;
  fetch?: FetchLike;
  now?: () => number;
}

/** Plain words for a CoinGecko failure; never echoes the key. */
function explain(e: CoinGeckoError): string {
  switch (e.kind) {
    case "rate_limited":
      return "CoinGecko's rate limit was reached. Try again in a minute.";
    case "not_found":
      return "CoinGecko has no Solana token at this address.";
    case "bad_input":
      return "CoinGecko refused this address.";
    default:
      return "CoinGecko data could not be read right now. Try again in a minute.";
  }
}

/** Throws ExitInputError for an address or size that cannot be checked; costs no API call. */
export function validateExit(mint: string, sizeUsd: number): void {
  if (!isMint(mint)) throw new ExitInputError("Enter a Solana token address (base58, 32-44 characters).");
  const base = BASE_ASSETS[mint];
  if (base !== undefined) throw new ExitInputError(`${base} is a base asset, not a long-tail token: there is no exit to check.`);
  if (!Number.isFinite(sizeUsd) || sizeUsd < MIN_SIZE_USD || sizeUsd > MAX_SIZE_USD) {
    throw new ExitInputError(`Size must be between $${MIN_SIZE_USD} and $${MAX_SIZE_USD.toLocaleString("en-US")}.`);
  }
}

/** The whole sheet for one token at one size, exactly as the Exit Radar command line builds it. */
export async function exitCheck(mint: string, sizeUsd: number, opts: ExitOptions): Promise<RiskSheet> {
  validateExit(mint, sizeUsd);
  const now = opts.now ?? Date.now;
  const fetchDep = opts.fetch ? { fetch: opts.fetch } : {};
  const cg = new CoinGeckoClient({ apiKey: opts.apiKey, pro: opts.pro === true, ...fetchDep, now });

  const failures: CoinGeckoError[] = [];
  const part = <T>(read: Promise<Sourced<T>>): Promise<Sourced<T>> =>
    settle(
      read.catch((e: unknown) => {
        if (e instanceof CoinGeckoError) failures.push(e);
        throw e;
      }),
    );

  const [info, pools, priceUsd] = await Promise.all([part(cg.tokenInfo(mint)), part(cg.tokenPools(mint)), part(cg.tokenPrice(mint))]);
  if (info.value === null && pools.value === null) {
    const first = failures[0];
    throw first ? new ExitInputError(explain(first)) : new ExitInputError("CoinGecko returned nothing for this token.");
  }
  const deepest = pools.value !== null ? deepestPool(pools.value.pools, mint) : null;
  const pool: Sourced<PoolSummary> =
    deepest !== null ? { value: deepest, source: pools.source } : { value: null, source: pools.source, note: pools.note ?? "no pool listed" };
  const noPool = <T>(): Sourced<T> => ({ value: null, source: pools.source, note: pools.note ?? "no pool listed" });
  const candleToken = deepest !== null && deepest.baseMint !== mint ? mint : undefined;
  const [candles, trades] =
    deepest !== null
      ? await Promise.all([part(cg.poolOhlcvHour(deepest.address, 24, candleToken)), part(cg.poolTrades(deepest.address))])
      : [noPool<Candle[]>(), noPool<Trade[]>()];

  const exit = await quoteExitCost({ mint, sizeUsd, pool }, { ...fetchDep, now });
  const sheet = buildRiskSheet({ mint, sizeUsd, nowMs: now(), info, pools, candles, trades, priceUsd, exit, thresholds: DEFAULT_THRESHOLDS });
  // Each measure also as the engine formats it, so the page shows exactly what the command line prints.
  return { ...sheet, metrics: sheet.metrics.map((m) => ({ ...m, text: fmtMetric(m) })) };
}
