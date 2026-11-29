import assert from "node:assert/strict";
import { test } from "node:test";

// the settings are read when the modules load, so they are set before the import
Object.assign(process.env, { SIDECAR_DISABLED: "1", CF_WORKERS: "", EXA_FREE_DAILY_MAX: "12", PAID_DAILY_MAX: "0", FETCH_COOLDOWN_MS: "150" });
for (const key of ["BRIGHTDATA_KEY", "SCRAPEDO_TOKEN", "FIRECRAWL_KEY", "EXA_KEY", "BROWSERBASE_API_KEY"]) delete process.env[key];
const { fetchUrl } = await import("../src/fetcher.ts");

const PRICE_LIST = "https://webapi.alza.cz/api/commodity/v1/1/detailPriceInfoV3?country=CZ&pgrik=p__26752&ucik=null";
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// the shape of the answers of mcp.exa.ai on 29 November 2026
const event = (text: string, isError?: boolean) => `event: message\ndata: ${JSON.stringify({ result: { content: [{ type: "text", text }], ...(isError ? { isError } : {}) }, jsonrpc: "2.0", id: 1 })}\n\n`;
const page = (body: string) => event(`# title\nURL: https://example.com\n\n${body}`);

let answer = { body: "", status: 200 };
const sent: { url: string; key: string | null; asked: string }[] = [];
globalThis.fetch = (async (input: string, init: RequestInit) => {
  sent.push({ url: input, key: new Headers(init.headers).get("x-api-key"), asked: JSON.parse(String(init.body)).params.arguments.urls[0] });
  return new Response(answer.body, { status: answer.status });
}) as typeof fetch;

test("without a key a price list comes through the public endpoint, under an address never asked before", async () => {
  answer = { body: page('{ \n "mainPriceTag": {} \n}'), status: 200 };
  const res = await fetchUrl(PRICE_LIST);
  assert.equal(res.via, "exa-free");
  assert.deepEqual(JSON.parse(res.body), { mainPriceTag: {} });
  await fetchUrl(PRICE_LIST);
  assert.equal(sent[0]!.url, "https://mcp.exa.ai/mcp");
  assert.equal(sent[0]!.key, null);
  assert.ok(sent[0]!.asked.startsWith(PRICE_LIST));
  assert.match(sent[0]!.asked.slice(PRICE_LIST.length), /^&fx=[0-9a-f]{8}$/);
  assert.notEqual(sent[0]!.asked, sent[1]!.asked);
});

test("a page that is not JSON is never asked for this way either", async () => {
  const before = sent.length;
  await assert.rejects(fetchUrl("https://www.alza.cz/-d1.htm"), /no provider available/);
  assert.equal(sent.length, before);
});

test("an address that is not found does not leave the endpoint out", async () => {
  answer = { body: event("Error fetching URL(s): https://example.com: CRAWL_NOT_FOUND", true), status: 200 };
  const before = sent.length;
  for (let i = 0; i < 4; i++) await assert.rejects(fetchUrl(PRICE_LIST), /exa-free: not found/);
  assert.equal(sent.length, before + 4);
});

test("a rate limit, a failed fetch and a page of words rest it after the third in a row", async () => {
  const before = sent.length;
  answer = { body: "slow down", status: 429 };
  // asked twice before it counts as a failure
  await assert.rejects(fetchUrl(PRICE_LIST), /HTTP 429/);
  assert.equal(sent.length, before + 2);
  answer = { body: event("Error fetching URL(s): https://example.com: CRAWL_TIMEOUT", true), status: 200 };
  await assert.rejects(fetchUrl(PRICE_LIST), /CRAWL_TIMEOUT/);
  answer = { body: page("Our security systems have temporarily blocked your access"), status: 200 };
  await assert.rejects(fetchUrl(PRICE_LIST), /not JSON/);
  await assert.rejects(fetchUrl(PRICE_LIST), /no provider available/);
  assert.equal(sent.length, before + 4);
  await wait(180);
  answer = { body: page("{}"), status: 200 };
  assert.equal((await fetchUrl(PRICE_LIST)).via, "exa-free");
});

test("it has a daily budget of its own", async () => {
  answer = { body: page("{}"), status: 200 };
  // ten of the twelve are used up above
  await fetchUrl(PRICE_LIST);
  await fetchUrl(PRICE_LIST);
  const before = sent.length;
  await assert.rejects(fetchUrl(PRICE_LIST), /daily budget of 12/);
  assert.equal(sent.length, before);
});
