// The audit: wallet -> recent swaps -> market reference per minute (CoinGecko) -> slippage report.

import { parseSwap, toUnits, QUOTE_MINTS, STABLE_MINTS, WSOL_MINT, type ParsedSwap, type RpcTransaction } from "./parse";
import { measureFill, referenceAt, timeWindows, type Candle, type Reference } from "./price";
import { buildTips, type Tip } from "./tips";
import { AuditFailure, CoinGecko, RequestBudgetError, Solana, type Config, type Http, type PoolInfo, type Usage } from "./sources";

export interface AuditOptions {
  limit: number; // signatures to scan
  /**
   * Most CoinGecko requests this audit may plan (default: no cap). The Worker sets it so that one audit
   * stays inside the hosting plan's request limit; as a function it is asked once the Solana RPC phase is
   * over, so it can be what that phase left. Swaps that do not fit are reported as NOT_PRICED_BUDGET
   * (most-traded tokens and newest trades are served first); nothing is estimated in their place.
   */
  maxCoingeckoCalls?: number | (() => number);
  /** Called as the audit moves on, for a progress line on the page. */
  onProgress?: (p: Progress) => void;
}

export interface Progress {
  stage: "signatures" | "transactions" | "pools" | "candles" | "done";
  done: number;
  total: number;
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
  /** Short findings about where the cost came from (src/tips.ts). */
  tips: Tip[];
  usage: Usage;
  method: string[];
}

/** Why a swap has no price when the audit ran out of requests (not a statement about the market). */
export const NOT_PRICED_BUDGET = "not priced (request budget)";
/** Why a transaction was not read when the audit ran out of requests. */
export const NOT_READ_BUDGET = "not read (request budget)";

/** A fill this far from the market is more likely a pricing problem than real slippage. */
export const OUTLIER_BPS = 5000;
const LOW_LIQUIDITY_USD = 10_000;
const MEDIUM_LIQUIDITY_USD = 50_000;
const MAX_SIGNATURES = 50;
// The command line may scan up to 50; the Worker clamps to 25 (src/index.ts), which is what fits its request budget.
/** A pool the swap traded in is used as the reference only if CoinGecko shows at least this much liquidity. */
const TRADED_POOL_MIN_USD = 5_000;

export function isWallet(s: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
}

export async function runAudit(wallet: string, cfg: Config, http: Http, opts: AuditOptions): Promise<Report> {
  const usage: Usage = { rpcCalls: 0, coingeckoCalls: 0 };
  const sol = new Solana(http, cfg.rpcUrl, usage);
  const cg = new CoinGecko(http, cfg, usage);
  const limit = Math.max(1, Math.min(MAX_SIGNATURES, Math.floor(opts.limit)));
  const progress = opts.onProgress ?? (() => {});

  // 1. Recent signatures, successful only.
  progress({ stage: "signatures", done: 0, total: 1 });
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
  let got = 0;
  progress({ stage: "transactions", done: 0, total: ok.length });
  await Promise.all(
    Array.from({ length: Math.min(parallel, ok.length) }, async () => {
      while (next < ok.length) {
        const i = next++;
        try {
          fetched[i] = await sol.transaction(ok[i].signature);
          if (!fetched[i]) skipped.push({ signature: ok[i].signature, reason: "transaction not found by RPC" });
        } catch (e) {
          if (e instanceof AuditFailure) throw e;
          skipped.push({ signature: ok[i].signature, reason: e instanceof RequestBudgetError ? NOT_READ_BUDGET : (e as Error).message });
        }
        progress({ stage: "transactions", done: ++got, total: ok.length });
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

  const cap = typeof opts.maxCoingeckoCalls === "function" ? opts.maxCoingeckoCalls() : opts.maxCoingeckoCalls;
  const report = await priceSwaps(wallet, swaps, skipped, sigs.length, cg, cfg, usage, progress, cap);
  progress({ stage: "done", done: 1, total: 1 });
  return report;
}

type Window = [number, number];
type Series = {
  pool: PoolInfo | null;
  candles: Candle[];
  symbol: string;
  tradedHere: boolean;
  error?: string;
  /** Time windows whose candles were not fetched because the request budget was used up. */
  skipped?: Window[];
};

export async function priceSwaps(
  wallet: string,
  swaps: ParsedSwap[],
  skipped: Report["skipped"],
  scanned: number,
  cg: CoinGecko,
  cfg: Config,
  usage: Usage,
  progress: (p: Progress) => void = () => {},
  maxCoingeckoCalls = Infinity,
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

  // 3. Pick a pool per token and fetch minute candles per time window. CoinGecko calls run in parallel
  //    behind the shared rate gate:
  //    a. one /pools/multi lookup (per 30 pools) for every pool the swaps actually traded in;
  //    b. /tokens/{mint}/pools only for tokens whose traded pool is not listed there with enough liquidity;
  //    c. one /ohlcv/minute request per token and time window (a window covers up to ~1000 minutes of swaps),
  //       and the same per window for SOL/USD.
  const series = new Map<string, Series>();
  const mints = [...timesByMint.keys()];
  const windowsOf = new Map<string, Window[]>(mints.map((m) => [m, timeWindows(timesByMint.get(m)!)]));
  const windowAt = (mint: string, t: number): number => {
    const minute = Math.floor(t / 60) * 60;
    return windowsOf.get(mint)!.findIndex(([from, to]) => minute >= from && minute <= to);
  };
  const plannedCandles = mints.reduce((a, m) => a + windowsOf.get(m)!.length, 0);
  let calls = 0;
  let planned = plannedCandles;
  // Request budget: every planned CoinGecko request is reserved before it is made, in a fixed order (the
  // pool lookups, then tokens by number of swaps and each token's windows newest first), so the count never
  // passes the cap. A token window is reserved together with everything its swaps need to be priced (the
  // SOL/USD window of the same hours, the token's pool lookup, the other token of a token-to-token swap),
  // or not at all: no request is spent on a swap that would stay unpriced anyway.
  let budgetLeft = maxCoingeckoCalls;
  const reserve = (n: number): boolean => {
    if (n > budgetLeft) return false;
    budgetLeft -= n;
    return true;
  };
  const label = (mint: string) => (mint === WSOL_MINT ? "SOL" : short(mint));
  const overBudget = (mint: string, pool: PoolInfo | null, tradedHere: boolean): Series => ({
    pool,
    candles: [],
    symbol: label(mint),
    tradedHere,
    error: NOT_PRICED_BUDGET,
  });
  const tick = () => progress({ stage: "candles", done: calls, total: planned });

  /** Candles of `mint` for the windows in `wanted`; its other windows are recorded as left out by the budget. */
  const fetchCandles = async (mint: string, pool: PoolInfo, tradedHere: boolean, wanted: Set<number>): Promise<Series> => {
    let symbol = label(mint);
    const windows = windowsOf.get(mint)!;
    const results = await Promise.all(
      windows
        .filter((_, i) => wanted.has(i))
        .map(async ([from, to]) => {
          const want = (to - from) / 60 + 1 + 16;
          const r = await cg.minuteCandles(pool.address, mint, to + 60, Math.min(1000, want));
          calls++;
          tick();
          return r;
        }),
    );
    const candles: Candle[] = [];
    for (const r of results) {
      candles.push(...r.candles);
      if (r.baseMint === mint && r.baseSymbol) symbol = r.baseSymbol;
      else if (r.quoteMint === mint && r.quoteSymbol) symbol = r.quoteSymbol;
    }
    if (mint === WSOL_MINT) symbol = "SOL";
    return { pool, candles: dedupe(candles), symbol, tradedHere, skipped: windows.filter((_, i) => !wanted.has(i)) };
  };

  const settle = async (mint: string, work: () => Promise<Series>) => {
    try {
      series.set(mint, await work());
    } catch (e) {
      if (e instanceof AuditFailure) throw e;
      const prev = series.get(mint);
      series.set(mint, {
        pool: prev?.pool ?? null,
        candles: [],
        symbol: label(mint),
        tradedHere: prev?.tradedHere ?? false,
        error: e instanceof RequestBudgetError ? NOT_PRICED_BUDGET : (e as Error).message,
      });
    }
  };

  // Most-traded tokens first: if the budget runs out, the tokens left unpriced are the ones with the fewest swaps.
  const swapCount = (m: string) => timesByMint.get(m)!.length;
  const tokenMints = mints.filter((m) => m !== WSOL_MINT).sort((a, b) => swapCount(b) - swapCount(a));
  const tradedPools = [...new Set(tokenMints.flatMap((m) => [...(candidatesByMint.get(m) ?? [])]))];
  const chunks: string[][] = [];
  for (let i = 0; i < tradedPools.length; i += 30) chunks.push(tradedPools.slice(i, i + 30));
  planned += chunks.length;
  progress({ stage: "pools", done: 0, total: planned });

  const solPool: PoolInfo = { address: cfg.solUsdPool, name: "SOL / USDC", dex: "", reserveUsd: 0, baseMint: WSOL_MINT, quoteMint: "" };
  const hasSol = timesByMint.has(WSOL_MINT);
  const allOf = (mint: string) => new Set(windowsOf.get(mint)!.map((_, i) => i));
  // When even the worst case fits (every token needing its own pool lookup), everything will be reserved
  // below, so the SOL/USD candles can start now, next to the pool lookup, instead of after it.
  const fitsAll = chunks.length + plannedCandles + tokenMints.length <= maxCoingeckoCalls;
  let solWork: Promise<void> | null = hasSol && fitsAll ? settle(WSOL_MINT, () => fetchCandles(WSOL_MINT, solPool, false, allOf(WSOL_MINT))) : null;
  const chunkReserved = chunks.map(() => reserve(1));

  const tokenWork = (async () => {
    // a. The traded pools, in one request per 30. A failure here only means falling back to b.
    const listed: PoolInfo[] = [];
    await Promise.all(
      chunks.map(async (c, i) => {
        try {
          if (chunkReserved[i]) listed.push(...(await cg.poolsMulti(c)));
        } catch (e) {
          if (e instanceof AuditFailure) throw e;
          /* fall back to /tokens/{mint}/pools */
        }
        calls++;
        tick();
      }),
    );

    // The plan, made in one go before any further request, so tokens are served strictly in the order above.
    const picks = new Map(tokenMints.map((m) => [m, choosePool(listed, m, candidatesByMint.get(m) ?? new Set<string>())]));
    const needsLookup = (mint: string) => {
      const pick = picks.get(mint);
      return pick != null && !(pick.pool && pick.tradedHere && pick.pool.reserveUsd >= TRADED_POOL_MIN_USD);
    };
    const reserved = new Map<string, Set<number>>(mints.map((m) => [m, new Set<number>()]));
    const lookups = new Set<string>();
    for (const mint of tokenMints) {
      const windows = windowsOf.get(mint)!;
      for (let w = windows.length - 1; w >= 0; w--) {
        if (reserved.get(mint)!.has(w)) continue;
        // This window, plus the window of every other priced leg of the swaps in it.
        const need = new Map<string, [string, number]>([[`${mint}|${w}`, [mint, w]]]);
        for (const s of swaps) {
          if ((s.gave.mint !== mint && s.got.mint !== mint) || windowAt(mint, s.blockTime) !== w) continue;
          for (const leg of [s.gave, s.got]) {
            if (leg.mint === mint || STABLE_MINTS.has(leg.mint)) continue;
            const lw = windowAt(leg.mint, s.blockTime);
            need.set(`${leg.mint}|${lw}`, [leg.mint, lw]);
          }
        }
        const fresh = [...need.values()].filter(([m, i]) => !reserved.get(m)!.has(i));
        const freshLookups = new Set(fresh.map(([m]) => m).filter((m) => needsLookup(m) && !lookups.has(m)));
        if (!reserve(fresh.length + freshLookups.size)) continue;
        for (const [m, i] of fresh) reserved.get(m)!.add(i);
        for (const m of freshLookups) lookups.add(m);
      }
    }
    planned = chunks.length + lookups.size + [...reserved.values()].reduce((a, set) => a + set.size, 0);
    tick();

    if (hasSol && !solWork) {
      const wanted = reserved.get(WSOL_MINT)!;
      solWork = settle(WSOL_MINT, async () => (wanted.size ? fetchCandles(WSOL_MINT, solPool, false, wanted) : overBudget(WSOL_MINT, solPool, false)));
    }
    await Promise.all([
      solWork,
      ...tokenMints.map((mint) =>
        settle(mint, async () => {
          const candidates = candidatesByMint.get(mint) ?? new Set<string>();
          let pick = picks.get(mint)!;
          const lookup = needsLookup(mint);
          const wanted = reserved.get(mint)!;
          if (wanted.size === 0) return overBudget(mint, lookup ? null : pick.pool, lookup ? false : pick.tradedHere);
          if (lookup) {
            // b. Not found (or too thin): the token's top pools, as before.
            const pools = await cg.tokenPools(mint);
            calls++;
            tick();
            pick = choosePool(pools, mint, candidates);
          }
          if (!pick.pool) {
            return { pool: null, candles: [], symbol: short(mint), tradedHere: pick.tradedHere, error: "CoinGecko lists no pool for this token" };
          }
          series.set(mint, { pool: pick.pool, candles: [], symbol: short(mint), tradedHere: pick.tradedHere });
          return fetchCandles(mint, pick.pool, pick.tradedHere, wanted);
        }),
      ),
    ]);
  })();

  // A failure of the whole audit can come from either side: wait for both before it is passed on.
  const [solDone, tokensDone] = await Promise.allSettled([solWork ?? Promise.resolve(), tokenWork]);
  if (tokensDone.status === "rejected") throw tokensDone.reason;
  if (solDone.status === "rejected") throw solDone.reason;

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

function refFor(mint: string, t: number, series: Map<string, Series>) {
  if (STABLE_MINTS.has(mint)) {
    return { ref: { price: 1, basis: "prev-close" as const, ageSec: 0, candleTime: t, band: null }, reason: undefined };
  }
  const s = series.get(mint);
  if (!s) return { ref: null, reason: "no price series" };
  if (s.error) return { ref: null, reason: s.error };
  const minute = Math.floor(t / 60) * 60;
  if (s.skipped?.some(([from, to]) => minute >= from && minute <= to)) return { ref: null, reason: NOT_PRICED_BUDGET };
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
  if (traded[0] && traded[0].reserveUsd >= TRADED_POOL_MIN_USD) return { pool: traded[0], tradedHere: true };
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

  const report: Report = {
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
    tips: [],
    usage,
    method: [
      "Fill = what the wallet gave and got, from pre/post balances of the wallet and its token accounts. Network fee and token-account rent are excluded; DEX, protocol, bot and tip fees paid inside the swap are included (they are part of the price you got).",
      "Market = close of the last 1-minute CoinGecko onchain candle before the swap's minute (arrival price), in USD. The swap's own minute is not used, since it can contain the swap itself.",
      "Split (single-pool SOL swaps only): SOL that reached or left the pool's vault is compared with the wallet's SOL leg; the gap was paid outside the pool (protocol, creator, bot fees, tips). The rest is price impact and LP fee inside the pool.",
      "SOL legs are converted at the same kind of reference from the SOL/USDC pool; USDC and USDT are taken at $1.",
      "Slippage is signed (shown in %; the API field bps is in basis points, 1 bps = 0.01%): positive = worse than market (a cost), negative = better than market.",
      "Not priced: no candle in the 15 minutes before the swap, or CoinGecko lists no pool, or the audit's request budget was used up (the row says which). One request covers one token for about 16 hours of trading, so trades spread over many days need more requests. Nothing is estimated in their place.",
      `Fills more than ${OUTLIER_BPS / 100}% from market are shown but left out of totals as likely pricing gaps.`,
    ],
  };
  report.tips = buildTips(report);
  return report;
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
