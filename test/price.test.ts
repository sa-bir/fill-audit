import { describe, expect, it } from "vitest";
import { measureFill, referenceAt, timeWindows, type Candle } from "../src/price";

const c = (t: number, o: number, h: number, l: number, cl: number): Candle => [t, o, h, l, cl, 1];

describe("referenceAt", () => {
  const candles = [c(600, 1, 1.1, 0.9, 1.05), c(660, 1.05, 1.2, 1.0, 1.1), c(720, 1.1, 1.3, 1.1, 1.25)];
  it("uses the close of the last candle before the trade's minute, never the trade's own minute", () => {
    const r = referenceAt(candles, 750)!;
    expect(r.basis).toBe("prev-close");
    expect(r.price).toBe(1.1);
    expect(r.band).toEqual({ low: 1.1, high: 1.3 });
    expect(r.ageSec).toBe(30);
  });
  it("falls back to the own minute's open (flagged) when the previous candle is too old", () => {
    const r = referenceAt([c(0, 2, 2, 2, 2), c(1800, 3, 3.5, 2.9, 3.2)], 1830)!;
    expect(r.basis).toBe("same-minute-open");
    expect(r.price).toBe(3);
  });
  it("returns null when there is nothing near the trade", () => {
    expect(referenceAt([c(0, 2, 2, 2, 2)], 5000)).toBeNull();
    expect(referenceAt([], 5000)).toBeNull();
  });
});

describe("measureFill", () => {
  it("buy: paid 10 SOL at $50 for 400 tokens worth $1.20 -> fill $1.25, +416.7 bps, $20 cost", () => {
    const m = measureFill("buy", 10, 50, 400, 1.2);
    expect(m.fillPrice).toBeCloseTo(1.25, 12);
    expect(m.bps).toBeCloseTo(416.6667, 3);
    expect(m.costUsd).toBeCloseTo(20, 9);
  });
  it("sell: 400 tokens worth $1.20 for 9 SOL at $50 -> fill $1.125, +625 bps, $30 cost", () => {
    const m = measureFill("sell", 400, 1.2, 9, 50);
    expect(m.fillPrice).toBeCloseTo(1.125, 12);
    expect(m.bps).toBeCloseTo(625, 6);
    expect(m.costUsd).toBeCloseTo(30, 9);
  });
  it("a fill better than market is negative cost", () => {
    const m = measureFill("buy", 10, 50, 500, 1.2);
    expect(m.bps).toBeLessThan(0);
    expect(m.costUsd).toBeCloseTo(-100, 9);
  });
});

describe("timeWindows", () => {
  it("groups minutes so one request of <= 1000 candles covers each group with look-back", () => {
    expect(timeWindows([60, 125, 3000])).toEqual([[60, 3000]]);
    const far = timeWindows([0, 60 * 2000]);
    expect(far).toEqual([[0, 0], [120000, 120000]]);
  });
});
