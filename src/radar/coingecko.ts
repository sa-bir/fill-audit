// CoinGecko onchain client for the Exit Radar: seven endpoints of the Demo plan, each answer parsed
// into the types of types.ts and returned with its endpoint path and fetch time.
//
// - The key travels only in a request header. It is never put in a URL, a Source, an error or a log.
// - A field that is null, absent or malformed becomes null; nothing is filled in.
// - Lists are cached for 60 s and token info for 5 min; a cached answer keeps its original fetch time.
// - Calls are spaced by a sliding one-minute limit well under the Demo plan's 100 calls a minute.
// - Failures are typed (`CoinGeckoError.kind`), so a caller can print "no data" with the reason
//   (`settle`) instead of failing the whole sheet.

import {
  POOL_WINDOWS,
  type Candle,
  type Clock,
  type FetchLike,
  type GtScoreDetails,
  type HolderStats,
  type IsoTime,
  type LaunchpadDetails,
  type PoolSummary,
  type PoolTxCounts,
  type PoolWindow,
  type ReportedFlag,
  type Source,
  type Sourced,
  type TokenInfo,
  type TokenPools,
  type Trade,
} from './types.js';

export const DEMO_BASE_URL = 'https://api.coingecko.com/api/v3';
export const PRO_BASE_URL = 'https://pro-api.coingecko.com/api/v3';
export const DEMO_KEY_HEADER = 'x-cg-demo-api-key';
export const PRO_KEY_HEADER = 'x-cg-pro-api-key';
export const NETWORK = 'solana';

/** A trending or new list is read at most once in this long. */
export const LIST_TTL_MS = 60_000;
/** A token's info is read at most once in this long. */
export const TOKEN_INFO_TTL_MS = 5 * 60_000;
/** Pools, candles, trades and price of a token are read at most once in this long. */
export const MARKET_TTL_MS = 60_000;
export const DEFAULT_TIMEOUT_MS = 10_000;
/** Calls allowed in any 60 s (the Demo plan allows about 100; the monthly credit is the tighter limit). */
export const DEFAULT_MAX_CALLS_PER_MINUTE = 30;
const RATE_WINDOW_MS = 60_000;
const MAX_CACHE_ENTRIES = 500;
const MAX_BODY_CHARS = 4_000_000;
const SOLANA_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export type CoinGeckoErrorKind =
  | 'no_key' //         no key configured; no request was made
  | 'bad_input' //      not a Solana address; no request was made
  | 'unauthorized' //   401 or 403, or CoinGecko's error code for a wrong key or a key sent to the wrong host
  | 'not_found' //      404: CoinGecko does not know the token or pool
  | 'rate_limited' //   429
  | 'timeout' //        no answer within the timeout
  | 'network' //        the request failed before any answer
  | 'http' //           any other status that is not 200
  | 'bad_json' //       the body is not JSON
  | 'bad_shape'; //     JSON, but not the shape this endpoint returns

const KIND_TEXT: Record<CoinGeckoErrorKind, string> = {
  no_key: 'COINGECKO_API_KEY is not set',
  bad_input: 'not a Solana address',
  unauthorized: 'key refused or endpoint not on this plan',
  not_found: 'not found',
  rate_limited: 'rate limit reached',
  timeout: 'no answer in time',
  network: 'request failed',
  http: 'unexpected status',
  bad_json: 'answer is not JSON',
  bad_shape: 'answer has an unexpected shape',
};

export class CoinGeckoError extends Error {
  readonly kind: CoinGeckoErrorKind;
  /** The request path (never the key). */
  readonly endpoint: string;
  /** HTTP status, when there was an answer. */
  readonly status: number | null;
  /** Seconds to wait, from a 429's Retry-After header, when it gave one. */
  readonly retryAfterSec: number | null;
  /** When it failed, ISO 8601 UTC. */
  readonly at: IsoTime;
  /** CoinGecko's own `error_code` from the body of a refusal (10002, 10010, 10011, ...), when it sent one. */
  readonly code: number | null;

  constructor(kind: CoinGeckoErrorKind, endpoint: string, at: IsoTime, opts: { status?: number; retryAfterSec?: number | null; detail?: string; code?: number | null } = {}) {
    const status = opts.status ?? null;
    super(`CoinGecko ${endpoint}: ${KIND_TEXT[kind]}${status !== null ? ` (${status})` : ''}${opts.detail ? `: ${opts.detail}` : ''}`);
    this.name = 'CoinGeckoError';
    this.kind = kind;
    this.endpoint = endpoint;
    this.status = status;
    this.retryAfterSec = opts.retryAfterSec ?? null;
    this.at = at;
    this.code = opts.code ?? null;
  }

  /** The reason alone, for a "no data (...)" note. */
  get reason(): string {
    return `${KIND_TEXT[this.kind]}${this.status !== null ? ` (${this.status})` : ''}`;
  }
}

/**
 * Turns a failed read into a `Sourced` with a null value and the reason as its note, so the sheet
 * prints "no data" for that part. Anything that is not a CoinGeckoError is a bug and is rethrown.
 */
export async function settle<T>(read: Promise<Sourced<T>>): Promise<Sourced<T>> {
  try {
    return await read;
  } catch (err) {
    if (!(err instanceof CoinGeckoError)) throw err;
    return { value: null, source: { provider: 'coingecko', endpoint: err.endpoint, fetchedAt: err.at }, note: err.reason };
  }
}

// ---------------------------------------------------------------------------------------------
// Field readers: each returns null for anything that is not what the field should be
// ---------------------------------------------------------------------------------------------

type Json = Record<string, unknown>;

function obj(v: unknown): Json | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Json) : null;
}

function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/** A finite number, given as a number or as a decimal string (CoinGecko sends most amounts as strings). */
export function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string' || v.length > 400 || !/^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(v)) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function nonNegative(v: unknown): number | null {
  const n = num(v);
  return n !== null && n >= 0 ? n : null;
}

/** A share in percent, kept only when it is one (0 to 100). */
function share(v: unknown): number | null {
  const n = num(v);
  return n !== null && n >= 0 && n <= 100 ? n : null;
}

function count(v: unknown): number | null {
  const n = num(v);
  return n !== null && n >= 0 && Number.isInteger(n) ? n : null;
}

function str(v: unknown, max = 200): string | null {
  return typeof v === 'string' && v.length > 0 ? v.slice(0, max) : null;
}

function bool(v: unknown): boolean | null {
  return typeof v === 'boolean' ? v : null;
}

function address(v: unknown): string | null {
  return typeof v === 'string' && SOLANA_ADDRESS_RE.test(v) ? v : null;
}

/** An ISO time CoinGecko sent, kept as sent when it parses. */
function isoTime(v: unknown): IsoTime | null {
  return typeof v === 'string' && v.length <= 40 && Number.isFinite(Date.parse(v)) ? v : null;
}

/** "yes" / "no" / "unknown" (or a boolean) as reported, and what it means. */
function reportedFlag(v: unknown): ReportedFlag {
  if (typeof v === 'boolean') return { reported: v ? 'yes' : 'no', flag: v };
  const reported = str(v, 40);
  const word = reported?.toLowerCase();
  return { reported, flag: word === 'yes' ? true : word === 'no' ? false : null };
}

/** "solana_<address>" -> "<address>"; null when it is not an id of this network. */
function addressFromId(v: unknown): string | null {
  const prefix = `${NETWORK}_`;
  return typeof v === 'string' && v.startsWith(prefix) ? address(v.slice(prefix.length)) : null;
}

function relationshipId(item: Json, name: string): unknown {
  return obj(obj(obj(item['relationships'])?.[name])?.['data'])?.['id'];
}

function windows<T>(read: (w: PoolWindow) => T): Record<PoolWindow, T> {
  const out = {} as Record<PoolWindow, T>;
  for (const w of POOL_WINDOWS) out[w] = read(w);
  return out;
}

function launchpad(v: unknown): LaunchpadDetails | null {
  const l = obj(v);
  if (!l) return null;
  return {
    graduationPct: share(l['graduation_percentage']),
    completed: bool(l['completed']),
    completedAt: isoTime(l['completed_at']),
    migratedPoolAddress: address(l['migrated_destination_pool_address']),
  };
}

// ---------------------------------------------------------------------------------------------
// Parsers (exported for tests; each takes the decoded JSON body)
// ---------------------------------------------------------------------------------------------

class ShapeError extends Error {}

/** `included[]` of a JSON:API answer, by "type:id". */
function includedIndex(body: Json): Map<string, Json> {
  const index = new Map<string, Json>();
  for (const raw of arr(body['included'])) {
    const item = obj(raw);
    const type = str(item?.['type'], 40);
    const id = str(item?.['id']);
    if (item && type && id) index.set(`${type}:${id}`, item);
  }
  return index;
}

/** One pool object (`type: "pool"`), with token symbols and the DEX name looked up in `included` when present. */
export function parsePool(raw: unknown, included: Map<string, Json> = new Map()): PoolSummary | null {
  const item = obj(raw);
  const a = obj(item?.['attributes']);
  if (!item || !a) return null;
  const poolAddress = address(a['address']) ?? addressFromId(item['id']);
  if (!poolAddress) return null;
  const baseId = relationshipId(item, 'base_token');
  const quoteId = relationshipId(item, 'quote_token');
  const dexId = str(relationshipId(item, 'dex'), 80);
  const base = obj(included.get(`token:${String(baseId)}`)?.['attributes']);
  const quote = obj(included.get(`token:${String(quoteId)}`)?.['attributes']);
  const dex = dexId ? obj(included.get(`dex:${dexId}`)?.['attributes']) : null;
  const change = obj(a['price_change_percentage']);
  const tx = obj(a['transactions']);
  const volume = obj(a['volume_usd']);
  return {
    address: poolAddress,
    name: str(a['name']) ?? '',
    dexId,
    dexName: str(dex?.['name'], 80),
    baseMint: addressFromId(baseId),
    baseSymbol: str(base?.['symbol'], 40),
    baseName: str(base?.['name'], 80),
    quoteMint: addressFromId(quoteId),
    quoteSymbol: str(quote?.['symbol'], 40),
    createdAt: isoTime(a['pool_created_at']),
    reserveUsd: nonNegative(a['reserve_in_usd']),
    priceUsd: nonNegative(a['base_token_price_usd']),
    fdvUsd: nonNegative(a['fdv_usd']),
    marketCapUsd: nonNegative(a['market_cap_usd']),
    priceChangePct: windows((w) => num(change?.[w])),
    tx: windows((w): PoolTxCounts => {
      const t = obj(tx?.[w]);
      return { buys: count(t?.['buys']), sells: count(t?.['sells']), buyers: count(t?.['buyers']), sellers: count(t?.['sellers']) };
    }),
    volumeUsd: windows((w) => nonNegative(volume?.[w])),
  };
}

/** `/trending_pools` and `/new_pools`: the pools in the order CoinGecko lists them. Entries that are not pools are skipped. */
export function parsePoolList(body: unknown): PoolSummary[] {
  const b = obj(body);
  if (!b || !Array.isArray(b['data'])) throw new ShapeError('data is not a list');
  const included = includedIndex(b);
  const out: PoolSummary[] = [];
  for (const raw of b['data']) {
    const pool = parsePool(raw, included);
    if (pool) out.push(pool);
  }
  return out;
}

function tokenAttributes(body: unknown): { b: Json; a: Json; mint: string } {
  const b = obj(body);
  const data = obj(b?.['data']);
  const a = obj(data?.['attributes']);
  if (!b || !data || !a) throw new ShapeError('data.attributes is missing');
  const mint = address(a['address']) ?? addressFromId(data['id']);
  if (!mint) throw new ShapeError('token address is missing');
  return { b, a, mint };
}

/** `/tokens/{mint}/info`. */
export function parseTokenInfo(body: unknown): TokenInfo {
  const { a, mint } = tokenAttributes(body);
  const details = obj(a['gt_score_details']);
  const gtScoreDetails: GtScoreDetails = {
    pool: share(details?.['pool']),
    transaction: share(details?.['transaction']),
    creation: share(details?.['creation']),
    info: share(details?.['info']),
    holders: share(details?.['holders']),
  };
  const h = obj(a['holders']);
  const dist = obj(h?.['distribution_percentage']);
  const holders: HolderStats = {
    count: count(h?.['count']),
    top10Pct: share(dist?.['top_10']),
    next10Pct: share(dist?.['11_20']),
    next20Pct: share(dist?.['21_40']),
    restPct: share(dist?.['rest']),
    lastUpdated: isoTime(h?.['last_updated']),
  };
  return {
    mint,
    name: str(a['name'], 80),
    symbol: str(a['symbol'], 40),
    decimals: count(a['decimals']),
    coingeckoCoinId: str(a['coingecko_coin_id'], 120),
    gtScore: share(a['gt_score']),
    gtScoreDetails,
    gtVerified: bool(a['gt_verified']),
    mintAuthority: reportedFlag(a['mint_authority']),
    freezeAuthority: reportedFlag(a['freeze_authority']),
    honeypot: reportedFlag(a['is_honeypot']),
    holders,
    developerHoldingPct: share(a['developer_holding_percentage']),
    developerAddress: address(a['developer_address']),
    categories: arr(a['categories']).flatMap((c) => str(c, 80) ?? []),
    launchpad: launchpad(a['launchpad_details']),
  };
}

/** `/tokens/{mint}?include=top_pools`. */
export function parseTokenPools(body: unknown): TokenPools {
  const { b, a, mint } = tokenAttributes(body);
  const included = includedIndex(b);
  const pools: PoolSummary[] = [];
  const listed = arr(obj(obj(obj(b['data'])?.['relationships'])?.['top_pools'])?.['data']);
  for (const ref of listed) {
    const pool = parsePool(included.get(`pool:${String(obj(ref)?.['id'])}`));
    if (pool) pools.push(pool);
  }
  return {
    mint,
    name: str(a['name'], 80),
    symbol: str(a['symbol'], 40),
    decimals: count(a['decimals']),
    priceUsd: nonNegative(a['price_usd']),
    fdvUsd: nonNegative(a['fdv_usd']),
    marketCapUsd: nonNegative(a['market_cap_usd']),
    totalReserveUsd: nonNegative(a['total_reserve_in_usd']),
    volume24hUsd: nonNegative(obj(a['volume_usd'])?.['h24']),
    totalSupply: nonNegative(a['normalized_total_supply']),
    launchpad: launchpad(a['launchpad_details']),
    pools,
  };
}

/**
 * `/pools/{pool}/ohlcv/hour`: candles oldest first (CoinGecko sends newest first). A row that is not
 * six finite numbers with positive prices is dropped, not repaired.
 */
export function parseOhlcv(body: unknown): Candle[] {
  const list = obj(obj(obj(body)?.['data'])?.['attributes'])?.['ohlcv_list'];
  if (!Array.isArray(list)) throw new ShapeError('data.attributes.ohlcv_list is not a list');
  const out: Candle[] = [];
  for (const raw of list) {
    const row = arr(raw).map((v) => (typeof v === 'number' && Number.isFinite(v) ? v : null));
    const [time, open, high, low, close, volumeUsd] = row;
    if (row.length < 6 || time == null || open == null || high == null || low == null || close == null || volumeUsd == null) continue;
    if (time <= 0 || open <= 0 || high <= 0 || low <= 0 || close <= 0 || volumeUsd < 0) continue;
    out.push({ time, open, high, low, close, volumeUsd });
  }
  return out.sort((x, y) => x.time - y.time);
}

/** `/pools/{pool}/trades`: in the order CoinGecko sends them (newest first). */
export function parseTrades(body: unknown): Trade[] {
  const b = obj(body);
  if (!b || !Array.isArray(b['data'])) throw new ShapeError('data is not a list');
  const out: Trade[] = [];
  for (const raw of b['data']) {
    const a = obj(obj(raw)?.['attributes']);
    if (!a) continue;
    const kind = a['kind'];
    out.push({
      txHash: str(a['tx_hash'], 120),
      time: isoTime(a['block_timestamp']),
      side: kind === 'buy' || kind === 'sell' ? kind : null,
      volumeUsd: nonNegative(a['volume_in_usd']),
      fromMint: address(a['from_token_address']),
      toMint: address(a['to_token_address']),
      fromAmount: nonNegative(a['from_token_amount']),
      toAmount: nonNegative(a['to_token_amount']),
      trader: address(a['tx_from_address']),
      anomalous: bool(a['is_anomalous']),
    });
  }
  return out;
}

/** `/simple/networks/solana/token_price/{mint}`: the USD price, or null when CoinGecko has none for the mint. */
export function parseTokenPrice(body: unknown, mint: string): number | null {
  const prices = obj(obj(obj(obj(body)?.['data'])?.['attributes'])?.['token_prices']);
  if (!prices) throw new ShapeError('data.attributes.token_prices is missing');
  const n = num(prices[mint]);
  return n !== null && n > 0 ? n : null;
}

/** CoinGecko's error codes for a key problem, whatever HTTP status carries them. */
export const ERROR_CODE_MISSING_KEY = 10002;
/** A paid key was sent to the Demo host: it belongs on pro-api.coingecko.com. */
export const ERROR_CODE_PRO_KEY_ON_DEMO_HOST = 10010;
/** A Demo key was sent to the Pro host: it belongs on api.coingecko.com. */
export const ERROR_CODE_DEMO_KEY_ON_PRO_HOST = 10011;
const KEY_ERROR_CODES: ReadonlySet<number> = new Set([ERROR_CODE_MISSING_KEY, ERROR_CODE_PRO_KEY_ON_DEMO_HOST, ERROR_CODE_DEMO_KEY_ON_PRO_HOST]);

/**
 * CoinGecko's `error_code` from the body of an answer that is not 200: `{"status":{"error_code":N}}`
 * or `{"error_code":N}`. Only the number is read, never the message. Null when there is none.
 */
export function parseErrorCode(text: string): number | null {
  if (text.length > 20_000) return null;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  const b = obj(body);
  const code = obj(b?.['status'])?.['error_code'] ?? b?.['error_code'];
  return typeof code === 'number' && Number.isInteger(code) && code >= 0 && code < 1_000_000 ? code : null;
}

// ---------------------------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------------------------

export interface CoinGeckoOptions {
  /** The key; sent only as a header. */
  apiKey?: string;
  /** true: the Pro host and header. Default: the Demo host and header. */
  pro?: boolean;
  /** Overrides the host (tests). No trailing slash. */
  baseUrl?: string;
  fetch?: FetchLike;
  now?: Clock;
  /** Waits this many ms (the rate limiter uses it). Tests pass one that advances their clock. */
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  maxCallsPerMinute?: number;
}

/** Options from the environment: COINGECKO_API_KEY, and COINGECKO_PRO=1 for the Pro host. */
export function optionsFromEnv(env: Record<string, string | undefined> = process.env): CoinGeckoOptions {
  const pro = env['COINGECKO_PRO'];
  return { apiKey: env['COINGECKO_API_KEY']?.trim(), pro: pro === '1' || pro === 'true' };
}

interface CacheEntry {
  expiresAt: number;
  value: Promise<Sourced<unknown>>;
}

export class CoinGeckoClient {
  private readonly apiKey: string;
  private readonly keyHeader: string;
  private readonly baseUrl: string;
  private readonly fetchFn: FetchLike;
  private readonly now: Clock;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;
  private readonly maxCallsPerMinute: number;
  private readonly cache = new Map<string, CacheEntry>();
  /** Start times of the calls made in the last minute, oldest first. */
  private readonly recentCalls: number[] = [];
  /** Requests that reached the network (not served from cache), for tests and the CLI's footer. */
  networkCalls = 0;

  constructor(opts: CoinGeckoOptions = {}) {
    this.apiKey = opts.apiKey ?? '';
    this.keyHeader = opts.pro ? PRO_KEY_HEADER : DEMO_KEY_HEADER;
    this.baseUrl = opts.baseUrl ?? (opts.pro ? PRO_BASE_URL : DEMO_BASE_URL);
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxCallsPerMinute = Math.max(1, opts.maxCallsPerMinute ?? DEFAULT_MAX_CALLS_PER_MINUTE);
  }

  /** Trending Solana pools, in CoinGecko's order (20 on the Demo plan). */
  trendingPools(): Promise<Sourced<PoolSummary[]>> {
    return this.read(`/onchain/networks/${NETWORK}/trending_pools?include=base_token,quote_token,dex`, LIST_TTL_MS, parsePoolList);
  }

  /** The newest Solana pools, newest first. */
  newPools(): Promise<Sourced<PoolSummary[]>> {
    return this.read(`/onchain/networks/${NETWORK}/new_pools?include=base_token,quote_token,dex`, LIST_TTL_MS, parsePoolList);
  }

  /** GT Score, authorities, holders. */
  tokenInfo(mint: string): Promise<Sourced<TokenInfo>> {
    return this.readFor(mint, (m) => `/onchain/networks/${NETWORK}/tokens/${m}/info`, TOKEN_INFO_TTL_MS, parseTokenInfo);
  }

  /** The token's market figures and its top pools. */
  tokenPools(mint: string): Promise<Sourced<TokenPools>> {
    return this.readFor(mint, (m) => `/onchain/networks/${NETWORK}/tokens/${m}?include=top_pools`, MARKET_TTL_MS, parseTokenPools);
  }

  /**
   * Hourly candles of a pool, oldest first; `limit` of them at most (1 to 1000, default 24).
   * Without `tokenMint` the prices are of the pool's base token. With it (`&token=<mint>`) they are
   * of that token: needed when the token asked about is the pool's quote token.
   */
  poolOhlcvHour(pool: string, limit = 24, tokenMint?: string): Promise<Sourced<Candle[]>> {
    const n = Number.isInteger(limit) ? Math.min(1000, Math.max(1, limit)) : 24;
    if (tokenMint !== undefined && !SOLANA_ADDRESS_RE.test(tokenMint)) {
      return Promise.reject(new CoinGeckoError('bad_input', `/onchain/networks/${NETWORK}/pools/<address>/ohlcv/hour`, this.iso()));
    }
    const token = tokenMint !== undefined ? `&token=${tokenMint}` : '';
    return this.readFor(pool, (p) => `/onchain/networks/${NETWORK}/pools/${p}/ohlcv/hour?limit=${n}${token}`, MARKET_TTL_MS, parseOhlcv);
  }

  /**
   * The pool's most recent trades, newest first (up to 300, from the last 24 hours). Always read
   * without a `token` parameter: with one CoinGecko flips `kind` but also swaps the from and to
   * tokens of each trade (seen live on 2026-12-15), so the side of a trade is derived from the
   * default answer's `from_token_address` instead (`tradeSideFor` in risk.ts).
   */
  poolTrades(pool: string): Promise<Sourced<Trade[]>> {
    return this.readFor(pool, (p) => `/onchain/networks/${NETWORK}/pools/${p}/trades`, MARKET_TTL_MS, parseTrades);
  }

  /** The token's USD price; a null value with a note when CoinGecko has no price for it. */
  async tokenPrice(mint: string): Promise<Sourced<number>> {
    const sourced = await this.readFor(mint, (m) => `/onchain/simple/networks/${NETWORK}/token_price/${m}`, MARKET_TTL_MS, (body) => parseTokenPrice(body, mint));
    return sourced.value === null ? { ...sourced, note: 'no price for this token' } : sourced;
  }

  private readFor<T>(addr: string, path: (addr: string) => string, ttlMs: number, parse: (body: unknown) => T | null): Promise<Sourced<T>> {
    if (!SOLANA_ADDRESS_RE.test(addr)) {
      // The address is not echoed into the endpoint: it is whatever the caller typed.
      return Promise.reject(new CoinGeckoError('bad_input', path('<address>'), this.iso()));
    }
    return this.read(path(addr), ttlMs, parse);
  }

  /** One cached read. Callers asking for the same endpoint while a request is in flight share it. */
  private read<T>(endpoint: string, ttlMs: number, parse: (body: unknown) => T | null): Promise<Sourced<T>> {
    const now = this.now();
    const hit = this.cache.get(endpoint);
    if (hit && hit.expiresAt > now) return hit.value as Promise<Sourced<T>>;
    const value = this.request(endpoint, parse);
    const entry: CacheEntry = { expiresAt: now + ttlMs, value };
    this.cache.delete(endpoint);
    this.cache.set(endpoint, entry);
    if (this.cache.size > MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    // A failure is not cached: the next caller tries again.
    value.catch(() => {
      if (this.cache.get(endpoint) === entry) this.cache.delete(endpoint);
    });
    return value;
  }

  private iso(): IsoTime {
    return new Date(this.now()).toISOString();
  }

  /** Waits until a call fits in the sliding minute, then records it. */
  private async takeSlot(): Promise<void> {
    for (;;) {
      const now = this.now();
      while (this.recentCalls.length > 0 && now - (this.recentCalls[0] ?? 0) >= RATE_WINDOW_MS) this.recentCalls.shift();
      if (this.recentCalls.length < this.maxCallsPerMinute) {
        this.recentCalls.push(now);
        return;
      }
      await this.sleep(Math.max(1, (this.recentCalls[0] ?? now) + RATE_WINDOW_MS - now));
    }
  }

  private async request<T>(endpoint: string, parse: (body: unknown) => T | null): Promise<Sourced<T>> {
    if (!this.apiKey) throw new CoinGeckoError('no_key', endpoint, this.iso());
    await this.takeSlot();
    this.networkCalls += 1;

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    let status: number;
    let retryAfter: string | null;
    let text: string;
    try {
      const res = await this.fetchFn(`${this.baseUrl}${endpoint}`, {
        method: 'GET',
        headers: { accept: 'application/json', [this.keyHeader]: this.apiKey },
        signal: controller.signal,
      });
      status = res.status;
      retryAfter = res.headers.get('retry-after');
      text = await res.text();
    } catch {
      // The cause is not passed on: a fetch error can quote the request, and the request holds the key.
      throw new CoinGeckoError(timedOut ? 'timeout' : 'network', endpoint, this.iso());
    } finally {
      clearTimeout(timer);
    }
    const at = this.iso();

    if (status !== 200) {
      // The body's error code tells a wrong key type apart from any other refusal, whatever the status.
      const code = parseErrorCode(text);
      const keyProblem = status === 401 || status === 403 || (code !== null && KEY_ERROR_CODES.has(code));
      const kind: CoinGeckoErrorKind = status === 429 ? 'rate_limited' : keyProblem ? 'unauthorized' : status === 404 ? 'not_found' : 'http';
      const wait = num(retryAfter);
      throw new CoinGeckoError(kind, endpoint, at, { status, code, retryAfterSec: kind === 'rate_limited' && wait !== null && wait >= 0 ? wait : null });
    }
    if (text.length > MAX_BODY_CHARS) throw new CoinGeckoError('bad_shape', endpoint, at, { status, detail: 'answer too large' });
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new CoinGeckoError('bad_json', endpoint, at, { status });
    }
    let value: T | null;
    try {
      value = parse(body);
    } catch (err) {
      if (err instanceof ShapeError) throw new CoinGeckoError('bad_shape', endpoint, at, { status, detail: err.message });
      throw err;
    }
    return { value, source: { provider: 'coingecko', endpoint, fetchedAt: at } satisfies Source };
  }
}
