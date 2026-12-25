import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createHostLifecycle } from "../index.js";

const get = (path: string) => new Request(`https://host.test${path}`);

describe("createHostLifecycle", () => {
  it("answers health and readiness without touching host routing", async () => {
    let checks = 0;
    const lifecycle = createHostLifecycle({
      ready: async () => {
        checks += 1;
        return { ok: checks > 1, detail: "store warming" };
      },
    });
    const health = lifecycle.respond(get("/healthz"));
    assert.ok(health instanceof Response);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok" });
    assert.equal(lifecycle.respond(get("/other")), undefined);
    assert.equal(lifecycle.respond(new Request("https://host.test/healthz", { method: "POST" })), undefined);

    const first = await lifecycle.respond(get("/readyz"));
    assert.equal(first?.status, 503);
    assert.deepEqual(await first?.json(), { status: "not_ready", detail: "store warming" });
    const second = await lifecycle.respond(get("/readyz"));
    assert.equal(second?.status, 200);
    assert.deepEqual(await second?.json(), { status: "ok", detail: "store warming" });
    assert.equal(checks, 2);
  });

  it("accepts boolean readiness, custom paths and never echoes a thrown probe error", async () => {
    let ok = true;
    const lifecycle = createHostLifecycle({
      healthPath: "/live",
      readyPath: "/ready",
      ready: async () => {
        if (ok) return true;
        throw new Error("private database password");
      },
    });
    assert.equal(lifecycle.respond(get("/healthz")), undefined);
    assert.equal((await lifecycle.respond(get("/live")))?.status, 200);
    assert.equal((await lifecycle.respond(get("/ready")))?.status, 200);
    ok = false;
    const down = await lifecycle.respond(get("/ready"));
    assert.equal(down?.status, 503);
    const body = await down?.json();
    assert.equal(body.status, "not_ready");
    assert.ok(body.detail);
    assert.ok(!JSON.stringify(body).includes("private database password"));
  });

  it("lets in-flight work finish, refuses new admissions and makes readiness 503 while health stays 200", async () => {
    const lifecycle = createHostLifecycle();
    assert.equal(lifecycle.admit(), true);
    assert.equal(lifecycle.draining, false);
    let finish!: () => void;
    const work = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let aborted = 0;
    lifecycle.track(work, () => {
      aborted += 1;
    });
    const draining = lifecycle.drain();
    assert.equal(lifecycle.admit(), false);
    assert.equal(lifecycle.draining, true);
    const ready = await lifecycle.respond(get("/readyz"));
    assert.equal(ready?.status, 503);
    assert.match(JSON.stringify(await ready?.json()), /draining/);
    assert.equal((lifecycle.respond(get("/healthz")) as Response).status, 200);
    finish();
    assert.deepEqual(await draining, { finished: 1, aborted: 0 });
    assert.equal(aborted, 0);
    // drain is idempotent and counts are frozen.
    assert.deepEqual(await lifecycle.drain(), { finished: 1, aborted: 0 });
  });

  it("aborts remaining work after the timeout and waits for it to settle", async () => {
    const lifecycle = createHostLifecycle({ drainTimeoutMs: 25 });
    let settleWork!: () => void;
    const work = new Promise<void>((resolve) => {
      settleWork = resolve;
    });
    let abortCalls = 0;
    const aborting = new Promise<void>((resolve) => {
      lifecycle.track(work, () => {
        abortCalls += 1;
        settleWork();
        resolve();
      });
    });
    const result = await lifecycle.drain();
    assert.equal(abortCalls, 1);
    assert.deepEqual(result, { finished: 0, aborted: 1 });
    await aborting;
  });

  it("returns after the second bound when aborted work never settles", async () => {
    const lifecycle = createHostLifecycle({ drainTimeoutMs: 20 });
    lifecycle.track(new Promise<void>(() => {}), () => {});
    const result = await lifecycle.drain();
    assert.deepEqual(result, { finished: 0, aborted: 1 });
  });

  it("treats rejected tracked work as settled and validates options", async () => {
    const lifecycle = createHostLifecycle({ ready: async () => false });
    lifecycle.track(Promise.reject(new Error("expected")), () => {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    const down = await lifecycle.respond(get("/readyz"));
    assert.ok(down);
    assert.equal(down.status, 503);
    assert.equal(((await down.json()) as { detail: string }).detail, "not ready");
    assert.throws(() => createHostLifecycle({ drainTimeoutMs: 0 }), /drainTimeoutMs/);
    assert.throws(() => createHostLifecycle({ healthPath: "health" }), /healthPath/);
    assert.throws(() => createHostLifecycle({ healthPath: "/x", readyPath: "/x" }), /differ/);
  });
});
