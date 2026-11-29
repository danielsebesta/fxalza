// With API_PROXY=1 the application's own calls to other services go through the SOCKS5 tunnel of the sidecar (ALZA_PROXY_URL,
// set by .wp/start.sh), so they leave from the address of the tunnel and not from the server's. Node's fetch cannot use SOCKS, so
// the tunnel is opened here. When it does not open, nothing has been sent yet: the call goes out directly instead and that host
// skips the tunnel for a while. A call that gets no answer after the tunnel has opened is not repeated, and some did not get one
// behind wireproxy, which is why this is off unless asked for. The sidecar uses its proxy either way.
import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { pipeline, Readable } from "node:stream";
import tls from "node:tls";
import zlib from "node:zlib";

const OPEN_TIMEOUT_MS = Number(process.env.API_PROXY_TIMEOUT_MS || 1200);
const BENCH_MS = Number(process.env.API_PROXY_BENCH_MS || 60_000);
// an idle connection is closed before the other side is likely to do it
const IDLE_MS = 4000;
const MAX_REDIRECTS = 3;
// Exa serves its access without a key only over a direct connection.
const DIRECT_HOSTS = new Set(["mcp.exa.ai"]);
const LOCAL_HOST = /^(?:localhost|[^.:]+|127\..*|10\..*|192\.168\..*|172\.(?:1[6-9]|2\d|3[01])\..*|\[.*\])$/;

// Only a SOCKS5 proxy without a password, which is what the tunnel is.
function readProxy(): { host: string; port: number } | null {
  if (process.env.API_PROXY !== "1") return null;
  const m = /^socks5h?:\/\/([^@/:]+):(\d{1,5})\/?$/i.exec((process.env.ALZA_PROXY_URL ?? "").trim());
  return m ? { host: m[1]!, port: Number(m[2]) } : null;
}
const proxy = readProxy();
const benched = new Map<string, number>();

export const apiProxy = (): string | null => (proxy ? `${proxy.host}:${proxy.port}` : null);
export const tunnelSkipped = (host: string): boolean => (benched.get(host) ?? 0) > Date.now();

class TunnelError extends Error {}

// exactly n bytes of what the proxy says
function read(socket: net.Socket, n: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const done = (error: Error | null, bytes?: Buffer): void => {
      socket.off("readable", attempt).off("error", failed).off("end", ended).off("close", ended);
      if (error) reject(error);
      else resolve(bytes!);
    };
    const attempt = (): void => {
      const bytes = socket.read(n) as Buffer | null;
      if (bytes?.length === n) done(null, bytes);
    };
    const failed = (e: Error): void => done(e);
    const ended = (): void => done(new Error("the proxy closed the connection"));
    socket.on("readable", attempt).on("error", failed).on("end", ended).on("close", ended);
    attempt();
  });
}

async function openTunnel(host: string, port: number): Promise<net.Socket> {
  const socket = net.connect(proxy!.port, proxy!.host);
  const timer = setTimeout(() => socket.destroy(new Error("timed out")), OPEN_TIMEOUT_MS);
  try {
    await once(socket, "connect");
    // version 5, one method offered: none needed
    socket.write(Buffer.from([5, 1, 0]));
    const hello = await read(socket, 2);
    if (hello[0] !== 5 || hello[1] !== 0) throw new Error("the proxy refused the greeting");
    // connect to a name, which the far end of the tunnel looks up
    const name = Buffer.from(host);
    socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 255])]));
    const head = await read(socket, 4);
    if (head[1] !== 0) throw new Error(`the proxy could not connect (SOCKS code ${head[1]})`);
    const length = head[3] === 1 ? 4 : head[3] === 4 ? 16 : (await read(socket, 1))[0]!;
    await read(socket, length + 2);
    return socket;
  } catch (e) {
    socket.destroy();
    throw new TunnelError(e instanceof Error ? e.message : String(e));
  } finally {
    clearTimeout(timer);
  }
}

type Connected = (error: Error | null, socket?: net.Socket) => void;

function tunnelled<T extends typeof http.Agent>(Base: T, secure: boolean): http.Agent {
  const agent = new Base({ keepAlive: true, timeout: IDLE_MS });
  (agent as any).createConnection = (options: { host: string; port: number | string }, callback: Connected): void => {
    openTunnel(options.host, Number(options.port)).then(
      (socket) => callback(null, secure ? tls.connect({ socket, servername: options.host, ALPNProtocols: ["http/1.1"] }) : socket),
      (e) => callback(e),
    );
  };
  return agent;
}
const agents = { "https:": tunnelled(https.Agent, true), "http:": tunnelled(http.Agent, false) };

const DECODERS: Record<string, () => NodeJS.ReadWriteStream> = { gzip: zlib.createGunzip, br: zlib.createBrotliDecompress, deflate: zlib.createInflate };

function send(url: URL, method: string, headers: Record<string, string>, body: string | undefined, signal: AbortSignal | undefined): Promise<Response> {
  return new Promise((resolve, reject) => {
    const failed = (e: Error): void => reject(signal?.aborted ? signal.reason : e);
    const lib = url.protocol === "https:" ? https : http;
    const req = lib.request(url, { method, headers, agent: agents[url.protocol as keyof typeof agents], signal }, (res) => {
      const status = res.statusCode ?? 502;
      const answer = new Headers();
      for (let i = 0; i < res.rawHeaders.length; i += 2) answer.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!);
      if (method === "HEAD" || status === 204 || status === 205 || status === 304) {
        res.resume();
        return resolve(new Response(null, { status, headers: answer }));
      }
      const decoder = DECODERS[String(res.headers["content-encoding"] ?? "")]?.();
      // pipeline hands an error on either side to whoever reads the body
      const stream = decoder ? (pipeline(res, decoder, () => {}) as unknown as Readable) : res;
      resolve(new Response(Readable.toWeb(stream) as ReadableStream, { status, headers: answer }));
    });
    req.on("error", failed);
    req.end(body);
  });
}

// fetch, through the tunnel when there is one. Bodies are strings, which is all this application sends.
export async function apiFetch(input: string, init: RequestInit = {}): Promise<Response> {
  let url = new URL(input);
  if (!proxy || DIRECT_HOSTS.has(url.hostname) || LOCAL_HOST.test(url.hostname) || tunnelSkipped(url.hostname)) return fetch(input, init);
  const signal = init.signal ?? undefined;
  signal?.throwIfAborted();
  let method = (init.method ?? "GET").toUpperCase();
  let body = typeof init.body === "string" ? init.body : undefined;
  let headers: Record<string, string> = { accept: "*/*", "user-agent": "node", ...Object.fromEntries(new Headers(init.headers)), "accept-encoding": "gzip, br, deflate" };
  if (body !== undefined) headers["content-length"] = String(Buffer.byteLength(body));
  try {
    for (let hop = 0; ; hop++) {
      const res = await send(url, method, headers, body, signal);
      const location = [301, 302, 303, 307, 308].includes(res.status) ? res.headers.get("location") : null;
      if (!location || init.redirect === "manual" || method !== "GET" || hop >= MAX_REDIRECTS) return res;
      await res.body?.cancel().catch(() => {});
      const next = new URL(location, url);
      // keys stay with the host they were meant for
      if (next.origin !== url.origin) headers = { accept: headers.accept!, "user-agent": headers["user-agent"]!, "accept-encoding": headers["accept-encoding"]! };
      url = next;
    }
  } catch (e) {
    if (!(e instanceof TunnelError)) throw e;
    benched.set(url.hostname, Date.now() + BENCH_MS);
    console.warn(`[proxy] ${url.hostname}: ${e.message}, going directly for ${BENCH_MS / 1000} s`);
    return fetch(input, init);
  }
}
