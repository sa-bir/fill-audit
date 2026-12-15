# Exit Radar fixtures

Real responses, recorded on 2026-12-15 between 04:50 and 04:53 UTC (the `quote-*` files at 05:46 to 05:47 UTC). No file holds a key (keys travel in a
request header, never in a body), and `test/radar-coingecko.test.ts` checks that.

## CoinGecko (Demo plan, `https://api.coingecko.com/api/v3`)

| File | Request |
|---|---|
| `trending_pools.json` | `/onchain/networks/solana/trending_pools?include=base_token,quote_token,dex` |
| `new_pools.json` | `/onchain/networks/solana/new_pools?include=base_token,quote_token,dex` |
| `<token>-info.json` | `/onchain/networks/solana/tokens/{mint}/info` |
| `<token>-token.json` | `/onchain/networks/solana/tokens/{mint}?include=top_pools` |
| `<token>-ohlcv.json` | `/onchain/networks/solana/pools/{pool}/ohlcv/hour?limit=24` |
| `<token>-trades.json` | `/onchain/networks/solana/pools/{pool}/trades` |
| `<token>-price.json` | `/onchain/simple/networks/solana/token_price/{mint}` |
| `error-401.json` | `/onchain/networks/solana/trending_pools` sent with no key, status 401 |
| `error-404.json` | `/onchain/networks/solana/tokens/{an address CoinGecko does not know}/info`, status 404 |

`{pool}` is the first entry of the token's `relationships.top_pools.data`.

The three tokens were taken from the trending list of that moment:

| Prefix | Token | Mint | Pool read | Profile |
|---|---|---|---|---|
| `deep` | ACT | `GJAFwWjJ3vnTsrQVabjBVK2TYB1YtRCQXRDfDgUnpump` | `B4PHSkL6CeZbxVqm1aUPQuVpc5ERFcaZj7u9dhtphmVX` (Raydium) | pool from October 2024, about $910k in the pool, top 10 holders 81% |
| `mid` | TWO | `7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump` | `HdngvFTYVLFETcmv5ND3G3upH4yNR5r6NLyFUJtYD5mo` (PumpSwap) | six days old, three pools ($152k, $238k, $6.5k) |
| `thin` | Inscribe | `7xTMhnKVyUBWQQbQRPBKiZNQ8NfpBwYCgSGiXD4Tpump` | `CxrtoiaJSfZTzMHh41VkjprgYZFhegiiJ4chCEdXYP7q` (PumpSwap) | 16 hours old, about $6.5k in the pool, only 17 hourly candles |

Two more token-info responses cover values the three above do not have:

- `fresh-info.json`: SLOTH (`BTCq44My9NYgtdhX2cL22YKSP7knZhnpeX5tY7hMRLxk`), first row of the new list, minutes old and still
  on its bonding curve: `gt_score` is null and `holders.count` / `holders.distribution_percentage` are null.
- `authority-info.json`: USDC (`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`, a quote token in the trending list):
  `mint_authority` and `freeze_authority` are both `"yes"`.

A fourth token is the quote token of its two deepest listed pools, which the three above are not:

| Prefix | Token | Mint | Files |
|---|---|---|---|
| `quote` | ANTHRP | `Pren1FvFX6J3E4kXhJuCiAD5aDmGEb7qJRncwA8Lkhw` | `quote-token.json`, `quote-ohlcv.json`, `quote-trades.json` |

- `quote-token.json`: `/onchain/networks/solana/tokens/{mint}?include=top_pools`. Three pools: ANT / ANTHRP ($256,105,
  Raydium CLMM) and SKYNET / ANTHRP ($92,032), where ANTHRP is the quote token, and ANTHRP / SOL ($38,833, Meteora),
  where it is the base token. The trade counts are from ANTHRP's side: ANT / ANTHRP reads 2 buys and 59 sells in the
  last hour here, while the pool's own endpoint read 57 buys and 2 sells some minutes earlier.
- `quote-ohlcv.json`: `/onchain/networks/solana/pools/2HmUEB8WXgoC797RPh97the6tnJcpp7kHxpQjZRFTdkv/ohlcv/hour?limit=24&token={mint}`.
  With `token` the candles are ANTHRP's (about $860); without it they are ANT's (about $125).
- `quote-trades.json`: `/onchain/networks/solana/pools/2HmUEB8WXgoC797RPh97the6tnJcpp7kHxpQjZRFTdkv/trades`, no `token`
  parameter. `kind` is from ANT's side: a "buy" pays ANTHRP in. (Asked with `token={mint}` the same trades came back
  with `kind` flipped and with the from and to tokens swapped as well, so the radar reads the default answer and
  takes the side from `from_token_address`.)

No info and no price response was recorded for ANTHRP; its tests answer those two requests with the recorded 404.

## Jupiter (keyless, `https://lite-api.jup.ag`)

- `jupiter-quote-buy.json`: `/swap/v1/quote?inputMint={USDC}&outputMint={TWO}&amount=200000000&slippageBps=100&swapMode=ExactIn`
- `jupiter-quote-sell.json`: the same path with the mints swapped and `amount=64554533003` (the buy's `outAmount`).
- `jupiter-error-not-tradable.json`: the same path asked for a buy of `11111111111111111111111111111112` (not a tradable
  token), status 400. Recorded at 05:04 UTC. Jupiter's other "no route" codes could not be provoked; their tests use
  hand-written bodies.

By hand: 200,000,000 in, 197,028,294 back, so this $200 round trip lost (200000000 - 197028294) / 200000000 = 1.485853%.

## What was changed

- `*-trades.json`: the response has 300 trades; only the first 60 (the newest) are kept. Nothing else was removed.
- Every file was re-indented. No value was edited.

## Not recorded

429 could not be recorded (the limit was never reached). Its test uses a hand-written body, which the client does
not read anyway: it judges by the status code and the `Retry-After` header.

CoinGecko's wrong-key-type answers (`error_code` 10010 and 10011) could not be recorded: they need a paid key. Their
tests use hand-written bodies in the shape of the recorded 401 (`{"status":{"error_code":N,...}}`), with the codes
from CoinGecko's error documentation.
