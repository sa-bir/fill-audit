import { readFileSync } from "node:fs";
import type { Http } from "../src/sources";

/** Replays responses recorded by `scripts/audit.ts --record` (keys: rpc:<method>:<params> or get:<path>). */
export function fixtureHttp(file: string): Http {
  const rec: Record<string, any> = JSON.parse(readFileSync(new URL(`./fixtures/${file}`, import.meta.url), "utf8"));
  const lookup = (key: string) => {
    if (!(key in rec)) throw new Error(`not in fixture: ${key.slice(0, 120)}`);
    return { status: rec[key] === null ? 404 : 200, body: rec[key], cached: true };
  };
  return {
    async get(url) {
      return lookup("get:" + url.replace(/^https?:\/\/[^/]+(\/api\/v\d)?(\/onchain)?/, ""));
    },
    async post(_url, body: any) {
      return lookup(`rpc:${body.method}:${JSON.stringify(body.params)}`);
    },
  };
}

export function fixtureTx(file: string, sigPrefix: string): any {
  const rec: Record<string, any> = JSON.parse(readFileSync(new URL(`./fixtures/${file}`, import.meta.url), "utf8"));
  const k = Object.keys(rec).find((k) => k.startsWith("rpc:getTransaction") && k.includes(`["${sigPrefix}`));
  if (!k) throw new Error(`no tx ${sigPrefix}`);
  return rec[k].result;
}
