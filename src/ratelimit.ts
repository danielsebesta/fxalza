import { createHmac, randomBytes } from "node:crypto";
import type http from "node:http";
import { BlockList, isIP } from "node:net";
import { apiFetch } from "./proxy.ts";

const DISCORD_PER_MIN = Number(process.env.RATE_DISCORD_PER_MIN ?? 30);
const OTHER_PER_10MIN = Number(process.env.RATE_OTHER_PER_10MIN ?? 3);
const GLOBAL_PER_MIN = Number(process.env.RATE_GLOBAL_PER_MIN ?? 45);
const OTHER_GLOBAL_PER_MIN = Number(process.env.RATE_OTHER_GLOBAL_PER_MIN ?? 6);
const CRAWLER_PER_MIN = Number(process.env.RATE_CRAWLER_PER_MIN ?? 6);
const CRAWLER_GLOBAL_PER_MIN = Number(process.env.RATE_CRAWLER_GLOBAL_PER_MIN ?? 10);
const STORE_MAX = 10_000;
const DISCORD_UA = /Discordbot/i;
const TELEGRAM_UA = /TelegramBot/i;
// Link-preview crawlers with no published address ranges (or none we check), so the user agent is the only signal.
const CRAWLER_UA = /Slackbot|facebookexternalhit|meta-externalagent|Facebot|WhatsApp|Twitterbot|LinkedInBot/i;
const DISCORD_RANGES_URL = process.env.DISCORD_IPRANGES_URL ?? "https://cdn.discordapp.com/ipranges/discord.json";
const TELEGRAM_RANGES_URL = process.env.TELEGRAM_CIDR_URL ?? "https://core.telegram.org/resources/cidr.txt";
const DISCORD_IPS_STRICT = process.env.DISCORD_IPS_STRICT !== "0";

// Fallback until the first successful download, and when Telegram's list is unreachable.
const TELEGRAM_CIDRS = [
  "91.108.4.0/22", "91.108.8.0/22", "91.108.12.0/22", "91.108.16.0/22", "91.108.20.0/22", "91.108.56.0/22",
  "91.105.192.0/23", "149.154.160.0/20", "185.76.151.0/24",
  "2001:b28:f23c::/48", "2001:b28:f23d::/48", "2001:b28:f23f::/48", "2001:67c:4e8::/48", "2a0a:f280::/32",
];

function buildRanges(cidrs: string[]): { list: BlockList; count: number } {
  const list = new BlockList();
  let count = 0;
  for (const cidr of cidrs) {
    const [address, bits] = cidr.trim().split("/");
    if (!address || !bits || !isIP(address)) continue;
    list.addSubnet(address, Number(bits), isIP(address) === 4 ? "ipv4" : "ipv6");
    count++;
  }
  return { list, count };
}

let telegramRanges: BlockList = buildRanges(TELEGRAM_CIDRS).list;

async function loadTelegramRanges(): Promise<boolean> {
  try {
    const res = await apiFetch(TELEGRAM_RANGES_URL, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const { list, count } = buildRanges((await res.text()).split("\n"));
    if (count === 0) throw new Error("no prefixes");
    telegramRanges = list;
    console.log(`[telegram] loaded ${count} address ranges`);
    return true;
  } catch (e) {
    console.warn(`[telegram] address ranges not refreshed, keeping previous: ${e instanceof Error ? e.message : e}`);
    return false;
  }
}

let discordRanges: BlockList | null = null;

async function loadDiscordRanges(): Promise<boolean> {
  try {
    const res = await apiFetch(DISCORD_RANGES_URL, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = (await res.json()) as { prefixes?: { ipv4Prefix?: string; ipv6Prefix?: string }[] };
    const list = new BlockList();
    let count = 0;
    for (const p of data.prefixes ?? []) {
      const cidr = p.ipv4Prefix ?? p.ipv6Prefix;
      if (!cidr) continue;
      const [address, bits] = cidr.split("/");
      if (!address || !bits || !isIP(address)) continue;
      list.addSubnet(address, Number(bits), p.ipv4Prefix ? "ipv4" : "ipv6");
      count++;
    }
    if (count === 0) throw new Error("no prefixes");
    discordRanges = list;
    console.log(`[discord] loaded ${count} address ranges`);
    return true;
  } catch (e) {
    console.warn(`[discord] address ranges not loaded: ${e instanceof Error ? e.message : e}`);
    return false;
  }
}

const RANGES_REFRESH_MS = 6 * 3600_000;
const RANGES_RETRY_MS = 60_000;

// Until Discord's list is in, any client with a Discordbot user agent gets the Discord tier, so a failed download is retried
// soon (a minute, then doubling) instead of at the next regular refresh six hours later.
function keepLoading(load: () => Promise<boolean>): void {
  let failures = 0;
  const tick = async (): Promise<void> => {
    const ok = await load();
    failures = ok ? 0 : failures + 1;
    const delay = ok ? RANGES_REFRESH_MS : Math.min(RANGES_REFRESH_MS, RANGES_RETRY_MS * 2 ** Math.min(failures - 1, 10));
    setTimeout(() => void tick(), delay).unref();
  };
  void tick();
}

// IP_RANGES_REFRESH=0 keeps the built-in lists (offline runs); Discord then has no list and the user agent alone counts.
if (process.env.IP_RANGES_REFRESH !== "0") {
  keepLoading(loadDiscordRanges);
  keepLoading(loadTelegramRanges);
}

function listedAsDiscord(ip: string): boolean {
  return discordRanges !== null && isIP(ip) > 0 && discordRanges.check(ip, isIP(ip) === 4 ? "ipv4" : "ipv6");
}

function listedAsTelegram(ip: string): boolean {
  return isIP(ip) > 0 && telegramRanges.check(ip, isIP(ip) === 4 ? "ipv4" : "ipv6");
}

const SECRET = randomBytes(32);
const hits = new Map<string, number[]>();
let globalHits: number[] = [];
let otherGlobalHits: number[] = [];
let crawlerGlobalHits: number[] = [];

setInterval(() => {
  const cutoff = Date.now() - 10 * 60_000;
  for (const [key, list] of hits) {
    if ((list[list.length - 1] ?? 0) < cutoff) hits.delete(key);
  }
}, 60_000).unref();

function normalize(address: string | undefined): string {
  const ip = (address ?? "").replace(/^\[|\]$/g, "");
  return ip.startsWith("::ffff:") && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip.toLowerCase();
}

function isPrivate(ip: string): boolean {
  return (
    ip === "::1" ||
    /^(fc|fd|fe80)/.test(ip) ||
    /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)
  );
}

// Only a connection from a proxy of ours may say who the visitor is (cf-connecting-ip, x-forwarded-for); from anyone else
// those headers are just text. TRUSTED_PROXIES is a list of addresses or CIDRs ("127.0.0.1,::1,10.0.0.0/8"). Without it every
// private address is trusted, which is right for a tunnel on the same machine and too wide on a shared network.
export function buildTrustedProxies(raw: string | undefined): ((ip: string) => boolean) | null {
  const entries = (raw ?? "").split(/[\s,;]+/).filter(Boolean);
  if (entries.length === 0) return null;
  const list = new BlockList();
  for (const entry of entries) {
    const [address, bits] = entry.split("/");
    const kind = isIP(address ?? "");
    if (!address || !kind) {
      console.warn(`[proxy] TRUSTED_PROXIES entry ignored: ${entry}`);
      continue;
    }
    const family = kind === 4 ? "ipv4" : "ipv6";
    if (bits === undefined) list.addAddress(address, family);
    else list.addSubnet(address, Number(bits), family);
  }
  return (ip) => isIP(ip) > 0 && list.check(ip, isIP(ip) === 4 ? "ipv4" : "ipv6");
}

const trustedProxy = buildTrustedProxies(process.env.TRUSTED_PROXIES) ?? isPrivate;

function rawClientIp(req: http.IncomingMessage): string {
  const peer = normalize(req.socket.remoteAddress);
  if (!trustedProxy(peer)) return peer;
  const cf = req.headers["cf-connecting-ip"];
  if (typeof cf === "string" && isIP(cf.trim())) return normalize(cf.trim());
  // the proxy appends the address it saw, so the last entry is the one it vouches for; the first can be anything the client sent
  const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",").pop()!.trim();
  return isIP(forwarded) ? normalize(forwarded) : peer;
}

function ipv6Groups(ip: string): string[] | null {
  const [head = "", tail = ""] = ip.split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...front, ...Array<string>(8 - front.length - back.length).fill("0"), ...back] : front;
  return groups.length === 8 ? groups : null;
}

// Country-level geolocation survives zeroing the host part, and the full address never leaves the process.
export function anonymizeIp(ip: string): string | undefined {
  const kind = isIP(ip);
  if (kind === 4) return ip.replace(/\.\d+$/, ".0");
  if (kind !== 6) return undefined;
  const groups = ipv6Groups(ip);
  return groups ? `${groups.slice(0, 3).join(":")}::` : undefined;
}

// What the limits are counted against. An IPv6 connection has a whole /64 (at least) to pick addresses from, so a limit per
// address would be no limit at all there; the /64 is the client. IPv4 stays per address.
export function clientKey(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const groups = ipv6Groups(ip);
  return groups ? `${groups.slice(0, 4).join(":")}::/64` : ip;
}

export function anonymizedIp(req: http.IncomingMessage): string | undefined {
  return anonymizeIp(rawClientIp(req));
}

export interface Requester {
  id: string;
  discord: boolean;
  telegram: boolean;
  telegramListed: boolean;
  crawler: boolean;
  unlisted: boolean;
}

export function identify(req: http.IncomingMessage, userAgent: string): Requester {
  const ip = rawClientIp(req);
  const id = createHmac("sha256", SECRET).update(clientKey(ip)).digest("hex").slice(0, 16);
  const listed = listedAsDiscord(ip);
  const claimsDiscord = DISCORD_UA.test(userAgent);
  const telegram = TELEGRAM_UA.test(userAgent);
  const telegramListed = telegram && listedAsTelegram(ip);
  const unlisted = claimsDiscord && !listed && discordRanges !== null;
  return { id, discord: listed || (claimsDiscord && !(DISCORD_IPS_STRICT && discordRanges !== null)), telegram, telegramListed, crawler: CRAWLER_UA.test(userAgent), unlisted };
}

export type RateTier = "discord" | "crawler" | "other";

export function rateTier(who: Requester): RateTier {
  if (who.discord || who.telegramListed) return "discord";
  return who.crawler ? "crawler" : "other";
}

function perClientWindow(tier: RateTier): { windowMs: number; max: number } {
  return {
    windowMs: tier === "other" ? 10 * 60_000 : 60_000,
    max: tier === "discord" ? DISCORD_PER_MIN : tier === "crawler" ? CRAWLER_PER_MIN : OTHER_PER_10MIN,
  };
}

export function allowFetch(id: string, tier: RateTier): boolean {
  const now = Date.now();
  globalHits = globalHits.filter((t) => now - t < 60_000);
  if (globalHits.length >= GLOBAL_PER_MIN) return false;
  otherGlobalHits = otherGlobalHits.filter((t) => now - t < 60_000);
  if (tier === "other" && otherGlobalHits.length >= OTHER_GLOBAL_PER_MIN) return false;
  crawlerGlobalHits = crawlerGlobalHits.filter((t) => now - t < 60_000);
  if (tier === "crawler" && crawlerGlobalHits.length >= CRAWLER_GLOBAL_PER_MIN) return false;

  const { windowMs, max } = perClientWindow(tier);
  const key = `${tier[0]}:${id}`;
  const list = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  if (list.length >= max) {
    hits.set(key, list);
    return false;
  }

  list.push(now);
  hits.set(key, list);
  globalHits.push(now);
  if (tier === "other") otherGlobalHits.push(now);
  if (tier === "crawler") crawlerGlobalHits.push(now);
  if (hits.size > STORE_MAX) hits.delete(hits.keys().next().value!);
  return true;
}

// Seconds until a refused client may get through again: when the oldest hit of every window that is full has left it.
// A client in the "other" tier told to wait a minute would only be refused again, its window is ten minutes long.
export function retryAfterSeconds(id: string, tier: RateTier): number {
  const now = Date.now();
  const until = (list: number[], windowMs: number, max: number): number => {
    const live = list.filter((t) => now - t < windowMs);
    if (live.length < max) return 0;
    return live[live.length - max]! + windowMs - now;
  };
  const { windowMs, max } = perClientWindow(tier);
  const waits = [
    until(globalHits, 60_000, GLOBAL_PER_MIN),
    tier === "other" ? until(otherGlobalHits, 60_000, OTHER_GLOBAL_PER_MIN) : 0,
    tier === "crawler" ? until(crawlerGlobalHits, 60_000, CRAWLER_GLOBAL_PER_MIN) : 0,
    until(hits.get(`${tier[0]}:${id}`) ?? [], windowMs, max),
  ];
  return Math.max(1, Math.ceil(Math.max(...waits) / 1000));
}
