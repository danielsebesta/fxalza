import assert from "node:assert/strict";
import { test } from "node:test";

// the settings are read when the modules load, so they are set before the import
Object.assign(process.env, { SIDECAR_DISABLED: "1", EXA_FREE_DAILY_MAX: "0", CF_WORKERS: "https://worker.invalid|test", BENEFITS_BUDGET_MS: "500", HISTORY: "0" });
for (const key of ["BRIGHTDATA_KEY", "SCRAPEDO_TOKEN", "FIRECRAWL_KEY", "EXA_KEY", "BROWSERBASE_API_KEY"]) delete process.env[key];
const { availabilityKey, fetchProduct, parseGifts } = await import("../src/alza.ts");
const { SHOPS } = await import("../src/shops.ts");

// the gifts of product 13573067 as its product JSON gave them on 23 December 2026
const PROMOS = [
  { count: 1, is_enabled: true, name: "Dárek Lenovo 2 měsíce Adobe Creative Cloud členství", price: "2 490,-" },
  { count: 1, is_enabled: true, name: "Dárek Lenovo Premium Care - bez nutnosti registrace, předaktivováno", price: "1 799,-" },
  { count: 1, is_enabled: true, name: "Dárek Lenovo Zoner Photo Studio X 1 rok - nutná registrace", price: "1 370,-" },
];

test("gifts lose the word for a gift and the note on registering", () => {
  assert.deepEqual(parseGifts(PROMOS), [
    { name: "Lenovo 2 měsíce Adobe Creative Cloud členství", count: 1, price: 2490 },
    { name: "Lenovo Premium Care", count: 1, price: 1799 },
    { name: "Lenovo Zoner Photo Studio X 1 rok", count: 1, price: 1370 },
  ]);
  assert.deepEqual(
    parseGifts([
      { name: "Promo elektronický klíč Intel Holiday Bundle - 2 ze 7 herních titulů - nutno uplatnit do 15.3.2027" },
      { name: "Dárek Aplikace Focai  (12ti měsíční subscription v hodnotě 3490 Kč)" },
    ]).map((g) => g.name),
    ["Intel Holiday Bundle - 2 ze 7 herních titulů", "Aplikace Focai"],
  );
  assert.deepEqual(parseGifts([{ name: "Cestovní adaptér - černý", count: 2, price: null }]), [{ name: "Cestovní adaptér - černý", count: 2, price: null }]);
  assert.deepEqual(parseGifts([{ name: "Off", is_enabled: false }, null, {}]), []);
  assert.deepEqual(parseGifts(undefined), []);
});

test("a thing that cannot be bought on its own is not called unavailable", () => {
  const page = (label: string) => `<span class="stcStock avlVal avl0 none" title="${label}">`;
  assert.equal(availabilityKey("https://schema.org/Discontinued", page("Nelze koupit samostatně")), "NotSoldSeparately");
  assert.equal(availabilityKey("https://schema.org/Discontinued", page("Nie je možné kúpiť samostatne"), SHOPS.sk), "NotSoldSeparately");
});

async function productWith(json: string) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string) => {
    const url = new URL(new URL(input).searchParams.get("url")!);
    const body = url.pathname.startsWith("/api/router/")
      ? json
      : url.pathname.includes("detailPriceInfo")
        ? JSON.stringify({ mainPriceTag: { primaryPrice: "799,-", priceType: 1, priceGroupType: 0 } })
        : `<script type="application/ld+json">${JSON.stringify({ "@type": "Product", name: "Power bank", offers: { price: 799 } })}</script>`;
    return new Response(body, { headers: { "x-upstream-status": "200" } });
  }) as typeof fetch;
  try {
    return await fetchProduct("12352167", "/x-d12352167.htm");
  } finally {
    globalThis.fetch = realFetch;
  }
}

test("the gifts of the product JSON come with the product, and a product JSON that does not help leaves them out", async () => {
  const withGift = await productWith(JSON.stringify({ data: { name: "Power bank", promos: [{ id: 13232364, name: "Cestovní adaptér Wontravel", count: 1, price: "109,-" }] } }));
  assert.deepEqual(withGift.gifts, [{ name: "Cestovní adaptér Wontravel", count: 1, price: 109, id: 13232364 }]);
  const without = await productWith("<html></html>");
  assert.equal(without.name, "Power bank");
  assert.equal(without.gifts, undefined);
});
