// Exit Radar's risk engine (src/radar/risk.ts): gates, metrics, verdict and sentence on responses
// recorded from the live API (test/fixtures/radar, see its README). Every expected number is worked
// out by hand from the fixture values in the comment beside it. Pure functions: no fetch at all.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseOhlcv, parseTokenInfo, parseTokenPools, parseTokenPrice, parseTrades } from '../src/radar/coingecko.js';
import {
  buildRiskSheet,
  candlesLast24h,
  collectSources,
  computeMetrics,
  decideVerdict,
  deepestPool,
  drawdownPct,
  evaluateGates,
  exitSentence,
  fmtAge,
  fmtPct,
  fmtUsd,
  otherSideOf,
  poolAgeHours,
  rangePct,
  sellsLastHour,
  tradeBalance,
  tradeSideFor,
  tradedLast24h,
} from '../src/radar/risk.js';
import {
  ATTRIBUTION,
  CALCULATION_LABEL,
  DEFAULT_THRESHOLDS,
  USDC_MINT,
  type Candle,
  type ExitCostAtSize,
  type ExitCostResult,
  type ExitQuote,
  type GateId,
  type GateResult,
  type MetricId,
  type RiskInput,
  type RiskMetric,
  type Source,
  type Trade,
} from '../src/radar/types.js';

const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`./fixtures/radar/${name}.json`, import.meta.url), 'utf8'));

const MINTS = {
  deep: 'GJAFwWjJ3vnTsrQVabjBVK2TYB1YtRCQXRDfDgUnpump', // ACT
  mid: '7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump', // TWO
  thin: '7xTMhnKVyUBWQQbQRPBKiZNQ8NfpBwYCgSGiXD4Tpump', // Inscribe
} as const;
type Token = keyof typeof MINTS;
// ANTHRP: the quote token of its two deepest listed pools (fixtures quote-*.json).
const QUOTE_MINT = 'Pren1FvFX6J3E4kXhJuCiAD5aDmGEb7qJRncwA8Lkhw';
const QUOTE_POOL = '2HmUEB8WXgoC797RPh97the6tnJcpp7kHxpQjZRFTdkv'; // ANT / ANTHRP
const QUOTE_BASE_POOL = 'EZyszDEx1LZDt7TsSFV8xdPi49sDKC3mdfv2MVMEQLtU'; // ANTHRP / SOL

// The fixtures were recorded between 04:50 and 04:53 UTC; the sheet is computed for 04:53:00.
const NOW = Date.parse('2026-12-15T04:53:00Z');
const AT = '2026-12-15T04:52:00.000Z';
const src = (endpoint: string): Source => ({ provider: 'coingecko', endpoint, fetchedAt: AT });

// --- a hand-built exit cost -------------------------------------------------------------------

const JUP: Source = { provider: 'jupiter', endpoint: '/swap/v1/quote?inputMint=a&outputMint=b&amount=1&slippageBps=100&swapMode=ExactIn', fetchedAt: '2026-12-15T04:52:30.000Z' };

function quotedSize(sizeUsd: number, lossPct: number, isUserSize: boolean): ExitCostAtSize {
  const quote = (leg: 'buy' | 'sell'): ExitQuote => ({ leg, inputMint: 'a', outputMint: 'b', inAmount: '1', outAmount: '1', priceImpactPct: null, route: [], slot: null, source: JUP });
  return {
    sizeUsd,
    isUserSize,
    buy: quote('buy'),
    sell: quote('sell'),
    usdBack: sizeUsd * (1 - lossPct / 100),
    executableLossPct: { value: lossPct, source: JUP },
    reserveImpliedLossPct: { value: null, source: JUP, note: 'not used here' },
    gapPct: null,
    quotedAt: { buy: JUP.fetchedAt, sell: JUP.fetchedAt },
    error: null,
    errorKind: null,
  };
}

function failedSize(sizeUsd: number, errorKind: 'no_route' | 'unavailable', error: string): ExitCostAtSize {
  return {
    ...quotedSize(sizeUsd, 0, true),
    buy: null,
    sell: null,
    usdBack: null,
    executableLossPct: { value: null, source: JUP, note: error },
    quotedAt: { buy: null, sell: null },
    error,
    errorKind,
  };
}

function exitOf(mint: string, ...sizes: ExitCostAtSize[]): ExitCostResult {
  return {
    mint,
    quoteMint: USDC_MINT,
    sizes,
    reservePool: { value: null, source: JUP, note: 'not used here' },
    largestSizeUnderLimit: { limitPct: 3, sizeUsd: null },
    label: CALCULATION_LABEL,
    caveat: 'test',
  };
}

/** A $200 round trip that loses `lossPct`. */
const exitAt = (mint: string, lossPct: number): ExitCostResult => exitOf(mint, quotedSize(200, lossPct, true));

// --- inputs from the fixtures -----------------------------------------------------------------

/**
 * The recorded token, with a $200 round trip that loses `lossPct` (null: not quoted).
 * Note: the recorded candles and trades of `mid` are of its first-listed pool, not its deepest (see
 * the fixtures' README); the engine takes whatever candles and trades it is given.
 */
function input(token: Token, lossPct: number | null = 1.485853): RiskInput {
  const mint = MINTS[token];
  return {
    mint,
    sizeUsd: 200,
    nowMs: NOW,
    info: { value: parseTokenInfo(fixture(`${token}-info`)), source: src(`/onchain/networks/solana/tokens/${mint}/info`) },
    pools: { value: parseTokenPools(fixture(`${token}-token`)), source: src(`/onchain/networks/solana/tokens/${mint}?include=top_pools`) },
    candles: { value: parseOhlcv(fixture(`${token}-ohlcv`)), source: src('/onchain/networks/solana/pools/<pool>/ohlcv/hour?limit=24') },
    trades: { value: parseTrades(fixture(`${token}-trades`)), source: src('/onchain/networks/solana/pools/<pool>/trades') },
    priceUsd: { value: parseTokenPrice(fixture(`${token}-price`), mint), source: src(`/onchain/simple/networks/solana/token_price/${mint}`) },
    exit: lossPct === null ? null : exitAt(mint, lossPct),
    thresholds: { ...DEFAULT_THRESHOLDS },
  };
}

const gate = (list: GateResult[], id: GateId): GateResult => {
  const g = list.find((x) => x.id === id);
  if (!g) throw new Error(`no gate ${id}`);
  return g;
};
const metricOf = (list: RiskMetric[], id: MetricId): RiskMetric => {
  const m = list.find((x) => x.id === id);
  if (!m) throw new Error(`no metric ${id}`);
  return m;
};

// ------------------------------------------------------------------------------------------------

describe('deepestPool', () => {
  it('takes the largest reserve, not the first listed', () => {
    // TWO's pools as listed: $151,851.6537 (PumpSwap), $237,688.9136 (Meteora), $6,534.0185.
    const pools = parseTokenPools(fixture('mid-token')).pools;
    expect(pools.map((p) => p.reserveUsd)).toEqual([151851.6537, 237688.9136, 6534.0185]);
    expect(deepestPool(pools)!.address).toBe('cC5kYKLWpD1nmCwvb8YGtZjqNuyAbe58b8HeuZiAuJV');
  });

  it('falls back to the first listed pool when none has a reserve, and to null when there is none', () => {
    const pools = parseTokenPools(fixture('mid-token')).pools.map((p) => ({ ...p, reserveUsd: null }));
    expect(deepestPool(pools)!.address).toBe('HdngvFTYVLFETcmv5ND3G3upH4yNR5r6NLyFUJtYD5mo');
    expect(deepestPool(pools, MINTS.mid)!.address).toBe('HdngvFTYVLFETcmv5ND3G3upH4yNR5r6NLyFUJtYD5mo');
    expect(deepestPool([])).toBeNull();
    expect(deepestPool([], MINTS.mid)).toBeNull();
  });

  it('prefers a pool where the token is the base token over a deeper one where it is the quote token', () => {
    // ANTHRP's pools as listed: ANT / ANTHRP $256,105.1422 and SKYNET / ANTHRP $92,032.0104 (ANTHRP is
    // the quote token of both), ANTHRP / SOL $38,832.6364 (ANTHRP is the base token). All three traded.
    const pools = parseTokenPools(fixture('quote-token')).pools;
    expect(pools.map((p) => [p.name, p.reserveUsd, p.baseMint === QUOTE_MINT])).toEqual([
      ['ANT / ANTHRP', 256105.1422, false],
      ['SKYNET / ANTHRP', 92032.0104, false],
      ['ANTHRP / SOL', 38832.6364, true],
    ]);
    expect(deepestPool(pools, QUOTE_MINT)!.address).toBe(QUOTE_BASE_POOL);
    // Without the mint there is no such preference: the largest reserve.
    expect(deepestPool(pools)!.address).toBe(QUOTE_POOL);
    // With no pool where it is the base token, the deepest traded pool is taken.
    expect(deepestPool(pools.slice(0, 2), QUOTE_MINT)!.address).toBe(QUOTE_POOL);
  });

  it('does not take a pool nobody traded in 24 hours, however large its reserve reads', () => {
    const pools = parseTokenPools(fixture('mid-token')).pools;
    const idle = { ...pools[2]!, address: 'idle', reserveUsd: 1_613_211_826, tx: { ...pools[2]!.tx, h24: { buys: 0, sells: 0, buyers: 0, sellers: 0 } }, volumeUsd: { ...pools[2]!.volumeUsd, h24: 0 } };
    expect(tradedLast24h(idle)).toBe(false);
    expect(tradedLast24h(pools[2]!)).toBe(true);
    expect(deepestPool([idle, ...pools], MINTS.mid)!.address).toBe('cC5kYKLWpD1nmCwvb8YGtZjqNuyAbe58b8HeuZiAuJV');
    expect(deepestPool([idle, ...pools])!.address).toBe('cC5kYKLWpD1nmCwvb8YGtZjqNuyAbe58b8HeuZiAuJV');
    // Volume without a trade count still counts as traded; an idle pool is taken only when it is all there is.
    expect(tradedLast24h({ ...idle, volumeUsd: { ...idle.volumeUsd, h24: 12 } })).toBe(true);
    expect(deepestPool([idle], MINTS.mid)!.address).toBe('idle');
  });

  it('names what stands on the other side of the token in a pool', () => {
    const pools = parseTokenPools(fixture('quote-token')).pools;
    expect(otherSideOf(pools[2]!, QUOTE_MINT)).toBe('SOL'); // ANTHRP / SOL
    expect(otherSideOf(pools[0]!, QUOTE_MINT)).toBe('other'); // ANT / ANTHRP
    expect(otherSideOf(pools[0]!, MINTS.mid)).toBeNull(); // TWO is not in that pool
    expect(otherSideOf({ ...pools[2]!, quoteMint: USDC_MINT }, QUOTE_MINT)).toBe('USDC');
    expect(otherSideOf({ ...pools[2]!, quoteMint: null }, QUOTE_MINT)).toBeNull();
  });
});

describe('candle and trade arithmetic', () => {
  const candle = (time: number, high: number, low: number, close: number): Candle => ({ time, open: close, high, low, close, volumeUsd: 1 });

  it('drawdown is from the highest high to the last close; range is from the lowest low to the highest high', () => {
    const candles = [candle(1, 10, 4, 9), candle(2, 8, 5, 6)];
    // Highest high 10, last close 6: (10 - 6) / 10 = 40%.
    expect(drawdownPct(candles)).toBe(40);
    // Highest high 10, lowest low 4: (10 - 4) / 4 = 150%.
    expect(rangePct(candles)).toBe(150);
    // A close at the high is no drawdown.
    expect(drawdownPct([candle(1, 10, 4, 10)])).toBe(0);
    expect(drawdownPct([])).toBeNull();
    expect(rangePct([])).toBeNull();
  });

  it('keeps only candles that started within the last 24 hours', () => {
    const nowSec = NOW / 1000;
    const candles = [candle(nowSec - 86_401, 1, 1, 1), candle(nowSec - 86_400, 1, 1, 1), candle(nowSec - 3_600, 1, 1, 1), candle(nowSec + 60, 1, 1, 1)];
    expect(candlesLast24h(candles, NOW).map((c) => c.time)).toEqual([nowSec - 86_400, nowSec - 3_600]);
  });

  it('balances buys and sells by count and by USD volume', () => {
    const trade = (side: Trade['side'], volumeUsd: number | null, time: string | null): Trade => ({
      txHash: null, time, side, volumeUsd, fromMint: null, toMint: null, fromAmount: null, toAmount: null, trader: null, anomalous: null,
    });
    const b = tradeBalance([
      trade('buy', 30, '2026-12-15T04:50:00Z'),
      trade('sell', 50, '2026-12-15T04:45:00Z'),
      trade('buy', 20, '2026-12-15T04:40:00Z'),
      trade(null, 999, '2026-12-15T01:00:00Z'), // no side: left out
      trade('sell', null, '2026-12-15T01:00:00Z'), // no volume: left out
    ]);
    // Buys 30 + 20 = 50, sells 50: 50 / 100 = 50%. Counted trades span 04:40 to 04:50 = 10 minutes.
    expect(b).toEqual({ count: 3, buys: 2, sells: 1, buyVolumeUsd: 50, sellVolumeUsd: 50, sellVolumeSharePct: 50, spanMinutes: 10 });
    expect(tradeBalance([]).sellVolumeSharePct).toBeNull();
    expect(tradeBalance([]).spanMinutes).toBeNull();
  });

  it('takes the side of a trade from the token paid in, not from the pool\'s base token', () => {
    const trade = (side: Trade['side'], fromMint: string | null, toMint: string | null): Trade => ({
      txHash: null, time: null, side, volumeUsd: 1, fromMint, toMint, fromAmount: null, toAmount: null, trader: null, anomalous: null,
    });
    // CoinGecko's kind is "buy" (the base token was bought) and the trader paid in our token: for us a sell.
    expect(tradeSideFor(trade('buy', 'ours', 'base'), 'ours', false)).toBe('sell');
    expect(tradeSideFor(trade('sell', 'base', 'ours'), 'ours', false)).toBe('buy');
    // Our token is the base token: the same answer as CoinGecko's kind.
    expect(tradeSideFor(trade('sell', 'ours', 'quote'), 'ours', true)).toBe('sell');
    expect(tradeSideFor(trade('buy', 'quote', 'ours'), 'ours', true)).toBe('buy');
    // A trade that does not involve the token, or names it on both sides, has no side.
    expect(tradeSideFor(trade('buy', 'a', 'b'), 'ours', true)).toBeNull();
    expect(tradeSideFor(trade('buy', 'ours', 'ours'), 'ours', true)).toBeNull();
    // No tokens named: CoinGecko's kind, and only when the token is the pool's base token.
    expect(tradeSideFor(trade('sell', null, 'x'), 'ours', true)).toBe('sell');
    expect(tradeSideFor(trade('sell', null, null), 'ours', false)).toBeNull();
  });

  it('recorded trades of a pool where the token is the quote token: 59 of 60 are sells of it', () => {
    // 60 recorded trades of ANT / ANTHRP. CoinGecko's kind says 59 buys (of ANT) and 1 sell; the 59 pay
    // ANTHRP in (from_token_address), so for ANTHRP they are sells.
    // Volume paid in ANTHRP $5,406.008192, the one trade the other way $4.807198:
    // 5406.008192 / (5406.008192 + 4.807198) = 5406.008192 / 5410.815390 = 99.91116%.
    const trades = parseTrades(fixture('quote-trades'));
    const byKind = tradeBalance(trades);
    expect([byKind.buys, byKind.sells]).toEqual([59, 1]);
    expect(byKind.sellVolumeSharePct).toBeCloseTo(0.08884, 4);
    const ofToken = tradeBalance(trades, { mint: QUOTE_MINT, mintIsBase: false });
    expect([ofToken.buys, ofToken.sells]).toEqual([1, 59]);
    expect(ofToken.sellVolumeUsd).toBeCloseTo(5406.008192, 5);
    expect(ofToken.buyVolumeUsd).toBeCloseTo(4.807198, 5);
    expect(ofToken.sellVolumeSharePct).toBeCloseTo(99.91116, 4);
    // Newest 05:46:15, oldest 04:50:02: 56 min 13 s.
    expect(ofToken.spanMinutes).toBeCloseTo(56 + 13 / 60, 6);
  });
});

describe('formatting', () => {
  it('prints dollars, percents and ages', () => {
    expect(fmtUsd(200)).toBe('$200');
    expect(fmtUsd(198.824017)).toBe('$198.82');
    expect(fmtUsd(0.5)).toBe('$0.50');
    expect(fmtUsd(6456.7855)).toBe('$6,457');
    expect(fmtUsd(237688.9136)).toBe('$237,689');
    expect(fmtPct(1.485853)).toBe('1.49%');
    expect(fmtAge(16.668)).toBe('16.7 h');
    expect(fmtAge(0.5)).toBe('30 min');
    expect(fmtAge(165 / 3600)).toBe('2 min'); // 2 min 45 s: whole minutes, rounded down
    expect(fmtAge(1)).toBe('1.0 h');
    expect(fmtAge(135.5367)).toBe('5 d'); // 135.5 / 24 = 5.6: five whole days
  });
});

describe('evaluateGates', () => {
  it('passes all six on the recorded mid token, each with its figure and source', () => {
    const inp = input('mid');
    const gates = evaluateGates(inp);
    expect(gates.map((g) => g.id)).toEqual(['freeze_authority', 'mint_authority', 'pool_age', 'liquidity_floor', 'no_sells', 'no_exit_route']);
    expect(gates.map((g) => g.status)).toEqual(['pass', 'pass', 'pass', 'pass', 'pass', 'pass']);

    expect(gate(gates, 'freeze_authority').observed).toEqual({ value: 'no', source: inp.info.source });
    expect(gate(gates, 'mint_authority').observed).toEqual({ value: 'no', source: inp.info.source });
    // Deepest pool created 2026-12-09T13:20:48Z; to 2026-12-15T04:53:00Z is 5 d 15 h 32 min 12 s
    // = 120 + 15 + 32/60 + 12/3600 = 135.536667 h.
    expect(gate(gates, 'pool_age').observed.value).toBeCloseTo(135.536667, 5);
    expect(gate(gates, 'pool_age').observed.source).toBe(inp.pools.source);
    expect(gate(gates, 'pool_age').detail).toBe('Deepest pool is 5 d old (limit: at least 1 h)');
    expect(gate(gates, 'liquidity_floor').observed.value).toBe(237688.9136);
    expect(gate(gates, 'liquidity_floor').detail).toBe('Deepest pool holds $237,689 (limit: at least $5,000 in the deepest pool)');
    // transactions.h1.sells of the three listed pools: 183 + 23 + 53 = 259.
    expect(gate(gates, 'no_sells').observed.value).toBe(259);
    expect(gate(gates, 'no_sells').observed.source).toBe(inp.pools.source);
    expect(gate(gates, 'no_sells').detail).toBe('259 sells in the 3 listed pools in the last hour (limit: at least 1)');
    expect(gate(gates, 'no_exit_route').observed).toEqual({ value: true, source: JUP });
  });

  it('freeze and mint authority: fail when CoinGecko reports "yes"', () => {
    // USDC's recorded info has both authorities "yes".
    const inp = input('mid');
    inp.info.value = parseTokenInfo(fixture('authority-info'));
    const gates = evaluateGates(inp);
    expect(gate(gates, 'freeze_authority').status).toBe('fail');
    expect(gate(gates, 'freeze_authority').observed.value).toBe('yes');
    expect(gate(gates, 'freeze_authority').detail).toBe('Freeze authority is set: token accounts can be frozen, so a holder can be stopped from selling');
    expect(gate(gates, 'mint_authority').status).toBe('fail');
    expect(gate(gates, 'mint_authority').detail).toBe('Mint authority is set: more supply can still be minted');
  });

  it('freeze and mint authority: no data when the field is neither "yes" nor "no", or the read failed', () => {
    const odd = input('mid');
    odd.info.value!.freezeAuthority = { reported: 'unknown', flag: null };
    odd.info.value!.mintAuthority = { reported: null, flag: null };
    const a = evaluateGates(odd);
    expect(gate(a, 'freeze_authority').status).toBe('no_data');
    expect(gate(a, 'freeze_authority').observed).toEqual({ value: null, source: odd.info.source, note: 'reported as "unknown"' });
    expect(gate(a, 'mint_authority').status).toBe('no_data');
    expect(gate(a, 'mint_authority').detail).toBe('Mint authority: no data (not reported)');

    const failed = input('mid');
    failed.info = { value: null, source: failed.info.source, note: 'rate limit reached (429)' };
    const b = evaluateGates(failed);
    expect(gate(b, 'freeze_authority').status).toBe('no_data');
    expect(gate(b, 'freeze_authority').detail).toBe('Freeze authority: no data (rate limit reached (429))');
    expect(gate(b, 'mint_authority').status).toBe('no_data');
    // The pool gates do not depend on the token info.
    expect(gate(b, 'pool_age').status).toBe('pass');
  });

  it('pool age: fails under the limit, passes at it', () => {
    const created = Date.parse('2026-12-09T13:20:48Z');
    const young = input('mid');
    young.nowMs = created + 30 * 60_000; // half an hour after the pool was created
    const g = gate(evaluateGates(young), 'pool_age');
    expect(g.status).toBe('fail');
    expect(g.observed.value).toBe(0.5);
    expect(g.detail).toBe('Deepest pool is 30 min old (limit: at least 1 h)');

    const exact = input('mid');
    exact.nowMs = created + 3_600_000;
    expect(gate(evaluateGates(exact), 'pool_age').status).toBe('pass');

    // The thin token's pool is 16.67 h old: passes the 1 h default, fails a 24 h limit.
    const thin = input('thin');
    expect(gate(evaluateGates(thin), 'pool_age').status).toBe('pass');
    thin.thresholds.minPoolAgeHours = 24;
    expect(gate(evaluateGates(thin), 'pool_age').status).toBe('fail');
  });

  it('pool age: no data without a creation time', () => {
    const inp = input('mid');
    for (const p of inp.pools.value!.pools) p.createdAt = null;
    const g = gate(evaluateGates(inp), 'pool_age');
    expect(g.status).toBe('no_data');
    expect(g.observed.value).toBeNull();
    expect(g.detail).toBe('Pool age: no data (the pool has no creation time)');
  });

  it('liquidity floor: judged on the deepest pool alone', () => {
    // Thin token: deepest pool $6,456.7855. Above the $5,000 default, below a $10,000 floor.
    const thin = input('thin');
    const pass = gate(evaluateGates(thin), 'liquidity_floor');
    expect(pass.status).toBe('pass');
    expect(pass.observed.value).toBe(6456.7855);
    thin.thresholds.minReserveUsd = 10_000;
    const fail = gate(evaluateGates(thin), 'liquidity_floor');
    expect(fail.status).toBe('fail');
    expect(fail.detail).toBe('Deepest pool holds $6,457 (limit: at least $10,000 in the deepest pool)');
    // Exactly at the floor passes.
    thin.thresholds.minReserveUsd = 6456.7855;
    expect(gate(evaluateGates(thin), 'liquidity_floor').status).toBe('pass');
  });

  it('liquidity floor: no data without a reserve, or without pools', () => {
    const noReserve = input('mid');
    for (const p of noReserve.pools.value!.pools) p.reserveUsd = null;
    expect(gate(evaluateGates(noReserve), 'liquidity_floor').status).toBe('no_data');
    expect(gate(evaluateGates(noReserve), 'liquidity_floor').detail).toBe('Liquidity floor: no data (the pool has no reserve figure)');

    const noPools = input('mid');
    noPools.pools.value!.pools = [];
    const gates = evaluateGates(noPools);
    for (const id of ['pool_age', 'liquidity_floor', 'no_sells'] as const) {
      expect(gate(gates, id).status).toBe('no_data');
      expect(gate(gates, id).observed.note).toBe('no pool listed');
    }

    const failed = input('mid');
    failed.pools = { value: null, source: failed.pools.source, note: 'not found (404)' };
    expect(gate(evaluateGates(failed), 'liquidity_floor').detail).toBe('Liquidity floor: no data (not found (404))');
  });

  it('sells in the last hour: fails at zero, no data when the count is missing', () => {
    const inp = input('mid');
    const pools = inp.pools.value!.pools;
    const deep = deepestPool(pools, MINTS.mid)!;
    // One idle pool does not fail the gate while the token is sold in another: 183 + 0 + 53 = 236.
    deep.tx.h1.sells = 0;
    expect(gate(evaluateGates(inp), 'no_sells')).toMatchObject({ status: 'pass', observed: { value: 236 } });
    for (const p of pools) p.tx.h1.sells = 0;
    const fail = gate(evaluateGates(inp), 'no_sells');
    expect(fail.status).toBe('fail');
    expect(fail.observed.value).toBe(0);
    expect(fail.detail).toBe('Only 0 sells in the 3 listed pools in the last hour (limit: at least 1): nobody is shown getting out');
    deep.tx.h1.sells = 1;
    expect(gate(evaluateGates(inp), 'no_sells').status).toBe('pass');
    // A pool without a count is left out of the sum; with no count at all there is no data.
    pools[0]!.tx.h1.sells = null;
    expect(sellsLastHour(pools)).toEqual({ sells: 1, counted: 2 });
    expect(gate(evaluateGates(inp), 'no_sells').detail).toBe('1 sell in the 2 listed pools in the last hour (limit: at least 1)');
    for (const p of pools) p.tx.h1.sells = null;
    expect(sellsLastHour(pools)).toBeNull();
    expect(gate(evaluateGates(inp), 'no_sells')).toMatchObject({ status: 'no_data', detail: 'Sells in the last hour: no data (no listed pool has a sell count)' });
    inp.pools.value!.pools = [];
    expect(gate(evaluateGates(inp), 'no_sells')).toMatchObject({ status: 'no_data', detail: 'Sells in the last hour: no data (no pool listed)' });
  });

  it('exit route: fails on "no route", is no data when the quote failed or was not asked', () => {
    const noRoute = input('mid');
    noRoute.exit = exitOf(MINTS.mid, failedSize(200, 'no_route', 'Jupiter: no route to sell this token (COULD_NOT_FIND_ANY_ROUTE)'));
    const fail = gate(evaluateGates(noRoute), 'no_exit_route');
    expect(fail.status).toBe('fail');
    expect(fail.observed).toEqual({ value: false, source: JUP });
    expect(fail.detail).toBe('No route at $200: Jupiter: no route to sell this token (COULD_NOT_FIND_ANY_ROUTE)');

    const timeout = input('mid');
    timeout.exit = exitOf(MINTS.mid, failedSize(200, 'unavailable', 'Jupiter: no answer in time'));
    const unknown = gate(evaluateGates(timeout), 'no_exit_route');
    expect(unknown.status).toBe('no_data');
    expect(unknown.detail).toBe('Exit route: no data (Jupiter: no answer in time)');

    const skipped = gate(evaluateGates(input('mid', null)), 'no_exit_route');
    expect(skipped.status).toBe('no_data');
    expect(skipped.detail).toBe('Exit route: no data (the round trip was not quoted)');
  });
});

describe('computeMetrics', () => {
  it('mid token (TWO): every figure from the recorded responses', () => {
    const inp = input('mid');
    const m = computeMetrics(inp);
    expect(m.map((x) => x.id)).toEqual([
      'gt_score', 'top10_share', 'holder_count', 'pool_reserve', 'pool_age', 'liquidity_concentration',
      'drawdown_24h', 'range_24h', 'sell_share_1h', 'sell_volume_share', 'volume_24h',
    ]);
    expect(metricOf(m, 'gt_score').value).toEqual({ value: 85.97402597402598, source: inp.info.source });
    expect(metricOf(m, 'top10_share').value.value).toBe(17.9065);
    expect(metricOf(m, 'holder_count').value.value).toBe(9669);
    expect(metricOf(m, 'pool_reserve').value.value).toBe(237688.9136);
    expect(metricOf(m, 'pool_age').value.value).toBeCloseTo(135.536667, 5);
    // 237688.9136 / (151851.6537 + 237688.9136 + 6534.0185) = 237688.9136 / 396074.5858 = 60.01115%.
    expect(metricOf(m, 'liquidity_concentration').value.value).toBeCloseTo(60.01115, 5);
    expect(metricOf(m, 'liquidity_concentration').label).toBe("Deepest pool's share of the listed pools");
    expect(metricOf(m, 'liquidity_concentration').note).toBe('3 listed pools with a reserve; CoinGecko lists at most 3');
    // 24 candles; highest high 0.0038911762337397533, last close 0.003060310777631513:
    // (0.0038911762337 - 0.0030603107776) / 0.0038911762337 = 21.35255%.
    expect(metricOf(m, 'drawdown_24h').value.value).toBeCloseTo(21.35255, 5);
    expect(metricOf(m, 'drawdown_24h').note).toBe('24 hourly candles');
    expect(metricOf(m, 'drawdown_24h').value.source).toBe(inp.candles.source);
    // Lowest low 0.0017155528896933667: (0.0038911762337 - 0.0017155528897) / 0.0017155528897 = 126.81762%.
    expect(metricOf(m, 'range_24h').value.value).toBeCloseTo(126.81762, 5);
    // Deepest pool, last hour: 23 buys and 23 sells: 23 / 46 = 50%.
    expect(metricOf(m, 'sell_share_1h').value.value).toBe(50);
    // 60 recorded trades (37 buys, 23 sells): buys $1,409.6814, sells $1,717.5505;
    // 1717.5505 / (1409.6814 + 1717.5505) = 1717.5505 / 3127.2319 = 54.92239%.
    // Newest 04:51:27, oldest 04:38:02: 13 min 25 s.
    expect(metricOf(m, 'sell_volume_share').value.value).toBeCloseTo(54.92239, 5);
    expect(metricOf(m, 'sell_volume_share').note).toBe('60 trades over 13 min');
    expect(metricOf(m, 'sell_volume_share').value.source).toBe(inp.trades.source);
    expect(metricOf(m, 'volume_24h').value.value).toBe(3094281.39344163);
    // Nothing is at caution level on this token.
    expect(m.map((x) => x.level)).toEqual(Array(11).fill('ok'));
    expect(m.every((x) => x.detail === null)).toBe(true);
  });

  it('deep token (ACT): only the top-10 share is a caution', () => {
    const m = computeMetrics(input('deep'));
    expect(metricOf(m, 'gt_score').value.value).toBeCloseTo(85.454545, 6);
    // Top 10 holders 81.3894% is above the 50% limit.
    expect(metricOf(m, 'top10_share')).toMatchObject({ level: 'caution', detail: 'above 50%' });
    expect(metricOf(m, 'top10_share').value.value).toBe(81.3894);
    // Pool created 2024-10-19T11:36:39Z. To 2026-12-15T04:53:00Z: 786 days (2024-10-19 to
    // 2026-12-14) are 18864 h, plus 11:36:39 to 04:53:00 the next day = 17 h 16 min 21 s: 18881.2725 h.
    expect(metricOf(m, 'pool_age').value.value).toBeCloseTo(18881.2725, 4);
    // 910171.4122 / (910171.4122 + 404.5613 + 337.6636) = 910171.4122 / 910913.6371 = 99.91852%:
    // shown, and never a caution by itself.
    expect(metricOf(m, 'liquidity_concentration').value.value).toBeCloseTo(99.91852, 5);
    expect(metricOf(m, 'liquidity_concentration').level).toBe('ok');
    // Highest high 0.011383616791725027, last close 0.0070253679257839445: 38.28527% down.
    expect(metricOf(m, 'drawdown_24h').value.value).toBeCloseTo(38.28527, 5);
    // Lowest low 0.006552024555535294: (0.0113836168 - 0.0065520246) / 0.0065520246 = 73.74197%.
    expect(metricOf(m, 'range_24h').value.value).toBeCloseTo(73.74197, 5);
    // Last hour 333 buys, 281 sells: 281 / 614 = 45.76547%.
    expect(metricOf(m, 'sell_share_1h').value.value).toBeCloseTo(45.76547, 5);
    // 60 recorded trades: buys $1,089.8216, sells $787.8091: 787.8091 / 1877.6307 = 41.95762%.
    expect(metricOf(m, 'sell_volume_share').value.value).toBeCloseTo(41.95762, 5);
    expect(m.filter((x) => x.level === 'caution').map((x) => x.id)).toEqual(['top10_share']);
  });

  it('thin token (Inscribe): holders, reserve, age and drawdown are cautions', () => {
    const m = computeMetrics(input('thin'));
    expect(metricOf(m, 'top10_share').value.value).toBe(51.7006);
    expect(metricOf(m, 'pool_reserve')).toMatchObject({ level: 'caution', detail: 'below $50,000' });
    // Pool created 2026-12-14T12:12:55Z; to 04:53:00 the next day is 16 h 40 min 5 s = 16.668056 h.
    expect(metricOf(m, 'pool_age').value.value).toBeCloseTo(16.668056, 5);
    expect(metricOf(m, 'pool_age')).toMatchObject({ level: 'caution', detail: 'below 24 h' });
    // 6456.7855 / (6456.7855 + 410.7519 + 94.7669) = 6456.7855 / 6962.3043 = 92.7392%.
    expect(metricOf(m, 'liquidity_concentration').value.value).toBeCloseTo(92.7392, 4);
    // 17 candles (the pool is younger than a day). Highest high 0.00022420985518441925, last close
    // 0.000011313747399411537: (0.000224209855 - 0.000011313747) / 0.000224209855 = 94.95395%.
    expect(metricOf(m, 'drawdown_24h').value.value).toBeCloseTo(94.95395, 5);
    expect(metricOf(m, 'drawdown_24h')).toMatchObject({ level: 'caution', detail: 'above 50%', note: '17 hourly candles' });
    // Last hour 95 buys, 78 sells: 78 / 173 = 45.08671%.
    expect(metricOf(m, 'sell_share_1h').value.value).toBeCloseTo(45.08671, 5);
    // 60 recorded trades: buys $449.9530, sells $418.2710: 418.2710 / 868.2240 = 48.17547%.
    expect(metricOf(m, 'sell_volume_share').value.value).toBeCloseTo(48.17547, 5);
    expect(m.filter((x) => x.level === 'caution').map((x) => x.id)).toEqual(['top10_share', 'pool_reserve', 'pool_age', 'drawdown_24h']);
  });

  it('judges against the thresholds it is given', () => {
    const inp = input('mid');
    inp.thresholds = { ...DEFAULT_THRESHOLDS, cautionGtScore: 90, cautionTop10Pct: 10, cautionReserveUsd: 250_000, cautionPoolAgeHours: 200, cautionDrawdownPct: 20, cautionSellSharePct: 49 };
    const m = computeMetrics(inp);
    expect(metricOf(m, 'gt_score').detail).toBe('below 90');
    expect(metricOf(m, 'top10_share').detail).toBe('above 10%');
    expect(metricOf(m, 'pool_reserve').detail).toBe('below $250,000');
    expect(metricOf(m, 'pool_age').detail).toBe('below 200 h');
    expect(metricOf(m, 'drawdown_24h').detail).toBe('above 20%');
    expect(metricOf(m, 'sell_share_1h').detail).toBe('above 49%');
    expect(metricOf(m, 'sell_volume_share').detail).toBe('above 49%');
    // A value exactly at a limit is not a caution: sells are 50% of the last hour's trades.
    inp.thresholds.cautionSellSharePct = 50;
    expect(metricOf(computeMetrics(inp), 'sell_share_1h').level).toBe('ok');
  });

  it('reports "no data" with the reason, never a number, for anything missing', () => {
    // SLOTH's recorded info: minutes old, gt_score null, holder count and distribution null.
    const fresh = input('mid');
    fresh.info.value = parseTokenInfo(fixture('fresh-info'));
    const a = computeMetrics(fresh);
    expect(metricOf(a, 'gt_score')).toMatchObject({ level: 'no_data', detail: null, value: { value: null, note: 'not scored yet' } });
    expect(metricOf(a, 'top10_share')).toMatchObject({ level: 'no_data', value: { value: null, note: 'not reported' } });
    expect(metricOf(a, 'holder_count').level).toBe('no_data');

    // Every read failed.
    const none = input('mid');
    none.info = { value: null, source: none.info.source, note: 'key refused or endpoint not on this plan (401)' };
    none.pools = { value: null, source: none.pools.source, note: 'not found (404)' };
    none.candles = { value: null, source: none.candles.source, note: 'no answer in time' };
    none.trades = { value: null, source: none.trades.source, note: 'rate limit reached (429)' };
    const b = computeMetrics(none);
    expect(b.map((x) => x.level)).toEqual(Array(11).fill('no_data'));
    expect(b.every((x) => x.value.value === null)).toBe(true);
    expect(metricOf(b, 'gt_score').value.note).toBe('key refused or endpoint not on this plan (401)');
    expect(metricOf(b, 'pool_reserve').value.note).toBe('not found (404)');
    expect(metricOf(b, 'drawdown_24h').value.note).toBe('no answer in time');
    expect(metricOf(b, 'sell_volume_share').value.note).toBe('rate limit reached (429)');
  });

  it('has no candle figures when the pool did not trade in the last 24 hours, and no sell share without trades', () => {
    const stale = input('mid');
    stale.nowMs = NOW + 3 * 86_400_000; // three days after the newest candle
    const a = computeMetrics(stale);
    expect(metricOf(a, 'drawdown_24h').value).toEqual({ value: null, source: stale.candles.source, note: 'no candle in the last 24 hours' });
    expect(metricOf(a, 'range_24h').level).toBe('no_data');

    const quiet = input('mid');
    const deep = deepestPool(quiet.pools.value!.pools)!;
    deep.tx.h1.buys = 0;
    deep.tx.h1.sells = 0;
    quiet.trades.value = [];
    const b = computeMetrics(quiet);
    expect(metricOf(b, 'sell_share_1h').value.note).toBe('no trades counted in the last hour');
    expect(metricOf(b, 'sell_volume_share').value.note).toBe('no trade with a side and a volume');
  });
});

describe('a token that is the quote token of its pool (ANTHRP in ANT / ANTHRP)', () => {
  // Recorded at 05:46 to 05:47 UTC. Only the pools where ANTHRP is the quote token are kept, so the
  // reference pool is ANT / ANTHRP; the candles were asked with token=<mint>, the trades as they come.
  const QUOTE_NOW = Date.parse('2026-12-15T05:47:00Z');
  function quoteInput(): RiskInput {
    const pools = parseTokenPools(fixture('quote-token'));
    pools.pools = pools.pools.slice(0, 2);
    return {
      mint: QUOTE_MINT,
      sizeUsd: 200,
      nowMs: QUOTE_NOW,
      info: { value: null, source: src(`/onchain/networks/solana/tokens/${QUOTE_MINT}/info`), note: 'not recorded' },
      pools: { value: pools, source: src(`/onchain/networks/solana/tokens/${QUOTE_MINT}?include=top_pools`) },
      candles: { value: parseOhlcv(fixture('quote-ohlcv')), source: src(`/onchain/networks/solana/pools/${QUOTE_POOL}/ohlcv/hour?limit=24&token=${QUOTE_MINT}`) },
      trades: { value: parseTrades(fixture('quote-trades')), source: src(`/onchain/networks/solana/pools/${QUOTE_POOL}/trades`) },
      priceUsd: { value: 862.7668108507333, source: src(`/onchain/simple/networks/solana/token_price/${QUOTE_MINT}`) },
      exit: exitAt(QUOTE_MINT, 1),
      thresholds: { ...DEFAULT_THRESHOLDS },
    };
  }

  it('measures the token itself: its candles, and sells of it by count and by volume', () => {
    const inp = quoteInput();
    const m = computeMetrics(inp);
    expect(metricOf(m, 'pool_reserve').value.value).toBe(256105.1422);
    // Candles priced in ANTHRP: highest high 947.3515958675869, last close 862.7668108507333:
    // (947.3515959 - 862.7668109) / 947.3515959 = 8.92855%. (The pool's default candles are ANT's, near $125.)
    expect(metricOf(m, 'drawdown_24h').value.value).toBeCloseTo(8.92855, 4);
    // Lowest low 757.7682304615709: (947.3515959 - 757.7682305) / 757.7682305 = 25.01865%.
    expect(metricOf(m, 'range_24h').value.value).toBeCloseTo(25.01865, 4);
    // CoinGecko's counts for a token's top pools are from that token's side: 2 buys, 59 sells: 59 / 61 = 96.72131%.
    expect(metricOf(m, 'sell_share_1h').value.value).toBeCloseTo(96.72131, 4);
    expect(metricOf(m, 'sell_share_1h').level).toBe('caution');
    // By volume, from the trades: 99.91116% (see the trade arithmetic above). Both lines agree.
    expect(metricOf(m, 'sell_volume_share').value.value).toBeCloseTo(99.91116, 4);
    expect(metricOf(m, 'sell_volume_share').level).toBe('caution');
    expect(metricOf(m, 'sell_volume_share').note).toBe('60 trades over 56 min');
    // Sells over the two listed pools: 59 + 40 = 99.
    expect(gate(evaluateGates(inp), 'no_sells').observed.value).toBe(99);

    const v = decideVerdict(evaluateGates(inp), m, inp.exit, inp.sizeUsd, inp.thresholds);
    expect(v.reasons).toContain('Sells among trades, last hour: 96.72% (above 70%)');
    expect(v.reasons).toContain('Sells by volume, recent trades: 99.91% (above 70%)');
  });

  it('with all three pools listed, the reference pool is ANTHRP / SOL, where it is the base token', () => {
    const inp = quoteInput();
    inp.pools.value = parseTokenPools(fixture('quote-token'));
    const sheet = buildRiskSheet(inp);
    expect(sheet.pool.value!.address).toBe(QUOTE_BASE_POOL);
    expect(sheet.pool.value!.name).toBe('ANTHRP / SOL');
    expect(metricOf(sheet.metrics, 'pool_reserve').value.value).toBe(38832.6364);
    // 38832.6364 / (256105.1422 + 92032.0104 + 38832.6364) = 38832.6364 / 386969.789 = 10.03506%.
    expect(metricOf(sheet.metrics, 'liquidity_concentration').value.value).toBeCloseTo(10.03506, 4);
    // 59 + 40 + 24 = 123 sells of ANTHRP in the last hour over the three pools.
    expect(gate(sheet.gates, 'no_sells').observed.value).toBe(123);
  });
});

describe('decideVerdict', () => {
  const verdict = (inp: RiskInput) => decideVerdict(evaluateGates(inp), computeMetrics(inp), inp.exit, inp.sizeUsd, inp.thresholds);

  it('Tradable: every gate passed, the round trip is under 3%, nothing at caution, nothing missing', () => {
    const v = verdict(input('mid', 1.485853));
    expect(v.rating).toBe('Tradable');
    expect(v.label).toBe(CALCULATION_LABEL);
    expect(v.reasons).toEqual(['All 6 gates passed, a round trip at $200 loses 1.49% on executable quotes (caution above 3%), and no measure is at caution level']);
    // Exactly at the caution limit is still Tradable.
    expect(verdict(input('mid', 3)).rating).toBe('Tradable');
  });

  it('Caution: the round trip loses more than 3% and at most 10%', () => {
    const v = verdict(input('mid', 3.01));
    expect(v.rating).toBe('Caution');
    expect(v.reasons).toEqual(['A round trip at $200 loses 3.01% on executable quotes (caution above 3%)']);
    expect(verdict(input('mid', 10)).rating).toBe('Caution');
  });

  it('Caution: a metric is at caution level', () => {
    const v = verdict(input('deep', 0.588));
    expect(v.rating).toBe('Caution');
    expect(v.reasons).toEqual(['Top 10 holders: 81.39% (above 50%)']);
  });

  it('Avoid: the round trip loses more than 10%, with the cautions listed after it', () => {
    const v = verdict(input('thin', 11.89));
    expect(v.rating).toBe('Avoid');
    expect(v.reasons).toEqual([
      'A round trip at $200 loses 11.89% on executable quotes (avoid above 10%)',
      'Top 10 holders: 51.70% (above 50%)',
      'Deepest pool reserve: $6,457 (below $50,000)',
      'Deepest pool age: 16.7 h (below 24 h)',
      'Drawdown from the 24h high: 94.95% (above 50%)',
    ]);
  });

  it('Avoid: any failed gate, whatever else is fine', () => {
    const frozen = input('mid');
    frozen.info.value!.freezeAuthority = { reported: 'yes', flag: true };
    expect(verdict(frozen)).toMatchObject({ rating: 'Avoid', reasons: ['Freeze authority is set: token accounts can be frozen, so a holder can be stopped from selling'] });

    const mintable = input('mid');
    mintable.info.value!.mintAuthority = { reported: 'yes', flag: true };
    expect(verdict(mintable).rating).toBe('Avoid');

    const young = input('mid');
    young.nowMs = Date.parse('2026-12-09T13:20:48Z') + 30 * 60_000;
    young.candles.value = []; // no candles yet at that moment
    const v = verdict(young);
    expect(v.rating).toBe('Avoid');
    expect(v.reasons[0]).toBe('Deepest pool is 30 min old (limit: at least 1 h)');

    const shallow = input('thin');
    shallow.thresholds.minReserveUsd = 10_000;
    expect(verdict(shallow).rating).toBe('Avoid');

    const noSells = input('mid');
    for (const p of noSells.pools.value!.pools) p.tx.h1.sells = 0;
    expect(verdict(noSells).rating).toBe('Avoid');

    const noRoute = input('mid');
    noRoute.exit = exitOf(MINTS.mid, failedSize(200, 'no_route', 'Jupiter: no route to sell this token (COULD_NOT_FIND_ANY_ROUTE)'));
    expect(verdict(noRoute)).toMatchObject({ rating: 'Avoid', reasons: ['No route at $200: Jupiter: no route to sell this token (COULD_NOT_FIND_ANY_ROUTE)'] });
  });

  it('missing data is never Tradable: it is Caution and says what is missing', () => {
    // The exit cost was not quoted.
    expect(verdict(input('mid', null))).toEqual({ rating: 'Caution', reasons: ['No data for: Exit route'], label: CALCULATION_LABEL });

    // The quote timed out.
    const timeout = input('mid');
    timeout.exit = exitOf(MINTS.mid, failedSize(200, 'unavailable', 'Jupiter: no answer in time'));
    expect(verdict(timeout)).toMatchObject({ rating: 'Caution', reasons: ['No data for: Exit route'] });

    // The token info could not be read: both authority gates and both info metrics are missing.
    const noInfo = input('mid');
    noInfo.info = { value: null, source: noInfo.info.source, note: 'rate limit reached (429)' };
    expect(verdict(noInfo)).toMatchObject({ rating: 'Caution', reasons: ['No data for: Freeze authority, Mint authority, GT Score, Top 10 holders'] });

    // A token too new to be scored.
    const fresh = input('mid');
    fresh.info.value = parseTokenInfo(fixture('fresh-info'));
    expect(verdict(fresh)).toMatchObject({ rating: 'Caution', reasons: ['No data for: GT Score, Top 10 holders'] });

    // No candles and no trades.
    const blind = input('mid');
    blind.candles = { value: null, source: blind.candles.source, note: 'not found (404)' };
    blind.trades = { value: null, source: blind.trades.source, note: 'not found (404)' };
    expect(verdict(blind)).toMatchObject({ rating: 'Caution', reasons: ['No data for: Drawdown from the 24h high, Sells by volume, recent trades'] });
  });

  it('a failed gate outranks missing data, and both are stated', () => {
    const inp = input('mid', null);
    inp.info.value!.mintAuthority = { reported: 'yes', flag: true };
    const v = verdict(inp);
    expect(v.rating).toBe('Avoid');
    expect(v.reasons).toEqual(['Mint authority is set: more supply can still be minted', 'No data for: Exit route']);
  });

  it('judges the exit cost at the user size, not at the other sizes', () => {
    // $20 loses 0.5%, $200 (the user's) 2%, $1,000 loses 25%: the verdict reads the 2%.
    const inp = input('mid');
    inp.exit = exitOf(MINTS.mid, quotedSize(20, 0.5, false), quotedSize(200, 2, true), quotedSize(1000, 25, false));
    expect(verdict(inp).rating).toBe('Tradable');
  });
});

describe('exitSentence', () => {
  it('says what getting out costs, in plain words', () => {
    // $200 at 1.485853% leaves 200 * (1 - 0.01485853) = $197.03.
    expect(exitSentence(exitAt(MINTS.mid, 1.485853), 200)).toBe('Getting $200 out again costs about 1.5% right now ($197.03 back).');
    // $200 at 11.89% leaves $176.22; above 10% the figure is rounded to a whole percent.
    expect(exitSentence(exitAt(MINTS.thin, 11.89), 200)).toBe('Getting $200 out again costs about 12% right now ($176.22 back).');
    expect(exitSentence(exitAt(MINTS.mid, -0.1), 200)).toBe('Getting $200 out again costs nothing on the quotes of this moment ($200.20 back).');
  });

  it('says so when there is no route or no quote', () => {
    expect(exitSentence(exitOf(MINTS.mid, failedSize(200, 'no_route', 'Jupiter: no route to sell this token (X)')), 200)).toBe(
      'Jupiter has no route for a $200 round trip right now: you may not be able to get out.',
    );
    expect(exitSentence(exitOf(MINTS.mid, failedSize(200, 'unavailable', 'Jupiter: no answer in time')), 200)).toBe('No exit quote for $200: no data (Jupiter: no answer in time).');
    expect(exitSentence(null, 200)).toBe('No exit quote for $200: no data.');
  });
});

describe('buildRiskSheet', () => {
  it('assembles the sheet with every source used, each once', () => {
    const inp = input('mid');
    const sheet = buildRiskSheet(inp);
    expect(sheet.mint).toBe(MINTS.mid);
    expect(sheet.symbol).toBe('TWO');
    expect(sheet.pool.value!.address).toBe('cC5kYKLWpD1nmCwvb8YGtZjqNuyAbe58b8HeuZiAuJV');
    expect(sheet.pool.source).toBe(inp.pools.source);
    expect(sheet.priceUsd.value).toBeCloseTo(0.003060310777631513, 15);
    expect(sheet.sizeUsd).toBe(200);
    expect(sheet.generatedAt).toBe('2026-12-15T04:53:00.000Z');
    expect(sheet.gates).toHaveLength(6);
    expect(sheet.metrics).toHaveLength(11);
    expect(sheet.verdict.rating).toBe('Tradable');
    expect(sheet.verdict.label).toBe(CALCULATION_LABEL);
    expect(sheet.sentence).toBe('Getting $200 out again costs about 1.5% right now ($197.03 back).');
    expect(sheet.thresholds).toEqual(DEFAULT_THRESHOLDS);
    expect(sheet.deepLink).toBe(`https://t.me/agentakratos_bot?start=t_${MINTS.mid}`);
    // Five CoinGecko reads and one Jupiter source (the hand-built buy and sell share it).
    expect(sheet.sources).toEqual([inp.info.source, inp.pools.source, inp.candles.source, inp.trades.source, inp.priceUsd.source, JUP]);
    // Every figure on the sheet points at one of them.
    const listed = new Set(sheet.sources.map((s) => `${s.provider}|${s.endpoint}|${s.fetchedAt}`));
    for (const s of [...sheet.gates.map((g) => g.observed.source), ...sheet.metrics.map((x) => x.value.source)]) {
      expect(listed.has(`${s.provider}|${s.endpoint}|${s.fetchedAt}`)).toBe(true);
    }
    expect(ATTRIBUTION).toBe('Data by Coingecko API');
  });

  it('still builds when everything failed: no data throughout, Caution, and the failed requests are listed', () => {
    const inp = input('mid');
    const fail = <T,>(endpoint: string): { value: T | null; source: Source; note: string } => ({ value: null, source: src(endpoint), note: 'rate limit reached (429)' });
    inp.info = fail('/info');
    inp.pools = fail('/pools');
    inp.candles = fail('/ohlcv');
    inp.trades = fail('/trades');
    inp.priceUsd = fail('/price');
    inp.exit = exitOf(MINTS.mid, failedSize(200, 'unavailable', 'Jupiter: no answer in time'));
    const sheet = buildRiskSheet(inp);
    expect(sheet.symbol).toBeNull();
    expect(sheet.pool.value).toBeNull();
    expect(sheet.pool.note).toBe('rate limit reached (429)');
    expect(sheet.priceUsd.value).toBeNull();
    expect(sheet.gates.map((g) => g.status)).toEqual(Array(6).fill('no_data'));
    expect(sheet.verdict.rating).toBe('Caution');
    expect(sheet.sentence).toBe('No exit quote for $200: no data (Jupiter: no answer in time).');
    expect(sheet.sources.map((s) => s.endpoint)).toEqual(['/info', '/pools', '/ohlcv', '/trades', '/price', JUP.endpoint]);
  });

  it('collectSources drops repeats and keeps the order', () => {
    const a = src('/a');
    const b = src('/b');
    expect(collectSources([a, b, { ...a }, { ...b, fetchedAt: 'later' }])).toEqual([a, b, { ...b, fetchedAt: 'later' }]);
  });

  it('poolAgeHours reads null from an unreadable creation time', () => {
    const pool = deepestPool(parseTokenPools(fixture('mid-token')).pools)!;
    expect(poolAgeHours({ ...pool, createdAt: 'not a date' }, NOW)).toBeNull();
    expect(poolAgeHours({ ...pool, createdAt: null }, NOW)).toBeNull();
  });
});
