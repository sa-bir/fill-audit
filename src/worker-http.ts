// The Worker's transport for an audit: plain fetch behind a per-invocation request budget, with a small
// in-memory memo of CoinGecko answers (per isolate).
//
// Request arithmetic for one audit on Cloudflare Workers Free (50 subrequests per invocation):
//   one pool of 48 requests (AUDIT_REQUESTS), 2 under the platform limit;
//   Solana RPC first: 1 getSignaturesForAddress + up to 25 getTransaction + up to 8 retries = 34 at most;
//   CoinGecko gets what is left: 22 when the RPC needed no retry, never less than 14. Of that, 4 are kept
//   for retries after a 429 and the rest is the plan handed to the audit (18 as a rule, never less than 10).
// The Cache API is not used: its calls count as subrequests too, and it has no effect on *.workers.dev.
// A request over the budget is not made: the transport throws RequestBudgetError and the audit records
// "request budget" on the transaction or swap concerned.

import { RequestBudget } from "./guard";
import { AuditFailure, RequestBudgetError, type Http } from "./sources";

/** Subrequests one invocation may make on Workers Free. */
export const PLATFORM_SUBREQUEST_LIMIT = 50;
/** Most signatures one audit on the Worker scans. */
export const MAX_AUDIT_LIMIT = 25;
/** Outbound requests one audit may make in all, of both kinds. */
export const AUDIT_REQUESTS = 48;
/** Spare Solana RPC requests for retries (rate-limit answers, the transaction-version fallback). */
export const AUDIT_RPC_SPARE = 8;
/** Solana RPC requests one audit may make: 1 + MAX_AUDIT_LIMIT, plus the spare. */
export const AUDIT_RPC_REQUESTS = 1 + MAX_AUDIT_LIMIT + AUDIT_RPC_SPARE;
/** CoinGecko requests kept out of the plan, for retries after a 429. */
export const AUDIT_COINGECKO_SPARE = 4;
/** CoinGecko requests an audit plans when the RPC phase needed no retry (26 requests): 48 - 26 - 4. */
export const AUDIT_COINGECKO_CALLS = AUDIT_REQUESTS - (1 + MAX_AUDIT_LIMIT) - AUDIT_COINGECKO_SPARE;
/** CoinGecko requests an audit can always plan, even when the RPC phase used all of its retries. */
export const AUDIT_COINGECKO_CALLS_MIN = AUDIT_REQUESTS - AUDIT_RPC_REQUESTS - AUDIT_COINGECKO_SPARE;

export function auditBudget(): RequestBudget {
  return new RequestBudget({ total: AUDIT_REQUESTS, rpc: AUDIT_RPC_REQUESTS });
}

/**
 * CoinGecko requests the audit may plan, asked once the RPC phase is over: what is left of the budget,
 * less the spare for 429 retries. Passed to runAudit as maxCoingeckoCalls.
 */
export function coingeckoPlan(budget: RequestBudget): number {
  return Math.max(0, budget.left - AUDIT_COINGECKO_SPARE);
}

export const SUBREQUEST_FAILURE =
  "The audit needed more outbound requests than the hosting plan allows in one run, so it was stopped. Nothing was priced. Try again in a minute.";

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

/** Cloudflare's own refusal, should it ever be reached, fails the audit: it is not a fact about any swap. */
async function guarded(fetchFn: FetchFn, url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetchFn(url, init);
  } catch (e) {
    if (/too many subrequests/i.test(String((e as Error)?.message ?? e))) throw new AuditFailure(SUBREQUEST_FAILURE);
    throw e;
  }
}

const memo = new Map<string, { at: number; body: any }>();
const MEMO_MAX = 400;

/** For tests: forget remembered CoinGecko answers. */
export function clearMemo(): void {
  memo.clear();
}

export function workerHttp(budget: RequestBudget, fetchFn: FetchFn = (url, init) => fetch(url, init)): Http {
  return {
    async get(url, headers, ttl = 300) {
      const hit = memo.get(url);
      if (hit && Date.now() - hit.at < ttl * 1000) return { status: 200, body: hit.body, cached: true };
      if (!budget.take("coingecko")) throw new RequestBudgetError();
      const res = await guarded(fetchFn, url, { headers });
      const text = await res.text();
      let body: any = null;
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
      if (res.status === 200 && body) {
        memo.delete(url);
        memo.set(url, { at: Date.now(), body });
        // Keep isolate memory bounded: drop the oldest answers (Map keeps insertion order).
        while (memo.size > MEMO_MAX) memo.delete(memo.keys().next().value!);
      }
      return { status: res.status, body };
    },
    async post(url, payload) {
      if (!budget.take("rpc")) throw new RequestBudgetError();
      const res = await guarded(fetchFn, url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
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
