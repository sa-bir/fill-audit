// Exit check: before you buy, what does getting back out cost at your size?
// CoinGecko onchain data supplies the token, its pools and the risk inputs; Jupiter's keyless quote API
// supplies two executable quotes taken at the same moment (buy at your size, sell what that buy pays out),
// both against the market as it stands. The engine is in src/radar (Akratos Exit Radar).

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

/** The request itself cannot be checked (bad address, base asset, size out of range, token unknown to CoinGecko): HTTP 400. */
export class ExitInputError extends Error {}

/** CoinGecko could not be read (rate limit, outage, missing or refused key): HTTP 503 or 502, never 400. */
export class ExitUpstreamError extends Error {
  constructor(
    message: string,
    readonly status: 502 | 503,
  ) {
    super(message);
  }
}

/** A risk sheet as the Worker returns it. `incomplete` is true when a CoinGecko read behind it failed. */
export type ExitSheet = RiskSheet & { incomplete?: boolean };

/** Parses the `usd` query value: plain decimal digits only, at most two decimals. Anything else is NaN. */
export function parseUsd(raw: string | null): number {
  if (raw === null) return 200;
  return /^\d{1,5}(\.\d{1,2})?$/.test(raw) ? Number(raw) : NaN;
}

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
    case "no_key":
      return "The exit check needs a CoinGecko API key (COINGECKO_API_KEY or COINGECKO_PRO_API_KEY); none is set on this server.";
    case "unauthorized":
      return "CoinGecko refused the API key set on this server.";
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
export async function exitCheck(mint: string, sizeUsd: number, opts: ExitOptions): Promise<ExitSheet> {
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
    if (!first) throw new ExitInputError("CoinGecko returned nothing for this token.");
    if (first.kind === "not_found" || first.kind === "bad_input") throw new ExitInputError(explain(first));
    throw new ExitUpstreamError(explain(first), first.kind === "rate_limited" || first.kind === "no_key" ? 503 : 502);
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
  // A sheet with a failed read behind it is marked, so the Worker does not keep it in its 60 s cache.
  const incomplete = failures.length > 0 ? { incomplete: true } : {};
  return { ...sheet, metrics: sheet.metrics.map((m) => ({ ...m, text: fmtMetric(m) })), ...incomplete };
}
