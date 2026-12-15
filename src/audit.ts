// The audit: wallet -> recent swaps -> market reference per minute (CoinGecko) -> slippage report.

import { parseSwap, toUnits, QUOTE_MINTS, STABLE_MINTS, WSOL_MINT, type ParsedSwap, type RpcTransaction } from "./parse";
import { measureFill, referenceAt, timeWindows, type Candle, type Reference } from "./price";
import { CoinGecko, Solana, type Config, type Http, type PoolInfo, type Usage } from "./sources";

export interface AuditOptions {
  limit: number; // signatures to scan
}

export type Confidence = "high" | "medium" | "low";

export interface SwapRow {
  signature: string;
  time: number;
  side: "buy" | "sell" | "swap";
  token: { mint: string; symbol: string };
  gave: { mint: string; symbol: string; amount: number };
  got: { mint: string; symbol: string; amount: number };
  venue: string;
  pool: { address: string; name: string; dex: string; reserveUsd: number; tradedHere: boolean } | null;
  priced: boolean;
  reason?: string; // why not priced
  fillPrice?: number | null;
  marketPrice?: number | null;
  band?: { low: number; high: number } | null;
  /** Where the fill sits against the trade minute's low/high: inside, or worse/better than every trade that minute. */
  vsBand?: "inside" | "worse-than-range" | "better-than-range" | "no-candle";
  reference?: { basis: Reference["basis"]; ageSec: number; candleTime: number };
  solUsd?: number | null;
  notionalUsd?: number;
  bps?: number;
  costUsd?: number;
  /** Single-hop SOL swaps: part of costUsd paid outside the pool (protocol / creator / bot fees, tips). */
  outsidePoolUsd?: number | null;
  /** Price the pool itself gave (SOL that reached / left the pool vault), USD per token. */
  poolFillPrice?: number | null;
  confidence?: Confidence;
  notes: string[];
  outlier?: boolean;
}

export interface Report {
  wallet: string;
  generatedAt: string;
  source: string;
  scanned: number;
  swaps: SwapRow[];
  skipped: Array<{ signature: string; reason: string }>;
  totals: {
    swaps: number;
    priced: number;
    notPriced: number;
    outliers: number;
    notionalUsd: number;
    costUsd: number; // priced, excluding outliers
    /** Over swaps where it could be split: paid outside the pool vs. lost in the pool (impact + LP fee). */
    split: { swaps: number; costUsd: number; outsidePoolUsd: number; inPoolUsd: number };
    avgBps: number; // notional-weighted
    costUsdHighMedium: number;
    networkFeesSol: number;
  };
  byToken: Array<{ mint: string; symbol: string; swaps: number; notionalUsd: number; costUsd: number; avgBps: number }>;
  byVenue: Array<{ venue: string; swaps: number; notionalUsd: number; costUsd: number; avgBps: number }>;
  worst: string[]; // signatures, worst cost first
  usage: Usage;
  method: string[];
}

/** A fill this far from the market is more likely a pricing problem than real slippage. */
export const OUTLIER_BPS = 5000;
const LOW_LIQUIDITY_USD = 10_000;
const MEDIUM_LIQUIDITY_USD = 50_000;
const MAX_SIGNATURES = 50;

export function isWallet(s: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
}

export async function runAudit(wallet: string, cfg: Config, http: Http, opts: AuditOptions): Promise<Report> {
  const usage: Usage = { rpcCalls: 0, coingeckoCalls: 0 };
  const sol = new Solana(http, cfg.rpcUrl, usage);
  const cg = new CoinGecko(http, cfg, usage);
  const limit = Math.max(1, Math.min(MAX_SIGNATURES, Math.floor(opts.limit)));

  // 1. Recent signatures, successful only.
  const sigs = await sol.signatures(wallet, limit);
  const skipped: Report["skipped"] = [];
  const ok = sigs.filter((s) => {
    if (s.err) skipped.push({ signature: s.signature, reason: "transaction failed onchain" });
    return !s.err;
  });
  // The public RPC throttles getTransaction hard: one at a time there, a few in parallel on a private RPC.
  const parallel = cfg.rpcUrl.includes("api.mainnet-beta.solana.com") ? 1 : 5;
  const fetched: Array<RpcTransaction | null> = new Array(ok.length).fill(null);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(parallel, ok.length) }, async () => {
      while (next < ok.length) {
        const i = next++;
        try {
          fetched[i] = await sol.transaction(ok[i].signature);
          if (!fetched[i]) skipped.push({ signature: ok[i].signature, reason: "transaction not found by RPC" });
        } catch (e) {
          skipped.push({ signature: ok[i].signature, reason: (e as Error).message });
        }
      }
    }),
  );
  const txs = fetched.filter((t): t is RpcTransaction => t != null);

  // 2. Parse swaps.
  const swaps: ParsedSwap[] = [];
  for (const tx of txs) {
    const r = parseSwap(tx, wallet);
    if (r.ok) swaps.push(r.swap);
    else skipped.push({ signature: r.signature, reason: r.reason });
  }

  return priceSwaps(wallet, swaps, skipped, sigs.length, cg, cfg, usage);
}

export async function priceSwaps(
  wallet: string,
  swaps: ParsedSwap[],
  skipped: Report["skipped"],
  scanned: number,
  cg: CoinGecko,
  cfg: Config,
  usage: Usage,
): Promise<Report> {
  // Mints that need a market price (stables are taken at $1, SOL comes from the SOL/USD pool).
  const timesByMint = new Map<string, number[]>();
  const candidatesByMint = new Map<string, Set<string>>();
  for (const s of swaps) {
    for (const leg of [s.gave, s.got]) {
      if (STABLE_MINTS.has(leg.mint)) continue;
      if (!timesByMint.has(leg.mint)) timesByMint.set(leg.mint, []);
      timesByMint.get(leg.mint)!.push(s.blockTime);
    }
    const token = s.side === "sell" ? s.gave.mint : s.got.mint;
    if (!candidatesByMint.has(token)) candidatesByMint.set(token, new Set());
    for (const p of s.poolCandidates) candidatesByMint.get(token)!.add(p);
  }

  // 3. Pick a pool per token (CoinGecko /tokens/{mint}/pools) and fetch minute candles per time window.
  const series = new Map<string, { pool: PoolInfo | null; candles: Candle[]; symbol: string; tradedHere: boolean; error?: string }>();
  for (const [mint, times] of timesByMint) {
    let pool: PoolInfo | null = null;
    let tradedHere = false;
    let symbol = mint === WSOL_MINT ? "SOL" : short(mint);
    try {
      if (mint === WSOL_MINT) {
        pool = { address: cfg.solUsdPool, name: "SOL / USDC", dex: "", reserveUsd: 0, baseMint: WSOL_MINT, quoteMint: "" };
      } else {
        const pools = await cg.tokenPools(mint);
        const pick = choosePool(pools, mint, candidatesByMint.get(mint) ?? new Set());
        pool = pick.pool;
        tradedHere = pick.tradedHere;
      }
      if (!pool) {
        series.set(mint, { pool: null, candles: [], symbol, tradedHere, error: "CoinGecko lists no pool for this token" });
        continue;
      }
      const candles: Candle[] = [];
      for (const [from, to] of timeWindows(times)) {
        const want = (to - from) / 60 + 1 + 16;
        const r = await cg.minuteCandles(pool.address, mint, to + 60, Math.min(1000, want));
        candles.push(...r.candles);
        if (r.baseMint === mint && r.baseSymbol) symbol = r.baseSymbol;
        else if (r.quoteMint === mint && r.quoteSymbol) symbol = r.quoteSymbol;
      }
      if (mint === WSOL_MINT) symbol = "SOL";
      series.set(mint, { pool, candles: dedupe(candles), symbol, tradedHere });
    } catch (e) {
      series.set(mint, { pool, candles: [], symbol, tradedHere, error: (e as Error).message });
    }
  }

  const symbolOf = (mint: string) =>
    mint === WSOL_MINT ? "SOL" : STABLE_MINTS.has(mint) ? (mint.startsWith("EPj") ? "USDC" : "USDT") : series.get(mint)?.symbol ?? short(mint);

  // 4. Measure each swap.
  const rows: SwapRow[] = [];
  for (const s of swaps) {
    const token = s.side === "sell" ? s.gave.mint : s.got.mint;
    const ser = series.get(token);
    const row: SwapRow = {
      signature: s.signature,
      time: s.blockTime,
      side: s.side,
      token: { mint: token, symbol: symbolOf(token) },
      gave: { mint: s.gave.mint, symbol: symbolOf(s.gave.mint), amount: toUnits(s.gave) },
      got: { mint: s.got.mint, symbol: symbolOf(s.got.mint), amount: toUnits(s.got) },
      venue: venueLabel(s.venues),
      pool: ser?.pool && token !== WSOL_MINT
        ? { address: ser.pool.address, name: ser.pool.name, dex: ser.pool.dex, reserveUsd: ser.pool.reserveUsd, tradedHere: ser.tradedHere }
        : null,
      priced: false,
      notes: [],
    };
    rows.push(row);

    const gaveRef = refFor(s.gave.mint, s.blockTime, series);
    const gotRef = refFor(s.got.mint, s.blockTime, series);
    if (!gaveRef.ref || !gotRef.ref) {
      row.reason = gaveRef.reason ?? gotRef.reason ?? "no market price";
      continue;
    }
    const m = measureFill(s.side, row.gave.amount, gaveRef.ref.price, row.got.amount, gotRef.ref.price);
    const tokenRef = token === s.gave.mint ? gaveRef.ref : gotRef.ref;
    row.priced = true;
    row.fillPrice = m.fillPrice;
    row.marketPrice = m.marketPrice;
    row.band = tokenRef.band;
    row.reference = { basis: tokenRef.basis, ageSec: tokenRef.ageSec, candleTime: tokenRef.candleTime };
    row.solUsd = s.gave.mint === WSOL_MINT ? gaveRef.ref.price : s.got.mint === WSOL_MINT ? gotRef.ref.price : null;
    row.notionalUsd = m.gaveUsd;
    row.bps = m.bps;
    row.costUsd = m.costUsd;
    if (s.poolSolRaw != null && row.solUsd != null) {
      const poolSol = Number(s.poolSolRaw) / 1e9;
      const tokens = s.side === "buy" ? row.got.amount : row.gave.amount;
      const walletSol = s.side === "buy" ? row.gave.amount : row.got.amount;
      row.poolFillPrice = (poolSol * row.solUsd) / tokens;
      row.outsidePoolUsd = (s.side === "buy" ? walletSol - poolSol : poolSol - walletSol) * row.solUsd;
    } else row.outsidePoolUsd = null;
    if (m.fillPrice != null && tokenRef.band) {
      const { low, high } = tokenRef.band;
      const worse = s.side === "buy" ? m.fillPrice > high : m.fillPrice < low;
      const better = s.side === "buy" ? m.fillPrice < low : m.fillPrice > high;
      row.vsBand = worse ? "worse-than-range" : better ? "better-than-range" : "inside";
    } else if (m.fillPrice != null) row.vsBand = "no-candle";

    // Confidence: how much to trust the reference.
    let conf: Confidence = "high";
    // SOL/USDC/USDT legs are priced on a deep SOL/USDC pool (or at $1): no liquidity penalty.
    const liq = QUOTE_MINTS.has(token) ? Infinity : ser?.pool?.reserveUsd ?? 0;
    if (tokenRef.basis === "same-minute-open") {
      conf = "low";
      row.notes.push("pool had no trade in the 15 min before; used the open of the trade's own minute, which may include this trade");
    } else if (tokenRef.ageSec > 300) {
      conf = "medium";
      row.notes.push(`last pool trade before this swap was ${Math.round(tokenRef.ageSec / 60)} min earlier`);
    }
    if (liq < LOW_LIQUIDITY_USD) {
      conf = "low";
      row.notes.push(`pool liquidity under $${LOW_LIQUIDITY_USD.toLocaleString("en-US")}`);
    } else if (liq < MEDIUM_LIQUIDITY_USD && conf === "high") conf = "medium";
    if (ser && !ser.tradedHere) row.notes.push("priced on the token's top CoinGecko pool, not the pool this swap used");
    if (Math.abs(m.bps) > OUTLIER_BPS) {
      row.outlier = true;
      conf = "low";
      row.notes.push("more than 50% from market: likely a pricing gap, left out of totals");
    }
    row.confidence = conf;
  }

  return summarize(wallet, scanned, rows, skipped, swaps, cfg, usage);
}

function refFor(mint: string, t: number, series: Map<string, { candles: Candle[]; error?: string; pool: PoolInfo | null }>) {
  if (STABLE_MINTS.has(mint)) {
    return { ref: { price: 1, basis: "prev-close" as const, ageSec: 0, candleTime: t, band: null }, reason: undefined };
  }
  const s = series.get(mint);
  if (!s) return { ref: null, reason: "no price series" };
  if (s.error) return { ref: null, reason: s.error };
  const ref = referenceAt(s.candles, t);
  if (!ref) {
    const what = mint === WSOL_MINT ? "SOL/USD pool" : "pool";
    return { ref: null, reason: `no ${what} candle within 15 min before the swap` };
  }
  return { ref, reason: undefined };
}

/**
 * Prefer the pool the swap actually traded in (if CoinGecko lists it and it is not tiny),
 * else the deepest pool against SOL/USDC/USDT, else the first one listed.
 */
export function choosePool(pools: PoolInfo[], mint: string, candidates: Set<string>): { pool: PoolInfo | null; tradedHere: boolean } {
  const withMint = pools.filter((p) => p.baseMint === mint || p.quoteMint === mint);
  const traded = withMint.filter((p) => candidates.has(p.address)).sort((a, b) => b.reserveUsd - a.reserveUsd);
  if (traded[0] && traded[0].reserveUsd >= 5_000) return { pool: traded[0], tradedHere: true };
  const quoted = withMint
    .filter((p) => QUOTE_MINTS.has(p.baseMint === mint ? p.quoteMint : p.baseMint))
    .sort((a, b) => b.reserveUsd - a.reserveUsd);
  if (quoted[0]) return { pool: quoted[0], tradedHere: candidates.has(quoted[0].address) };
  if (traded[0]) return { pool: traded[0], tradedHere: true };
  return { pool: withMint[0] ?? null, tradedHere: false };
}

function summarize(
  wallet: string,
  scanned: number,
  rows: SwapRow[],
  skipped: Report["skipped"],
  swaps: ParsedSwap[],
  cfg: Config,
  usage: Usage,
): Report {
  const counted = rows.filter((r) => r.priced && !r.outlier);
  const sum = (xs: SwapRow[], f: (r: SwapRow) => number) => xs.reduce((a, r) => a + f(r), 0);
  const notional = sum(counted, (r) => r.notionalUsd!);
  const cost = sum(counted, (r) => r.costUsd!);

  const group = (key: (r: SwapRow) => string) => {
    const m = new Map<string, SwapRow[]>();
    for (const r of counted) {
      const k = key(r);
      if (!m.has(k)) m.set(k, []);
      m.get(k)!.push(r);
    }
    return [...m.entries()].map(([k, xs]) => {
      const n = sum(xs, (r) => r.notionalUsd!);
      const c = sum(xs, (r) => r.costUsd!);
      return { k, xs, swaps: xs.length, notionalUsd: n, costUsd: c, avgBps: n > 0 ? (c / n) * 1e4 : 0 };
    });
  };

  return {
    wallet,
    generatedAt: new Date().toISOString(),
    source: cfg.sourceLabel,
    scanned,
    swaps: rows.sort((a, b) => b.time - a.time),
    skipped,
    totals: {
      swaps: rows.length,
      priced: rows.filter((r) => r.priced).length,
      notPriced: rows.filter((r) => !r.priced).length,
      outliers: rows.filter((r) => r.outlier).length,
      notionalUsd: notional,
      costUsd: cost,
      avgBps: notional > 0 ? (cost / notional) * 1e4 : 0,
      split: (() => {
        const xs = counted.filter((r) => r.outsidePoolUsd != null);
        const c = sum(xs, (r) => r.costUsd!);
        const o = sum(xs, (r) => r.outsidePoolUsd!);
        return { swaps: xs.length, costUsd: c, outsidePoolUsd: o, inPoolUsd: c - o };
      })(),
      costUsdHighMedium: sum(counted.filter((r) => r.confidence !== "low"), (r) => r.costUsd!),
      networkFeesSol: swaps.reduce((a, s) => a + s.feeLamports, 0) / 1e9,
    },
    byToken: group((r) => r.token.mint)
      .map(({ k, xs, ...g }) => ({ mint: k, symbol: xs[0].token.symbol, ...g }))
      .sort((a, b) => b.costUsd - a.costUsd),
    byVenue: group((r) => r.venue)
      .map(({ k, xs: _xs, ...g }) => ({ venue: k, ...g }))
      .sort((a, b) => b.costUsd - a.costUsd),
    worst: [...counted].sort((a, b) => b.costUsd! - a.costUsd!).slice(0, 5).map((r) => r.signature),
    usage,
    method: [
      "Fill = what the wallet gave and got, from pre/post balances of the wallet and its token accounts. Network fee and token-account rent are excluded; DEX, protocol, bot and tip fees paid inside the swap are included (they are part of the price you got).",
      "Market = close of the last 1-minute CoinGecko onchain candle before the swap's minute (arrival price), in USD. The swap's own minute is not used, since it can contain the swap itself.",
      "Split (single-pool SOL swaps only): SOL that reached or left the pool's vault is compared with the wallet's SOL leg; the gap was paid outside the pool (protocol, creator, bot fees, tips). The rest is price impact and LP fee inside the pool.",
      "SOL legs are converted at the same kind of reference from the SOL/USDC pool; USDC and USDT are taken at $1.",
      "Slippage (bps) is signed: positive = worse than market (a cost), negative = better than market.",
      "Not priced: no candle in the 15 minutes before the swap, or CoinGecko lists no pool. Nothing is estimated in their place.",
      `Fills more than ${OUTLIER_BPS / 100}% from market are shown but left out of totals as likely pricing gaps.`,
    ],
  };
}

function venueLabel(venues: string[]): string {
  if (venues.length === 0) return "Other";
  if (venues[0] === "Jupiter" || venues[0] === "OKX DEX") {
    const rest = venues.slice(1);
    return rest.length ? `${venues[0]} → ${rest.join(" + ")}` : venues[0];
  }
  return venues.join(" + ");
}

function dedupe(c: Candle[]): Candle[] {
  const m = new Map<number, Candle>();
  for (const x of c) m.set(x[0], x);
  return [...m.values()].sort((a, b) => a[0] - b[0]);
}

function short(mint: string) {
  return mint.slice(0, 4) + "…" + mint.slice(-4);
}
