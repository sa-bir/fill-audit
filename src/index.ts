// Cloudflare Worker: serves the static page (assets/) and GET /api/audit?wallet=...&limit=...

import { isWallet, runAudit } from "./audit";
import { configFrom, type Env as SourceEnv, type Http } from "./sources";

interface Env extends SourceEnv {
  ASSETS: Fetcher;
  AUDIT_DEFAULT_LIMIT?: string;
}

const memo = new Map<string, { at: number; body: any; status: number }>();

/** fetch() with the Cloudflare Cache API in front of GET requests (keys never become part of the cache key). */
function workerHttp(ctx: ExecutionContext): Http {
  return {
    async get(url, headers, ttl = 300) {
      const hit = memo.get(url);
      if (hit && Date.now() - hit.at < ttl * 1000) return { status: hit.status, body: hit.body, cached: true };
      const cache = (caches as any).default as Cache;
      const key = new Request(url);
      const cached = await cache.match(key);
      if (cached) {
        const body = await cached.json();
        memo.set(url, { at: Date.now(), body, status: 200 });
        return { status: 200, body, cached: true };
      }
      const res = await fetch(url, { headers });
      const text = await res.text();
      let body: any = null;
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
      if (res.status === 200 && body) {
        memo.set(url, { at: Date.now(), body, status: 200 });
        ctx.waitUntil(
          cache.put(key, new Response(text, { headers: { "content-type": "application/json", "cache-control": `public, max-age=${ttl}` } })),
        );
      }
      return { status: res.status, body };
    },
    async post(url, payload) {
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
      let body: any = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      return { status: res.status, body };
    },
  };
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/api/health") {
      const cfg = configFrom(env);
      return json({ ok: true, source: cfg.sourceLabel, rpc: new URL(cfg.rpcUrl).host });
    }
    if (url.pathname === "/api/audit") {
      const wallet = (url.searchParams.get("wallet") ?? "").trim();
      if (!isWallet(wallet)) return json({ error: "Enter a Solana wallet address (base58, 32-44 characters)." }, 400);
      const limit = Number(url.searchParams.get("limit") ?? env.AUDIT_DEFAULT_LIMIT ?? 25);
      try {
        const report = await runAudit(wallet, configFrom(env), workerHttp(ctx), { limit: Number.isFinite(limit) ? limit : 25 });
        return json(report);
      } catch (e) {
        return json({ error: (e as Error).message }, 502);
      }
    }
    return env.ASSETS.fetch(request);
  },
};
