# Fill Audit by Akratos

**Before you buy: what will getting out of this token really cost? After you trade: what did your swaps really cost? Both measured with CoinGecko onchain data on Solana.**

Memecoin traders see a chart price and pay something else. The gap is price impact, pool fees, protocol and creator fees, bot fees and tips. It never shows up as a line item, so most people never add it up. Fill Audit reads the swaps in a wallet's last 25 transactions from Solana, prices each one against CoinGecko's 1-minute pool candles, and shows the total: *"You paid $114.60 in hidden slippage on 15 swaps."* It also shows which tokens, which routes and which single swaps cost the most.

Built for the CoinGecko × Superteam **Long Tail** hackathon, track *Trading & Financial Markets*.

**Live:** https://fillaudit.agentakratos.com (paste a wallet or a token, or try the sample links). Timed live on 15 Dec 2026: about 3 s for a 25-transaction audit, was about 20 s (on a free CoinGecko Demo key; see "Speed" below). An exit check took about 1 s. The Worker needs `SOLANA_RPC_URL` set to an RPC provider (the public mainnet RPC refuses Cloudflare Workers).
Built from 1 Dec 2026 for Long Tail. It is a new tool, separate from the Akratos Telegram bot.

## Exit check: before you buy

A pool's liquidity figure says how much money sits in it. It does not say what you get back. Paste a token address and a size; the exit check shows:

- **The round trip on Jupiter quotes:** two executable Jupiter quotes taken at the same moment against the market as it stands: one to buy the token with USDC at your size, one to sell exactly the tokens that buy pays out. What comes back, and the loss in percent. Also at a tenth of your size and at five times it. Each quote is executable on its own, but the sell is quoted against the pools as they are, not as your buy would leave them. So the figure is the cost of buying now and selling later with the pools back where they are; an immediate sell would recover part of your own price impact.
- **Deepest pool alone, no fees (estimate):** what a constant-product pool would give if the same size traded against the deepest pool CoinGecko lists for the token and nothing else, taking half of that pool's reserve on each side and charging no fees. Shown side by side with the quoted round trip, with the gap. It is not valid for concentrated-liquidity or bonding-curve pools, it reads low at small sizes (no fees), and it can read far too high for a token that trades across many pools. For comparison only. Jupiter's route is shown, since it often trades through other pools.
- **Six hard checks** on CoinGecko onchain data: freeze authority, mint authority, pool age (at least 1 h), a liquidity floor ($5,000 in the deepest pool), at least one sell in the last hour, and an exit route at your size.
- **Measures:** GT Score, top-10 holder share, holder count, the deepest pool's reserve, age and share of liquidity, drawdown from the 24 h high, 24 h range, sells among recent trades, 24 h volume.
- **The verdict**, in full (`decideVerdict` in `src/radar/risk.ts`, limits in `DEFAULT_THRESHOLDS` in `src/radar/types.ts`):
  - **Avoid:** a hard check fails, or the round trip at your size loses more than 10%.
  - **Caution:** no Avoid, and any of these: the round trip loses more than 3%; one of six measure limits is crossed (GT Score under 50; top-10 holders over 50%; deepest pool's reserve under $50,000; deepest pool younger than 24 h; drawdown from the 24 h high over 50%; sells over 70% of the last hour's trades by count, or of the recent trades by volume); or data is missing for a hard check, the round trip or one of those measures.
  - **Tradable:** everything else: all six checks passed, the round trip was quoted and loses at most 3%, and every judged measure has data and is inside its limit.
  - It is one sample. A quote or a measure near its limit can land on the other side a minute later, and the verdict with it.
- **Open in Akratos bot:** a link that opens the token in the Akratos Telegram bot (`t.me/agentakratos_bot?start=t_<mint>`), where it can be bought from the token card. The link uses a start code the live bot already handled before this hackathon; nothing in the bot was changed.

Measured live on 15 Dec 2026 (one moment each; a later quote can differ):

| Token | Size | Deepest pool alone, no fees (estimate) | Round trip on Jupiter quotes | Verdict |
| --- | --- | --- | --- | --- |
| WEIGHTS | $20 | 0.29% | 2.55% | Caution |
| WEIGHTS | $200 | 2.82% | 4.90% | Caution |
| TWO ($230k pool) | $200 | 0.35% | 1.50% | Tradable |
| Inscribe | $200 | 11.58% | 12.05% | Avoid |
| BONK | $1,000 | 2.30% | 0.22% | Tradable |

WEIGHTS at $20 is Caution although its round trip is under 3%: a measure limit was crossed. The 0.29% estimate at $20 corresponds to a deepest pool of about $27,500, under the $50,000 limit. The same holds for the $200 row, where the round trip is also over 3%.

The gap goes both ways: on small tokens the quoted round trip is often several times the single-pool estimate (fees, a token's own transfer fee, routes through thinner pools); on a token as liquid as BONK, Jupiter splits the order across many pools and beats the single-pool estimate, which is not meant for such a token.

Every token in an audit report has a **check** link to its exit check, so the two halves meet: what your last trades cost, and what getting out of what you hold costs now.

The engine (`src/radar/`) is **Akratos Exit Radar**, built for this hackathon as a command-line screener and brought into this Worker without its command line. `GET /api/exit?mint=<mint>&usd=<size>` returns the whole sheet as JSON, every figure with its source (provider, endpoint, time).

## What you get from an audit

- **Headline:** total hidden cost in USD, the number of swaps priced, and the volume-weighted average slippage in % (computed in bps, 1 bps = 0.01%).
- **Split** (for swaps that went through a single pool against SOL): what was **paid outside the pool** (protocol, creator and bot fees, tips) versus what was **lost inside the pool** (price impact and LP fee).
- **Chart** of signed slippage per swap over time.
- **By token** and **by route** (Jupiter, PumpSwap, pump.fun, Raydium, Meteora, Orca and others, detected from program ids).
- **Every swap:** fill price, market price, the low–high range of that minute's candle (with a marker showing where the fill landed), slippage in % (computed in bps, 1 bps = 0.01%), cost in USD, the part paid outside the pool, route, a confidence level, and a Solscan link. The three worst fills are highlighted.
- **Where the cost came from:** a few short findings computed from the audit itself: how much of the cost was paid outside the pool, swaps that cost over 1% in pools under $50k liquidity (and their size as a share of the pool), the costliest route against the cheapest, the costliest token, fills worse than every trade in the same minute, and how much of the total rests on low-confidence prices. Facts about these swaps, not advice (`src/tips.ts`).
- **Share:** a **Share on X** button with the audit's own headline ("This wallet's last 15 Solana swaps cost $114.60 in hidden slippage (+3.24%). Check yours: … via @coingecko_api"; "My … cost me" when the address came from Phantom) and a link `/?wallet=…&limit=…` that reopens the same audit. The page has OpenGraph/Twitter card tags and a 1200×630 image (`public/og.png`, drawn from `assets/og.svg`).
- **Honest gaps:** swaps that cannot be priced say why and are never estimated. A swap left unpriced because the audit ran out of its request budget says "not priced (request budget)", never "no candle". Fills more than 50% from market are shown but left out of totals. Every row carries a confidence level with its reasons.

Two real wallets from the recorded test data show why this matters:

| Wallet (sample) | Swaps | Volume | Hidden cost | Average |
|---|---:|---:|---:|---:|
| `41xq…ojXc`, PumpSwap swaps sent through an unlabelled program `TroYL7…` (most likely a trading bot) | 15 | $3,534 | **$114.60** | **+3.24%** |
| `53Fu…Yini`, trades through Jupiter | 22 | $14,177 | **$169.61** | **+1.20%** |

The first wallet pays almost three times as much per dollar traded. About half of it ($56.86 over 13 swaps) never reached the pool: it went to fees outside it.

## Screenshots

![Exit check: the round trip on Jupiter quotes next to the single-pool estimate, hard checks and measures](docs/exit.jpg)

(The exit check screenshot was taken before the column names and the notes under the table were reworded; the figures and layout are the same.)

![A live audit: headline, cost split and where the cost came from](docs/headline.jpg)

![Every swap against that minute's CoinGecko candle](docs/swaps.jpg)

## How the CoinGecko API is used

CoinGecko's onchain DEX data drives the product: without it there is no market price to compare a fill with. Endpoints (paths shown for the CoinGecko API; with no key, the same paths go to the keyless GeckoTerminal API without the `/onchain` prefix):

| Endpoint | Used for |
|---|---|
| `GET /onchain/networks/solana/pools/multi/{addresses}` | One request (per 30 pools) for every pool the swaps actually traded in (detected from the transactions): liquidity, base/quote tokens, DEX. If a token's traded pool is listed with at least $5k of liquidity, it is the reference pool and the next endpoint is skipped. |
| `GET /onchain/networks/solana/tokens/{mint}/pools?page=1` | Only for tokens whose traded pool is not found above: find the token's pools. We prefer the pool the swap actually traded in (detected from the transaction), if CoinGecko lists it with at least $5k of liquidity. Otherwise we take the deepest pool against SOL/USDC/USDT. The pool's `reserve_in_usd` sets the confidence level. |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=1&before_timestamp=…&limit=…&currency=usd&token={mint}` | 1-minute USD candles for the token around every swap. One request covers all of a token's swaps that fall within 1,000 minutes. The close of the last candle before the swap's minute is the market price. That minute's own low and high form the "minute range". |
| Same OHLCV endpoint on the Orca SOL/USDC pool `Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE` (`token=So111…112`) | SOL/USD at the same minute, to convert SOL legs to USD. |
| Pool metadata in the OHLCV response (`meta.base` / `meta.quote`) | Token symbols. |

**Exit check** (`src/exit.ts`, engine in `src/radar/coingecko.ts`), five requests per token:

| Endpoint | Used for |
|---|---|
| `GET /onchain/networks/solana/tokens/{mint}/info` | Mint and freeze authority, GT Score, holder count and top-10 holder share. |
| `GET /onchain/networks/solana/tokens/{mint}?include=top_pools` | The token's pools: reserve, age, recent buys and sells, 24 h volume. The deepest pool is the reference for the reserve estimate. |
| `GET /onchain/simple/networks/solana/token_price/{mint}` | The token's USD price. |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/hour?limit=24` | 24 hourly candles: drawdown from the high and the 24 h range. |
| `GET /onchain/networks/solana/pools/{pool}/trades` | Recent trades: sells among trades and by volume. |

The two quotes per size come from Jupiter's keyless quote API (`lite-api.jup.ag/swap/v1/quote`); it is never sent the CoinGecko key. The exit check needs a CoinGecko key (Demo or Pro): unlike the audit it has no keyless mode, and without a key it answers 503 and says so. Its five CoinGecko calls go out directly, not through the audits' rate gate described below. Its limits and its 60 s cache are under "Abuse and quota protection".

Rate limits: the Demo plan allows about 30 calls per minute. All CoinGecko calls of an audit go out in parallel through one sliding-window gate per API key (`RateGate` in `src/sources.ts`): at most 25 live calls in any 60 s on Demo or keyless (400 on Pro), at least 250 ms apart on Demo (2.1 s on the keyless API, which refused a burst of 5 quick calls when tried). The gate is shared by every audit running in the same Worker isolate, so two visitors at once do not double the rate. 429s are retried with backoff. Answers are kept in the memory of the isolate that fetched them (best effort, see below): candles that lie fully in the past for a day, pool lists for an hour. The Cloudflare Cache API is not used: its calls count against the request limit below and it has no effect on `*.workers.dev`. A typical 25-transaction audit takes 5–12 CoinGecko calls.

**Request budget of one audit.** A Cloudflare Workers Free invocation may make 50 outbound requests; one more and `fetch` throws "Too many subrequests". An audit on the Worker therefore scans 25 transactions at most (`limit` is clamped to 25) and every outbound request is counted before it is made (`src/worker-http.ts`), against one pool of 48. The Solana RPC comes first and may use at most 34 (1 + 25, plus 8 for retries after a rate-limit answer or the transaction-version fallback). CoinGecko gets what is left: 22 when the RPC needed no retry, never less than 14. Four of those are kept for retries after a 429, so the audit plans 18 CoinGecko calls as a rule and never less than 10.

One candle call covers one token for about 16 hours of trading (1,000 one-minute candles), and a swap paid in SOL also needs the SOL/USD candles of the same hours. So the budget is spent per token and per stretch of about 16 hours, not per token alone: 18 calls price about 16 tokens traded within the same 16 hours, but only about 8 swaps when every swap falls on a different day. A wallet that needs more gets its most-traded tokens and, for each token, its newest trades priced; the rest are listed as "not priced (request budget)", which the page counts apart from swaps with no market price. No call is spent on a swap that would stay unpriced anyway (a token's candles without the SOL/USD candles of the same hours). A transaction the RPC share could not read is listed as "not read (request budget)" and counted in the line under the headline. If Cloudflare's own refusal is ever reached anyway, the audit fails with a plain message and is not cached. Both recorded wallets fit: 7 CoinGecko calls, and 12 for the second even at 40 transactions from the command line.

### Speed

Where the time went in the first version: almost all of it was the fixed 2.1 s gap between CoinGecko calls (11 calls ≈ 23 s), not Solana (25 `getTransaction` calls, 5 at a time on a private RPC, ~1–2 s). Now:

- the traded pools of every token come from one `/pools/multi` call instead of one `/tokens/{mint}/pools` call per token (11 → 7 calls on the bot wallet, 14 → 12 on the Jupiter wallet, where one token's pool is not listed);
- the SOL/USD candles and each token's candle windows are fetched in parallel within the per-minute budget instead of one after another (each window already covers all swaps within 1,000 minutes, so no call is spent twice);
- the page streams progress (`stream=1`, newline-delimited JSON) so the visitor sees "Reading transactions 12/25", "CoinGecko requests 4/7".

Timed live on 15 Dec 2026: about 3 s for a 25-transaction audit, was about 20 s. A simulation agrees: replaying the two recorded wallets offline with Demo settings and 400 ms of simulated latency per call gives **26.4 s → 3.0 s** and **34.3 s → 4.9 s**. Same pools and the same numbers to the cent (checked field by field against the old code; only the pools' current liquidity differs). If CoinGecko throttles a burst, the 429 retries add a few seconds.

### Abuse and quota protection

A new audit costs about 10 CoinGecko calls and a new exit check 5, against a monthly quota (10k calls on the Demo plan), so both endpoints are guarded in the Worker, without any storage binding:

| | Audit (`/api/audit`) | Exit check (`/api/exit`) |
|---|---|---|
| Repeat answered from memory | same wallet for 5 minutes | same token and size for 60 s |
| New requests per visitor (IP) | 6 per 10 minutes (`AUDIT_PER_IP_10MIN`) | 10 per 10 minutes (`EXIT_PER_IP_10MIN`) |
| New requests per isolate | 60 per hour (`AUDIT_PER_HOUR`) | 120 per hour (`EXIT_PER_HOUR`) |

- A repeat answered from memory counts against no limit and says so (`cache: {hit, ageSec}`; on the page "same audit from 40 s ago"). A second request for an audit or check that is still running joins it instead of starting another.
- Over a limit the answer is HTTP 429 with `Retry-After` and a plain message saying how long to wait.
- The two hourly budgets are separate: exit checks cannot use up the audits' budget, and audits cannot use up the exit checks'. One visitor at the allowed rate uses at most 36 of the 60 audits and 60 of the 120 exit checks in an hour.
- A request that fails validation (bad address, a base asset, a size that is not a plain number from 1 to 25,000) costs no API call and is charged to no limit. A request that reached CoinGecko is charged even when it then fails, because it spent quota.
- An exit sheet built while one of its CoinGecko reads failed is answered but not kept.

**All of this is best effort, per isolate.** The caches and counters live in the memory of one Worker isolate. Cloudflare runs several isolates at once and spreads requests over them, so a repeat that lands on another isolate is computed again, and a visitor's count starts from zero there. Measured live on 15 Dec 2026: three identical exit checks sent within about a second were each computed fresh. The limits therefore slow a visitor down by a factor that depends on how many isolates are running; they do not cap the total. A KV namespace or a Durable Object would make them global; this Worker has neither. With a Demo key the monthly quota can be used up by a determined visitor; a Pro key (`COINGECKO_PRO_API_KEY`, for example the hackathon's Analyst key) raises the quota without any code change.

Attribution: "Data by CoinGecko", linking to https://www.coingecko.com/en/api, appears in the header, under the swap table and in the footer.

## How Solana is used

- **Onchain data:** `getSignaturesForAddress` (the last 25 signatures), then `getTransaction` with `encoding: jsonParsed` and `maxSupportedTransactionVersion: 1` (version 1 transactions are live on mainnet; the code falls back to 0 for RPCs that refuse 1; the first transaction of an audit is read alone to find that out, so the fallback costs one extra request per audit).
- **Swap reconstruction** (`src/parse.ts`, pure and tested): from `preBalances`/`postBalances` and `pre/postTokenBalances` of the wallet **and the token accounts it owns**. Wrapped SOL and the rent for new token accounts then net out on their own. The network fee is added back and reported separately. One token in plus SOL out is a buy, the reverse is a sell, and token for token is a swap. Anything else (transfers, multi-token transactions) is listed as skipped, with the reason.
- **Pool-side view:** the parser finds the pool account (the owner of non-wallet token accounts holding the traded token and wSOL). For single-hop swaps, the SOL that reached or left the pool's vault separates fees paid outside the pool from the price the pool gave.
- **Routes:** labelled from the program ids in outer and inner instructions (Jupiter v6, OKX DEX, pump.fun, PumpSwap, Raydium AMM/CLMM/CPMM/LaunchLab, Meteora DLMM/DAMM/DBC, Orca, SolFi).
- **Exit check:** the two quotes are priced on Solana's own liquidity, through Jupiter's router across Solana DEXes (Meteora, Pump.fun AMM, Raydium, Orca and others), at the moment of the check. Nothing is traded. The verdict's hard checks read the token's SPL mint and freeze authorities as CoinGecko reports them. **Open in Akratos bot** hands the token to the Akratos Telegram bot, where a trade is signed by the user's own wallet on Solana mainnet.
- **Wallet:** **Use Phantom wallet** reads the public key from `window.phantom.solana` (read-only; nothing is signed) and runs the audit. Any address can also be pasted.

## The method, and why the numbers can be trusted

1. **Fill.** What the wallet actually gave and got, net of the network fee and rent. Fees taken inside the swap (DEX, protocol, creator, bot, tip) are **included**, because they are part of the price you got.
2. **Market price = arrival price.** The close of the last 1-minute candle **before** the swap's minute. The swap's own minute is deliberately not used: it can contain the swap itself, and its open could even *be* the swap, which would hide the cost being measured. If the pool did not trade in the 15 minutes before, we use the open of the swap's minute and mark the row as low confidence. If there is nothing at all, the swap is **not priced**. A swap is also not priced, and says "request budget", when the audit ran out of requests before reaching its token or that day's candles.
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
npm test                      # 190 tests in 12 files: parser, pricing math, full audits replayed from recorded mainnet data, request plan and request budget, tips, rate gate, Worker limits/cache/streaming, exit check and its route, the Exit Radar engine (CoinGecko client, risk, exit cost, rendering), page text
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

API: `GET /api/audit?wallet=<address>&limit=<1-25>` returns the full JSON report (with `cache: {hit, ageSec}` when it came from the 5-minute cache of the isolate that answered, and `tips`). A larger `limit` is clamped to 25. Add `&stream=1` for newline-delimited JSON: `{"type":"progress","stage":…,"done":…,"total":…}` lines, then one `{"type":"report"}` or `{"type":"error"}` line. HTTP 429 with `Retry-After` when a visitor is over the limit. `GET /api/exit?mint=<mint>&usd=<1-25000>` returns the exit sheet: 400 for a request that cannot be checked, 429 over a limit, 503 when CoinGecko rate-limits or no key is set, 502 for other upstream failures. `GET /api/health` shows which data source and RPC host are configured, never keys. `/?sample=1` shows a recorded real report, for demos when the APIs are rate-limited. `/?wallet=<address>` runs an audit directly.

### Settings (`.env.example`)

| Name | Default | What it does |
|---|---|---|
| `COINGECKO_API_KEY` | empty | CoinGecko Demo key, sent as `x-cg-demo-api-key` to `api.coingecko.com/api/v3/onchain`. Empty means the keyless GeckoTerminal API for audits; the exit check needs a key. |
| `COINGECKO_PRO_API_KEY` | empty | Key of a paid plan (Analyst and up), sent as `x-cg-pro-api-key` to `pro-api.coingecko.com/api/v3/onchain`. Wins over the Demo key, for audits and exit checks alike; setting it is the whole switch. |
| `COINGECKO_ONCHAIN_BASE` | from the keys | Override the onchain base URL. |
| `SOLANA_RPC_URL` | `https://api.mainnet-beta.solana.com` | JSON-RPC endpoint. Keep it a secret if it contains a key. |
| `SOL_USD_POOL` | Orca SOL/USDC `Czfq3x…44zE` | Pool used for SOL/USD per minute. |
| `AUDIT_DEFAULT_LIMIT` | `25` | Signatures scanned when the request gives no `limit` (1–25; the Worker clamps anything larger to 25). |
| `AUDIT_PER_IP_10MIN` | `6` | New (uncached) audits one visitor may start per 10 minutes, per isolate. |
| `AUDIT_PER_HOUR` | `60` | New audits per hour per Worker isolate. |
| `EXIT_PER_IP_10MIN` | `10` | New (uncached) exit checks one visitor may start per 10 minutes, per isolate. |
| `EXIT_PER_HOUR` | `120` | New exit checks per hour per Worker isolate, counted apart from audits. |

Keys are only ever Worker secrets or local `.dev.vars` (git-ignored). None are in this repository.

## Project layout

```
src/parse.ts      transaction → swap (pure)
src/price.ts      arrival price from candles, slippage math, request windows (pure)
src/sources.ts    Solana RPC + CoinGecko clients (shared per-minute rate gate, retries), config from env
src/audit.ts      the audit: fetch, parse, choose pools, price, totals, confidence, progress
src/tips.ts       "where the cost came from" findings (pure)
src/guard.ts      limiters, result caches and the per-invocation request budget (isolate memory, best effort)
src/worker-http.ts  the Worker's transport for an audit: fetch behind the request budget, in-memory memo
src/exit.ts       exit check: CoinGecko reads + two Jupiter quotes per size -> risk sheet
src/radar/        Akratos Exit Radar engine: CoinGecko client, risk gates and measures, Jupiter quotes
src/index.ts      Cloudflare Worker: /api/audit (limits, cache, streaming), /api/exit (limits, cache), /api/health, static assets
public/           page (HTML/CSS/vanilla JS), recorded sample report, og.png, favicon
assets/og.svg     source of public/og.png
scripts/audit.ts  CLI over curl; --record writes test fixtures, --replay runs offline
test/             vitest suites + fixtures recorded from mainnet on 2026-12-15
```

## Limitations

- **Candle granularity.** The market price is a 1-minute close, so a fast-moving token can drift within the seconds between that close and the swap. Over many swaps this noise goes both ways, but a single swap's bps can be off by the token's per-minute volatility. That is why the minute range is shown next to every row.
- **Your own impact is not removed from later candles.** We only use candles from before the swap's minute, so the swap does not set its own reference. Back-to-back swaps in consecutive minutes can still see each other's impact.
- **Pool choice.** When CoinGecko does not list the pool you used, the token is priced on its deepest SOL/stable pool (noted on the row). Very new pump.fun tokens may have no candles: those rows are "not priced".
- **Only simple swaps.** One token against SOL/USDC/USDT, or one token for another. Multi-token transactions, LP actions and transfers are skipped with a reason. USDC and USDT are taken at $1.
- **Outside-pool split** only covers single-hop swaps against SOL whose pool token movement matches the wallet's exactly. Multi-hop routes show "–".
- **Limits and caches are per isolate, best effort** (see "Abuse and quota protection"), not global.
- **The exit check's round trip is two quotes against the market as it stands**, not a simulation of your buy followed by your sell, and it is one sample. The single-pool estimate next to it is a comparison figure with the assumptions listed above.
- **Request budget.** A Workers Free invocation allows 50 outbound requests, so the Worker audits 25 transactions at most and plans at most 18 CoinGecko calls per audit (as few as 10 when the Solana RPC needed many retries). One call covers one token for about 16 hours of trading, and SOL/USD needs its own call for the same hours, so a wallet with more than about 16 tokens, or with trades spread over more than about 8 different days, gets the rest marked "not priced (request budget)". The command line (`scripts/audit.ts`) has no such cap and accepts `--limit` up to 50.
- **Rate limits.** The public Solana RPC throttles `getTransaction` heavily, so use your own RPC URL.
- History is the last 25 signatures of the address, so very active wallets cover only the last hours.
- Not financial advice. Fill Audit only reads public data and never asks for a signature.

## Attribution

Market data: **[Data by CoinGecko](https://www.coingecko.com/en/api)** (CoinGecko onchain DEX API / GeckoTerminal). Chain data: Solana mainnet RPC.
