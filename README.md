# Fill Audit by Akratos

**Paste a Solana wallet and see what its swaps really cost: every fill checked against the market price that minute, using CoinGecko onchain data.**

Memecoin traders see a chart price and pay something else. The gap is price impact, pool fees, protocol and creator fees, bot fees and tips. It never shows up as a line item, so most people never add it up. Fill Audit reads a wallet's recent swaps from Solana, prices each one against CoinGecko's 1-minute pool candles, and shows the total: *"You paid $114.60 in hidden slippage on 15 swaps."* It also shows which tokens, which routes and which single swaps cost the most.

Built for the CoinGecko × Superteam **Long Tail** hackathon, track *Trading & Financial Markets*.

**Live:** https://fill-audit.sabirweb3.workers.dev (paste a wallet, or try the sample links). Tried live on 2026-12-15: a 25-transaction audit takes about 20 s on a free CoinGecko Demo key. The Worker needs `SOLANA_RPC_URL` set to an RPC provider (the public mainnet RPC refuses Cloudflare Workers).
Built from 1 Dec 2026 for Long Tail. It is a new tool, separate from the Akratos Telegram bot.

## What you get

- **Headline:** total hidden cost in USD, the number of swaps priced, and the volume-weighted average slippage in basis points.
- **Split** (for swaps that went through a single pool against SOL): what was **paid outside the pool** (protocol, creator and bot fees, tips) versus what was **lost inside the pool** (price impact and LP fee).
- **Chart** of signed slippage per swap over time.
- **By token** and **by route** (Jupiter, PumpSwap, pump.fun, Raydium, Meteora, Orca and others, detected from program ids).
- **Every swap:** fill price, market price, the low–high range of that minute's candle (with a marker showing where the fill landed), slippage in bps, cost in USD, the part paid outside the pool, route, a confidence level, and a Solscan link. The three worst fills are highlighted.
- **Honest gaps:** swaps that cannot be priced say why and are never estimated. Fills more than 50% from market are shown but left out of totals. Every row carries a confidence level with its reasons.

Two real wallets from the recorded test data show why this matters:

| Wallet (sample) | Swaps | Volume | Hidden cost | Average |
|---|---:|---:|---:|---:|
| `41xq…ojXc`, PumpSwap swaps sent through an unlabelled program `TroYL7…` (most likely a trading bot) | 15 | $3,534 | **$114.60** | **+324 bps** |
| `53Fu…Yini`, trades through Jupiter | 22 | $14,177 | **$169.61** | **+120 bps** |

The first wallet pays almost three times as much per dollar traded. About half of it ($56.86 over 13 swaps) never reached the pool: it went to fees outside it.

## Screenshots

_To add before submission (take them from the deployed URL):_

1. `docs/screenshot-hero.png`: the landing page with a wallet pasted and the **Use Phantom wallet** button.
2. `docs/screenshot-headline.png`: a finished audit showing the headline, the four cards and the slippage chart (use the "trading-bot user" sample link).
3. `docs/screenshot-table.png`: the "Every swap" table with the minute-range markers. Hover one to show the tooltip, and include a highlighted worst fill.
4. `docs/screenshot-method.png`: the "How these numbers are made" panel and the "Data by CoinGecko" attribution.

## How the CoinGecko API is used

CoinGecko's onchain DEX data drives the product: without it there is no market price to compare a fill with. Endpoints (paths shown for the CoinGecko API; with no key, the same paths go to the keyless GeckoTerminal API without the `/onchain` prefix):

| Endpoint | Used for |
|---|---|
| `GET /onchain/networks/solana/tokens/{mint}/pools?page=1` | Find the token's pools. We prefer the pool the swap actually traded in (detected from the transaction), if CoinGecko lists it with at least $5k of liquidity. Otherwise we take the deepest pool against SOL/USDC/USDT. The pool's `reserve_in_usd` sets the confidence level. |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=1&before_timestamp=…&limit=…&currency=usd&token={mint}` | 1-minute USD candles for the token around every swap. One request covers all of a token's swaps that fall within 1,000 minutes. The close of the last candle before the swap's minute is the market price. That minute's own low and high form the "minute range". |
| Same OHLCV endpoint on the Orca SOL/USDC pool `Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE` (`token=So111…112`) | SOL/USD at the same minute, to convert SOL legs to USD. |
| Pool metadata in the OHLCV response (`meta.base` / `meta.quote`) | Token symbols. |

Rate limits: the Demo plan allows about 30 calls per minute. The client spaces live calls 2.1 s apart, retries 429s with backoff, and caches responses with the Cloudflare Cache API. Candles that lie fully in the past are cached for a day, pool lists for an hour. A typical 25-transaction audit takes 6–12 CoinGecko calls.

Attribution: "Data by CoinGecko", linking to https://www.coingecko.com/en/api, appears in the header, under the swap table and in the footer.

## How Solana is used

- **Onchain data:** `getSignaturesForAddress` (the last 25 or 50 signatures), then `getTransaction` with `encoding: jsonParsed` and `maxSupportedTransactionVersion: 1` (version 1 transactions are live on mainnet; the code falls back to 0 for RPCs that refuse 1).
- **Swap reconstruction** (`src/parse.ts`, pure and tested): from `preBalances`/`postBalances` and `pre/postTokenBalances` of the wallet **and the token accounts it owns**. Wrapped SOL and the rent for new token accounts then net out on their own. The network fee is added back and reported separately. One token in plus SOL out is a buy, the reverse is a sell, and token for token is a swap. Anything else (transfers, multi-token transactions) is listed as skipped, with the reason.
- **Pool-side view:** the parser finds the pool account (the owner of non-wallet token accounts holding the traded token and wSOL). For single-hop swaps, the SOL that reached or left the pool's vault separates fees paid outside the pool from the price the pool gave.
- **Routes:** labelled from the program ids in outer and inner instructions (Jupiter v6, OKX DEX, pump.fun, PumpSwap, Raydium AMM/CLMM/CPMM/LaunchLab, Meteora DLMM/DAMM/DBC, Orca, SolFi).
- **Wallet:** **Use Phantom wallet** reads the public key from `window.phantom.solana` (read-only; nothing is signed) and runs the audit. Any address can also be pasted.

## The method, and why the numbers can be trusted

1. **Fill.** What the wallet actually gave and got, net of the network fee and rent. Fees taken inside the swap (DEX, protocol, creator, bot, tip) are **included**, because they are part of the price you got.
2. **Market price = arrival price.** The close of the last 1-minute candle **before** the swap's minute. The swap's own minute is deliberately not used: it can contain the swap itself, and its open could even *be* the swap, which would hide the cost being measured. If the pool did not trade in the 15 minutes before, we use the open of the swap's minute and mark the row as low confidence. If there is nothing at all, the swap is **not priced**.
3. **Slippage.** Buy: `(fill / market − 1) × 10,000` bps. Sell: `(1 − fill / market) × 10,000` bps. Positive means worse than market. Cost in USD = market value of what you gave − market value of what you got. Totals weight by volume.
4. **Confidence.** High: a fresh candle (≤ 5 min old) on a pool with ≥ $50k of liquidity. Medium: the candle is older, or liquidity is $10k–50k. Low: liquidity under $10k, or the fallback from step 2. Fills more than 50% from market are flagged and left out of totals.
5. **Minute range.** The fill is also shown against the low–high of its own minute. A fill outside that range was worse (or better) than every trade in that pool that minute, which is usually a sign of fees taken outside the pool.

### Checked by hand

Both checks are encoded in `test/audit.test.ts`, which replays recorded data.

**Buy, `2cTpVApeQxNhUEFsrAcx7tTUv7XAqHV5xmwMf3RtWWsekGgW6ZFzL2jRSmXnkcaHUFBCNRNBGsnYzjw52tkPrVNk`** (2026-12-15 04:43:15 UTC, PumpSwap):
wallet lamports 9,210,901,132 → 16,896,065, network fee 1,505,067, so **9.1925 SOL** paid. Received **353,168.494090 Punch**.
SOL/USD = close of the 04:42 SOL/USDC candle = 55.21401757. Punch = close of the 04:42 candle on pool `A6KH…1vrq` = $0.00139855027.
Fill = 9.1925 × 55.21401757 / 353,168.49409 = **$0.00143715**, so (0.00143715 / 0.00139855 − 1) = **+275.9 bps**, cost = 353,168.49 × (0.00143715 − 0.00139855) = **$13.63**.
The pool alone filled at $0.00141422, inside the minute's range ($0.00139855–0.00142852). **$8.10** of the $13.63 was paid outside the pool.

**Sell, `5dthiZ8LDp7qAcbziuQpcXJ5EkZpJcuCEoHiDrSBDtUsF6TkQ8U6JvGUSJGcPPvGwp86GD3cG3R6LmZv8ydsgzkD`** (2026-12-15 03:38:52 UTC, PumpSwap):
**347,037.732833 Punch** sold for **9.527783747 SOL** (net of fee). SOL/USD = 55.30729728 (03:37 close). Punch = $0.00156305811 (03:37 close).
Fill = 9.527783747 × 55.30729728 / 347,037.732833 = **$0.00151844**, so (1 − 0.00151844 / 0.00156306) = **+285.5 bps**, cost **$15.48**.

## Run it

Requirements: Node 20+, a Cloudflare account for deploying (not needed to run the tests).

```bash
npm install
npm test                      # 15 tests: parser, pricing math, two full audits replayed from recorded mainnet data
npm run typecheck

# Local server (http://localhost:8787):
cp .env.example .dev.vars     # optional: add COINGECKO_API_KEY and SOLANA_RPC_URL
npx wrangler dev

# Same audit from the terminal (uses curl; responses cached in .cache/):
npx tsx scripts/audit.ts 41xqFcw6vXW4wfoFNVWASmAaYkHejyKfUPCyu2xAojXc --limit 25
npx tsx scripts/audit.ts 41xqFcw6vXW4wfoFNVWASmAaYkHejyKfUPCyu2xAojXc --replay test/fixtures/wallet-41xq.json   # offline
```

Deploy:

```bash
npx wrangler login
npx wrangler secret put COINGECKO_API_KEY     # CoinGecko Demo key (or COINGECKO_PRO_API_KEY)
npx wrangler secret put SOLANA_RPC_URL        # recommended: a free Helius/QuickNode/Triton URL (the public RPC rate-limits getTransaction hard)
npx wrangler deploy
```

API: `GET /api/audit?wallet=<address>&limit=25|50` returns the full JSON report. `GET /api/health` shows which data source and RPC host are configured, never keys. `/?sample=1` shows a recorded real report, for demos when the APIs are rate-limited. `/?wallet=<address>` runs an audit directly.

### Settings (`.env.example`)

| Name | Default | What it does |
|---|---|---|
| `COINGECKO_API_KEY` | empty | CoinGecko Demo key, sent as `x-cg-demo-api-key` to `api.coingecko.com/api/v3/onchain`. Empty means the keyless GeckoTerminal API. |
| `COINGECKO_PRO_API_KEY` | empty | Pro key, sent as `x-cg-pro-api-key` to `pro-api.coingecko.com/api/v3/onchain`. Wins over the Demo key. |
| `COINGECKO_ONCHAIN_BASE` | from the keys | Override the onchain base URL. |
| `SOLANA_RPC_URL` | `https://api.mainnet-beta.solana.com` | JSON-RPC endpoint. Keep it a secret if it contains a key. |
| `SOL_USD_POOL` | Orca SOL/USDC `Czfq3x…44zE` | Pool used for SOL/USD per minute. |
| `AUDIT_DEFAULT_LIMIT` | `25` | Signatures scanned when the request gives no `limit` (1–50). |

Keys are only ever Worker secrets or local `.dev.vars` (git-ignored). None are in this repository.

## Project layout

```
src/parse.ts      transaction → swap (pure)
src/price.ts      arrival price from candles, slippage math, request windows (pure)
src/sources.ts    Solana RPC + CoinGecko clients (rate-limit spacing, retries), config from env
src/audit.ts      the audit: fetch, parse, choose pools, price, totals, confidence
src/index.ts      Cloudflare Worker: /api/audit, /api/health, static assets
public/           page (HTML/CSS/vanilla JS), recorded sample report
scripts/audit.ts  CLI over curl; --record writes test fixtures, --replay runs offline
test/             vitest suites + fixtures recorded from mainnet on 2026-12-15
```

## Limitations

- **Candle granularity.** The market price is a 1-minute close, so a fast-moving token can drift within the seconds between that close and the swap. Over many swaps this noise goes both ways, but a single swap's bps can be off by the token's per-minute volatility. That is why the minute range is shown next to every row.
- **Your own impact is not removed from later candles.** We only use candles from before the swap's minute, so the swap does not set its own reference. Back-to-back swaps in consecutive minutes can still see each other's impact.
- **Pool choice.** When CoinGecko does not list the pool you used, the token is priced on its deepest SOL/stable pool (noted on the row). Very new pump.fun tokens may have no candles: those rows are "not priced".
- **Only simple swaps.** One token against SOL/USDC/USDT, or one token for another. Multi-token transactions, LP actions and transfers are skipped with a reason. USDC and USDT are taken at $1.
- **Outside-pool split** only covers single-hop swaps against SOL whose pool token movement matches the wallet's exactly. Multi-hop routes show "–".
- **Rate limits.** The public Solana RPC throttles `getTransaction` heavily, so use your own RPC URL. A Workers Free plan allows 50 outbound requests per invocation, which fits `limit=25`; `limit=50` needs Workers Paid or a smaller limit.
- History is the last 25/50 signatures of the address, so very active wallets cover only the last hours.
- Not financial advice. Fill Audit only reads public data and never asks for a signature.

## Attribution

Market data: **[Data by CoinGecko](https://www.coingecko.com/en/api)** (CoinGecko onchain DEX API / GeckoTerminal). Chain data: Solana mainnet RPC.
