import assert from "node:assert/strict";
import { test } from "node:test";
import type { Provider } from "../src/fetcher.ts";

// the settings are read when the modules load, so they are set before the import
Object.assign(process.env, { SIDECAR_DISABLED: "1", EXA_FREE_DAILY_MAX: "0", CF_WORKERS: "", EXA_KEY: "test-key", EXA_DAILY_MAX: "20", PAID_DAILY_MAX: "0", FETCH_COOLDOWN_MS: "150" });
for (const key of ["BRIGHTDATA_KEY", "SCRAPEDO_TOKEN", "FIRECRAWL_KEY", "BROWSERBASE_API_KEY"]) delete process.env[key];
const { fetchUrl, fetchWith } = await import("../src/fetcher.ts");

const PRICE_LIST = "https://webapi.alza.cz/api/commodity/v1/1/detailPriceInfoV3?country=CZ&pgrik=p__26752&ucik=null";
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let answer: object = {};
const sent: { url: string; key: string | null; body: any }[] = [];
globalThis.fetch = (async (input: string, init: RequestInit) => {
  sent.push({ url: input, key: new Headers(init.headers).get("x-api-key"), body: JSON.parse(String(init.body)) });
  return new Response(JSON.stringify(answer));
}) as typeof fetch;

const live = (text: string) => ({ results: [{ text }], statuses: [{ status: "success", source: "crawled" }] });

test("a price list comes through Exa as a live fetch, on a budget outside the shared paid one", async () => {
  answer = live('{"mainPriceTag":{}}\n');
  const res = await fetchUrl(PRICE_LIST);
  assert.equal(res.via, "exa");
  assert.equal(res.body, '{"mainPriceTag":{}}');
  assert.equal(sent[0]!.url, "https://api.exa.ai/contents");
  assert.equal(sent[0]!.key, "test-key");
  assert.deepEqual(sent[0]!.body.urls, [PRICE_LIST]);
  assert.equal(sent[0]!.body.maxAgeHours, 0);
});

test("a page that is not JSON is never asked of Exa", async () => {
  const before = sent.length;
  await assert.rejects(fetchUrl("https://www.alza.cz/-d1.htm"), /no provider available/);
  await assert.rejects(fetchUrl("https://example.com/api/commodity/v1/1/x"), /no provider available/);
  assert.equal(sent.length, before);
});

test("an address Exa cannot find does not leave Exa out", async () => {
  answer = { results: [], statuses: [{ status: "error", error: { tag: "CRAWL_NOT_FOUND", httpStatusCode: 404 } }] };
  const before = sent.length;
  for (let i = 0; i < 5; i++) await assert.rejects(fetchUrl(PRICE_LIST), /exa: not found/);
  assert.equal(sent.length, before + 5);
});

test("an older copy and a page of words are refused, and three refusals in a row rest Exa for a while", async () => {
  const before = sent.length;
  answer = { results: [{ text: "{}" }], statuses: [{ status: "success", source: "cached" }] };
  await assert.rejects(fetchUrl(PRICE_LIST), /not fetched live \(cached\)/);
  answer = live("We're sorry, but our security systems have temporarily blocked your access");
  await assert.rejects(fetchUrl(PRICE_LIST), /not JSON/);
  answer = { results: [], statuses: [{ status: "error", error: { tag: "CRAWL_TIMEOUT" } }] };
  await assert.rejects(fetchUrl(PRICE_LIST), /CRAWL_TIMEOUT/);
  await assert.rejects(fetchUrl(PRICE_LIST), /no provider available/);
  assert.equal(sent.length, before + 3);
  await wait(180);
  answer = live("{}");
  assert.equal((await fetchUrl(PRICE_LIST)).via, "exa");
});

test("Exa has a daily budget of its own", async () => {
  answer = live("{}");
  while (sent.length < 20) await fetchUrl(PRICE_LIST);
  await assert.rejects(fetchUrl(PRICE_LIST), /daily budget of 20/);
  assert.equal(sent.length, 20);
});

test("a provider marked first goes before the other paid ones, and one that cannot read the address is skipped", async () => {
  const calls: string[] = [];
  const stub = (name: string, extra: Partial<Provider> = {}): Provider => ({
    name,
    dailyMax: 5,
    enabled: () => true,
    run: async () => {
      calls.push(name);
      return { status: 502, body: "" };
    },
    ...extra,
  });
  await fetchWith([stub("p-preferred"), stub("p-blind", { supports: () => false }), stub("p-first", { first: true })], PRICE_LIST, { prefer: ["p-preferred"] }, 50);
  assert.deepEqual(calls, ["p-first", "p-preferred"]);
});
