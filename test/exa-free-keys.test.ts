import assert from "node:assert/strict";
import { test } from "node:test";

// the settings are read when the modules load, so they are set before the import
Object.assign(process.env, { SIDECAR_DISABLED: "1", CF_WORKERS: "", EXA_KEY: "first-key,second-key", PAID_DAILY_MAX: "0" });
for (const key of ["BRIGHTDATA_KEY", "SCRAPEDO_TOKEN", "FIRECRAWL_KEY", "BROWSERBASE_API_KEY", "EXA_DAILY_MAX", "EXA_FREE_DAILY_MAX"]) delete process.env[key];
const { fetchUrl } = await import("../src/fetcher.ts");

const PRICE_LIST = "https://webapi.alza.cz/api/commodity/v1/1/detailPriceInfoV3?country=CZ&pgrik=p__26752&ucik=null";

const used: string[] = [];
const times: number[] = [];
globalThis.fetch = (async (input: string, init: RequestInit) => {
  times.push(Date.now());
  used.push(new Headers(init.headers).get("x-api-key") ?? "no key");
  if (input === "https://api.exa.ai/contents") return new Response("no credit", { status: 402 });
  return new Response(`data: ${JSON.stringify({ result: { content: [{ text: "# t\nURL: u\n\n{}" }] } })}\n\n`);
}) as typeof fetch;

test("when no key works the same request goes on without one, and so do the next ones", async () => {
  assert.equal((await fetchUrl(PRICE_LIST)).via, "exa-free");
  assert.deepEqual(used, ["first-key", "second-key", "no key"]);
  used.length = 0;
  assert.equal((await fetchUrl(PRICE_LIST)).via, "exa-free");
  assert.deepEqual(used, ["no key"]);
});

test("without a key no more than three requests go out in a second, and the ones that would wait too long are given up", async () => {
  await new Promise((resolve) => setTimeout(resolve, 1200));
  times.length = 0;
  const all = await Promise.allSettled(Array.from({ length: 20 }, () => fetchUrl(PRICE_LIST)));
  for (let i = 3; i < times.length; i++) assert.ok(times[i]! - times[i - 3]! >= 1000, `request ${i + 1} came ${times[i]! - times[i - 3]!} ms after the third before it`);
  // three at once and three more in each of the following three windows fit into the longest wait
  assert.equal(all.filter((r) => r.status === "fulfilled").length, 12);
  assert.match(String((all.find((r) => r.status === "rejected") as PromiseRejectedResult).reason), /too many requests waiting/);
  // giving up for that is not held against it
  assert.equal((await fetchUrl(PRICE_LIST)).via, "exa-free");
});

