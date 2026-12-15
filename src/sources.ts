// Network clients for Solana RPC and the CoinGecko onchain API.
// They talk through a tiny Http interface so the Worker, the CLI (curl) and the tests (fixtures)
// can each provide their own transport.

import type { Candle } from "./price";
import type { RpcTransaction } from "./parse";

export interface HttpResult {
  status: number;
  body: any;
  /** True when the answer came from a cache (no request spent against the rate limit). */
  cached?: boolean;
}
export interface Http {
  get(url: string, headers: Record<string, string>, cacheTtlSec?: number): Promise<HttpResult>;
  post(url: string, body: unknown): Promise<HttpResult>;
}

export interface Config {
  rpcUrl: string;
  /** Base for onchain endpoints, e.g. https://api.coingecko.com/api/v3/onchain */
  onchainBase: string;
  headers: Record<string, string>;
  /** Human label of the data source, shown in the report. */
  sourceLabel: string;
  /** Minimum gap between two live CoinGecko requests. */
  minIntervalMs: number;
  /** Live CoinGecko requests allowed in any 60 s window (Demo and keyless allow 30 per minute; we keep headroom). */
  perMinute: number;
  solUsdPool: string;
}

export interface Env {
  SOLANA_RPC_URL?: string;
  COINGECKO_API_KEY?: string;
  COINGECKO_PRO_API_KEY?: string;
  COINGECKO_ONCHAIN_BASE?: string;
  SOL_USD_POOL?: string;
}

/** Orca SOL/USDC whirlpool: deep, always trading, used to price SOL in USD per minute. */
export const DEFAULT_SOL_USD_POOL = "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE";

export function configFrom(env: Env): Config {
  const rpcUrl = env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
  const solUsdPool = env.SOL_USD_POOL || DEFAULT_SOL_USD_POOL;
  if (env.COINGECKO_PRO_API_KEY) {
    return {
      rpcUrl,
      solUsdPool,
      onchainBase: env.COINGECKO_ONCHAIN_BASE || "https://pro-api.coingecko.com/api/v3/onchain",
      headers: { "x-cg-pro-api-key": env.COINGECKO_PRO_API_KEY, accept: "application/json" },
      sourceLabel: "CoinGecko API (Pro)",
      minIntervalMs: 50,
      perMinute: 400,
    };
  }
  if (env.COINGECKO_API_KEY) {
    return {
      rpcUrl,
      solUsdPool,
      onchainBase: env.COINGECKO_ONCHAIN_BASE || "https://api.coingecko.com/api/v3/onchain",
      headers: { "x-cg-demo-api-key": env.COINGECKO_API_KEY, accept: "application/json" },
      sourceLabel: "CoinGecko API (Demo)",
      minIntervalMs: 250,
      perMinute: 25,
    };
  }
  return {
    rpcUrl,
    solUsdPool,
    // GeckoTerminal is CoinGecko's keyless onchain API: same JSON:API responses, no /onchain prefix.
    onchainBase: env.COINGECKO_ONCHAIN_BASE || "https://api.geckoterminal.com/api/v2",
    headers: { accept: "application/json" },
    sourceLabel: "CoinGecko onchain data (GeckoTerminal public API, no key)",
    // The keyless API refuses short bursts (seen 2026-12-15: 5 quick calls, then 429s), so keep the old spacing.
    minIntervalMs: 2100,
    perMinute: 25,
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The transport did not make a request because the invocation's request budget is used up
 * (a Cloudflare Workers Free invocation may make 50 outbound requests). The audit records it on the
 * transaction or token concerned as "request budget"; it is never reported as missing market data.
 */
export class RequestBudgetError extends Error {
  constructor(message = "request budget used up") {
    super(message);
    this.name = "RequestBudgetError";
  }
}

/** A failure that must fail the whole audit: it is never recorded on a single row and never cached. */
export class AuditFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuditFailure";
  }
}

/**
 * Sliding-window rate gate: at most `perMinute` live requests in any 60 s, at least `gapMs` apart.
 * One gate per API base and key, shared by every audit running in the same process / Worker isolate,
 * so concurrent audits do not add up past the plan's limit. Requests answered from a cache give
 * their slot back.
 */
export class RateGate {
  private stamps: number[] = [];
  constructor(
    private perMinute: number,
    private gapMs: number,
  ) {}

  async take(): Promise<number> {
    for (;;) {
      const now = Date.now();
      while (this.stamps.length && this.stamps[0] <= now - 60_000) this.stamps.shift();
      const last = this.stamps[this.stamps.length - 1] ?? -Infinity;
      const gapWait = last + this.gapMs - now;
      const windowWait = this.stamps.length >= this.perMinute ? this.stamps[0] + 60_000 - now : 0;
      const wait = Math.max(gapWait, windowWait);
      if (wait <= 0) {
        this.stamps.push(now);
        return now;
      }
      await sleep(wait);
    }
  }

  /** Give a slot back (the request never reached the API). */
  refund(stamp: number): void {
    const i = this.stamps.lastIndexOf(stamp);
    if (i >= 0) this.stamps.splice(i, 1);
  }
}

const gates = new Map<string, RateGate>();
export function gateFor(cfg: Config): RateGate {
  const key = `${cfg.onchainBase}|${JSON.stringify(cfg.headers)}|${cfg.perMinute}|${cfg.minIntervalMs}`;
  let g = gates.get(key);
  if (!g) gates.set(key, (g = new RateGate(cfg.perMinute, cfg.minIntervalMs)));
  return g;
}

/** Counts calls so the report can show how many requests an audit took. */
export interface Usage {
  rpcCalls: number;
  coingeckoCalls: number;
}

// ---------------- Solana RPC ----------------

export class Solana {
  /** Highest transaction version asked for; drops to 0 for the rest of the audit once the RPC refuses 1. */
  private maxVersion = 1;
  /** The first getTransaction of the audit: it finds out which version the RPC accepts. */
  private versionProbe: Promise<unknown> | null = null;
  constructor(
    private http: Http,
    private url: string,
    private usage: Usage,
  ) {}

  private async call(method: string, params: unknown[]): Promise<any> {
    for (let attempt = 0; ; attempt++) {
      this.usage.rpcCalls++;
      const r = await this.http.post(this.url, { jsonrpc: "2.0", id: 1, method, params });
      const rateLimited = r.status === 429 || r.body?.error?.code === 429;
      if (rateLimited && attempt < 4) {
        await sleep(1500 * (attempt + 1));
        continue;
      }
      if (r.status !== 200 || r.body?.error) {
        throw new Error(`Solana RPC ${method} failed: ${r.body?.error?.message ?? `HTTP ${r.status}`}`);
      }
      return r.body.result;
    }
  }

  async signatures(wallet: string, limit: number): Promise<Array<{ signature: string; err: unknown; blockTime: number | null }>> {
    return this.call("getSignaturesForAddress", [wallet, { limit }]);
  }

  /**
   * jsonParsed transaction. Asks for versions up to 1 (v1 transactions exist on mainnet); falls back to 0 for
   * RPCs that refuse 1. The first call of an audit settles that question before any other call goes out, so
   * the fallback costs one extra request per audit even when transactions are read several at a time.
   */
  async transaction(signature: string): Promise<RpcTransaction | null> {
    if (!this.versionProbe) {
      const first = this.read(signature);
      this.versionProbe = first.catch(() => {});
      return first;
    }
    await this.versionProbe;
    return this.read(signature);
  }

  private async read(signature: string): Promise<RpcTransaction | null> {
    const params = (v: number) => [signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: v, commitment: "confirmed" }];
    if (this.maxVersion === 0) return this.call("getTransaction", params(0));
    try {
      return await this.call("getTransaction", params(1));
    } catch (e) {
      if (/maxSupportedTransactionVersion|invalid param/i.test((e as Error).message)) {
        // Remember it: asking twice per transaction would double the audit's RPC requests.
        this.maxVersion = 0;
        return this.call("getTransaction", params(0));
      }
      throw e;
    }
  }
}

// ---------------- CoinGecko onchain ----------------

export interface PoolInfo {
  address: string;
  name: string;
  dex: string;
  reserveUsd: number;
  baseMint: string;
  quoteMint: string;
}

export interface OhlcvResult {
  candles: Candle[];
  baseSymbol?: string;
  quoteSymbol?: string;
  baseMint?: string;
  quoteMint?: string;
}

function toPoolInfo(p: any): PoolInfo {
  return {
    address: p.attributes.address,
    name: p.attributes.name,
    dex: p.relationships?.dex?.data?.id ?? "",
    reserveUsd: Number(p.attributes.reserve_in_usd ?? 0),
    baseMint: String(p.relationships?.base_token?.data?.id ?? "").replace(/^solana_/, ""),
    quoteMint: String(p.relationships?.quote_token?.data?.id ?? "").replace(/^solana_/, ""),
  };
}

export class CoinGecko {
  private gate: RateGate;
  constructor(
    private http: Http,
    private cfg: Config,
    private usage: Usage,
  ) {
    this.gate = gateFor(cfg);
  }

  private async get(path: string, ttl: number): Promise<any> {
    const url = this.cfg.onchainBase + path;
    for (let attempt = 0; ; attempt++) {
      const slot = await this.gate.take();
      const r = await this.http.get(url, this.cfg.headers, ttl);
      if (r.cached) this.gate.refund(slot);
      else this.usage.coingeckoCalls++;
      if (r.status === 429 && attempt < 4) {
        await sleep(5000 * (attempt + 1));
        continue;
      }
      if (r.status === 404) return null;
      if (r.status === 401 || r.status === 403) throw new Error(`CoinGecko refused the request (HTTP ${r.status}): check COINGECKO_API_KEY / COINGECKO_PRO_API_KEY`);
      if (r.status !== 200) throw new Error(`CoinGecko ${path.split("?")[0]} failed: HTTP ${r.status}`);
      return r.body;
    }
  }

  /**
   * GET /onchain/networks/solana/pools/multi/{addresses} — up to 30 pools in one request. Used to look up
   * the pools the swaps actually traded in, so most tokens need no /tokens/{mint}/pools call.
   */
  async poolsMulti(addresses: string[]): Promise<PoolInfo[]> {
    if (addresses.length === 0) return [];
    const body = await this.get(`/networks/solana/pools/multi/${[...addresses].sort().join(",")}`, 3600);
    return (body?.data ?? []).map(toPoolInfo);
  }

  /** GET /onchain/networks/solana/tokens/{mint}/pools — the token's pools, top ones first. */
  async tokenPools(mint: string): Promise<PoolInfo[]> {
    const body = await this.get(`/networks/solana/tokens/${mint}/pools?page=1`, 3600);
    if (!body?.data) return [];
    return body.data.map(toPoolInfo);
  }

  /**
   * GET /onchain/networks/solana/pools/{pool}/ohlcv/minute — 1-minute candles in USD for `mint`'s side
   * of the pool, ending before `beforeTs`.
   */
  async minuteCandles(pool: string, mint: string, beforeTs: number, limit: number): Promise<OhlcvResult> {
    const past = beforeTs < Date.now() / 1000 - 300;
    const path =
      `/networks/solana/pools/${pool}/ohlcv/minute?aggregate=1&before_timestamp=${beforeTs}` +
      `&limit=${limit}&currency=usd&token=${mint}`;
    const body = await this.get(path, past ? 86400 : 60);
    const list: Candle[] = body?.data?.attributes?.ohlcv_list ?? [];
    return {
      candles: list.map((c) => c.map(Number) as Candle).sort((a, b) => a[0] - b[0]),
      baseSymbol: body?.meta?.base?.symbol,
      quoteSymbol: body?.meta?.quote?.symbol,
      baseMint: body?.meta?.base?.address,
      quoteMint: body?.meta?.quote?.address,
    };
  }
}
