import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { track } from "./analytics.ts";
import { browserbaseEnabled, browserbaseRun, stopBrowserbase } from "./browserbase.ts";
import { apiFetch } from "./proxy.ts";
import { OverloadedError, Sidecar, type SidecarStats } from "./sidecar.ts";

export interface FetchResult {
  status: number;
  body: string;
  via: string;
}

export interface FetchOpts {
  headers?: Record<string, string>;
  timeoutMs?: number;
  prefer?: string[];
  // the country the request should come from where a provider can choose, the shop's own
  country?: string;
  // Set for calls that can wait: the second worker then starts this many ms after the first instead of alongside it, which halves the worker requests.
  workerStaggerMs?: number;
  // A side line the answer can do without: no paid provider is asked, and a failure does not count against the providers the page needs.
  optional?: boolean;
  // Tells whether a 200 carries what the caller came for. One that does not makes the next free provider and the sidecar try, never
  // a paid one, and is not held against whoever sent it; when none does better it is returned all the same.
  valid?: (body: string) => boolean;
}

export interface Provider {
  name: string;
  enabled: () => boolean;
  // costs nothing per request, so it is not counted against the paid budget and is not left out for long after a failure
  free?: boolean;
  // true while a new request would have to queue behind others
  busy?: () => boolean;
  // false for an address this provider cannot read; left out means every address
  supports?: (url: string) => boolean;
  // asked before the other paid providers
  first?: boolean;
  // a daily budget of its own, outside the one the other paid providers share
  dailyMax?: number;
  // how many failures in a row a paid provider is allowed before it is left out for a while, one when not set
  patience?: number;
  // signal fires when another provider already answered, so a hedged request that lost can let go of its connection
  run: (url: string, opts: FetchOpts, timeoutMs: number, signal: AbortSignal) => Promise<{ status: number; body: string }>;
}

const COOLDOWN_MS = Number(process.env.FETCH_COOLDOWN_MS ?? 60_000);
const SIDECAR_COOLDOWN_MS = Number(process.env.SIDECAR_COOLDOWN_MS ?? 10_000);
const PAID_MIN_TIMEOUT_MS = 20_000;
const HEDGE_MS = Number(process.env.FETCH_HEDGE_MS ?? 2500);
// How long our workers have before the sidecar is asked too; they usually answer well within it. It starts at once when all of them
// have failed, and waits for the whole hedge delay instead while it has no idle process.
const SIDECAR_AFTER_MS = Number(process.env.FETCH_SIDECAR_AFTER_MS ?? 400);
// A worker that Alza keeps refusing is left out twice as long every time it comes back and is refused again, up to this.
const WORKER_BLOCK_MAX_MS = Number(process.env.WORKER_BLOCK_MAX_MS ?? 5 * 60_000);
const PAID_DAILY_MAX = Number(process.env.PAID_DAILY_MAX ?? 300);
const spent = new Map<string, { day: string; used: number }>();

// Counts one request against the daily budget of a pool, false when that has none left.
function spend(pool: string, max: number): boolean {
  const day = new Date().toISOString().slice(0, 10);
  const have = spent.get(pool);
  const used = have?.day === day ? have.used : 0;
  if (used >= max) return false;
  spent.set(pool, { day, used: used + 1 });
  return true;
}
const sidecar = new Sidecar();

export function sidecarStats(): SidecarStats {
  return sidecar.stats();
}

const MAX_BODY_BYTES = Number(process.env.FETCH_MAX_BODY_BYTES ?? 8 * 1024 * 1024);

// Reads a response body up to `max` bytes and fails beyond that, so an upstream answering with far more than a page cannot
// fill the memory of the process; res.text() has no such limit. The sidecar applies the same cap on its side.
export async function readBodyCapped(res: Response, max = MAX_BODY_BYTES): Promise<string> {
  const declared = Number(res.headers.get("content-length"));
  if (declared > max) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`response of ${declared} bytes is over the ${max} byte limit`);
  }
  if (!res.body) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw new Error(`response is over the ${max} byte limit`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

class KeyPool {
  private name: string;
  private keys: string[];
  private downUntil = new Map<string, number>();
  private cursor = 0;

  constructor(name: string, raw: string | undefined) {
    this.name = name;
    this.keys = [...new Set((raw ?? "").split(/[\s,;]+/).filter(Boolean))];
  }

  get size(): number {
    return this.keys.length;
  }

  available(): boolean {
    return this.keys.some((k) => (this.downUntil.get(k) ?? 0) <= Date.now());
  }

  private pick(tried: Set<string>): string | null {
    for (let i = 0; i < this.keys.length; i++) {
      const key = this.keys[(this.cursor + i) % this.keys.length]!;
      if (tried.has(key) || (this.downUntil.get(key) ?? 0) > Date.now()) continue;
      this.cursor = (this.cursor + i + 1) % this.keys.length;
      return key;
    }
    return null;
  }

  async run(attempt: (key: string) => Promise<{ status: number; body: string }>, signal?: AbortSignal): Promise<{ status: number; body: string }> {
    const tried = new Set<string>();
    let last: { status: number; body: string } | null = null;
    for (let key = this.pick(tried); key; key = this.pick(tried)) {
      if (signal?.aborted) throw signal.reason;
      tried.add(key);
      const n = this.keys.indexOf(key) + 1;
      try {
        const r = await attempt(key);
        if (r.status === 401 || r.status === 402 || r.status === 429) {
          this.down(key, n, r.status);
          last = r;
          continue;
        }
        return r;
      } catch (e) {
        const status = e instanceof KeyError ? e.status : 0;
        if (status === 401 || status === 402 || status === 429) {
          this.down(key, n, status);
          continue;
        }
        throw e;
      }
    }
    if (last) return last;
    throw new Error(this.name + ": no usable key");
  }

  private down(key: string, n: number, status: number): void {
    const ms = status === 429 ? 60_000 : 3_600_000;
    this.downUntil.set(key, Date.now() + ms);
    console.warn(`[keys] ${this.name} key #${n} rejected (HTTP ${status}), paused for ${ms / 60_000} min`);
  }
}

// A failure that says nothing against the provider: this one address, or too many requests of our own at once.
class BlamelessError extends Error {}

class KeyError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

const brightdata = new KeyPool("brightdata", process.env.BRIGHTDATA_KEY);
const scrapedo = new KeyPool("scrape.do", process.env.SCRAPEDO_TOKEN);
const firecrawl = new KeyPool("firecrawl", process.env.FIRECRAWL_KEY);
const exa = new KeyPool("exa", process.env.EXA_KEY);
// Exa gives 10 dollars of credit a month and takes a tenth of a cent for a page, so this many a day for each key last the whole month.
const EXA_DAILY_MAX = Number(process.env.EXA_DAILY_MAX || 320) * exa.size;
// Pages a day asked of Exa without a key, 0 turns that off.
const EXA_FREE_DAILY_MAX = Number(process.env.EXA_FREE_DAILY_MAX || 1000);
// Exa hands over the text of a page, not the page: what is JSON comes through as it is, HTML does not.
const ALZA_JSON = /^https:\/\/(?:webapi|www)\.alza\.(?:cz|sk|hu|de|at)\/api\/(?:commodity|router\/legacy\/catalog\/product)\//;

// Without a key Exa lets three requests a second through and answers the rest 429, and one card needs about eight. So they go
// out three at a time, and one that would have to wait too long is given up at once, for the next provider to take.
const FREE_BURST = 3;
const FREE_WINDOW_MS = 1100;
const FREE_MAX_WAIT_MS = 4000;
const freeStarts: number[] = [];

async function freeTurn(signal: AbortSignal): Promise<void> {
  const now = Date.now();
  const at = freeStarts.length < FREE_BURST ? now : Math.max(now, freeStarts[0]! + FREE_WINDOW_MS);
  if (at - now > FREE_MAX_WAIT_MS) throw new BlamelessError("too many requests waiting");
  freeStarts.push(at);
  if (freeStarts.length > FREE_BURST) freeStarts.shift();
  if (at > now) await delay(at - now, undefined, { signal });
}

// The text of an answer that has to be JSON, which a block page or a cut off one is not.
function jsonBody(text: string): string {
  const body = text.trim();
  try {
    JSON.parse(body);
  } catch {
    throw new Error("the answer is not JSON");
  }
  return body;
}

export function stopSidecar(): void {
  sidecar.stop();
  stopBrowserbase();
}

// The request gives up at its own timeout or as soon as another provider has won, whichever comes first.
function paidSignal(timeoutMs: number, signal: AbortSignal): AbortSignal {
  return AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]);
}

// A 403 that survives the retry means Alza has blocked the sidecar's session. For a while it is left out and Firecrawl goes first
// among the paid providers, so the requests of one product do not each spend their time on a sidecar that is going to fail.
// Each block that follows straight after the last one is twice as long, up to the maximum, and one answer from the sidecar resets it.
const SIDECAR_BLOCK_MS = Number(process.env.SIDECAR_BLOCK_MS ?? 15_000);
const SIDECAR_BLOCK_MAX_MS = Number(process.env.SIDECAR_BLOCK_MAX_MS ?? 5 * 60_000);
let sidecarBlockedUntil = 0;
let sidecarBlockMs = 0;
// Workers of our own on Cloudflare (see worker/), "url|token" separated by commas, the first one is the primary. The addresses are
// kept in the environment only: they are not in the repository and no response or log line carries them.
interface CfWorker {
  name: string;
  url: string;
  token: string;
}
export function parseCfWorkers(raw: string | undefined): CfWorker[] {
  return (raw ?? "")
    .split(",")
    .map((x) => x.trim().split("|"))
    .filter(([url, token]) => /^https:\/\//.test(url ?? "") && !!token)
    .map(([url, token], i) => ({ name: i === 0 ? "cfworker" : `cfworker${i + 1}`, url: url!.replace(/\/$/, ""), token: token! }));
}
const cfWorkers = parseCfWorkers(process.env.CF_WORKERS);
// A Cloudflare worker that sat idle starts cold and the connection to it has to be set up again, which cost a request seconds.
// A cheap call (the worker answers 400 without an address) every WORKER_WARM_MS (5 minutes, the free plan counts every call) keeps the isolate and the connection ready. 0 turns it off.
const WORKER_WARM_MS = Number(process.env.WORKER_WARM_MS ?? 300_000);
export function keepWorkersWarm(): void {
  if (cfWorkers.length === 0 || WORKER_WARM_MS <= 0) return;
  const ping = (): void => {
    for (const w of cfWorkers) {
      apiFetch(`${w.url}/?url=`, { headers: { "x-token": w.token }, signal: AbortSignal.timeout(5000) })
        .then((r) => r.body?.cancel())
        .catch(() => {});
    }
  };
  ping();
  setInterval(ping, WORKER_WARM_MS).unref();
}

const sidecarBlocked = (): boolean => sidecarBlockedUntil > Date.now() && (cfWorkers.length > 0 || firecrawl.available() || exa.available());

const providers: Provider[] = [
  {
    name: "sidecar",
    enabled: () => process.env.SIDECAR_DISABLED !== "1",
    busy: () => {
      const s = sidecar.stats();
      return s.pending >= s.workers;
    },
    async run(url, opts, timeoutMs) {
      let res = await sidecar.request(url, { headers: opts.headers, timeoutMs });
      if (!res.error && res.status === 403 && sidecarBlockMs === 0 && !opts.optional) {
        // a fresh session sometimes gets a one-off 403, a second try is cheaper than a paid fallback
        await new Promise((resolve) => setTimeout(resolve, 300));
        const again = await sidecar.request(url, { headers: opts.headers, timeoutMs });
        console.log(`[fetch] sidecar 403 retried -> ${again.error ? "error" : again.status} ${new URL(url).pathname}`);
        res = again;
      }
      if (!res.error && res.status === 403 && !opts.optional) {
        // the requests of one product start together, so only the first of them to fail counts
        if (sidecarBlockedUntil <= Date.now()) {
          sidecarBlockMs = Math.min(sidecarBlockMs ? sidecarBlockMs * 2 : SIDECAR_BLOCK_MS, SIDECAR_BLOCK_MAX_MS);
          sidecarBlockedUntil = Date.now() + sidecarBlockMs;
        }
      } else if (!res.error && res.status < 400) sidecarBlockMs = 0;
      if (res.error) throw new Error(res.error);
      if (res.truncated) throw new Error(`sidecar: response larger than the sidecar passes on (HTTP ${res.status})`);
      return { status: res.status, body: Buffer.from(res.body, "base64").toString("utf8") };
    },
  },
  ...cfWorkers.map(
    (w): Provider => ({
      // Asks Alza from Cloudflare's network, which lets that through without a challenge.
      name: w.name,
      free: true,
      enabled: () => true,
      async run(url, opts, timeoutMs, signal) {
        const res = await apiFetch(`${w.url}/?url=${encodeURIComponent(url)}`, {
          headers: { "x-token": w.token, ...(opts.headers?.Accept ? { accept: opts.headers.Accept } : {}) },
          signal: paidSignal(timeoutMs, signal),
        });
        const body = await readBodyCapped(res);
        if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
        const upstream = Number(res.headers.get("x-upstream-status")) || 502;
        return { status: res.headers.get("x-cf-mitigated") ? 403 : upstream, body };
      },
    }),
  ),
  {
    name: "exa",
    first: true,
    dailyMax: EXA_DAILY_MAX,
    patience: 3,
    enabled: () => exa.available(),
    supports: (url) => ALZA_JSON.test(url),
    run: (url, _opts, timeoutMs, signal) =>
      exa.run(async (key) => {
        const res = await apiFetch("https://api.exa.ai/contents", {
          method: "POST",
          headers: { "x-api-key": key, "Content-Type": "application/json" },
          // maxAgeHours 0 asks for a live fetch
          body: JSON.stringify({ urls: [url], text: { maxCharacters: 400_000 }, maxAgeHours: 0 }),
          signal: paidSignal(timeoutMs, signal),
        });
        const raw = await readBodyCapped(res);
        if (!res.ok) throw new KeyError(`exa HTTP ${res.status}`, res.status);
        const j = JSON.parse(raw) as { results?: { text?: string }[]; statuses?: { status?: string; source?: string; error?: { tag?: string; httpStatusCode?: number } }[] };
        const state = j.statuses?.[0];
        if (state?.error?.httpStatusCode === 404) throw new BlamelessError("not found");
        if (state?.status !== "success") throw new Error(state?.error?.tag ?? "no result");
        // when the live fetch fails Exa may hand over an older copy, and an old price is worse than none
        if (state.source !== "crawled") throw new Error(`not fetched live (${state.source ?? "source unknown"})`);
        return { status: 200, body: jsonBody(j.results?.[0]?.text ?? "") };
      }, signal),
  },
  {
    // Exa without a key, through the MCP server it offers for trying: free, at three requests a second and with no daily limit
    // stated. It comes right after the keys, so it is what is left when they are missing, rejected, out of their budget or failing.
    name: "exa-free",
    first: true,
    dailyMax: EXA_FREE_DAILY_MAX,
    patience: 3,
    enabled: () => EXA_FREE_DAILY_MAX > 0,
    supports: (url) => ALZA_JSON.test(url),
    async run(url, _opts, timeoutMs, signal) {
      // its fetch cannot be told to go live, so the address gets a parameter no older copy can be filed under, which Alza ignores
      const unseen = `${url}${url.includes("?") ? "&" : "?"}fx=${randomUUID().slice(0, 8)}`;
      const ask = async (): Promise<Response> => {
        await freeTurn(signal);
        return apiFetch("https://mcp.exa.ai/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "web_fetch_exa", arguments: { urls: [unseen], maxCharacters: 400_000 } } }),
          signal: paidSignal(timeoutMs, signal),
        });
      };
      let res = await ask();
      // the limit may be shared with others behind the same address, so one refusal for it is tried again
      if (res.status === 429) {
        await res.body?.cancel().catch(() => {});
        res = await ask();
      }
      const raw = await readBodyCapped(res);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      // the answer comes as one server-sent event
      const message = JSON.parse(/^data: ([^\r\n]*)/m.exec(raw)?.[1] ?? raw) as { result?: { isError?: boolean; content?: { text?: string }[] }; error?: { message?: string } };
      const text = message.result?.content?.[0]?.text ?? "";
      if (!message.result || message.result.isError) {
        if (text.includes("CRAWL_NOT_FOUND")) throw new BlamelessError("not found");
        const why = /CRAWL_\w+/.exec(text)?.[0] ?? (message.error?.message || text || "no result").slice(0, 120);
        throw new Error(why);
      }
      // a title and the address come before the content
      return { status: 200, body: jsonBody(text.slice(text.indexOf("\n\n") + 2)) };
    },
  },
  {
    name: "brightdata",
    enabled: () => brightdata.available(),
    run: (url, opts, timeoutMs, signal) =>
      brightdata.run(async (key) => {
        const res = await apiFetch("https://api.brightdata.com/request", {
          method: "POST",
          headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            zone: process.env.BRIGHTDATA_ZONE ?? "web_unlocker1",
            url,
            format: "raw",
            country: (opts.country ?? "CZ").toLowerCase(),
          }),
          signal: paidSignal(timeoutMs, signal),
        });
        return { status: res.status, body: await readBodyCapped(res) };
      }, signal),
  },
  {
    name: "scrape.do",
    enabled: () => scrapedo.available(),
    run: (url, opts, timeoutMs, signal) =>
      scrapedo.run(async (key) => {
        const api = `https://api.scrape.do/?token=${key}&url=${encodeURIComponent(url)}&super=true&geoCode=${(opts.country ?? "CZ").toLowerCase()}`;
        const res = await apiFetch(api, { signal: paidSignal(timeoutMs, signal) });
        return { status: res.status, body: await readBodyCapped(res) };
      }, signal),
  },
  {
    name: "firecrawl",
    enabled: () => firecrawl.available(),
    run: (url, opts, timeoutMs, signal) =>
      firecrawl.run(async (key) => {
        const res = await apiFetch("https://api.firecrawl.dev/v1/scrape", {
          method: "POST",
          headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
          body: JSON.stringify({ url, formats: ["rawHtml"], location: { country: opts.country ?? "CZ" }, timeout: timeoutMs }),
          signal: paidSignal(timeoutMs + 5000, signal),
        });
        const j = JSON.parse(await readBodyCapped(res)) as { success?: boolean; data?: { rawHtml?: string; metadata?: { statusCode?: number } } };
        if (!res.ok || !j.success) throw new KeyError(`firecrawl HTTP ${res.status}`, res.status);
        return { status: j.data?.metadata?.statusCode ?? 200, body: j.data?.rawHtml ?? "" };
      }, signal),
  },
  {
    name: "browserbase",
    enabled: browserbaseEnabled,
    run: (url, _opts, timeoutMs, signal) => browserbaseRun(url, timeoutMs, signal),
  },
];

const downUntil = new Map<string, number>();
const failStreak = new Map<string, number>();
const SIDECAR_STREAK = Number(process.env.SIDECAR_FAIL_STREAK ?? 3);
const workerBlockMs = new Map<string, number>();

function usable(status: number, body: string): boolean {
  if (status === 401 || status === 402 || status === 403 || status === 429 || status >= 500) return false;
  if (status === 200 && /<title>\s*Just a moment/i.test(body.slice(0, 4000))) return false;
  return true;
}

function expected(status: number, body: string, valid: FetchOpts["valid"]): boolean {
  if (status !== 200 || !valid) return true;
  try {
    return valid(body);
  } catch {
    return false;
  }
}

// An answer puts a worker or the sidecar back in the line; the cooldown of a paid provider runs its course.
function answered(name: string, paid: boolean): void {
  failStreak.delete(name);
  workerBlockMs.delete(name);
  if (!paid) downUntil.delete(name);
}

// A failure of a provider that is already left out (asked as a last resort, or one of several requests in flight) never shortens that.
function failed(p: Provider, status: number, paid: boolean): void {
  const streak = (failStreak.get(p.name) ?? 0) + 1;
  failStreak.set(p.name, streak);
  if (streak < (paid ? (p.patience ?? 1) : SIDECAR_STREAK)) return;
  const until = downUntil.get(p.name) ?? 0;
  let ms = paid ? COOLDOWN_MS : SIDECAR_COOLDOWN_MS;
  if (p.free && status === 403) {
    if (until > Date.now()) return;
    const before = workerBlockMs.get(p.name);
    ms = Math.min(before ? before * 2 : ms, WORKER_BLOCK_MAX_MS);
    workerBlockMs.set(p.name, ms);
    console.warn(`[fetch] ${p.name} keeps getting 403, left out for ${ms / 1000}s`);
  }
  downUntil.set(p.name, Math.max(until, Date.now() + ms));
}

interface Attempt {
  result?: FetchResult;
  last?: FetchResult;
  // a 200 without what the caller came for
  hollow?: boolean;
  error?: string;
  overloaded?: OverloadedError;
}

function runnable(p: Provider): boolean {
  return p.enabled() && (downUntil.get(p.name) ?? 0) <= Date.now() && !(p.name === "sidecar" && sidecarBlocked());
}

async function attempt(p: Provider, url: string, opts: FetchOpts, timeoutMs: number, signal: AbortSignal): Promise<Attempt> {
  const paid = p.name !== "sidecar" && !p.free;
  if (paid) {
    const max = p.dailyMax ?? PAID_DAILY_MAX;
    if (!spend(p.dailyMax === undefined ? "paid" : p.name, max)) {
      track({ url: "/upstream", name: "paid_budget_exhausted", data: { provider: p.name } });
      return { error: `${p.name}: daily budget of ${max} paid requests used up` };
    }
  }
  const t = paid ? Math.max(timeoutMs, PAID_MIN_TIMEOUT_MS) : timeoutMs;
  const started = Date.now();
  let status = 0;
  let outcome: Attempt;
  let blameless = false;
  try {
    const r = await p.run(url, opts, t, signal);
    status = r.status;
    const ok = usable(r.status, r.body);
    if (ok && expected(r.status, r.body, opts.valid)) {
      track({ url: "/upstream", name: "upstream", data: { provider: p.name, ok: true, status, ms: Date.now() - started, paid } });
      console.log(`[fetch] ${p.name} ${r.status} ${Date.now() - started}ms ${new URL(url).pathname}${new URL(url).search}`);
      answered(p.name, paid);
      return { result: { ...r, via: p.name } };
    }
    outcome = ok
      ? { last: { ...r, via: p.name }, hollow: true, error: `${p.name}: HTTP ${r.status} without the expected content` }
      : { last: { ...r, via: p.name }, error: `${p.name}: HTTP ${r.status}` };
  } catch (e) {
    if (e instanceof OverloadedError) return { overloaded: e };
    // another provider won the race and this request was told to stop: nothing is wrong with the provider
    if (signal.aborted) return {};
    blameless = e instanceof BlamelessError;
    outcome = { error: `${p.name}: ${e instanceof Error ? e.message : e}` };
  }
  track({ url: "/upstream", name: "upstream", data: { provider: p.name, ok: false, status, ms: Date.now() - started, paid } });
  if (outcome.hollow) answered(p.name, paid);
  else if (!opts.optional && !blameless) failed(p, status, paid);
  console.warn(`[fetch] ${p.name} failed for ${url} (${outcome.error}), trying next`);
  return outcome;
}

// Resolves with the first of the promises, or after ms.
async function within(ms: number, ...promises: Promise<unknown>[]): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([...promises, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
}

// The free providers go first, our own workers all at once (the first usable answer wins). The sidecar follows after a short head
// start of theirs, or as soon as they have all failed, and is waited for alone. Paid providers follow in order, but when one has not
// answered after hedgeMs the next one starts alongside it and the first usable answer wins, so one slow provider does not eat the
// whole deadline of an embed. A worker or the sidecar that is being left out is still asked when everything before it has failed.
// The ones still running when a winner is in are aborted, so a lost race does not keep a connection (and a paid request) open.
export async function fetchWith(list: Provider[], url: string, opts: FetchOpts = {}, hedgeMs = HEDGE_MS): Promise<FetchResult> {
  const timeoutMs = opts.timeoutMs ?? 25_000;
  const errors: string[] = [];
  let last: FetchResult | null = null;
  let hollow = false;
  let winner: FetchResult | null = null;
  let overloaded: OverloadedError | null = null;
  const pending = new Set<Promise<void>>();
  const freePending = new Set<Promise<void>>();
  let freeStarted = 0;
  // lets a worker that answers end the wait on a slower provider (the sidecar is waited for alone)
  let onWin: () => void = () => {};
  const won = new Promise<void>((resolve) => (onWin = resolve));
  const running = new Map<Promise<void>, AbortController>();
  const freeDone = async (): Promise<void> => {
    while (!winner && freePending.size > 0) await Promise.race([...freePending, won]);
  };
  const isPaid = (p: Provider): boolean => !p.free && p.name !== "sidecar";

  const ranked = list
    .filter((p) => p.supports?.(url) ?? true)
    .map((p, i) => ({ p, rank: p.free ? -3 + i / 100 : p.name === "sidecar" ? -2 : p.first ? -1.75 : p.name === "firecrawl" && sidecarBlocked() ? -1.5 : (opts.prefer?.indexOf(p.name) ?? -1) >= 0 ? -1 : i }))
    .sort((a, b) => a.rank - b.rank || (opts.prefer?.indexOf(a.p.name) ?? 0) - (opts.prefer?.indexOf(b.p.name) ?? 0))
    .map((x) => x.p);
  // paid providers that are cooling down stay out, the free ones and the sidecar move to the end of the line
  const lastResort = new Set(ranked.filter((p) => !isPaid(p) && !runnable(p)));
  const order = [...ranked.filter((p) => !lastResort.has(p)), ...lastResort];
  const available = (p: Provider): boolean =>
    !(isPaid(p) && (opts.optional || hollow)) && (lastResort.has(p) ? !opts.optional && p.enabled() : runnable(p));

  // waits until it is the turn of `next`, `p` and its `job` being the ones started last
  const turn = async (p: Provider, job: Promise<void>, next: Provider): Promise<void> => {
    if (p.free && next.free) {
      // our own workers cost nothing, so they all start together unless the caller can wait for the second one
      if (opts.workerStaggerMs) await within(opts.workerStaggerMs, job, won);
    } else if (p.free && next.name === "sidecar") {
      const head = Math.min(SIDECAR_AFTER_MS, hedgeMs);
      await within(head, freeDone(), won);
      if (!winner && freePending.size > 0 && next.busy?.()) await within(hedgeMs - head, freeDone(), won);
    } else if (p.name === "sidecar") {
      await Promise.race([job, won]);
      // a paid request does not start sooner just because the sidecar failed while a worker still has time to answer
      if (isPaid(next) && freePending.size > 0) await within(Math.max(0, freeStarted + hedgeMs - Date.now()), freeDone(), won);
    } else {
      await within(hedgeMs, job, won);
    }
  };

  let previous: { p: Provider; job: Promise<void> } | null = null;
  for (const p of order) {
    if (winner || overloaded) break;
    if (!available(p)) continue;
    if (previous) await turn(previous.p, previous.job, p);
    // the wait may have brought an answer, or taken this provider out
    if (winner || overloaded) break;
    if (!available(p)) continue;
    const controller = new AbortController();
    const job: Promise<void> = attempt(p, url, opts, timeoutMs, controller.signal)
      .then((a) => {
        if (a.result && !winner) {
          winner = a.result;
          onWin();
        }
        // a 200 that fell short is worth more to the caller than a refusal that came after it
        if (a.last && (a.hollow || !hollow)) last = a.last;
        if (a.hollow) hollow = true;
        if (a.error) errors.push(a.error);
        if (a.overloaded) overloaded = a.overloaded;
      })
      .finally(() => {
        pending.delete(job);
        freePending.delete(job);
        running.delete(job);
      });
    pending.add(job);
    if (p.free) {
      freePending.add(job);
      freeStarted = Date.now();
    }
    running.set(job, controller);
    previous = { p, job };
  }
  // an overloaded sidecar stops new work, but a worker still running may yet answer
  while (!winner && pending.size > 0) await Promise.race([...pending]);

  if (winner) {
    for (const controller of running.values()) controller.abort(new Error("another provider answered first"));
    return winner;
  }
  if (overloaded && !hollow) throw overloaded;
  if (last) {
    const l: FetchResult = last;
    console.warn(`[fetch] no usable response, returning ${l.via} HTTP ${l.status} for ${new URL(url).pathname}${new URL(url).search}`);
    return l;
  }
  throw new Error(`all fetch providers failed: ${errors.join("; ") || "no provider available (disabled or cooling down)"}`);
}

export function fetchUrl(url: string, opts: FetchOpts = {}): Promise<FetchResult> {
  return fetchWith(providers, url, opts);
}
