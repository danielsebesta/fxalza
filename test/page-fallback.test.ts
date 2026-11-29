import assert from "node:assert/strict";
import { test } from "node:test";

// the settings are read when the modules load, so they are set before the import
Object.assign(process.env, { SIDECAR_DISABLED: "1", EXA_FREE_DAILY_MAX: "0", CF_WORKERS: "https://worker.invalid|test", BENEFITS: "0", BENEFITS_BUDGET_MS: "500", PAGE_FALLBACK_AFTER_MS: "100", HISTORY: "0" });
for (const key of ["BRIGHTDATA_KEY", "SCRAPEDO_TOKEN", "FIRECRAWL_KEY", "EXA_KEY", "BROWSERBASE_API_KEY"]) delete process.env[key];
const { fetchProduct, readProductJson } = await import("../src/alza.ts");
const { CZ, SHOPS } = await import("../src/shops.ts");

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE = `<script type="application/ld+json">${JSON.stringify({ "@type": "Product", name: "From the page", brand: { name: "Maker" }, offers: { price: 5590 } })}</script>`;

// the fields of product 13067221 as its product JSON gave them on 29 November 2026
const json = (id: string, over: object = {}) =>
  JSON.stringify({
    data: {
      id: Number(id),
      name: "From the product JSON",
      priceNoCurrency: 5590,
      avail: "Skladem > 5 ks",
      can_buy: true,
      is_in_stock: true,
      rating: 4.5,
      ratingCount: 0,
      spec: "Popis výrobku, který je dost dlouhý",
      img: "https://image.alza.cz/products/X/X.jpg?width=190&height=190",
      url: `https://www.alza.cz/x-d${id}.htm`,
      priceInfoV3: { mainPriceTag: { primaryPrice: "5 590,-", comparePrice: "6 390,-", priceType: 12, headerText: "BLACK FRIDAY -12 %" } },
      ...over,
    },
  });

interface Reply {
  body: string;
  status?: number;
  ms?: number;
}

// serves the page and the product JSON through the stubbed worker and notes which of them were asked for
async function serve(page: Reply, product: Reply, id: string) {
  const asked: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string) => {
    const url = new URL(new URL(input).searchParams.get("url")!);
    const isJson = url.pathname.startsWith("/api/router/");
    asked.push(isJson ? `json ${url.searchParams.get("culture")}` : "page");
    const reply = isJson ? product : page;
    await wait(reply.ms ?? 1);
    return new Response(reply.body, { headers: { "x-upstream-status": String(reply.status ?? 200) } });
  }) as typeof fetch;
  const started = Date.now();
  try {
    const data = await fetchProduct(id, `/x-d${id}.htm`).catch((e: Error) => e);
    return { data, asked, ms: Date.now() - started };
  } finally {
    // a page that lost the race is still on its way
    await wait(page.ms ?? 0);
    globalThis.fetch = realFetch;
  }
}

test("a page without product data gives way to the product JSON", async () => {
  const r = await serve({ body: "<html>nothing here</html>" }, { body: json("101") }, "101");
  assert.ok(!(r.data instanceof Error), String(r.data));
  assert.equal(r.data.name, "From the product JSON");
  assert.equal(r.data.price, 5590);
  assert.equal(r.data.availability, "InStock");
  assert.equal(r.data.brand, null);
  assert.equal(r.data.image, "https://image.alza.cz/products/X/X.jpg");
  assert.equal(r.data.canonicalUrl, "https://www.alza.cz/x-d101.htm");
  assert.deepEqual(r.data.benefits.map((b) => [b.kind, b.price, b.percentShown]), [["blackfriday", 5590, 12]]);
  assert.deepEqual(r.asked, ["page", "json cs-CZ"]);
});

test("a page that comes in time is the only thing asked for", async () => {
  const r = await serve({ body: PAGE }, { body: json("102") }, "102");
  assert.ok(!(r.data instanceof Error));
  assert.equal(r.data.name, "From the page");
  assert.deepEqual(r.asked, ["page"]);
});

test("a slow page is still preferred while the card has time", async () => {
  const r = await serve({ body: PAGE, ms: 250 }, { body: json("103") }, "103");
  assert.ok(!(r.data instanceof Error));
  assert.equal(r.data.name, "From the page");
  assert.equal(r.data.brand, "Maker");
  assert.equal(r.asked.length, 2);
});

test("a page that misses the deadline is replaced by the product JSON", async () => {
  const r = await serve({ body: PAGE, ms: 1500 }, { body: json("104") }, "104");
  assert.ok(!(r.data instanceof Error));
  assert.equal(r.data.name, "From the product JSON");
  assert.ok(r.ms >= 450 && r.ms < 1200, `took ${r.ms} ms`);
});

test("when the product JSON does not help, the card waits for a late page", async () => {
  const r = await serve({ body: PAGE, ms: 800 }, { body: '{"data":null}' }, "105");
  assert.ok(!(r.data instanceof Error));
  assert.equal(r.data.name, "From the page");
});

test("second hand goods are never built from the product JSON", async () => {
  const r = await serve({ body: "<html>nothing here</html>" }, { body: json("106", { avail: "Rozbaleno - skladem 1 ks" }) }, "106");
  assert.ok(r.data instanceof Error);
  assert.match(r.data.message, /no Product JSON-LD/);
});

// the stock labels and the ends of the addresses as the shops wrote them on 29 November 2026
test("second hand goods are told apart in every shop, by the label or by the address alone", () => {
  const labels = {
    cz: ["Rozbaleno - skladem 2 ks", "Zánovní - skladem 1 ks", "Použité - skladem 1 ks"],
    sk: ["Rozbalené - na sklade 3 ks", "Zánovné - na sklade 4 ks", "Použité - na sklade 1 ks"],
    hu: ["Felbontott - raktáron 3 db", "Újszerű - raktáron 4 db", "Használt - raktáron 1 db"],
    de: ["Geöffnet auf Lager 3 Stk.", "Neuwertig auf Lager 4 Stk.", "Gebraucht auf Lager 1 Stk."],
    at: ["Geöffnet auf Lager 3 Stk."],
  } as const;
  for (const [code, list] of Object.entries(labels)) {
    for (const avail of list) assert.equal(readProductJson(json("1", { avail }), SHOPS[code as keyof typeof labels], "1"), null, `${code}: ${avail}`);
  }
  for (const grade of ["levne", "sleva", "bazar"]) {
    assert.equal(readProductJson(json("1", { avail: "Prodej skončil", url: `https://www.alza.cz/x-${grade}-d1.htm` }), CZ, "1"), null, grade);
  }
});

test("a product that is not there is not looked for in the product JSON", async () => {
  const r = await serve({ body: "gone", status: 404 }, { body: json("107") }, "107");
  assert.ok(r.data instanceof Error);
  assert.match(r.data.message, /HTTP 404/);
  assert.deepEqual(r.asked, ["page"]);
});

test("the product JSON of another product, or no JSON at all, is not read", () => {
  assert.equal(readProductJson(json("1"), CZ, "2"), null);
  assert.equal(readProductJson("<html></html>", CZ, "1"), null);
  assert.equal(readProductJson(json("1", { url: undefined }), CZ, "1"), null);
  assert.equal(readProductJson(json("1", { avail: "Na sklade > 5 ks" }), SHOPS.sk, "1")?.availability, "InStock");
  assert.equal(readProductJson(json("1", { avail: "Prodej skončil", can_buy: false, is_in_stock: false }), CZ, "1")?.availability, "Discontinued");
});
