// Turn one Solana transaction (getTransaction, encoding jsonParsed) into a swap seen
// from one wallet's side. Pure function: no network, easy to test with recorded fixtures.

export const WSOL_MINT = "So11111111111111111111111111111111111111112";
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";

/** Mints we treat as "money" legs: a swap that pays with one of them is a buy. */
export const QUOTE_MINTS = new Set([WSOL_MINT, USDC_MINT, USDT_MINT]);
export const STABLE_MINTS = new Set([USDC_MINT, USDT_MINT]);

/** Program ids used to label where a swap was executed. Order matters: aggregators first. */
export const VENUES: Array<[string, string]> = [
  ["JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4", "Jupiter"],
  ["6m2CDdhRgxpH4WjvdzxAYbGxwdGUz5MziiL5jek2kBma", "OKX DEX"],
  ["6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P", "pump.fun"],
  ["pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA", "PumpSwap"],
  ["675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8", "Raydium AMM"],
  ["CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK", "Raydium CLMM"],
  ["CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C", "Raydium CPMM"],
  ["LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj", "Raydium LaunchLab"],
  ["LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo", "Meteora DLMM"],
  ["Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB", "Meteora DAMM"],
  ["cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG", "Meteora DAMM v2"],
  ["dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN", "Meteora DBC"],
  ["whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc", "Orca"],
  ["SoLFiHG9TfgtdUXUjWAxi3LtvYuFyDLVhBWxdMZxyCe", "SolFi"],
];

/** One side of a swap: a mint and a raw amount (smallest units) with its decimals. */
export interface Leg {
  mint: string; // WSOL_MINT stands for native SOL too
  raw: bigint; // always positive
  decimals: number;
}

export interface ParsedSwap {
  signature: string;
  blockTime: number; // unix seconds
  slot: number;
  /** buy = paid SOL/USDC/USDT for a token, sell = the reverse, swap = token for token. */
  side: "buy" | "sell" | "swap";
  gave: Leg;
  got: Leg;
  /** Network fee in lamports (base + priority), paid by the fee payer. Not counted in the fill. */
  feeLamports: number;
  /** Labels of known DEX / aggregator programs the transaction touched. */
  venues: string[];
  /** Accounts (other than the wallet) that hold token accounts of the traded token in this tx: likely the pool(s). */
  poolCandidates: string[];
  /**
   * Single-hop SOL swaps only: lamports that went into (buy) or came out of (sell) the pool's SOL vault.
   * The difference to the wallet's SOL leg is what was paid outside the pool (protocol, creator, bot, tip).
   * Null when the route is not one pool, or the pool's token move does not match the wallet's exactly.
   */
  poolSolRaw: bigint | null;
}

export type ParseResult =
  | { ok: true; swap: ParsedSwap }
  | { ok: false; signature: string; reason: string };

// Minimal shapes of the RPC response we rely on.
interface TokenBalance {
  accountIndex: number;
  mint: string;
  owner?: string;
  uiTokenAmount: { amount: string; decimals: number };
}
interface Instruction {
  programId: string;
}
export interface RpcTransaction {
  slot: number;
  blockTime: number | null;
  meta: {
    err: unknown;
    fee: number;
    preBalances: number[];
    postBalances: number[];
    preTokenBalances?: TokenBalance[];
    postTokenBalances?: TokenBalance[];
    innerInstructions?: Array<{ instructions: Instruction[] }>;
  } | null;
  transaction: {
    signatures: string[];
    message: {
      accountKeys: Array<{ pubkey: string; signer?: boolean } | string>;
      instructions: Instruction[];
    };
  };
}

/** A SOL leg smaller than this (in lamports) is treated as noise (tips, rent dust), not as a side of the swap. */
export const MIN_SOL_LEG_LAMPORTS = 100_000n; // 0.0001 SOL

function keyOf(k: { pubkey: string } | string): string {
  return typeof k === "string" ? k : k.pubkey;
}

export function parseSwap(tx: RpcTransaction, wallet: string): ParseResult {
  const signature = tx.transaction?.signatures?.[0] ?? "?";
  const meta = tx.meta;
  if (!meta) return { ok: false, signature, reason: "no transaction metadata" };
  if (meta.err) return { ok: false, signature, reason: "transaction failed onchain" };
  if (tx.blockTime == null) return { ok: false, signature, reason: "no block time" };

  const keys = tx.transaction.message.accountKeys.map(keyOf);
  const walletIndex = keys.indexOf(wallet);
  if (walletIndex < 0) return { ok: false, signature, reason: "wallet not in transaction" };

  const pre = meta.preTokenBalances ?? [];
  const post = meta.postTokenBalances ?? [];

  // Token accounts the wallet owns (before or after). Their lamports count as the wallet's,
  // so rent for a new token account and wrapped SOL are both handled without special cases.
  const ownedTokenAccounts = new Set<number>();
  for (const b of [...pre, ...post]) if (b.owner === wallet) ownedTokenAccounts.add(b.accountIndex);

  // Net lamports of the wallet + its token accounts, with the network fee added back.
  let lamports = BigInt(meta.postBalances[walletIndex]) - BigInt(meta.preBalances[walletIndex]);
  for (const i of ownedTokenAccounts) lamports += BigInt(meta.postBalances[i] ?? 0) - BigInt(meta.preBalances[i] ?? 0);
  const feePayer = keys[0] === wallet;
  if (feePayer) lamports += BigInt(meta.fee);

  // Net token amounts per mint (raw units) for accounts the wallet owns. wSOL is already in lamports.
  const delta = new Map<string, bigint>();
  const decimals = new Map<string, number>();
  const add = (b: TokenBalance, sign: 1n | -1n) => {
    if (b.owner !== wallet || b.mint === WSOL_MINT) return;
    delta.set(b.mint, (delta.get(b.mint) ?? 0n) + sign * BigInt(b.uiTokenAmount.amount));
    decimals.set(b.mint, b.uiTokenAmount.decimals);
  };
  for (const b of pre) add(b, -1n);
  for (const b of post) add(b, 1n);

  const ins: Leg[] = [];
  const outs: Leg[] = [];
  for (const [mint, d] of delta) {
    if (d > 0n) ins.push({ mint, raw: d, decimals: decimals.get(mint)! });
    else if (d < 0n) outs.push({ mint, raw: -d, decimals: decimals.get(mint)! });
  }

  let gave: Leg;
  let got: Leg;
  if (ins.length === 1 && outs.length === 1) {
    // token for token (or USDC for token): any SOL change is tips / fees, which we report via the fill.
    gave = outs[0];
    got = ins[0];
  } else if (ins.length === 1 && outs.length === 0 && lamports <= -MIN_SOL_LEG_LAMPORTS) {
    gave = { mint: WSOL_MINT, raw: -lamports, decimals: 9 };
    got = ins[0];
  } else if (outs.length === 1 && ins.length === 0 && lamports >= MIN_SOL_LEG_LAMPORTS) {
    gave = outs[0];
    got = { mint: WSOL_MINT, raw: lamports, decimals: 9 };
  } else if (ins.length === 0 && outs.length === 0) {
    return { ok: false, signature, reason: "no token balance change (transfer, vote or other)" };
  } else {
    return { ok: false, signature, reason: `not a simple swap (${ins.length} tokens in, ${outs.length} out)` };
  }

  const side: ParsedSwap["side"] =
    QUOTE_MINTS.has(gave.mint) && !QUOTE_MINTS.has(got.mint)
      ? "buy"
      : QUOTE_MINTS.has(got.mint) && !QUOTE_MINTS.has(gave.mint)
        ? "sell"
        : "swap";

  // Venue labels from outer and inner instructions.
  const programs = new Set<string>();
  for (const i of tx.transaction.message.instructions) programs.add(i.programId);
  for (const group of meta.innerInstructions ?? []) for (const i of group.instructions) programs.add(i.programId);
  const venues: string[] = [];
  for (const [id, label] of VENUES) if (programs.has(id)) venues.push(label);

  // Pool candidates: owners (not the wallet) of token accounts holding the non-quote token.
  const token = side === "sell" ? gave.mint : got.mint;
  const poolCandidates = new Set<string>();
  for (const b of [...pre, ...post]) {
    if (b.mint === token && b.owner && b.owner !== wallet) poolCandidates.add(b.owner);
  }

  let poolSolRaw: bigint | null = null;
  if (side !== "swap" && (gave.mint === WSOL_MINT || got.mint === WSOL_MINT)) {
    const tokenLeg = side === "buy" ? got : gave;
    const both = [...poolCandidates].filter((o) => [...pre, ...post].some((b) => b.owner === o && b.mint === WSOL_MINT));
    if (both.length === 1) {
      const owner = both[0];
      const net = (mint: string) => {
        let d = 0n;
        for (const b of post) if (b.owner === owner && b.mint === mint) d += BigInt(b.uiTokenAmount.amount);
        for (const b of pre) if (b.owner === owner && b.mint === mint) d -= BigInt(b.uiTokenAmount.amount);
        return d;
      };
      const poolToken = net(tokenLeg.mint);
      const poolSol = net(WSOL_MINT);
      // Buy: pool gives exactly the tokens the wallet got and takes SOL. Sell: the reverse.
      if (side === "buy" && poolToken === -tokenLeg.raw && poolSol > 0n) poolSolRaw = poolSol;
      if (side === "sell" && poolToken === tokenLeg.raw && poolSol < 0n) poolSolRaw = -poolSol;
    }
  }

  return {
    ok: true,
    swap: {
      signature,
      blockTime: tx.blockTime,
      slot: tx.slot,
      side,
      gave,
      got,
      feeLamports: feePayer ? meta.fee : 0,
      venues,
      poolCandidates: [...poolCandidates],
      poolSolRaw,
    },
  };
}

/** Raw amount to a JS number in whole units. Precise enough for pricing (we never move funds). */
export function toUnits(leg: Leg): number {
  return Number(leg.raw) / 10 ** leg.decimals;
}
