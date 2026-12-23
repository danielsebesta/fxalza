import "./logfile.ts";
import http from "node:http";
import { readFileSync } from "node:fs";
import { fetchKodList, fetchProduct, resolveProductPath, slugTitle, stopSidecar, UpstreamError, type BenefitEntry, type Gift, type ProductData } from "./alza.ts";
import { platformOf, track, type TrackEvent } from "./analytics.ts";
import { isKodPath, kodCodes, type KodList } from "./kodlist.ts";
import { isExtensionHost, isRetryRequest, parseProductPath, withoutLanguagePrefix, type Parsed } from "./parse.ts";
import { OverloadedError } from "./sidecar.ts";
import { sidecarStats, keepWorkersWarm } from "./fetcher.ts";
import { cacheSize, flushCache, getCached, peekCached, putCached } from "./cache.ts";
import { benefitEmoji, emojiMd, emojiRef } from "./emoji.ts";
import { printStartupReport } from "./startup.ts";
import { historyLine } from "./history.ts";
import { texts } from "./i18n.ts";
import { ALL_SHOPS, CZ, SITE_APEX, formatMoney, partnerOfHost, shopByTld, shopOfHost, siteHost, siteUrl, type Partner, type Shop } from "./shops.ts";
import { DEMO_CSP, FAVICON_SVG, LANDING_CSP, LLMS_TXT, PUBLIC_URL, demoHtml, landingCsp, landingHtml, problemHtml, robotsTxt, sitemapXml } from "./landing.ts";
import { landingTexts } from "./landing-i18n.ts";
import { allowFetch, anonymizedIp, identify, rateTier, retryAfterSeconds, type Requester } from "./ratelimit.ts";
import { discordMd, plainDashes, plainText } from "./sanitize.ts";
import { createHash } from "node:crypto";
import { brotliCompressSync, gzipSync } from "node:zlib";

const PORT = Number(process.env.PORT ?? 8484);
const HOST = process.env.HOST ?? "127.0.0.1";
const IMG_W = process.env.IMG_W ?? "600";
const BOT_RE =
  /(bot|facebook|embed|got|firefox\/92|firefox\/38|chrome\/96\.0\.4664\.110|curl|wget|go-http|yahoo|generator|whatsapp|revoltchat|preview|link|proxy|vkshare|images|analyzer|index|crawl|spider|python|node|deno|mastodon|http\.rb|ruby|bun\/|fiddler|iframely|steamchaturllookup|bluesky|matrix-media-repo|cardyb|resolver|util|feedly|rss|reader|atom|thunderbird|axios)/i;
const APEX = SITE_APEX;
const SERVED_SUBDOMAINS = new Set(["www", "m"]);
const EXTENSION_REPO = "https://github.com/dexnis-dev/Alza-Benefit-Prices";

const UTM = "utm_source=fxalza&utm_medium=discord";
const ALZA_HOST = /^\/(?:https?:\/+)?((?:[a-z0-9-]+\.)*alza\.(cz|sk|de|at|ch|hu|pl|co\.uk))(\/.*)?$/i;

const SUPPORTED_DOMAINS = ALL_SHOPS.map((s) => `alza.${s.tld}`);

// The same product id can be sold in several shops at different prices, so everything but the Czech shop is kept apart by a prefix.
// Czech keys stay the bare id so the cache written before the other shops existed is still good.
function keyOf(shop: Shop, id: string): string {
  return shop.code === "cz" ? id : `${shop.code}:${id}`;
}

function unsupportedHtml(shop: Shop, tld: string, target: string): string {
  const t = landingTexts(shop.lang).problems;
  const title = t.unsupportedTitle;
  const desc = t.unsupportedBody(tld, SUPPORTED_DOMAINS.map((d) => d.replace(/^alza/, "Alza")).join(", "));
  return `<!DOCTYPE html>
<html lang="${shop.locale}">
<head>
  <meta charset="utf-8">
  <title>${esc(title)}</title>
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="fxalza">
  <meta property="og:title" content="${esc(title)}">
  <meta property="og:description" content="${esc(desc)}">
  <meta property="og:url" content="${esc(target)}">
  <meta http-equiv="refresh" content="0;url=${esc(target)}">
  <meta name="theme-color" content="#e5484d">
</head>
<body><p>${esc(desc)}</p><p><a href="${esc(target)}">${esc(t.goToAlza)}</a></p></body>
</html>`;
}

// Discord gives a link about 10 s, the images included, and shows no card at all when they are late. Measured on 29 November
// 2026 from the arrival of the page request: page and image sent within 9.3 s showed, 9.8 s did not, around 9.5 s it went either
// way. The rest after this deadline is for the way there and back and for the picture.
const EMBED_DEADLINE_MS = Number(process.env.EMBED_DEADLINE_MS ?? 8000);
// A listing or a bare slug has no cached copy to fall back on, so it may take longer than an embed, but not for ever: the lookup
// goes on in the background and its result is kept for the next crawl.
const PAGE_DEADLINE_MS = Number(process.env.PAGE_DEADLINE_MS ?? 12_000);
const inflight = new Map<string, Promise<ProductData>>();

// Resolves with `fallback` when `p` has not settled within `ms`; `p` itself keeps running and its outcome is left to its other listeners.
function withDeadline<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// Products cached before language prefixes were dropped still carry one in their canonical link.
function cleanCanonical(url: string | undefined): string | undefined {
  if (!url) return url;
  try {
    const c = new URL(url);
    c.pathname = withoutLanguagePrefix(c.pathname);
    return c.toString();
  } catch {
    return url;
  }
}

function refresh(shop: Shop, id: string, path: string): Promise<ProductData> {
  const key = keyOf(shop, id);
  let p = inflight.get(key);
  if (!p) {
    // The price tiers can finish after the page and are then written into the cached product. That update is only right for
    // the product this very fetch produced: one that arrives before the product is in the cache is held until it is, and one
    // that arrives after a newer fetch replaced the entry is dropped, so it never overwrites fresher prices.
    let produced: ProductData | null = null;
    let held: { benefits: BenefitEntry[]; complete: boolean } | null = null;
    const applyLate = (benefits: BenefitEntry[], complete: boolean): void => {
      if (!produced) {
        held = { benefits, complete };
        return;
      }
      const current = getCached(key, true);
      if (!current || current.fetchedAt !== produced.fetchedAt) return;
      // A late fetch that found fewer tiers than the ones already served (typically none) must not wipe them. A complete one
      // may well be shorter, its basic price can drop a row that was measured against the price of the page.
      if (!complete && benefits.length < current.benefits.length) return;
      const { partial: _, ...rest } = current;
      putCached(key, { ...rest, benefits, ...(complete ? {} : { partial: true as const }) });
    };
    p = fetchProduct(id, path, applyLate, shop)
      .then((d) => {
        negative.delete(key);
        putCached(key, d);
        produced = d;
        if (held) {
          const { benefits, complete } = held;
          held = null;
          applyLate(benefits, complete);
        }
        return d;
      })
      .catch((e) => {
        remember(key, e);
        throw e;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return p;
}

const MISSING_TTL_MS = Number(process.env.MISSING_TTL_MS ?? 10 * 60_000);
const FAILED_TTL_MS = Number(process.env.FAILED_TTL_MS ?? 30_000);
const NEGATIVE_MAX = 2000;
const negative = new Map<string, { until: number; missing: boolean }>();

function remember(id: string, e: unknown): void {
  const missing = e instanceof UpstreamError && (e.status === 404 || e.status === 410);
  if (e instanceof OverloadedError) return;
  negative.delete(id);
  negative.set(id, { until: Date.now() + (missing ? MISSING_TTL_MS : FAILED_TTL_MS), missing });
  while (negative.size > NEGATIVE_MAX) negative.delete(negative.keys().next().value!);
}

function recalled(id: string): { missing: boolean } | null {
  const n = negative.get(id);
  if (!n) return null;
  if (n.until <= Date.now()) {
    negative.delete(id);
    return null;
  }
  return n;
}

interface ProductResult {
  data: ProductData | null;
  stale: boolean;
  limited?: boolean;
  missing?: boolean;
  timedOut?: boolean;
}

async function getProduct(shop: Shop, id: string, path: string, who: Requester, bust = false, trace?: { cache?: string }): Promise<ProductResult> {
  const key = keyOf(shop, id);
  const hit = peekCached(key);
  if (trace) trace.cache = hit?.state ?? "miss";
  console.log(`[product] ${key} cache ${hit?.state ?? "miss"}`);
  // A link the user changed on purpose gets another try at a partial result instead of waiting for it to expire.
  if (hit?.state === "fresh" && !(bust && hit.data.partial)) return { data: hit.data, stale: false };
  const bad = hit?.state === "stale" ? null : recalled(key);
  if (bad) {
    const old = getCached(key, true);
    return { data: old, stale: old !== null, missing: bad.missing && old === null };
  }
  const mayFetch = (): boolean => inflight.has(key) || allowFetch(who.id, rateTier(who));
  if (hit?.state === "stale") {
    if (mayFetch()) refresh(shop, id, path).catch((e) => console.error(`[fetch] ${key} background refresh failed: ${e instanceof Error ? e.message : e}`));
    return { data: hit.data, stale: false };
  }
  if (!mayFetch()) {
    console.warn(`[rate] ${rateTier(who)} ${who.id} limited on ${key}`);
    const old = getCached(key, true);
    return old ? { data: old, stale: true } : { data: null, stale: false, limited: true };
  }
  try {
    const pending = refresh(shop, id, path);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const data = await Promise.race([
      pending,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), EMBED_DEADLINE_MS);
      }),
    ]);
    clearTimeout(timer);
    if (data) return { data, stale: false };
    console.warn(`[product] ${key} not ready after ${EMBED_DEADLINE_MS}ms, answering with what we have`);
    pending.catch((e) => console.error(`[fetch] ${key} failed after the deadline: ${e instanceof Error ? e.message : e}`));
    const old = getCached(key, true);
    return { data: old, stale: old !== null, ...(old === null ? { timedOut: true } : {}) };
  } catch (e) {
    console.error(`[fetch] ${key} failed: ${e instanceof Error ? e.message : e}`);
    const old = getCached(key, true);
    const missing = e instanceof UpstreamError && (e.status === 404 || e.status === 410);
    return { data: old, stale: old !== null, missing: missing && old === null };
  }
}

const SLUG_TTL_MS = 6 * 3600_000;
const SLUG_MISS_TTL_MS = 10 * 60_000;
const SLUG_MAX = 2000;
const slugs = new Map<string, { until: number; parsed: Parsed | null }>();
const slugPending = new Map<string, Promise<Parsed | null>>();

// A path with no product id (e.g. /gaming/hogwarts-legacy) may still be an Alza link that redirects to one product, so crawlers get one upstream look at it.
async function resolveSlug(shop: Shop, pathname: string, who: Requester): Promise<Parsed | null> {
  const slugKey = `${shop.code}${pathname}`;
  if (!/^\/[A-Za-z0-9._~%/-]{2,200}$/.test(pathname) || /\.(?!htm$)[A-Za-z0-9]{1,5}$/i.test(pathname)) return null;
  const known = slugs.get(slugKey);
  if (known && known.until > Date.now()) return known.parsed;
  const pending = slugPending.get(slugKey);
  if (pending) return pending;
  if (!allowFetch(who.id, rateTier(who))) return null;
  const p = resolveProductPath(pathname, shop)
    .catch((e) => {
      console.warn(`[slug] ${pathname} not resolved: ${e instanceof Error ? e.message : e}`);
      return null;
    })
    .then((parsed) => {
      slugs.delete(slugKey);
      slugs.set(slugKey, { until: Date.now() + (parsed ? SLUG_TTL_MS : SLUG_MISS_TTL_MS), parsed });
      while (slugs.size > SLUG_MAX) slugs.delete(slugs.keys().next().value!);
      if (parsed) console.log(`[slug] ${pathname} -> ${parsed.id}`);
      return parsed;
    })
    .finally(() => slugPending.delete(slugKey));
  slugPending.set(slugKey, p);
  return p;
}

const KOD_TTL_MS = 10 * 60_000;
const KOD_MISS_TTL_MS = 2 * 60_000;
const kodLists = new Map<string, { until: number; list: KodList | null }>();
const kodPending = new Map<string, Promise<KodList | null>>();

// A "Výpis zboží" page (alza.cz/kod/<code>;<code>...) lists several products in one go, so one fetch covers the whole preview.
async function getKodList(pathname: string, who: Requester): Promise<KodList | null> {
  const known = kodLists.get(pathname);
  if (known && known.until > Date.now()) return known.list;
  const pending = kodPending.get(pathname);
  if (pending) return pending;
  if (!allowFetch(who.id, rateTier(who))) return known?.list ?? null;
  const p = fetchKodList(pathname, kodCodes(pathname).length)
    .catch((e) => {
      console.warn(`[kod] ${pathname} not loaded: ${e instanceof Error ? e.message : e}`);
      return null;
    })
    .then((list) => {
      kodLists.delete(pathname);
      kodLists.set(pathname, { until: Date.now() + (list ? KOD_TTL_MS : KOD_MISS_TTL_MS), list });
      while (kodLists.size > 500) kodLists.delete(kodLists.keys().next().value!);
      return list;
    })
    .finally(() => kodPending.delete(pathname));
  kodPending.set(pathname, p);
  return p;
}

function kodHtml(list: KodList, pathname: string, carried: string, customEmoji: boolean, partner: Partner | null = null): string {
  const listUrl = outbound(`https://www.alza.cz${pathname}`, carried);
  const openUrl = buttonUrl(listUrl, outbound(`https://www.alza.cz${pathname}`, partner?.query ?? ""));
  const totalText = `${new Intl.NumberFormat("cs-CZ", { maximumFractionDigits: 0 }).format(list.total).replace(/\u00a0/g, " ")} Kč`;
  const count = list.items.length;
  const noun = count === 1 ? "položka" : count < 5 ? "položky" : "položek";
  const heading = `Výpis zboží: ${count} ${noun}, celkem ${totalText}`;
  const missing = list.requested > count ? `Načteno ${count} z ${list.requested} položek.` : "";
  const line = (i: (typeof list.items)[number], rich: boolean): string => {
    const price = i.priceText ? (rich ? ` **${i.priceText}**` : ` ${i.priceText}`) : "";
    const was = i.wasText ? (rich ? ` ~~${i.wasText}~~` : ` (bylo ${i.wasText})`) : "";
    const name = shortName(i.name, 60);
    if (!rich) return `${name} -${price}${was}`;
    return `[${mdEsc(name)}](${mdUrl(outbound(i.url, carried))}) -${price}${was}`;
  };
  const img = list.items.find((i) => i.image)?.image ?? null;
  const imgUrl = img ? `${img}?width=${IMG_W}&height=${IMG_W}` : null;

  const bytes = (t: string): number => Buffer.byteLength(t, "utf8");
  let desc = "";
  for (const i of list.items) {
    const next = desc ? `${desc} • ${line(i, false)}` : line(i, false);
    if (bytes(next) > 330) break;
    desc = next;
  }
  if (missing && bytes(desc) + bytes(missing) + 3 <= 330) desc = `${desc} • ${missing}`;

  const build = (n: number): string => {
    const shown = list.items.slice(0, n);
    const rest = count - n;
    const content = [
      `-# ${siteName(CZ, partner)}`,
      `### **Výpis zboží** (${count} ${noun}, celkem **${totalText}**)`,
      ...shown.map((i) => `- ${line(i, true)}`),
      ...(rest > 0 ? [`-# … a ${rest} dalších`] : []),
      ...(missing ? [`-# ${missing}`] : []),
    ].join("\n");
    const components: unknown[] = [
      imgUrl
        ? { type: 9, components: [{ type: 10, content }], accessory: { type: 11, media: { url: imgUrl } } }
        : { type: 10, content },
      { type: 14 },
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 5,
            url: openUrl,
            label: "Otevřít na Alze",
            ...(customEmoji && emojiRef("alza_logo") ? { emoji: emojiRef("alza_logo") } : {}),
          },
        ],
      },
    ];
    return JSON.stringify({ component: { type: 17, accent_color: 1011653, components } }).replace(/</g, "\\u003c");
  };
  let componentJson: string | null = null;
  for (let n = count; n >= 0 && componentJson === null; n--) {
    const json = build(n);
    if (bytes(json) <= 2900) componentJson = json;
  }

  const tags = [
    `<meta charset="utf-8">`,
    `<title>${esc(heading)} | Alza.cz</title>`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="${siteName(CZ, partner)}">`,
    `<meta property="og:title" content="${esc(heading)}">`,
    `<meta name="description" content="${esc(desc)}">`,
    `<meta property="og:description" content="${esc(desc)}">`,
    imgUrl ? `<meta property="og:image" content="${esc(imgUrl)}">` : "",
    `<meta property="og:locale" content="cs_CZ">`,
    componentJson && customEmoji ? `<script id="discord:component-embed" type="application/json">${componentJson}</script>` : "",
    customEmoji ? `<meta http-equiv="refresh" content="0;url=${esc(listUrl)}">` : "",
    `<meta name="twitter:card" content="${imgUrl ? "summary_large_image" : "summary"}">`,
    `<meta name="twitter:title" content="${esc(heading)}">`,
    `<meta name="twitter:description" content="${esc(desc)}">`,
    imgUrl ? `<meta name="twitter:image" content="${esc(imgUrl)}">` : "",
    `<meta name="theme-color" content="#0f6fc5">`,
  ]
    .filter(Boolean)
    .join("\n  ");
  const rows = list.items.map((i) => `<li>${esc(line(i, false))}</li>`).join("");
  return `<!DOCTYPE html>
<html lang="cs">
<head>
  ${tags}
  <style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem;color:#222}.note{color:#888;font-size:13px}</style>
</head>
<body>
  <h1>${esc(heading)}</h1>
  <ul>${rows}</ul>
  ${missing ? `<p>${esc(missing)}</p>` : ""}
  <p><a href="${esc(listUrl)}">Přejít na Alza.cz</a></p>
  <p class="note">${texts(CZ.lang).disclaimer.replace("{tld}", CZ.tld).replace("\n", " ")}</p>
</body>
</html>`;
}

function sendProblem(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  shop: Shop,
  isBot: boolean,
  status: number,
  title: string,
  message: string,
  extra: Record<string, string> = {},
  showToBots = true,
): void {
  res.writeHead(isBot && showToBots ? 200 : status, {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": LANDING_CSP,
    "cache-control": "no-store",
    "x-robots-tag": "noindex",
    vary: "User-Agent",
    ...extra,
  });
  res.end(req.method === "HEAD" ? undefined : problemHtml(title, message, shop));
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function withUtm(url: string): string {
  if (/[?&]utm_source=/.test(url)) return url;
  return url + (url.includes("?") ? "&" : "?") + UTM;
}

const CONTROL_PARAMS = new Set(["format", "v"]);

// A partner's code goes first and whatever the link already says about the same parameters is dropped, in any spelling (IDP=1),
// so that the code cannot be replaced from the address.
function carriedQuery(params: URLSearchParams, affiliate = ""): string {
  const own = new Set(new URLSearchParams(affiliate).keys());
  const kept = new URLSearchParams();
  for (const [key, value] of params) if (!CONTROL_PARAMS.has(key) && !own.has(key.toLowerCase())) kept.append(key, value);
  const query = kept.toString();
  const carried = query.length > 0 && query.length <= 512 ? query : "";
  return affiliate && carried ? `${affiliate}&${carried}` : affiliate || carried;
}

function outbound(url: string, carried: string): string {
  if (!carried) return withUtm(url);
  return url + (url.includes("?") ? "&" : "?") + carried;
}

// The address a page names as its own stays bare, unless the partner's code has to be on it.
function withAffiliate(url: string, affiliate: string): string {
  return affiliate ? outbound(url, affiliate) : url;
}

// The name of the shop at the top of a preview; on a partner's subdomain it also says whose link this is.
function siteName(shop: Shop, partner: Partner | null): string {
  return `Alza.${shop.tld}${partner ? ` (${partner.label})` : ""}`;
}

function mdEsc(s: string): string {
  return s.replace(/([\\*_[\]~`|])/g, "\\$1");
}

// An address inside a markdown link: a parenthesis in the path (the URL parser leaves them as they are) would end the link early.
function mdUrl(url: string): string {
  return url.replace(/\(/g, "%28").replace(/\)/g, "%29");
}

// Discord takes a button address of 512 characters at most; past that the carried query is dropped rather than the whole embed.
const BUTTON_URL_MAX = 512;

function buttonUrl(url: string, short: string): string {
  return url.length <= BUTTON_URL_MAX ? url : short;
}

function benefitLine(e: BenefitEntry, rich = false, custom = false): string {
  // A quantity discount shows only its percents, "2 balení **-10 %** · 3 a více balení **-15 %**": they come off whatever price
  // the account has, so a price here would be right for some readers only.
  if (e.kind === "quantity") {
    const ladder = (e.tiers ?? [])
      .flatMap((t) => {
        const percent = Math.round(t.percent ?? 0);
        return percent > 0 ? [`${t.label} ${rich ? `**-${percent} %**` : `-${percent} %`}`] : [];
      })
      .join(" · ");
    if (ladder) return `${benefitEmoji(e, custom)} ${rich ? mdEsc(e.label) : e.label}: ${ladder}`;
  }
  const shownPercent = e.percentShown ?? (e.percent === null ? null : Math.round(e.percent));
  const pct = shownPercent !== null && shownPercent > 0 ? ` (-${String(shownPercent).replace(".", ",")} %)` : "";
  const was = e.wasPriceText ? `${e.wasPriceText} → ` : "";
  const name = e.note ? `${e.label} + ${e.note}` : e.label;
  if (!rich) return `${benefitEmoji(e, custom)} ${name} ${was}${e.priceText}${pct}`;
  // entries cached before the code was kept next to the label have it as the last word
  const code = e.kind === "coupon" ? (e.coupon ?? name.split(" ").pop()) : undefined;
  // the label repeats what Alza calls the promotion, so it is escaped for markdown; the code is set verbatim between its backticks
  const safeName = mdEsc(name);
  const label = code ? safeName.replace(mdEsc(code), `\`${code.replace(/`/g, "'")}\``) : safeName;
  return `${benefitEmoji(e, custom)} ${label} ${was}**${e.priceText}**${pct}`;
}

// How many gifts are named and how long a name may be, so the line stays one that can be taken in at a glance.
const GIFTS_NAMED = 3;
const GIFT_NAME_MAX = 40;
// Alza prices some gifts at a token 1 Kč (a service that comes with the thing), which says nothing about what they are worth.
const GIFT_WORTH_MIN: Record<Shop["currency"], number> = { CZK: 10, EUR: 0.5, HUF: 150 };

// One line for everything that comes free with the product: a single gift with its price, more of them with what they are worth
// together and the most valuable ones by name. The rich one links every name to the gift in the shop.
function giftLine(shop: Shop, p: ProductData, rich = false, custom = false, carried = ""): string {
  const t = texts(shop.lang);
  const icon = custom ? emojiMd("alza_gift", "🎁") : "🎁";
  const gifts = [...(p.gifts ?? [])].sort((a, b) => (b.price ?? 0) - (a.price ?? 0));
  const total = gifts.reduce((n, g) => n + g.count, 0);
  const sum = gifts.every((g) => g.price !== null) ? gifts.reduce((s, g) => s + g.price! * g.count, 0) : 0;
  const worth = sum >= GIFT_WORTH_MIN[shop.currency] ? formatMoney(shop, sum) : null;
  const brand = p.brand ? `${p.brand.toLowerCase()} ` : null;
  const name = (g: Gift): string => {
    // next to each other the gifts of the maker of the product do not need its name each
    const bare = gifts.length > 1 && brand && g.name.toLowerCase().startsWith(brand) ? g.name.slice(brand.length) : g.name;
    const short = bare.length > GIFT_NAME_MAX ? shortName(bare, GIFT_NAME_MAX) : bare;
    let text = rich ? mdEsc(short) : short;
    if (rich && g.id) {
      // Alza goes by the id alone, what stands before it can be anything
      const url = `https://${shop.host}/x-d${g.id}.htm`;
      text = `[${text}](${mdUrl(carried ? outbound(url, carried) : url)})`;
    }
    return `${g.count > 1 ? `${g.count}× ` : ""}${text}`;
  };
  const rest = gifts.slice(GIFTS_NAMED).reduce((n, g) => n + g.count, 0);
  const names = `${gifts.slice(0, GIFTS_NAMED).map(name).join(", ")}${rest ? ` ${t.moreGifts(rest)}` : ""}`;
  if (total === 1) return `${icon} ${t.gift}: ${names}${worth ? ` (${worth})` : ""}`;
  return `${icon} ${t.gifts(total, worth && rich ? `**${worth}**` : worth)}: ${names}`;
}

function stateText(p: ProductData): string {
  if (!p.condition) return p.availabilityText;
  return `${p.condition}, ${p.availabilityText.charAt(0).toLowerCase()}${p.availabilityText.slice(1)}`;
}

function componentEmbedJson(shop: Shop, p: ProductData, canonical: string, img: string | null, carried: string, customEmoji: boolean, partner: Partner | null = null): string | null {
  const t = texts(shop.lang);
  const priceLabel = p.availability === "NotSoldSeparately" ? t.worth : t.price;
  const titleUrl = carried ? outbound(canonical, carried) : canonical;
  const titleLine = `### **[${mdEsc(p.name)}](${mdUrl(titleUrl)})** (${stateText(p)})`;
  const hasSale = (p.benefits ?? []).some((b) => b.kind === "sale" || b.kind === "blackfriday");
  const priceLine =
    p.priceText && !hasSale ? `${customEmoji ? emojiMd("alza_price", "🏷️") : "🏷️"} ${priceLabel} **${p.priceText}**` : null;
  const history = p.history ? historyLine(p.history, shop, p.price, true) : null;
  const historyText = history ? `>>> ${customEmoji ? emojiMd("hlidac_shopu", "📈") : "📈"} ${history}` : null;
  const benefitLines = [
    ...(priceLine ? [priceLine] : []),
    ...(p.benefits ?? []).map((b) => benefitLine(b, true, customEmoji)),
    ...(p.partial ? [`-# ${t.partial}`] : []),
  ];
  const giftText = p.gifts?.length ? giftLine(shop, p, true, customEmoji, carried) : null;
  const humanUrl = outbound(canonical, carried);
  const openUrl = buttonUrl(humanUrl, outbound(canonical, partner?.query ?? ""));
  // Hlídač shopů looks the product up by this address, so it stays bare even on a partner's subdomain
  const historyUrl = `https://www.hlidacshopu.cz/app/?url=${encodeURIComponent(canonical)}`;

  const desc = p.description ? discordMd(p.description) : "";

  const build = (lines: string[], withThumb: boolean, withDesc = true, withHistory = true, withGifts = true): string => {
    const summary = [`-# ${siteName(shop, partner)}`, titleLine, ...(withDesc && desc ? [desc] : [])].join("\n");
    const components: unknown[] = [];
    if (withThumb && img) {
      components.push({
        type: 9,
        components: [{ type: 10, content: summary }],
        accessory: { type: 11, media: { url: img } },
      });
    } else {
      components.push({ type: 10, content: summary });
    }
    // right under the description, with a gap that sets it apart from the prices
    if (withGifts && giftText) components.push({ type: 10, content: giftText }, { type: 14, divider: false });
    // Discord refuses an empty text, so a product with no price has no field for it
    if (lines.length > 0) components.push({ type: 10, content: lines.map((l) => (l.startsWith("-# ") ? l : `- ${l}`)).join("\n") });
    components.push({ type: 14 });
    // under the line, right above its button
    if (withHistory && historyText) components.push({ type: 10, content: historyText });
    components.push({
      type: 1,
      components: [
        {
          type: 2,
          style: 5,
          url: openUrl,
          label: t.open,
          ...(customEmoji && emojiRef("alza_logo") ? { emoji: emojiRef("alza_logo") } : {}),
        },
        ...(shop.history && historyUrl.length <= 512 ? [{ type: 2, style: 5, url: historyUrl, label: "Hlídač shopů", ...(customEmoji ? { emoji: emojiRef("hlidac_shopu") ?? { name: "📈" } } : {}) }] : []),
      ],
    });
    return JSON.stringify({ component: { type: 17, accent_color: 1011653, components } }).replace(
      /</g,
      "\\u003c",
    );
  };

  const fits = (json: string): boolean => Buffer.byteLength(json, "utf8") <= 2900;
  // What does not fit goes in this order: the description, then the gifts, then the line of Hlídač shopů, then the prices from the last one up.
  for (let n = benefitLines.length; n >= 0; n--) {
    for (const withHistory of [true, false]) {
      for (const withGifts of [true, false]) {
        for (const withDesc of [true, false]) {
          const json = build(benefitLines.slice(0, n), true, withDesc, withHistory, withGifts);
          if (fits(json)) return json;
        }
      }
    }
  }
  const lean = build([], false, true, false, false);
  return fits(lean) ? lean : null;
}

function shortName(name: string, max = 70): string {
  if (name.length <= max) return name;
  const cut = name.slice(0, max);
  return cut.slice(0, Math.max(cut.lastIndexOf(" "), Math.min(40, Math.round(max * 0.6)))).replace(/[\s,;:-]+$/, "") + "…";
}

function embedHtml(shop: Shop, p: ProductData | null, path: string, stale: boolean, carried = "", missing = false, customEmoji = true, timedOut = false, everyLine = false, partner: Partner | null = null): string {
  const t = texts(shop.lang);
  // What only comes with another thing has a worth and no offer: its club prices, coupons and price history would say
  // something about a purchase nobody can make.
  if (p?.availability === "NotSoldSeparately") {
    const { history: _history, partial: _partial, ...rest } = p;
    p = { ...rest, benefits: [] };
  }
  const slugged = slugTitle(path);
  const productId = /-d(\d+)\.htm$/i.exec(path)?.[1];
  const fallbackTitle = slugged === "Produkt" && productId ? t.productFromAlza(productId) : slugged;
  const canonical = cleanCanonical(p?.canonicalUrl) ?? `https://${shop.host}${path}`;

  const offers = (p?.benefits ?? []).filter((b) => b.kind === "sale" || b.kind === "blackfriday" || b.kind === "coupon");
  const cheapest = offers.reduce<BenefitEntry | null>((best, b) => (best === null || b.price < best.price ? b : best), null);
  const titlePrice = p ? (cheapest && (p.price === null || cheapest.price < p.price) ? cheapest.priceText : p.priceText) : null;
  const title = p ? `${shortName(p.name)}${titlePrice ? ` | ${titlePrice}` : ""} (${stateText(p)})` : fallbackTitle;

  const DESC_MAX_BYTES = 330;
  const bytes = (t: string): number => Buffer.byteLength(t, "utf8");
  const parts: string[] = [];
  if (p) {
    if (p.priceText && !offers.some((b) => b.kind === "sale" || b.kind === "blackfriday")) parts.push(p.priceText);
    // Discord shows the rest in the embed under it, everywhere else the description is all there is
    for (const b of customEmoji && !everyLine ? offers : p.benefits ?? []) parts.push(benefitLine(b));
    if (p.gifts?.length && (!customEmoji || everyLine)) parts.push(giftLine(shop, p));
    const history = p.history && (!customEmoji || everyLine) ? historyLine(p.history, shop, p.price) : null;
    if (history) parts.push(`📈 ${history}`);
    if (stale) parts.push(t.stale);
    if (p.partial) parts.push(t.partial);
  } else {
    parts.push(missing ? t.missing : timedOut ? t.partial : t.failed);
  }
  let desc = parts.join(" • ");
  if (p?.description) {
    const room = DESC_MAX_BYTES - bytes(desc) - (desc ? 3 : 0);
    let snippet = plainText(p.description);
    if (bytes(snippet) > room) {
      snippet = snippet.replace(/…$/, "");
      while (snippet.length > 0 && bytes(snippet) + 1 > room) snippet = snippet.slice(0, -4);
      snippet = snippet.slice(0, Math.max(snippet.lastIndexOf(" "), 0)).replace(/[\s,;:-]+$/, "") + "…";
    }
    if (snippet.length >= 30) desc = desc ? `${desc} • ${snippet}` : snippet;
  }

  const img = p?.image ? `${p.image}?width=${IMG_W}&height=${IMG_W}` : null;
  const componentJson = p && customEmoji ? componentEmbedJson(shop, p, canonical, img, carried, true, partner) : null;

  const tags = [
    `<meta charset="utf-8">`,
    `<title>${esc(title)} | ${p ? `Alza.${shop.tld}` : "fxalza"}</title>`,
    `<meta property="og:type" content="product">`,
    `<meta property="og:site_name" content="${p ? siteName(shop, partner) : "fxalza"}">`,
    `<meta property="og:title" content="${esc(title)}">`,
    `<meta name="description" content="${esc(desc)}">`,
    `<meta property="og:description" content="${esc(desc)}">`,
    img ? `<meta property="og:image" content="${esc(img)}">` : "",
    img ? `<meta property="og:image:width" content="${IMG_W}">` : "",
    img ? `<meta property="og:image:height" content="${IMG_W}">` : "",
    customEmoji ? `<meta property="og:url" content="${esc(withAffiliate(canonical, partner?.query ?? ""))}">` : "",
    `<meta property="og:locale" content="${shop.locale.replace("-", "_")}">`,
    img ? `<meta property="og:image:alt" content="${esc(title)}">` : "",
    p?.price != null ? `<meta property="product:price:amount" content="${p.price}">` : "",
    p?.price != null ? `<meta property="product:price:currency" content="${shop.currency}">` : "",
    componentJson ? `<script id="discord:component-embed" type="application/json">${componentJson}</script>` : "",
    customEmoji ? `<meta http-equiv="refresh" content="0;url=${esc(outbound(canonical, carried))}">` : "",
    `<meta name="twitter:card" content="${img ? "summary_large_image" : "summary"}">`,
    `<meta name="twitter:title" content="${esc(title)}">`,
    `<meta name="twitter:description" content="${esc(desc)}">`,
    img ? `<meta name="twitter:image" content="${esc(img)}">` : "",
    `<meta name="theme-color" content="${p ? "#0f6fc5" : "#e5484d"}">`,
  ]
    .filter(Boolean)
    .join("\n  ");

  const benefitRows = [...(p?.benefits ?? []).map((e) => benefitLine(e)), ...(p?.gifts?.length ? [giftLine(shop, p)] : [])].map((l) => `<li>${esc(l)}</li>`);
  const bodyRows = [
    `<h1>${esc(title)}</h1>`,
    `<p>${esc(desc)}</p>`,
    benefitRows.length > 0 ? `<ul>${benefitRows.join("")}</ul>` : "",
    img ? `<img src="${esc(img)}" width="240" alt="">` : "",
    `<p><a href="${esc(outbound(canonical, carried))}">${t.goTo} Alza.${shop.tld}</a></p>`,
    `<p class="note">${t.disclaimer.replace("{tld}", shop.tld).replace("\n", " ")}</p>`,
  ].filter(Boolean);

  return `<!DOCTYPE html>
<html lang="${shop.locale}">
<head>
  ${tags}
  <style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem;color:#222}.note{color:#888;font-size:13px}</style>
</head>
<body>
  ${bodyRows.join("\n  ")}
</body>
</html>`;
}

// Pages made for crawlers carry nothing that needs to run: no script, inline style only, images from Alza. A browser that does
// land on one (the meta refresh takes it on to Alza) is told exactly that, so nothing an upstream page smuggled in could run here.
const EMBED_CSP = [
  "default-src 'none'",
  `img-src ${ALL_SHOPS.flatMap((s) => [`https://alza.${s.tld}`, `https://*.alza.${s.tld}`]).join(" ")}`,
  "style-src 'unsafe-inline'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");
const EMBED_PAGE_HEADERS: Record<string, string> = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "content-security-policy": EMBED_CSP,
  "x-frame-options": "DENY",
  vary: "Accept-Encoding, User-Agent",
};

const BASE_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "strict-transport-security": "max-age=31536000",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), interest-cohort=()",
  "cross-origin-opener-policy": "same-origin",
  "x-robots-tag": "noindex, nofollow",
};

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "86400",
};

const compressed = new Map<string, Buffer>();
function sendStatic(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  body: string,
  type: string,
  extra: Record<string, string> = {},
  maxAge = 3600,
): void {
  const etag = `"${createHash("sha1").update(body).digest("base64url").slice(0, 22)}"`;
  const headers: Record<string, string> = {
    "content-type": type,
    "cache-control": `public, max-age=${maxAge}, stale-while-revalidate=86400`,
    etag,
    vary: "Accept-Encoding",
    ...extra,
  };
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  const accept = String(req.headers["accept-encoding"] ?? "");
  const enc = /\bbr\b/.test(accept) ? "br" : /\bgzip\b/.test(accept) ? "gzip" : "";
  let out: Buffer = Buffer.from(body, "utf8");
  if (enc) {
    const key = `${etag}:${enc}`;
    let c = compressed.get(key);
    if (!c) {
      c = enc === "br" ? brotliCompressSync(out) : gzipSync(out);
      compressed.set(key, c);
      if (compressed.size > 50) compressed.delete(compressed.keys().next().value!);
    }
    out = c;
    headers["content-encoding"] = enc;
  }
  headers["content-length"] = String(out.length);
  res.writeHead(200, headers);
  res.end(req.method === "HEAD" ? undefined : out);
}

const FONTS = new Map<string, Buffer>();
for (const family of ["roboto"]) {
  for (const part of ["latin", "latin-ext"]) {
    try {
      FONTS.set(`/fonts/${family}-${part}.woff2`, readFileSync(new URL(`../assets/fonts/${family}-${part}-wght-normal.woff2`, import.meta.url)));
    } catch {
    }
  }
}

// Only a plausible host name is kept. Anything else (a made-up header on a direct connection) counts as no host, so it is
// neither matched against a shop nor passed on to the logs and the analytics.
function hostOf(req: http.IncomingMessage): string {
  const host = String(req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase().slice(0, 60);
  return /^[a-z0-9.-]+$/.test(host) ? host : "";
}

// Country comes from Cloudflare's header. The visitor id is a keyed hash of the address that changes whenever the server restarts; the address itself is never sent.
function visitorData(req: http.IncomingMessage, who: Requester): Record<string, string> {
  const country = String(req.headers["cf-ipcountry"] ?? "").toUpperCase();
  return { visitor: who.id, host: hostOf(req), ...(/^[A-Z]{2}$/.test(country) ? { country } : {}) };
}

let shuttingDown = false;

const server = http.createServer(async (req, res) => {
  for (const [k, v] of Object.entries(BASE_HEADERS)) res.setHeader(k, v);
  const started = Date.now();
  // Control characters have no place in a user agent; they would break a log line (or a terminal) and the Umami request.
  const ua = String(req.headers["user-agent"] ?? "").replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 512);
  const isBot = BOT_RE.test(ua);
  const who = identify(req, ua);
  if (who.unlisted) console.log(`[discord] Discordbot user agent from an address outside the published ranges (${who.id})`);
  let logged = "";
  let evt: TrackEvent | null = null;
  // "sk.fxalza.cz" is the Slovak shop, the bare apex, www and m are the Czech one; a /alza.sk/... path can still change it below
  const hostShop = shopOfHost(hostOf(req), APEX);
  let shop: Shop = hostShop ?? CZ;
  // "gb.fxalza.cz" is the Czech shop with a partner's code on its links. The code belongs to that one shop, so gb.fxalza.cz/alza.sk/... is an ordinary Slovak link.
  const partner = partnerOfHost(hostOf(req), APEX);
  const activePartner = (): Partner | null => (partner?.shop === shop.code ? partner : null);
  const affiliate = (): string => activePartner()?.query ?? "";

  try {
    // A request that reached us on an open connection while we are stopping is sent elsewhere; the proxy retries it on a live instance.
    if (shuttingDown) {
      res.writeHead(503, { "retry-after": "2", connection: "close", "cache-control": "no-store" });
      res.end();
      return;
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204, { ...CORS_HEADERS, allow: "GET, HEAD, OPTIONS" });
      res.end();
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD, OPTIONS" });
      res.end();
      return;
    }

    // Only the path and query are read from the request target; the host comes from hostOf(), so a malformed Host header cannot break the parse.
    let u: URL;
    try {
      // "//product.htm" would be read as a host of its own, so a link pasted with a doubled slash would lose its whole path;
      // a first segment with a dot is a host ("//other.host/x" stays what it is), one without it, or a .htm, is a path
      u = new URL((req.url ?? "/").replace(/^\/{2,}(?=[^/?#.]+(?:[/?#]|$)|[^/?#]*\.htm(?:[?#]|$))/, "/"), "http://localhost");
    } catch {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end("Bad request\n");
      return;
    }
    logged = u.pathname;

    if (u.pathname === "/healthz") {
      const body = JSON.stringify({ ok: true, uptime: Math.round(process.uptime()), cache: cacheSize(), inflight: inflight.size, sidecar: sidecarStats() });
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" });
      res.end(req.method === "HEAD" ? undefined : body);
      return;
    }

    // The extension subdomains always land on the repository itself, whatever the path or query was.
    if (isExtensionHost(hostOf(req), APEX)) {
      evt = { url: "/extension", name: "extension_redirect", data: { host: hostOf(req), kind: isBot ? platformOf(ua) : "human" } };
      res.writeHead(302, { Location: EXTENSION_REPO, "cache-control": "no-store", vary: "Accept-Encoding, User-Agent" });
      res.end();
      return;
    }

    const host = hostOf(req);
    if (!isBot && !hostShop && !partner && host.endsWith(`.${APEX}`) && !SERVED_SUBDOMAINS.has(host.slice(0, -APEX.length - 1))) {
      const p = parseProductPath(withoutLanguagePrefix(u.pathname), u.searchParams.get("dq"));
      res.writeHead(302, { Location: p ? outbound(`https://www.alza.cz${p.path}`, carriedQuery(u.searchParams)) : `${PUBLIC_URL}/`, "cache-control": "no-store", vary: "Accept-Encoding, User-Agent" });
      res.end();
      return;
    }

    if (u.pathname === "/favicon.svg" || u.pathname === "/favicon.ico") {
      sendStatic(req, res, FAVICON_SVG, "image/svg+xml", { "x-robots-tag": "all" }, 86400);
      return;
    }
    const font = FONTS.get(u.pathname);
    if (font) {
      res.writeHead(200, {
        "content-type": "font/woff2",
        "content-length": String(font.length),
        "cache-control": "public, max-age=31536000, immutable",
        "x-robots-tag": "noindex",
      });
      res.end(req.method === "HEAD" ? undefined : font);
      return;
    }
    if (u.pathname === "/robots.txt") {
      sendStatic(req, res, robotsTxt(shop), "text/plain; charset=utf-8", { "x-robots-tag": "all" }, 3600);
      return;
    }
    if (u.pathname === "/demo") {
      sendStatic(req, res, demoHtml(shop), "text/html; charset=utf-8", { "content-security-policy": DEMO_CSP, "x-frame-options": "SAMEORIGIN", "x-robots-tag": "noindex" }, 600);
      return;
    }
    if (u.pathname === "/sitemap.xml") {
      sendStatic(req, res, sitemapXml(shop), "application/xml; charset=utf-8", { "x-robots-tag": "all" }, 3600);
      return;
    }
    if (u.pathname === "/llms.txt") {
      sendStatic(req, res, LLMS_TXT, "text/plain; charset=utf-8", { "x-robots-tag": "all" }, 3600);
      return;
    }
    // A language prefix (alza.cz/EN/..., also a lowercase /en/) is dropped before anything reads the path, so a preview
    // and the link the visitor is sent on stay in the default language of the domain. It runs before and after the host
    // is cut off the path of a pasted link, since /EN/https://www.alza.xx/... and /www.alza.xx/EN/... are both possible.
    let pathname = withoutLanguagePrefix(u.pathname);
    const alza = ALZA_HOST.exec(pathname);
    if (alza) {
      const tld = alza[2]!.toLowerCase();
      const linked = shopByTld(tld);
      if (linked) {
        shop = linked;
        pathname = withoutLanguagePrefix(alza[3] ?? "/");
      } else {
        const target = `https://${alza[1]!.toLowerCase()}${alza[3] ?? "/"}${u.search}`;
        evt = { url: logged, name: "unsupported_domain", data: { tld, kind: isBot ? platformOf(ua) : "human" } };
        if (u.searchParams.get("format") === "json") {
          res.writeHead(422, { "content-type": "application/json; charset=utf-8", ...CORS_HEADERS });
          res.end(JSON.stringify({ error: "unsupported_domain", domain: `alza.${tld}`, supported: SUPPORTED_DOMAINS }));
        } else if (!isBot) {
          res.writeHead(302, { Location: target, "cache-control": "no-store", vary: "Accept-Encoding, User-Agent" });
          res.end();
        } else {
          res.writeHead(200, EMBED_PAGE_HEADERS);
          res.end(req.method === "HEAD" ? undefined : unsupportedHtml(shop, tld, target));
        }
        return;
      }
    }
    let parsed = parseProductPath(pathname, u.searchParams.get("dq"));
    if (!parsed && shop.code === "cz" && isKodPath(pathname)) {
      const carried = carriedQuery(u.searchParams, affiliate());
      if (!isBot) {
        evt = { url: "/kod", name: "click", data: { kind: "kod_list", ...visitorData(req, who) } };
        res.writeHead(302, { Location: outbound(`https://www.alza.cz${pathname}`, carried), "cache-control": "no-store", vary: "Accept-Encoding, User-Agent" });
        res.end();
        return;
      }
      const list = await withDeadline(getKodList(pathname, who), PAGE_DEADLINE_MS, null);
      evt = { url: "/kod", name: "embed", data: { kind: "kod_list", platform: platformOf(ua), items: list?.items.length ?? 0, requested: kodCodes(pathname).length, state: list ? "ok" : "error", tier: rateTier(who), host: hostOf(req) } };
      if (!list) {
        sendProblem(req, res, shop, isBot, 503, "Výpis se nepodařilo načíst", "Alza teď neodpovídá nebo je moc požadavků. Zkus to prosím za chvíli.", { "retry-after": "30" }, false);
        return;
      }
      res.writeHead(200, EMBED_PAGE_HEADERS);
      res.end(req.method === "HEAD" ? undefined : plainDashes(kodHtml(list, pathname, carried, !who.telegram, activePartner())));
      return;
    }
    if (!parsed && isBot) parsed = await withDeadline(resolveSlug(shop, pathname, who), PAGE_DEADLINE_MS, null);
    // A partner's subdomain has no pages of its own: a visitor goes on to Alza from any address, the bare one included, and with the code.
    if (!parsed && !isBot && affiliate() && !pathname.startsWith("/.well-known/")) {
      evt = { url: logged, name: "click", data: { kind: "page", ...visitorData(req, who) } };
      res.writeHead(302, { Location: outbound(`https://${shop.host}${pathname}`, carriedQuery(u.searchParams, affiliate())), "cache-control": "no-store", vary: "Accept-Encoding, User-Agent" });
      res.end();
      return;
    }
    if (!parsed) {
      if (pathname === "/" && !alza) {
        if (!isBot) evt = { url: "/", data: visitorData(req, who) };
        sendStatic(
          req,
          res,
          landingHtml(shop),
          "text/html; charset=utf-8",
          {
            "content-security-policy": landingCsp(shop.lang),
            "x-frame-options": "DENY",
            "x-robots-tag": "index, follow",
            link: `<${siteUrl(shop)}/>; rel="canonical"`,
          },
          600,
        );
      } else {
        if (pathname.startsWith("/.well-known/")) {
          res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
          res.end("Not found\n");
        } else {
          evt = { url: logged, name: "not_found", data: { path: logged.slice(0, 100), kind: isBot ? platformOf(ua) : "human" } };
          sendProblem(
            req,
            res,
            shop,
            isBot,
            404,
            landingTexts(shop.lang).problems.notProductTitle,
            landingTexts(shop.lang).problems.notProductBody(`alza.${shop.tld}`, affiliate() ? hostOf(req) : siteHost(shop)),
          );
        }
      }
      return;
    }

    if (u.searchParams.get("format") === "json") {
      const { data, stale, limited, missing, timedOut } = await getProduct(shop, parsed.id, parsed.path, who);
      if (limited) {
        const wait = retryAfterSeconds(who.id, rateTier(who));
        res.writeHead(429, { "content-type": "application/json; charset=utf-8", "retry-after": String(wait), "cache-control": "no-store", ...CORS_HEADERS });
        res.end(JSON.stringify({ error: "rate_limited", retryAfter: wait }));
        return;
      }
      const body = JSON.stringify(
        data
          ? { ...data, canonicalUrl: withAffiliate(data.canonicalUrl, affiliate()), shop: shop.code, stale }
          : { id: parsed.id, shop: shop.code, error: "fetch_failed", canonicalUrl: withAffiliate(`https://${shop.host}${parsed.path}`, affiliate()) },
        null,
        1,
      );
      res.writeHead(data ? 200 : missing ? 404 : 503, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": data ? "public, max-age=60, stale-while-revalidate=300" : "no-store",
        // a fetch that ran out of time is probably finishing in the background, so a retry a few seconds later finds it cached
        ...(data || missing ? {} : { "retry-after": timedOut ? "5" : "30" }),
        ...CORS_HEADERS,
        "access-control-expose-headers": "content-length",
      });
      res.end(req.method === "HEAD" ? undefined : body);
      return;
    }

    if (!isBot) {
      const known = getCached(keyOf(shop, parsed.id), true);
      const target = outbound(cleanCanonical(known?.canonicalUrl) ?? `https://${shop.host}${parsed.path}`, carriedQuery(u.searchParams, affiliate()));
      evt = { url: `/product/${parsed.id}`, name: "click", data: { product: parsed.id, shop: shop.code, ...(known ? { name: shortName(known.name, 80) } : {}), ...visitorData(req, who) } };
      res.writeHead(302, { Location: target, "cache-control": "no-store", vary: "Accept-Encoding, User-Agent" });
      res.end();
      return;
    }

    const trace: { cache?: string } = {};
    const bust = isRetryRequest(pathname, req.url ?? "");
    const { data, stale, limited, missing, timedOut } = await getProduct(shop, parsed.id, parsed.path, who, bust, trace);
    const state = limited ? "limited" : !data ? (missing ? "missing" : timedOut ? "timeout" : "error") : data.partial ? "partial" : stale ? "stale" : "ok";
    evt = {
      url: `/product/${parsed.id}`,
      name: "embed",
      data: {
        platform: platformOf(ua),
        shop: shop.code,
        product: parsed.id,
        ...(data ? { name: shortName(data.name, 80), ...(data.brand ? { brand: data.brand } : {}), benefits: data.benefits?.length ?? 0, availability: data.availability, ...(data.benefits?.some((x) => x.kind === "blackfriday") ? { blackfriday: true } : {}) } : {}),
        host: hostOf(req),
        state,
        cache: trace.cache ?? "miss",
        tier: rateTier(who),
        bust,
        ...(who.unlisted ? { spoofed_discord: true } : {}),
      },
    };
    if (limited) {
      sendProblem(req, res, shop, isBot, 429, landingTexts(shop.lang).problems.rateTitle, landingTexts(shop.lang).problems.rateBody, { "retry-after": String(retryAfterSeconds(who.id, rateTier(who))) }, false);
      return;
    }
    if (!data && !missing && !timedOut) {
      sendProblem(req, res, shop, isBot, 503, landingTexts(shop.lang).problems.loadTitle, landingTexts(shop.lang).problems.loadBody, { "retry-after": "30" }, false);
      return;
    }
    const html = plainDashes(embedHtml(shop, data, parsed.path, stale, carriedQuery(u.searchParams, affiliate()), missing, !who.telegram, timedOut, !who.discord, activePartner()));
    res.writeHead(200, EMBED_PAGE_HEADERS);
    res.end(req.method === "HEAD" ? undefined : html);
  } catch (e) {
    console.error("[server] error:", e);
    let fallback: Parsed | null = null;
    let fallbackQuery = "";
    try {
      const requested = new URL(req.url ?? "/", "http://localhost");
      fallback = parseProductPath(withoutLanguagePrefix(requested.pathname), requested.searchParams.get("dq"));
      fallbackQuery = carriedQuery(requested.searchParams, affiliate());
    } catch {
      fallback = null;
    }
    if (!res.headersSent && !isBot && fallback) {
      res.writeHead(302, { Location: outbound(`https://${shop.host}${fallback.path}`, fallbackQuery), "cache-control": "no-store", vary: "Accept-Encoding, User-Agent" });
      res.end();
    } else if (!res.headersSent) {
      sendProblem(req, res, shop, isBot, 503, landingTexts(shop.lang).problems.wrongTitle, landingTexts(shop.lang).problems.wrongBody, { "retry-after": "30" }, false);
    } else {
      res.end();
    }
  } finally {
    const ms = Date.now() - started;
    console.log(`${new Date().toISOString()} ${isBot ? "bot " : "human"} ${res.statusCode} ${ms}ms ${logged} (${ua.slice(0, 40)})`);
    if (evt && req.method === "GET") {
      const seenHost = hostOf(req);
      const shopTag = isExtensionHost(seenHost, APEX) ? "extension" : (activePartner()?.code ?? shop.code);
      // The Events chart lists names, and click/embed are the actual use of a shop, so the shop is part of the name.
      // A plain page view (the landing page) keeps no name: Umami then files it under Hostname and Tag, which ignore named events.
      const name = evt.name === "click" || evt.name === "embed" ? `${evt.name}/${shopTag}` : evt.name;
      track({
        ...evt,
        ...(name ? { name } : {}),
        ...(seenHost ? { hostname: seenHost } : {}),
        tag: shopTag,
        data: { ...evt.data, shop: shopTag, status: res.statusCode, ms },
        ...(isBot ? {} : { visitorUa: ua, referrer: String(req.headers.referer ?? ""), language: String(req.headers["accept-language"] ?? "").split(",")[0], ip: anonymizedIp(req) }),
      });
    }
  }
});

server.headersTimeout = 15_000;
server.requestTimeout = 20_000;
server.keepAliveTimeout = 65_000;
server.maxConnections = Number(process.env.MAX_CONNECTIONS ?? 2000);

process.on("unhandledRejection", (reason) => {
  console.error("[process] unhandled rejection:", reason);
});
process.on("uncaughtException", (e) => {
  console.error("[process] uncaught exception, exiting for a restart:", e);
  flushCache();
  stopSidecar();
  process.exit(1);
});

// The first requests through a cold sidecar get 403 from Alza and push the first real embed past its deadline, so a couple of products are fetched once the server is up.
// They are the ones of the landing page demo, so those links come out of a fresh cache too. WARMUP_IDS= (empty) turns it off.
const WARMUP_IDS = (process.env.WARMUP_IDS ?? "13067221,7356338").split(",").map((s) => s.trim()).filter(Boolean);

async function warmUp(): Promise<void> {
  await Promise.all(WARMUP_IDS.map(async (id) => {
    const started = Date.now();
    try {
      await refresh(CZ, id, `/-d${id}.htm`);
      console.log(`[warmup] ${id} ok in ${Date.now() - started}ms`);
    } catch (e) {
      console.log(`[warmup] ${id} failed after ${Date.now() - started}ms: ${e instanceof Error ? e.message : e}`);
    }
  }));
}

server.on("error", (e: NodeJS.ErrnoException) => {
  console.error(`[server] cannot listen on ${HOST}:${PORT}: ${e.code === "EADDRINUSE" ? "the port is taken" : e.message}`);
  flushCache();
  stopSidecar();
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`[server] fxalza listening on http://${HOST}:${PORT}`);
  keepWorkersWarm();
  // the report follows the warm-up, by then the sidecar workers are up and the first answers of Alza are in
  void warmUp()
    .then(() => printStartupReport())
    .catch((e) => console.warn(`[startup] report failed: ${e instanceof Error ? e.message : e}`));
});

// Stop taking requests, let the ones being answered finish (SHUTDOWN_GRACE_MS at most), then write the cache and leave.
// Idle keep-alive connections are closed at once, the busy ones after their response; whatever is still open at the end is cut.
const SHUTDOWN_GRACE_MS = Number(process.env.SHUTDOWN_GRACE_MS ?? 8000);

function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] ${signal} received, finishing open requests`);
  let done = false;
  const finish = (): void => {
    if (done) return;
    done = true;
    flushCache();
    stopSidecar();
    process.exit(0);
  };
  const hard = setTimeout(() => {
    console.warn(`[server] open requests did not finish within ${SHUTDOWN_GRACE_MS}ms, closing them`);
    server.closeAllConnections();
    finish();
  }, SHUTDOWN_GRACE_MS);
  server.close(() => {
    clearTimeout(hard);
    finish();
  });
  server.closeIdleConnections();
}

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
