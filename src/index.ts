// Cloudflare Worker: serves the static page (assets/), GET /api/audit?wallet=...&limit=...[&stream=1]
// and GET /api/exit?mint=...&usd=...

import { isWallet, runAudit, type Progress, type Report } from "./audit";
import { ResultCache, WindowLimiter } from "./guard";
import { configFrom, type Env as SourceEnv } from "./sources";
import { exitCheck, ExitInputError, ExitUpstreamError, parseUsd, validateExit, type ExitSheet } from "./exit";
import { auditBudget, coingeckoPlan, MAX_AUDIT_LIMIT, workerHttp } from "./worker-http";

interface Env extends SourceEnv {
  ASSETS: Fetcher;
  AUDIT_DEFAULT_LIMIT?: string;
  /** Fresh (uncached) audits one visitor may start per 10 minutes. Default 6. */
  AUDIT_PER_IP_10MIN?: string;
  /** Fresh audits per hour for one Worker isolate, to protect the monthly CoinGecko quota. Default 60. */
  AUDIT_PER_HOUR?: string;
  /** Fresh exit checks one visitor may start per 10 minutes. Default 10. */
  EXIT_PER_IP_10MIN?: string;
  /** Fresh exit checks per hour for one Worker isolate, counted apart from audits. Default 120. */
  EXIT_PER_HOUR?: string;
}

const RESULT_TTL_MS = 5 * 60_000;
// Everything below lives in this isolate's memory: best effort, not shared between isolates (src/guard.ts).
const results = new ResultCache<Report>(RESULT_TTL_MS);
let perIp: WindowLimiter | null = null;
let perIsolate: WindowLimiter | null = null;
// Exit checks: 5 CoinGecko calls + up to 6 Jupiter quotes each. A quote is only good for a moment: kept 60 s.
const exits = new ResultCache<ExitSheet>(60_000);
let exitPerIp: WindowLimiter | null = null;
let exitPerIsolate: WindowLimiter | null = null;

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

const minutes = (ms: number) => Math.max(1, Math.ceil(ms / 60_000));

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/api/health") {
      const cfg = configFrom(env);
      return json({ ok: true, source: cfg.sourceLabel, rpc: new URL(cfg.rpcUrl).host });
    }
    if (url.pathname === "/api/audit") return audit(url, request, env, ctx);
    if (url.pathname === "/api/exit") return exitRoute(url, request, env);
    return env.ASSETS.fetch(request);
  },
};

async function audit(url: URL, request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const wallet = (url.searchParams.get("wallet") ?? "").trim();
  if (!isWallet(wallet)) return json({ error: "Enter a Solana wallet address (base58, 32-44 characters)." }, 400);
  // At most 25: one audit must fit the 50 outbound requests of a Workers Free invocation (src/worker-http.ts).
  const rawLimit = Number(url.searchParams.get("limit") ?? env.AUDIT_DEFAULT_LIMIT ?? MAX_AUDIT_LIMIT);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(MAX_AUDIT_LIMIT, Math.floor(rawLimit))) : MAX_AUDIT_LIMIT;
  const stream = url.searchParams.get("stream") === "1";
  const key = `${wallet}|${limit}`;

  // 1. Same wallet and size audited by this isolate in the last 5 minutes: answer from memory, no quota spent, no limit.
  const hit = results.get(key);
  if (hit) return answer(stream, { ...hit.value, cache: { hit: true, ageSec: Math.round(hit.ageMs / 1000) } });

  // 2. Same audit already running (double click, two tabs): join it.
  const running = results.inFlight(key);
  if (running) return deliver(stream, ctx, () => running);

  // 3. A fresh audit costs ~10 CoinGecko calls: limit per visitor and per isolate (a bad wallet never gets here).
  const ipMax = Number(env.AUDIT_PER_IP_10MIN ?? 6) || 6;
  perIp ??= new WindowLimiter(ipMax, 10 * 60_000);
  perIsolate ??= new WindowLimiter(Number(env.AUDIT_PER_HOUR ?? 60) || 60, 60 * 60_000);
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  const ipWait = perIp.take(ip);
  if (ipWait > 0) {
    return limited(
      `Limit reached: ${ipMax} new audits per 10 minutes per visitor, to stay inside the CoinGecko API quota. ` +
        `Try again in ${minutes(ipWait)} min. The recorded sample still loads instantly.`,
      ipWait,
    );
  }
  const allWait = perIsolate.take("*");
  if (allWait > 0) {
    perIp.refund(ip);
    return limited(
      `Fill Audit is busy: the hourly budget for new audits is used up (CoinGecko API quota). ` +
        `Try again in ${minutes(allWait)} min, or open the recorded sample.`,
      allWait,
    );
  }

  const cfg = configFrom(env);
  const budget = auditBudget();
  const http = workerHttp(budget);
  // The CoinGecko plan is what the Solana RPC phase left of the budget: asked when that phase is over.
  return deliver(stream, ctx, (onProgress) =>
    results.run(key, () => runAudit(wallet, cfg, http, { limit, onProgress, maxCoingeckoCalls: () => coingeckoPlan(budget) })),
  );
}

async function exitRoute(url: URL, request: Request, env: Env): Promise<Response> {
  const mint = (url.searchParams.get("mint") ?? "").trim();
  const usd = parseUsd(url.searchParams.get("usd"));
  // A request that fails validation costs no API call and is charged to no limit.
  try {
    validateExit(mint, usd);
  } catch (e) {
    return exitError(e);
  }
  const key = `${mint}|${usd}`;
  const hit = exits.get(key);
  if (hit) return json({ ...hit.value, cache: { hit: true, ageSec: Math.round(hit.ageMs / 1000) } });
  const running = exits.inFlight(key);
  if (running) return running.then((s) => json(s)).catch((e) => exitError(e));

  // Exit checks have their own hourly budget, so they cannot use up the audits' budget (and the reverse).
  const ipMax = Number(env.EXIT_PER_IP_10MIN ?? 10) || 10;
  exitPerIp ??= new WindowLimiter(ipMax, 10 * 60_000);
  exitPerIsolate ??= new WindowLimiter(Number(env.EXIT_PER_HOUR ?? 120) || 120, 60 * 60_000);
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  const ipWait = exitPerIp.take(ip);
  if (ipWait > 0) {
    return limited(`Limit reached: ${ipMax} new exit checks per 10 minutes per visitor, to stay inside the CoinGecko API quota. Try again in ${minutes(ipWait)} min.`, ipWait);
  }
  const allWait = exitPerIsolate.take("*");
  if (allWait > 0) {
    exitPerIp.refund(ip);
    return limited(`Fill Audit is busy: the hourly budget for new exit checks is used up (CoinGecko API quota). Try again in ${minutes(allWait)} min.`, allWait);
  }
  const apiKey = env.COINGECKO_PRO_API_KEY || env.COINGECKO_API_KEY;
  const pro = Boolean(env.COINGECKO_PRO_API_KEY);
  try {
    // A sheet with a failed CoinGecko read behind it is answered but not kept.
    return json(await exits.run(key, () => exitCheck(mint, usd, { apiKey, pro }), (sheet) => !sheet.incomplete));
  } catch (e) {
    return exitError(e);
  }
}

function exitError(e: unknown): Response {
  if (e instanceof ExitInputError) return json({ error: e.message }, 400);
  if (e instanceof ExitUpstreamError) return json({ error: e.message }, e.status);
  console.error("exit check failed", e);
  return json({ error: "The exit check failed. Try again in a minute." }, 502);
}

function limited(message: string, waitMs: number): Response {
  return new Response(JSON.stringify({ error: message, limited: true, retryAfterSec: Math.ceil(waitMs / 1000) }), {
    status: 429,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "retry-after": String(Math.ceil(waitMs / 1000)),
    },
  });
}

function answer(stream: boolean, report: unknown): Response {
  if (!stream) return json(report);
  return new Response(JSON.stringify({ type: "report", report }) + "\n", { headers: ndjsonHeaders });
}

const ndjsonHeaders = { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" };

/**
 * Plain JSON, or (stream=1) newline-delimited JSON: {"type":"progress",...} lines while the audit runs,
 * then one {"type":"report"} or {"type":"error"} line.
 */
async function deliver(
  stream: boolean,
  ctx: ExecutionContext,
  start: (onProgress: (p: Progress) => void) => Promise<Report>
): Promise<Response> {
  if (!stream) {
    try {
      return json(await start(() => {}));
    } catch (e) {
      return json({ error: (e as Error).message }, 502);
    }
  }
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const enc = new TextEncoder();
  const send = (obj: unknown) => writer.write(enc.encode(JSON.stringify(obj) + "\n")).catch(() => {});
  let last = 0;
  const work = (async () => {
    send({ type: "progress", stage: "signatures", done: 0, total: 1 });
    try {
      const report = await start((p) => {
        // At most ~5 lines a second; always the last one of a stage.
        const now = Date.now();
        if (now - last < 200 && p.done !== p.total) return;
        last = now;
        send({ type: "progress", ...p });
      });
      await send({ type: "report", report });
    } catch (e) {
      await send({ type: "error", error: (e as Error).message });
    } finally {
      await writer.close().catch(() => {});
    }
  })();
  ctx.waitUntil(work);
  return new Response(readable, { headers: ndjsonHeaders });
}
