// Exit Radar's CoinGecko client (src/radar/coingecko.ts): the parsers on responses recorded from the
// live API (test/fixtures/radar, see its README), and the client's cache, rate limit and typed errors.
// fetch is a stub: no network, no key.
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CoinGeckoClient,
  CoinGeckoError,
  DEMO_BASE_URL,
  ERROR_CODE_DEMO_KEY_ON_PRO_HOST,
  ERROR_CODE_PRO_KEY_ON_DEMO_HOST,
  LIST_TTL_MS,
  PRO_BASE_URL,
  TOKEN_INFO_TTL_MS,
  num,
  optionsFromEnv,
  parseErrorCode,
  parseOhlcv,
  parsePoolList,
  parseTokenInfo,
  parseTokenPools,
  parseTokenPrice,
  parseTrades,
  settle,
} from '../src/radar/coingecko.js';
import type { FetchLike } from '../src/radar/types.js';

const raw = (name: string): string => readFileSync(new URL(`./fixtures/radar/${name}.json`, import.meta.url), 'utf8');
const fixture = (name: string): unknown => JSON.parse(raw(name));

const DEEP = 'GJAFwWjJ3vnTsrQVabjBVK2TYB1YtRCQXRDfDgUnpump'; // ACT, pool from 2024
const MID = '7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump'; // TWO, six days old
const THIN = '7xTMhnKVyUBWQQbQRPBKiZNQ8NfpBwYCgSGiXD4Tpump'; // Inscribe, 16 hours old
const FRESH = 'BTCq44My9NYgtdhX2cL22YKSP7knZhnpeX5tY7hMRLxk'; // SLOTH, minutes old, still on its bonding curve
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SOL = 'So11111111111111111111111111111111111111112';
const MID_POOL = 'HdngvFTYVLFETcmv5ND3G3upH4yNR5r6NLyFUJtYD5mo';
const KEY = 'test-key-not-real';

describe('num', () => {
  it('reads numbers and decimal strings, and nothing else', () => {
    expect(num(85.5)).toBe(85.5);
    expect(num('151948.3922')).toBe(151948.3922);
    expect(num('-5.908')).toBe(-5.908);
    expect(num('1.5e-5')).toBe(0.000015);
    for (const v of [null, undefined, '', 'unknown', '12abc', '0x10', ' 1', Number.NaN, Number.POSITIVE_INFINITY, true, [], {}]) expect(num(v)).toBeNull();
  });
});

describe('parsePoolList', () => {
  it('reads the trending list: pool, tokens and DEX resolved from included', () => {
    const pools = parsePoolList(fixture('trending_pools'));
    expect(pools).toHaveLength(20);
    const two = pools[0]!;
    expect(two.address).toBe(MID_POOL);
    expect(two.name).toBe('TWO / SOL');
    expect(two.dexId).toBe('pumpswap');
    expect(two.dexName).toBe('PumpSwap');
    expect(two.baseMint).toBe(MID);
    expect(two.baseSymbol).toBe('TWO');
    expect(two.quoteMint).toBe(SOL);
    expect(two.quoteSymbol).toBe('SOL');
    expect(two.createdAt).toBe('2026-12-09T12:10:13Z');
    expect(two.reserveUsd).toBe(151948.3922);
    expect(two.priceUsd).toBeCloseTo(0.00306488266541957, 15);
    expect(two.fdvUsd).toBe(2970231.56421954);
    expect(two.marketCapUsd).toBe(2970238.59776597);
    expect(two.priceChangePct).toEqual({ m5: 0.121, m15: 1.288, m30: -2.97, h1: -5.908, h6: 11.192, h24: 53.611 });
    expect(two.tx.h1).toEqual({ buys: 262, sells: 182, buyers: 168, sellers: 104 });
    expect(two.tx.m5).toEqual({ buys: 4, sells: 0, buyers: 4, sellers: 0 });
    expect(two.volumeUsd.h24).toBe(1828782.06673252);
    expect(two.volumeUsd.m5).toBe(59.5115827321);
  });

  it('keeps a quote token that is not SOL, and a null market cap as null', () => {
    const pools = parsePoolList(fixture('trending_pools'));
    const trump = pools.find((p) => p.name === 'TRUMP / USDC')!;
    expect(trump.quoteMint).toBe(USDC);
    expect(trump.quoteSymbol).toBe('USDC');
    expect(trump.dexName).toBe('Meteora');
    expect(trump.reserveUsd).toBe(3058236.4117);
    const inscribe = pools.find((p) => p.baseMint === THIN)!;
    expect(inscribe.marketCapUsd).toBeNull(); // "market_cap_usd": null in the response
    expect(inscribe.fdvUsd).toBe(11153.86275);
    expect(inscribe.reserveUsd).toBe(6456.7855);
  });

  it('reads the new list', () => {
    const pools = parsePoolList(fixture('new_pools'));
    expect(pools).toHaveLength(20);
    const sloth = pools[0]!;
    expect(sloth.baseMint).toBe(FRESH);
    expect(sloth.baseSymbol).toBe('SLOTH');
    expect(sloth.baseName).toBe('Super Sloth');
    expect(sloth.dexName).toBe('Pump.fun');
    expect(sloth.createdAt).toBe('2026-12-15T04:50:15Z');
    expect(sloth.reserveUsd).toBe(794.2612);
    expect(sloth.marketCapUsd).toBeNull();
    expect(sloth.tx.h1).toEqual({ buys: 23, sells: 17, buyers: 9, sellers: 5 });
    expect(sloth.priceChangePct.h24).toBe(-40.094);
    expect(pools[6]!.quoteSymbol).toBe('WBTC');
  });

  it('tolerates missing parts: nulls, never guesses', () => {
    const pools = parsePoolList({
      data: [
        { id: `solana_${MID_POOL}`, type: 'pool', attributes: { name: 'X / Y', reserve_in_usd: null, pool_created_at: 'yesterday', volume_usd: { h24: '-3' } } },
        { id: 'eth_0xabc', type: 'pool', attributes: {} }, // no usable address: skipped
        'junk',
        null,
      ],
    });
    expect(pools).toHaveLength(1);
    const p = pools[0]!;
    expect(p.address).toBe(MID_POOL); // from the id, since attributes.address is absent
    expect(p).toMatchObject({ dexId: null, dexName: null, baseMint: null, baseSymbol: null, quoteMint: null, createdAt: null, reserveUsd: null, priceUsd: null, fdvUsd: null, marketCapUsd: null });
    expect(p.tx.h1).toEqual({ buys: null, sells: null, buyers: null, sellers: null });
    expect(p.priceChangePct.h1).toBeNull();
    expect(p.volumeUsd.h24).toBeNull(); // a negative volume is not a volume
  });

  it('refuses a body that is not a list answer', () => {
    for (const body of [null, 'x', [], {}, { data: {} }]) expect(() => parsePoolList(body)).toThrow('data is not a list');
  });
});

describe('parseTokenInfo', () => {
  it('reads GT Score, authorities and holders of an old token', () => {
    const t = parseTokenInfo(fixture('deep-info'));
    expect(t.mint).toBe(DEEP);
    expect(t.symbol).toBe('ACT');
    expect(t.name).toBe('Act I : The AI Prophecy');
    expect(t.decimals).toBe(6);
    expect(t.coingeckoCoinId).toBe('act-i-the-ai-prophecy');
    expect(t.gtScore).toBe(85.45454545454545);
    expect(t.gtScoreDetails).toEqual({ pool: 88.571, transaction: 100, creation: 100, info: 100, holders: 75 });
    expect(t.gtVerified).toBe(true);
    expect(t.mintAuthority).toEqual({ reported: 'no', flag: false });
    expect(t.freezeAuthority).toEqual({ reported: 'no', flag: false });
    expect(t.honeypot).toEqual({ reported: 'unknown', flag: null });
    expect(t.holders).toEqual({ count: 40139, top10Pct: 81.3894, next10Pct: 7.606, next20Pct: 4.7522, restPct: 6.2524, lastUpdated: '2026-12-15T04:49:33Z' });
    expect(t.developerHoldingPct).toBe(0);
    expect(t.categories).toEqual(['Pump Fun', 'Ai Agents']);
    expect(t.launchpad).toBeNull(); // launchpad_details is absent on this token
  });

  it('reads launchpad details and a lower score', () => {
    const t = parseTokenInfo(fixture('thin-info'));
    expect(t.mint).toBe(THIN);
    expect(t.gtScore).toBe(64.67532467532467);
    expect(t.gtScoreDetails).toEqual({ pool: 42.857, transaction: 100, creation: 0, info: 60, holders: 71.25 });
    expect(t.gtVerified).toBe(false);
    expect(t.coingeckoCoinId).toBeNull();
    expect(t.holders.count).toBe(849);
    expect(t.holders.top10Pct).toBe(51.7006);
    expect(t.launchpad).toEqual({ graduationPct: 100, completed: true, completedAt: '2026-12-14T12:12:57.000Z', migratedPoolAddress: 'CxrtoiaJSfZTzMHh41VkjprgYZFhegiiJ4chCEdXYP7q' });
    expect(parseTokenInfo(fixture('mid-info')).developerHoldingPct).toBe(0.03);
  });

  it('reports "yes" authorities as set (USDC)', () => {
    const t = parseTokenInfo(fixture('authority-info'));
    expect(t.mint).toBe(USDC);
    expect(t.mintAuthority).toEqual({ reported: 'yes', flag: true });
    expect(t.freezeAuthority).toEqual({ reported: 'yes', flag: true });
    expect(t.holders.top10Pct).toBe(39.6155);
    expect(t.developerHoldingPct).toBeNull(); // null in the response
    expect(t.developerAddress).toBeNull();
  });

  it('keeps what a minutes-old token lacks as null', () => {
    const t = parseTokenInfo(fixture('fresh-info'));
    expect(t.mint).toBe(FRESH);
    expect(t.gtScore).toBeNull(); // "gt_score": null
    expect(t.gtScoreDetails).toEqual({ pool: 0, transaction: 0, creation: 0, info: 0, holders: 0 }); // zeros as reported
    expect(t.holders).toEqual({ count: null, top10Pct: null, next10Pct: null, next20Pct: null, restPct: null, lastUpdated: null });
    expect(t.mintAuthority.flag).toBe(false);
    expect(t.developerHoldingPct).toBe(0.11);
    expect(t.launchpad).toEqual({ graduationPct: 20.23, completed: false, completedAt: null, migratedPoolAddress: null });
  });

  it('turns absent or odd fields into null flags, and refuses a body without a token', () => {
    const t = parseTokenInfo({ data: { id: `solana_${MID}`, attributes: { gt_score: 140, mint_authority: 'maybe', is_honeypot: true, holders: { distribution_percentage: { top_10: '101' } } } } });
    expect(t.mint).toBe(MID);
    expect(t.gtScore).toBeNull(); // outside 0..100
    expect(t.mintAuthority).toEqual({ reported: 'maybe', flag: null });
    expect(t.freezeAuthority).toEqual({ reported: null, flag: null });
    expect(t.honeypot).toEqual({ reported: 'yes', flag: true });
    expect(t.holders.top10Pct).toBeNull();
    expect(t.categories).toEqual([]);
    expect(() => parseTokenInfo({ data: { attributes: {} } })).toThrow('token address is missing');
    expect(() => parseTokenInfo(fixture('error-404'))).toThrow('data.attributes is missing');
  });
});

describe('parseTokenPools', () => {
  it('reads the token and its top pools in the listed order', () => {
    const t = parseTokenPools(fixture('mid-token'));
    expect(t.mint).toBe(MID);
    expect(t.symbol).toBe('TWO');
    expect(t.decimals).toBe(6);
    expect(t.priceUsd).toBe(0.003060310778);
    expect(t.fdvUsd).toBe(2934663.74576953);
    expect(t.marketCapUsd).toBe(2934670.6950909);
    expect(t.totalReserveUsd).toBeCloseTo(96931.8776379834, 8);
    expect(t.volume24hUsd).toBe(3094281.39344163);
    expect(t.totalSupply).toBe(958943048.274584);
    expect(t.launchpad?.migratedPoolAddress).toBe(MID_POOL);
    // CoinGecko's order is not by reserve: the second pool is the deepest.
    expect(t.pools.map((p) => [p.address, p.dexId, p.reserveUsd])).toEqual([
      [MID_POOL, 'pumpswap', 151851.6537],
      ['cC5kYKLWpD1nmCwvb8YGtZjqNuyAbe58b8HeuZiAuJV', 'meteora', 237688.9136],
      ['GnkMyAo4V9X6fFoeixXr1PLLqrYj4LxnntKSrHoogpz8', 'meteora-dlmm-pro', 6534.0185],
    ]);
    const deepest = t.pools[1]!;
    expect(deepest.createdAt).toBe('2026-12-09T13:20:48Z');
    expect(deepest.baseMint).toBe(MID);
    expect(deepest.quoteMint).toBe(SOL);
    expect(deepest.tx.h1).toEqual({ buys: 23, sells: 23, buyers: 14, sellers: 15 });
    expect(deepest.tx.m30).toEqual({ buys: 0, sells: 11, buyers: 0, sellers: 8 });
    expect(deepest.volumeUsd.h24).toBe(765199.124088925);
    expect(deepest.baseSymbol).toBeNull(); // this endpoint includes pools only
    expect(deepest.dexName).toBeNull();
  });

  it('reads the other two recorded tokens', () => {
    const deep = parseTokenPools(fixture('deep-token'));
    expect(deep.pools.map((p) => p.reserveUsd)).toEqual([910171.4122, 404.5613, 337.6636]);
    expect(deep.pools[0]!.address).toBe('B4PHSkL6CeZbxVqm1aUPQuVpc5ERFcaZj7u9dhtphmVX');
    expect(deep.launchpad).toBeNull();
    const thin = parseTokenPools(fixture('thin-token'));
    expect(thin.marketCapUsd).toBeNull();
    expect(thin.fdvUsd).toBe(11313.7473994115);
    expect(thin.totalSupply).toBe(1_000_000_000);
    expect(thin.pools.map((p) => p.reserveUsd)).toEqual([6456.7855, 410.7519, 94.7669]);
  });

  it('gives no pools when none are included', () => {
    const t = parseTokenPools({ data: { id: `solana_${MID}`, attributes: { address: MID }, relationships: { top_pools: { data: [{ id: `solana_${MID_POOL}`, type: 'pool' }] } } } });
    expect(t.pools).toEqual([]);
    expect(t.priceUsd).toBeNull();
    expect(t.totalReserveUsd).toBeNull();
  });
});

describe('parseOhlcv', () => {
  it('returns the candles oldest first', () => {
    const candles = parseOhlcv(fixture('deep-ohlcv'));
    expect(candles).toHaveLength(24);
    expect(candles[0]).toEqual({ time: 1797224400, open: 0.011214133270795673, high: 0.011383616791725027, low: 0.011098695122456231, close: 0.011240881502706428, volumeUsd: 67172.86731926343 });
    expect(candles[23]).toEqual({ time: 1797307200, open: 0.0068915524598550815, high: 0.007030757985067311, low: 0.006838423698856217, close: 0.0070253679257839445, volumeUsd: 22312.057370561088 });
    for (let i = 1; i < candles.length; i++) expect(candles[i]!.time - candles[i - 1]!.time).toBe(3600);
  });

  it('returns fewer candles for a pool younger than a day', () => {
    const candles = parseOhlcv(fixture('thin-ohlcv'));
    expect(candles).toHaveLength(17);
    expect(candles[0]!.time).toBe(1797249600);
    expect(candles[0]!.high).toBe(0.00022420985518441925);
    expect(candles[16]!.close).toBe(1.1313747399411537e-5);
  });

  it('drops malformed rows and refuses a body without a list', () => {
    const body = { data: { attributes: { ohlcv_list: [[200, 1, 2, 0.5, 1.5, 10], [100, 1, 2, 0.5], [300, 1, null, 1, 1, 1], [400, 0, 1, 1, 1, 1], 'x', [50, 2, 3, 1, 2, 0]] } } };
    expect(parseOhlcv(body)).toEqual([
      { time: 50, open: 2, high: 3, low: 1, close: 2, volumeUsd: 0 },
      { time: 200, open: 1, high: 2, low: 0.5, close: 1.5, volumeUsd: 10 },
    ]);
    expect(() => parseOhlcv({ data: {} })).toThrow('ohlcv_list');
  });
});

describe('parseTrades', () => {
  it('reads side, size and time', () => {
    const trades = parseTrades(fixture('mid-trades'));
    expect(trades).toHaveLength(60);
    expect(trades.filter((t) => t.side === 'buy')).toHaveLength(37);
    expect(trades.filter((t) => t.side === 'sell')).toHaveLength(23);
    expect(trades[0]).toEqual({
      txHash: 'gvibCgJArS71F3KFKMqPr4ApFAy4ztuBuxqKkk3ujrzZScB3uA4o6WWvhm8q67wQuQsNdDEi2k76iJneQkv42v1',
      time: '2026-12-15T04:51:27Z',
      side: 'sell',
      volumeUsd: 8.91816559388842, // "8.918165593888418837..." as the nearest double
      fromMint: MID,
      toMint: SOL,
      fromAmount: 2914.137237,
      toAmount: 0.161156543,
      trader: '3iwsr9782Gp9xtRyK2ZkHC85uG7YnQWHYtWKptA4HqXS',
      anomalous: false,
    });
    expect(trades[59]!.time).toBe('2026-12-15T04:38:02Z');
  });

  it('counts the sides of the other two recorded pools', () => {
    const deep = parseTrades(fixture('deep-trades'));
    expect([deep.filter((t) => t.side === 'buy').length, deep.filter((t) => t.side === 'sell').length]).toEqual([22, 38]);
    expect(deep[0]).toMatchObject({ side: 'buy', fromMint: SOL, toMint: DEEP, fromAmount: 1.709375583, toAmount: 13448.039232 });
    const thin = parseTrades(fixture('thin-trades'));
    expect([thin.filter((t) => t.side === 'buy').length, thin.filter((t) => t.side === 'sell').length]).toEqual([34, 26]);
  });

  it('gives a null side for an unknown kind', () => {
    expect(parseTrades({ data: [{ attributes: { kind: 'swap', volume_in_usd: 'n/a' } }, 7] })).toEqual([
      { txHash: null, time: null, side: null, volumeUsd: null, fromMint: null, toMint: null, fromAmount: null, toAmount: null, trader: null, anomalous: null },
    ]);
    expect(() => parseTrades({})).toThrow('data is not a list');
  });
});

describe('parseTokenPrice', () => {
  it('reads the price of the asked mint only', () => {
    expect(parseTokenPrice(fixture('mid-price'), MID)).toBeCloseTo(0.003060310777631513, 15);
    expect(parseTokenPrice(fixture('thin-price'), THIN)).toBeCloseTo(0.0000113137473994115, 18);
    expect(parseTokenPrice(fixture('mid-price'), DEEP)).toBeNull();
    expect(parseTokenPrice({ data: { attributes: { token_prices: { [MID]: null } } } }, MID)).toBeNull();
    expect(() => parseTokenPrice({ data: {} }, MID)).toThrow('token_prices');
  });
});

// ---------------------------------------------------------------------------------------------

interface Call {
  url: string;
  headers: Record<string, string>;
}

/** A fetch that answers from a table of path -> [status, body, headers], and records what it was asked. */
function stubFetch(routes: Record<string, [number, string, Record<string, string>?]>): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, headers: init?.headers ?? {} });
    const path = url.replace(DEMO_BASE_URL, '').replace(PRO_BASE_URL, '');
    const route = routes[path];
    if (!route) throw new Error(`unexpected request ${path}`);
    const [status, body, headers = {}] = route;
    return { status, headers: { get: (name) => headers[name.toLowerCase()] ?? null }, text: async () => body };
  };
  return { fetch, calls };
}

const T0 = Date.parse('2026-12-15T05:00:00.000Z');
const INFO = `/onchain/networks/solana/tokens/${MID}/info`;
const TRENDING = '/onchain/networks/solana/trending_pools?include=base_token,quote_token,dex';

describe('CoinGeckoClient', () => {
  it('calls the seven endpoints with the key in the Demo header and returns each with its source', async () => {
    const routes: Record<string, [number, string]> = {
      [TRENDING]: [200, raw('trending_pools')],
      '/onchain/networks/solana/new_pools?include=base_token,quote_token,dex': [200, raw('new_pools')],
      [INFO]: [200, raw('mid-info')],
      [`/onchain/networks/solana/tokens/${MID}?include=top_pools`]: [200, raw('mid-token')],
      [`/onchain/networks/solana/pools/${MID_POOL}/ohlcv/hour?limit=24`]: [200, raw('mid-ohlcv')],
      [`/onchain/networks/solana/pools/${MID_POOL}/trades`]: [200, raw('mid-trades')],
      [`/onchain/simple/networks/solana/token_price/${MID}`]: [200, raw('mid-price')],
    };
    const { fetch, calls } = stubFetch(routes);
    let now = T0;
    const cg = new CoinGeckoClient({ apiKey: KEY, fetch, now: () => now });

    const trending = await cg.trendingPools();
    expect(trending.value).toHaveLength(20);
    expect(trending.source).toEqual({ provider: 'coingecko', endpoint: TRENDING, fetchedAt: '2026-12-15T05:00:00.000Z' });
    now += 1_000;
    expect((await cg.newPools()).value?.[0]?.baseSymbol).toBe('SLOTH');
    const info = await cg.tokenInfo(MID);
    expect(info.value?.gtScore).toBe(85.97402597402598);
    expect(info.value?.holders.top10Pct).toBe(17.9065);
    expect(info.source).toEqual({ provider: 'coingecko', endpoint: INFO, fetchedAt: '2026-12-15T05:00:01.000Z' });
    expect((await cg.tokenPools(MID)).value?.pools).toHaveLength(3);
    const candles = await cg.poolOhlcvHour(MID_POOL);
    expect(candles.value).toHaveLength(24);
    expect(candles.value?.[23]?.close).toBe(0.003060310777631513);
    expect((await cg.poolTrades(MID_POOL)).value).toHaveLength(60);
    const price = await cg.tokenPrice(MID);
    expect(price.value).toBeCloseTo(0.003060310777631513, 15);
    expect(price.note).toBeUndefined();

    expect(calls.map((c) => c.url)).toEqual(Object.keys(routes).map((p) => DEMO_BASE_URL + p));
    for (const c of calls) {
      expect(c.headers['x-cg-demo-api-key']).toBe(KEY);
      expect(c.url).not.toContain(KEY);
    }
    expect(cg.networkCalls).toBe(7);
  });

  it('uses the Pro host and header when asked', async () => {
    const { fetch, calls } = stubFetch({ [INFO]: [200, raw('mid-info')] });
    const cg = new CoinGeckoClient({ ...optionsFromEnv({ COINGECKO_API_KEY: ` ${KEY} `, COINGECKO_PRO: '1' }), fetch, now: () => T0 });
    await cg.tokenInfo(MID);
    expect(calls[0]!.url).toBe(PRO_BASE_URL + INFO);
    expect(calls[0]!.headers).toMatchObject({ 'x-cg-pro-api-key': KEY });
    expect(calls[0]!.headers['x-cg-demo-api-key']).toBeUndefined();
    expect(optionsFromEnv({})).toEqual({ apiKey: undefined, pro: false });
  });

  it('caches a list for 60 s and token info for 5 min, keeping the original fetch time', async () => {
    const { fetch, calls } = stubFetch({ [TRENDING]: [200, raw('trending_pools')], [INFO]: [200, raw('mid-info')] });
    let now = T0;
    const cg = new CoinGeckoClient({ apiKey: KEY, fetch, now: () => now });

    const first = await cg.trendingPools();
    await cg.tokenInfo(MID);
    now = T0 + LIST_TTL_MS - 1;
    expect(await cg.trendingPools()).toBe(first);
    expect(calls).toHaveLength(2);
    now = T0 + LIST_TTL_MS;
    const second = await cg.trendingPools();
    expect(second.source.fetchedAt).toBe('2026-12-15T05:01:00.000Z');
    expect(calls).toHaveLength(3);

    now = T0 + TOKEN_INFO_TTL_MS - 1;
    expect((await cg.tokenInfo(MID)).source.fetchedAt).toBe('2026-12-15T05:00:00.000Z');
    now = T0 + TOKEN_INFO_TTL_MS;
    expect((await cg.tokenInfo(MID)).source.fetchedAt).toBe('2026-12-15T05:05:00.000Z');
    expect(calls.filter((c) => c.url.endsWith('/info'))).toHaveLength(2);
  });

  it('shares one request between callers that ask at the same time', async () => {
    const { fetch, calls } = stubFetch({ [INFO]: [200, raw('mid-info')] });
    const cg = new CoinGeckoClient({ apiKey: KEY, fetch, now: () => T0 });
    const [a, b] = await Promise.all([cg.tokenInfo(MID), cg.tokenInfo(MID)]);
    expect(a).toBe(b);
    expect(calls).toHaveLength(1);
  });

  it('holds calls back once the minute is full', async () => {
    const mints = [DEEP, MID, THIN];
    const routes: Record<string, [number, string]> = {};
    for (const [i, m] of mints.entries()) routes[`/onchain/simple/networks/solana/token_price/${m}`] = [200, raw(`${['deep', 'mid', 'thin'][i]}-price`)];
    const { fetch, calls } = stubFetch(routes);
    let now = T0;
    const slept: number[] = [];
    const cg = new CoinGeckoClient({
      apiKey: KEY,
      fetch,
      now: () => now,
      maxCallsPerMinute: 2,
      sleep: async (ms) => {
        slept.push(ms);
        now += ms;
      },
    });
    await cg.tokenPrice(DEEP);
    now += 10_000;
    await cg.tokenPrice(MID);
    expect(slept).toEqual([]);
    now += 5_000;
    const third = await cg.tokenPrice(THIN);
    expect(slept).toEqual([45_000]); // until the first call is a minute old
    expect(third.source.fetchedAt).toBe('2026-12-15T05:01:00.000Z');
    expect(calls).toHaveLength(3);
  });

  it('types 401, 403, 404, 429 and other statuses, and does not cache a failure', async () => {
    const cases: Array<[number, string, Record<string, string>, string, string]> = [
      [401, raw('error-401'), {}, 'unauthorized', 'key refused or endpoint not on this plan (401)'],
      [403, '{}', {}, 'unauthorized', 'key refused or endpoint not on this plan (403)'],
      [404, raw('error-404'), {}, 'not_found', 'not found (404)'],
      [429, '{"status":{"error_code":429}}', { 'retry-after': '30' }, 'rate_limited', 'rate limit reached (429)'],
      [503, '<html>busy</html>', {}, 'http', 'unexpected status (503)'],
    ];
    for (const [status, body, headers, kind, reason] of cases) {
      const routes: Record<string, [number, string, Record<string, string>?]> = { [INFO]: [status, body, headers] };
      const { fetch, calls } = stubFetch(routes);
      const cg = new CoinGeckoClient({ apiKey: KEY, fetch, now: () => T0 });
      const err = await cg.tokenInfo(MID).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(CoinGeckoError);
      const e = err as CoinGeckoError;
      expect([e.kind, e.status, e.endpoint, e.reason, e.at]).toEqual([kind, status, INFO, reason, '2026-12-15T05:00:00.000Z']);
      expect(e.retryAfterSec).toBe(status === 429 ? 30 : null);
      expect(e.message).not.toContain(KEY);
      // The next call tries again, and succeeds once the service does.
      routes[INFO] = [200, raw('mid-info')];
      expect((await cg.tokenInfo(MID)).value?.symbol).toBe('TWO');
      expect(calls).toHaveLength(2);
    }
  });

  it('reads CoinGecko\'s own error code: a key sent to the wrong host is a key problem whatever the status', async () => {
    // The body shape is the one of the recorded 401 and of CoinGecko's error documentation (codes
    // 10002, 10010, 10011). A 10010 could not be recorded: it needs a paid key. The status that
    // carries it is not documented, so 400 is tried as well as 401.
    const body = (code: number): string => JSON.stringify({ status: { timestamp: '2026-12-15T05:00:00.000Z', error_code: code, error_message: 'text that is never read' } });
    expect(parseErrorCode(raw('error-401'))).toBe(401);
    expect(parseErrorCode(body(10010))).toBe(ERROR_CODE_PRO_KEY_ON_DEMO_HOST);
    expect(parseErrorCode('{"error_code":10011}')).toBe(ERROR_CODE_DEMO_KEY_ON_PRO_HOST);
    for (const text of ['<html>busy</html>', '{}', '{"status":{"error_code":"10010"}}', '{"status":{"error_code":1.5}}', '[]', '']) expect(parseErrorCode(text)).toBeNull();

    for (const [status, code] of [[400, 10010], [401, 10010], [400, 10011], [400, 10002]] as const) {
      const { fetch } = stubFetch({ [INFO]: [status, body(code)] });
      const e = (await new CoinGeckoClient({ apiKey: KEY, fetch, now: () => T0 }).tokenInfo(MID).catch((x: unknown) => x)) as CoinGeckoError;
      expect([e.kind, e.status, e.code]).toEqual(['unauthorized', status, code]);
      expect(e.message).not.toContain('never read');
    }
    // Another code on another status stays what the status says, and keeps the code.
    const { fetch } = stubFetch({ [INFO]: [400, body(10005)] });
    const other = (await new CoinGeckoClient({ apiKey: KEY, fetch, now: () => T0 }).tokenInfo(MID).catch((x: unknown) => x)) as CoinGeckoError;
    expect([other.kind, other.code]).toEqual(['http', 10005]);
  });

  it('types a body that is not JSON, and JSON of the wrong shape', async () => {
    const { fetch } = stubFetch({ [INFO]: [200, '<html>'], [TRENDING]: [200, '{"data":{}}'] });
    const cg = new CoinGeckoClient({ apiKey: KEY, fetch, now: () => T0 });
    await expect(cg.tokenInfo(MID)).rejects.toMatchObject({ kind: 'bad_json', status: 200 });
    await expect(cg.trendingPools()).rejects.toMatchObject({ kind: 'bad_shape', message: `CoinGecko ${TRENDING}: answer has an unexpected shape (200): data is not a list` });
  });

  it('types a timeout and a failed request, without quoting the cause', async () => {
    const hanging: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error(`aborted request with ${KEY}`)));
      });
    const slow = new CoinGeckoClient({ apiKey: KEY, fetch: hanging, now: () => T0, timeoutMs: 15 });
    const timeout = await slow.tokenInfo(MID).catch((e: unknown) => e as CoinGeckoError);
    expect(timeout).toMatchObject({ kind: 'timeout', status: null, endpoint: INFO });
    expect((timeout as CoinGeckoError).message).toBe(`CoinGecko ${INFO}: no answer in time`);

    const down = new CoinGeckoClient({ apiKey: KEY, fetch: async () => Promise.reject(new Error(`connect failed, header ${KEY}`)), now: () => T0 });
    const network = await down.tokenInfo(MID).catch((e: unknown) => e as CoinGeckoError);
    expect(network).toMatchObject({ kind: 'network', status: null });
    expect(String((network as CoinGeckoError).message)).not.toContain(KEY);
  });

  it('makes no request without a key or for something that is not a Solana address', async () => {
    const { fetch, calls } = stubFetch({});
    const noKey = new CoinGeckoClient({ fetch, now: () => T0 });
    await expect(noKey.trendingPools()).rejects.toMatchObject({ kind: 'no_key', message: `CoinGecko ${TRENDING}: COINGECKO_API_KEY is not set` });
    const cg = new CoinGeckoClient({ apiKey: KEY, fetch, now: () => T0 });
    for (const bad of ['', 'abc', `${MID}/../../x`, `${MID}?x=1`, '0x' + 'a'.repeat(40), 'O'.repeat(44)]) {
      await expect(cg.tokenInfo(bad)).rejects.toMatchObject({ kind: 'bad_input', endpoint: '/onchain/networks/solana/tokens/<address>/info' });
      await expect(cg.poolTrades(bad)).rejects.toMatchObject({ kind: 'bad_input' });
    }
    expect(calls).toHaveLength(0);
    expect(cg.networkCalls).toBe(0);
  });

  it('clamps the candle limit', async () => {
    const { fetch, calls } = stubFetch({
      [`/onchain/networks/solana/pools/${MID_POOL}/ohlcv/hour?limit=1000`]: [200, raw('mid-ohlcv')],
      [`/onchain/networks/solana/pools/${MID_POOL}/ohlcv/hour?limit=24`]: [200, raw('mid-ohlcv')],
    });
    const cg = new CoinGeckoClient({ apiKey: KEY, fetch, now: () => T0 });
    await cg.poolOhlcvHour(MID_POOL, 5000);
    await cg.poolOhlcvHour(MID_POOL, 2.5);
    expect(calls.map((c) => c.url.split('limit=')[1])).toEqual(['1000', '24']);
  });

  it('asks for the candles of one token of the pool when told which, and reads them as that token\'s prices', async () => {
    // ANT / ANTHRP: without the parameter the candles are ANT's (about $125); with it they are ANTHRP's.
    const pool = '2HmUEB8WXgoC797RPh97the6tnJcpp7kHxpQjZRFTdkv';
    const anthrp = 'Pren1FvFX6J3E4kXhJuCiAD5aDmGEb7qJRncwA8Lkhw';
    const path = `/onchain/networks/solana/pools/${pool}/ohlcv/hour?limit=24&token=${anthrp}`;
    const { fetch, calls } = stubFetch({ [path]: [200, raw('quote-ohlcv')] });
    const cg = new CoinGeckoClient({ apiKey: KEY, fetch, now: () => T0 });
    const candles = await cg.poolOhlcvHour(pool, 24, anthrp);
    expect(candles.source.endpoint).toBe(path);
    expect(calls).toHaveLength(1);
    expect(candles.value).toHaveLength(24);
    // The newest recorded candle: 2026-12-15 05:00 UTC, close 862.7668108507333.
    expect(candles.value?.[23]).toEqual({ time: 1797310800, open: 861.6141865097067, high: 890.8902283229625, low: 839.011866901296, close: 862.7668108507333, volumeUsd: 4854.611801345028 });
    await expect(cg.poolOhlcvHour(pool, 24, 'not a mint&x=1')).rejects.toMatchObject({ kind: 'bad_input' });
    expect(calls).toHaveLength(1);
  });

  it('says so when CoinGecko has no price for the token', async () => {
    const { fetch } = stubFetch({ [`/onchain/simple/networks/solana/token_price/${DEEP}`]: [200, raw('mid-price')] });
    const cg = new CoinGeckoClient({ apiKey: KEY, fetch, now: () => T0 });
    expect(await cg.tokenPrice(DEEP)).toEqual({
      value: null,
      source: { provider: 'coingecko', endpoint: `/onchain/simple/networks/solana/token_price/${DEEP}`, fetchedAt: '2026-12-15T05:00:00.000Z' },
      note: 'no price for this token',
    });
  });
});

describe('settle', () => {
  it('turns a typed failure into "no data" with its source and reason, and passes a success through', async () => {
    const routes: Record<string, [number, string]> = { [INFO]: [404, raw('error-404')], [TRENDING]: [200, raw('trending_pools')] };
    const { fetch } = stubFetch(routes);
    const cg = new CoinGeckoClient({ apiKey: KEY, fetch, now: () => T0 });
    expect(await settle(cg.tokenInfo(MID))).toEqual({
      value: null,
      source: { provider: 'coingecko', endpoint: INFO, fetchedAt: '2026-12-15T05:00:00.000Z' },
      note: 'not found (404)',
    });
    expect((await settle(cg.trendingPools())).value).toHaveLength(20);
    await expect(settle(Promise.reject(new TypeError('a bug')))).rejects.toThrow('a bug');
  });
});

describe('fixtures', () => {
  it('hold no key', () => {
    const names = readdirSync(new URL('./fixtures/radar/', import.meta.url)).filter((f) => f.endsWith('.json'));
    expect(names.length).toBeGreaterThan(20);
    for (const name of names) {
      expect(raw(name.replace(/\.json$/, '')), name).not.toMatch(/api[-_]key|CG-[A-Za-z0-9]{8,}/i);
    }
  });
});
