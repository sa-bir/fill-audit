import { describe, expect, it } from "vitest";
import { parseSwap, WSOL_MINT } from "../src/parse";
import { fixtureTx } from "./helpers";

const W1 = "41xqFcw6vXW4wfoFNVWASmAaYkHejyKfUPCyu2xAojXc";
const W2 = "53FuyLA1aMkQZwh6nZp45w9GE1qwaoS5XXnFfLdrYini";
const PUNCH = "NV2RYH954cTJ3ckFUpvfqaQXU4ARqqDH3562nFSpump";

describe("parseSwap", () => {
  it("PumpSwap buy: SOL leg is the wallet's lamport change net of the network fee", () => {
    const r = parseSwap(fixtureTx("wallet-41xq.json", "2cTpVApe"), W1);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const s = r.swap;
    expect(s.side).toBe("buy");
    // pre 9210901132 - post 16896065 - fee 1505067 = 9192500000 lamports (checked by hand)
    expect(s.gave).toEqual({ mint: WSOL_MINT, raw: 9_192_500_000n, decimals: 9 });
    expect(s.got).toEqual({ mint: PUNCH, raw: 353_168_494_090n, decimals: 6 });
    expect(s.feeLamports).toBe(1_505_067);
    expect(s.venues).toContain("PumpSwap");
    expect(s.poolCandidates).toContain("A6KHMiFzn9AM7VKBtVP4fZNY9bCo2jP63R9dphaW1vrq");
    // SOL that reached the pool's vault: less than the wallet paid (the rest went to fees outside the pool)
    expect(s.poolSolRaw).not.toBeNull();
    expect(s.poolSolRaw! < s.gave.raw).toBe(true);
  });

  it("PumpSwap sell: SOL received is the lamport change of the wallet and its token accounts, plus the fee", () => {
    const r = parseSwap(fixtureTx("wallet-41xq.json", "5dthiZ8L"), W1);
    expect(r.ok && r.swap.side).toBe("sell");
    if (!r.ok) return;
    expect(r.swap.gave).toEqual({ mint: PUNCH, raw: 347_037_732_833n, decimals: 6 });
    expect(r.swap.got.mint).toBe(WSOL_MINT);
    expect(r.swap.got.raw).toBe(9_527_783_747n);
  });

  it("Jupiter-routed v1 transaction parses and is labelled by route", () => {
    const r = parseSwap(fixtureTx("wallet-53fu.json", "1a3goPiq"), W2);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.swap.side).toBe("buy");
    expect(r.swap.venues[0]).toBe("Jupiter");
    expect(r.swap.poolSolRaw === null || typeof r.swap.poolSolRaw === "bigint").toBe(true);
  });

  it("rejects failed transactions and transactions without the wallet", () => {
    const tx = fixtureTx("wallet-41xq.json", "2cTpVApe");
    expect(parseSwap({ ...tx, meta: { ...tx.meta, err: { InstructionError: [0, "x"] } } }, W1)).toMatchObject({ ok: false, reason: "transaction failed onchain" });
    expect(parseSwap(tx, W2)).toMatchObject({ ok: false, reason: "wallet not in transaction" });
  });
});
