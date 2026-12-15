// CLI: run the same audit as the Worker, from a terminal.
//   npx tsx scripts/audit.ts <wallet> [--limit 25] [--record test/fixtures/name.json] [--replay test/fixtures/name.json]
// Transport is curl (works where Node's fetch has no network). Responses are cached in .cache/ so
// re-runs do not spend rate limit (delete .cache/ for fresh signatures); --record writes every response used into one fixture file for tests.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { runAudit } from "../src/audit";
import { configFrom, type Http } from "../src/sources";

const args = process.argv.slice(2);
const wallet = args.find((a) => !a.startsWith("--") && !/^\d+$/.test(a) && !a.endsWith(".json"));
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
if (!wallet) {
  console.error("usage: npx tsx scripts/audit.ts <wallet> [--limit 25] [--record file.json] [--replay file.json] [--json]");
  process.exit(1);
}

export function requestKey(method: string, url: string, body?: unknown): string {
  if (method === "POST") {
    const b = body as { method: string; params: unknown[] };
    return `rpc:${b.method}:${JSON.stringify(b.params)}`;
  }
  // Strip the base so fixtures work with any CoinGecko base URL.
  return "get:" + url.replace(/^https?:\/\/[^/]+(\/api\/v\d)?(\/onchain)?/, "");
}

const replay = opt("replay");
const record = opt("record");
const recorded: Record<string, unknown> = replay ? JSON.parse(readFileSync(replay, "utf8")) : {};
const used: Record<string, unknown> = {};
mkdirSync(".cache", { recursive: true });

function curl(url: string, headers: Record<string, string>, body?: unknown): { status: number; body: any } {
  const argv = ["-s", "-w", "\n%{http_code}", "--max-time", "30"];
  for (const [k, v] of Object.entries(headers)) argv.push("-H", `${k}: ${v}`);
  if (body !== undefined) argv.push("-H", "content-type: application/json", "--data-binary", JSON.stringify(body));
  argv.push(url);
  const out = execFileSync("curl", argv, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const i = out.lastIndexOf("\n");
  const status = Number(out.slice(i + 1));
  let parsed: any = null;
  try {
    parsed = JSON.parse(out.slice(0, i));
  } catch {
    parsed = null;
  }
  if (parsed?.error?.code === 429) return { status: 429, body: parsed };
  return { status, body: parsed };
}

function viaCache(key: string, live: () => { status: number; body: any }): { status: number; body: any; cached?: boolean } {
  if (key in recorded) {
    used[key] = recorded[key];
    return { status: recorded[key] === null ? 404 : 200, body: recorded[key], cached: true };
  }
  if (replay) throw new Error(`not in fixture: ${key}`);
  const file = `.cache/${createHash("sha1").update(key).digest("hex")}.json`;
  if (existsSync(file)) {
    const body = JSON.parse(readFileSync(file, "utf8"));
    used[key] = body;
    return { status: 200, body, cached: true };
  }
  const r = live();
  if (r.status === 200 && r.body && !r.body.error) {
    writeFileSync(file, JSON.stringify(r.body));
    used[key] = r.body;
  } else if (r.status === 404) used[key] = null;
  return r;
}

const http: Http = {
  async get(url, headers) {
    return viaCache(requestKey("GET", url), () => curl(url, headers));
  },
  async post(url, body) {
    return viaCache(requestKey("POST", url, body), () => curl(url, {}, body));
  },
};

const cfg = configFrom(process.env);
const report = await runAudit(wallet, cfg, http, { limit: Number(opt("limit") ?? 25) });
if (record) writeFileSync(record, JSON.stringify(used, null, 0));

if (args.includes("--json")) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const f = (n: number | null | undefined, d = 2) => (n == null ? "-" : n.toLocaleString("en-US", { maximumFractionDigits: d, minimumFractionDigits: d }));
  const p = (n: number | null | undefined) => (n == null ? "-" : n.toPrecision(5));
  console.log(`Wallet ${report.wallet}  source: ${report.source}`);
  console.log(`Scanned ${report.scanned} signatures, ${report.totals.swaps} swaps, ${report.totals.priced} priced, ${report.totals.outliers} outliers`);
  console.log(`Hidden cost: $${f(report.totals.costUsd)} on $${f(report.totals.notionalUsd)} (${f(report.totals.avgBps, 1)} bps)\n`);
  for (const r of report.swaps) {
    console.log(
      [
        new Date(r.time * 1000).toISOString().slice(5, 19),
        r.side.padEnd(4),
        r.token.symbol.padEnd(10),
        `fill ${p(r.fillPrice)}`.padEnd(16),
        `mkt ${p(r.marketPrice)}`.padEnd(15),
        r.priced ? `${f(r.bps, 0)} bps`.padStart(10) : "not priced".padStart(10),
        r.priced ? `$${f(r.costUsd)}`.padStart(10) : "",
        r.confidence ?? "",
        r.venue,
        r.signature.slice(0, 10),
        r.reason ?? "",
      ].join("  "),
    );
  }
  console.log(`\nCalls: ${report.usage.rpcCalls} RPC, ${report.usage.coingeckoCalls} CoinGecko`);
}
