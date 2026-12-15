// The static page says what the code does: text checks on public/index.html and public/app.js.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { NOT_PRICED_BUDGET, NOT_READ_BUDGET } from "../src/audit";
import { EXIT_COST_CAVEAT } from "../src/radar/exit-cost.js";
import { MAX_AUDIT_LIMIT } from "../src/worker-http";

const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const js = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");

describe("page", () => {
  it("offers no audit larger than the Worker runs", () => {
    expect(html).not.toMatch(/last 50 tx|value="50">last/);
    expect(html).not.toContain('id="limit"');
    expect(js).toContain(`const AUDIT_LIMIT = ${MAX_AUDIT_LIMIT};`);
    expect(js).not.toMatch(/limit=50|"50"/);
  });

  it("does not call a swap left out by the request budget 'no market candle'", () => {
    expect(js).not.toContain("not priced (no market candle)");
    expect(js).toContain(JSON.stringify(NOT_PRICED_BUDGET));
    expect(js).toContain(JSON.stringify(NOT_READ_BUDGET));
  });

  it("counts transactions the request budget left unread in the line under the headline", () => {
    expect(js).toContain("r.skipped.filter((s) => s.reason === NOT_READ_BUDGET).length");
    expect(js).toContain("of them not read (this audit's request budget was used up)");
  });

  it("describes the exit check as two quotes against the market as it stands, with the estimate's assumptions", () => {
    for (const text of [html, js, EXIT_COST_CAVEAT]) expect(text).not.toMatch(/straight back|back to back|Reserve implies|Real round trip/);
    expect(html).toContain("two executable Jupiter quotes at the same moment, against the market as it stands");
    expect(html).toContain("an immediate sell would recover part of your own price impact");
    expect(EXIT_COST_CAVEAT).toContain("an immediate sell would recover part of your own price impact");
    expect(html).toContain("one sample; quotes near a threshold move");
    const note = html.slice(html.indexOf('id="exitEstimateNote"'));
    for (const part of ["constant-product", "deepest pool CoinGecko lists", "half of that pool's reserve on each side", "no fees", "concentrated-liquidity or bonding-curve", "For comparison only"]) {
      expect(note).toContain(part);
    }
    expect(js).toContain('"Deepest pool alone, no fees (estimate)"');
  });

  it("links the other two projects as separate projects, without listing this site among them", () => {
    const bar = html.slice(html.indexOf('<nav class="suite"'), html.indexOf("</nav>"));
    expect(bar).toContain("Also by Akratos (separate projects):");
    expect(bar).toContain('href="https://caller-scorecard.sabirweb3.workers.dev/"');
    expect(bar).toContain('href="https://call-vetter.sabirweb3.workers.dev/"');
    expect(bar).not.toMatch(/Fill Audit|Akratos tools/);
  });

  it("says the limits and caches are per server, not global", () => {
    expect(js).toContain("kept up to 5 min by the server that answered");
  });
});
