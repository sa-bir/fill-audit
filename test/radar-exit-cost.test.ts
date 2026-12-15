// Exit Radar's exit cost (src/radar/exit-cost.ts): the two formulas with expectations worked out by
// hand, and the Jupiter round trip on recorded quotes (test/fixtures/radar, see its README).
// fetch is a stub: no network, no key.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  EXIT_COST_CAVEAT,
  RETRY_AFTER_429_MS,
  executableLossPct,
  ladderSizes,
  largestSizeUnderLimit,
  parseJupiterQuote,
  quoteEndpoint,
  NOT_QUOTED,
  quoteExitCost,
  reserveImpliedLossPct,
  usdToUsdcUnits,
  usdcUnitsToUsd,
} from '../src/radar/exit-cost.js';
import { parseTokenPools } from '../src/radar/coingecko.js';
import { CALCULATION_LABEL, JUPITER_BASE_URL, USDC_MINT, type ExitCostAtSize, type FetchLike, type PoolSummary, type Source, type Sourced } from '../src/radar/types.js';

const raw = (name: string): string => readFileSync(new URL(`./fixtures/radar/${name}.json`, import.meta.url), 'utf8');
const fixture = (name: string): unknown => JSON.parse(raw(name));

const MID = '7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump'; // TWO
const MID_DEEPEST_POOL = 'cC5kYKLWpD1nmCwvb8YGtZjqNuyAbe58b8HeuZiAuJV'; // reserve_in_usd 237688.9136
const NOW = Date.parse('2026-12-15T04:53:00Z');
const POOLS_SOURCE: Source = { provider: 'coingecko', endpoint: `/onchain/networks/solana/tokens/${MID}?include=top_pools`, fetchedAt: '2026-12-15T04:52:00.000Z' };

function midPool(): Sourced<PoolSummary> {
  const pool = parseTokenPools(fixture('mid-token')).pools.find((p) => p.address === MID_DEEPEST_POOL);
  if (!pool) throw new Error('fixture pool missing');
  return { value: pool, source: POOLS_SOURCE };
}

// A hand-written quote: only the fields the parser reads.
const quoteBody = (inputMint: string, outputMint: string, inAmount: string, outAmount: string): string =>
  JSON.stringify({ inputMint, outputMint, inAmount, outAmount, priceImpactPct: '0.01', routePlan: [{ swapInfo: { label: 'Test AMM' } }], contextSlot: 1000 });

interface Reply {
  status: number;
  body: string;
  headers?: Record<string, string>;
}

/** A fetch that answers each (inputMint, amount) from a table and records what it was asked. */
function stubFetch(table: Record<string, Reply | Reply[]>): { fetch: FetchLike; calls: { url: string; headers: Record<string, string> }[] } {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const served = new Map<string, number>();
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, headers: init?.headers ?? {} });
    const q = new URL(url).searchParams;
    const key = `${q.get('inputMint') === USDC_MINT ? 'buy' : 'sell'}:${q.get('amount')}`;
    const entry = table[key];
    if (!entry) throw new Error(`unexpected request ${key}`);
    const n = served.get(key) ?? 0;
    served.set(key, n + 1);
    const reply = Array.isArray(entry) ? (entry[Math.min(n, entry.length - 1)] as Reply) : entry;
    return { status: reply.status, headers: { get: (name) => reply.headers?.[name.toLowerCase()] ?? null }, text: async () => reply.body };
  };
  return { fetch, calls };
}

// The recorded $200 round trip on TWO: 200000000 USDC units in, 64554533003 token units out, 197028294 USDC units back.
const RECORDED: Record<string, Reply> = {
  'buy:200000000': { status: 200, body: raw('jupiter-quote-buy') },
  'sell:64554533003': { status: 200, body: raw('jupiter-quote-sell') },
};

describe('reserveImpliedLossPct', () => {
  it('is (1 - (Q / (Q + s))^2) * 100 with Q half the reserve', () => {
    // reserve $20,000 -> Q = 10,000; s = 100: kept = 10000/10100 = 100/101;
    // 1 - (100/101)^2 = 1 - 10000/10201 = 201/10201 = 0.019703950593...
    expect(reserveImpliedLossPct(20_000, 100)).toBeCloseTo((201 / 10201) * 100, 10);
    expect(reserveImpliedLossPct(20_000, 100)).toBeCloseTo(1.9703950593, 9);
    // reserve $2,000 -> Q = 1,000; s = 1,000: kept = 1/2; 1 - 1/4 = 75%.
    expect(reserveImpliedLossPct(2_000, 1_000)).toBe(75);
    // reserve $6,000 -> Q = 3,000; s = 1,000: kept = 3/4; 1 - 9/16 = 43.75%.
    expect(reserveImpliedLossPct(6_000, 1_000)).toBe(43.75);
  });

  it('on the recorded pool: $237,688.9136 of reserve and a $200 size give 0.3357%', () => {
    // Q = 118844.4568; kept = 118844.4568 / 119044.4568 = 0.99831995...; squared = 0.99664273...; loss = 0.33572667%.
    expect(reserveImpliedLossPct(237688.9136, 200)).toBeCloseTo(0.33572667, 7);
  });

  it('refuses a reserve or a size that is not a positive number', () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => reserveImpliedLossPct(bad, 100)).toThrow(RangeError);
      expect(() => reserveImpliedLossPct(1000, bad)).toThrow(RangeError);
    }
  });
});

describe('executableLossPct', () => {
  it('is (in - back) / in * 100 on the raw units', () => {
    // The recorded round trip: 200000000 - 197028294 = 2971706; 2971706 / 200000000 = 0.01485853 = 1.485853%.
    expect(executableLossPct('200000000', '197028294')).toBe(1.485853);
    // 1,000,000 in, 990,000 back: 10,000 / 1,000,000 = 1%.
    expect(executableLossPct('1000000', '990000')).toBe(1);
    expect(executableLossPct('1000000', '1000000')).toBe(0);
    // Nothing back is a total loss.
    expect(executableLossPct('1000000', '0')).toBe(100);
  });

  it('is negative when more comes back than went in', () => {
    // 1,000,000 in, 1,005,000 back: -5,000 / 1,000,000 = -0.5%.
    expect(executableLossPct('1000000', '1005000')).toBe(-0.5);
  });

  it('keeps its precision on amounts beyond what a double holds', () => {
    // 10^30 in, 9.9 * 10^29 back: exactly 1%. One unit less back adds 10^-28 %, below the 8 decimals kept.
    expect(executableLossPct(`1${'0'.repeat(30)}`, `99${'0'.repeat(28)}`)).toBe(1);
    // 3 * 10^20 in, 2 * 10^20 back: one third lost, 33.33333333% truncated at 8 decimals.
    expect(executableLossPct(`3${'0'.repeat(20)}`, `2${'0'.repeat(20)}`)).toBe(33.33333333);
  });

  it('refuses anything that is not an unsigned integer string, and a zero input', () => {
    for (const bad of ['', '-1', '1.5', '1e6', 'abc', ' 1']) expect(() => executableLossPct(bad, '1')).toThrow(RangeError);
    expect(() => executableLossPct('1', '1.0')).toThrow(RangeError);
    expect(() => executableLossPct('0', '0')).toThrow(RangeError);
  });
});

describe('USDC units', () => {
  it('converts dollars to units of a millionth and back', () => {
    expect(usdToUsdcUnits(200)).toBe('200000000');
    expect(usdToUsdcUnits(0.1)).toBe('100000');
    // 19.99 * 10^6 is 19989999.999999996 as a double; it must round to the unit, not truncate.
    expect(usdToUsdcUnits(19.99)).toBe('19990000');
    expect(usdcUnitsToUsd('197028294')).toBe(197.028294);
    expect(() => usdToUsdcUnits(0)).toThrow(RangeError);
    expect(() => usdToUsdcUnits(0.0000001)).toThrow(RangeError);
    expect(() => usdToUsdcUnits(Number.NaN)).toThrow(RangeError);
  });
});

describe('ladderSizes', () => {
  it('adds a tenth and five times the size by default, ascending', () => {
    expect(ladderSizes(200)).toEqual([20, 200, 1000]);
    // 0.1 * 33.33 = 3.333 -> 3.33; 5 * 33.33 = 166.65.
    expect(ladderSizes(33.33)).toEqual([3.33, 33.33, 166.65]);
  });

  it('takes the other sizes as given, drops repeats and unusable ones', () => {
    expect(ladderSizes(200, [1000, 50, 200, -5, Number.NaN, 0])).toEqual([50, 200, 1000]);
    expect(ladderSizes(200, [])).toEqual([200]);
    expect(() => ladderSizes(0)).toThrow(RangeError);
  });
});

describe('parseJupiterQuote', () => {
  const source: Source = { provider: 'jupiter', endpoint: '/swap/v1/quote?x', fetchedAt: '2026-12-15T04:52:00.000Z' };

  it('reads the recorded buy quote', () => {
    const q = parseJupiterQuote(fixture('jupiter-quote-buy'), 'buy', { inputMint: USDC_MINT, outputMint: MID, amount: '200000000' }, source);
    expect(q).not.toBeNull();
    expect(q!.inAmount).toBe('200000000');
    expect(q!.outAmount).toBe('64554533003');
    // Jupiter reports a fraction: "0.0030144298..." is 0.30144298%.
    expect(q!.priceImpactPct).toBeCloseTo(0.30144298, 7);
    expect(q!.route).toEqual(['Deriverse', 'Pump.fun Amm']);
    expect(q!.slot).toBe(481681364);
    expect(q!.source).toBe(source);
  });

  it('reads the recorded sell quote', () => {
    const q = parseJupiterQuote(fixture('jupiter-quote-sell'), 'sell', { inputMint: MID, outputMint: USDC_MINT, amount: '64554533003' }, source);
    expect(q!.outAmount).toBe('197028294');
    expect(q!.priceImpactPct).toBeCloseTo(1.18799113, 7);
    expect(q!.route).toEqual(['Meteora DLMM', 'BisonFi']);
  });

  it('refuses an answer that is not a quote for the request', () => {
    const want = { inputMint: USDC_MINT, outputMint: MID, amount: '200000000' };
    const good = fixture('jupiter-quote-buy') as Record<string, unknown>;
    expect(parseJupiterQuote({ ...good, inAmount: '100000000' }, 'buy', want, source)).toBeNull();
    expect(parseJupiterQuote({ ...good, outputMint: USDC_MINT }, 'buy', want, source)).toBeNull();
    expect(parseJupiterQuote({ ...good, outAmount: '0' }, 'buy', want, source)).toBeNull();
    expect(parseJupiterQuote({ ...good, outAmount: 64554533003 }, 'buy', want, source)).toBeNull();
    expect(parseJupiterQuote({ ...good, outAmount: '6.4e10' }, 'buy', want, source)).toBeNull();
    expect(parseJupiterQuote(fixture('jupiter-error-not-tradable'), 'buy', want, source)).toBeNull();
    expect(parseJupiterQuote(null, 'buy', want, source)).toBeNull();
  });

  it('keeps the quote when the impact or the slot is missing: those read as null', () => {
    const good = fixture('jupiter-quote-buy') as Record<string, unknown>;
    const q = parseJupiterQuote({ ...good, priceImpactPct: null, contextSlot: undefined, routePlan: 'x' }, 'buy', { inputMint: USDC_MINT, outputMint: MID, amount: '200000000' }, source);
    expect(q!.priceImpactPct).toBeNull();
    expect(q!.slot).toBeNull();
    expect(q!.route).toEqual([]);
  });
});

describe('quoteExitCost', () => {
  it('quotes the recorded $200 round trip: 1.485853% lost, beside a 0.3357% estimate', async () => {
    const { fetch, calls } = stubFetch(RECORDED);
    const res = await quoteExitCost({ mint: MID, sizeUsd: 200, otherSizesUsd: [], pool: midPool() }, { fetch, now: () => NOW });

    expect(res.mint).toBe(MID);
    expect(res.quoteMint).toBe(USDC_MINT);
    expect(res.label).toBe(CALCULATION_LABEL);
    expect(res.caveat).toBe(EXIT_COST_CAVEAT);
    expect(res.sizes).toHaveLength(1);
    const at = res.sizes[0]!;
    expect(at.sizeUsd).toBe(200);
    expect(at.isUserSize).toBe(true);
    expect(at.error).toBeNull();
    expect(at.errorKind).toBeNull();
    // 197028294 units of USDC (6 decimals) = $197.028294.
    expect(at.usdBack).toBe(197.028294);
    // (200000000 - 197028294) / 200000000 = 1.485853%.
    expect(at.executableLossPct.value).toBe(1.485853);
    // Reserve 237688.9136, size 200: 0.33572667% (worked out above).
    expect(at.reserveImpliedLossPct.value).toBeCloseTo(0.33572667, 7);
    // 1.485853 - 0.33572667 = 1.15012633 percentage points.
    expect(at.gapPct).toBeCloseTo(1.15012633, 7);
    expect(at.quotedAt).toEqual({ buy: '2026-12-15T04:53:00.000Z', sell: '2026-12-15T04:53:00.000Z' });

    // The sell leg asks for exactly what the buy paid out, and each figure names its request.
    expect(calls.map((c) => c.url)).toEqual([
      `${JUPITER_BASE_URL}/swap/v1/quote?inputMint=${USDC_MINT}&outputMint=${MID}&amount=200000000&slippageBps=100&swapMode=ExactIn`,
      `${JUPITER_BASE_URL}/swap/v1/quote?inputMint=${MID}&outputMint=${USDC_MINT}&amount=64554533003&slippageBps=100&swapMode=ExactIn`,
    ]);
    expect(at.executableLossPct.source).toEqual({ provider: 'jupiter', endpoint: quoteEndpoint(MID, USDC_MINT, '64554533003', 100), fetchedAt: '2026-12-15T04:53:00.000Z' });
    expect(at.buy!.source.endpoint).toBe(quoteEndpoint(USDC_MINT, MID, '200000000', 100));
    expect(at.reserveImpliedLossPct.source).toBe(POOLS_SOURCE);
    expect(res.reservePool).toEqual({ value: { address: MID_DEEPEST_POOL, reserveUsd: 237688.9136, pair: 'TWO / SOL', otherSide: 'SOL' }, source: POOLS_SOURCE });
    // Jupiter's quotes are keyless: nothing but an accept header is sent.
    for (const c of calls) expect(c.headers).toEqual({ accept: 'application/json' });
    expect(res.largestSizeUnderLimit).toEqual({ limitPct: 3, sizeUsd: 200 });
  });

  // Two hand-written sizes around the recorded one. The $1,000 buy pays out more token units than a
  // double can hold exactly (2^53 is about 9.007 * 10^15), to show the amount is passed on as a string.
  const LADDER: Record<string, Reply> = {
    ...RECORDED,
    'buy:20000000': { status: 200, body: quoteBody(USDC_MINT, MID, '20000000', '6400000000') },
    'sell:6400000000': { status: 200, body: quoteBody(MID, USDC_MINT, '6400000000', '19900000') },
    'buy:1000000000': { status: 200, body: quoteBody(USDC_MINT, MID, '1000000000', '310864832465123456789') },
    'sell:310864832465123456789': { status: 200, body: quoteBody(MID, USDC_MINT, '310864832465123456789', '950000000') },
  };

  it('quotes the user size and the two default sizes, each on its own quotes', async () => {
    const { fetch, calls } = stubFetch(LADDER);
    const res = await quoteExitCost({ mint: MID, sizeUsd: 200, pool: midPool() }, { fetch, now: () => NOW });

    expect(res.sizes.map((s) => s.sizeUsd)).toEqual([20, 200, 1000]);
    expect(res.sizes.map((s) => s.isUserSize)).toEqual([false, true, false]);
    // $20: 20000000 in, 19900000 back: 100000 / 20000000 = 0.5%.
    // $200: the recorded 1.485853%.
    // $1,000: 1000000000 in, 950000000 back: 50000000 / 1000000000 = 5%.
    expect(res.sizes.map((s) => s.executableLossPct.value)).toEqual([0.5, 1.485853, 5]);
    expect(res.sizes.map((s) => s.usdBack)).toEqual([19.9, 197.028294, 950]);
    // Estimates on reserve 237688.9136 (Q = 118844.4568):
    //   $20:    1 - (118844.4568 / 118864.4568)^2 = 0.03364894%
    //   $200:   0.33572667%
    //   $1,000: 1 - (118844.4568 / 119844.4568)^2 = 1.66186731%
    expect(res.sizes[0]!.reserveImpliedLossPct.value).toBeCloseTo(0.03364894, 7);
    expect(res.sizes[1]!.reserveImpliedLossPct.value).toBeCloseTo(0.33572667, 7);
    expect(res.sizes[2]!.reserveImpliedLossPct.value).toBeCloseTo(1.66186731, 7);
    // 5 - 1.66186731 = 3.33813269.
    expect(res.sizes[2]!.gapPct).toBeCloseTo(3.33813269, 7);
    expect(calls).toHaveLength(6);
    expect(new URL(calls[5]!.url).searchParams.get('amount')).toBe('310864832465123456789');
    // Largest quoted size at or under the default 3%: $200 (the $1,000 quote lost 5%).
    expect(res.largestSizeUnderLimit).toEqual({ limitPct: 3, sizeUsd: 200 });
  });

  it('reports the largest QUOTED size under the limit and never a size between two quotes', async () => {
    const at = async (limitPct: number): Promise<number | null> => {
      const res = await quoteExitCost({ mint: MID, sizeUsd: 200, pool: midPool(), limitPct }, { fetch: stubFetch(LADDER).fetch, now: () => NOW });
      expect(res.largestSizeUnderLimit.limitPct).toBe(limitPct);
      return res.largestSizeUnderLimit.sizeUsd;
    };
    expect(await at(5)).toBe(1000); // 5% is at the limit, which counts
    expect(await at(4.99)).toBe(200); // not "about $990": only quoted sizes
    expect(await at(1)).toBe(20);
    expect(await at(0.5)).toBe(20);
    expect(await at(0.49)).toBeNull();
  });

  it('largestSizeUnderLimit ignores sizes that could not be quoted', () => {
    const size = (sizeUsd: number, loss: number | null): ExitCostAtSize =>
      ({ sizeUsd, executableLossPct: { value: loss, source: { provider: 'jupiter', endpoint: 'x', fetchedAt: 'x' } } }) as unknown as ExitCostAtSize;
    expect(largestSizeUnderLimit([size(20, 0.5), size(200, null), size(1000, 2)], 3)).toBe(1000);
    expect(largestSizeUnderLimit([size(20, 4), size(200, null)], 3)).toBeNull();
    expect(largestSizeUnderLimit([], 3)).toBeNull();
  });

  it('reports "no route" on the buy leg as a finding and does not ask for a sell', async () => {
    // A real answer: status 400, errorCode TOKEN_NOT_TRADABLE.
    const { fetch, calls } = stubFetch({ 'buy:200000000': { status: 400, body: raw('jupiter-error-not-tradable') } });
    const res = await quoteExitCost({ mint: MID, sizeUsd: 200, otherSizesUsd: [], pool: midPool() }, { fetch, now: () => NOW });
    const at = res.sizes[0]!;
    expect(calls).toHaveLength(1);
    expect(at.buy).toBeNull();
    expect(at.sell).toBeNull();
    expect(at.usdBack).toBeNull();
    expect(at.errorKind).toBe('no_route');
    expect(at.error).toBe('Jupiter: no route to buy this token (TOKEN_NOT_TRADABLE)');
    expect(at.executableLossPct.value).toBeNull();
    expect(at.executableLossPct.note).toBe(at.error);
    expect(at.executableLossPct.source.endpoint).toBe(quoteEndpoint(USDC_MINT, MID, '200000000', 100));
    expect(at.gapPct).toBeNull();
    // The estimate does not depend on Jupiter and is still there.
    expect(at.reserveImpliedLossPct.value).toBeCloseTo(0.33572667, 7);
    expect(res.largestSizeUnderLimit.sizeUsd).toBeNull();
  });

  it('reports "no route" on the sell leg: the token can be bought and not sold', async () => {
    // Hand-written body with Jupiter's code for "no route".
    const { fetch } = stubFetch({
      'buy:200000000': RECORDED['buy:200000000']!,
      'sell:64554533003': { status: 400, body: JSON.stringify({ error: 'Could not find any route', errorCode: 'COULD_NOT_FIND_ANY_ROUTE' }) },
    });
    const at = (await quoteExitCost({ mint: MID, sizeUsd: 200, otherSizesUsd: [], pool: midPool() }, { fetch, now: () => NOW })).sizes[0]!;
    expect(at.buy).not.toBeNull();
    expect(at.sell).toBeNull();
    expect(at.errorKind).toBe('no_route');
    expect(at.error).toBe('Jupiter: no route to sell this token (COULD_NOT_FIND_ANY_ROUTE)');
    expect(at.executableLossPct.value).toBeNull();
    expect(at.quotedAt).toEqual({ buy: '2026-12-15T04:53:00.000Z', sell: null });
  });

  it('one size failing does not stop the others', async () => {
    const { fetch } = stubFetch({ ...LADDER, 'buy:1000000000': { status: 400, body: JSON.stringify({ errorCode: 'NO_ROUTES_FOUND' }) } });
    const res = await quoteExitCost({ mint: MID, sizeUsd: 200, pool: midPool() }, { fetch, now: () => NOW });
    expect(res.sizes.map((s) => s.executableLossPct.value)).toEqual([0.5, 1.485853, null]);
    expect(res.sizes[2]!.errorKind).toBe('no_route');
    expect(res.largestSizeUnderLimit.sizeUsd).toBe(200);
  });

  it('retries once after a 429, then gives up as "no data", not as "no route"', async () => {
    const waits: number[] = [];
    const sleep = async (ms: number): Promise<void> => {
      waits.push(ms);
    };
    const limited: Reply = { status: 429, body: 'Too Many Requests' };

    const once = stubFetch({ ...RECORDED, 'buy:200000000': [limited, RECORDED['buy:200000000']!] });
    const ok = await quoteExitCost({ mint: MID, sizeUsd: 200, otherSizesUsd: [], pool: midPool() }, { fetch: once.fetch, now: () => NOW, sleep });
    expect(ok.sizes[0]!.executableLossPct.value).toBe(1.485853);
    expect(once.calls).toHaveLength(3);
    expect(waits).toEqual([RETRY_AFTER_429_MS]);

    waits.length = 0;
    const twice = stubFetch({ 'buy:200000000': { ...limited, headers: { 'retry-after': '2' } } });
    const failed = await quoteExitCost({ mint: MID, sizeUsd: 200, otherSizesUsd: [], pool: midPool() }, { fetch: twice.fetch, now: () => NOW, sleep });
    expect(twice.calls).toHaveLength(2);
    expect(waits).toEqual([2000]); // Retry-After: 2 seconds
    expect(failed.sizes[0]!.errorKind).toBe('unavailable');
    expect(failed.sizes[0]!.error).toBe('Jupiter: rate limit reached (429)');

    waits.length = 0;
    const long = stubFetch({ 'buy:200000000': { ...limited, headers: { 'retry-after': '600' } } });
    await quoteExitCost({ mint: MID, sizeUsd: 200, otherSizesUsd: [], pool: midPool() }, { fetch: long.fetch, now: () => NOW, sleep });
    expect(waits).toEqual([5000]); // never waits longer than 5 s
  });

  it('reports a timeout, a failed request and an unusable answer as "no data"', async () => {
    const run = async (fetch: FetchLike, timeoutMs = 10_000): Promise<ExitCostAtSize> =>
      (await quoteExitCost({ mint: MID, sizeUsd: 200, otherSizesUsd: [], pool: midPool() }, { fetch, now: () => NOW, timeoutMs })).sizes[0]!;

    const hangs: FetchLike = (_url, init) => new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    const timedOut = await run(hangs, 5);
    expect(timedOut.errorKind).toBe('unavailable');
    expect(timedOut.error).toBe('Jupiter: no answer in time');

    const refused = await run(async () => {
      throw new Error('ECONNREFUSED');
    });
    expect(refused.error).toBe('Jupiter: request failed');
    expect(refused.errorKind).toBe('unavailable');

    expect((await run(stubFetch({ 'buy:200000000': { status: 200, body: '<html>' } }).fetch)).error).toBe('Jupiter: answer is not JSON');
    expect((await run(stubFetch({ 'buy:200000000': { status: 500, body: 'oops' } }).fetch)).error).toBe('Jupiter: unexpected status (500)');
    // An error code that does not mean "no route" is not turned into one, and its free text is not passed on.
    const other = await run(stubFetch({ 'buy:200000000': { status: 400, body: JSON.stringify({ error: 'secret text', errorCode: 'INVALID_AMOUNT' }) } }).fetch);
    expect(other.error).toBe('Jupiter: unexpected status (400, INVALID_AMOUNT)');
    expect(other.errorKind).toBe('unavailable');
    // A quote for another amount than the one asked is not used.
    const wrong = await run(stubFetch({ 'buy:200000000': { status: 200, body: quoteBody(USDC_MINT, MID, '100000000', '5') } }).fetch);
    expect(wrong.error).toBe('Jupiter: answer is not a quote for this request');
    expect(wrong.executableLossPct.value).toBeNull();
  });

  it('has no estimate when CoinGecko gave no pool or no reserve, and says why', async () => {
    const noPool: Sourced<PoolSummary> = { value: null, source: POOLS_SOURCE, note: 'not found (404)' };
    const a = await quoteExitCost({ mint: MID, sizeUsd: 200, otherSizesUsd: [], pool: noPool }, { fetch: stubFetch(RECORDED).fetch, now: () => NOW });
    expect(a.sizes[0]!.executableLossPct.value).toBe(1.485853);
    expect(a.sizes[0]!.reserveImpliedLossPct).toEqual({ value: null, source: POOLS_SOURCE, note: 'not found (404)' });
    expect(a.sizes[0]!.gapPct).toBeNull();
    expect(a.reservePool).toEqual({ value: null, source: POOLS_SOURCE, note: 'not found (404)' });

    const pool = midPool();
    pool.value!.reserveUsd = null;
    const b = await quoteExitCost({ mint: MID, sizeUsd: 200, otherSizesUsd: [], pool }, { fetch: stubFetch(RECORDED).fetch, now: () => NOW });
    expect(b.sizes[0]!.reserveImpliedLossPct.value).toBeNull();
    expect(b.sizes[0]!.reserveImpliedLossPct.note).toBe('the pool has no reserve figure');
  });

  it('makes no request for something that is not a token to round-trip', async () => {
    for (const mint of ['not an address', USDC_MINT]) {
      const { fetch, calls } = stubFetch({});
      const res = await quoteExitCost({ mint, sizeUsd: 200, pool: midPool() }, { fetch, now: () => NOW });
      expect(calls).toHaveLength(0);
      expect(res.sizes).toHaveLength(3);
      for (const s of res.sizes) {
        expect(s.executableLossPct.value).toBeNull();
        expect(s.errorKind).toBe('unavailable');
        // No request was made, so no request is named: the source is not an endpoint and is never cited.
        expect(s.executableLossPct.source.endpoint).toBe(NOT_QUOTED);
        expect(s.executableLossPct.source.endpoint.startsWith('/')).toBe(false);
      }
    }
    await expect(quoteExitCost({ mint: MID, sizeUsd: 0, pool: midPool() }, { fetch: stubFetch({}).fetch })).rejects.toThrow(RangeError);
    await expect(quoteExitCost({ mint: MID, sizeUsd: 200, slippageBps: 1.5, pool: midPool() }, { fetch: stubFetch({}).fetch })).rejects.toThrow(RangeError);
  });
});
