import assert from "node:assert/strict";
import { test } from "node:test";
import type { BenefitEntry } from "../src/alza.ts";

// the settings are read when the modules load, so they are set before the import
Object.assign(process.env, { SIDECAR_DISABLED: "1", EXA_FREE_DAILY_MAX: "0", CF_WORKERS: "https://worker.invalid|test", BENEFITS_BUDGET_MS: "300", HISTORY: "0" });
for (const key of ["BRIGHTDATA_KEY", "SCRAPEDO_TOKEN", "FIRECRAWL_KEY", "BROWSERBASE_API_KEY"]) delete process.env[key];
const { fetchProduct } = await import("../src/alza.ts");

// the prices of product 13589913 on 29 November 2026: list price, price with the coupon
const PRICES: Record<string, [number, number]> = {
  p_pg4_e6c95: [208, 166],
  p_pg3_36eef: [222, 177],
  p_pg3is1_2b2fc: [222, 177],
  p_pg5_44266: [235, 188],
  p_pg6_6ce49: [235, 188],
  p__26752: [249, 199],
  p_pg2cd1_ddb4b: [208, 166],
};
const PAGE = `<script type="application/ld+json">${JSON.stringify({ "@type": "Product", name: "Cleaning Kit", offers: { price: 249.01 } })}</script>`;

test("a late basic list does not empty the card, the price of the page stands in until it answers", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string) => {
    const asked = new URL(new URL(input).searchParams.get("url")!);
    const group = asked.searchParams.get("pgrik");
    let body = PAGE;
    if (group) {
      const [list, coupon] = PRICES[group]!;
      body = JSON.stringify({
        mainPriceTag: { primaryPrice: `${list},-`, priceType: 0, priceGroupType: 1 },
        promoPrices: [{ primaryPrice: `${coupon},-`, priceType: 3, discountCouponCode: "ALZADNY20" }],
      });
      // Basic and Bronze miss the budget, as they did on the day
      if (group === "p__26752" || group === "p_pg5_44266") await new Promise((resolve) => setTimeout(resolve, 700));
    }
    return new Response(body, { headers: { "x-upstream-status": "200" } });
  }) as typeof fetch;
  try {
    let deliver: (v: { entries: BenefitEntry[]; complete: boolean }) => void;
    const late = new Promise<{ entries: BenefitEntry[]; complete: boolean }>((resolve) => (deliver = resolve));
    const rows = (entries: BenefitEntry[]): [string, number][] => entries.map((e) => [e.coupon ?? e.label, e.price]);

    const early = await fetchProduct("13589913", "/x-d13589913.htm", (entries, complete) => deliver({ entries, complete }));
    assert.equal(early.partial, true);
    assert.deepEqual(rows(early.benefits), [["Gold", 166], ["Silver/ISIC", 177], ["B2B", 188]]);

    const full = await late;
    assert.equal(full.complete, true);
    assert.deepEqual(rows(full.entries), [["ALZADNY20", 199], ["Gold", 166], ["Silver/ISIC", 177], ["Bronze", 188]]);
  } finally {
    globalThis.fetch = realFetch;
  }
});
