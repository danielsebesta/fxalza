import assert from "node:assert/strict";
import { test } from "node:test";
import { buildBenefits, computeTier, levyOf, type TierResult } from "../src/alza.ts";

// price, price type, price group type and crossed out price, as the price lists of real products gave them on 29 November 2026
type List = [number, number, number?, number?];

function card(lists: Record<string, List>, noLevy: List): string[] {
  const read = (name: string, [amount, priceType, priceGroupType = 0, compare]: List): TierResult => {
    const mainPriceTag = { primaryPrice: `${amount},-`, priceType, priceGroupType, ...(compare ? { comparePrice: `${compare},-` } : {}) };
    return { tier: name, ...computeTier({ mainPriceTag }, name === "Basic" || name === "NoLevy") };
  };
  const byTier = new Map(Object.entries(lists).map(([name, list]) => [name, read(name, list)]));
  return buildBenefits(byTier, undefined, levyOf(read("NoLevy", noLevy), byTier)).entries.map((e) => `${e.label} ${e.price}`);
}

const preorder = (type: number): Record<string, List> => ({
  Basic: [389, type],
  Gold: [363, type, 0, 389],
  Silver: [372, type, 0, 389],
  ISIC: [372, type, 0, 389],
  Bronze: [380, type, 0, 389],
  B2B: [380, type, 0, 389],
});

test("a preorder price of a club or a program is a row of its own, not a price without the levy (13521223)", () => {
  assert.deepEqual(card(preorder(9), [363, 9, 0, 389]), ["Gold 363", "Silver/ISIC 372", "Bronze 380"]);
});

test("a kind of price that is not known yet costs the card its club rows but never shows as a price without the levy", () => {
  assert.deepEqual(card(preorder(99), [363, 99, 0, 389]), []);
});

test("a price without the levy is shown when no other list gets that low (4016975)", () => {
  const same: List = [499, 1];
  const lists = { Basic: same, Gold: same, Silver: same, ISIC: same, Bronze: same, B2B: same };
  assert.deepEqual(card(lists, [390, 1]), ["Bez autorského poplatku 390"]);
});

test("a B2B discount in the no-levy list is not a levy, whether the B2B list has answered or not (13001692)", () => {
  const same: List = [48190, 1];
  const lists = { Basic: same, Gold: same, Silver: same, ISIC: same, Bronze: same };
  assert.deepEqual(card({ ...lists, B2B: [44990, 1, 1, 48190] }, [44990, 1, 3, 48190]), ["B2B 44990"]);
  assert.deepEqual(card(lists, [44990, 1, 3, 48190]), []);
});

test("a code in the no-levy list goes on the line of the price without the levy (7929902)", () => {
  const read = (name: string, price: string, coded: string): TierResult => {
    const promoPrices = [{ primaryPrice: coded, priceType: 3, name: "Koupit s kódem ALZADNY20", discountCouponCode: "ALZADNY20" }];
    const mainPriceTag = { primaryPrice: price, priceType: 4, priceGroupType: 0, comparePrice: "4 999,-" };
    return { tier: name, ...computeTier({ mainPriceTag, promoPrices }, name !== "Gold") };
  };
  const byTier = new Map(["Basic", "Gold"].map((n) => [n, read(n, "4 819,-", "3 855,-")]));
  const line = buildBenefits(byTier, undefined, levyOf(read("NoLevy", "4 517,-", "3 613,-"), byTier)).entries.find((e) => e.kind === "levy");
  assert.deepEqual([line?.wasPriceText, line?.priceText, line?.note, line?.percentShown], ["4 517 Kč", "3 613 Kč", "kód", 25]);
});
