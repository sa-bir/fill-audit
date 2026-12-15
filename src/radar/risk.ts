// Risk engine of the Exit Radar: pure functions over data that was already fetched. No I/O and no
// clock: the moment the sheet is computed for comes in as `RiskInput.nowMs`.
//
// Everything this file produces (gates, levels, the verdict, the sentence) is Akratos's own
// calculation from CoinGecko's figures and Jupiter's quotes; none of it is a CoinGecko field. The
// limits it judges by are `RiskThresholds` (defaults in types.ts), passed in with the input.
//
// A figure that is missing is reported as "no data". It never passes a gate and never counts as a
// good reading: any "no data" on a gate, on the exit cost or on a judged metric keeps the verdict
// at Caution or worse.

import {
  BASE_ASSETS,
  CALCULATION_LABEL,
  DEEP_LINK_PREFIX,
  type Candle,
  type ExitCostAtSize,
  type ExitCostResult,
  type GateResult,
  type MetricId,
  type MetricUnit,
  type PoolSummary,
  type RiskInput,
  type RiskMetric,
  type RiskSheet,
  type RiskThresholds,
  type Source,
  type Sourced,
  type Trade,
  type TradeSide,
  type Verdict,
} from './types.js';

const HOUR_MS = 3_600_000;
const DAY_SEC = 86_400;

/** Metrics the verdict does not judge: they are shown for context only. */
export const UNJUDGED_METRICS: ReadonlySet<MetricId> = new Set<MetricId>(['holder_count', 'liquidity_concentration', 'range_24h', 'volume_24h']);

// ---------------------------------------------------------------------------------------------
// Number formatting for the sentences (render.ts formats the table itself)
// ---------------------------------------------------------------------------------------------

/** "$200", "$198.82", "$0.50", "$6,457": cents under $1,000 unless it is a whole number. */
export function fmtUsd(n: number): string {
  const digits = Math.abs(n) < 1000 && !Number.isInteger(n) ? 2 : 0;
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

/** "1.49%", "81.39%". */
export function fmtPct(n: number): string {
  return `${n.toFixed(2)}%`;
}

/** "30 min" under an hour (whole minutes, rounded down), "16.7 h" under two days, then "6 d". */
export function fmtAge(hours: number): string {
  if (hours >= 0 && hours < 1) return `${Math.floor(hours * 60)} min`;
  return hours < 48 ? `${hours.toFixed(1)} h` : `${Math.floor(hours / 24)} d`;
}

// ---------------------------------------------------------------------------------------------
// Readers
// ---------------------------------------------------------------------------------------------

/** True when the pool shows any trade or any volume in the last 24 hours. */
export function tradedLast24h(pool: PoolSummary): boolean {
  const { buys, sells } = pool.tx.h24;
  return (buys ?? 0) + (sells ?? 0) > 0 || (pool.volumeUsd.h24 ?? 0) > 0;
}

/**
 * The reference pool of a token ("deepest pool" on the sheet): the largest `reserveUsd` among the
 * pools given, which are the pools CoinGecko lists for the token (its top pools, at most 3, not
 * every pool). CoinGecko's order is not by reserve, so the first listed pool is not it.
 *
 * A reserve figure alone is not trusted: a pool nobody trades can report any reserve. So the pools
 * are taken in this order of preference, and the largest reserve wins within the first group that
 * is not empty:
 *   1. the token is the pool's base token and the pool traded in the last 24 hours
 *   2. the pool traded in the last 24 hours (the token is its quote token)
 *   3. the token is the pool's base token
 *   4. any pool
 * Without `mint` the base-token preference is skipped. When no pool of the chosen group has a
 * reserve figure its first listed pool is returned (its reserve then reads "no data"); null when
 * there is no pool at all.
 */
export function deepestPool(pools: PoolSummary[], mint?: string): PoolSummary | null {
  const isBase = (p: PoolSummary): boolean => mint === undefined || p.baseMint === mint;
  const groups: PoolSummary[][] = [pools.filter((p) => isBase(p) && tradedLast24h(p)), pools.filter(tradedLast24h), pools.filter(isBase), pools];
  const group = groups.find((g) => g.length > 0) ?? [];
  let best: PoolSummary | null = null;
  for (const p of group) {
    if (p.reserveUsd === null) continue;
    if (best === null || p.reserveUsd > (best.reserveUsd ?? 0)) best = p;
  }
  return best ?? group[0] ?? null;
}

/**
 * What stands on the other side of the token in a pool: the symbol of a base asset ("SOL", "USDC",
 * "USDT"), "other" for any other token, null when the pool's tokens are not known.
 */
export function otherSideOf(pool: PoolSummary, mint: string): string | null {
  const other = pool.baseMint === mint ? pool.quoteMint : pool.quoteMint === mint ? pool.baseMint : null;
  return other === null ? null : (BASE_ASSETS[other] ?? 'other');
}

/**
 * The side of a trade seen from `mint`: a sell pays the token in (`fromMint`), a buy pays it out
 * (`toMint`). CoinGecko's own `kind` is from the side of the pool's base token, so it is used only
 * when the trade names no tokens and `mintIsBase` says the token is that base token. Null when the
 * side cannot be told.
 */
export function tradeSideFor(trade: Trade, mint: string, mintIsBase: boolean): TradeSide | null {
  if (trade.fromMint !== null && trade.toMint !== null) {
    if (trade.fromMint === mint && trade.toMint !== mint) return 'sell';
    if (trade.toMint === mint && trade.fromMint !== mint) return 'buy';
    return null;
  }
  return mintIsBase ? trade.side : null;
}

/** Age of a pool in hours at `nowMs`; null when it has no creation time. */
export function poolAgeHours(pool: PoolSummary, nowMs: number): number | null {
  if (pool.createdAt === null) return null;
  const created = Date.parse(pool.createdAt);
  return Number.isFinite(created) ? (nowMs - created) / HOUR_MS : null;
}

/** The candles that started within 24 hours before `nowMs`. */
export function candlesLast24h(candles: Candle[], nowMs: number): Candle[] {
  const from = nowMs / 1000 - DAY_SEC;
  return candles.filter((c) => c.time >= from && c.time * 1000 <= nowMs);
}

/** (max high - last close) / max high * 100 over the candles given, oldest first; null when there are none. */
export function drawdownPct(candles: Candle[]): number | null {
  const last = candles[candles.length - 1];
  if (!last) return null;
  const high = Math.max(...candles.map((c) => c.high));
  return Math.max(0, ((high - last.close) / high) * 100);
}

/** (max high - min low) / min low * 100 over the candles given; null when there are none. */
export function rangePct(candles: Candle[]): number | null {
  if (candles.length === 0) return null;
  const high = Math.max(...candles.map((c) => c.high));
  const low = Math.min(...candles.map((c) => c.low));
  return ((high - low) / low) * 100;
}

export interface TradeBalance {
  /** Trades that have a side and a volume. */
  count: number;
  buys: number;
  sells: number;
  buyVolumeUsd: number;
  sellVolumeUsd: number;
  /** sellVolumeUsd / (buyVolumeUsd + sellVolumeUsd) * 100; null when the total is 0. */
  sellVolumeSharePct: number | null;
  /** Time from the oldest to the newest counted trade, minutes; null when no counted trade has a time. */
  spanMinutes: number | null;
}

/**
 * Buy and sell counts and USD volume over the trades given. Trades without a side or a volume are
 * left out. With `of`, sides are those of that token (`tradeSideFor`); without it they are
 * CoinGecko's `kind`, which is the side of the pool's base token.
 */
export function tradeBalance(trades: Trade[], of?: { mint: string; mintIsBase: boolean }): TradeBalance {
  let buys = 0;
  let sells = 0;
  let buyVolumeUsd = 0;
  let sellVolumeUsd = 0;
  let first = Number.POSITIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  for (const t of trades) {
    const side = of ? tradeSideFor(t, of.mint, of.mintIsBase) : t.side;
    if (side === null || t.volumeUsd === null) continue;
    if (side === 'buy') {
      buys += 1;
      buyVolumeUsd += t.volumeUsd;
    } else {
      sells += 1;
      sellVolumeUsd += t.volumeUsd;
    }
    const at = t.time !== null ? Date.parse(t.time) : Number.NaN;
    if (Number.isFinite(at)) {
      first = Math.min(first, at);
      last = Math.max(last, at);
    }
  }
  const total = buyVolumeUsd + sellVolumeUsd;
  return {
    count: buys + sells,
    buys,
    sells,
    buyVolumeUsd,
    sellVolumeUsd,
    sellVolumeSharePct: total > 0 ? (sellVolumeUsd / total) * 100 : null,
    spanMinutes: last >= first ? (last - first) / 60_000 : null,
  };
}

/** The entry of the exit cost for the size the user asked about. */
export function userSizeExit(exit: ExitCostResult | null): ExitCostAtSize | null {
  return exit?.sizes.find((s) => s.isUserSize) ?? null;
}

// ---------------------------------------------------------------------------------------------
// Gates
// ---------------------------------------------------------------------------------------------

function noData<T>(source: Source, note: string): Sourced<T> {
  return { value: null, source, note };
}

/** The pool part of the input narrowed to the deepest pool, keeping the source and any failure note. */
function deepestOf(input: RiskInput): Sourced<PoolSummary> {
  const pools = input.pools;
  if (pools.value === null) return noData(pools.source, pools.note ?? 'no data');
  const pool = deepestPool(pools.value.pools, input.mint);
  return pool ? { value: pool, source: pools.source } : noData(pools.source, 'no pool listed');
}

function authorityGate(id: 'freeze_authority' | 'mint_authority', input: RiskInput): GateResult {
  const freeze = id === 'freeze_authority';
  const label = freeze ? 'Freeze authority' : 'Mint authority';
  const threshold = 'must not be set';
  const info = input.info;
  if (info.value === null) {
    const note = info.note ?? 'no data';
    return { id, label, status: 'no_data', observed: noData(info.source, note), threshold, detail: `${label}: no data (${note})` };
  }
  const flag = freeze ? info.value.freezeAuthority : info.value.mintAuthority;
  if (flag.flag === null) {
    const note = flag.reported !== null ? `reported as "${flag.reported}"` : 'not reported';
    return { id, label, status: 'no_data', observed: noData(info.source, note), threshold, detail: `${label}: no data (${note})` };
  }
  const observed: Sourced<string> = { value: flag.reported ?? (flag.flag ? 'yes' : 'no'), source: info.source };
  if (flag.flag) {
    const meaning = freeze ? 'token accounts can be frozen, so a holder can be stopped from selling' : 'more supply can still be minted';
    return { id, label, status: 'fail', observed, threshold, detail: `${label} is set: ${meaning}` };
  }
  return { id, label, status: 'pass', observed, threshold, detail: `${label} is not set` };
}

function poolAgeGate(input: RiskInput, pool: Sourced<PoolSummary>): GateResult {
  const id = 'pool_age';
  const label = 'Pool age';
  const min = input.thresholds.minPoolAgeHours;
  const threshold = `at least ${min} h`;
  const age = pool.value !== null ? poolAgeHours(pool.value, input.nowMs) : null;
  if (age === null) {
    const note = pool.value === null ? (pool.note ?? 'no data') : 'the pool has no creation time';
    return { id, label, status: 'no_data', observed: noData(pool.source, note), threshold, detail: `${label}: no data (${note})` };
  }
  const status = age < min ? 'fail' : 'pass';
  return { id, label, status, observed: { value: age, source: pool.source }, threshold, detail: `Deepest pool is ${fmtAge(age)} old (limit: ${threshold})` };
}

function liquidityGate(input: RiskInput, pool: Sourced<PoolSummary>): GateResult {
  const id = 'liquidity_floor';
  const label = 'Liquidity floor';
  const min = input.thresholds.minReserveUsd;
  const threshold = `at least ${fmtUsd(min)} in the deepest pool`;
  const reserve = pool.value?.reserveUsd ?? null;
  if (reserve === null) {
    const note = pool.value === null ? (pool.note ?? 'no data') : 'the pool has no reserve figure';
    return { id, label, status: 'no_data', observed: noData(pool.source, note), threshold, detail: `${label}: no data (${note})` };
  }
  const status = reserve < min ? 'fail' : 'pass';
  return { id, label, status, observed: { value: reserve, source: pool.source }, threshold, detail: `Deepest pool holds ${fmtUsd(reserve)} (limit: ${threshold})` };
}

/**
 * Sells of the token in the last hour, summed over every listed pool that has a count. The counts of
 * a token's top pools are from the side of that token (see `PoolTxCounts`), so they add up. Null
 * when no listed pool has a count.
 */
export function sellsLastHour(pools: PoolSummary[]): { sells: number; counted: number } | null {
  let sells = 0;
  let counted = 0;
  for (const p of pools) {
    if (p.tx.h1.sells === null) continue;
    sells += p.tx.h1.sells;
    counted += 1;
  }
  return counted > 0 ? { sells, counted } : null;
}

function sellsGate(input: RiskInput): GateResult {
  const id = 'no_sells';
  const label = 'Sells in the last hour';
  const min = input.thresholds.minSellsLastHour;
  const threshold = `at least ${min}`;
  const pools = input.pools;
  const sum = pools.value !== null ? sellsLastHour(pools.value.pools) : null;
  if (sum === null) {
    const note = pools.value === null ? (pools.note ?? 'no data') : pools.value.pools.length === 0 ? 'no pool listed' : 'no listed pool has a sell count';
    return { id, label, status: 'no_data', observed: noData(pools.source, note), threshold, detail: `${label}: no data (${note})` };
  }
  const where = sum.counted === 1 ? 'the 1 listed pool' : `the ${sum.counted} listed pools`;
  const status = sum.sells < min ? 'fail' : 'pass';
  const counted = `${sum.sells} sell${sum.sells === 1 ? '' : 's'}`;
  const detail =
    status === 'fail' ? `Only ${counted} in ${where} in the last hour (limit: ${threshold}): nobody is shown getting out` : `${counted} in ${where} in the last hour (limit: ${threshold})`;
  return { id, label, status, observed: { value: sum.sells, source: pools.source }, threshold, detail };
}

function exitRouteGate(input: RiskInput): GateResult {
  const id = 'no_exit_route';
  const label = 'Exit route';
  const threshold = 'Jupiter quotes both legs at your size';
  const at = userSizeExit(input.exit);
  if (at === null) {
    // No quote was asked for: there is no Jupiter request to cite, so the gate cites nothing but says so.
    const source: Source = { provider: 'jupiter', endpoint: '(not quoted)', fetchedAt: new Date(input.nowMs).toISOString() };
    return { id, label, status: 'no_data', observed: noData(source, 'not quoted'), threshold, detail: `${label}: no data (the round trip was not quoted)` };
  }
  const source = at.executableLossPct.source;
  if (at.buy !== null && at.sell !== null) {
    return { id, label, status: 'pass', observed: { value: true, source }, threshold, detail: `Jupiter quoted a buy and a sell at ${fmtUsd(at.sizeUsd)}` };
  }
  const why = at.error ?? 'no quote';
  if (at.errorKind === 'no_route') {
    return { id, label, status: 'fail', observed: { value: false, source }, threshold, detail: `No route at ${fmtUsd(at.sizeUsd)}: ${why}` };
  }
  return { id, label, status: 'no_data', observed: noData(source, why), threshold, detail: `${label}: no data (${why})` };
}

/** The six hard gates, in the order of the sheet. */
export function evaluateGates(input: RiskInput): GateResult[] {
  const pool = deepestOf(input);
  return [
    authorityGate('freeze_authority', input),
    authorityGate('mint_authority', input),
    poolAgeGate(input, pool),
    liquidityGate(input, pool),
    sellsGate(input),
    exitRouteGate(input),
  ];
}

// ---------------------------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------------------------

type Judge = (value: number) => string | null;

function metric(id: MetricId, label: string, unit: MetricUnit, value: Sourced<number>, judge: Judge | null, note?: string): RiskMetric {
  const out: RiskMetric =
    value.value === null
      ? { id, label, value, unit, level: 'no_data', detail: null }
      : (() => {
          const detail = judge ? judge(value.value) : null;
          return { id, label, value, unit, level: detail !== null ? 'caution' : 'ok', detail };
        })();
  if (note !== undefined) out.note = note;
  return out;
}

/** A value read from a part of the input: the part's failure note when the part is missing, `absent` when the field is. */
function pick<P>(part: Sourced<P>, read: (p: P) => number | null, absent: string): Sourced<number> {
  if (part.value === null) return noData(part.source, part.note ?? 'no data');
  const v = read(part.value);
  return v === null || !Number.isFinite(v) ? noData(part.source, absent) : { value: v, source: part.source };
}

/** The lines of the risk sheet, in the order of the sheet. Definitions are on `RiskMetric` in types.ts. */
export function computeMetrics(input: RiskInput): RiskMetric[] {
  const t = input.thresholds;
  const pool = deepestOf(input);
  const below = (limit: number, text: string): Judge => (v) => (v < limit ? `below ${text}` : null);
  const above = (limit: number, text: string): Judge => (v) => (v > limit ? `above ${text}` : null);

  const concentration = pick(
    input.pools,
    (p) => {
      const deepest = deepestPool(p.pools, input.mint);
      if (!deepest || deepest.reserveUsd === null) return null;
      let total = 0;
      for (const x of p.pools) if (x.reserveUsd !== null) total += x.reserveUsd;
      return total > 0 ? (deepest.reserveUsd / total) * 100 : null;
    },
    'no pool has a reserve figure',
  );
  const pooled = input.pools.value?.pools.filter((p) => p.reserveUsd !== null).length ?? 0;

  const recent = input.candles.value !== null ? candlesLast24h(input.candles.value, input.nowMs) : [];
  const candleNote = `${recent.length} hourly candle${recent.length === 1 ? '' : 's'}`;
  const drawdown = pick(input.candles, () => drawdownPct(recent), 'no candle in the last 24 hours');
  const range = pick(input.candles, () => rangePct(recent), 'no candle in the last 24 hours');

  const sellShare = pick(
    pool,
    (p) => {
      const { buys, sells } = p.tx.h1;
      return buys === null || sells === null || buys + sells === 0 ? null : (sells / (buys + sells)) * 100;
    },
    'no trades counted in the last hour',
  );

  // Sides are those of the token of the sheet, also when it is the quote token of the pool.
  const mintIsBase = pool.value !== null && pool.value.baseMint === input.mint;
  const balance = input.trades.value !== null ? tradeBalance(input.trades.value, { mint: input.mint, mintIsBase }) : null;
  const sellVolume = pick(input.trades, () => balance?.sellVolumeSharePct ?? null, 'no trade with a side and a volume');
  const tradesNote =
    balance !== null && balance.count > 0
      ? `${balance.count} trade${balance.count === 1 ? '' : 's'}${balance.spanMinutes !== null ? ` over ${Math.max(1, Math.round(balance.spanMinutes))} min` : ''}`
      : undefined;

  return [
    metric('gt_score', 'GT Score', 'score', pick(input.info, (i) => i.gtScore, 'not scored yet'), below(t.cautionGtScore, String(t.cautionGtScore))),
    metric('top10_share', 'Top 10 holders', 'pct', pick(input.info, (i) => i.holders.top10Pct, 'not reported'), above(t.cautionTop10Pct, `${t.cautionTop10Pct}%`)),
    metric('holder_count', 'Holders', 'count', pick(input.info, (i) => i.holders.count, 'not reported'), null),
    metric('pool_reserve', 'Deepest pool reserve', 'usd', pick(pool, (p) => p.reserveUsd, 'the pool has no reserve figure'), below(t.cautionReserveUsd, fmtUsd(t.cautionReserveUsd))),
    metric('pool_age', 'Deepest pool age', 'hours', pick(pool, (p) => poolAgeHours(p, input.nowMs), 'the pool has no creation time'), below(t.cautionPoolAgeHours, `${t.cautionPoolAgeHours} h`)),
    metric(
      'liquidity_concentration',
      "Deepest pool's share of the listed pools",
      'pct',
      concentration,
      null,
      concentration.value !== null ? `${pooled} listed pool${pooled === 1 ? '' : 's'} with a reserve; CoinGecko lists at most 3` : undefined,
    ),
    metric('drawdown_24h', 'Drawdown from the 24h high', 'pct', drawdown, above(t.cautionDrawdownPct, `${t.cautionDrawdownPct}%`), drawdown.value !== null ? candleNote : undefined),
    metric('range_24h', '24h range (low to high)', 'pct', range, null, range.value !== null ? candleNote : undefined),
    metric('sell_share_1h', 'Sells among trades, last hour', 'pct', sellShare, above(t.cautionSellSharePct, `${t.cautionSellSharePct}%`)),
    metric('sell_volume_share', 'Sells by volume, recent trades', 'pct', sellVolume, above(t.cautionSellSharePct, `${t.cautionSellSharePct}%`), sellVolume.value !== null ? tradesNote : undefined),
    metric('volume_24h', '24h volume, all pools', 'usd', pick(input.pools, (p) => p.volume24hUsd, 'not reported'), null),
  ];
}

// ---------------------------------------------------------------------------------------------
// Verdict
// ---------------------------------------------------------------------------------------------

/** A metric's value as the sheet prints it; "no data" when it has none. */
export function fmtMetric(m: RiskMetric): string {
  const v = m.value.value;
  if (v === null) return 'no data';
  switch (m.unit) {
    case 'pct':
      return fmtPct(v);
    case 'usd':
      return fmtUsd(v);
    case 'hours':
      return fmtAge(v);
    case 'score':
      return v.toFixed(1);
    case 'count':
      return String(Math.round(v));
  }
}

/**
 * The rating and its reasons, most serious first. The rules are on `Verdict` in types.ts:
 *   Avoid     a gate failed, or the round trip at the user's size loses more than avoidExitLossPct
 *   Caution   anything judged has no data, or the round trip loses more than cautionExitLossPct, or
 *             a metric is at caution level
 *   Tradable  none of the above
 */
export function decideVerdict(gates: GateResult[], metrics: RiskMetric[], exit: ExitCostResult | null, sizeUsd: number, thresholds: RiskThresholds): Verdict {
  const at = userSizeExit(exit);
  const loss = at?.executableLossPct.value ?? null;
  const size = fmtUsd(at?.sizeUsd ?? sizeUsd);

  const avoid: string[] = gates.filter((g) => g.status === 'fail').map((g) => g.detail);
  if (loss !== null && loss > thresholds.avoidExitLossPct) {
    avoid.push(`A round trip at ${size} loses ${fmtPct(loss)} on executable quotes (avoid above ${thresholds.avoidExitLossPct}%)`);
  }

  const caution: string[] = [];
  if (loss !== null && loss > thresholds.cautionExitLossPct && loss <= thresholds.avoidExitLossPct) {
    caution.push(`A round trip at ${size} loses ${fmtPct(loss)} on executable quotes (caution above ${thresholds.cautionExitLossPct}%)`);
  }
  const missing = new Set<string>();
  for (const g of gates) if (g.status === 'no_data') missing.add(g.label);
  if (loss === null && !gates.some((g) => g.id === 'no_exit_route' && g.status !== 'pass')) missing.add('Exit cost');
  for (const m of metrics) if (m.level === 'no_data' && !UNJUDGED_METRICS.has(m.id)) missing.add(m.label);
  for (const m of metrics) if (m.level === 'caution') caution.push(`${m.label}: ${fmtMetric(m)} (${m.detail ?? 'caution'})`);
  if (missing.size > 0) caution.push(`No data for: ${[...missing].join(', ')}`);

  if (avoid.length > 0) return { rating: 'Avoid', reasons: [...avoid, ...caution], label: CALCULATION_LABEL };
  if (caution.length > 0) return { rating: 'Caution', reasons: caution, label: CALCULATION_LABEL };
  const passed = `All ${gates.length} gates passed`;
  const cost = loss !== null ? `a round trip at ${size} loses ${fmtPct(loss)} on executable quotes (caution above ${thresholds.cautionExitLossPct}%)` : 'the exit cost was quoted';
  return { rating: 'Tradable', reasons: [`${passed}, ${cost}, and no measure is at caution level`], label: CALCULATION_LABEL };
}

/** One plain sentence about getting out at the user's size. */
export function exitSentence(exit: ExitCostResult | null, sizeUsd: number): string {
  const at = userSizeExit(exit);
  if (at === null) return `No exit quote for ${fmtUsd(sizeUsd)}: no data.`;
  const size = fmtUsd(at.sizeUsd);
  const loss = at.executableLossPct.value;
  if (loss !== null && at.usdBack !== null) {
    if (loss <= 0) return `Getting ${size} out again costs nothing on the quotes of this moment (${fmtUsd(at.usdBack)} back).`;
    const shown = loss < 10 ? loss.toFixed(1) : loss.toFixed(0);
    return `Getting ${size} out again costs about ${shown}% right now (${fmtUsd(at.usdBack)} back).`;
  }
  if (at.errorKind === 'no_route') return `Jupiter has no route for a ${size} round trip right now: you may not be able to get out.`;
  return `No exit quote for ${size}: no data (${at.error ?? 'no quote'}).`;
}

// ---------------------------------------------------------------------------------------------
// The sheet
// ---------------------------------------------------------------------------------------------

/** Every distinct source, in the order first seen. */
export function collectSources(list: readonly Source[]): Source[] {
  const seen = new Set<string>();
  const out: Source[] = [];
  for (const s of list) {
    const key = `${s.provider}|${s.endpoint}|${s.fetchedAt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

/** Gates, metrics, verdict and sentence for one token, with every source used. */
export function buildRiskSheet(input: RiskInput): RiskSheet {
  const gates = evaluateGates(input);
  const metrics = computeMetrics(input);
  const verdict = decideVerdict(gates, metrics, input.exit, input.sizeUsd, input.thresholds);

  const sources: Source[] = [input.info.source, input.pools.source, input.candles.source, input.trades.source, input.priceUsd.source];
  for (const s of input.exit?.sizes ?? []) {
    if (s.buy) sources.push(s.buy.source);
    if (s.sell) sources.push(s.sell.source);
    // A size that could not be quoted still names the request that failed.
    if (s.executableLossPct.value === null && s.executableLossPct.source.endpoint.includes('?')) sources.push(s.executableLossPct.source);
  }

  return {
    mint: input.mint,
    symbol: input.info.value?.symbol ?? input.pools.value?.symbol ?? null,
    name: input.info.value?.name ?? input.pools.value?.name ?? null,
    pool: deepestOf(input),
    priceUsd: input.priceUsd,
    sizeUsd: input.sizeUsd,
    generatedAt: new Date(input.nowMs).toISOString(),
    gates,
    metrics,
    exit: input.exit,
    verdict,
    sentence: exitSentence(input.exit, input.sizeUsd),
    thresholds: input.thresholds,
    sources: collectSources(sources),
    deepLink: `${DEEP_LINK_PREFIX}${input.mint}`,
  };
}
