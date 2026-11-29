import assert from "node:assert/strict";
import { test } from "node:test";
import type { FetchOpts, Provider } from "../src/fetcher.ts";

process.env.FETCH_SIDECAR_AFTER_MS = "80";
process.env.SIDECAR_COOLDOWN_MS = "150";
const { fetchWith } = await import("../src/fetcher.ts");

const URL_ = "https://www.alza.cz/x-d1.htm";
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Stub extends Provider {
  calls: number[];
}

// answers with the given status and body after ms, and notes when it was asked
function stub(name: string, ms: number, status = 200, body = "data", extra: Partial<Provider> = {}): Stub {
  const calls: number[] = [];
  return {
    name,
    calls,
    enabled: () => true,
    async run() {
      calls.push(Date.now());
      await wait(ms);
      return { status, body };
    },
    ...extra,
  };
}
const worker = (name: string, ms: number, status = 200, body = "data"): Stub => stub(name, ms, status, body, { free: true });
const ask = async (list: Provider[], opts: FetchOpts = {}, hedge = 1000) => {
  const started = Date.now();
  const res = await fetchWith(list, URL_, opts, hedge);
  return { ...res, started, ms: Date.now() - started };
};

test("the sidecar joins a slow worker after the head start of the workers", async () => {
  const slow = worker("w-slow", 600);
  const sidecar = stub("sidecar", 10);
  const r = await ask([sidecar, slow]);
  assert.equal(r.via, "sidecar");
  assert.ok(sidecar.calls[0]! - r.started >= 70);
  assert.ok(r.ms < 400, `took ${r.ms} ms`);
});

test("the sidecar starts at once when every worker has failed", async () => {
  const sidecar = stub("sidecar", 5);
  const r = await ask([sidecar, worker("w-f1", 25, 403), worker("w-f2", 5, 502)]);
  assert.equal(r.via, "sidecar");
  assert.ok(sidecar.calls[0]! - r.started < 70, "did not sit out the head start");
});

test("a busy sidecar leaves the workers the whole hedge delay", async () => {
  const sidecar = stub("sidecar", 5, 200, "data", { busy: () => true });
  const quick = await ask([sidecar, worker("w-b1", 160)], {}, 400);
  assert.equal(quick.via, "w-b1");
  assert.equal(sidecar.calls.length, 0);
  const slow = await ask([sidecar, worker("w-b2", 700)], {}, 250);
  assert.equal(slow.via, "sidecar");
  assert.ok(sidecar.calls[0]! - slow.started >= 240);
});

test("a sidecar that fails early does not bring a paid request in while a worker still has time", async () => {
  const paid = stub("paid-p1", 5);
  const r = await ask([stub("sidecar", 1, 403), worker("w-p1", 200), paid], {}, 600);
  assert.equal(r.via, "w-p1");
  assert.equal(paid.calls.length, 0);
});

test("a worker that keeps getting 403 is left out, longer every time, but asked when nothing else answers", async () => {
  let status = 403;
  const refused = worker("w-403", 1);
  refused.run = async () => {
    refused.calls.push(Date.now());
    return { status, body: "data" };
  };
  const good = stub("sidecar", 1);
  for (let i = 0; i < 3; i++) await ask([good, refused]);
  assert.equal(refused.calls.length, 3);
  await ask([good, refused]);
  assert.equal(refused.calls.length, 3, "left out");

  await wait(180);
  await ask([good, refused]);
  assert.equal(refused.calls.length, 4, "back after the first pause");
  await wait(180);
  await ask([good, refused]);
  assert.equal(refused.calls.length, 4, "the second pause is twice as long");

  // nothing else answers: the paused worker is the last resort, and its answer puts it back in front
  status = 200;
  const down = stub("sidecar", 1, 403);
  const rescue = await ask([down, refused]);
  assert.equal(rescue.via, "w-403");
  assert.equal(down.calls.length, 1);
  const next = await ask([good, refused]);
  assert.equal(next.via, "w-403");
});

test("a 200 without the expected content hands over to the next free provider, never to a paid one", async () => {
  const valid = (body: string) => body === "data";
  const paid = stub("paid-v1", 1);
  const hollow = worker("w-v1", 1, 200, "empty");
  const r = await ask([stub("sidecar", 1), hollow, paid], { valid });
  assert.equal(r.via, "sidecar");
  assert.equal(r.body, "data");
  assert.equal(paid.calls.length, 0);
});

test("when nothing has the expected content the 200 is returned all the same and nobody is left out for it", async () => {
  const paid = stub("paid-v2", 1);
  const hollow = worker("w-v2", 1, 200, "empty");
  const list = [stub("sidecar", 20, 403), hollow, paid];
  for (let i = 0; i < 5; i++) {
    // a check that throws counts the same as one that says no
    const r = await ask(list, { valid: (body) => JSON.parse(body) === "data" });
    assert.equal(r.status, 200);
    assert.equal(r.body, "empty");
  }
  assert.equal(hollow.calls.length, 5);
  assert.equal(paid.calls.length, 0);
});

test("a side line does not wake a provider that is left out", async () => {
  const refused = worker("w-o1", 1, 403);
  const good = stub("sidecar", 1);
  for (let i = 0; i < 3; i++) await ask([good, refused]);
  const r = await ask([stub("sidecar", 1, 403), refused], { optional: true });
  assert.equal(r.status, 403);
  assert.equal(refused.calls.length, 3);
});
