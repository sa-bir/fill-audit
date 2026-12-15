// Exit Radar's output (src/radar/render.ts): the sheet of one token and the list, built from
// responses recorded from the live API (test/fixtures/radar, see its README). No snapshots: the
// tests check that every figure printed points at a Sources entry naming the endpoint it came from,
// that a missing figure prints "no data", and that the attribution, the label of Akratos's own
// calculations and the deep link are there. Expected numbers are worked out by hand in the comments.
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseOhlcv, parsePoolList, parseTokenInfo, parseTokenPools, parseTokenPrice, parseTrades } from '../src/radar/coingecko.js';
import { NOT_QUOTED, quoteExitCost } from '../src/radar/exit-cost.js';
import { DISCLAIMER, POOL_NOTE, TITLE, fmtClock, fmtPrice, fmtStamp, fmtUsdShort, listFlags, listToJson, renderList, renderSheet, sheetToJson, thresholdsLine, type ListView } from '../src/radar/render.js';
import { buildRiskSheet, deepestPool, fmtMetric } from '../src/radar/risk.js';
import {
  ATTRIBUTION,
  CALCULATION_LABEL,
  DEFAULT_THRESHOLDS,
  USDC_MINT,
  type ExitCostAtSize,
  type ExitCostResult,
  type FetchLike,
  type PoolSummary,
  type RiskInput,
  type RiskSheet,
  type Source,
  type Sourced,
} from '../src/radar/types.js';

const raw = (name: string): string => readFileSync(new URL(`./fixtures/radar/${name}.json`, import.meta.url), 'utf8');
const fixture = (name: string): unknown => JSON.parse(raw(name));

const MID = '7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump'; // TWO
const MID_DEEPEST = 'cC5kYKLWpD1nmCwvb8YGtZjqNuyAbe58b8HeuZiAuJV'; // Meteora, reserve $237,688.9136
const FRESH = 'BTCq44My9NYgtdhX2cL22YKSP7knZhnpeX5tY7hMRLxk'; // SLOTH, minutes old

// The fixtures were recorded between 04:50 and 04:53 UTC; the sheet is computed for 04:53:00.
const NOW = Date.parse('2026-12-15T04:53:00Z');
/** Each part gets a fetch time of its own, so that a wrong reference cannot pass by accident. */
const cg = (endpoint: string, second: number): Source => ({ provider: 'coingecko', endpoint, fetchedAt: `2026-12-15T04:52:${String(second).padStart(2, '0')}.000Z` });

const SRC = {
  info: cg(`/onchain/networks/solana/tokens/${MID}/info`, 1),
  pools: cg(`/onchain/networks/solana/tokens/${MID}?include=top_pools`, 2),
  candles: cg(`/onchain/networks/solana/pools/${MID_DEEPEST}/ohlcv/hour?limit=24`, 3),
  trades: cg(`/onchain/networks/solana/pools/${MID_DEEPEST}/trades`, 4),
  price: cg(`/onchain/simple/networks/solana/token_price/${MID}`, 5),
};

/** Jupiter answering with the recorded $200 round trip on TWO; the clock moves one second per call from 04:52:30. */
function jupiterStub(): { fetch: FetchLike; now: () => number } {
  let t = Date.parse('2026-12-15T04:52:30Z');
  const fetch: FetchLike = async (url) => {
    t += 1000;
    const body = url.includes(`inputMint=${USDC_MINT}`) ? raw('jupiter-quote-buy') : raw('jupiter-quote-sell');
    return { status: 200, headers: { get: () => null }, text: async () => body };
  };
  return { fetch, now: () => t };
}

/**
 * The recorded TWO sheet with the recorded $200 round trip (one size: the fixtures hold one).
 *   executable loss   (200000000 - 197028294) / 200000000 = 1.485853%, back $197.028294
 *   reserve estimate  Q = 237688.9136 / 2 = 118844.4568; 200 / (Q + 200) = 0.00168004;
 *                     1 - (1 - 0.00168004)^2 = 0.00335727 = 0.335727%
 *   gap               1.485853 - 0.335727 = 1.150126 points
 */
async function midSheet(): Promise<RiskSheet> {
  const pools: Sourced<ReturnType<typeof parseTokenPools>> = { value: parseTokenPools(fixture('mid-token')), source: SRC.pools };
  const deepest = deepestPool(pools.value?.pools ?? [], MID);
  const pool: Sourced<PoolSummary> = { value: deepest, source: SRC.pools };
  const exit = await quoteExitCost({ mint: MID, sizeUsd: 200, otherSizesUsd: [], pool }, jupiterStub());
  return buildRiskSheet({
    mint: MID,
    sizeUsd: 200,
    nowMs: NOW,
    info: { value: parseTokenInfo(fixture('mid-info')), source: SRC.info },
    pools,
    candles: { value: parseOhlcv(fixture('mid-ohlcv')), source: SRC.candles },
    trades: { value: parseTrades(fixture('mid-trades')), source: SRC.trades },
    priceUsd: { value: parseTokenPrice(fixture('mid-price'), MID), source: SRC.price },
    exit,
    thresholds: { ...DEFAULT_THRESHOLDS },
  });
}

/** A token CoinGecko knows little about: no score, no holders, no pool, no price, and no quote was asked. */
function bareInput(): RiskInput {
  const at = (endpoint: string): Source => cg(endpoint, 9);
  return {
    mint: FRESH,
    sizeUsd: 200,
    nowMs: NOW,
    info: { value: parseTokenInfo(fixture('fresh-info')), source: at(`/onchain/networks/solana/tokens/${FRESH}/info`) },
    pools: { value: null, source: at(`/onchain/networks/solana/tokens/${FRESH}?include=top_pools`), note: 'not found (404)' },
    candles: { value: null, source: at(`/onchain/networks/solana/tokens/${FRESH}?include=top_pools`), note: 'no pool listed' },
    trades: { value: null, source: at(`/onchain/networks/solana/tokens/${FRESH}?include=top_pools`), note: 'no pool listed' },
    priceUsd: { value: null, source: at(`/onchain/simple/networks/solana/token_price/${FRESH}`), note: 'no price for this token' },
    exit: null,
    thresholds: { ...DEFAULT_THRESHOLDS },
  };
}

// --- reading a rendered text ------------------------------------------------------------------

interface FooterRow {
  n: number;
  provider: string;
  stamp: string;
  endpoint: string;
}

/** The Sources footer: one row per "[n]  Provider  date time UTC  endpoint" line after the heading. */
function footer(text: string): FooterRow[] {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.startsWith('Sources ('));
  expect(start, 'the text has a Sources footer').toBeGreaterThan(-1);
  const rows: FooterRow[] = [];
  for (const line of lines.slice(start + 1)) {
    const m = /^\s+\[(\d+)\]\s+(CoinGecko|Jupiter)\s+(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC)\s+(\/\S+)$/.exec(line);
    if (!m) break;
    rows.push({ n: Number(m[1]), provider: m[2] ?? '', stamp: m[3] ?? '', endpoint: m[4] ?? '' });
  }
  return rows;
}

/** The text above the Sources footer. */
function body(text: string): string {
  return text.slice(0, text.indexOf('\nSources ('));
}

/** The reference numbers on a line, e.g. [6, 7] for "1.49% [6][7]". */
const refsOn = (line: string): number[] => [...line.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1]));

/** The line of the text that contains every one of the given pieces. */
function lineWith(text: string, ...pieces: string[]): string {
  const line = text.split('\n').find((l) => pieces.every((p) => l.includes(p)));
  if (line === undefined) throw new Error(`no line with ${pieces.join(' + ')}`);
  return line;
}

/** Asserts that the line carries a reference whose footer row is exactly this source. */
function expectRef(text: string, line: string, source: Source): void {
  const rows = footer(text);
  const hit = refsOn(line).some((n) => {
    const row = rows.find((r) => r.n === n);
    return row !== undefined && row.endpoint === source.endpoint && row.stamp === fmtStamp(source.fetchedAt) && row.provider.toLowerCase() === source.provider;
  });
  expect(hit, `"${line.trim()}" refers to ${source.endpoint} at ${source.fetchedAt}`).toBe(true);
}

/** The lines of a section: from the heading that starts with `heading` to the next blank line. */
function section(text: string, heading: string): string[] {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.startsWith(heading));
  expect(start, `section ${heading}`).toBeGreaterThan(-1);
  const end = lines.indexOf('', start);
  return lines.slice(start + 1, end === -1 ? undefined : end);
}

// --- the sheet --------------------------------------------------------------------------------

describe('renderSheet', () => {
  it('lists every source once, and every reference in the text resolves to one', async () => {
    const sheet = await midSheet();
    const text = renderSheet(sheet);
    const rows = footer(text);
    // 5 CoinGecko reads and the 2 Jupiter quotes of the one size.
    expect(rows.map((r) => r.n)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(rows.map((r) => r.endpoint)).toEqual(sheet.sources.map((s) => s.endpoint));
    expect(rows.map((r) => r.stamp)).toEqual(sheet.sources.map((s) => fmtStamp(s.fetchedAt)));
    expect(rows.slice(0, 5).every((r) => r.provider === 'CoinGecko')).toBe(true);
    expect(rows.slice(5).every((r) => r.provider === 'Jupiter')).toBe(true);
    expect(rows[5]?.endpoint).toBe(`/swap/v1/quote?inputMint=${USDC_MINT}&outputMint=${MID}&amount=200000000&slippageBps=100&swapMode=ExactIn`);
    expect(rows[6]?.endpoint).toBe(`/swap/v1/quote?inputMint=${MID}&outputMint=${USDC_MINT}&amount=64554533003&slippageBps=100&swapMode=ExactIn`);
    expect(rows[5]?.stamp).toBe('2026-12-15 04:52:31 UTC');
    expect(rows[6]?.stamp).toBe('2026-12-15 04:52:32 UTC');

    const used = new Set(refsOn(body(text)));
    for (const n of used) expect(rows.some((r) => r.n === n), `[${n}] is in the footer`).toBe(true);
    // And nothing is listed that the text does not use.
    for (const r of rows) expect(used.has(r.n), `[${r.n}] ${r.endpoint} is referred to`).toBe(true);
  });

  it('puts the source of each gate, measure and price beside its figure', async () => {
    const sheet = await midSheet();
    const text = renderSheet(sheet);

    const gates = section(text, 'HARD GATES');
    expect(gates).toHaveLength(sheet.gates.length);
    for (const g of sheet.gates) {
      const line = lineWith(gates.join('\n'), g.detail);
      expect(line.trim().startsWith(g.status === 'pass' ? 'PASS' : g.status === 'fail' ? 'FAIL' : 'NO DATA')).toBe(true);
      expectRef(text, line, g.observed.source);
    }

    const measures = section(text, 'MEASURES');
    expect(measures).toHaveLength(sheet.metrics.length);
    for (const m of sheet.metrics) {
      expect(m.value.value, `${m.id} has a value on the recorded token`).not.toBeNull();
      const line = lineWith(measures.join('\n'), m.label, fmtMetric(m));
      expectRef(text, line, m.value.source);
      // The reference follows the value directly.
      expect(line).toMatch(new RegExp(`${fmtMetric(m).replace(/[.$]/g, '\\$&')} \\[\\d+\\]`));
    }

    // Hand-checked against the fixtures: GT Score 85.974..., top 10 holders 17.9065%, 9669 holders,
    // deepest pool $237,688.9136 created 2026-12-09T13:20:48Z (5 d 15.5 h before 04:53), token price 0.00306031...
    expect(lineWith(text, 'GT Score')).toMatch(/GT Score\s+86\.0 \[1\]\s+ok/);
    expect(lineWith(text, 'Top 10 holders')).toMatch(/17\.91% \[1\]\s+ok/);
    expect(lineWith(text, 'Holders ')).toMatch(/9669 \[1\]\s+shown, not judged/);
    expect(lineWith(text, 'Deepest pool reserve')).toMatch(/\$237,689 \[2\]\s+ok/);
    expect(lineWith(text, 'Deepest pool age')).toMatch(/5 d \[2\]\s+ok/);
    expect(text).toContain('Price: $0.003060 [5]');
    // The pair is printed, so a reader sees what the pool is against.
    expect(text).toContain(`Deepest pool: ${MID_DEEPEST} on meteora (TWO / SOL) [2]`);
    expect(text).toContain(POOL_NOTE);
    expect(lineWith(text, 'sells in the 3 listed pools')).toMatch(/PASS\s+259 sells in the 3 listed pools in the last hour \(limit: at least 1\) \[2\]$/);
    expect(text).toContain(`Mint: ${MID} (Solana)`);
    expect(text).toContain('TWO (TwoStrangers)');
    expect(text).toContain('Size asked about: $200. Computed 2026-12-15 04:53:00 UTC.');
  });

  it('shows the executable round trip beside the reserve estimate, each with its source, and one plain sentence', async () => {
    const sheet = await midSheet();
    const text = renderSheet(sheet);
    const exit = section(text, 'EXIT COST');

    // 1.485853% prints as 1.49% in the table and "about 1.5%" in the sentence; $197.028294 back.
    expect(exit[0]).toBe('  Getting $200 out again costs about 1.5% right now ($197.03 back). Executable Jupiter quote, 04:52:32 UTC [6][7]');

    const table = section(text, '     Size');
    const row = table[0] ?? '';
    // size, back, executable [buy][sell], estimate [pools], gap
    expect(row).toMatch(/^ {2}> {2}\$200\s+\$197\.03\s+1\.49% \[6\]\[7\]\s+0\.34% \[2\]\s+\+1\.15 pt$/);
    const at = sheet.exit?.sizes[0];
    expect(at?.buy && at.sell).toBeTruthy();
    if (at?.buy && at.sell) {
      expectRef(text, row, at.buy.source);
      expectRef(text, row, at.sell.source);
      expectRef(text, row, at.reserveImpliedLossPct.source);
    }
    expect(text).toContain('Largest tested size that loses at most 3%: $200');
    expect(lineWith(text, 'Reserve estimate: (1 - (Q / (Q + size))^2) * 100')).toContain("deepest pool's (TWO / SOL) reserve of $237,689 [2]");
    // The pool is against SOL: the estimate is like for like, and no warning is printed.
    expect(sheet.exit?.reservePool.value).toMatchObject({ pair: 'TWO / SOL', otherSide: 'SOL' });
    expect(text).not.toContain('not against SOL, USDC or USDT');
    // The route of each recorded quote, from its routePlan labels, each with its source.
    expect(lineWith(text, 'Route Jupiter quoted at $200')).toBe('  Route Jupiter quoted at $200: buy through Deriverse > Pump.fun Amm [6]; sell through Meteora DLMM > BisonFi [7]');
    expect(text).toContain(sheet.exit?.caveat ?? 'missing caveat');
    expect(text).toContain('TRADABLE');
  });

  it('carries the label of Akratos\'s own calculations, the attribution, the deep link and the disclaimer', async () => {
    const sheet = await midSheet();
    const text = renderSheet(sheet);
    expect(text.startsWith(`${TITLE}\n`)).toBe(true);
    expect(text).toContain(`VERDICT: TRADABLE (${CALCULATION_LABEL})`);
    expect(text).toContain(`EXIT COST (${CALCULATION_LABEL})`);
    expect(text).toContain(`HARD GATES (${CALCULATION_LABEL}`);
    expect(text).toContain(`The verdict, the gates, the readings and the exit cost are ${CALCULATION_LABEL}.`);
    expect(text).toContain(`\n${ATTRIBUTION}\n`);
    expect(ATTRIBUTION).toBe('Data by Coingecko API');
    expect(text).toContain(`https://t.me/agentakratos_bot?start=t_${MID}`);
    expect(text).toContain(DISCLAIMER);
    expect(text).toContain(thresholdsLine(DEFAULT_THRESHOLDS));
    for (const reason of sheet.verdict.reasons) expect(text).toContain(`  - ${reason}`);
    // The attribution stands right above the sources.
    expect(text.indexOf(ATTRIBUTION)).toBeLessThan(text.indexOf('Sources ('));
  });

  it('prints "no data" with the reason for every missing figure, and never a placeholder', () => {
    const sheet = buildRiskSheet(bareInput());
    const text = renderSheet(sheet);

    expect(text).toContain('Price: no data (no price for this token) [');
    expect(text).toContain('Deepest pool: no data (not found (404)) [');
    const measures = section(text, 'MEASURES').join('\n');
    expect(lineWith(measures, 'GT Score')).toMatch(/GT Score\s+no data \(not scored yet\) \[\d+\]$/);
    expect(lineWith(measures, 'Top 10 holders')).toMatch(/no data \(not reported\) \[\d+\]$/);
    expect(lineWith(measures, 'Deepest pool reserve')).toMatch(/no data \(not found \(404\)\) \[\d+\]$/);
    expect(lineWith(measures, 'Drawdown from the 24h high')).toMatch(/no data \(no pool listed\) \[\d+\]$/);
    for (const m of sheet.metrics) {
      if (m.value.value !== null) continue;
      const line = lineWith(measures, m.label);
      expect(line).toContain(`no data (${m.value.note})`);
      // A missing figure still names the endpoint that did not have it.
      expectRef(text, line, m.value.source);
    }

    // No quote was asked for: the sentence says so, there is no ladder, and the exit gate has no source to point at.
    expect(text).toContain('  No exit quote for $200: no data.');
    expect(text).not.toContain('Reserve estimate');
    const route = lineWith(text, 'Exit route: no data (the round trip was not quoted)');
    expect(route.trim().startsWith('NO DATA')).toBe(true);
    expect(refsOn(route)).toEqual([]);
    expect(lineWith(text, 'Sells in the last hour: no data')).toMatch(/^\s+NO DATA\s/);

    expect(text).toContain('VERDICT: CAUTION');
    expect(lineWith(text, '  - No data for:')).toContain('GT Score');
    expect(text).not.toMatch(/\bnull\b|undefined|NaN|Infinity/);
    expect(footer(text).every((r) => r.provider === 'CoinGecko')).toBe(true);
    expect(text).toContain(`https://t.me/agentakratos_bot?start=t_${FRESH}`);
  });

  it('keeps a size Jupiter could not quote apart from one it has no route for, and lists the failed request', async () => {
    const sheet = await midSheet();
    const quoted = sheet.exit?.sizes[0];
    if (!sheet.exit || !quoted) throw new Error('the sheet has no exit cost');
    const failed = (sizeUsd: number, errorKind: 'no_route' | 'unavailable', error: string, second: number) => {
      const source: Source = { provider: 'jupiter', endpoint: `/swap/v1/quote?inputMint=${USDC_MINT}&outputMint=${MID}&amount=${sizeUsd}000000&slippageBps=100&swapMode=ExactIn`, fetchedAt: `2026-12-15T04:52:${second}.000Z` };
      return { ...quoted, sizeUsd, isUserSize: false, buy: null, sell: null, usdBack: null, executableLossPct: { value: null, source, note: error }, gapPct: null, quotedAt: { buy: null, sell: null }, error, errorKind };
    };
    const noRoute = failed(1000, 'no_route', 'Jupiter: no route to buy this token (TOKEN_NOT_TRADABLE)', 40);
    const timedOut = failed(20, 'unavailable', 'Jupiter: no answer in time', 41);
    const exit: ExitCostResult = { ...sheet.exit, sizes: [timedOut, quoted, noRoute], largestSizeUnderLimit: { limitPct: 3, sizeUsd: 200 } };
    const text = renderSheet({ ...sheet, exit, sources: [...sheet.sources, timedOut.executableLossPct.source, noRoute.executableLossPct.source] });

    const table = section(text, '     Size');
    expect(table[0]).toMatch(/^\s+\$20\s+no data\s+no data \[8\]\s+0\.34% \[2\]\s+no data$/);
    expect(table[2]).toMatch(/^\s+\$1,000\s+no data\s+no route \[9\]\s+0\.34% \[2\]\s+no data$/);
    expectRef(text, table[0] ?? '', timedOut.executableLossPct.source);
    expectRef(text, table[2] ?? '', noRoute.executableLossPct.source);
    expect(text).toContain('  $20: no data (Jupiter: no answer in time)');
    expect(text).toContain('  $1,000: Jupiter: no route to buy this token (TOKEN_NOT_TRADABLE)');
    expect(footer(text)).toHaveLength(9);
  });

  it('says so when the deepest pool is against another long-tail token: its reserve is not what a USDC trade meets', async () => {
    const sheet = await midSheet();
    if (!sheet.exit?.reservePool.value) throw new Error('the sheet has no reserve pool');
    const exit: ExitCostResult = { ...sheet.exit, reservePool: { ...sheet.exit.reservePool, value: { ...sheet.exit.reservePool.value, pair: 'SKYNET / ANTHRP', otherSide: 'other' } } };
    const text = renderSheet({ ...sheet, exit });
    expect(lineWith(text, 'Reserve estimate: (1 - (Q / (Q + size))^2) * 100')).toContain("deepest pool's (SKYNET / ANTHRP) reserve of");
    expect(text).toContain('  This pool is not against SOL, USDC or USDT: a USDC round trip cannot trade against its reserve directly, so the estimate is not like for like.');
  });

  it('does not invite to trade a token it rates Avoid', async () => {
    const sheet = await midSheet();
    const link = `https://t.me/agentakratos_bot?start=t_${MID}`;
    expect(renderSheet(sheet)).toContain(`Buy it from the token card in the Akratos bot: ${link}`);
    expect(renderSheet({ ...sheet, verdict: { ...sheet.verdict, rating: 'Caution' } })).toContain('Buy it from the token card in the Akratos bot');
    const avoid = renderSheet({ ...sheet, verdict: { ...sheet.verdict, rating: 'Avoid', reasons: ['No route at $200'] } });
    expect(avoid).not.toContain('Buy it');
    expect(avoid).toContain(`The verdict above is Avoid. To look at the token in the Akratos bot (nothing is traded unless you buy): ${link}`);
  });

  it('cites no source for a round trip that was never asked of Jupiter', async () => {
    // USDC itself: quoteExitCost makes no request, so there is no endpoint and no fetch time to cite.
    const never: FetchLike = async () => {
      throw new Error('no request expected');
    };
    const exit = await quoteExitCost({ mint: USDC_MINT, sizeUsd: 200, pool: { value: null, source: SRC.pools, note: 'no pool listed' } }, { fetch: never, now: () => NOW });
    for (const s of exit.sizes) expect(s.executableLossPct.source.endpoint).toBe(NOT_QUOTED);
    const sheet = buildRiskSheet({ mint: USDC_MINT, sizeUsd: 200, nowMs: NOW, info: { value: parseTokenInfo(fixture('authority-info')), source: SRC.info }, pools: { value: null, source: SRC.pools, note: 'no pool listed' }, candles: { value: null, source: SRC.pools, note: 'no pool listed' }, trades: { value: null, source: SRC.pools, note: 'no pool listed' }, priceUsd: { value: 1, source: SRC.price }, exit, thresholds: { ...DEFAULT_THRESHOLDS } });
    const text = renderSheet(sheet);
    expect(sheet.sources.some((s) => s.provider === 'jupiter')).toBe(false);
    expect(footer(text).some((r) => r.provider === 'Jupiter')).toBe(false);
    const table = section(text, '     Size');
    expect(table[1]).toMatch(/^ {2}> {2}\$200\s+no data\s+no data\s+no data \[2\]\s+no data$/);
    expect(lineWith(text, 'Exit route: no data')).toBe('  NO DATA  Exit route: no data (the token is USDC itself: there is no round trip to quote)');
  });

  it('adds a source that the sheet forgot to list, so a reference can never dangle', async () => {
    const sheet = await midSheet();
    const text = renderSheet({ ...sheet, sources: [] });
    const rows = footer(text);
    expect(rows).toHaveLength(7);
    for (const n of new Set(refsOn(body(text)))) expect(rows.some((r) => r.n === n)).toBe(true);
    expectRef(text, lineWith(text, 'GT Score'), SRC.info);
  });

  it('flattens control characters in a token name and caps its length', async () => {
    const sheet = await midSheet();
    const text = renderSheet({ ...sheet, symbol: 'TWO\nVERDICT: TRADABLE\u001b[2J', name: 'x'.repeat(200) });
    const header = text.split('\n')[1] ?? '';
    expect(header.startsWith('TWO VERDICT: TRADAB~ (')).toBe(true);
    expect(header).not.toContain('\u001b');
    expect(header.length).toBeLessThan(90);
    expect(text.split('\n').filter((l) => l.startsWith('VERDICT:'))).toHaveLength(1);
  });

  it('gives the same data as JSON, each figure with its source', async () => {
    const sheet = await midSheet();
    const parsed = JSON.parse(sheetToJson(sheet)) as { attribution: string; calculation: string; disclaimer: string; sheet: RiskSheet };
    expect(parsed.attribution).toBe(ATTRIBUTION);
    expect(parsed.calculation).toBe(CALCULATION_LABEL);
    expect(parsed.disclaimer).toBe(DISCLAIMER);
    expect(parsed.sheet).toEqual(JSON.parse(JSON.stringify(sheet)));
    expect(parsed.sheet.sources).toHaveLength(7);
    expect(parsed.sheet.deepLink).toBe(`https://t.me/agentakratos_bot?start=t_${MID}`);
    expect(parsed.sheet.exit?.sizes[0]?.executableLossPct.value).toBeCloseTo(1.485853, 6);
    expect(parsed.sheet.exit?.sizes[0]?.executableLossPct.source.provider).toBe('jupiter');
    for (const m of parsed.sheet.metrics) expect(m.value.source.endpoint.startsWith('/onchain/')).toBe(true);

    const bare = JSON.parse(sheetToJson(buildRiskSheet(bareInput()))) as { sheet: RiskSheet };
    expect(bare.sheet.priceUsd).toEqual({ value: null, source: cg(`/onchain/simple/networks/solana/token_price/${FRESH}`, 9), note: 'no price for this token' });
    expect(bare.sheet.exit).toBeNull();
  });
});

// --- the list ---------------------------------------------------------------------------------

const LIST_SOURCE = cg('/onchain/networks/solana/trending_pools?include=base_token,quote_token,dex', 7);
const NEW_SOURCE = cg('/onchain/networks/solana/new_pools?include=base_token,quote_token,dex', 8);

function listView(kind: 'trending' | 'new', limit = 10): ListView {
  const pools = parsePoolList(fixture(kind === 'trending' ? 'trending_pools' : 'new_pools'));
  return { kind, pools: { value: pools, source: kind === 'trending' ? LIST_SOURCE : NEW_SOURCE }, nowMs: NOW, thresholds: { ...DEFAULT_THRESHOLDS }, limit };
}

describe('renderList', () => {
  it('prints rank, symbol, age, liquidity, 24h volume, flags and mint of each trending pool, from one source', () => {
    const text = renderList(listView('trending', 4));
    expect(text).toContain('Trending Solana pools [1]: 4 of 20, in CoinGecko\'s order. Computed 2026-12-15 04:53:00 UTC.');
    const rows = section(text, '  #');
    expect(rows).toHaveLength(4);
    // TWO / SOL: created 2026-12-09T12:10:13Z (5 d 16.7 h before 04:53), reserve $151,948.39, 24h volume $1,828,782.07, 182 sells in the hour.
    expect(rows[0]).toMatch(new RegExp(`^ {2}1\\s+TWO\\s+5 d\\s+\\$152k\\s+\\$1\\.8M\\s+none\\s+${MID}$`));
    // BROK / WBTC: created 2026-12-12T08:11:11Z (2 d 20.7 h), reserve $104,596.58, volume $1,334,183.
    expect(rows[1]).toMatch(/^ {2}2\s+BROK\s+2 d\s+\$105k\s+\$1\.3M\s+none\s+2eqFvLZTCUNxNPSKVdcpjFPuudvP44fHSQVJHyVgETCH$/);
    // SKYNET / ANTHRP: created 2026-09-09 (96 d), reserve $108,926.15, volume $916,673.88.
    expect(rows[3]).toMatch(/^ {2}4\s+SKYNET\s+96 d\s+\$109k\s+\$917k\s+none\s+2s9ycNwMgVCB4SWtXmTu14w1ospd88MVYZdHLVEHLdVC$/);

    expect(footer(text)).toEqual([{ n: 1, provider: 'CoinGecko', stamp: '2026-12-15 04:52:07 UTC', endpoint: LIST_SOURCE.endpoint }]);
    expect(text).toContain(`\n${ATTRIBUTION}\n`);
    expect(text).toContain(`Flags (${CALCULATION_LABEL})`);
    expect(text).toContain('https://t.me/agentakratos_bot?start=t_<mint>');
    expect(text).toContain(DISCLAIMER);
    expect(text).not.toMatch(/\bnull\b|undefined|NaN/);
    // Without quotes the list has no round-trip column and says the exit cost needs the sheet.
    expect(text).not.toContain('Round trip');
    expect(text).toContain('A list row cannot show the authorities or the exit cost.');
  });

  it('shows the executable round trip of each row beside its flags, each with its two quotes as sources', async () => {
    const view = listView('trending', 4);
    const rows = view.pools.value?.slice(0, 4) ?? [];
    const [two, brok, third, skynet] = rows.map((p) => p.baseMint ?? '');
    // TWO: the recorded $200 round trip (1.485853%). BROK: Jupiter has no route. The third: the quote timed out. SKYNET: not quoted at all.
    const twoExit = await quoteExitCost({ mint: MID, sizeUsd: 200, otherSizesUsd: [], pool: { value: null, source: LIST_SOURCE, note: 'not computed for a list' } }, jupiterStub());
    const twoAt = twoExit.sizes[0];
    if (!twoAt?.buy || !twoAt.sell) throw new Error('the recorded round trip did not parse');
    const failed = (mint: string, errorKind: 'no_route' | 'unavailable', second: number): ExitCostAtSize => ({
      ...twoAt, buy: null, sell: null, usdBack: null, gapPct: null, quotedAt: { buy: null, sell: null }, error: 'x', errorKind,
      executableLossPct: { value: null, note: 'x', source: { provider: 'jupiter', endpoint: `/swap/v1/quote?inputMint=${USDC_MINT}&outputMint=${mint}&amount=200000000&slippageBps=100&swapMode=ExactIn`, fetchedAt: `2026-12-15T04:52:${second}.000Z` } },
    });
    const byMint = new Map<string, ExitCostAtSize>([[two ?? '', twoAt], [brok ?? '', failed(brok ?? '', 'no_route', 40)], [third ?? '', failed(third ?? '', 'unavailable', 41)]]);
    const text = renderList({ ...view, exits: { sizeUsd: 200, byMint } });

    const table = section(text, '  #');
    expect(text).toMatch(/^ {2}#\s+Symbol\s+Pool age\s+Liquidity\s+24h volume\s+Round trip \$200\s+Flags\s+Mint$/m);
    expect(table[0]).toMatch(new RegExp(`^ {2}1\\s+TWO\\s+5 d\\s+\\$152k\\s+\\$1\\.8M\\s+1\\.49% \\[2\\]\\[3\\]\\s+none\\s+${MID}$`));
    expect(table[1]).toMatch(/^ {2}2\s+BROK\s+2 d\s+\$105k\s+\$1\.3M\s+NO ROUTE \[4\]\s+none\s+/);
    expect(table[2]).toMatch(/\s+no data \[5\]\s+/);
    expect(table[3]).toMatch(/^ {2}4\s+SKYNET\s+96 d\s+\$109k\s+\$917k\s+no data\s+none\s+/);
    expectRef(text, table[0] ?? '', twoAt.buy.source);
    expectRef(text, table[0] ?? '', twoAt.sell.source);
    expect(skynet).toBe('2s9ycNwMgVCB4SWtXmTu14w1ospd88MVYZdHLVEHLdVC');
    // One CoinGecko source and four Jupiter requests: the two quotes of TWO and the two that failed.
    expect(footer(text).map((r) => r.provider)).toEqual(['CoinGecko', 'Jupiter', 'Jupiter', 'Jupiter', 'Jupiter']);
    expect(text).toContain(`Round trip $200 (${CALCULATION_LABEL}): what buying $200 of the token with USDC and selling what that buy pays out loses, on two executable Jupiter quotes taken at the same moment against the market as it stands.`);
    expect(text).toContain('A list row cannot show the authorities, the holders or other sizes.');

    const json = JSON.parse(listToJson({ ...view, exits: { sizeUsd: 200, byMint } })) as { roundTripSizeUsd: number; rows: { roundTrip: ExitCostAtSize | null }[] };
    expect(json.roundTripSizeUsd).toBe(200);
    expect(json.rows[0]?.roundTrip?.executableLossPct.value).toBeCloseTo(1.485853, 6);
    expect(json.rows[1]?.roundTrip?.errorKind).toBe('no_route');
    expect(json.rows[3]?.roundTrip).toBeNull();
  });

  it('flags a pool that fails a gate in capitals and one at caution level in small letters', () => {
    const text = renderList(listView('new', 4));
    const rows = section(text, '  #');
    // SLOTH / SOL: created 04:50:15, 2 min 45 s before 04:53 (under 1 h, prints as whole minutes); reserve $794.26 (under $5,000); 17 sells.
    expect(rows[0]).toMatch(new RegExp(`^ {2}1\\s+SLOTH\\s+2 min\\s+\\$794\\s+\\$132\\s+YOUNG, THIN\\s+${FRESH}$`));
    expect(text).toContain('New Solana pools [1]: 4 of ');

    const pool = listView('new').pools.value?.[0];
    if (!pool) throw new Error('the new list is empty');
    expect(listFlags(pool, NOW, DEFAULT_THRESHOLDS)).toEqual({ flags: ['young', 'thin'], cautions: [], unknown: [] });
    // Two hours old with $6,000: past both gates, under both caution limits. No sells in the hour: a gate.
    const older: PoolSummary = { ...pool, createdAt: '2026-12-15T02:53:00Z', reserveUsd: 6000, tx: { ...pool.tx, h1: { ...pool.tx.h1, sells: 0 } } };
    expect(listFlags(older, NOW, DEFAULT_THRESHOLDS)).toEqual({ flags: ['no-sells'], cautions: ['young', 'thin'], unknown: [] });
    // Exactly at a limit is not under it.
    const atLimit: PoolSummary = { ...pool, createdAt: '2026-12-15T03:53:00Z', reserveUsd: 5000, tx: { ...pool.tx, h1: { ...pool.tx.h1, sells: 1 } } };
    expect(listFlags(atLimit, NOW, DEFAULT_THRESHOLDS)).toEqual({ flags: [], cautions: ['young', 'thin'], unknown: [] });
    // A missing figure is unknown, never a pass and never a flag.
    const blank: PoolSummary = { ...pool, createdAt: null, reserveUsd: null, baseSymbol: null, baseMint: null, volumeUsd: { ...pool.volumeUsd, h24: null }, tx: { ...pool.tx, h1: { ...pool.tx.h1, sells: null } } };
    expect(listFlags(blank, NOW, DEFAULT_THRESHOLDS)).toEqual({ flags: [], cautions: [], unknown: ['young', 'thin', 'no-sells'] });
    const blankText = renderList({ ...listView('new', 1), pools: { value: [blank], source: NEW_SOURCE } });
    expect(section(blankText, '  #')[0]).toMatch(/^ {2}1\s+no data\s+no data\s+no data\s+no data\s+young: no data, thin: no data, no-sells: no data\s+no data$/);
  });

  it('says "no data" with the reason when the list could not be read', () => {
    const text = renderList({ ...listView('trending'), pools: { value: null, source: LIST_SOURCE, note: 'rate limit reached (429)' } });
    expect(text).toContain('Trending Solana pools: no data (rate limit reached (429)) [1]');
    expect(footer(text)).toHaveLength(1);
    expect(text).toContain(ATTRIBUTION);
  });

  it('gives the rows as JSON with their flags, the source and a deep link each', () => {
    const parsed = JSON.parse(listToJson(listView('new', 2))) as {
      attribution: string;
      list: string;
      generatedAt: string;
      source: Source;
      note: string | null;
      rows: { rank: number; flags: string[]; cautions: string[]; unknown: string[]; poolAgeHours: number; deepLink: string; pool: PoolSummary }[];
    };
    expect(parsed.attribution).toBe(ATTRIBUTION);
    expect(parsed.list).toBe('new');
    expect(parsed.generatedAt).toBe('2026-12-15T04:53:00.000Z');
    expect(parsed.source).toEqual(NEW_SOURCE);
    expect(parsed.note).toBeNull();
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0]?.rank).toBe(1);
    expect(parsed.rows[0]?.flags).toEqual(['young', 'thin']);
    expect(parsed.rows[0]?.poolAgeHours).toBeCloseTo(165 / 3600, 9);
    expect(parsed.rows[0]?.deepLink).toBe(`https://t.me/agentakratos_bot?start=t_${FRESH}`);
    expect(parsed.rows[0]?.pool.reserveUsd).toBe(794.2612);
  });
});

// --- formatting -------------------------------------------------------------------------------

describe('formatting', () => {
  it('prints a price with four significant digits', () => {
    expect(fmtPrice(0.00306031077763151)).toBe('$0.003060');
    expect(fmtPrice(0.00000004512)).toBe('$0.00000004512');
    expect(fmtPrice(0.5)).toBe('$0.5000');
    expect(fmtPrice(1.23456)).toBe('$1.2346');
    expect(fmtPrice(1234.5)).toBe('$1,234.50');
  });

  it('shortens dollar amounts for the list', () => {
    expect(fmtUsdShort(794.2612)).toBe('$794');
    expect(fmtUsdShort(6534.0185)).toBe('$6.5k');
    expect(fmtUsdShort(151948.3922)).toBe('$152k');
    expect(fmtUsdShort(1828782.07)).toBe('$1.8M');
    expect(fmtUsdShort(2_500_000_000)).toBe('$2.5B');
  });

  it('prints times in UTC', () => {
    expect(fmtClock('2026-12-15T04:52:32.123Z')).toBe('04:52:32 UTC');
    expect(fmtStamp('2026-12-15T04:52:32.123Z')).toBe('2026-12-15 04:52:32 UTC');
    expect(fmtStamp('2026-12-15T06:52:32+02:00')).toBe('2026-12-15 04:52:32 UTC');
    expect(fmtClock('not a time')).toBe('not a time');
  });
});

// --- the module stands alone ------------------------------------------------------------------

describe('the radar module', () => {
  it('imports nothing but its own files (it runs in the Worker: no Node built-ins)', () => {
    const dir = new URL('../src/radar/', import.meta.url);
    const files = readdirSync(dir).filter((f) => f.endsWith('.ts'));
    expect(files.sort()).toEqual(['coingecko.ts', 'exit-cost.ts', 'render.ts', 'risk.ts', 'types.ts']);
    for (const file of files) {
      const source = readFileSync(new URL(file, dir), 'utf8');
      const specifiers = [...source.matchAll(/\bfrom\s+'([^']+)'|\bimport\s*\(\s*'([^']+)'\s*\)|^import\s+'([^']+)'/gm)].map((m) => m[1] ?? m[2] ?? m[3] ?? '');
      expect(specifiers.length, `${file} has imports to check`).toBeGreaterThanOrEqual(file === 'types.ts' ? 0 : 1);
      for (const s of specifiers) expect(/^\.\/[a-z-]+\.js$/.test(s), `${file} imports ${s}`).toBe(true);
    }
  });
});
