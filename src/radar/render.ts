// Plain-text and JSON output of the Exit Radar: the sheet of one token and the compact list of
// trending or new pools. Pure functions over what risk.ts and exit-cost.ts produced: no I/O, no clock.
//
// Rules this file keeps:
//   - every figure printed is followed by a reference like [3] into the Sources footer, which names
//     the endpoint and the time of the fetch;
//   - a missing figure prints "no data" with the reason, never a guess;
//   - the verdict, the gates, the levels and the exit cost are labelled as Akratos's own calculation;
//   - CoinGecko's attribution line is on every output.

import { UNJUDGED_METRICS, fmtAge, fmtMetric, fmtPct, fmtUsd, poolAgeHours, userSizeExit } from './risk.js';
import {
  ATTRIBUTION,
  BASE_ASSETS,
  CALCULATION_LABEL,
  DEEP_LINK_PREFIX,
  type ExitCostAtSize,
  type IsoTime,
  type PoolSummary,
  type RiskSheet,
  type RiskThresholds,
  type Source,
  type Sourced,
} from './types.js';

export const TITLE = 'AKRATOS EXIT RADAR';
export const DISCLAIMER = 'Not financial advice. A screen and a quote at one moment; check before you trade.';
const PROVIDER_NAME: Record<Source['provider'], string> = { coingecko: 'CoinGecko', jupiter: 'Jupiter' };

// ---------------------------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------------------------

/** "05:05:09 UTC" from an ISO time; the text itself when it is not a time. */
export function fmtClock(iso: IsoTime): string {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? `${new Date(ms).toISOString().slice(11, 19)} UTC` : iso;
}

/** "2026-12-15 05:05:09 UTC" from an ISO time; the text itself when it is not a time. */
export function fmtStamp(iso: IsoTime): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const s = new Date(ms).toISOString();
  return `${s.slice(0, 10)} ${s.slice(11, 19)} UTC`;
}

/** A token price with four significant digits: "$1.23", "$0.003091", "$0.00000004512". */
export function fmtPrice(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return `$${n}`;
  if (n >= 1) return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;
  const decimals = Math.min(18, 3 - Math.floor(Math.log10(n)));
  return `$${n.toFixed(decimals)}`;
}

/** "$6.4k", "$240k", "$1.2M": the short form the list uses. */
export function fmtUsdShort(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1e9) return `$${(n / 1e9).toFixed(1)}B`;
  if (abs >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (abs >= 1e5) return `$${(n / 1e3).toFixed(0)}k`;
  if (abs >= 1e3) return `$${(n / 1e3).toFixed(1)}k`;
  return `$${n.toFixed(0)}`;
}

/** "+0.18 pt" / "-5.32 pt": a difference of two percentages. */
function fmtPoints(n: number): string {
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)} pt`;
}

/** Control characters out, length capped: names and symbols come from token metadata anyone can write. */
function clean(text: string, max: number): string {
  const flat = text.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}~` : flat;
}

function pad(text: string, width: number): string {
  return text.length >= width ? text : text + ' '.repeat(width - text.length);
}

/** Rows as left-aligned columns, each as wide as its widest cell; trailing spaces removed. */
function table(rows: string[][], indent = '  '): string[] {
  const widths: number[] = [];
  for (const row of rows) row.forEach((cell, i) => (widths[i] = Math.max(widths[i] ?? 0, cell.length)));
  return rows.map((row) => (indent + row.map((cell, i) => pad(cell, widths[i] ?? 0)).join('  ')).trimEnd());
}

// ---------------------------------------------------------------------------------------------
// References into the Sources footer
// ---------------------------------------------------------------------------------------------

const sourceKey = (s: Source): string => `${s.provider}|${s.endpoint}|${s.fetchedAt}`;

/** Numbers the sources of one output. A source that is not listed yet is added, so a reference always resolves. */
class Refs {
  readonly list: Source[] = [];
  private readonly index = new Map<string, number>();

  constructor(known: readonly Source[]) {
    for (const s of known) this.ref(s);
  }

  /** "[3]" for the source; "" when no request stands behind it (the round trip was not quoted). */
  ref(source: Source): string {
    if (!source.endpoint.startsWith('/')) return '';
    const key = sourceKey(source);
    let n = this.index.get(key);
    if (n === undefined) {
      this.list.push(source);
      n = this.list.length;
      this.index.set(key, n);
    }
    return `[${n}]`;
  }

  footer(): string[] {
    const rows = this.list.map((s, i) => [`[${i + 1}]`, PROVIDER_NAME[s.provider], fmtStamp(s.fetchedAt), s.endpoint]);
    return ['Sources (endpoint and time of the fetch)', ...table(rows)];
  }
}

// ---------------------------------------------------------------------------------------------
// The sheet of one token
// ---------------------------------------------------------------------------------------------

const GATE_WORD: Record<'pass' | 'fail' | 'no_data', string> = { pass: 'PASS', fail: 'FAIL', no_data: 'NO DATA' };

/** What "deepest pool" means on the sheet, and whose buys and sells are counted. */
export const POOL_NOTE =
  '"Deepest pool" is the pool with the largest reserve among the pools CoinGecko lists for the token (its top pools, at most 3, not every pool), ' +
  'taking first the pools where the token is the base token and that traded in the last 24 hours. Sells are sells of this token.';

/** The line stating the limits the sheet was judged by. */
export function thresholdsLine(t: RiskThresholds): string {
  return (
    `Limits used (Akratos's choices): gates: pool age at least ${t.minPoolAgeHours} h, deepest pool at least ${fmtUsd(t.minReserveUsd)}, ` +
    `at least ${t.minSellsLastHour} sell in the last hour over the listed pools; caution: pool younger than ${t.cautionPoolAgeHours} h, pool under ${fmtUsd(t.cautionReserveUsd)}, ` +
    `GT Score under ${t.cautionGtScore}, top 10 holders over ${t.cautionTop10Pct}%, drawdown over ${t.cautionDrawdownPct}%, sells over ${t.cautionSellSharePct}%, ` +
    `round trip over ${t.cautionExitLossPct}%; avoid: round trip over ${t.avoidExitLossPct}%.`
  );
}

function ladderRow(s: ExitCostAtSize, refs: Refs): string[] {
  const quoted = s.executableLossPct.value !== null;
  const quoteRefs = quoted && s.buy && s.sell ? `${refs.ref(s.buy.source)}${refs.ref(s.sell.source)}` : refs.ref(s.executableLossPct.source);
  const executable = quoted ? fmtPct(s.executableLossPct.value ?? 0) : s.errorKind === 'no_route' ? 'no route' : 'no data';
  const estimate = s.reserveImpliedLossPct.value !== null ? fmtPct(s.reserveImpliedLossPct.value) : 'no data';
  return [
    s.isUserSize ? '>' : '',
    fmtUsd(s.sizeUsd),
    s.usdBack !== null ? fmtUsd(s.usdBack) : 'no data',
    `${executable} ${quoteRefs}`.trimEnd(),
    `${estimate} ${refs.ref(s.reserveImpliedLossPct.source)}`.trimEnd(),
    s.gapPct !== null ? fmtPoints(s.gapPct) : 'no data',
  ];
}

function exitSection(sheet: RiskSheet, refs: Refs): string[] {
  const out: string[] = [`EXIT COST (${CALCULATION_LABEL})`];
  const exit = sheet.exit;
  const at = userSizeExit(exit);
  if (at !== null && at.sell !== null && at.buy !== null && at.executableLossPct.value !== null) {
    out.push(`  ${sheet.sentence} Executable Jupiter quote, ${fmtClock(at.sell.source.fetchedAt)} ${refs.ref(at.buy.source)}${refs.ref(at.sell.source)}`);
  } else {
    out.push(`  ${sheet.sentence}`);
  }
  if (exit === null) return out;

  out.push('');
  out.push(...table([['', 'Size', 'Back', 'Executable loss', 'Reserve estimate', 'Gap'], ...exit.sizes.map((s) => ladderRow(s, refs))]));
  out.push('  > the size you asked about. Gap = executable loss minus reserve estimate, in percentage points.');
  for (const s of exit.sizes) {
    if (s.error !== null) out.push(`  ${fmtUsd(s.sizeUsd)}: ${s.errorKind === 'no_route' ? clean(s.error, 200) : `no data (${clean(s.error, 200)})`}`);
  }

  const limit = exit.largestSizeUnderLimit;
  const anyQuoted = exit.sizes.some((s) => s.executableLossPct.value !== null);
  if (limit.sizeUsd !== null) out.push(`  Largest tested size that loses at most ${limit.limitPct}%: ${fmtUsd(limit.sizeUsd)}`);
  else if (anyQuoted) out.push(`  Largest tested size that loses at most ${limit.limitPct}%: none of the tested sizes`);
  else out.push(`  Largest tested size that loses at most ${limit.limitPct}%: no data`);

  const pool = exit.reservePool;
  if (pool.value !== null) {
    const pair = pool.value.pair !== null ? ` (${clean(pool.value.pair, 40)})` : '';
    out.push(
      `  Reserve estimate: (1 - (Q / (Q + size))^2) * 100 with Q = half of the deepest pool's${pair} reserve of ${fmtUsd(pool.value.reserveUsd)} ${refs.ref(pool.source)}; ` +
        'no fees, one pool. It is the paper figure for comparison and can read above or below the executable loss.',
    );
    if (pool.value.otherSide === 'other') {
      out.push(
        '  This pool is not against SOL, USDC or USDT: a USDC round trip cannot trade against its reserve directly, so the estimate is not like for like. ' +
          'The executable figure is the one to read.',
      );
    }
  } else {
    out.push(`  Reserve estimate: no data (${pool.note ?? 'no pool reserve'}) ${refs.ref(pool.source)}`.trimEnd());
  }
  if (at !== null && at.buy !== null && at.sell !== null) {
    const route = (labels: string[]): string => (labels.length > 0 ? labels.map((l) => clean(l, 30)).join(' > ') : 'no data');
    out.push(`  Route Jupiter quoted at ${fmtUsd(at.sizeUsd)}: buy through ${route(at.buy.route)} ${refs.ref(at.buy.source)}; sell through ${route(at.sell.route)} ${refs.ref(at.sell.source)}`);
  }
  out.push(`  ${exit.caveat}`);
  return out;
}

/** The plain-text sheet of one token. */
export function renderSheet(sheet: RiskSheet): string {
  const refs = new Refs(sheet.sources);
  const out: string[] = [];

  const symbol = sheet.symbol !== null ? clean(sheet.symbol, 20) : 'no data';
  const name = sheet.name !== null ? clean(sheet.name, 60) : 'no data';
  out.push(TITLE);
  out.push(`${symbol} (${name})`);
  out.push(`Mint: ${sheet.mint} (Solana)`);
  const price = sheet.priceUsd.value !== null ? fmtPrice(sheet.priceUsd.value) : `no data (${sheet.priceUsd.note ?? 'not reported'})`;
  out.push(`Price: ${price} ${refs.ref(sheet.priceUsd.source)}`.trimEnd());
  const pool = sheet.pool.value;
  if (pool !== null) {
    const pair = pool.name !== '' ? ` (${clean(pool.name, 40)})` : '';
    out.push(`Deepest pool: ${pool.address}${pool.dexId !== null ? ` on ${clean(pool.dexId, 30)}` : ''}${pair} ${refs.ref(sheet.pool.source)}`.trimEnd());
  } else {
    out.push(`Deepest pool: no data (${sheet.pool.note ?? 'no pool listed'}) ${refs.ref(sheet.pool.source)}`.trimEnd());
  }
  out.push(`Size asked about: ${fmtUsd(sheet.sizeUsd)}. Computed ${fmtStamp(sheet.generatedAt)}.`);
  out.push('');

  out.push(`VERDICT: ${sheet.verdict.rating.toUpperCase()} (${sheet.verdict.label})`);
  for (const reason of sheet.verdict.reasons) out.push(`  - ${reason}`);
  out.push('');

  out.push(...exitSection(sheet, refs));
  out.push('');

  out.push(`HARD GATES (${CALCULATION_LABEL}; one FAIL makes the verdict Avoid)`);
  out.push(...table(sheet.gates.map((g) => [GATE_WORD[g.status], `${g.detail} ${refs.ref(g.observed.source)}`.trimEnd()])));
  out.push('');

  out.push('MEASURES (values from CoinGecko; the reading beside each is Akratos\'s own)');
  out.push(
    ...table(
      sheet.metrics.map((m) => {
        const value = m.value.value !== null ? fmtMetric(m) : `no data (${m.value.note ?? 'not reported'})`;
        const reading = m.level === 'caution' ? `CAUTION (${m.detail ?? 'caution'})` : m.level === 'no_data' ? '' : UNJUDGED_METRICS.has(m.id) ? 'shown, not judged' : 'ok';
        return [m.label, `${value} ${refs.ref(m.value.source)}`.trimEnd(), reading, m.note !== undefined ? `(${m.note})` : ''];
      }),
    ),
  );
  out.push('');

  out.push(thresholdsLine(sheet.thresholds));
  out.push(POOL_NOTE);
  out.push(`The verdict, the gates, the readings and the exit cost are ${CALCULATION_LABEL}.`);
  out.push('');
  out.push(ATTRIBUTION);
  out.push(...refs.footer());
  out.push('');
  // The call to action follows the verdict: an Avoid is not an invitation to trade.
  if (sheet.verdict.rating === 'Avoid') out.push(`The verdict above is Avoid. To look at the token in the Akratos bot (nothing is traded unless you sign): ${sheet.deepLink}`);
  else out.push(`Trade it in the Akratos bot (your own wallet signs): ${sheet.deepLink}`);
  out.push(DISCLAIMER);
  return `${out.join('\n')}\n`;
}

// ---------------------------------------------------------------------------------------------
// The list of trending or new pools
// ---------------------------------------------------------------------------------------------

export type ListKind = 'trending' | 'new';

export interface ListView {
  kind: ListKind;
  pools: Sourced<PoolSummary[]>;
  /** The moment ages are measured against, ms since the epoch. */
  nowMs: number;
  thresholds: RiskThresholds;
  /** Rows shown at most. */
  limit: number;
  /**
   * The executable round trip at `sizeUsd` for the tokens of the shown rows, by base mint (two
   * Jupiter quotes each). Null or absent: the list was asked without it, and has no such column.
   */
  exits?: { sizeUsd: number; byMint: ReadonlyMap<string, ExitCostAtSize> } | null;
}

export type ListFlag = 'young' | 'thin' | 'no-sells';

export interface ListFlags {
  /** Gates that fail on this row's figures. */
  flags: ListFlag[];
  /** Gates that pass, but the figure is at caution level (young, thin). */
  cautions: ListFlag[];
  /** Gates whose figure is missing in the row. */
  unknown: ListFlag[];
}

/**
 * The gates that can be judged from a list row alone (Akratos's own calculation):
 *   young     the pool is younger than minPoolAgeHours (caution: younger than cautionPoolAgeHours)
 *   thin      the pool's reserve is under minReserveUsd (caution: under cautionReserveUsd)
 *   no-sells  fewer than minSellsLastHour sells in the pool's last hour
 * A gate whose figure is missing is in `unknown`, never in `flags`. The authorities and the exit
 * cost are not in a list response: they need the token's own sheet.
 */
export function listFlags(pool: PoolSummary, nowMs: number, t: RiskThresholds): ListFlags {
  const out: ListFlags = { flags: [], cautions: [], unknown: [] };
  const judge = (flag: ListFlag, value: number | null, min: number, caution: number | null): void => {
    if (value === null) out.unknown.push(flag);
    else if (value < min) out.flags.push(flag);
    else if (caution !== null && value < caution) out.cautions.push(flag);
  };
  judge('young', poolAgeHours(pool, nowMs), t.minPoolAgeHours, t.cautionPoolAgeHours);
  judge('thin', pool.reserveUsd, t.minReserveUsd, t.cautionReserveUsd);
  judge('no-sells', pool.tx.h1.sells, t.minSellsLastHour, null);
  return out;
}

function flagsText(pool: PoolSummary, nowMs: number, t: RiskThresholds): string {
  const { flags, cautions, unknown } = listFlags(pool, nowMs, t);
  const parts = [...flags.map((f) => f.toUpperCase()), ...cautions, ...unknown.map((f) => `${f}: no data`)];
  return parts.length > 0 ? parts.join(', ') : 'none';
}

/** The round-trip cell of a list row: the executable loss with its two quotes, or why there is none. */
function roundTripCell(pool: PoolSummary, exits: NonNullable<ListView['exits']>, refs: Refs): string {
  if (pool.baseMint === null) return 'no data';
  if (BASE_ASSETS[pool.baseMint] !== undefined) return 'base asset';
  const at = exits.byMint.get(pool.baseMint);
  if (!at) return 'no data';
  const loss = at.executableLossPct.value;
  if (loss !== null && at.buy !== null && at.sell !== null) return `${fmtPct(loss)} ${refs.ref(at.buy.source)}${refs.ref(at.sell.source)}`;
  return `${at.errorKind === 'no_route' ? 'NO ROUTE' : 'no data'} ${refs.ref(at.executableLossPct.source)}`.trimEnd();
}

/** The compact list of trending or new Solana pools. */
export function renderList(view: ListView): string {
  const refs = new Refs([view.pools.source]);
  const ref = refs.ref(view.pools.source);
  const t = view.thresholds;
  const exits = view.exits ?? null;
  const out: string[] = [TITLE];
  const what = view.kind === 'trending' ? 'Trending Solana pools' : 'New Solana pools';
  if (view.pools.value === null) {
    out.push(`${what}: no data (${view.pools.note ?? 'not reported'}) ${ref}`);
  } else {
    const rows = view.pools.value.slice(0, Math.max(0, view.limit));
    out.push(`${what} ${ref}: ${rows.length} of ${view.pools.value.length}, in CoinGecko's order. Computed ${fmtStamp(new Date(view.nowMs).toISOString())}.`);
    out.push('');
    const cells = rows.map((p, i) => {
      const age = poolAgeHours(p, view.nowMs);
      return [
        String(i + 1),
        p.baseSymbol !== null ? clean(p.baseSymbol, 12) : 'no data',
        age !== null ? fmtAge(age) : 'no data',
        p.reserveUsd !== null ? fmtUsdShort(p.reserveUsd) : 'no data',
        p.volumeUsd.h24 !== null ? fmtUsdShort(p.volumeUsd.h24) : 'no data',
        ...(exits !== null ? [roundTripCell(p, exits, refs)] : []),
        flagsText(p, view.nowMs, t),
        p.baseMint ?? 'no data',
      ];
    });
    const roundTripHead = exits !== null ? [`Round trip ${fmtUsd(exits.sizeUsd)}`] : [];
    out.push(...table([['#', 'Symbol', 'Pool age', 'Liquidity', '24h volume', ...roundTripHead, 'Flags', 'Mint'], ...cells]));
    out.push('');
    out.push(
      `Flags (${CALCULATION_LABEL}): capitals fail a gate, small letters are a caution. YOUNG = pool younger than ${t.minPoolAgeHours} h ` +
        `(young: under ${t.cautionPoolAgeHours} h), THIN = pool reserve under ${fmtUsd(t.minReserveUsd)} (thin: under ${fmtUsd(t.cautionReserveUsd)}), ` +
        `NO-SELLS = fewer than ${t.minSellsLastHour} sell in the last hour. Every figure in a row is of that one pool.`,
    );
    if (exits !== null) {
      out.push(
        `Round trip ${fmtUsd(exits.sizeUsd)} (${CALCULATION_LABEL}): what buying ${fmtUsd(exits.sizeUsd)} of the token with USDC and selling what that buy pays out loses, ` +
          'on two executable Jupiter quotes taken at the same moment against the market as it stands. Pool fees and price impact of both legs; no network fee, no bot fee. ' +
          'NO ROUTE = Jupiter has no route for a leg: you may not be able to get out.',
      );
      out.push('A list row cannot show the authorities, the holders or other sizes. Run the radar on a mint for its full sheet.');
    } else {
      out.push('A list row cannot show the authorities or the exit cost. Run the radar on a mint for its full sheet.');
    }
  }
  out.push('');
  out.push(ATTRIBUTION);
  out.push(...refs.footer());
  out.push(`Open a token in the Akratos bot (your own wallet signs): ${DEEP_LINK_PREFIX}<mint>`);
  out.push(DISCLAIMER);
  return `${out.join('\n')}\n`;
}

// ---------------------------------------------------------------------------------------------
// JSON
// ---------------------------------------------------------------------------------------------

/** The sheet as JSON: the same data the text shows, each figure with its `source`. */
export function sheetToJson(sheet: RiskSheet): string {
  return `${JSON.stringify({ tool: TITLE, attribution: ATTRIBUTION, calculation: CALCULATION_LABEL, disclaimer: DISCLAIMER, sheet }, null, 2)}\n`;
}

/** The list as JSON: the shown rows with their flags, and the one source they all came from. */
export function listToJson(view: ListView): string {
  const rows = (view.pools.value ?? []).slice(0, Math.max(0, view.limit)).map((pool, i) => ({
    rank: i + 1,
    poolAgeHours: poolAgeHours(pool, view.nowMs),
    ...listFlags(pool, view.nowMs, view.thresholds),
    deepLink: pool.baseMint !== null ? `${DEEP_LINK_PREFIX}${pool.baseMint}` : null,
    ...(view.exits ? { roundTrip: (pool.baseMint !== null ? view.exits.byMint.get(pool.baseMint) : undefined) ?? null } : {}),
    pool,
  }));
  const body = {
    tool: TITLE,
    attribution: ATTRIBUTION,
    calculation: CALCULATION_LABEL,
    disclaimer: DISCLAIMER,
    list: view.kind,
    generatedAt: new Date(view.nowMs).toISOString(),
    source: view.pools.source,
    note: view.pools.value === null ? (view.pools.note ?? 'no data') : null,
    thresholds: view.thresholds,
    roundTripSizeUsd: view.exits ? view.exits.sizeUsd : null,
    rows,
  };
  return `${JSON.stringify(body, null, 2)}\n`;
}
