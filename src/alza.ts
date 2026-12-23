import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { track } from "./analytics.ts";
import { fetchUrl } from "./fetcher.ts";
import { fetchPriceHistory, type PriceHistory } from "./history.ts";
import { texts } from "./i18n.ts";
import { kodCodes, parseKodList, type KodItem, type KodList } from "./kodlist.ts";
import { parseProductPath, withoutLanguagePrefix, type Parsed } from "./parse.ts";
import { decodeEntities, emphasisMd, httpsUrlOn } from "./sanitize.ts";
import { CZ, formatMoney, type Shop, type ShopCode } from "./shops.ts";

export { stopSidecar } from "./fetcher.ts";

export interface BenefitEntry {
  kind: "sale" | "blackfriday" | "coupon" | "alzaplus" | "cashback" | "tradein" | "promo" | "tier" | "levy" | "quantity";
  label: string;
  price: number;
  priceText: string;
  percent: number | null;
  percentShown: number | null;
  wasPriceText?: string;
  note?: string;
  // the code of a coupon, so the line can set it in monospace whatever the language of the label
  coupon?: string;
  // the price ladder of a quantity discount, without the base row (1 piece)
  tiers?: QuantityTier[];
}

// A quantity step as the product JSON gives it, with the percent unrounded.
export interface QuantityStep {
  from: number;
  percent: number;
}

// One row of the "Množstevní slevy" ladder on the product page: from this count up, this price per piece.
export interface QuantityTier {
  from: number;
  label: string;
  price: number;
  priceText: string;
  percent: number | null;
}

export interface QuantityDiscount {
  // Alza's own line, e.g. "Sleva už od 2 balení, až 22 %"
  text: string;
  tiers: QuantityTier[];
}

// Something Alza adds to the product for free. The price is what it sells that thing for on its own.
export interface Gift {
  name: string;
  count: number;
  price: number | null;
  // the product the gift is in the shop, for a link to it
  id?: number;
}

export interface ProductData {
  id: string;
  name: string;
  price: number | null;
  priceText: string | null;
  availability: string;
  availabilityText: string;
  condition?: string;
  rating: number | null;
  ratingCount: number | null;
  quantity?: QuantityDiscount;
  gifts?: Gift[];
  brand: string | null;
  description?: string;
  image: string | null;
  canonicalUrl: string;
  benefits: BenefitEntry[];
  partial?: true;
  fetchedAt: string;
  // the shop the product was read from, a missing value means Alza.cz
  shop?: ShopCode;
  history?: PriceHistory;
}

const BENEFITS_ENABLED = process.env.BENEFITS !== "0";
// How long the card waits for the price tiers, counted from the start of the product fetch. It has to end before the server
// answers (EMBED_DEADLINE_MS), so that the card is built from what is in rather than left out.
const BENEFITS_BUDGET_MS = Number(process.env.BENEFITS_BUDGET_MS ?? 7500);

export interface TierDef {
  name: string;
  pgrik: string;
  reference?: boolean;
}

export const TIERS: TierDef[] = [
  { name: "Gold", pgrik: "p_pg4_e6c95" },
  { name: "Silver", pgrik: "p_pg3_36eef" },
  { name: "ISIC", pgrik: "p_pg3is1_2b2fc" },
  { name: "Bronze", pgrik: "p_pg5_44266" },
  { name: "B2B", pgrik: "p_pg6_6ce49" },
  { name: "Basic", pgrik: "p__26752", reference: true },
];

// ISIC is left out where the shop has no such price list.
export function tiersFor(shop: Shop): TierDef[] {
  return shop.hasIsic ? TIERS : TIERS.filter((t) => t.name !== "ISIC");
}

// The price group a buyer lands in after confirming the no-levy purchase (memory media sold "Bez autorského poplatku").
// Outside a levy-bearing product it returns the ordinary price, so the fetch goes to every shop and only a real difference shows.
// This is the Gold list with the levy confirmed away (p_pg1cd1_af922 is the Silver one). The same list without the cd1 is the ordinary
// Gold tier, so the levy is only real where the two differ.
const LEVY_TIER: TierDef = { name: "NoLevy", pgrik: "p_pg2cd1_ddb4b", reference: true };

export interface PriceCandidate {
  amount: number;
  // primaryPrice is whole crowns as printed; Alza works out its discount labels from this exact value
  exact?: number;
  promo: boolean;
  priceType: number | null;
  name: string;
  coupon: string;
}

export interface TierResult {
  tier: string;
  hidden: boolean;
  selected: PriceCandidate | null;
  main: PriceCandidate | null;
  promos: PriceCandidate[];
  compare?: number;
  // what a hidden list prints all the same
  listed?: number;
  // Alza calls the price a discount of a price group
  group?: boolean;
}

function findPricingNode(node: unknown, depth = 0): any | null {
  if (!node || typeof node !== "object" || depth > 30) return null;
  const n = node as Record<string, any>;
  if (n.mainPriceTag || Array.isArray(n.promoPrices)) return n;
  for (const child of Object.values(n)) {
    const r = findPricingNode(child, depth + 1);
    if (r) return r;
  }
  return null;
}

function priceCandidate(v: any, promo = false): PriceCandidate | null {
  if (!v || !["string", "number"].includes(typeof v.primaryPrice)) return null;
  const price = String(v.primaryPrice).trim();
  let numeric = price
    .replace(/\s/g, "")
    .replace(/(?:Kč|CZK|€|EUR|Ft|HUF)$/i, "")
    .replace(/[,.][-–—]$/, "");
  if (/^\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?$/.test(numeric)) numeric = numeric.replace(/\./g, "");
  if (!/^\d+(?:[,.]\d{1,2})?$/.test(numeric)) return null;
  const amount = Number(numeric.replace(",", "."));
  if (!Number.isFinite(amount)) return null;
  return {
    amount,
    // only trusted while it agrees with the printed price, anything else is not this price in crowns
    ...(typeof v.primaryPriceNoCurrency === "number" && Math.abs(v.primaryPriceNoCurrency - amount) <= 1 ? { exact: v.primaryPriceNoCurrency } : {}),
    promo,
    priceType: typeof v.priceType === "number" ? v.priceType : null,
    name: promo && typeof v.name === "string" ? v.name.trim() : "",
    coupon: promo && typeof v.discountCouponCode === "string" ? v.discountCouponCode.trim() : "",
  };
}

// Price types that Alza gives per price group while it keeps the group type of the ordinary price: 7 is a price of the club or
// the program itself, 9 a preorder price and 12 Black Friday (B2B pays 2 990 where the club pays 3 489). Equal to the basic
// price such a one is dropped later.
const GROUP_PRICE_TYPES = new Set([7, 9, 12]);

export function computeTier(pricing: any, reference: boolean): Omit<TierResult, "tier"> {
  const main = pricing.mainPriceTag;
  if (!reference && main?.priceGroupType === 0 && !GROUP_PRICE_TYPES.has(main.priceType)) {
    const listed = priceCandidate(main)?.amount;
    return { hidden: true, selected: null, main: null, promos: [], ...(listed === undefined ? {} : { listed }) };
  }
  const mainCandidate = priceCandidate(main);
  let selected = mainCandidate;
  const promos: PriceCandidate[] = [];
  for (const promo of Array.isArray(pricing.promoPrices) ? pricing.promoPrices : []) {
    const next = priceCandidate(promo, true);
    if (!next) continue;
    promos.push(next);
    if (!selected || next.amount < selected.amount) selected = next;
  }
  const compare = priceCandidate({ primaryPrice: main?.comparePrice });
  const discountBase = compare || (selected?.promo ? mainCandidate : null);
  if (!reference && (main?.priceType === 7 || main?.priceType === 4)) {
    if (!selected || !discountBase || selected.amount === discountBase.amount) {
      return { hidden: true, selected: null, main: mainCandidate, promos, ...(compare ? { compare: compare.amount } : {}) };
    }
  }
  return { hidden: false, selected, main: mainCandidate, promos, ...(compare ? { compare: compare.amount } : {}), ...(main?.priceGroupType > 0 ? { group: true } : {}) };
}

// The no-levy list is Gold and B2B together with the levy confirmed away, so it can undercut the Gold list for other reasons
// than the levy. It counts as one only when Alza does not call it a group's discount, Gold costs what the basic list does and
// no list prints a price that low. Hidden lists are looked at too: a kind of price this code does not know yet may cost a
// card its club rows, but it must not turn into a levy.
export function levyOf(noLevy: TierResult | null, byTier: Map<string, TierResult>): TierResult | null {
  const a = noLevy?.main?.amount;
  const base = byTier.get("Basic")?.main?.amount;
  const gold = byTier.get("Gold");
  if (!noLevy || noLevy.group || a === undefined || base === undefined || !gold) return null;
  // a Gold list that gives no discount comes back hidden, and then it costs what the basic list does
  const b = gold.hidden ? base : gold.main?.amount;
  if (b === undefined || Math.abs(b - base) >= 0.004) return null;
  return [...byTier.values()].every((t) => a < (t.main?.amount ?? t.listed ?? Infinity) - 0.004) ? noLevy : null;
}

export async function fetchTier(id: string, tier: TierDef, shop: Shop = CZ): Promise<TierResult | null> {
  const url = `https://webapi.alza.cz/api/commodity/v1/${id}/detailPriceInfoV3?country=${shop.country}&pgrik=${tier.pgrik}&ucik=null`;
  let res;
  try {
    res = await fetchUrl(url, {
      headers: { Accept: "application/json, text/html;q=0.9" },
      timeoutMs: 8000,
      // a tier can arrive late, so the second worker only helps when the first one is slow
      workerStaggerMs: 400,
      prefer: ["firecrawl"],
      country: shop.country,
      valid: (body) => findPricingNode(JSON.parse(body)) !== null,
    });
  } catch {
    return null;
  }
  if (res.status !== 200) return null;
  let data: unknown;
  try {
    data = JSON.parse(res.body);
  } catch {
    return null;
  }
  const pricing = findPricingNode(data);
  if (!pricing) return null;
  return { tier: tier.name, ...computeTier(pricing, !!tier.reference) };
}

function promoTag(c: PriceCandidate, shop: Shop): string {
  const t = texts(shop.lang);
  if (c.priceType === 4) return "AlzaPlus+";
  if (c.coupon) return t.tagCoupon;
  if (c.priceType === 2) return t.tagTradein;
  if (c.priceType === 1) return t.tagCashback;
  return c.name || t.tagPromo;
}

interface BenefitsResult {
  entries: BenefitEntry[];
  complete: boolean;
  // the tiers the entries were built from, so they can be built again once the page has given a base price
  tiers?: Map<string, TierResult>;
  later?: Promise<BenefitsResult>;
}

const LEVY_WAIT_MS = Number(process.env.LEVY_WAIT_MS ?? 600);
const CLUB_FOLLOWERS = ["Silver", "Bronze"];
// The tiers a complete result always needs. Silver and Bronze are the club and only have a price when Gold has one, so they
// are not required when Gold comes back hidden.
const requiredTiers = (shop: Shop): TierDef[] => tiersFor(shop).filter((t) => !CLUB_FOLLOWERS.includes(t.name));

function clubPriceVisible(t: TierResult | undefined, base: number | null): boolean {
  return !!t && !t.hidden && !!t.main && !!t.selected && base !== null && t.main.amount < base - 0.004;
}

// Gold, Silver and Bronze are the club, so Silver and Bronze only have a price when Gold has one
// (49 of 49 sampled products without a Gold price had none). ISIC and B2B are separate programs
// with prices of their own, so they are never copied into Silver or Bronze.
export function followerTiers(byTier: Map<string, TierResult>): string[] {
  return clubPriceVisible(byTier.get("Gold"), byTier.get("Basic")?.main?.amount ?? null) ? CLUB_FOLLOWERS : [];
}

// A result is complete when every tier that is always required has answered, and the club followers too when Gold shows a
// club price. A hidden Gold makes Silver and Bronze hidden, so their absence is not a missing price.
export function benefitsComplete(byTier: Map<string, TierResult>, shop: Shop = CZ): boolean {
  return requiredTiers(shop).every((t) => byTier.has(t.name)) && followerTiers(byTier).every((n) => byTier.has(n));
}

async function fetchBenefits(shop: Shop, id: string, deadline: number): Promise<BenefitsResult> {
  const byTier = new Map<string, TierResult>();
  let noLevy: TierResult | null = null;
  const load = (t: TierDef): Promise<void> =>
    fetchTier(id, t, shop)
      .then((r) => {
        if (r) byTier.set(r.tier, r);
      })
      .catch(() => {});
  // The no-levy list is not a club tier, so it stays out of byTier and out of the completeness count.
  const loadLevy = (): Promise<void> =>
    fetchTier(id, LEVY_TIER, shop)
      .then((r) => {
        noLevy = r;
      })
      .catch(() => {});
  const done = (m: Map<string, TierResult>): BenefitsResult => ({ ...buildBenefits(m, shop, levyOf(noLevy, m)), tiers: new Map(m) });
  // Every tier starts at once. Silver and Bronze used to wait for Gold and Basic, which put a whole round trip in front of
  // the club rows on every product that has them; a hidden Gold makes them hidden too, so the two requests are the price of
  // a card that arrives complete.
  const core = Promise.all(tiersFor(shop).map(load));
  let levyDone = false;
  const levy = loadLevy().then(() => {
    levyDone = true;
  });
  const all = Promise.all([core, levy]);
  const left = (): number => Math.max(0, deadline - Date.now());
  const timeout = (ms: number): Promise<boolean> => new Promise((resolve) => setTimeout(() => resolve(false), ms).unref());
  const inTime = await Promise.race([core.then(() => true), timeout(left())]);
  if (inTime) {
    // The no-levy list is a side line that only matters on media, so it gets a short extra wait and is delivered late after that.
    await Promise.race([levy, timeout(Math.min(LEVY_WAIT_MS, left()))]);
    const now = done(byTier);
    return levyDone ? now : { ...now, later: all.then(() => done(byTier)) };
  }
  const early = done(byTier);
  console.log(`[benefits] ${id} ${byTier.size} of ${tiersFor(shop).length} tiers after ${BENEFITS_BUDGET_MS - left()}ms, the rest follows`);
  return { ...early, later: all.then(() => done(byTier)) };
}

function moneyRound(amount: number, shop: Shop): number {
  return shop.currency === "EUR" ? Math.round(amount * 100) / 100 : Math.round(amount);
}

function cheapestPromo(promos: PriceCandidate[], kind: number): PriceCandidate | undefined {
  let best: PriceCandidate | undefined;
  for (const promo of promos) {
    if (promo.coupon || promo.priceType !== kind) continue;
    if (!best || promo.amount < best.amount) best = promo;
  }
  return best;
}

// Coupons on ISIC are kept like on every other tier (same as Alza-Benefit-Prices). Cashback and a trade-in
// still need a special case: Alza often sends Basic's promo price for ISIC too, so the ISIC discount is lost.
// The amount Basic gets off is then taken off ISIC's own list price. A promo price that differs from Basic's
// is ISIC's own and is kept. Only an estimate cheaper than Alza's selected price (coupon included) wins.
function isicPrice(isic: TierResult, basic: TierResult | undefined, shop: Shop): PriceCandidate | null {
  const list = isic.main;
  const basicList = basic?.main;
  if (!list || !basicList || !(list.amount > 0 && basicList.amount > 0 && list.amount < basicList.amount)) return null;

  const bonus = (kind: number): PriceCandidate | null => {
    const theirs = basic ? cheapestPromo(basic.promos, kind) : undefined;
    const mine = cheapestPromo(isic.promos, kind);
    if (mine && (!theirs || Math.abs(mine.amount - theirs.amount) >= 0.005)) {
      return mine.amount < list.amount - 0.004 ? mine : null;
    }
    if (!theirs) return null;
    const saved = basicList.amount - theirs.amount;
    const raw = list.amount - saved;
    if (!(saved > 0 && raw > 0 && raw < list.amount - 0.004)) return null;
    return { amount: moneyRound(raw, shop), promo: true, priceType: kind, name: (mine ?? theirs).name, coupon: "" };
  };

  let best: PriceCandidate | null = null;
  for (const kind of [1, 2]) {
    const next = bonus(kind);
    if (next && (!best || next.amount < best.amount)) best = next;
  }
  if (best && (!isic.selected || best.amount < isic.selected.amount - 0.004)) return best;
  return null;
}

// Every other price is measured against the basic list. While that one has not answered, the price of the page stands in for
// it, rounded as a price list prints it, so the tiers that are in still make it onto the card. The result stays incomplete.
export function buildBenefits(byTier: Map<string, TierResult>, shop: Shop = CZ, levy: TierResult | null = null, pagePrice: number | null = null): BenefitsResult {
  const t = texts(shop.lang);
  const money = (n: number): string => formatMoney(shop, n, true);
  const basic = byTier.get("Basic");
  const base = basic ? (basic.main?.amount ?? null) : pagePrice === null ? null : moneyRound(pagePrice, shop);
  const entries: BenefitEntry[] = [];
  const percent = (amount: number): number | null =>
    base && base > amount ? ((base - amount) / base) * 100 : null;
  const shown = (amount: number, denominator: number | null = base): number | null => {
    const exact = denominator && denominator > amount ? ((denominator - amount) / denominator) * 100 : null;
    // the printed prices are rounded to whole crowns or forints, euros to the cent, and the exact discount can be half a unit off
    const half = shop.currency === "EUR" ? 0.005 : 0.5;
    return exact === null ? null : Math.floor(exact + (half * 100) / denominator! + 1e-9);
  };
  // The Alza price list prints the club discount with one decimal ("Gold -27,5 %"), measured from the crossed out price when the product is on sale.
  const clubBase = basic?.compare && base && basic.compare > base + 0.004 ? basic.compare : base;
  const clubShown = (amount: number): number | null =>
    clubBase && clubBase > amount ? Math.round(((clubBase - amount) / clubBase) * 1000 + 1e-7) / 10 : null;

  if (basic?.compare && base && basic.compare > base + 0.004) {
    entries.push({
      kind: "sale",
      label: t.sale,
      price: base,
      priceText: money(base),
      percent: ((basic.compare - base) / basic.compare) * 100,
      percentShown: shown(base, basic.compare),
      wasPriceText: money(basic.compare),
    });
  }

  // Alza names its promotions in Czech in every shop. Czech keeps the name as it comes, the others say the standard ones in their own language.
  const own = (name: string, local: string, keep = false): string => (shop.code === "cz" || keep ? name || local : local);
  for (const pr of basic?.promos ?? []) {
    if (!(base && pr.amount < base - 0.004)) continue;
    let kind: BenefitEntry["kind"];
    let label: string;
    if (pr.priceType === 4) {
      kind = "alzaplus";
      label = t.alzaplus;
    } else if (pr.coupon) {
      kind = "coupon";
      label = t.couponLabel(pr.coupon);
    } else if (pr.priceType === 2) {
      kind = "tradein";
      label = own(pr.name, t.tradein);
    } else if (pr.priceType === 1) {
      kind = "cashback";
      label = own(pr.name, t.cashback);
    } else {
      kind = "promo";
      // a promotion with a name of its own keeps it, the standard Czech one is said in the language of the shop
      label = pr.name && pr.name !== texts("cs").promo ? own(pr.name, t.promo, true) : t.promo;
    }
    const fromCode = kind === "coupon" ? Number(/(\d{1,2})$/.exec(pr.coupon ?? "")?.[1]) : NaN;
    const calculated = shown(pr.amount);
    const percentShown = Number.isFinite(fromCode) && calculated !== null && Math.abs(fromCode - calculated) <= 1 ? fromCode : calculated;
    entries.push({ kind, label, price: pr.amount, priceText: money(pr.amount), percent: percent(pr.amount), percentShown, ...(kind === "coupon" ? { coupon: pr.coupon } : {}) });
  }

  interface ClubRow {
    names: string[];
    listPrice: number;
    best: number;
    bestExact: number;
    promo: PriceCandidate | null;
  }
  const rows: ClubRow[] = [];
  for (const name of ["Gold", "Silver", "ISIC", "Bronze", "B2B"]) {
    const t = byTier.get(name);
    if (!t || t.hidden || !t.main || !t.selected) continue;
    if (!(base && t.main.amount < base - 0.004)) continue;
    const selected = (name === "ISIC" ? isicPrice(t, basic, shop) : null) ?? t.selected;
    const lowered = selected.amount < t.main.amount - 0.004;
    rows.push({
      names: [name],
      listPrice: t.main.amount,
      best: selected.amount,
      bestExact: selected.exact ?? selected.amount,
      promo: lowered ? selected : null,
    });
  }

  // The B2B price group is Bronze plus B2B, so a B2B price equal to Bronze's carries no information of its own.
  const bronze = rows.find((r) => r.names[0] === "Bronze");
  const b2b = rows.findIndex((r) => r.names[0] === "B2B");
  if (bronze && b2b >= 0 && Math.abs(bronze.listPrice - rows[b2b]!.listPrice) < 0.005 && Math.abs(bronze.best - rows[b2b]!.best) < 0.005) {
    rows.splice(b2b, 1);
  }

  // tiers that end up with the very same price share one line, in the order Gold, Silver, ISIC, Bronze, B2B
  for (let i = 0; i < rows.length; i++) {
    for (let j = rows.length - 1; j > i; j--) {
      const x = rows[i]!, y = rows[j]!;
      if (Math.abs(x.listPrice - y.listPrice) < 0.005 && Math.abs(x.best - y.best) < 0.005 && Math.abs(x.bestExact - y.bestExact) < 0.005) {
        x.names = x.names.concat(y.names);
        rows.splice(j, 1);
      }
    }
  }
  const CLUB_ORDER = ["Gold", "Silver", "ISIC", "Bronze", "B2B"];
  for (const r of rows) r.names.sort((p, q) => CLUB_ORDER.indexOf(p) - CLUB_ORDER.indexOf(q));

  for (const r of rows) {
    entries.push({
      kind: "tier",
      label: r.names.join("/"),
      price: r.best,
      priceText: money(r.best),
      percent: percent(r.best),
      percentShown: clubShown(r.best),
      ...(r.promo ? { wasPriceText: money(r.listPrice), note: promoTag(r.promo, shop) } : {}),
    });
  }

  // The no-levy price only matters on media the copyright levy actually loads; everywhere else it equals the basic price.
  const levyPrice = levy?.main;
  if (levyPrice && base && levyPrice.amount < base - 0.004) {
    // a code takes off the price without the levy as well, so the line goes on to what is paid with both
    let code: PriceCandidate | undefined;
    for (const p of levy!.promos) {
      if (p.coupon && p.priceType !== 4 && p.amount < (code ?? levyPrice).amount - 0.004) code = p;
    }
    const best = (code ?? levyPrice).amount;
    entries.push({
      kind: "levy",
      label: t.levy,
      price: best,
      priceText: money(best),
      percent: percent(best),
      percentShown: shown(best),
      ...(code ? { wasPriceText: money(levyPrice.amount), note: promoTag(code, shop) } : {}),
    });
  }

  entries.sort((a, b) => BENEFIT_KIND_ORDER[a.kind] - BENEFIT_KIND_ORDER[b.kind] || a.price - b.price);
  return { entries: entries.slice(0, 8), complete: benefitsComplete(byTier, shop) };
}

// The order of the benefit lines on the card: the direct price cuts first, then the programs, the club, the levy.
const BENEFIT_KIND_ORDER: Record<BenefitEntry["kind"], number> = {
  sale: -1,
  blackfriday: -1,
  coupon: 0,
  alzaplus: 1,
  cashback: 2,
  tradein: 3,
  promo: 4,
  quantity: 5,
  tier: 6,
  levy: 7,
};

export function sortBenefits(entries: BenefitEntry[]): BenefitEntry[] {
  return entries.sort((a, b) => BENEFIT_KIND_ORDER[a.kind] - BENEFIT_KIND_ORDER[b.kind] || a.price - b.price);
}

// The quantity discount of the page becomes one benefit line: the cheapest per-piece price as the price,
// the whole ladder (without the base row) in tiers, so the line can show every step.
export function withQuantity(benefits: BenefitEntry[], q: QuantityDiscount | null, shop: Shop): BenefitEntry[] {
  if (!q) return benefits;
  const t = texts(shop.lang);
  const ladder = q.tiers.filter((x) => x.from > 1);
  if (ladder.length === 0) return benefits;
  const base = q.tiers.find((x) => x.from === 1)?.price ?? null;
  const best = ladder.reduce((a, b) => (b.price < a.price ? b : a));
  const percent = base && base > best.price ? ((base - best.price) / base) * 100 : null;
  const half = shop.currency === "EUR" ? 0.005 : 0.5;
  const percentShown = percent === null || !base ? null : Math.floor(percent + (half * 100) / base + 1e-9);
  return sortBenefits([
    ...benefits,
    {
      kind: "quantity",
      label: t.quantity,
      price: best.price,
      priceText: best.priceText,
      percent,
      percentShown,
      // a long ladder keeps its last step, which is the cheapest one
      tiers: ladder.length > 3 ? [...ladder.slice(0, 2), ladder.at(-1)!] : ladder,
    },
  ]);
}

// The page prints whole prices, so a percent worked out from them is off on cheap goods. The product JSON has the real one.
export function withExactPercents(q: QuantityDiscount | null, steps: QuantityStep[]): QuantityDiscount | null {
  if (!q) return q;
  const tiers = q.tiers.map((t) => {
    const step = steps.find((s) => s.from === t.from);
    // a step that is far from what the page shows belongs to something else
    return step && t.percent !== null && Math.abs(step.percent - t.percent) <= 3 ? { ...t, percent: step.percent } : t;
  });
  return { ...q, tiers };
}

// Schema.org reports an incoming shipment as InStock, because it can already be ordered. The stock label is what the page shows.
// A quantity ("Na cestě > 5 ks") or a date ("Očekáváme 29. října 2026", "Erwartet: 29. Oktober 2026") rides on that label. Neither is part of the status.
// Order matters: "není skladem" before "skladem", "prodej skončil" before a generic unavailable phrase.
const STOCK_STATUS: Record<Shop["lang"], [RegExp, string][]> = {
  cs: [
    // a thing that only comes with another one, as a gift mostly
    [/nelze\s+koupit\s+samostatně/i, "NotSoldSeparately"],
    [/prodej\s+skončil/i, "Discontinued"],
    [/momentálně\s+nedostupné/i, "TemporarilyUnavailable"],
    [/vyprodáno/i, "SoldOut"],
    [/není\s+skladem/i, "OutOfStock"],
    [/očekáváme/i, "Expected"],
    [/na cestě/i, "OnTheWay"],
    // the supplier has it, not Alza: schema.org and the plain "Skladem" both call that in stock
    [/u\s+dodavatele/i, "SupplierStock"],
    [/skladem/i, "InStock"],
  ],
  sk: [
    [/nie\s+je\s+možné\s+kúpiť\s+samostatne/i, "NotSoldSeparately"],
    [/predaj\s+skončil/i, "Discontinued"],
    [/momentálne\s+nedostupné/i, "TemporarilyUnavailable"],
    [/vypredané/i, "SoldOut"],
    [/nie\s+je\s+skladom/i, "OutOfStock"],
    [/očakávame/i, "Expected"],
    [/na ceste/i, "OnTheWay"],
    [/u\s+dodávateľa/i, "SupplierStock"],
    [/skladom/i, "InStock"],
  ],
  hu: [
    [/megszűnt|eladás\s+véget\s+ért/i, "Discontinued"],
    [/jelenleg\s+nem\s+elérhető|átmenetileg\s+nem\s+elérhető/i, "TemporarilyUnavailable"],
    [/elfogyott/i, "SoldOut"],
    [/nincs\s+raktáron/i, "OutOfStock"],
    [/várható/i, "Expected"],
    [/úton/i, "OnTheWay"],
    [/raktáron/i, "InStock"],
  ],
  de: [
    [/verkauf\s+beendet/i, "Discontinued"],
    [/momentan\s+nicht\s+verfügbar/i, "TemporarilyUnavailable"],
    [/ausverkauft/i, "SoldOut"],
    [/nicht\s+auf\s+lager/i, "OutOfStock"],
    [/erwartet/i, "Expected"],
    [/unterwegs/i, "OnTheWay"],
    [/auf\s+lager/i, "InStock"],
  ],
};

export function availabilityKey(schemaAvailability: unknown, html: string, shop: Shop = CZ): string {
  const schema = schemaAvailability ? String(schemaAvailability).split("/").pop()! : "unknown";
  for (const m of html.matchAll(/class="stcStock[^"]*"[^>]*title="([^"]*)"/gi)) {
    const title = decodeEntities(m[1]!);
    for (const [re, key] of STOCK_STATUS[shop.lang]) if (re.test(title)) return key;
  }
  // Alza's JSON-LD marks "Momentálně nedostupné" as Discontinued; only the page label means a true end of sale.
  if (schema === "Discontinued") return "TemporarilyUnavailable";
  return schema;
}

// JSON-LD itemCondition says whether it is second hand, the grade is only in the stock label.
// The Czech page names the grade in Czech; the other shops are only told apart as used.
export function conditionText(itemCondition: unknown, html: string, shop: Shop = CZ): string | null {
  const t = texts(shop.lang);
  const kind = String(itemCondition ?? "").split("/").pop();
  if (kind === "RefurbishedCondition") return t.refurbished;
  if (kind === "DamagedCondition") return t.damaged;
  if (kind !== "UsedCondition") return null;
  const grade = shop.code === "cz" ? /class="stcStock[^"]*"[^>]*title="\s*(Rozbaleno|Zánovní|Použité)/.exec(html)?.[1] : undefined;
  return grade ?? t.used;
}

// The unrounded percents of the quantity steps are only in the product JSON, not on the page. They are a detail of one line of the
// card, so they are asked for only when the page has a quantity discount, only from providers that cost nothing, and not for long.
const STEPS_BUDGET_MS = 1500;

function quantitySteps(raw: unknown): QuantityStep[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((x) => ({ from: Number(x?.quantityFrom), percent: Number(x?.percentDiscount) })).filter((s) => Number.isInteger(s.from) && Number.isFinite(s.percent));
}

// Alza's names of gifts carry what only takes up room on the card: the word for a gift or a promotion at the start, the kind of
// licence, a note on registering or redeeming, and what the thing is worth, which the card says itself.
const GIFT_PREFIX = /^(?:(?:dárek|darček|ajándék|geschenk|promo)(?:\s*:\s*|\s+)|elektronick\S+\s+(?:klíč|kľúč|licence|licencia)\s+)+/i;
const GIFT_NOISE = "regist|regisztr|nutn|uplatn|hodnot|érték|wert";
const GIFT_NOTE = new RegExp(`\\s+[-–]\\s+(?:(?!\\s[-–]\\s).)*(?:${GIFT_NOISE})(?:(?!\\s[-–]\\s).)*`, "gi");
const GIFT_ASIDE = new RegExp(`\\s*\\([^()]*(?:${GIFT_NOISE})[^()]*\\)`, "gi");

export function parseGifts(raw: unknown): Gift[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((x) => {
    if (!x || x.is_enabled === false || typeof x.name !== "string") return [];
    const name = decodeEntities(x.name).replace(GIFT_PREFIX, "").replace(GIFT_ASIDE, "").replace(GIFT_NOTE, "").replace(/\s+/g, " ").trim();
    if (!name) return [];
    const count = Number.isInteger(x.count) && x.count > 1 ? x.count : 1;
    return [{ name, count, price: typeof x.price === "string" ? parsePriceText(x.price) : null, ...(Number.isSafeInteger(x.id) && x.id > 0 ? { id: x.id as number } : {}) }];
  });
}

// What only the product JSON has: the quantity steps with their exact percents and the gifts.
interface Extras {
  steps: QuantityStep[];
  gifts: Gift[];
}

const NO_EXTRAS: Extras = { steps: [], gifts: [] };

// the answer if it is here within ms, the fallback when it is not
async function within<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((resolve) => (timer = setTimeout(() => resolve(fallback), Math.max(0, ms))));
  const value = await Promise.race([promise, late]);
  clearTimeout(timer);
  return value;
}

// never rejects
async function fetchExtras(shop: Shop, id: string, budgetMs: number): Promise<Extras> {
  if (budgetMs <= 0) return NO_EXTRAS;
  try {
    const res = await fetchUrl(productJsonUrl(shop, id), {
      headers: { Accept: "application/json" },
      timeoutMs: budgetMs,
      workerStaggerMs: 400,
      optional: true,
      country: shop.country,
      valid: (body) => !!JSON.parse(body)?.data?.name,
    });
    if (res.status !== 200) return NO_EXTRAS;
    const d = JSON.parse(res.body)?.data;
    return { steps: quantitySteps(d?.quantityDiscounts), gifts: parseGifts(d?.promos) };
  } catch {
    return NO_EXTRAS;
  }
}

// The "Množstevní slevy" block of the page: a promo line and a hidden repeater with one row per count
// (data-cntfrom/data-cntto, the label and the per-piece price in colValue, e.g. "139,-/balení").

// "139,-", "1 299,-", "1.299,00 €", "5,29 €", "2 090 Ft": a separator followed by one or two digits at the end is the decimal one,
// every other one only groups the thousands.
function parsePriceText(raw: string): number | null {
  const run = /\d(?:[\d\s.,]*\d)?/.exec(decodeEntities(raw))?.[0];
  if (!run) return null;
  const decimals = /[.,](\d{1,2})$/.exec(run);
  const whole = (decimals ? run.slice(0, decimals.index) : run).replace(/\D/g, "");
  const v = Number(decimals ? `${whole}.${decimals[1]}` : whole);
  return Number.isFinite(v) && v > 0 ? v : null;
}

export function parseQuantityDiscount(html: string, shop: Shop): QuantityDiscount | null {
  const text = /class="[^"]*\bquantityDiscountText\b[^"]*"[^>]*>([^<]+)</i.exec(html)?.[1];
  const start = html.indexOf("quantityRepeater");
  if (start < 0 && !text) return null;
  const seg = start >= 0 ? html.slice(start, start + 8000) : "";
  const rows = [...seg.matchAll(/data-cntfrom=["'](\d+)["']\s+data-cntto=["'](\d+)["'][\s\S]*?colLabel[^>]*>\s*([^<]+?)\s*<[\s\S]*?colValue[^>]*>\s*([^<]+?)\s*</gi)];
  const tiers: QuantityTier[] = [];
  for (const m of rows) {
    const price = parsePriceText(m[4]!);
    if (price === null) continue;
    tiers.push({ from: Number(m[1]), label: decodeEntities(m[3]!).trim(), price, priceText: formatMoney(shop, price, true), percent: null });
  }
  if (tiers.length === 0) return text ? { text: decodeEntities(text).trim(), tiers: [] } : null;
  const base = tiers.find((t) => t.from === 1)?.price ?? tiers[0]!.price;
  for (const t of tiers) t.percent = base > t.price ? ((base - t.price) / base) * 100 : null;
  return { text: text ? decodeEntities(text).trim() : "", tiers };
}

export class UpstreamError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// The key comes from the page, so only the shop's own labels are looked up, never what every object has by birth ("constructor").
function availabilityLabel(t: ReturnType<typeof texts>, key: string): string | null {
  return Object.hasOwn(t.availability, key) ? t.availability[key]! : null;
}

async function getHtml(shop: Shop, path: string, valid?: (html: string) => boolean): Promise<string> {
  const res = await fetchUrl(`https://${shop.host}${path}`, {
    headers: {
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": `${shop.locale},${shop.lang};q=0.9,en;q=0.8`,
    },
    timeoutMs: 25000,
    country: shop.country,
    ...(valid ? { valid } : {}),
  });
  if (res.status !== 200) throw new UpstreamError(res.status, `alza responded HTTP ${res.status} (via ${res.via})`);
  return res.body;
}

function findProductNode(node: any): any | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const n of node) {
      const r = findProductNode(n);
      if (r) return r;
    }
    return null;
  }
  const t = node["@type"];
  if (t === "Product" || (Array.isArray(t) && t.includes("Product"))) return node;
  if (node["@graph"]) {
    const r = findProductNode(node["@graph"]);
    if (r) return r;
  }
  if (node.mainEntity) {
    const r = findProductNode(node.mainEntity);
    if (r) return r;
  }
  return null;
}

function extractProductJsonLd(html: string): any | null {
  const re = /<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi;
  for (const m of html.matchAll(re)) {
    try {
      const node = findProductNode(JSON.parse(m[1]!));
      if (node) return node;
    } catch {
    }
  }
  return null;
}

const hasProductData = (html: string): boolean => extractProductJsonLd(html) !== null;

// A page that parses to nothing is kept (the newest few) under data/debug, so its real markup can be looked at.
function dumpUnparsed(kind: string, pathname: string, html: string): void {
  const count = (needle: string): number => html.split(needle).length - 1;
  console.warn(
    `[${kind}] nothing parsed from ${pathname}: ${html.length} bytes, box-row=${count('class="box-row"')}, js-box-link=${count("js-box-link")}, ` +
      `"Objednací kód"=${count("Objednací kód")}, "-d"=${count(".htm")}, title=${JSON.stringify(/<title>([^<]{0,80})/i.exec(html)?.[1]?.trim() ?? "")}`,
  );
  try {
    const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../data/debug");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${kind}-${Date.now()}.html`), html.slice(0, 600_000));
    const old = fs.readdirSync(dir).filter((f) => f.startsWith(`${kind}-`)).sort().slice(0, -5);
    for (const f of old) fs.rmSync(path.join(dir, f), { force: true });
  } catch {
  }
}

const KOD_ITEMS_MAX = 12;
const KOD_PARALLEL = 4;

// /kod/<one code> redirects to that product's page, so a listing can also be put together from one request per code.
async function fetchKodItem(code: string): Promise<KodItem | null> {
  const html = await getHtml(CZ, `/kod/${code}`, hasProductData);
  const p = extractProductJsonLd(html);
  if (!p) return null;
  const offers = Array.isArray(p.offers) ? p.offers[0] : p.offers;
  const claimed = offers?.url ? String(offers.url) : typeof p["@id"] === "string" ? String(p["@id"]).replace(/#.*$/, "") : null;
  const url = claimed && httpsUrlOn(claimed, "alza.cz");
  const id = url ? parseProductPath(new URL(url).pathname)?.id : undefined;
  const name = p.name ? decodeEntities(String(p.name)) : "";
  if (!url || !id || !name) return null;
  const raw = offers?.price === undefined || offers?.price === null ? NaN : typeof offers.price === "number" ? offers.price : Number(String(offers.price).replace(",", "."));
  const price = Number.isFinite(raw) && raw > 0 ? raw : null;
  const im = Array.isArray(p.image) ? (typeof p.image[0] === "string" ? p.image[0] : p.image[0]?.url) : typeof p.image === "string" ? p.image : p.image?.url;
  const image = typeof im === "string" ? httpsUrlOn(im, "alza.cz") : null;
  return {
    id,
    name,
    url: url.split("?")[0]!,
    price,
    priceText: price === null ? null : formatMoney(CZ, price),
    wasText: null,
    availability: availabilityLabel(texts(CZ.lang), availabilityKey(offers?.availability, html, CZ)),
    image: image ? image.split("?")[0]! : null,
  };
}

async function fetchKodByCodes(codes: string[]): Promise<KodList | null> {
  const wanted = codes.slice(0, KOD_ITEMS_MAX);
  const items: (KodItem | null)[] = new Array(wanted.length).fill(null);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(KOD_PARALLEL, wanted.length) }, async () => {
      while (next < wanted.length) {
        const i = next++;
        items[i] = await fetchKodItem(wanted[i]!).catch((e) => {
          console.warn(`[kod] code ${wanted[i]} not read: ${e instanceof Error ? e.message : e}`);
          return null;
        });
      }
    }),
  );
  const found = items.filter((i): i is KodItem => i !== null);
  if (found.length === 0) return null;
  return { items: found, requested: codes.length, total: found.reduce((sum, i) => sum + (i.price ?? 0), 0) };
}

export async function fetchKodList(pathname: string, requested: number): Promise<KodList | null> {
  const html = await getHtml(CZ, pathname, (page) => parseKodList(page, requested) !== null);
  const list = parseKodList(html, requested);
  if (list) return list;
  dumpUnparsed("kod", pathname, html);
  console.log(`[kod] falling back to one request per code for ${pathname}`);
  return fetchKodByCodes(kodCodes(pathname));
}

// Alza redirects a bare slug such as /gaming/hogwarts-legacy to one concrete product page; its JSON-LD names the canonical -d<id> link.
export async function resolveProductPath(path: string, shop: Shop = CZ): Promise<Parsed | null> {
  const p = extractProductJsonLd(await getHtml(shop, path));
  if (!p) return null;
  const offers = Array.isArray(p.offers) ? p.offers[0] : p.offers;
  const claimed = offers?.url ? String(offers.url) : typeof p["@id"] === "string" ? String(p["@id"]).replace(/#.*$/, "") : null;
  const url = claimed && httpsUrlOn(claimed, `alza.${shop.tld}`);
  return url ? parseProductPath(new URL(url).pathname) : null;
}

export function slugTitle(path: string): string {
  const seg = path.split("?")[0]!.split("/").filter(Boolean).pop() ?? path;
  let s = seg.replace(/\.htm$/i, "").replace(/-d\d+$/i, "");
  s = s.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  if (!s) return "Produkt";
  s = s
    .split(" ")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
  s = s.replace(/\b(\d+)\s*(gb|tb|mb|kb|kg|mm|cm|hz|w)\b/gi, (_all, n: string, u: string) => `${n} ${u.toUpperCase()}`);
  return s;
}

function cleanDescription(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  // Keep <strong>/<em> as Discord markdown; other tags are dropped. The Open Graph path strips the markers.
  const t = emphasisMd(raw);
  if (t.replace(/\*+/g, "").length < 8) return undefined;
  if (t.length <= 160) return t;
  const cut = t.slice(0, 160);
  const comma = cut.lastIndexOf(",");
  const at = comma > 60 ? comma : cut.lastIndexOf(" ");
  return cut.slice(0, at > 60 ? at : 160).replace(/[\s,;:–*-]+$/, "") + "…";
}

// Alza prints a Black Friday price in a box of its own ("BLACK FRIDAY -22 %", the crossed out price underneath), and the price API
// does not always carry the crossed out price for it, so the box on the page is the source.
export function blackFridayEntry(html: string, shop: Shop): (BenefitEntry & { was?: number }) | null {
  const box = /<span[^>]*class="[^"]*\bads-pb--black-friday\b[^"]*"[\s\S]*?<\/div>/i.exec(html)?.[0];
  if (!box) return null;
  // the other shops print the currency behind the number
  const amount = (re: RegExp): number | null => parsePriceText(re.exec(box)?.[1] ?? "");
  const price = amount(/js-price-box__primary-price__value[^>]*>([^<]+)</i);
  if (price === null) return null;
  const was = amount(/js-compare-price[^>]*>([^<]+)</i);
  const shown = Number(/-\s*(\d{1,2})(?:&nbsp;|\s| )*%/.exec(box)?.[1]);
  return blackFridayLine(price, was, shown, shop);
}

function blackFridayLine(price: number, was: number | null, shown: number, shop: Shop): BenefitEntry & { was?: number } {
  return {
    kind: "blackfriday",
    label: "Black Friday",
    price,
    priceText: formatMoney(shop, price, true),
    percent: was && was > price ? ((was - price) / was) * 100 : Number.isFinite(shown) ? shown : null,
    percentShown: Number.isFinite(shown) ? shown : null,
    ...(was && was > price ? { wasPriceText: formatMoney(shop, was, true), was } : {}),
  };
}

// The Black Friday price is the sale of this product, so it takes the place of an ordinary sale line. Alza measures every other
// price on the page from the crossed out one, so their percent is worked out from it too (the club rows go to a tenth of a percent).
export function withBlackFriday(benefits: BenefitEntry[], bf: (BenefitEntry & { was?: number }) | null, shop: Shop): BenefitEntry[] {
  if (!bf) return benefits;
  const { was, ...entry } = bf;
  const rest = benefits
    .filter((b) => b.kind !== "sale" && b.kind !== "blackfriday")
    .map((b) => {
      if (!was || b.kind === "coupon" || !(was > b.price)) return b;
      const exact = ((was - b.price) / was) * 100;
      const half = shop.currency === "EUR" ? 0.005 : 0.5;
      const percentShown = b.kind === "tier" ? Math.round(exact * 10 + 1e-7) / 10 : Math.floor(exact + (half * 100) / was + 1e-9);
      return { ...b, percent: exact, percentShown };
    });
  return [entry, ...rest];
}

// What the card takes from the product itself, read from its page or, in place of that, from the product JSON.
export interface PageData {
  name: string | null;
  price: number | null;
  rating: number | null;
  ratingCount: number | null;
  brand: string | null;
  description: unknown;
  image: string | null;
  url: string | null;
  availability: string;
  condition: string | null;
  blackFriday: ReturnType<typeof blackFridayEntry>;
  quantity: QuantityDiscount | null;
}

export function readPage(html: string, shop: Shop): PageData {
  const p = extractProductJsonLd(html);
  if (!p) throw new Error("no Product JSON-LD found on the page");

  const offers = Array.isArray(p.offers) ? p.offers[0] : p.offers;

  let price: number | null = null;
  if (offers && offers.price !== undefined && offers.price !== null) {
    const v = typeof offers.price === "number" ? offers.price : Number(String(offers.price).replace(",", "."));
    if (Number.isFinite(v) && v > 0) price = v;
  }

  let rating: number | null = null;
  let ratingCount: number | null = null;
  if (p.aggregateRating) {
    const rv = Number(p.aggregateRating.ratingValue);
    if (Number.isFinite(rv)) rating = rv;
    const rc = Number(p.aggregateRating.ratingCount ?? p.aggregateRating.reviewCount);
    if (Number.isFinite(rc)) ratingCount = rc;
  }

  let image: string | null = null;
  const im = p.image;
  if (Array.isArray(im) && im.length > 0) {
    const first = im[0];
    image = typeof first === "string" ? first : (first?.url ?? null);
  } else if (typeof im === "string") {
    image = im;
  } else if (im?.url) {
    image = String(im.url);
  }

  return {
    name: p.name === undefined || p.name === null ? null : String(p.name),
    price,
    rating,
    ratingCount,
    brand: p.brand?.name ? String(p.brand.name) : null,
    description: p.description,
    image,
    url: offers?.url ? String(offers.url) : typeof p["@id"] === "string" ? String(p["@id"]).replace(/#.*$/, "") : null,
    availability: availabilityKey(offers?.availability, html, shop),
    condition: conditionText(offers?.itemCondition, html, shop),
    blackFriday: blackFridayEntry(html, shop),
    quantity: parseQuantityDiscount(html, shop),
  };
}

// Second hand goods are products of their own. Every shop ends their address the same way (opened, as new, used) and names the
// grade in the stock label, which is gone once the thing is sold, so either of the two is enough.
const SECOND_HAND_URL = /-(?:levne|sleva|bazar)-d\d+\.htm/i;
const SECOND_HAND_LABEL = /rozbalen|zánovn|použit|repasovan|poškozen|felbontott|újszerű|használt|geöffnet|neuwertig|gebraucht/i;

// The product JSON says what the page says, except for the maker, the quantity discount and whether a thing is second hand. Second
// hand goods are therefore not read at all: no card is better than one that offers a used thing as a new one.
export function readProductJson(body: string, shop: Shop, id: string): PageData | null {
  let d: any;
  try {
    d = JSON.parse(body)?.data;
  } catch {
    return null;
  }
  // without an address there is no telling whether it is second hand
  if (!d || typeof d.name !== "string" || !d.name || String(d.id) !== id || typeof d.url !== "string") return null;
  const label = String(d.avail ?? "").replace(/"/g, "");
  if (SECOND_HAND_URL.test(d.url) || SECOND_HAND_LABEL.test(label)) return null;
  const positive = (v: unknown): number | null => (typeof v === "number" && v > 0 ? v : null);
  const schema = d.can_buy === false ? "OutOfStock" : d.is_in_stock === false ? "PreOrder" : "InStock";
  const tag = d.priceInfoV3?.mainPriceTag;
  const header = String(tag?.headerText ?? "");
  const now = tag?.priceType === 12 && /black friday/i.test(header) ? priceCandidate(tag)?.amount : undefined;
  return {
    name: d.name,
    price: positive(d.priceNoCurrency),
    rating: positive(d.rating),
    ratingCount: positive(d.ratingCount),
    brand: null,
    description: d.spec,
    image: typeof d.img === "string" && d.img ? d.img.split("?")[0]! : null,
    url: d.url,
    availability: availabilityKey(schema, `<span class="stcStock" title="${label}">`, shop),
    condition: null,
    blackFriday: now === undefined ? null : blackFridayLine(now, priceCandidate({ primaryPrice: tag.comparePrice })?.amount ?? null, Number(/-\s*(\d{1,2})\s*%/.exec(header)?.[1]), shop),
    quantity: null,
  };
}

const productJsonUrl = (shop: Shop, id: string): string =>
  // without culture Alza answers a visitor from abroad in English
  `https://${shop.host}/api/router/legacy/catalog/product/${id}?country=${shop.country}&pgrik=p__26752&ucik=u__401f1&culture=${shop.locale}`;

// never rejects
async function fetchProductJson(shop: Shop, id: string): Promise<PageData | null> {
  try {
    const res = await fetchUrl(productJsonUrl(shop, id), {
      headers: { Accept: "application/json", "Accept-Language": `${shop.locale},${shop.lang};q=0.9,en;q=0.8` },
      timeoutMs: 8000,
      workerStaggerMs: 400,
      country: shop.country,
      valid: (body) => !!JSON.parse(body)?.data?.name,
    });
    return res.status === 200 ? readProductJson(res.body, shop, id) : null;
  } catch {
    return null;
  }
}

// How long the page has before the product JSON is asked for beside it.
const PAGE_FALLBACK_AFTER_MS = Number(process.env.PAGE_FALLBACK_AFTER_MS || 3000);

// The product page, with the product JSON standing in when it does not come. That is asked for as soon as the page fails, or
// beside a page that is still on its way, which is then waited for until the deadline of the price tiers. When both fail, the
// error is the one of the page.
async function fetchPage(shop: Shop, id: string, path: string, deadline: number): Promise<PageData> {
  const page = getHtml(shop, path, hasProductData).then((html) => readPage(html, shop));
  let failure: unknown;
  page.catch((e) => {
    failure = e;
  });
  // the page if it is here within ms, null when it is not or has failed
  const pageWithin = (ms: number): Promise<PageData | null> =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), Math.max(0, ms));
      page.then(resolve, () => resolve(null)).finally(() => clearTimeout(timer));
    });
  const early = await pageWithin(PAGE_FALLBACK_AFTER_MS);
  if (early) return early;
  // a product that is not there has no JSON either
  if (failure instanceof UpstreamError && (failure.status === 404 || failure.status === 410)) throw failure;
  const json = fetchProductJson(shop, id);
  const first = await Promise.any([
    page.then((data) => ({ data, standIn: false })),
    json.then((data) => (data ? { data, standIn: true } : Promise.reject(new Error("no product JSON")))),
  ]).catch(() => null);
  if (!first) return page;
  if (!first.standIn) return first.data;
  const late = await pageWithin(deadline - Date.now());
  if (late) return late;
  console.warn(`[page] ${id} built from the product JSON, the page ${failure ? `failed (${failure instanceof Error ? failure.message : failure})` : "has not come"}`);
  return first.data;
}

export async function fetchProduct(
  id: string,
  path: string,
  onLateBenefits?: (benefits: BenefitEntry[], complete: boolean) => void,
  shop: Shop = CZ,
): Promise<ProductData> {
  const t = texts(shop.lang);
  const benefitsStarted = Date.now();
  const benefitsDeadline = benefitsStarted + BENEFITS_BUDGET_MS;
  let blackFriday: ReturnType<typeof blackFridayEntry> = null;
  let quantity: QuantityDiscount | null = null;
  let steps: QuantityStep[] = [];
  // the page decorations (Black Friday box, quantity discount) are added to the tiers on the way out, also on the late update
  const decorate = (b: BenefitEntry[]): BenefitEntry[] => withQuantity(withBlackFriday(b, blackFriday, shop), withExactPercents(quantity, steps), shop);
  const lateWithBf = onLateBenefits && ((b: BenefitEntry[], complete: boolean) => onLateBenefits(decorate(b), complete));
  // The id is already known from the link, so the price tiers load while the page itself is still on its way.
  const benefitsPromise: Promise<BenefitsResult> = BENEFITS_ENABLED
    ? fetchBenefits(shop, id, benefitsDeadline).catch((e) => {
        console.error(`[benefits] ${id}: ${e instanceof Error ? e.message : e}`);
        return { entries: [], complete: false };
      })
    : Promise.resolve({ entries: [], complete: true });
  // neither of these two rejects, so they are safe to leave behind when the page below fails
  const historyPromise = fetchPriceHistory(shop, id);
  // the gifts are only in the product JSON, so it is asked for beside the page
  const extrasPromise = BENEFITS_ENABLED ? fetchExtras(shop, id, BENEFITS_BUDGET_MS) : null;

  const page = await fetchPage(shop, id, path, benefitsDeadline);
  blackFriday = page.blackFriday;
  quantity = page.quantity;
  // does not hold the card past the time the price tiers have
  const needsSteps = !!quantity?.tiers.length;
  const stepsBudget = Math.min(STEPS_BUDGET_MS, benefitsDeadline - Date.now());
  const stepsPromise: Promise<QuantityStep[]> = needsSteps
    ? within(extrasPromise ?? fetchExtras(shop, id, stepsBudget), stepsBudget, NO_EXTRAS).then((x) => x.steps)
    : Promise.resolve([]);
  const { price, rating, ratingCount, condition, availability } = page;
  let image = page.image;

  const claimedUrl = page.url && httpsUrlOn(page.url, `alza.${shop.tld}`);
  // The link to Hlídač shopů is built from this, and it does not know Alza's language prefixes (alza.cz/EN/...).
  const canonicalUrl = claimedUrl ? (() => { const c = new URL(claimedUrl); c.pathname = withoutLanguagePrefix(c.pathname); return c.toString(); })() : `https://${shop.host}${path}`;
  if (image && !httpsUrlOn(image, "alza.cz") && !httpsUrlOn(image, `alza.${shop.tld}`)) image = null;

  // The late deliveries run after this function has returned, so a failure in them has nothing to propagate to and is logged here.
  const deliver = (b: BenefitsResult): void => {
    try {
      lateWithBf?.(b.entries, b.complete);
    } catch (e) {
      console.error(`[benefits] ${id} late update not applied: ${e instanceof Error ? e.message : e}`);
    }
  };
  const lateFailed = (e: unknown): void => console.error(`[benefits] ${id} late tiers failed: ${e instanceof Error ? e.message : e}`);
  // fetchBenefits answers by the deadline whatever the tiers are doing, so this wait is bounded and the card is built from
  // what is in rather than from nothing.
  const b = await benefitsPromise;
  const entriesOf = (r: BenefitsResult): BenefitEntry[] => (r.tiers && !r.tiers.has("Basic") ? buildBenefits(r.tiers, shop, null, price).entries : r.entries);
  const benefits = entriesOf(b);
  const partial = !b.complete;
  track({ url: "/benefits", name: "benefits", data: { outcome: b.complete ? "in_time" : "late", ms: Date.now() - benefitsStarted, entries: benefits.length, complete: b.complete } });
  b.later
    ?.then(async (l) => {
      // a late update replaces the rows, so it needs the exact percents as well
      steps = await stepsPromise;
      const entries = entriesOf(l);
      console.log(`[benefits] ${id} completed late (${entries.length})`);
      deliver({ ...l, entries });
    })
    .catch(lateFailed);

  const history = await historyPromise;
  steps = await stepsPromise;
  // like the price tiers, the gifts are waited for until the deadline and no longer
  const gifts = extrasPromise ? (await within(extrasPromise, benefitsDeadline - Date.now(), NO_EXTRAS)).gifts : [];

  return {
    id,
    name: decodeEntities(page.name ?? slugTitle(path)),
    price,
    priceText: price === null ? null : formatMoney(shop, price),
    availability,
    availabilityText: availabilityLabel(t, availability) ?? t.unknownAvailability,
    ...(condition ? { condition } : {}),
    rating,
    ratingCount,
    ...(quantity ? { quantity } : {}),
    ...(gifts.length ? { gifts } : {}),
    brand: page.brand,
    ...(cleanDescription(page.description) ? { description: cleanDescription(page.description)! } : {}),
    image,
    canonicalUrl,
    benefits: decorate(benefits),
    ...(partial ? { partial: true as const } : {}),
    fetchedAt: new Date().toISOString(),
    ...(shop.code === "cz" ? {} : { shop: shop.code }),
    ...(history ? { history } : {}),
  };
}
