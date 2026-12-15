// Akratos Exit Radar: the typed contract of the whole module.
//
// The module is self-contained: it imports nothing from the rest of the bot, only Node built-ins and
// the global fetch, so the folder can be exported as a repository of its own (scripts/export-radar.mjs).
//
// Three rules shape every type here:
//   1. Every figure carries where it came from: `Sourced<T>` pairs a value with the endpoint path and
//      the time of the fetch. The sheet prints those in a Sources footer.
//   2. A missing figure is `null`, and prints as "no data". Nothing is ever filled in with a guess.
//   3. CoinGecko fields and Akratos's own calculations are kept apart: the gates, the levels, the
//      exit cost and the verdict are computed here and are labelled as such (`CALCULATION_LABEL`).

// ---------------------------------------------------------------------------------------------
// Provenance
// ---------------------------------------------------------------------------------------------

/** Where a figure came from. */
export interface Source {
  /** Who served it. */
  provider: 'coingecko' | 'jupiter';
  /** The request path with its query, without host and without any key, e.g. `/onchain/networks/solana/tokens/<mint>/info`. */
  endpoint: string;
  /** When the response was received, ISO 8601 UTC. A cached answer keeps the time of its original fetch. */
  fetchedAt: string;
}

/** A value with its source. `value` is null when the source had no such figure or could not be read. */
export interface Sourced<T> {
  value: T | null;
  source: Source;
  /** Why `value` is null, in plain words ("not found (404)", "not reported"). Absent when there is a value. */
  note?: string;
}

/** A calendar time as an ISO 8601 UTC string, e.g. `2026-12-15T04:51:20Z`. */
export type IsoTime = string;

/** The fetch this module uses; the global `fetch` satisfies it. Tests pass a stub. */
export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<{ status: number; headers: { get(name: string): string | null }; text(): Promise<string> }>;

/** Milliseconds since the Unix epoch; `Date.now` satisfies it. Tests pass a fixed clock. */
export type Clock = () => number;

// ---------------------------------------------------------------------------------------------
// CoinGecko onchain data, as parsed by coingecko.ts
// ---------------------------------------------------------------------------------------------

/** The windows CoinGecko reports pool activity over. */
export type PoolWindow = 'm5' | 'm15' | 'm30' | 'h1' | 'h6' | 'h24';
export const POOL_WINDOWS: readonly PoolWindow[] = ['m5', 'm15', 'm30', 'h1', 'h6', 'h24'];

/**
 * Trade counts of a pool in one window (`attributes.transactions.<window>`).
 *
 * Whose buys and sells they are depends on the endpoint. In a trending or new list they are of the
 * pool's base token. In a token's top pools (`/tokens/{mint}?include=top_pools`) CoinGecko gives them
 * from the side of the token asked about, also in a pool where that token is the quote token (checked
 * live on 2026-12-15: a pool whose own endpoint reported 57 buys and 2 sells was listed under its
 * quote token with 2 buys and 57 sells).
 */
export interface PoolTxCounts {
  buys: number | null;
  sells: number | null;
  buyers: number | null;
  sellers: number | null;
}

/**
 * One pool, from a trending or new list (`data[]`) or from a token's top pools (`included[]`).
 * Every field is as CoinGecko reported it; null where the field was null, absent or not a number.
 */
export interface PoolSummary {
  /** Pool address (`attributes.address`). */
  address: string;
  /** e.g. "TWO / SOL" (`attributes.name`). */
  name: string;
  /** `relationships.dex.data.id`, e.g. "pumpswap". */
  dexId: string | null;
  /** Display name of the DEX, from `included[]` when the list was asked with `include=dex`; otherwise null. */
  dexName: string | null;
  /** Mint of the base token (`relationships.base_token.data.id` without its `solana_` prefix). */
  baseMint: string | null;
  /** Symbol of the base token from `included[]` (lists asked with `include=base_token`); otherwise null. */
  baseSymbol: string | null;
  baseName: string | null;
  quoteMint: string | null;
  quoteSymbol: string | null;
  /** `attributes.pool_created_at`. */
  createdAt: IsoTime | null;
  /**
   * `attributes.reserve_in_usd`: the USD value of BOTH sides of the pool. For a two-sided pool about
   * half of it is the quote side a seller is paid from.
   */
  reserveUsd: number | null;
  /** `attributes.base_token_price_usd`. */
  priceUsd: number | null;
  fdvUsd: number | null;
  /** `attributes.market_cap_usd`; often null on young tokens. */
  marketCapUsd: number | null;
  /** `attributes.price_change_percentage.<window>`, in percent (-5.9 means minus 5.9%). */
  priceChangePct: Record<PoolWindow, number | null>;
  /** `attributes.transactions.<window>`. */
  tx: Record<PoolWindow, PoolTxCounts>;
  /** `attributes.volume_usd.<window>`. */
  volumeUsd: Record<PoolWindow, number | null>;
}

/** What CoinGecko says about an authority or a honeypot check: its own word, and what it means. */
export interface ReportedFlag {
  /** The string as reported ("yes", "no", "unknown"); null when the field was null or absent. */
  reported: string | null;
  /**
   * true when reported "yes" (the authority exists, or the token is a honeypot), false when "no",
   * null for anything else. On Solana `is_honeypot` was "unknown" on every token read.
   */
  flag: boolean | null;
}

/** GT Score breakdown (`attributes.gt_score_details`), each 0 to 100. */
export interface GtScoreDetails {
  pool: number | null;
  transaction: number | null;
  creation: number | null;
  info: number | null;
  holders: number | null;
}

/** Holder figures (`attributes.holders`, marked Beta by CoinGecko). */
export interface HolderStats {
  /** `holders.count`. */
  count: number | null;
  /** `holders.distribution_percentage.top_10`: share of supply held by the 10 largest holders, percent. */
  top10Pct: number | null;
  /** `holders.distribution_percentage.11_20`. */
  next10Pct: number | null;
  /** `holders.distribution_percentage.21_40`. */
  next20Pct: number | null;
  /** `holders.distribution_percentage.rest`. */
  restPct: number | null;
  /** `holders.last_updated`. */
  lastUpdated: IsoTime | null;
}

/** Launchpad state (`attributes.launchpad_details`); the whole object is absent on tokens not from a launchpad. */
export interface LaunchpadDetails {
  graduationPct: number | null;
  completed: boolean | null;
  completedAt: IsoTime | null;
  migratedPoolAddress: string | null;
}

/** `/onchain/networks/solana/tokens/{mint}/info`. */
export interface TokenInfo {
  mint: string;
  name: string | null;
  symbol: string | null;
  decimals: number | null;
  coingeckoCoinId: string | null;
  /** `attributes.gt_score`, 0 to 100; null on tokens too new to be scored. */
  gtScore: number | null;
  gtScoreDetails: GtScoreDetails;
  gtVerified: boolean | null;
  /** `attributes.mint_authority`: "yes" means more supply can still be minted. */
  mintAuthority: ReportedFlag;
  /** `attributes.freeze_authority`: "yes" means token accounts can be frozen (a holder may be unable to sell). */
  freezeAuthority: ReportedFlag;
  /** `attributes.is_honeypot`, as reported. */
  honeypot: ReportedFlag;
  holders: HolderStats;
  /** `attributes.developer_holding_percentage`, percent. */
  developerHoldingPct: number | null;
  developerAddress: string | null;
  categories: string[];
  launchpad: LaunchpadDetails | null;
}

/** `/onchain/networks/solana/tokens/{mint}?include=top_pools`. */
export interface TokenPools {
  mint: string;
  name: string | null;
  symbol: string | null;
  decimals: number | null;
  priceUsd: number | null;
  fdvUsd: number | null;
  marketCapUsd: number | null;
  /**
   * `attributes.total_reserve_in_usd`, as reported. It is NOT the sum of the pools' `reserve_in_usd`
   * (on the recorded tokens it was 57% to 63% of the top pool alone), so depth is computed from
   * `pools[].reserveUsd`, never from this.
   */
  totalReserveUsd: number | null;
  /** `attributes.volume_usd.h24`. */
  volume24hUsd: number | null;
  /** `attributes.normalized_total_supply` (whole tokens). */
  totalSupply: number | null;
  launchpad: LaunchpadDetails | null;
  /**
   * The top pools in the order CoinGecko lists them (`relationships.top_pools.data`), each resolved
   * from `included[]`. The order is CoinGecko's, not by reserve: take the deepest with `deepestPool`.
   * `baseSymbol`, `quoteSymbol` and `dexName` are null here (this endpoint includes pools only).
   */
  pools: PoolSummary[];
}

/** One hourly candle of a pool (`attributes.ohlcv_list[]` = [time, open, high, low, close, volume]). Prices in USD. */
export interface Candle {
  /** Start of the hour, Unix seconds. */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volumeUsd: number;
}

export type TradeSide = 'buy' | 'sell';

/** One trade of a pool (`data[].attributes` of `/pools/{pool}/trades`). */
export interface Trade {
  txHash: string | null;
  /** `block_timestamp`. */
  time: IsoTime | null;
  /**
   * `kind`: "buy" means the pool's BASE token was bought, whichever token the sheet is about. Null
   * when it was neither "buy" nor "sell". For the side seen from one token use `tradeSideFor` in
   * risk.ts, which reads `fromMint` and `toMint`.
   */
  side: TradeSide | null;
  /** `volume_in_usd`. */
  volumeUsd: number | null;
  fromMint: string | null;
  toMint: string | null;
  /** `from_token_amount` / `to_token_amount`, in whole tokens. */
  fromAmount: number | null;
  toAmount: number | null;
  /** `tx_from_address`: the wallet that traded. */
  trader: string | null;
  /** `is_anomalous`. */
  anomalous: boolean | null;
}

// ---------------------------------------------------------------------------------------------
// Risk engine (risk.ts: pure functions, no I/O, no clock of their own)
// ---------------------------------------------------------------------------------------------

/** Printed wherever a gate, a level, the exit cost or the verdict is shown. */
export const CALCULATION_LABEL = "Akratos's own calculation, not a CoinGecko field";
/** Printed on every sheet (CoinGecko's attribution rule). */
export const ATTRIBUTION = 'Data by Coingecko API';
/** The live bot's deep link that opens the trade card of a mint; the user's own wallet signs there. */
export const DEEP_LINK_PREFIX = 'https://t.me/agentakratos_bot?start=t_';

/** The limits the engine judges by. All are Akratos's choices; the sheet states the ones it used. */
export interface RiskThresholds {
  /** Gate: the deepest pool must be at least this old, hours. */
  minPoolAgeHours: number;
  /** Gate: the deepest pool's `reserveUsd` must be at least this. */
  minReserveUsd: number;
  /** Gate: at least this many sells in the deepest pool's last hour (`tx.h1.sells`). */
  minSellsLastHour: number;
  /** Caution when the deepest pool is younger than this, hours. */
  cautionPoolAgeHours: number;
  /** Caution when the deepest pool's reserve is below this, USD. */
  cautionReserveUsd: number;
  /** Caution when the GT Score is below this. */
  cautionGtScore: number;
  /** Caution when the 10 largest holders have more than this share, percent. */
  cautionTop10Pct: number;
  /** Caution when the 24h drawdown (highest high to last close) is deeper than this, percent. */
  cautionDrawdownPct: number;
  /**
   * Caution when sells are more than this share of the last hour's trades by count (`sell_share_1h`),
   * or of the fetched recent trades by USD volume (`sell_volume_share`), percent.
   */
  cautionSellSharePct: number;
  /** Caution when the executable round trip at the user's size loses more than this, percent. */
  cautionExitLossPct: number;
  /** Avoid when the executable round trip at the user's size loses more than this, percent. */
  avoidExitLossPct: number;
}

export const DEFAULT_THRESHOLDS: RiskThresholds = {
  minPoolAgeHours: 1,
  minReserveUsd: 5_000,
  minSellsLastHour: 1,
  cautionPoolAgeHours: 24,
  cautionReserveUsd: 50_000,
  cautionGtScore: 50,
  cautionTop10Pct: 50,
  cautionDrawdownPct: 50,
  cautionSellSharePct: 70,
  cautionExitLossPct: 3,
  avoidExitLossPct: 10,
};

/**
 * Everything the engine reads, already fetched. Each part is `Sourced`: when a fetch failed its value
 * is null with a note (see `settle` in coingecko.ts) and the engine reports "no data" for what depended
 * on it. The engine never throws on missing data.
 */
export interface RiskInput {
  mint: string;
  /** The size the user asked about, USD. */
  sizeUsd: number;
  /** The moment the sheet is computed for (pool age is measured against it), ms since the epoch. */
  nowMs: number;
  info: Sourced<TokenInfo>;
  pools: Sourced<TokenPools>;
  /** Hourly candles of the reference pool priced in the token of the sheet, oldest first, at most 24. */
  candles: Sourced<Candle[]>;
  /** Recent trades of the reference pool, newest first. */
  trades: Sourced<Trade[]>;
  /** `/onchain/simple/networks/solana/token_price/{mint}`, USD. */
  priceUsd: Sourced<number>;
  /** The executable exit cost, when it was quoted; null when the quote step was skipped. */
  exit: ExitCostResult | null;
  thresholds: RiskThresholds;
}

export type GateId = 'freeze_authority' | 'mint_authority' | 'pool_age' | 'liquidity_floor' | 'no_sells' | 'no_exit_route';

/**
 * A hard gate. One `fail` makes the verdict Avoid. `no_data` never passes silently: it is shown as
 * "no data" and makes the verdict at best Caution.
 *
 *   freeze_authority  fail when info.freezeAuthority.flag === true
 *   mint_authority    fail when info.mintAuthority.flag === true
 *   pool_age          fail when the reference pool is younger than minPoolAgeHours
 *   liquidity_floor   fail when the reference pool's reserveUsd < minReserveUsd
 *   no_sells          fail when the sells of the token in the last hour, summed over every listed
 *                     pool (tx.h1.sells), are fewer than minSellsLastHour; one idle pool cannot fail it
 *
 * The reference pool ("deepest pool" on the sheet) is `deepestPool(pools, mint)`: the largest reserve
 * among the pools CoinGecko lists for the token (its top pools, at most 3), preferring pools where the
 * token is the base token and that traded in the last 24 hours.
 *   no_exit_route     fail when Jupiter answered that it has no route for a leg of the round trip at the
 *                     user's size (`errorKind === 'no_route'`); no_data when exit is null or the quote
 *                     failed for another reason (timeout, rate limit); pass when both legs were quoted
 */
export interface GateResult {
  id: GateId;
  /** Short name for the sheet, e.g. "Freeze authority". */
  label: string;
  status: 'pass' | 'fail' | 'no_data';
  /** What was observed, with its source; null value when there was nothing to observe. */
  observed: Sourced<string | number | boolean>;
  /** The limit it was judged against in words, e.g. "at least 1 h"; null when the gate has none. */
  threshold: string | null;
  /** One plain sentence, e.g. "Pool is 16.7 h old (limit: at least 1 h)". */
  detail: string;
}

export type MetricId =
  | 'gt_score'
  | 'top10_share'
  | 'holder_count'
  | 'pool_reserve'
  | 'pool_age'
  | 'liquidity_concentration'
  | 'drawdown_24h'
  | 'range_24h'
  | 'sell_share_1h'
  | 'sell_volume_share'
  | 'volume_24h';

export type MetricUnit = 'score' | 'pct' | 'usd' | 'count' | 'hours';

/**
 * One line of the risk sheet. Definitions (all on the reference pool, see `GateResult`, unless said otherwise):
 *
 *   gt_score                 info.gtScore
 *   top10_share              info.holders.top10Pct
 *   holder_count             info.holders.count
 *   pool_reserve             deepest pool's reserveUsd
 *   pool_age                 (nowMs - createdAt) in hours
 *   liquidity_concentration  reference pool's reserveUsd / sum of reserveUsd over the LISTED pools with
 *                            a reserve * 100. CoinGecko lists at most 3 pools here, so for a token with
 *                            more pools this is a share among those, not of all its liquidity; the
 *                            label says so. Shown, never judged
 *   drawdown_24h             (max high over the candles - last close) / max high * 100, >= 0
 *   range_24h                (max high - min low) / min low * 100 over the same candles; shown, never judged
 *   sell_share_1h            tx.h1.sells / (tx.h1.buys + tx.h1.sells) * 100; no data when both are 0
 *   sell_volume_share        USD volume of sells / USD volume of buys and sells * 100, over the fetched
 *                            recent trades that have a side and a volume. A sell is a trade that pays
 *                            the token of the sheet in (`fromMint === mint`), so the figure is right
 *                            when the token is the quote token of the pool; `note` states how many trades
 *                            and the time they span; no data when there are none or their volume is 0
 *   volume_24h               pools.volume24hUsd (all pools of the token); shown, never judged
 *
 * The two candle figures use only candles that started within 24 hours before `nowMs`; a pool that
 * did not trade in that time has no data for them.
 */
export interface RiskMetric {
  id: MetricId;
  label: string;
  value: Sourced<number>;
  unit: MetricUnit;
  /** Akratos's reading of the value against `RiskThresholds`; `no_data` when the value is null. */
  level: 'ok' | 'caution' | 'no_data';
  /** Why it is a caution, e.g. "above 50%"; null otherwise. */
  detail: string | null;
  /** What the figure covers when that is not fixed, e.g. "60 trades over 13 min". */
  note?: string;
}

export type VerdictRating = 'Avoid' | 'Caution' | 'Tradable';

/**
 * Akratos's own conclusion; never a CoinGecko field.
 *   Avoid     a gate failed, or the executable round trip at the user's size loses more than avoidExitLossPct
 *   Caution   no gate failed, but a gate, the exit cost or a judged metric has no data, or the exit cost
 *             is above cautionExitLossPct, or a metric is at caution level
 *   Tradable  every gate passed, the exit cost was quoted and is at most cautionExitLossPct, and every
 *             judged metric has data and is not at caution level
 * Judged metrics are those with a limit in `RiskThresholds`; holder_count, liquidity_concentration,
 * range_24h and volume_24h are shown for context and are not judged.
 */
export interface Verdict {
  rating: VerdictRating;
  /** The reasons in plain words, most serious first; at least one, also for Tradable. */
  reasons: string[];
  /** Always `CALCULATION_LABEL`. */
  label: string;
}

/** The whole result for one token, ready for render.ts. */
export interface RiskSheet {
  mint: string;
  symbol: string | null;
  name: string | null;
  /** The pool every pool figure was read from; null when the token has no listed pool. */
  pool: Sourced<PoolSummary>;
  priceUsd: Sourced<number>;
  sizeUsd: number;
  generatedAt: IsoTime;
  gates: GateResult[];
  metrics: RiskMetric[];
  exit: ExitCostResult | null;
  verdict: Verdict;
  /** One plain sentence, e.g. "Getting $200 out again costs about 1.5% right now." or "No exit quote: no data." */
  sentence: string;
  thresholds: RiskThresholds;
  /** Every distinct source used, for the Sources footer (deduplicated by provider + endpoint + fetchedAt). */
  sources: Source[];
  /** `DEEP_LINK_PREFIX + mint`. */
  deepLink: string;
}

/** risk.ts exports these (pure): */
export type DeepestPool = (pools: PoolSummary[], mint?: string) => PoolSummary | null;
export type EvaluateGates = (input: RiskInput) => GateResult[];
export type ComputeMetrics = (input: RiskInput) => RiskMetric[];
export type DecideVerdict = (gates: GateResult[], metrics: RiskMetric[], exit: ExitCostResult | null, sizeUsd: number, thresholds: RiskThresholds) => Verdict;
export type BuildRiskSheet = (input: RiskInput) => RiskSheet;

// ---------------------------------------------------------------------------------------------
// Exit cost (exit-cost.ts: Jupiter round trip + the estimate implied by CoinGecko reserves)
// ---------------------------------------------------------------------------------------------

/** USDC on Solana: what the round trip starts and ends in (6 decimals, so $1 = 1_000_000 units). */
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const USDC_DECIMALS = 6;
/** Wrapped SOL and USDT: with USDC, what long-tail pools are quoted in. */
export const WSOL_MINT = 'So11111111111111111111111111111111111111112';
export const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
/**
 * The base assets of Solana trading, by mint. They are not long-tail tokens: the radar gives no sheet
 * for them, and a pool quoted in one of them is a pool a USDC round trip can use directly.
 */
export const BASE_ASSETS: Readonly<Record<string, string>> = { [WSOL_MINT]: 'SOL', [USDC_MINT]: 'USDC', [USDT_MINT]: 'USDT' };
/** Keyless Jupiter quotes: GET {base}/swap/v1/quote?inputMint=&outputMint=&amount=&slippageBps=&swapMode=ExactIn */
export const JUPITER_BASE_URL = 'https://lite-api.jup.ag';
export const JUPITER_QUOTE_PATH = '/swap/v1/quote';

/** One Jupiter quote (one leg of the round trip). Amounts are in the token's smallest units, as decimal strings. */
export interface ExitQuote {
  leg: 'buy' | 'sell';
  inputMint: string;
  outputMint: string;
  /** `inAmount`. */
  inAmount: string;
  /** `outAmount`: what the route pays before slippage tolerance. The round trip is computed from this. */
  outAmount: string;
  /** `priceImpactPct` times 100, i.e. in percent (Jupiter reports a fraction: "0.0118" is 1.18%). */
  priceImpactPct: number | null;
  /** `routePlan[].swapInfo.label`, in order. */
  route: string[];
  /** `contextSlot`. */
  slot: number | null;
  source: Source;
}

/** The exit cost at one size. */
export interface ExitCostAtSize {
  sizeUsd: number;
  /** True for the size the user asked about. */
  isUserSize: boolean;
  /** USDC -> token for `sizeUsd`. Null when Jupiter gave no route or the call failed (see `error`). */
  buy: ExitQuote | null;
  /** token -> USDC for exactly the buy's `outAmount`. Null when there was no buy quote, no route or a failure. */
  sell: ExitQuote | null;
  /** USDC the sell leg pays out, in dollars (`sell.outAmount / 10^6`); null without both legs. */
  usdBack: number | null;
  /**
   * EXECUTABLE round-trip loss, percent: (buy.inAmount - sell.outAmount) / buy.inAmount * 100, on the
   * raw unit amounts. Includes pool fees and price impact of both legs on the routes Jupiter found at
   * that moment; excludes network fees, priority fees and the bot's fee. Null without both legs.
   * Its source is the Jupiter quote endpoint, with the sell leg's fetch time.
   */
  executableLossPct: Sourced<number>;
  /**
   * RESERVE-IMPLIED estimate, percent, from CoinGecko's `reserve_in_usd` of the deepest pool alone:
   * with Q = reserveUsd / 2 (the quote side of a two-sided constant-product pool) and s = sizeUsd,
   * each leg moves the price by s / (Q + s), so the estimate is (1 - (Q / (Q + s))^2) * 100.
   * No fees. It is the paper figure the executable loss is compared with, never the headline.
 * (Assumptions and their effect: `reserveImpliedLossPct` in exit-cost.ts.)
   * Null when the pool has no reserve figure. Its source is the CoinGecko token-pools endpoint.
   */
  reserveImpliedLossPct: Sourced<number>;
  /** executableLossPct - reserveImpliedLossPct, percentage points; null when either is null. */
  gapPct: number | null;
  /** When the two legs were quoted (the buy's and the sell's fetch time); null for a leg that was not quoted. */
  quotedAt: { buy: IsoTime | null; sell: IsoTime | null };
  /** Why a leg is missing, in plain words ("Jupiter: no route for this token"); null when both were quoted. */
  error: string | null;
  /**
   * `no_route`: Jupiter answered that it cannot route this leg (a finding about the token).
   * `unavailable`: the quote could not be had (timeout, rate limit, unexpected answer): no data.
   * null when both legs were quoted.
   */
  errorKind: 'no_route' | 'unavailable' | null;
}

export interface ExitCostRequest {
  mint: string;
  /** The size the user asked about, USD (> 0). */
  sizeUsd: number;
  /**
   * The other sizes to quote, USD. Default: a tenth and five times the user's size
   * (`DEFAULT_SIZE_MULTIPLIERS`), so the sheet shows how the cost grows.
   */
  otherSizesUsd?: number[];
  /** The reference pool of the token from CoinGecko (`deepestPool(pools, mint)`), for the reserve-implied estimate. */
  pool: Sourced<PoolSummary>;
  /** Slippage tolerance sent to Jupiter, basis points. It does not change `outAmount`. Default 100. */
  slippageBps?: number;
  /** The loss the "largest size under the limit" line is judged by, percent. Default `DEFAULT_THRESHOLDS.cautionExitLossPct`. */
  limitPct?: number;
}

export const DEFAULT_SIZE_MULTIPLIERS: readonly number[] = [0.1, 5];
export const DEFAULT_SLIPPAGE_BPS = 100;

export interface ExitCostResult {
  mint: string;
  /** `USDC_MINT`. */
  quoteMint: string;
  /** One entry per size, ascending by `sizeUsd`; exactly one has `isUserSize`. */
  sizes: ExitCostAtSize[];
  /**
   * The pool the reserve estimate was computed from, with its CoinGecko source. `pair` is the pool's
   * name ("TWO / SOL"). `otherSide` is the symbol of a base asset when the token's counterpart in the
   * pool is SOL, USDC or USDT, "other" when it is another token (a USDC round trip cannot trade
   * against that reserve directly, so the estimate is not like for like), null when it is not known.
   */
  reservePool: Sourced<{ address: string; reserveUsd: number; pair: string | null; otherSide: string | null }>;
  /**
   * The largest quoted size whose executable loss is at most `limitPct`; `sizeUsd` is null when none
   * of the quoted sizes is, or none could be quoted.
   */
  largestSizeUnderLimit: { limitPct: number; sizeUsd: number | null };
  /** Always `CALCULATION_LABEL`. */
  label: string;
  /** Stated on the sheet: an executable quote at one moment, not a promise of the price a later trade gets. */
  caveat: string;
}

export interface ExitCostDeps {
  fetch?: FetchLike;
  now?: Clock;
  /** Per-request timeout, ms. Default 10 000. */
  timeoutMs?: number;
  /** Default `JUPITER_BASE_URL`. */
  baseUrl?: string;
  /** Waits before the one retry after a 429. Default: a timer. Tests pass a stub. */
  sleep?: (ms: number) => Promise<void>;
}

/** exit-cost.ts exports these: */
export type ReserveImpliedLossPct = (reserveUsd: number, sizeUsd: number) => number;
export type ExecutableLossPct = (buyInAmount: string, sellOutAmount: string) => number;
/** Never throws on a failed or missing quote: the affected size carries `error` and null figures. */
export type QuoteExitCost = (req: ExitCostRequest, deps?: ExitCostDeps) => Promise<ExitCostResult>;
