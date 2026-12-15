// The exit check end to end on recorded CoinGecko and Jupiter responses (test/fixtures/radar).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { exitCheck, ExitInputError, ExitUpstreamError, parseUsd, validateExit } from "../src/exit";
import { DEMO_BASE_URL, PRO_BASE_URL } from "../src/radar/coingecko.js";
import { JUPITER_BASE_URL, USDC_MINT, WSOL_MINT, type FetchLike } from "../src/radar/types.js";

const raw = (name: string): string => readFileSync(new URL(`./fixtures/radar/${name}.json`, import.meta.url), "utf8");

const MID = "7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump"; // TWO
const MID_DEEPEST = "cC5kYKLWpD1nmCwvb8YGtZjqNuyAbe58b8HeuZiAuJV";
const KEY = "test-key-not-a-real-one";
const NOW = Date.parse("2026-12-15T04:53:00Z");

type Route = [number, string];
const ROUTES: Record<string, Route> = {
  [`/onchain/networks/solana/tokens/${MID}/info`]: [200, raw("mid-info")],
  [`/onchain/networks/solana/tokens/${MID}?include=top_pools`]: [200, raw("mid-token")],
  [`/onchain/simple/networks/solana/token_price/${MID}`]: [200, raw("mid-price")],
  [`/onchain/networks/solana/pools/${MID_DEEPEST}/ohlcv/hour?limit=24`]: [200, raw("mid-ohlcv")],
  [`/onchain/networks/solana/pools/${MID_DEEPEST}/trades`]: [200, raw("mid-trades")],
};
const jupiter = (url: string): Route => {
  if (url.includes(`inputMint=${USDC_MINT}`) && url.includes("amount=200000000&")) return [200, raw("jupiter-quote-buy")];
  if (url.includes(`inputMint=${MID}`) && url.includes("amount=64554533003&")) return [200, raw("jupiter-quote-sell")];
  return [400, raw("jupiter-error-not-tradable")];
};

function stub() {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, headers: init?.headers ?? {} });
    const route = url.startsWith(JUPITER_BASE_URL) ? jupiter(url) : ROUTES[url.replace(DEMO_BASE_URL, "").replace(PRO_BASE_URL, "")];
    if (!route) throw new Error(`unexpected request ${url}`);
    return { status: route[0], headers: { get: () => null }, text: async () => route[1] };
  };
  return { fetch, calls };
}

describe("exit check", () => {
  it("builds the sheet: five CoinGecko reads, then the Jupiter round trip without the key", async () => {
    const { fetch, calls } = stub();
    const sheet = await exitCheck(MID, 200, { apiKey: KEY, fetch, now: () => NOW });
    const at200 = sheet.exit!.sizes.find((s) => s.isUserSize)!;
    // Recorded: 200000000 in, 197028294 back.
    expect(at200.usdBack).toBeCloseTo(197.028294, 6);
    expect(at200.executableLossPct.value).toBeCloseTo(1.485853, 5);
    expect(at200.reserveImpliedLossPct.value).toBeGreaterThan(0);
    expect(at200.reserveImpliedLossPct.value!).toBeLessThan(at200.executableLossPct.value!);
    expect(sheet.verdict.rating).toBe("Tradable");
    expect((sheet.metrics[0] as { text?: string }).text).toEqual(expect.any(String));
    expect(sheet.deepLink).toBe(`https://t.me/agentakratos_bot?start=t_${MID}`);
    expect(calls.filter((c) => c.url.startsWith(DEMO_BASE_URL))).toHaveLength(5);
    for (const c of calls.filter((c) => c.url.startsWith(JUPITER_BASE_URL))) expect(JSON.stringify(c)).not.toContain(KEY);
    expect(JSON.stringify(sheet)).not.toContain(KEY);
  });

  it("refuses bad input before any request", () => {
    expect(() => validateExit("not-a-mint", 200)).toThrow(ExitInputError);
    expect(() => validateExit(WSOL_MINT, 200)).toThrow(/base asset/);
    expect(() => validateExit(MID, 0)).toThrow(/Size/);
    expect(() => validateExit(MID, 1_000_000)).toThrow(/Size/);
    expect(() => validateExit(MID, 200)).not.toThrow();
  });

  it("reads the size only from plain digits with at most two decimals", () => {
    expect(parseUsd(null)).toBe(200);
    expect(parseUsd("200")).toBe(200);
    expect(parseUsd("2.5")).toBe(2.5);
    expect(parseUsd("12.34")).toBe(12.34);
    for (const bad of ["0x64", "2e2", " 200", "200 ", "", "1.234", "-5", "1e3", "Infinity", "123456"]) expect(parseUsd(bad), bad).toBeNaN();
    expect(() => validateExit(MID, parseUsd("0x64"))).toThrow(/Size/);
  });

  it("without a key it says the exit check needs one, as an upstream error and with no request", async () => {
    const { fetch, calls } = stub();
    const err = await exitCheck(MID, 200, { fetch, now: () => NOW }).catch((e) => e);
    expect(err).toBeInstanceOf(ExitUpstreamError);
    expect(err.status).toBe(503);
    expect(err.message).toMatch(/needs a CoinGecko API key/);
    expect(calls).toHaveLength(0);
  });
});
