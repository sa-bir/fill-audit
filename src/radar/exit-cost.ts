// Exit cost for the Exit Radar: what a round trip loses at a given size, on two quotes taken at the same moment (buy, and sell what the buy pays out).
//
// Two figures are computed for each size and kept apart:
//
//   EXECUTABLE  Two Jupiter quotes: USDC -> token for the size, then token -> USDC for exactly the
//               amount the first quote pays out. The loss is computed on the raw unit amounts of those
//               two quotes. It holds pool fees and price impact of both legs on the routes Jupiter
//               found at that moment, across every pool Jupiter can reach. It does not hold network
//               fees, priority fees or the bot's fee, and it is not a promise: a later trade can get
//               a different price. This is the headline number.
//
//   ESTIMATE    What CoinGecko's `reserve_in_usd` of the token's deepest pool implies (see
//               `reserveImpliedLossPct`). A paper figure shown beside the executable one, never
//               instead of it.
//
// The round trip is in USDC, so a size in dollars is an exact amount (1 USD = 1_000_000 units) and no
// price is needed to convert it. For a token whose pools are against SOL, Jupiter routes
// USDC -> SOL -> token; that extra hop is part of the quoted cost.
//
// Nothing here signs or sends a transaction, and nothing here is used by the bot's trading path.

import {
  CALCULATION_LABEL,
  DEFAULT_SIZE_MULTIPLIERS,
  DEFAULT_SLIPPAGE_BPS,
  DEFAULT_THRESHOLDS,
  JUPITER_BASE_URL,
  JUPITER_QUOTE_PATH,
  USDC_DECIMALS,
  USDC_MINT,
  type Clock,
  type ExitCostAtSize,
  type ExitCostDeps,
  type ExitCostRequest,
  type ExitCostResult,
  type ExitQuote,
  type FetchLike,
  type IsoTime,
  type Source,
  type Sourced,
} from './types.js';
import { otherSideOf } from './risk.js';

/** The endpoint text of a size no request was made for. It does not start with "/", so it is never cited as a source. */
export const NOT_QUOTED = '(not quoted)';

export const DEFAULT_QUOTE_TIMEOUT_MS = 10_000;
/** Wait before the one retry after a 429 that names no wait of its own, ms. */
export const RETRY_AFTER_429_MS = 1_500;
/** The longest wait a 429's Retry-After header is followed for, ms. */
export const MAX_RETRY_WAIT_MS = 5_000;
/** Printed with the exit cost on every sheet. */
export const EXIT_COST_CAVEAT =
  'Two executable Jupiter quotes taken at the same moment against the market as it stands: USDC to the token, and the tokens that buy pays out back to USDC. ' +
  'It is the cost of buying now and selling later with the pools back where they are; an immediate sell would recover part of your own price impact. ' +
  "Includes pool fees and price impact of both legs; excludes network fees, priority fees and the bot's fee. One sample: a later quote can differ.";

const SOLANA_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const UNITS_RE = /^[0-9]{1,40}$/;
const MAX_BODY_CHARS = 1_000_000;
/** Jupiter's error codes that mean "there is no route", as opposed to "the quote could not be had". */
const NO_ROUTE_CODES = new Set(['COULD_NOT_FIND_ANY_ROUTE', 'NO_ROUTES_FOUND', 'TOKEN_NOT_TRADABLE']);

// ---------------------------------------------------------------------------------------------
// The two formulas
// ---------------------------------------------------------------------------------------------

/**
 * RESERVE-IMPLIED ESTIMATE of the round-trip loss, percent.
 *
 *   Q = reserveUsd / 2        the quote side of the pool, in USD
 *   s = sizeUsd
 *   estimate = (1 - (Q / (Q + s))^2) * 100
 *
 * Where it comes from: in a constant-product pool (x * y = k) with Q dollars on the quote side, a
 * buy of s dollars receives the fraction Q / (Q + s) of the tokens the spot price would give. The
 * sell leg is priced the same way against the pool at rest, so the two legs multiply.
 *
 * Assumptions, all of which make it an estimate:
 *   - the pool is a two-sided constant-product pool holding half its value on each side
 *     (concentrated-liquidity and bonding-curve pools are not);
 *   - no fees at all (real pools charge each leg);
 *   - only this one pool is traded against;
 *   - the sell is priced against the pool at rest, not against the pool the buy just moved (selling
 *     straight back into the same fee-less pool would return exactly what was put in, which says
 *     nothing: in practice other traders move the pool between the legs).
 *
 * For a size that is small beside the pool it reads low, because it leaves out the fees. For a size
 * that is large beside the pool it can read high, because a real sell straight after the buy meets
 * the price the buy pushed up. It is shown for comparison and is never the number to trade on.
 */
export function reserveImpliedLossPct(reserveUsd: number, sizeUsd: number): number {
  if (!Number.isFinite(reserveUsd) || reserveUsd <= 0) throw new RangeError('reserveUsd must be a positive number');
  if (!Number.isFinite(sizeUsd) || sizeUsd <= 0) throw new RangeError('sizeUsd must be a positive number');
  const q = reserveUsd / 2;
  const kept = q / (q + sizeUsd);
  return (1 - kept * kept) * 100;
}

/**
 * EXECUTABLE round-trip loss, percent: (buyInAmount - sellOutAmount) / buyInAmount * 100.
 * Both amounts are in the smallest units of the same token (USDC here) as decimal strings, exactly
 * as Jupiter quoted them. The division is done on integers to eight decimal places of a percent, so
 * no precision is lost on large amounts. Negative when the round trip would return more than it cost.
 */
export function executableLossPct(buyInAmount: string, sellOutAmount: string): number {
  if (!UNITS_RE.test(buyInAmount) || !UNITS_RE.test(sellOutAmount)) throw new RangeError('amounts must be unsigned integer strings');
  const paid = BigInt(buyInAmount);
  const back = BigInt(sellOutAmount);
  if (paid <= 0n) throw new RangeError('buyInAmount must be positive');
  const SCALE = 10_000_000_000n; // percent with 8 decimals: 100 * 10^8
  return Number(((paid - back) * SCALE) / paid) / 1e8;
}

/** A USD size as USDC units: $200 is "200000000". Rounded to the nearest unit (a millionth of a dollar). */
export function usdToUsdcUnits(sizeUsd: number): string {
  if (!Number.isFinite(sizeUsd) || sizeUsd <= 0) throw new RangeError('sizeUsd must be a positive number');
  const units = Math.round(sizeUsd * 10 ** USDC_DECIMALS);
  if (units < 1 || !Number.isSafeInteger(units)) throw new RangeError('sizeUsd is out of range');
  return String(units);
}

/** USDC units as dollars: "197028294" is 197.028294. */
export function usdcUnitsToUsd(units: string): number {
  if (!UNITS_RE.test(units)) throw new RangeError('units must be an unsigned integer string');
  return Number(units) / 10 ** USDC_DECIMALS;
}

/**
 * The sizes a request quotes, USD, ascending and without repeats: the user's size and the others
 * (default: `DEFAULT_SIZE_MULTIPLIERS` times the user's size). Each is rounded to the cent.
 */
export function ladderSizes(sizeUsd: number, otherSizesUsd?: readonly number[]): number[] {
  if (!Number.isFinite(sizeUsd) || sizeUsd <= 0) throw new RangeError('sizeUsd must be a positive number');
  const cents = (n: number): number => Math.round(n * 100) / 100;
  const user = cents(sizeUsd);
  if (user <= 0) throw new RangeError('sizeUsd must be at least one cent');
  const others = (otherSizesUsd ?? DEFAULT_SIZE_MULTIPLIERS.map((m) => sizeUsd * m)).filter((n) => Number.isFinite(n) && n > 0).map(cents);
  return [...new Set([user, ...others.filter((n) => n > 0)])].sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------------------------
// One Jupiter quote
// ---------------------------------------------------------------------------------------------

type Json = Record<string, unknown>;

function obj(v: unknown): Json | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Json) : null;
}

/** Why a quote is missing. `no_route` is a finding about the token; `unavailable` is no data. */
export class JupiterQuoteError extends Error {
  readonly kind: 'no_route' | 'unavailable';
  readonly endpoint: string;
  readonly at: IsoTime;
  constructor(kind: 'no_route' | 'unavailable', reason: string, endpoint: string, at: IsoTime) {
    super(`Jupiter: ${reason}`);
    this.name = 'JupiterQuoteError';
    this.kind = kind;
    this.endpoint = endpoint;
    this.at = at;
  }
}

/**
 * Reads one answer of `GET /swap/v1/quote`. Returns null when it is not a quote for the request
 * (wrong mints, wrong input amount, an amount that is not an unsigned integer, or nothing paid out).
 */
export function parseJupiterQuote(body: unknown, leg: 'buy' | 'sell', want: { inputMint: string; outputMint: string; amount: string }, source: Source): ExitQuote | null {
  const b = obj(body);
  if (!b) return null;
  const inAmount = b['inAmount'];
  const outAmount = b['outAmount'];
  if (typeof inAmount !== 'string' || typeof outAmount !== 'string' || !UNITS_RE.test(inAmount) || !UNITS_RE.test(outAmount)) return null;
  if (b['inputMint'] !== want.inputMint || b['outputMint'] !== want.outputMint) return null;
  if (BigInt(inAmount) !== BigInt(want.amount) || BigInt(outAmount) <= 0n) return null;

  // Jupiter reports the impact as a fraction ("0.0118" is 1.18%).
  const rawImpact = b['priceImpactPct'];
  const impact = typeof rawImpact === 'string' && /^-?[0-9]+(\.[0-9]+)?$/.test(rawImpact) ? Number(rawImpact) : typeof rawImpact === 'number' ? rawImpact : Number.NaN;
  const route: string[] = [];
  if (Array.isArray(b['routePlan'])) {
    for (const step of b['routePlan']) {
      const label = obj(obj(step)?.['swapInfo'])?.['label'];
      if (typeof label === 'string' && label.length > 0) route.push(label.slice(0, 60));
    }
  }
  const slot = b['contextSlot'];
  return {
    leg,
    inputMint: want.inputMint,
    outputMint: want.outputMint,
    inAmount,
    outAmount,
    priceImpactPct: Number.isFinite(impact) ? impact * 100 : null,
    route,
    slot: typeof slot === 'number' && Number.isSafeInteger(slot) && slot > 0 ? slot : null,
    source,
  };
}

interface Ctx {
  fetchFn: FetchLike;
  now: Clock;
  timeoutMs: number;
  baseUrl: string;
  sleep: (ms: number) => Promise<void>;
}

const iso = (ms: number): IsoTime => new Date(ms).toISOString();

/** The request path of a quote, as it is printed in the Sources footer. */
export function quoteEndpoint(inputMint: string, outputMint: string, amount: string, slippageBps: number): string {
  return `${JUPITER_QUOTE_PATH}?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amount}&slippageBps=${slippageBps}&swapMode=ExactIn`;
}

async function fetchQuote(ctx: Ctx, leg: 'buy' | 'sell', inputMint: string, outputMint: string, amount: string, slippageBps: number): Promise<ExitQuote> {
  const endpoint = quoteEndpoint(inputMint, outputMint, amount, slippageBps);
  for (let attempt = 0; ; attempt++) {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, ctx.timeoutMs);
    let status: number;
    let retryAfter: string | null;
    let text: string;
    try {
      const res = await ctx.fetchFn(`${ctx.baseUrl}${endpoint}`, { method: 'GET', headers: { accept: 'application/json' }, signal: controller.signal });
      status = res.status;
      retryAfter = res.headers.get('retry-after');
      text = await res.text();
    } catch {
      throw new JupiterQuoteError('unavailable', timedOut ? 'no answer in time' : 'request failed', endpoint, iso(ctx.now()));
    } finally {
      clearTimeout(timer);
    }
    const at = iso(ctx.now());

    if (status === 429) {
      if (attempt === 0) {
        const sec = retryAfter !== null && /^[0-9]+(\.[0-9]+)?$/.test(retryAfter) ? Number(retryAfter) : null;
        await ctx.sleep(sec !== null ? Math.min(sec * 1000, MAX_RETRY_WAIT_MS) : RETRY_AFTER_429_MS);
        continue;
      }
      throw new JupiterQuoteError('unavailable', 'rate limit reached (429)', endpoint, at);
    }

    let body: unknown = null;
    if (text.length <= MAX_BODY_CHARS) {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    if (status !== 200) {
      // Only Jupiter's error code is passed on, never its free text.
      const rawCode = obj(body)?.['errorCode'];
      const code = typeof rawCode === 'string' && /^[A-Z0-9_]{1,60}$/.test(rawCode) ? rawCode : null;
      if (code !== null && NO_ROUTE_CODES.has(code)) {
        throw new JupiterQuoteError('no_route', `no route to ${leg} this token (${code})`, endpoint, at);
      }
      throw new JupiterQuoteError('unavailable', `unexpected status (${status}${code !== null ? `, ${code}` : ''})`, endpoint, at);
    }
    if (body === null) throw new JupiterQuoteError('unavailable', 'answer is not JSON', endpoint, at);
    const quote = parseJupiterQuote(body, leg, { inputMint, outputMint, amount }, { provider: 'jupiter', endpoint, fetchedAt: at });
    if (!quote) throw new JupiterQuoteError('unavailable', 'answer is not a quote for this request', endpoint, at);
    return quote;
  }
}

// ---------------------------------------------------------------------------------------------
// The round trip at each size
// ---------------------------------------------------------------------------------------------

/**
 * The largest quoted size whose executable loss is at most `limitPct`. Only sizes that were actually
 * quoted count: nothing is read between or beyond them. Null when no quoted size is within the limit.
 */
export function largestSizeUnderLimit(sizes: readonly ExitCostAtSize[], limitPct: number): number | null {
  let best: number | null = null;
  for (const s of sizes) {
    const loss = s.executableLossPct.value;
    if (loss !== null && loss <= limitPct && (best === null || s.sizeUsd > best)) best = s.sizeUsd;
  }
  return best;
}

/**
 * Quotes the round trip at the user's size and the other sizes, one size after another (buy, then
 * sell of exactly what the buy pays out). Never throws on a failed or missing quote: that size
 * carries `error` and null figures. Throws only on a size that is not a positive number.
 */
export async function quoteExitCost(req: ExitCostRequest, deps: ExitCostDeps = {}): Promise<ExitCostResult> {
  // Wrapped, not the bare global: Cloudflare Workers throw "Illegal invocation" when fetch is called as a
  // method of another object (ctx.fetchFn(...)); Node does not mind.
  const fetchFn: FetchLike | undefined =
    deps.fetch ?? (typeof globalThis.fetch === 'function' ? ((url, init) => globalThis.fetch(url, init as RequestInit) as unknown as ReturnType<FetchLike>) : undefined);
  if (!fetchFn) throw new Error('no fetch available');
  const ctx: Ctx = {
    fetchFn,
    now: deps.now ?? Date.now,
    timeoutMs: deps.timeoutMs ?? DEFAULT_QUOTE_TIMEOUT_MS,
    baseUrl: (deps.baseUrl ?? JUPITER_BASE_URL).replace(/\/+$/, ''),
    sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
  };
  const slippageBps = req.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 10_000) throw new RangeError('slippageBps must be an integer from 0 to 10000');
  const limitPct = req.limitPct ?? DEFAULT_THRESHOLDS.cautionExitLossPct;
  const userSize = Math.round(req.sizeUsd * 100) / 100;
  const ladder = ladderSizes(req.sizeUsd, req.otherSizesUsd);

  const pool = req.pool.value;
  const reserveUsd = pool !== null && pool.reserveUsd !== null && pool.reserveUsd > 0 ? pool.reserveUsd : null;
  const reserveNote = pool === null ? (req.pool.note ?? 'no pool listed') : 'the pool has no reserve figure';
  const reservePool: ExitCostResult['reservePool'] =
    pool !== null && reserveUsd !== null
      ? { value: { address: pool.address, reserveUsd, pair: pool.name !== '' ? pool.name : null, otherSide: otherSideOf(pool, req.mint) }, source: req.pool.source }
      : { value: null, source: req.pool.source, note: reserveNote };

  const validMint = SOLANA_ADDRESS_RE.test(req.mint) && req.mint !== USDC_MINT;
  const sizes: ExitCostAtSize[] = [];
  for (const sizeUsd of ladder) {
    const amount = usdToUsdcUnits(sizeUsd);
    const quoteSource = (at: IsoTime, endpoint: string): Source => ({ provider: 'jupiter', endpoint, fetchedAt: at });
    let buy: ExitQuote | null = null;
    let sell: ExitQuote | null = null;
    let error: string | null = null;
    let errorKind: ExitCostAtSize['errorKind'] = null;
    // Until a request is made there is no request to cite: this source is replaced by the failed one.
    let failedSource: Source = quoteSource(iso(ctx.now()), NOT_QUOTED);

    if (!validMint) {
      error = req.mint === USDC_MINT ? 'the token is USDC itself: there is no round trip to quote' : 'not a Solana address';
      errorKind = 'unavailable';
    } else {
      try {
        buy = await fetchQuote(ctx, 'buy', USDC_MINT, req.mint, amount, slippageBps);
        sell = await fetchQuote(ctx, 'sell', req.mint, USDC_MINT, buy.outAmount, slippageBps);
      } catch (err) {
        if (!(err instanceof JupiterQuoteError)) throw err;
        error = err.message;
        errorKind = err.kind;
        failedSource = quoteSource(err.at, err.endpoint);
      }
    }

    const executable: Sourced<number> =
      buy !== null && sell !== null
        ? { value: executableLossPct(buy.inAmount, sell.outAmount), source: sell.source }
        : { value: null, source: failedSource, note: error ?? 'no quote' };
    const estimate: Sourced<number> =
      reserveUsd !== null ? { value: reserveImpliedLossPct(reserveUsd, sizeUsd), source: req.pool.source } : { value: null, source: req.pool.source, note: reserveNote };

    sizes.push({
      sizeUsd,
      isUserSize: sizeUsd === userSize,
      buy,
      sell,
      usdBack: buy !== null && sell !== null ? usdcUnitsToUsd(sell.outAmount) : null,
      executableLossPct: executable,
      reserveImpliedLossPct: estimate,
      gapPct: executable.value !== null && estimate.value !== null ? executable.value - estimate.value : null,
      quotedAt: { buy: buy?.source.fetchedAt ?? null, sell: sell?.source.fetchedAt ?? null },
      error,
      errorKind,
    });
  }

  return {
    mint: req.mint,
    quoteMint: USDC_MINT,
    sizes,
    reservePool,
    largestSizeUnderLimit: { limitPct, sizeUsd: largestSizeUnderLimit(sizes, limitPct) },
    label: CALCULATION_LABEL,
    caveat: EXIT_COST_CAVEAT,
  };
}
