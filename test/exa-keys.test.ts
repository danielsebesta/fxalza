import assert from "node:assert/strict";
import { test } from "node:test";

// the settings are read when the modules load, so they are set before the import
Object.assign(process.env, { SIDECAR_DISABLED: "1", EXA_FREE_DAILY_MAX: "0", CF_WORKERS: "", EXA_KEY: "first-key, second-key", EXA_DAILY_MAX: "3", PAID_DAILY_MAX: "0" });
for (const key of ["BRIGHTDATA_KEY", "SCRAPEDO_TOKEN", "FIRECRAWL_KEY", "BROWSERBASE_API_KEY"]) delete process.env[key];
const { fetchUrl } = await import("../src/fetcher.ts");

const PRICE_LIST = "https://webapi.alza.cz/api/commodity/v1/1/detailPriceInfoV3?country=CZ&pgrik=p__26752&ucik=null";

const used: string[] = [];
const spentUp = new Set<string>();
globalThis.fetch = (async (_input: string, init: RequestInit) => {
  const key = new Headers(init.headers).get("x-api-key")!;
  used.push(key);
  if (spentUp.has(key)) return new Response("no credit", { status: 402 });
  return new Response(JSON.stringify({ results: [{ text: "{}" }], statuses: [{ status: "success", source: "crawled" }] }));
}) as typeof fetch;

test("the keys take turns", async () => {
  await fetchUrl(PRICE_LIST);
  await fetchUrl(PRICE_LIST);
  assert.deepEqual(used, ["first-key", "second-key"]);
});

test("a key out of credit hands the same request to the next one and is then left out", async () => {
  used.length = 0;
  spentUp.add("first-key");
  assert.equal((await fetchUrl(PRICE_LIST)).via, "exa");
  assert.equal((await fetchUrl(PRICE_LIST)).via, "exa");
  assert.deepEqual(used, ["first-key", "second-key", "second-key"]);
});

test("every key adds its own share to the daily budget", async () => {
  // four of the six requests of the day are used up above
  await fetchUrl(PRICE_LIST);
  await fetchUrl(PRICE_LIST);
  await assert.rejects(fetchUrl(PRICE_LIST), /daily budget of 6/);
});
