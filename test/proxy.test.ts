import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import { after, test } from "node:test";
import { gzipSync } from "node:zlib";

// the service on the far side of the tunnel, which tells what it was asked
const service = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (req.url === "/moved") return res.writeHead(302, { location: "http://elsewhere.example.test/echo" }).end();
    if (req.url === "/slow") return void setTimeout(() => res.end("late"), 1000);
    // the start of an answer whose end does not come
    if (req.url?.startsWith("/half")) {
      res.writeHead(200, req.url === "/half-gzip" ? { "content-encoding": "gzip" } : {});
      return void res.write(req.url === "/half-gzip" ? gzipSync("half").subarray(0, 8) : "half");
    }
    const said = JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body });
    if (req.url === "/gzip") return res.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync(said));
    res.writeHead(200, { "content-type": "application/json" }).end(said);
  });
});

// a SOCKS5 proxy that connects every name to that service, or misbehaves as told
let mode: "relay" | "refuse" | "hang" = "relay";
const opened: string[] = [];
const sockets = new Set<net.Socket>();
const socks = net.createServer((client) => {
  sockets.add(client);
  client.on("error", () => {});
  let got = Buffer.alloc(0);
  let greeted = false;
  const onData = (chunk: Buffer): void => {
    got = Buffer.concat([got, chunk]);
    if (!greeted) {
      if (got.length < 3) return;
      got = got.subarray(3);
      greeted = true;
      client.write(Buffer.from([5, 0]));
    }
    if (got.length < 5 || got.length < 7 + got[4]!) return;
    client.off("data", onData);
    opened.push(`${got.subarray(5, 5 + got[4]!).toString()}:${got.readUInt16BE(5 + got[4]!)}`);
    if (mode === "hang") return;
    if (mode === "refuse") return void client.end(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0]));
    const upstream = net.connect((service.address() as net.AddressInfo).port, "127.0.0.1", () => {
      client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
      client.pipe(upstream).pipe(client);
    });
    sockets.add(upstream);
    upstream.on("error", () => client.destroy());
  };
  client.on("data", onData);
});

service.listen(0, "127.0.0.1");
socks.listen(0, "127.0.0.1");
await Promise.all([once(service, "listening"), once(socks, "listening")]);

// the settings are read when the module loads, so they are set before the import
Object.assign(process.env, { ALZA_PROXY_URL: `socks5h://127.0.0.1:${(socks.address() as net.AddressInfo).port}`, API_PROXY_TIMEOUT_MS: "200" });
delete process.env.API_PROXY;
const { apiFetch, tunnelSkipped } = await import("../src/proxy.ts");

const direct: string[] = [];
globalThis.fetch = (async (input: string) => {
  direct.push(input);
  return new Response("direct");
}) as typeof fetch;

after(() => {
  for (const s of sockets) s.destroy();
  socks.close();
  service.closeAllConnections();
  service.close();
});

test("a call goes through the tunnel by name, with its method, headers and body, over one kept connection", async () => {
  const res = await apiFetch("http://api.example.test/echo?x=1", { method: "POST", headers: { "x-api-key": "k" }, body: "háček" });
  assert.equal(res.status, 200);
  const said = (await res.json()) as any;
  assert.deepEqual([said.method, said.url, said.body, said.headers["x-api-key"], said.headers.host], ["POST", "/echo?x=1", "háček", "k", "api.example.test"]);
  await (await apiFetch("http://api.example.test/echo")).text();
  assert.deepEqual(opened, ["api.example.test:80"]);
  assert.deepEqual(direct, []);
});

test("a compressed answer comes out readable", async () => {
  const res = await apiFetch("http://api.example.test/gzip");
  assert.equal(((await res.json()) as any).url, "/gzip");
});

test("a redirect is followed for a GET without taking the key to another host", async () => {
  const res = await apiFetch("http://api.example.test/moved", { headers: { "x-api-key": "k" } });
  const said = (await res.json()) as any;
  assert.equal(said.headers.host, "elsewhere.example.test");
  assert.equal(said.headers["x-api-key"], undefined);
  assert.equal((await apiFetch("http://api.example.test/moved", { redirect: "manual" })).status, 302);
  assert.equal((await apiFetch("http://api.example.test/moved", { method: "POST", body: "x" })).status, 302);
});

test("the signal of the caller ends the call the way it ends a fetch, and does not count against the tunnel", async () => {
  await assert.rejects(apiFetch("http://api.example.test/slow", { signal: AbortSignal.timeout(100) }), { name: "TimeoutError" });
  assert.equal(tunnelSkipped("api.example.test"), false);
  assert.deepEqual(direct, []);
});

test("a call that times out in the middle of the answer fails the reading of it", async () => {
  for (const path of ["half", "half-gzip"]) {
    const res = await apiFetch(`http://api.example.test/${path}`, { signal: AbortSignal.timeout(150) });
    await assert.rejects(res.text(), path);
  }
  // nobody has to read an answer for the next call to go through
  await apiFetch("http://api.example.test/echo", { signal: AbortSignal.timeout(500) });
  assert.equal((await apiFetch("http://api.example.test/echo", { signal: AbortSignal.timeout(500) })).status, 200);
});

test("a caller that gives up while the tunnel is still opening leaves nothing broken behind", async () => {
  mode = "hang";
  await assert.rejects(apiFetch("http://slowopen.example.test/echo", { signal: AbortSignal.timeout(50) }), { name: "TimeoutError" });
  await new Promise((resolve) => setTimeout(resolve, 300));
  mode = "relay";
  assert.equal((await apiFetch("http://slowopen.example.test/echo", { signal: AbortSignal.timeout(500) })).status, 200);
});

test("when the tunnel does not open the call goes directly, and so do the next ones to that host", async () => {
  for (const [how, host] of [["refuse", "refused.example.test"], ["hang", "hung.example.test"]] as const) {
    mode = how;
    direct.length = 0;
    const before = opened.length;
    assert.equal(await (await apiFetch(`http://${host}/echo`, { method: "POST", body: "x" })).text(), "direct");
    assert.equal(await (await apiFetch(`http://${host}/echo`)).text(), "direct");
    assert.equal(opened.length, before + 1, how);
    assert.equal(direct.length, 2, how);
    assert.equal(tunnelSkipped(host), true, how);
  }
  mode = "relay";
});

test("addresses of the local network and Exa without a key stay out of the tunnel", async () => {
  direct.length = 0;
  const before = opened.length;
  const list = ["https://mcp.exa.ai/mcp", "http://localhost:3000/api/send", "http://127.0.0.1/x", "http://192.168.1.5/x", "http://172.20.0.2/x", "http://umami:3000/api/send"];
  for (const url of list) await apiFetch(url);
  assert.deepEqual(direct, list);
  assert.equal(opened.length, before);
});
